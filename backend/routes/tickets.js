/**
 * Ticket CRUD & Lifecycle Routes (strictly authenticated + ownership enforced in SQL).
 */
const crypto = require('crypto');
const express = require('express');
const { z } = require('zod');
const {
  PRIORITIES,
  STATUSES,
  CATEGORIES,
  DEPARTMENTS,
  normalizeCategory,
  isValidCategoryInput,
  normalizePriority,
  normalizeStatus,
  defaultTeamForCategory,
  recommendAgentDepartment
} = require('../constants/itsm');
const { getDbClient, query, withTransaction } = require('../db/pool');
const { requireAuth, requireRole, canAccessTicket, canModifyTicket } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { asyncHandler } = require('../middleware/errorHandler');
const {
  listTickets,
  getTicketById,
  getTicketDetailsWithHistory,
  createTicket,
  updateTicketWithLifecycle,
  addTicketComment,
  assignTicket,
  assignTicketToAgentByAdmin,
  archiveTicket
} = require('../db/repositories/ticketRepo');
const { recordAuditLog } = require('../db/repositories/auditRepo');
const { updateSlaRecordOnStatusChange, markFirstResponseIfMissing } = require('../services/slaService');
const { createInAppNotification, normalizeTimestampForKey } = require('../services/notificationService');
const {
  sendTicketCreatedAdminEmail,
  sendTicketAssignedAgentEmail,
  sendTicketAssignedEmployeeEmail,
  sendConversationReplyEmail,
  sendResolutionSubmittedAdminEmail,
  sendResolutionRejectedAgentEmail,
  buildDefaultFinalResolutionEmail,
  sendFinalResolutionEmployeeEmail
} = require('../services/emailService');
const { redactText } = require('../services/piiService');
const { NotFoundError, ForbiddenError, ValidationError, ConflictError } = require('../utils/errors');

const router = express.Router();

const idParamSchema = z.object({ id: z.string().uuid('Invalid ticket UUID.') });

const createTicketSchema = z.object({
  title: z.string().trim().min(3, 'Title must be at least 3 characters.').max(200),
  description: z.string().trim().min(5, 'Description must be at least 5 characters.').max(8000),
  category: z.string().trim().min(1).max(80).optional(),
  priority: z.string().trim().optional(),
  urgency: z.string().trim().max(40).optional()
});

const updateTicketSchema = z.object({
  title: z.string().trim().min(3).max(200).optional(),
  description: z.string().trim().min(3).max(8000).optional(),
  category: z.string().trim().optional(),
  priority: z.string().trim().optional(),
  status: z.string().trim().optional(),
  assigned_team: z.string().trim().optional(),
  resolution_notes: z.string().max(4000).optional().nullable(),
  status_note: z.string().max(1000).optional().nullable()
});

const commentSchema = z.object({
  body: z.string().trim().min(1, 'Comment cannot be empty.').max(4000),
  isInternal: z.boolean().optional(),
  visibility: z.enum(['public', 'internal', 'agent_admin']).optional()
});

const assignAgentSchema = z.object({
  agentId: z.string().uuid('Please select a valid Agent UUID.'),
  reason: z.string().trim().max(500).optional().nullable(),
  confirmed: z.boolean().optional().default(true)
});

const requestInfoSchema = z.object({
  message: z.string().trim().min(3, 'Please provide a clear question or request.').max(4000)
});

const submitResolutionSchema = z.object({
  resolutionSummary: z.string().trim().min(5, 'Resolution summary must be at least 5 characters.').max(2000),
  troubleshootingSteps: z.string().trim().min(3, 'Troubleshooting steps are required.').max(4000),
  resolutionNotes: z.string().trim().max(4000).optional().nullable()
});

const approveResolutionSchema = z.object({
  adminComment: z.string().trim().max(2000).optional().nullable()
});

const rejectResolutionSchema = z.object({
  adminComment: z.string().trim().min(3, 'Please explain why the resolution is being returned.').max(2000)
});

const sendFinalEmailSchema = z.object({
  subject: z.string().trim().min(3, 'Email subject is required.').max(240).optional(),
  body: z.string().trim().min(10, 'Final email message must be at least 10 characters.').max(8000).optional(),
  recipientEmail: z.string().trim().email('Please provide a valid recipient email.').max(254).optional()
});

const assignSchema = z.object({
  assignedTeam: z.string().trim().refine((v) => DEPARTMENTS.includes(v), {
    message: `assignedTeam must be one of: ${DEPARTMENTS.join(', ')}`
  }),
  assignedUserId: z.string().uuid().optional().nullable(),
  reason: z.string().trim().max(500).optional().nullable()
});

// List tickets (employees strictly scoped to own tickets in SQL)
router.get(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { search, status, priority, category, limit, offset, includeArchived } = req.query;
    const { tickets, total } = await listTickets({
      user: req.user,
      search,
      status: status && status !== 'All' ? (normalizeStatus(status) || status) : undefined,
      priority: priority && priority !== 'All' ? (normalizePriority(priority) || priority) : undefined,
      category: category && category !== 'All' ? normalizeCategory(category) : undefined,
      includeArchived: includeArchived === 'true',
      limit,
      offset
    });

    return res.status(200).json({
      success: true,
      tickets,
      total
    });
  })
);

// Single ticket details + comments + status history + assignments + audit logs
router.get(
  '/:id',
  requireAuth,
  validate(idParamSchema, 'params'),
  asyncHandler(async (req, res) => {
    const includeInternal = req.user.role === 'agent' || req.user.role === 'admin';
    const data = await getTicketDetailsWithHistory(req.params.id, { includeInternalComments: includeInternal });
    if (!data) throw new NotFoundError('Ticket not found.');
    if (!canAccessTicket(req.user, data.ticket)) {
      throw new ForbiddenError('You do not have permission to view this ticket.');
    }

    return res.status(200).json({
      success: true,
      ...data
    });
  })
);

