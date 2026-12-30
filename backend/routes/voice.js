/**
 * Voice Intake & Audio Routes (all authenticated):
 *   POST /api/transcribe
 *   POST /api/tickets/extract
 *   POST /api/transcript            (E2E atomic transaction with idempotency)
 *   GET  /api/transcripts/:id/audio (restricted raw audio stream; ownership checked)
 */
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const { z } = require('zod');
const { requireAuth, canAccessTicket } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { asyncHandler } = require('../middleware/errorHandler');
const { MAX_UPLOAD_BYTES, validateAudioUpload } = require('../services/audioValidation');
const { saveRawAudio, removeRawAudio, getReadableAudioStream } = require('../services/audioStorage');
const { transcribeAudioBuffer } = require('../services/transcriptionService');
const { extractTicketInfo } = require('../services/extractionService');
const { redactWithSummary, redactWordTimestamps } = require('../services/piiService');
const { query, withTransaction } = require('../db/pool');
const { createTicketTx, getTicketById, getTicketByIdempotencyKey } = require('../db/repositories/ticketRepo');
const { createInAppNotification } = require('../services/notificationService');
const { sendTicketCreatedAdminEmail } = require('../services/emailService');
const { NotFoundError, ForbiddenError, ConflictError, PayloadTooLargeError } = require('../utils/errors');

const router = express.Router();

const aiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.AI_RATE_LIMIT_PER_MIN || 20),
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: { code: 'RATE_LIMITED', message: 'Too many AI processing requests. Please wait a moment.' }
  }
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 }
});

function handleSingleAudio(req, res, next) {
  upload.single('audio')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return next(new PayloadTooLargeError(`Audio file exceeds maximum size limit (${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))}MB).`));
      }
      return next(err);
    }
    return next();
  });
}

const extractSchema = z.object({
  transcript: z.string().trim().min(1, 'Transcript text is required for ticket extraction.').max(20000),
  transcriptId: z.string().uuid().optional().nullable()
});

const uuidParamSchema = z.object({
  id: z.string().uuid('Invalid transcript ID.')
});

function readIdempotencyKey(req) {
  const raw = req.headers['idempotency-key'];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return /^[A-Za-z0-9:_-]{8,128}$/.test(trimmed) ? trimmed : null;
}

// Stage 1: Upload + Validate + Whisper Transcribe + Redact Text & Words + Persist
router.post(
  '/transcribe',
  requireAuth,
  aiLimiter,
  handleSingleAudio,
  asyncHandler(async (req, res) => {
    const validation = validateAudioUpload(req.file);

    const stt = await transcribeAudioBuffer(req.file.buffer, req.file.originalname, validation.mimeType);

    // Redact BOTH transcript text AND word-level timestamps before persistence/response
    const textRedaction = redactWithSummary(stt.text, { maskContacts: true });
    const redactedWords = redactWordTimestamps(stt.words, { maskContacts: true });

    const { storageKey } = await saveRawAudio(req.file.buffer, validation.ext);

    let transcriptRow;
    try {
      const trId = crypto.randomUUID();
      const nowIso = new Date().toISOString();
      const insertRes = await query(
        `INSERT INTO transcripts (
           id, user_id, file_name, mime_type, file_size_bytes, storage_key,
           audio_anonymized, raw_text, language, duration_seconds,
           word_timestamps, redaction_stats, provider, model, status, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           FALSE, $7, $8, $9,
           $10, $11, $12, $13, 'Success', $14, $14
         )
         RETURNING id, file_name, language, duration_seconds, word_timestamps, created_at`,
        [
          trId,
          req.user.id,
          req.file.originalname,
          validation.mimeType,
          validation.sizeBytes,
          storageKey,
          textRedaction.text,
          stt.language,
          stt.duration,
          JSON.stringify(redactedWords),
          JSON.stringify(textRedaction.counts),
          stt.provider,
          stt.model,
          nowIso
        ]
      );
      transcriptRow = insertRes.rows[0];
    } catch (dbErr) {
      await removeRawAudio(storageKey);
      throw dbErr;
    }

    return res.status(200).json({
      success: true,
      transcriptId: transcriptRow.id,
      transcript: textRedaction.text,
      text: textRedaction.text,
      language: stt.language,
      duration: stt.duration,
      wordTimestamps: redactedWords,
      provider: stt.provider,
      model: stt.model,
      redactionCounts: textRedaction.counts,
      audioAnonymized: false
    });
  })
);

