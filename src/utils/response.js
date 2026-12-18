export function sendSuccess(res, data = null, message = 'OK', statusCode = 200, meta = undefined) {
  const body = {
    success: true,
    message,
    data,
  };
  if (meta !== undefined) {
    body.meta = meta;
  }
  return res.status(statusCode).json(body);
}

export function sendError(res, err) {
  const statusCode = err.statusCode || 500;
  const body = {
    success: false,
    error: {
      code: err.code || 'INTERNAL_ERROR',
      message: err.message || 'Internal server error',
    },
  };
  if (err.details) {
    body.error.details = err.details;
  }
  return res.status(statusCode).json(body);
}
