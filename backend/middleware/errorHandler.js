/**
 * Centralized Express 404 & global error handler.
 * Standard response envelope:
 *   { success: false, error: { code, message, details? }, requestId }
 *
 * Never leaks stack traces, database credentials, or API keys to clients.
 */
const logger = require('../utils/logger');
const { AppError, NotFoundError } = require('../utils/errors');

function mapPostgresError(err) {
  if (!err || !err.code) return null;
  switch (err.code) {
    case '23505':
      return { statusCode: 409, code: 'UNIQUE_VIOLATION', message: 'A record with that unique value already exists.' };
    case '23503':
      return { statusCode: 400, code: 'INVALID_REFERENCE', message: 'Referenced record does not exist.' };
    case '22P02':
      return { statusCode: 400, code: 'INVALID_INPUT_SYNTAX', message: 'One or more supplied identifiers or values are malformed.' };
    case '23514':
      return { statusCode: 400, code: 'CONSTRAINT_VIOLATION', message: 'Input violates allowed field values.' };
    case 'ECONNREFUSED':
    case '57P01':
    case '08006':
    case '08001':
    case 'DB_NOT_CONFIGURED':
      return { statusCode: 503, code: 'DATABASE_UNAVAILABLE', message: 'Database service is temporarily unavailable.' };
    default:
      return null;
  }
}

function notFoundHandler(req, res, next) {
  next(new NotFoundError(`Endpoint not found: ${req.method} ${req.originalUrl?.split('?')[0]}`));
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  const requestId = req.requestId || null;

  let statusCode = 500;
  let code = 'INTERNAL_ERROR';
  let message = 'An unexpected server error occurred.';
  let details;

  if (err instanceof AppError) {
    statusCode = err.statusCode;
    code = err.code;
    message = err.expose ? err.message : message;
    details = err.expose ? err.details : undefined;
  } else if (err && err.type === 'entity.parse.failed') {
    statusCode = 400;
    code = 'INVALID_JSON';
    message = 'Request body contains invalid JSON.';
  } else if (err && err.code === 'LIMIT_FILE_SIZE') {
    statusCode = 413;
    code = 'PAYLOAD_TOO_LARGE';
    message = 'Uploaded file exceeds the maximum allowed size.';
  } else {
    const pgMapped = mapPostgresError(err);
    if (pgMapped) {
      statusCode = pgMapped.statusCode;
      code = pgMapped.code;
      message = pgMapped.message;
    } else if (err && Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode < 600) {
      statusCode = err.statusCode;
      if (statusCode < 500) {
        message = err.message || message;
        code = err.code || 'REQUEST_ERROR';
      }
    }
  }

  logger.error('request_error', {
    requestId,
    method: req.method,
    path: req.originalUrl?.split('?')[0],
    statusCode,
    code,
    errorName: err?.name,
    errorCode: err?.code,
    internalMessage: err?.message,
    // Include stack only in non-production logs
    ...(process.env.NODE_ENV !== 'production' ? { stack: err?.stack } : {})
  });

  const payload = {
    success: false,
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {})
    },
    requestId
  };

  if (res.headersSent) return next(err);
  return res.status(statusCode).json(payload);
}

/**
 * Helper to wrap async Express handlers so rejections flow to errorHandler.
 */
function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

module.exports = { errorHandler, notFoundHandler, asyncHandler };