// Manual ticket creation
router.post(
  '/',
  requireAuth,
  validate(createTicketSchema),
  asyncHandler(async (req, res) => {
    if (req.body.category !== undefined && !isValidCategoryInput(req.body.category)) {
      throw new ValidationError(`Invalid category. Allowed: ${CATEGORIES.join(', ')}`);
    }
    const category = normalizeCategory(req.body.category);
    const priority = normalizePriority(req.body.priority || 'Medium');
    if (!priority || !PRIORITIES.includes(priority)) {
      throw new ValidationError(`Invalid priority. Allowed: ${PRIORITIES.join(', ')}`);
    }
    if (!CATEGORIES.includes(category)) {
      throw new ValidationError(`Invalid category. Allowed: ${CATEGORIES.join(', ')}`);
    }

    const ticket = await createTicket({
      requesterId: req.user.id,
      requesterName: req.user.fullName,
      requesterEmail: req.user.email,
      employeeCode: req.user.employeeCode || null,
      department: req.user.department || null,
      workflowStage: 'OPEN',
      title: req.body.title,
      description: req.body.description,
      category,
      priority,
      status: 'Open',
      assignedTeam: defaultTeamForCategory(category),
      extractionSource: 'manual',
      actorId: req.user.id,
      actorLabel: req.user.fullName,
      requestId: req.requestId,
      auditAction: 'TICKET_CREATED_MANUAL'
    });

    // In-app notifications for Admin & Employee (idempotent)
    await Promise.all([
      createInAppNotification({
        ticketId: ticket.id,
        createdById: req.user.id,
        recipientRole: 'admin',
        eventType: 'ticket_created_admin',
        severity: priority === 'Critical' ? 'Critical' : priority === 'High' ? 'High' : 'Info',
        title: `New ticket created: ${ticket.ticket_number}`,
        message: `${req.user.fullName} (${req.user.department || 'General'}) raised a ${priority} ${category} ticket: ${ticket.title}`,
        affectedService: category,
        idempotencyKey: `notif:ticket_created_admin:${ticket.id}`
      }),
      createInAppNotification({
        ticketId: ticket.id,
        createdById: req.user.id,
        recipientUserId: req.user.id,
        recipientRole: 'employee',
        eventType: 'ticket_created_employee',
        severity: 'Info',
        title: `Ticket ${ticket.ticket_number} submitted`,
        message: `Your ${priority} priority ticket "${ticket.title}" has been received and is awaiting Admin assignment.`,
        affectedService: category,
        idempotencyKey: `notif:ticket_created_employee:${ticket.id}`
      })
    ]);

    // Email notification to Admin (does not discard ticket if SMTP fails)
    const adminEmailStatus = await sendTicketCreatedAdminEmail({ ticket });

    return res.status(201).json({
      success: true,
      id: ticket.id,
      ticketId: ticket.id,
      ticketNumber: ticket.ticket_number,
      slaDueAt: ticket.sla_due_at,
      adminEmailNotification: {
        delivered: adminEmailStatus.delivered,
        skipped: Boolean(adminEmailStatus.skipped),
        errorCode: adminEmailStatus.errorCode || null
      },
      ticket
    });
  })
);

// Update ticket (Agent / Admin only — prevents employees altering priority/status/SLA)
router.put(
  '/:id',
  requireAuth,
  validate(idParamSchema, 'params'),
  validate(updateTicketSchema),
  asyncHandler(async (req, res) => {
    const existing = await getTicketById(req.params.id);
    if (!existing || existing.archived_at) throw new NotFoundError('Ticket not found.');
    if (!canModifyTicket(req.user, existing)) {
      throw new ForbiddenError('Only IT Support Agents and Admins can modify ticket properties or status.');
    }

    const updates = {};
    if (req.body.title !== undefined) updates.title = req.body.title;
    if (req.body.description !== undefined) updates.description = req.body.description;
    if (req.body.resolution_notes !== undefined) updates.resolution_notes = req.body.resolution_notes;

    if (req.body.category !== undefined) {
      if (!isValidCategoryInput(req.body.category)) {
        throw new ValidationError(`Invalid category. Allowed: ${CATEGORIES.join(', ')}`);
      }
      updates.category = normalizeCategory(req.body.category);
    }
    if (req.body.priority !== undefined) {
      const p = normalizePriority(req.body.priority);
      if (!p) throw new ValidationError(`Invalid priority. Allowed: ${PRIORITIES.join(', ')}`);
      updates.priority = p;
    }
    if (req.body.status !== undefined) {
      const s = normalizeStatus(req.body.status);
      if (!s) throw new ValidationError(`Invalid status. Allowed: ${STATUSES.join(', ')}`);
      if (req.user.role === 'agent' && s === 'Closed') {
        throw new ForbiddenError('Agents cannot directly close tickets. Submit resolution details for Admin review.');
      }
      updates.status = s;
    }
    if (req.body.assigned_team !== undefined) {
      if (!DEPARTMENTS.includes(req.body.assigned_team)) {
        throw new ValidationError(`Invalid assigned_team. Allowed: ${DEPARTMENTS.join(', ')}`);
      }
      updates.assigned_team = req.body.assigned_team;
    }

    const updated = await updateTicketWithLifecycle(req.params.id, updates, {
      actor: req.user,
      requestId: req.requestId,
      statusNote: req.body.status_note || null
    });

    return res.status(200).json({
      success: true,
      message: 'Ticket updated successfully.',
      ticket: updated
    });
  })
);

// Employee-safe AI support suggestions (ownership-enforced; no runbook commands or internal templates)
const CATEGORY_SELF_SERVICE_TIPS = {
  Networking: [
    'Disconnect and reconnect your corporate VPN client, then retry accessing the internal resource.',
    'Confirm whether the issue occurs on both Wi-Fi and wired/hotspot connections.'
  ],
  Hardware: [
    'Save your work and perform a full restart to clear transient driver or thermal states.',
    'Note any error lights, battery percentages, or unusual fan noise timestamps for the technician.'
  ],
  'Email & Collaboration': [
    'Sign out and sign back in via corporate SSO in an incognito browser window to rule out cached tokens.',
    'Verify your mailbox or calendar status on the web client while IT checks account sync.'
  ],
  'Application Support': [
    'Clear browser cache or restart the affected desktop application and check for pending updates.',
    'Capture any exact error codes or screenshots (excluding passwords or tokens) in a comment reply.'
  ],
  Infrastructure: [
    'Check the IT Advisories panel for any active service maintenance or outage notices.',
    'Share the affected environment name (staging/production) and approximate time the issue began.'
  ],
  Cybersecurity: [
    'Do not share passwords, MFA codes, or API keys in ticket comments.',
    'If you suspect phishing or unauthorized access, immediately disconnect from suspicious links and await Security Team guidance.'
  ],
  Accounts: [
    'Verify you are using your registered corporate email address and check for expired MFA prompts.',
    'Reply on this ticket with your preferred contact window if identity verification is required.'
  ],
  Management: [
    'Include the business impact, target deadline, and team members affected in a comment reply.'
  ]
};

