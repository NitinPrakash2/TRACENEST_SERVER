import { env, getConfigStatus } from './config/env.js';
import { createApp } from './app.js';
import { logger } from './utils/logger.js';

const app = createApp();

app.listen(env.port, () => {
  const status = getConfigStatus();
  logger.info(`TraceNest server running at http://localhost:${env.port}`);
  logger.info(`Swagger UI available at http://localhost:${env.port}/api-docs`);
  logger.info('Config status:', status);
});
