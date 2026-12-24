/**
 * Ticket CRUD & Lifecycle Routes (strictly authenticated + ownership enforced in SQL).
 */
const express = require('express');
const { z } = require('zod');
const {
  PRIORITIES,
  STATUSES,
  CATEGORIES,
  DEPARTMENTS,
  normalizeCategory,
  normalizePriority,
  normalizeStatus,
  defaultTeamForCategory
} = require('../constants/itsm');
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
  archiveTicket
} = require('../db/repositories/ticketRepo');
const { NotFoundError, ForbiddenError, ValidationError } = require('../utils/errors');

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
  isInternal: z.boolean().optional()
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

    return res.status(201).json({
      success: true,
      id: ticket.id,
      ticketId: ticket.id,
      ticketNumber: ticket.ticket_number,
      slaDueAt: ticket.sla_due_at,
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
      requestId: req.requestId
    });

    return res.status(201).json({ success: true, comment });
  })
);

// Assign ticket to team / agent (Agent / Admin only)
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

// Archive (default) or permanently delete ticket (Admin only)
router.delete(
  '/:id',
  requireAuth,
  requireRole('admin'),
  validate(idParamSchema, 'params'),
  asyncHandler(async (req, res) => {
    const hardDelete = req.query.permanent === 'true';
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