router.get(
  '/:id/suggestions',
  requireAuth,
  validate(idParamSchema, 'params'),
  asyncHandler(async (req, res) => {
    const ticket = await getTicketById(req.params.id);
    if (!ticket || ticket.archived_at) throw new NotFoundError('Ticket not found.');
    if (!canAccessTicket(req.user, ticket)) {
      throw new ForbiddenError('You do not have permission to view suggestions for this ticket.');
    }

    const parsedSteps = String(ticket.suggested_resolution || '')
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*(?:\d+[.)]|[-*])\s*/, '').trim())
      .filter(Boolean)
      .slice(0, 6);

    const categoryTips = CATEGORY_SELF_SERVICE_TIPS[ticket.category] || CATEGORY_SELF_SERVICE_TIPS['Application Support'];

    return res.status(200).json({
      success: true,
      ticketId: ticket.id,
      ticketNumber: ticket.ticket_number,
      category: ticket.category,
      source: ticket.extraction_source && ticket.extraction_source !== 'manual' ? 'ai_extracted' : 'guided_self_service',
      summary: ticket.summary || ticket.title,
      suggestions: parsedSteps.length > 0 ? parsedSteps : categoryTips,
      selfServiceTips: categoryTips
    });
  })
);

// Add comment (owner employee, agent, or admin)
router.post(
  '/:id/comments',
  requireAuth,
  validate(idParamSchema, 'params'),
  validate(commentSchema),
  asyncHandler(async (req, res) => {
    const existing = await getTicketById(req.params.id);
    if (!existing || existing.archived_at) throw new NotFoundError('Ticket not found.');
    if (!canAccessTicket(req.user, existing)) {
      throw new ForbiddenError('You do not have permission to comment on this ticket.');
    }

    const comment = await addTicketComment(req.params.id, {
      author: req.user,
      body: req.body.body,
      isInternal: req.body.isInternal,
      visibility: req.body.visibility || null,
      requestId: req.requestId
    });

    let emailNotification = { delivered: false, skipped: true, reason: 'internal_note' };

    // ONLY customer-visible public replies trigger Employee emails / notifications
    if (!comment.is_internal && comment.visibility === 'public') {
      if (req.user.role === 'agent' || req.user.role === 'admin') {
        if (existing.requester_id) {
          await createInAppNotification({
            ticketId: existing.id,
            createdById: req.user.id,
            recipientUserId: existing.requester_id,
            recipientRole: 'employee',
            eventType: 'agent_replied',
            severity: 'Info',
            title: `Reply on ${existing.ticket_number}`,
            message: `${req.user.fullName}: ${String(comment.body).slice(0, 140)}`,
            affectedService: existing.title,
            idempotencyKey: `notif:reply_emp:${comment.id}`
          });
        }
        if (existing.requester_email) {
          emailNotification = await sendConversationReplyEmail({
            ticket: existing,
            comment,
            sender: req.user,
            recipientEmail: existing.requester_email,
            recipientName: existing.requester_name
          });
        }
      } else if (req.user.role === 'employee') {
        // Notify assigned Agent (and Admin)
        if (existing.assigned_agent_id) {
          await createInAppNotification({
            ticketId: existing.id,
            createdById: req.user.id,
            recipientUserId: existing.assigned_agent_id,
            recipientRole: 'agent',
            eventType: 'employee_replied',
            severity: 'Info',
            title: `Employee replied on ${existing.ticket_number}`,
            message: `${req.user.fullName}: ${String(comment.body).slice(0, 140)}`,
            affectedService: existing.title,
            idempotencyKey: `notif:reply_agent:${comment.id}`
          });
          const agentRes = await query('SELECT email, full_name FROM users WHERE id = $1', [existing.assigned_agent_id]);
          if (agentRes.rowCount > 0) {
            emailNotification = await sendConversationReplyEmail({
              ticket: existing,
              comment,
              sender: req.user,
              recipientEmail: agentRes.rows[0].email,
              recipientName: agentRes.rows[0].full_name
            });
          }
        }
        await createInAppNotification({
          ticketId: existing.id,
          createdById: req.user.id,
          recipientRole: 'admin',
          eventType: 'employee_replied_admin',
          severity: 'Info',
          title: `Employee replied on ${existing.ticket_number}`,
          message: `${req.user.fullName}: ${String(comment.body).slice(0, 140)}`,
          affectedService: existing.title,
          idempotencyKey: `notif:reply_admin:${comment.id}`
        });
      }
    } else if (comment.visibility === 'agent_admin' && existing.assigned_agent_id && req.user.role === 'admin') {
      await createInAppNotification({
        ticketId: existing.id,
        createdById: req.user.id,
        recipientUserId: existing.assigned_agent_id,
        recipientRole: 'agent',
        eventType: 'admin_commented',
        severity: 'Info',
        title: `Admin commented on ${existing.ticket_number}`,
        message: `${req.user.fullName}: ${String(comment.body).slice(0, 140)}`,
        affectedService: existing.title,
        idempotencyKey: `notif:admin_note:${comment.id}`
      });
    }

    return res.status(201).json({ success: true, comment, emailNotification });
  })
);

// Assign ticket to team / agent (legacy console compatibility)
router.post(
  '/:id/assign',
  requireAuth,
  requireRole('agent', 'admin'),
  validate(idParamSchema, 'params'),
  validate(assignSchema),
  asyncHandler(async (req, res) => {
    const updated = await assignTicket(req.params.id, {
      assignedTeam: req.body.assignedTeam,
      assignedUserId: req.body.assignedUserId || null,
      reason: req.body.reason || null,
      actor: req.user,
      requestId: req.requestId
    });
    if (!updated) throw new NotFoundError('Ticket not found.');

    return res.status(200).json({ success: true, ticket: updated });
  })
);

