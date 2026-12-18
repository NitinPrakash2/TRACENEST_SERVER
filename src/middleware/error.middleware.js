import { sendError } from '../utils/response.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

export function notFoundHandler(req, _res, next) {
  next(new AppError(`Route not found: ${req.method} ${req.originalUrl}`, 404, 'NOT_FOUND'));
}

export function errorHandler(err, req, res, _next) {
  if (!(err instanceof AppError) && err.statusCode === undefined) {
    logger.error(`${req.method} ${req.originalUrl} -> ${err.message}`, err.stack);
  }
  return sendError(res, err);
}
