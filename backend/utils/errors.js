/**
 * Standardized application error hierarchy for Express routes & services.
 */

class AppError extends Error {
  constructor(message, { statusCode = 500, code = 'INTERNAL_ERROR', details = undefined, expose = false } = {}) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.expose = expose || statusCode < 500;
    Error.captureStackTrace?.(this, this.constructor);
  }
}

class ValidationError extends AppError {
  constructor(message = 'Validation failed.', details = undefined) {
    super(message, { statusCode: 400, code: 'VALIDATION_ERROR', details, expose: true });
  }
}

class UnauthorizedError extends AppError {
  constructor(message = 'Authentication required.') {
    super(message, { statusCode: 401, code: 'UNAUTHORIZED', expose: true });
  }
}

class ForbiddenError extends AppError {
  constructor(message = 'You do not have permission to perform this action.') {
    super(message, { statusCode: 403, code: 'FORBIDDEN', expose: true });
  }
}

class NotFoundError extends AppError {
  constructor(message = 'Requested resource was not found.') {
    super(message, { statusCode: 404, code: 'NOT_FOUND', expose: true });
  }
}

class ConflictError extends AppError {
  constructor(message = 'Resource conflict.', details = undefined) {
    super(message, { statusCode: 409, code: 'CONFLICT', details, expose: true });
  }
}

class UnsupportedMediaError extends AppError {
  constructor(message = 'Unsupported media type.') {
    super(message, { statusCode: 415, code: 'UNSUPPORTED_MEDIA_TYPE', expose: true });
  }
}

class PayloadTooLargeError extends AppError {
  constructor(message = 'Uploaded file exceeds maximum allowed size.') {
    super(message, { statusCode: 413, code: 'PAYLOAD_TOO_LARGE', expose: true });
  }
}

class UnprocessableError extends AppError {
  constructor(message = 'Unable to process supplied content.') {
    super(message, { statusCode: 422, code: 'UNPROCESSABLE_ENTITY', expose: true });
  }
}

class RateLimitError extends AppError {
  constructor(message = 'Too many requests. Please try again later.', details = undefined) {
    super(message, { statusCode: 429, code: 'RATE_LIMITED', details, expose: true });
  }
}

class ExternalServiceError extends AppError {
  constructor(message = 'Upstream AI service failed.', { statusCode = 502, code = 'EXTERNAL_SERVICE_ERROR' } = {}) {
    super(message, { statusCode, code, expose: true });
  }
}

class DatabaseError extends AppError {
  constructor(message = 'Database operation failed.', { statusCode = 500, code = 'DATABASE_ERROR' } = {}) {
    super(message, { statusCode, code, expose: false });
  }
}

module.exports = {
  AppError,
  ValidationError,
  UnauthorizedError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
  UnsupportedMediaError,
  PayloadTooLargeError,
  UnprocessableError,
  RateLimitError,
  ExternalServiceError,
  DatabaseError
};
