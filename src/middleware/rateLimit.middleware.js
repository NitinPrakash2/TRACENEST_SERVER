import rateLimit from 'express-rate-limit';

function createLimiter({ windowMs, max, code, message }) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({
        success: false,
        error: {
          code,
          message,
        },
      });
    },
  });
}

// GitHub OAuth & PAT connection endpoints (10 req / 15 min)
export const oauthLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  code: 'OAUTH_RATE_LIMITED',
  message: 'Too many OAuth requests. Please wait a few minutes before trying again.',
});

// Auth login, register, and token refresh endpoints (15 req / 15 min)
export const authLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  code: 'AUTH_RATE_LIMITED',
  message: 'Too many authentication attempts. Please try again after 15 minutes.',
});

// OTP send endpoint to protect email quota & prevent spam (5 req / 15 min)
export const otpSendLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
  code: 'OTP_SEND_RATE_LIMITED',
  message: 'Too many OTP requests. Please wait before requesting another code.',
});

// OTP verify & password reset endpoints to prevent brute-force (10 req / 15 min)
export const otpVerifyLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  code: 'OTP_VERIFY_RATE_LIMITED',
  message: 'Too many verification attempts. Please wait 15 minutes and try again.',
});