// Stage 2: Extract structured ITIL ticket from transcript text
router.post(
  '/tickets/extract',
  requireAuth,
  aiLimiter,
  validate(extractSchema),
  asyncHandler(async (req, res) => {
    const idempotencyKey = readIdempotencyKey(req);
    if (idempotencyKey) {
      const existing = await getTicketByIdempotencyKey(idempotencyKey);
      if (existing) {
        if (!canAccessTicket(req.user, existing)) {
          throw new ConflictError('Idempotency key is already in use.');
        }
        return res.status(200).json({
          success: true,
          duplicate: true,
          ticketId: existing.id,
          ticketNumber: existing.ticket_number,
          slaDueAt: existing.sla_due_at,
          ticket: existing
        });
      }
    }

    const { transcript, transcriptId } = req.body;
    if (transcriptId) {
      const trRes = await query('SELECT id, user_id FROM transcripts WHERE id = $1', [transcriptId]);
      if (trRes.rowCount === 0) {
        throw new NotFoundError('Referenced transcriptId was not found.');
      }
      if (req.user.role === 'employee' && trRes.rows[0].user_id !== req.user.id) {
        throw new ForbiddenError('You cannot create a ticket from another user\'s transcript.');
      }
    }

    // Pass RAW transcript to extractTicketInfo so it extracts contacts first, then redacts before LLM
    const aiResponse = await extractTicketInfo(transcript);

    const { ticket } = await withTransaction((client) =>
      createTicketTx(client, {
        requesterId: req.user.id,
        requesterName: aiResponse.employee_name || req.user.fullName,
        requesterEmail: aiResponse.email || req.user.email,
        requesterPhone: aiResponse.mobile_number || null,
        employeeCode: aiResponse.employee_id || req.user.employeeCode || null,
        transcriptId: transcriptId || null,
        title: aiResponse.title,
        description: aiResponse.description,
        category: aiResponse.category,
        priority: aiResponse.priority,
        status: 'Open',
        assignedTeam: aiResponse.assigned_team,
        sentiment: aiResponse.sentiment,
        customerEmotion: aiResponse.customer_emotion,
        summary: aiResponse.summary,
        suggestedResolution: aiResponse.suggested_resolution,
        canAutoResolve: aiResponse.can_auto_resolve,
        runbookAction: aiResponse.runbook_action,
        extractionSource: aiResponse.extractionSource,
        extractionModel: aiResponse.extractionModel,
        isHeuristic: aiResponse.isHeuristic,
        idempotencyKey,
        actorId: req.user.id,
        actorLabel: req.user.fullName,
        requestId: req.requestId,
        auditAction: 'INGESTED_VIA_VOICE'
      })
    );

    const fullTicket = await getTicketById(ticket.id);

    return res.status(201).json({
      success: true,
      ticketId: fullTicket.id,
      ticketNumber: fullTicket.ticket_number,
      analysis: aiResponse,
      slaDueAt: fullTicket.sla_due_at,
      ticket: fullTicket,
      isHeuristic: Boolean(aiResponse.isHeuristic),
      extractionSource: aiResponse.extractionSource,
      extractionModel: aiResponse.extractionModel,
      warning: aiResponse.warning || null
    });
  })
);

