/**
 * SmartDesk AI — Express Cognitive ITSM API Server (Phase 1 Unified PostgreSQL Architecture)
 */
const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');

require('dotenv').config({ path: path.join(__dirname, '.env') });
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const { requestContext } = require('./middleware/requestContext');
const { errorHandler, notFoundHandler } = require('./middleware/errorHandler');
const authRoutes = require('./routes/auth');
const adminUsersRoutes = require('./routes/adminUsers');
const voiceRoutes = require('./routes/voice');
const ticketRoutes = require('./routes/tickets');
const operationsRoutes = require('./routes/operations');
const { checkHealth, closePool } = require('./db/pool');
const logger = require('./utils/logger');

function buildCorsOptions() {
  const configured = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)
    : ['http://localhost:3000', 'http://127.0.0.1:3000'];

  return {
    origin(origin, callback) {
      // Allow server-to-server / curl / same-origin proxy requests with no Origin header
      if (!origin || configured.includes(origin)) {
        return callback(null, true);
      }
      const err = new Error('Origin not allowed by CORS policy.');
      err.statusCode = 403;
      err.code = 'CORS_DENIED';
      return callback(err);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Request-Id']
  };
}

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  if (process.env.TRUST_PROXY === 'true') {
    app.set('trust proxy', 1);
  }

  app.use(helmet({
    crossOriginResourcePolicy: { policy: 'same-site' }
  }));
  app.use(cors(buildCorsOptions()));
  app.use(cookieParser());
  app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || '2mb' }));
  app.use(requestContext);

  const generalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: Number(process.env.API_RATE_LIMIT_MAX || 300),
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      error: { code: 'RATE_LIMITED', message: 'Too many requests. Please try again later.' }
    }
  });
  app.use('/api', generalLimiter);

  // Minimal root endpoint
  app.get('/', (req, res) => {
    res.status(200).json({
      service: 'SmartDesk AI Cognitive ITSM Backend',
      status: 'online',
      healthEndpoint: '/api/health'
    });
  });

  // Mount API routes
  app.use('/api/auth', authRoutes);
  app.use('/api/users', adminUsersRoutes);
  app.use('/api', voiceRoutes);
  app.use('/api/tickets', ticketRoutes);
  app.use('/api', operationsRoutes);

  // 404 & global centralized error handler
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

const app = createApp();
const PORT = Number(process.env.PORT || 5000);

if (require.main === module) {
  (async () => {
    const dbHealth = await checkHealth();
    if (!dbHealth.ok) {
      logger.warn('startup_database_unavailable', { client: dbHealth.client, error: dbHealth.error });
      if (process.env.NODE_ENV === 'production') {
        logger.error('production_database_unavailable_exit', { client: dbHealth.client });
        process.exit(1);
      }
    } else {
      logger.info('startup_database_connected', { client: dbHealth.client, serverTimeUtc: dbHealth.serverTimeUtc });
    }

    const server = app.listen(PORT, () => {
      logger.info('server_started', { port: PORT, nodeEnv: process.env.NODE_ENV || 'development' });
    });

    const shutdown = async (signal) => {
      logger.info('server_shutdown_start', { signal });
      server.close(async () => {
        await closePool().catch(() => {});
        logger.info('server_shutdown_complete');
        process.exit(0);
      });
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  })();
}

module.exports = { app, createApp };