// PHASE 3 & 4 — Admin-only Agent Assignment + Dual Idempotent Emails & In-App Notifications
router.post(
  '/:id/assign-agent',
  requireAuth,
  requireRole('admin'),
  validate(idParamSchema, 'params'),
  validate(assignAgentSchema),
  asyncHandler(async (req, res) => {
    if (req.body.confirmed === false) {
      throw new ValidationError('Admin confirmation is required before assigning an Agent.');
    }

    const result = await assignTicketToAgentByAdmin(req.params.id, {
      agentId: req.body.agentId,
      reason: req.body.reason || null,
      actor: req.user,
      requestId: req.requestId
    });
    if (!result) throw new NotFoundError('Ticket not found.');

    const { ticket, agent, assignmentId, changed } = result;
    const recommendedDept = recommendAgentDepartment(ticket.category, ticket.department);

    // Send two separate idempotent emails (skips automatically if assignmentId already sent!)
    let agentEmail = { delivered: false, skipped: true, reason: 'no_assignment_id' };
    let employeeEmail = { delivered: false, skipped: true, reason: 'no_assignment_id' };
    if (assignmentId) {
      agentEmail = await sendTicketAssignedAgentEmail({
        ticket,
        agent,
        assignmentId,
        assignedBy: req.user,
        reason: req.body.reason || null
      });
      if (ticket.requester_email) {
        employeeEmail = await sendTicketAssignedEmployeeEmail({
          ticket,
          agent,
          assignmentId
        });
      }

      await Promise.all([
        createInAppNotification({
          ticketId: ticket.id,
          createdById: req.user.id,
          recipientUserId: agent.id,
          recipientRole: 'agent',
          eventType: 'ticket_assigned_agent',
          severity: ticket.priority === 'Critical' ? 'Critical' : 'Medium',
          title: `Ticket assigned: ${ticket.ticket_number}`,
          message: `Assigned to you (${agent.department}) by ${req.user.fullName}. Priority: ${ticket.priority}.`,
          affectedService: ticket.category,
          idempotencyKey: `notif:assign_agent:${ticket.id}:${assignmentId}`
        }),
        ticket.requester_id
          ? createInAppNotification({
              ticketId: ticket.id,
              createdById: req.user.id,
              recipientUserId: ticket.requester_id,
              recipientRole: 'employee',
              eventType: 'ticket_assigned_employee',
              severity: 'Info',
              title: `${ticket.ticket_number} assigned to ${agent.fullName}`,
              message: `Your ticket is now ASSIGNED to ${agent.fullName} (${agent.department}).`,
              affectedService: ticket.title,
              idempotencyKey: `notif:assign_emp:${ticket.id}:${assignmentId}`
            })
          : Promise.resolve(),
        createInAppNotification({
          ticketId: ticket.id,
          createdById: req.user.id,
          recipientRole: 'admin',
          eventType: 'ticket_assigned_admin',
          severity: 'Info',
          title: `Assigned ${ticket.ticket_number} → ${agent.fullName}`,
          message: `Assigned to ${agent.department} Agent (${agent.employeeCode || agent.email}).`,
          affectedService: ticket.category,
          idempotencyKey: `notif:assign_admin:${ticket.id}:${assignmentId}`
        })
      ]);
    }

    return res.status(200).json({
      success: true,
      changed,
      recommendedDepartment: recommendedDept,
      departmentMatchesRecommendation: agent.department === recommendedDept,
      emails: {
        agent: { delivered: agentEmail.delivered, skipped: Boolean(agentEmail.skipped), errorCode: agentEmail.errorCode || null },
        employee: { delivered: employeeEmail.delivered, skipped: Boolean(employeeEmail.skipped), errorCode: employeeEmail.errorCode || null }
      },
      message: changed
        ? `Ticket assigned to ${agent.fullName} (${agent.department}).`
        : `Ticket is already assigned to ${agent.fullName}. Duplicate notifications skipped.`,
      ticket
    });
  })
);

// PHASE 5 — Agent accepts assigned ticket -> IN_PROGRESS
router.post(
  '/:id/accept',
  requireAuth,
  requireRole('agent', 'admin'),
  validate(idParamSchema, 'params'),
  asyncHandler(async (req, res) => {
    const ticket = await withTransaction(async (client) => {
      const existingRes = await client.query('SELECT * FROM tickets WHERE id = $1 AND archived_at IS NULL', [req.params.id]);
      if (existingRes.rowCount === 0) return null;
      const current = existingRes.rows[0];
      if (current.workflow_stage === 'CLOSED') {
        throw new ConflictError('Closed tickets cannot be accepted again.');
      }

      const nowIso = new Date().toISOString();
      await client.query(
        `UPDATE tickets SET status = 'In Progress', workflow_stage = 'IN_PROGRESS', updated_at = $1 WHERE id = $2`,
        [nowIso, req.params.id]
      );
      await updateSlaRecordOnStatusChange(client, req.params.id, current.status, 'In Progress', {
        actorRole: req.user.role,
        note: `Accepted by ${req.user.fullName}.`
      });
      await markFirstResponseIfMissing(client, req.params.id, req.user.role);
      await client.query(
        `INSERT INTO ticket_status_history (id, ticket_id, from_status, to_status, changed_by_id, note, created_at, updated_at)
         VALUES ($1, $2, $3, 'In Progress', $4, $5, $6, $6)`,
        [crypto.randomUUID(), req.params.id, current.status, req.user.id, `Accepted by ${req.user.fullName}.`, nowIso]
      );
      await recordAuditLog(
        {
          ticketId: req.params.id,
          ticketNumber: current.ticket_number,
          action: 'TICKET_ACCEPTED',
          actorId: req.user.id,
          actorLabel: req.user.fullName,
          requestId: req.requestId,
          details: `Accepted ticket and moved workflow stage to IN_PROGRESS.`
        },
        client
      );
      return getTicketById(req.params.id, client);
    });
    if (!ticket) throw new NotFoundError('Ticket not found.');

    if (ticket.requester_id) {
      const acceptedTsKey = normalizeTimestampForKey(ticket.updated_at);
      await createInAppNotification({
        ticketId: ticket.id,
        createdById: req.user.id,
        recipientUserId: ticket.requester_id,
        recipientRole: 'employee',
        eventType: 'ticket_progress_updated',
        severity: 'Info',
        title: `${ticket.ticket_number} is now In Progress`,
        message: `${req.user.fullName} has accepted your ticket and started investigating.`,
        affectedService: ticket.title,
        idempotencyKey: acceptedTsKey ? `notif:accepted:${ticket.id}:${acceptedTsKey}` : null
      });
    }

    return res.status(200).json({ success: true, message: 'Ticket accepted and moved to IN_PROGRESS.', ticket });
  })
);