// Combined E2E Pipeline: Audio -> Validate -> Transcribe -> Redact -> Extract -> PG Transaction
router.post(
  '/transcript',
  requireAuth,
  aiLimiter,
  handleSingleAudio,
  asyncHandler(async (req, res) => {
    const idempotencyKey = readIdempotencyKey(req);
    if (idempotencyKey) {
      const existing = await getTicketByIdempotencyKey(idempotencyKey);
      if (existing) {
        if (!canAccessTicket(req.user, existing)) {
          throw new ConflictError('Idempotency key is already in use.');
        }
        return res.status(200).json({
          success: true,
          duplicate: true,
          ticketId: existing.id,
          ticketNumber: existing.ticket_number,
          transcriptId: existing.transcript_id,
          transcript: existing.raw_text,
          wordTimestamps: existing.detailed_payload?.words || [],
          slaDueAt: existing.sla_due_at,
          ticket: existing
        });
      }
    }

    const validation = validateAudioUpload(req.file);
    const stt = await transcribeAudioBuffer(req.file.buffer, req.file.originalname, validation.mimeType);

    // Extract contact info BEFORE redacting text/words
    const aiResponse = await extractTicketInfo(stt.text);
    const textRedaction = redactWithSummary(stt.text, { maskContacts: true });
    const redactedWords = redactWordTimestamps(stt.words, { maskContacts: true });

    const { storageKey } = await saveRawAudio(req.file.buffer, validation.ext);

    let createdTicketId;
    let createdTranscriptId;

    try {
      const txResult = await withTransaction(async (client) => {
        const newTrId = crypto.randomUUID();
        const nowIso = new Date().toISOString();
        const trRes = await client.query(
          `INSERT INTO transcripts (
             id, user_id, file_name, mime_type, file_size_bytes, storage_key,
             audio_anonymized, raw_text, language, duration_seconds,
             word_timestamps, redaction_stats, provider, model, status, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             FALSE, $7, $8, $9,
             $10, $11, $12, $13, 'Success', $14, $14
           )
           RETURNING id`,
          [
            newTrId,
            req.user.id,
            req.file.originalname,
            validation.mimeType,
            validation.sizeBytes,
            storageKey,
            textRedaction.text,
            stt.language,
            stt.duration,
            JSON.stringify(redactedWords),
            JSON.stringify(textRedaction.counts),
            stt.provider,
            stt.model,
            nowIso
          ]
        );

        const trId = trRes.rows[0].id;
        const { ticket } = await createTicketTx(client, {
          requesterId: req.user.id,
          requesterName: aiResponse.employee_name || req.user.fullName,
          requesterEmail: aiResponse.email || req.user.email,
          requesterPhone: aiResponse.mobile_number || null,
          employeeCode: aiResponse.employee_id || req.user.employeeCode || null,
          transcriptId: trId,
          title: aiResponse.title,
          description: aiResponse.description,
          category: aiResponse.category,
          priority: aiResponse.priority,
          status: 'Open',
          assignedTeam: aiResponse.assigned_team,
          sentiment: aiResponse.sentiment,
          customerEmotion: aiResponse.customer_emotion,
          summary: aiResponse.summary,
          suggestedResolution: aiResponse.suggested_resolution,
          canAutoResolve: aiResponse.can_auto_resolve,
          runbookAction: aiResponse.runbook_action,
          extractionSource: aiResponse.extractionSource,
          extractionModel: aiResponse.extractionModel,
          isHeuristic: aiResponse.isHeuristic,
          idempotencyKey,
          actorId: req.user.id,
          actorLabel: req.user.fullName,
          requestId: req.requestId,
          auditAction: 'INGESTED_VIA_VOICE'
        });
        return { ticketId: ticket.id, transcriptId: trId };
      });
      createdTicketId = txResult.ticketId;
      createdTranscriptId = txResult.transcriptId;
    } catch (err) {
      await removeRawAudio(storageKey);
      throw err;
    }

    const fullTicket = await getTicketById(createdTicketId);

    // Notify Admin & Employee in-app and send Admin email (safe, never discards voice ticket)
    await Promise.all([
      createInAppNotification({
        ticketId: fullTicket.id,
        createdById: req.user.id,
        recipientRole: 'admin',
        eventType: 'ticket_created_admin',
        severity: fullTicket.priority === 'Critical' ? 'Critical' : fullTicket.priority === 'High' ? 'High' : 'Info',
        title: `New voice ticket created: ${fullTicket.ticket_number}`,
        message: `${req.user.fullName} submitted a ${fullTicket.priority} ${fullTicket.category} ticket via Voice Studio: ${fullTicket.title}`,
        affectedService: fullTicket.category,
        idempotencyKey: `notif:ticket_created_admin:${fullTicket.id}`
      }),
      createInAppNotification({
        ticketId: fullTicket.id,
        createdById: req.user.id,
        recipientUserId: req.user.id,
        recipientRole: 'employee',
        eventType: 'ticket_created_employee',
        severity: 'Info',
        title: `Ticket ${fullTicket.ticket_number} submitted`,
        message: `Your voice ticket "${fullTicket.title}" has been received and is awaiting Admin assignment.`,
        affectedService: fullTicket.category,
        idempotencyKey: `notif:ticket_created_employee:${fullTicket.id}`
      })
    ]);
    await sendTicketCreatedAdminEmail({ ticket: fullTicket });

    return res.status(201).json({
      success: true,
      ticketId: fullTicket.id,
      ticketNumber: fullTicket.ticket_number,
      transcriptId: createdTranscriptId,
      transcript: textRedaction.text,
      language: stt.language,
      duration: stt.duration,
      wordTimestamps: redactedWords,
      analysis: aiResponse,
      slaDueAt: fullTicket.sla_due_at,
      ticket: fullTicket,
      isHeuristic: Boolean(aiResponse.isHeuristic),
      extractionSource: aiResponse.extractionSource,
      extractionModel: aiResponse.extractionModel,
      warning: aiResponse.warning || null,
      audioAnonymized: false
    });
  })
);

// Restricted Raw Audio Streaming (explicitly authenticated + ownership verified)
router.get(
  '/transcripts/:id/audio',
  requireAuth,
  validate(uuidParamSchema, 'params'),
  asyncHandler(async (req, res) => {
    const trRes = await query(
      `SELECT tr.id, tr.user_id, tr.storage_key, tr.mime_type, tr.file_name, t.requester_id
       FROM transcripts tr
       LEFT JOIN tickets t ON t.transcript_id = tr.id
       WHERE tr.id = $1
       LIMIT 1`,
      [req.params.id]
    );
    if (trRes.rowCount === 0) {
      throw new NotFoundError('Transcript audio record not found.');
    }
    const row = trRes.rows[0];
    const isOwner = row.user_id === req.user.id || (row.requester_id && canAccessTicket(req.user, { requester_id: row.requester_id }));
    if (req.user.role === 'employee' && !isOwner) {
      throw new ForbiddenError('You do not have permission to access this audio recording.');
    }
    if (!row.storage_key) {
      throw new NotFoundError('Raw audio recording is not stored for this transcript.');
    }

    const audioObj = getReadableAudioStream(row.storage_key);
    if (!audioObj) {
      throw new NotFoundError('Audio file could not be located on storage.');
    }

    res.setHeader('Content-Type', row.mime_type || 'audio/wav');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Audio-Anonymized', 'false');
    audioObj.stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
    });
    return audioObj.stream.pipe(res);
  })
);

module.exports = router;
