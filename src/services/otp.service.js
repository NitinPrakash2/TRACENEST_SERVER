import crypto from 'node:crypto';
import nodemailer from 'nodemailer';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

let gmailTransporter = null;

function getGmailTransporter() {
  const user = process.env.GMAIL_USER || '';
  const pass = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
  if (!user || !pass) return null;
  if (!gmailTransporter) {
    gmailTransporter = nodemailer.createTransport({
      service: 'gmail',
      auth: { user, pass },
    });
  }
  return { transporter: gmailTransporter, user };
}

const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
const TOKEN_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;

const otpStore = new Map(); // key: `${purpose}:${email}` -> { hash, expiresAt, attempts }
const tokenStore = new Map(); // key: token -> { email, purpose, expiresAt }

function normalizeEmail(email = '') {
  return String(email).trim().toLowerCase();
}

function hashOtp(otp, email) {
  return crypto.createHash('sha256').update(`${otp}:${normalizeEmail(email)}`).digest('hex');
}

function pruneExpired() {
  const now = Date.now();
  for (const [k, v] of otpStore.entries()) {
    if (v.expiresAt <= now) otpStore.delete(k);
  }
  for (const [k, v] of tokenStore.entries()) {
    if (v.expiresAt <= now) tokenStore.delete(k);
  }
}

async function sendOtpEmail({ to, otp, purpose }) {
  const subject =
    purpose === 'reset_password'
      ? `TraceNest Password Reset OTP: ${otp}`
      : `Verify your TraceNest email: ${otp}`;
  const heading =
    purpose === 'reset_password' ? 'Reset your password' : 'Verify your email address';
  const html = `
    <div style="font-family:Inter,Arial,sans-serif;max-width:460px;margin:0 auto;padding:28px;border:1px solid #e5e7eb;border-radius:16px;background:#ffffff">
      <h2 style="margin:0 0 8px;color:#111827;font-size:20px">${heading}</h2>
      <p style="margin:0 0 20px;color:#6b7280;font-size:14px;line-height:1.5">Use the 6-digit verification code below for your TraceNest account. It expires in 10 minutes.</p>
      <div style="font-size:32px;font-weight:700;letter-spacing:10px;text-align:center;padding:16px;background:#f5f3ff;color:#5145a8;border-radius:12px;font-family:ui-monospace,monospace">${otp}</div>
      <p style="margin:20px 0 0;color:#9ca3af;font-size:12px">If you didn't request this, you can safely ignore this email.</p>
    </div>
  `;

  // Priority 1: Gmail App Password SMTP (free, delivers to ANY user inbox!)
  const gmail = getGmailTransporter();
  if (gmail) {
    try {
      await gmail.transporter.sendMail({
        from: process.env.EMAIL_FROM || `TraceNest <${gmail.user}>`,
        to,
        subject,
        html,
      });
      logger.info(`[OTP GMAIL] Sent ${purpose} OTP to ${to}`);
      return { delivered: true, channel: 'gmail' };
    } catch (err) {
      logger.warn(`Gmail SMTP failed: ${err.message}`);
    }
  }

  // Priority 2: Resend API (optional)
  const resendKey = process.env.RESEND_API_KEY || '';
  const fromEmail = process.env.EMAIL_FROM || 'TraceNest <onboarding@resend.dev>';
  if (resendKey) {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: fromEmail,
          to: [to],
          subject,
          html,
        }),
      });
      if (res.ok) return { delivered: true, channel: 'resend' };
      const errText = await res.text().catch(() => '');
      logger.warn(`Resend email failed (${res.status}): ${errText}`);
    } catch (err) {
      logger.warn(`Resend email error: ${err.message}`);
    }
  }

  // Fallback for local dev when no email provider API key is configured
  logger.info(`[OTP DEV] purpose=${purpose} email=${to} otp=${otp}`);
  return { delivered: false, channel: 'console' };
}

export async function issueOtp(email, purpose) {
  pruneExpired();
  const norm = normalizeEmail(email);
  const otp = String(crypto.randomInt(100000, 1000000));
  const key = `${purpose}:${norm}`;

  otpStore.set(key, {
    hash: hashOtp(otp, norm),
    expiresAt: Date.now() + OTP_TTL_MS,
    attempts: 0,
  });

  const delivery = await sendOtpEmail({ to: norm, otp, purpose });
  const isProd = process.env.NODE_ENV === 'production';

  return {
    email: norm,
    purpose,
    expiresInSeconds: Math.round(OTP_TTL_MS / 1000),
    deliveredViaEmail: delivery.delivered,
    // Expose devOtp ONLY when no real email provider sent it in non-production dev mode
    ...(delivery.delivered || isProd ? {} : { devOtp: otp }),
  };
}

export function verifyOtpCode(email, otp, purpose) {
  pruneExpired();
  const norm = normalizeEmail(email);
  const key = `${purpose}:${norm}`;
  const entry = otpStore.get(key);

  if (!entry) {
    throw new AppError('OTP expired or not found. Please request a new code.', 400, 'OTP_NOT_FOUND');
  }
  if (entry.attempts >= MAX_ATTEMPTS) {
    otpStore.delete(key);
    throw new AppError('Too many invalid OTP attempts. Please request a new code.', 429, 'OTP_LOCKED');
  }

  const incomingHash = hashOtp(String(otp).trim(), norm);
  if (incomingHash !== entry.hash) {
    entry.attempts += 1;
    throw new AppError(
      `Invalid OTP. ${MAX_ATTEMPTS - entry.attempts} attempt(s) remaining.`,
      400,
      'OTP_INVALID'
    );
  }

  otpStore.delete(key);
  const verificationToken = crypto.randomBytes(24).toString('hex');
  tokenStore.set(verificationToken, {
    email: norm,
    purpose,
    expiresAt: Date.now() + TOKEN_TTL_MS,
  });

  return {
    verificationToken,
    expiresInSeconds: Math.round(TOKEN_TTL_MS / 1000),
  };
}

export function consumeVerificationToken(verificationToken, email, purpose) {
  pruneExpired();
  const norm = normalizeEmail(email);
  const entry = tokenStore.get(verificationToken);

  if (!entry || entry.email !== norm || entry.purpose !== purpose) {
    throw new AppError('Email verification expired or invalid. Please verify OTP again.', 400, 'INVALID_VERIFICATION_TOKEN');
  }
  tokenStore.delete(verificationToken);
  return true;
}
