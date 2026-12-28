import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import rateLimit from 'express-rate-limit';
import swaggerUi from 'swagger-ui-express';
import { env } from './config/env.js';
import { swaggerSpec } from './config/swagger.js';
import { errorHandler, notFoundHandler } from './middleware/error.middleware.js';
import { brotliCompression } from './middleware/compression.middleware.js';
import { apiTimeout } from './middleware/timeout.middleware.js';
import { openTelemetryTracing } from './middleware/tracing.middleware.js';

import healthRoutes from './routes/health.routes.js';
import authRoutes from './routes/auth.routes.js';
import githubRoutes from './routes/github.routes.js';
import repositoriesRoutes from './routes/repositories.routes.js';
import codebaseRoutes from './routes/codebase.routes.js';
import apisRoutes from './routes/apis.routes.js';
import databaseRoutes from './routes/database.routes.js';
import impactRoutes from './routes/impact.routes.js';
import prsRoutes from './routes/prs.routes.js';
import assistantRoutes from './routes/assistant.routes.js';
import bugsRoutes from './routes/bugs.routes.js';
import testsRoutes from './routes/tests.routes.js';
import dashboardRoutes from './routes/dashboard.routes.js';
import backupsRoutes from './routes/backups.routes.js';

export function createApp() {
  const app = express();

  // Trust first reverse proxy / load balancer (Nginx, Cloudflare, ALB, Render, Railway)
  // Ensures accurate client IP for rate limiting and proper Secure cookie handling
  app.set('trust proxy', 1);

  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(openTelemetryTracing());
  app.use(apiTimeout());
  app.use(brotliCompression());
  app.use(
    cors({
      origin: env.corsOrigin === '*' ? true : env.corsOrigin.split(',').map((s) => s.trim()),
      credentials: true,
    })
  );
  app.use(express.json({ limit: '5mb' }));
  app.use(express.urlencoded({ extended: true }));
  app.use(morgan(env.nodeEnv === 'production' ? 'combined' : 'dev'));

  // Basic API rate limiting
  app.use(
    '/api',
    rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 300,
      standardHeaders: true,
      legacyHeaders: false,
    })
  );

  // Root info
  app.get('/', (_req, res) => {
    res.json({
      name: 'TraceNest API',
      philosophy: 'Understand the Code. Discover the Connections. Predict the Impact.',
      docs: `${env.apiBaseUrl}/api-docs`,
      openApiJson: `${env.apiBaseUrl}/api-docs.json`,
      health: `${env.apiBaseUrl}/api/health`,
    });
  });

  // Swagger OpenAPI docs
  app.get('/api-docs.json', (_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.send(swaggerSpec);
  });
  app.use(
    '/api-docs',
    swaggerUi.serve,
    swaggerUi.setup(swaggerSpec, {
      customSiteTitle: 'TraceNest API Docs',
      swaggerOptions: {
        persistAuthorization: true,
      },
    })
  );

  // API Routes
  app.use('/api/health', healthRoutes);
  app.use('/api/backups', backupsRoutes);
  app.use('/api/auth', authRoutes);
  app.use('/api/github', githubRoutes);
  app.use('/api/repositories', repositoriesRoutes);

  // Repository-scoped Intelligence Routes
  app.use('/api/repositories/:repoId/codebase', codebaseRoutes);
  app.use('/api/repositories/:repoId/apis', apisRoutes);
  app.use('/api/repositories/:repoId/database', databaseRoutes);
  app.use('/api/repositories/:repoId/impact', impactRoutes);
  app.use('/api/repositories/:repoId/prs', prsRoutes);
  app.use('/api/repositories/:repoId/assistant', assistantRoutes);
  app.use('/api/repositories/:repoId/bugs', bugsRoutes);
  app.use('/api/repositories/:repoId/tests', testsRoutes);
  app.use('/api/repositories/:repoId/dashboard', dashboardRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