// PHASE 5 — Agent requests additional info from Employee -> WAITING_EMPLOYEE (pauses SLA)
router.post(
  '/:id/request-info',
  requireAuth,
  requireRole('agent', 'admin'),
  validate(idParamSchema, 'params'),
  validate(requestInfoSchema),
  asyncHandler(async (req, res) => {
    const existing = await getTicketById(req.params.id);
    if (!existing || existing.archived_at) throw new NotFoundError('Ticket not found.');
    if (existing.workflow_stage === 'CLOSED') {
      throw new ConflictError('Cannot request info on a closed ticket.');
    }

    const comment = await addTicketComment(req.params.id, {
      author: req.user,
      body: req.body.message,
      visibility: 'public',
      isInternal: false,
      requestId: req.requestId
    });

    await withTransaction(async (client) => {
      const nowIso = new Date().toISOString();
      await client.query(
        `UPDATE tickets SET status = 'Pending', workflow_stage = 'WAITING_EMPLOYEE', updated_at = $1 WHERE id = $2`,
        [nowIso, req.params.id]
      );
      await updateSlaRecordOnStatusChange(client, req.params.id, existing.status, 'Pending', {
        actorRole: req.user.role,
        note: 'Waiting for additional information from employee.'
      });
      await client.query(
        `INSERT INTO ticket_status_history (id, ticket_id, from_status, to_status, changed_by_id, note, created_at, updated_at)
         VALUES ($1, $2, $3, 'Pending', $4, $5, $6, $6)`,
        [crypto.randomUUID(), req.params.id, existing.status, req.user.id, 'Requested additional information from employee.', nowIso]
      );
    });

    const updated = await getTicketById(req.params.id);
    if (updated.requester_id) {
      await createInAppNotification({
        ticketId: updated.id,
        createdById: req.user.id,
        recipientUserId: updated.requester_id,
        recipientRole: 'employee',
        eventType: 'additional_info_requested',
        severity: 'Medium',
        title: `Action needed on ${updated.ticket_number}`,
        message: `${req.user.fullName} requested more details: ${String(req.body.message).slice(0, 140)}`,
        affectedService: updated.title,
        idempotencyKey: `notif:reqinfo:${comment.id}`
      });
    }
    const emailStatus = updated.requester_email
      ? await sendConversationReplyEmail({
          ticket: updated,
          comment,
          sender: req.user,
          recipientEmail: updated.requester_email,
          recipientName: updated.requester_name,
          isAdditionalInfo: true
        })
      : { delivered: false, skipped: true };

    return res.status(200).json({
      success: true,
      message: 'Information request sent to employee. SLA paused.',
      ticket: updated,
      comment,
      emailNotification: { delivered: emailStatus.delivered, skipped: Boolean(emailStatus.skipped), errorCode: emailStatus.errorCode || null }
    });
  })
);

// PHASE 6 — Agent submits resolution for Admin review -> RESOLVED_PENDING_ADMIN (Agent cannot close!)
router.post(
  '/:id/submit-resolution',
  requireAuth,
  requireRole('agent', 'admin'),
  validate(idParamSchema, 'params'),
  validate(submitResolutionSchema),
  asyncHandler(async (req, res) => {
    const cleanSummary = redactText(req.body.resolutionSummary);
    const cleanSteps = redactText(req.body.troubleshootingSteps);
    const cleanNotes = req.body.resolutionNotes ? redactText(req.body.resolutionNotes) : null;

    const txResult = await withTransaction(async (client) => {
      const tRes = await client.query('SELECT * FROM tickets WHERE id = $1 AND archived_at IS NULL', [req.params.id]);
      if (tRes.rowCount === 0) return null;
      const current = tRes.rows[0];
      if (current.workflow_stage === 'CLOSED') {
        throw new ConflictError('This ticket is already closed.');
      }

      const existingPending = await client.query(
        `SELECT id FROM ticket_resolutions WHERE ticket_id = $1 AND status = 'pending_admin' LIMIT 1`,
        [req.params.id]
      );
      if (existingPending.rowCount > 0) {
        throw new ConflictError('A resolution is already pending Admin approval for this ticket.');
      }

      const nowIso = new Date().toISOString();
      const resId = crypto.randomUUID();

      await client.query(
        `INSERT INTO ticket_resolutions (
           id, ticket_id, submitted_by_id, resolution_summary, troubleshooting_steps,
           resolution_notes, status, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 'pending_admin', $7, $7)`,
        [resId, req.params.id, req.user.id, cleanSummary, cleanSteps, cleanNotes, nowIso]
      );

      await client.query(
        `UPDATE tickets
         SET status = 'Pending', workflow_stage = 'RESOLVED_PENDING_ADMIN',
             resolution_notes = $1, updated_at = $2
         WHERE id = $3`,
        [cleanNotes || cleanSummary, nowIso, req.params.id]
      );

      await updateSlaRecordOnStatusChange(client, req.params.id, current.status, 'Pending', {
        actorRole: req.user.role,
        note: 'Resolution submitted — awaiting Admin approval.'
      });

      await client.query(
        `INSERT INTO ticket_status_history (id, ticket_id, from_status, to_status, changed_by_id, note, created_at, updated_at)
         VALUES ($1, $2, $3, 'Pending', $4, $5, $6, $6)`,
        [crypto.randomUUID(), req.params.id, current.status, req.user.id, `Resolution submitted for Admin review: ${cleanSummary}`, nowIso]
      );

      await recordAuditLog(
        {
          ticketId: req.params.id,
          ticketNumber: current.ticket_number,
          action: 'RESOLUTION_SUBMITTED_FOR_ADMIN_REVIEW',
          actorId: req.user.id,
          actorLabel: req.user.fullName,
          requestId: req.requestId,
          details: `Submitted resolution for Admin approval (stage: RESOLVED_PENDING_ADMIN).`,
          metadata: { resolutionId: resId }
        },
        client
      );

      const resolutionRow = (await client.query('SELECT * FROM ticket_resolutions WHERE id = $1', [resId])).rows[0];
      return { resolution: resolutionRow, ticketNumber: current.ticket_number };
    });

    if (!txResult) throw new NotFoundError('Ticket not found.');
    const updatedTicket = await getTicketById(req.params.id);

    await createInAppNotification({
      ticketId: updatedTicket.id,
      createdById: req.user.id,
      recipientRole: 'admin',
      eventType: 'resolution_submitted_admin',
      severity: 'Medium',
      title: `Resolution awaiting approval: ${updatedTicket.ticket_number}`,
      message: `${req.user.fullName} submitted a resolution for review: ${cleanSummary.slice(0, 140)}`,
      affectedService: updatedTicket.title,
      idempotencyKey: `notif:res_sub:${txResult.resolution.id}`
    });

    const emailStatus = await sendResolutionSubmittedAdminEmail({
      ticket: updatedTicket,
      resolution: txResult.resolution,
      agent: req.user
    });

    return res.status(201).json({
      success: true,
      message: 'Resolution submitted for Admin review.',
      ticket: updatedTicket,
      resolution: txResult.resolution,
      adminEmailNotification: { delivered: emailStatus.delivered, skipped: Boolean(emailStatus.skipped), errorCode: emailStatus.errorCode || null }
    });
  })
);

