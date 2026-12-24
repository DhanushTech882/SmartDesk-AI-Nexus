/**
 * Attaches a unique X-Request-Id header and logs structured request completion metadata.
 */
const crypto = require('crypto');
const logger = require('../utils/logger');

function requestContext(req, res, next) {
  const incomingId = req.headers['x-request-id'];
  const requestId = typeof incomingId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(incomingId)
    ? incomingId
    : crypto.randomUUID();

  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  const startedAt = Date.now();
  res.on('finish', () => {
    logger.info('http_request', {
      requestId,
      method: req.method,
      path: req.originalUrl?.split('?')[0] || req.path,
      statusCode: res.statusCode,
      durationMs: Date.now() - startedAt,
      userId: req.user?.id || null,
      role: req.user?.role || null
    });
  });

  next();
}

module.exports = { requestContext };