// PHASE 7 — Admin approves resolution and prepares final email preview
router.post(
  '/:id/approve-resolution',
  requireAuth,
  requireRole('admin'),
  validate(idParamSchema, 'params'),
  validate(approveResolutionSchema),
  asyncHandler(async (req, res) => {
    const result = await withTransaction(async (client) => {
      const tRes = await client.query('SELECT * FROM tickets WHERE id = $1 AND archived_at IS NULL', [req.params.id]);
      if (tRes.rowCount === 0) return null;
      const current = tRes.rows[0];
      if (current.workflow_stage === 'CLOSED') {
        throw new ConflictError('Cannot approve a resolution on a closed ticket.');
      }

      const rRes = await client.query(
        `SELECT * FROM ticket_resolutions WHERE ticket_id = $1 AND status = 'pending_admin' ORDER BY created_at DESC LIMIT 1`,
        [req.params.id]
      );
      if (rRes.rowCount === 0) {
        throw new ConflictError('No resolution submission is currently pending Admin approval for this ticket.');
      }
      const resolution = rRes.rows[0];

      let agentName = current.assigned_team;
      if (resolution.submitted_by_id) {
        const uRes = await client.query('SELECT full_name FROM users WHERE id = $1', [resolution.submitted_by_id]);
        if (uRes.rowCount > 0) agentName = uRes.rows[0].full_name;
      }

      const preview = buildDefaultFinalResolutionEmail({
        ticket: current,
        resolution,
        agentName
      });
      const nowIso = new Date().toISOString();
      const adminComment = req.body.adminComment ? redactText(req.body.adminComment) : null;

      await client.query(
        `UPDATE ticket_resolutions
         SET status = 'approved', reviewed_by_id = $1, reviewed_at = $2, admin_comment = $3,
             final_email_subject = $4, final_email_body = $5, final_email_recipient = $6,
             updated_at = $2
         WHERE id = $7`,
        [req.user.id, nowIso, adminComment, preview.subject, preview.body, current.requester_email || null, resolution.id]
      );

      await recordAuditLog(
        {
          ticketId: req.params.id,
          ticketNumber: current.ticket_number,
          action: 'RESOLUTION_APPROVED',
          actorId: req.user.id,
          actorLabel: req.user.fullName,
          requestId: req.requestId,
          details: 'Admin approved submitted resolution. Final resolution email preview ready.',
          metadata: { resolutionId: resolution.id }
        },
        client
      );

      const updatedRes = (await client.query('SELECT * FROM ticket_resolutions WHERE id = $1', [resolution.id])).rows[0];
      return { resolution: updatedRes, ticketNumber: current.ticket_number };
    });

    if (!result) throw new NotFoundError('Ticket not found.');
    const updatedTicket = await getTicketById(req.params.id);

    await Promise.all([
      result.resolution.submitted_by_id
        ? createInAppNotification({
            ticketId: updatedTicket.id,
            createdById: req.user.id,
            recipientUserId: result.resolution.submitted_by_id,
            recipientRole: 'agent',
            eventType: 'resolution_approved_agent',
            severity: 'Info',
            title: `Resolution approved: ${updatedTicket.ticket_number}`,
            message: `Admin ${req.user.fullName} approved your resolution. Final email pending delivery.`,
            affectedService: updatedTicket.title,
            idempotencyKey: `notif:res_app_agent:${result.resolution.id}`
          })
        : Promise.resolve(),
      updatedTicket.requester_id
        ? createInAppNotification({
            ticketId: updatedTicket.id,
            createdById: req.user.id,
            recipientUserId: updatedTicket.requester_id,
            recipientRole: 'employee',
            eventType: 'resolution_approved_employee',
            severity: 'Info',
            title: `Resolution approved for ${updatedTicket.ticket_number}`,
            message: 'IT Administration has approved the resolution for your ticket. A final summary email will follow.',
            affectedService: updatedTicket.title,
            idempotencyKey: `notif:res_app_emp:${result.resolution.id}`
          })
        : Promise.resolve()
    ]);

    return res.status(200).json({
      success: true,
      message: 'Resolution approved. Review and send the final email to the employee before closing.',
      ticket: updatedTicket,
      resolution: result.resolution,
      finalEmailPreview: {
        recipientEmail: result.resolution.final_email_recipient,
        subject: result.resolution.final_email_subject,
        body: result.resolution.final_email_body
      }
    });
  })
);

// PHASE 7 — Admin rejects resolution -> returns ticket to IN_PROGRESS, preserves history & notifies Agent
router.post(
  '/:id/reject-resolution',
  requireAuth,
  requireRole('admin'),
  validate(idParamSchema, 'params'),
  validate(rejectResolutionSchema),
  asyncHandler(async (req, res) => {
    const cleanComment = redactText(req.body.adminComment);
    const result = await withTransaction(async (client) => {
      const tRes = await client.query('SELECT * FROM tickets WHERE id = $1 AND archived_at IS NULL', [req.params.id]);
      if (tRes.rowCount === 0) return null;
      const current = tRes.rows[0];
      if (current.workflow_stage === 'CLOSED') {
        throw new ConflictError('Cannot reject a resolution on a closed ticket.');
      }

      const rRes = await client.query(
        `SELECT * FROM ticket_resolutions WHERE ticket_id = $1 AND status = 'pending_admin' ORDER BY created_at DESC LIMIT 1`,
        [req.params.id]
      );
      if (rRes.rowCount === 0) {
        throw new ConflictError('No resolution submission is currently pending Admin review for this ticket.');
      }
      const resolution = rRes.rows[0];
      const nowIso = new Date().toISOString();

      await client.query(
        `UPDATE ticket_resolutions
         SET status = 'rejected', reviewed_by_id = $1, reviewed_at = $2, admin_comment = $3, updated_at = $2
         WHERE id = $4`,
        [req.user.id, nowIso, cleanComment, resolution.id]
      );

      await client.query(
        `UPDATE tickets SET status = 'In Progress', workflow_stage = 'IN_PROGRESS', updated_at = $1 WHERE id = $2`,
        [nowIso, req.params.id]
      );

      await updateSlaRecordOnStatusChange(client, req.params.id, current.status, 'In Progress', {
        actorRole: req.user.role,
        note: 'Resolution rejected by Admin; returned to IN_PROGRESS.'
      });

      await client.query(
        `INSERT INTO ticket_status_history (id, ticket_id, from_status, to_status, changed_by_id, note, created_at, updated_at)
         VALUES ($1, $2, $3, 'In Progress', $4, $5, $6, $6)`,
        [crypto.randomUUID(), req.params.id, current.status, req.user.id, 'Returned to In Progress for further investigation.', nowIso]
      );

      // Save Admin feedback as agent_admin internal message (hidden from Employee!)
      await client.query(
        `INSERT INTO ticket_comments (id, ticket_id, author_id, body, is_internal, visibility, created_at, updated_at)
         VALUES ($1, $2, $3, $4, TRUE, 'agent_admin', $5, $5)`,
        [crypto.randomUUID(), req.params.id, req.user.id, `[Resolution Rejected] ${cleanComment}`, nowIso]
      );

      await recordAuditLog(
        {
          ticketId: req.params.id,
          ticketNumber: current.ticket_number,
          action: 'RESOLUTION_REJECTED',
          actorId: req.user.id,
          actorLabel: req.user.fullName,
          requestId: req.requestId,
          details: `Admin returned resolution to IN_PROGRESS: ${cleanComment}`,
          metadata: { resolutionId: resolution.id }
        },
        client
      );

      const updatedRes = (await client.query('SELECT * FROM ticket_resolutions WHERE id = $1', [resolution.id])).rows[0];
      return { resolution: updatedRes, agentId: resolution.submitted_by_id || current.assigned_agent_id };
    });

    if (!result) throw new NotFoundError('Ticket not found.');
    const updatedTicket = await getTicketById(req.params.id);

    let agentEmailStatus = { delivered: false, skipped: true };
    if (result.agentId) {
      await createInAppNotification({
        ticketId: updatedTicket.id,
        createdById: req.user.id,
        recipientUserId: result.agentId,
        recipientRole: 'agent',
        eventType: 'resolution_rejected_agent',
        severity: 'High',
        title: `Resolution returned: ${updatedTicket.ticket_number}`,
        message: `Admin feedback: ${cleanComment}`,
        affectedService: updatedTicket.title,
        idempotencyKey: `notif:res_rej:${result.resolution.id}`
      });
      const agentRes = await query('SELECT id, full_name, email FROM users WHERE id = $1', [result.agentId]);
      if (agentRes.rowCount > 0) {
        agentEmailStatus = await sendResolutionRejectedAgentEmail({
          ticket: updatedTicket,
          resolution: result.resolution,
          agent: { fullName: agentRes.rows[0].full_name, email: agentRes.rows[0].email },
          adminComment: cleanComment
        });
      }
    }

    return res.status(200).json({
      success: true,
      message: 'Resolution rejected. Ticket returned to IN_PROGRESS and Agent notified.',
      ticket: updatedTicket,
      resolution: result.resolution,
      agentEmailNotification: { delivered: agentEmailStatus.delivered, skipped: Boolean(agentEmailStatus.skipped), errorCode: agentEmailStatus.errorCode || null }
    });
  })
);

// PHASE 8 — Admin sends (or safely retries) final resolution email to Employee
router.post(
  '/:id/send-final-email',
  requireAuth,
  requireRole('admin'),
  validate(idParamSchema, 'params'),
  validate(sendFinalEmailSchema),
  asyncHandler(async (req, res) => {
    const ticket = await getTicketById(req.params.id);
    if (!ticket || ticket.archived_at) throw new NotFoundError('Ticket not found.');

    const rRes = await query(
      `SELECT * FROM ticket_resolutions WHERE ticket_id = $1 AND status = 'approved' ORDER BY created_at DESC LIMIT 1`,
      [req.params.id]
    );
    if (rRes.rowCount === 0) {
      throw new ConflictError('An approved resolution is required before sending the final resolution email.');
    }
    const resolution = rRes.rows[0];

    const finalSubject = (req.body.subject || resolution.final_email_subject || `Your IT Support Ticket Has Been Resolved – ${ticket.ticket_number}`).trim();
    const finalBody = (req.body.body || resolution.final_email_body || '').trim();
    const recipientEmail = (req.body.recipientEmail || resolution.final_email_recipient || ticket.requester_email || '').trim().toLowerCase();

    if (!recipientEmail) {
      throw new ValidationError('No valid employee email address is available for this ticket.');
    }
    if (finalBody.length < 10) {
      throw new ValidationError('Final resolution email message must be at least 10 characters.');
    }

    await query(
      `UPDATE ticket_resolutions
       SET final_email_subject = $1, final_email_body = $2, final_email_recipient = $3, updated_at = $4
       WHERE id = $5`,
      [finalSubject, finalBody, recipientEmail, new Date().toISOString(), resolution.id]
    );

    const delivery = await sendFinalResolutionEmployeeEmail({
      ticket,
      resolution,
      subject: finalSubject,
      body: finalBody,
      recipientEmail
    });

    const nowIso = new Date().toISOString();
    if (!delivery.delivered) {
      await withTransaction(async (client) => {
        await client.query(
          `UPDATE ticket_resolutions SET final_email_status = 'failed', final_email_error = $1, updated_at = $2 WHERE id = $3`,
          [delivery.errorMessage || 'SMTP delivery failed.', nowIso, resolution.id]
        );
        await recordAuditLog(
          {
            ticketId: ticket.id,
            ticketNumber: ticket.ticket_number,
            action: 'FINAL_RESOLUTION_EMAIL_FAILED',
            actorId: req.user.id,
            actorLabel: req.user.fullName,
            requestId: req.requestId,
            details: `Final resolution email failed (${delivery.errorCode || 'SMTP_ERROR'}). Ticket NOT closed.`
          },
          client
        );
      });
      return res.status(delivery.errorCode === 'EMAIL_DELIVERY_NOT_CONFIGURED' ? 503 : 502).json({
        success: false,
        error: {
          code: delivery.errorCode || 'EMAIL_DELIVERY_FAILED',
          message: delivery.errorMessage || 'Failed to deliver final resolution email. Ticket was NOT closed; you can retry.'
        },
        ticketClosed: false
      });
    }

    const sentAt = delivery.sentAt || nowIso;
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE ticket_resolutions
         SET final_email_status = 'sent', final_email_sent_at = $1, final_email_error = NULL, updated_at = $2
         WHERE id = $3`,
        [sentAt, nowIso, resolution.id]
      );
      await client.query(
        `UPDATE tickets SET final_email_sent_at = $1, final_email_message_id = $2, updated_at = $3 WHERE id = $4`,
        [sentAt, delivery.messageId || null, nowIso, ticket.id]
      );
      await recordAuditLog(
        {
          ticketId: ticket.id,
          ticketNumber: ticket.ticket_number,
          action: delivery.skipped ? 'FINAL_RESOLUTION_EMAIL_DEDUPLICATED' : 'FINAL_RESOLUTION_EMAIL_SENT',
          actorId: req.user.id,
          actorLabel: req.user.fullName,
          requestId: req.requestId,
          details: delivery.skipped
            ? 'Final resolution email was already accepted previously; duplicate send prevented.'
            : `Final resolution email accepted by SMTP for ${recipientEmail}.`,
          metadata: { resolutionId: resolution.id, messageId: delivery.messageId || null, skipped: Boolean(delivery.skipped) }
        },
        client
      );
    });

    const refreshed = await getTicketById(ticket.id);
    return res.status(200).json({
      success: true,
      delivered: true,
      skippedDuplicate: Boolean(delivery.skipped),
      messageId: delivery.messageId || null,
      message: delivery.skipped
        ? 'Final resolution email was already sent previously. Duplicate prevented. You may now close the ticket.'
        : 'Final resolution email accepted by SMTP. You may now confirm ticket closure.',
      ticket: refreshed
    });
  })
);

// PHASE 8 — Admin confirms ticket closure (STRICTLY requires approved resolution + delivered final email)
router.post(
  '/:id/close',
  requireAuth,
  requireRole('admin'),
  validate(idParamSchema, 'params'),
  asyncHandler(async (req, res) => {
    const updated = await withTransaction(async (client) => {
      const tRes = await client.query('SELECT * FROM tickets WHERE id = $1 AND archived_at IS NULL', [req.params.id]);
      if (tRes.rowCount === 0) return null;
      const current = tRes.rows[0];
      if (current.workflow_stage === 'CLOSED') {
        return getTicketById(req.params.id, client);
      }

      const rRes = await client.query(
        `SELECT * FROM ticket_resolutions WHERE ticket_id = $1 AND status = 'approved' ORDER BY created_at DESC LIMIT 1`,
        [req.params.id]
      );
      if (rRes.rowCount === 0) {
        throw new ConflictError('Ticket cannot be closed until an Admin approves the submitted resolution.');
      }
      const resolution = rRes.rows[0];

      const emailLogRes = await client.query(
        `SELECT id, status FROM email_delivery_logs WHERE idempotency_key = $1 AND status = 'sent' LIMIT 1`,
        [`resolution_final_employee:${resolution.id}`]
      );
      if (emailLogRes.rowCount === 0 && !current.final_email_sent_at) {
        throw new ConflictError('Final resolution email must be successfully accepted by SMTP before closing the ticket.');
      }

      const nowIso = new Date().toISOString();
      await client.query(
        `UPDATE tickets
         SET status = 'Closed', workflow_stage = 'CLOSED', closed_at = $1, closed_by_id = $2, updated_at = $1
         WHERE id = $3`,
        [nowIso, req.user.id, req.params.id]
      );
      await updateSlaRecordOnStatusChange(client, req.params.id, current.status, 'Closed', {
        actorRole: req.user.role,
        note: 'Closed by Admin after resolution approval and final email delivery.'
      });
      await client.query(
        `INSERT INTO ticket_status_history (id, ticket_id, from_status, to_status, changed_by_id, note, created_at, updated_at)
         VALUES ($1, $2, $3, 'Closed', $4, 'Ticket closed by Admin after final resolution email delivery.', $5, $5)`,
        [crypto.randomUUID(), req.params.id, current.status, req.user.id, nowIso]
      );
      await recordAuditLog(
        {
          ticketId: req.params.id,
          ticketNumber: current.ticket_number,
          action: 'TICKET_CLOSED',
          actorId: req.user.id,
          actorLabel: req.user.fullName,
          requestId: req.requestId,
          details: 'Admin confirmed closure after resolution approval and SMTP delivery confirmation.',
          metadata: { resolutionId: resolution.id }
        },
        client
      );
      return getTicketById(req.params.id, client);
    });

    if (!updated) throw new NotFoundError('Ticket not found.');

    if (updated.requester_id) {
      await createInAppNotification({
        ticketId: updated.id,
        createdById: req.user.id,
        recipientUserId: updated.requester_id,
        recipientRole: 'employee',
        eventType: 'ticket_closed',
        severity: 'Info',
        title: `Ticket ${updated.ticket_number} closed`,
        message: 'Your support ticket has been resolved and closed. Contact IT Support if you need further help.',
        affectedService: updated.title,
        idempotencyKey: `notif:closed:${updated.id}`
      });
    }

    return res.status(200).json({
      success: true,
      message: `Ticket ${updated.ticket_number} has been closed.`,
      ticket: updated
    });
  })
);

// Archive (default) or permanently delete ticket (Admin only)
router.delete(
  '/:id',
  requireAuth,
  requireRole('admin'),
  validate(idParamSchema, 'params'),
  asyncHandler(async (req, res) => {
    const hardDelete = req.query.permanent === 'true';
    if (hardDelete && getDbClient() === 'postgres') {
      throw new ForbiddenError('Permanent ticket deletion is disabled under PostgreSQL. Use soft archive instead.');
    }
    const result = await archiveTicket(req.params.id, {
      actor: req.user,
      hardDelete,
      requestId: req.requestId
    });
    if (!result) throw new NotFoundError('Ticket not found.');

    return res.status(200).json({
      success: true,
      message: hardDelete ? 'Ticket permanently deleted.' : 'Ticket archived.',
      ...result
    });
  })
);

module.exports = router;
