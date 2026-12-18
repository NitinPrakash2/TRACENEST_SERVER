import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { AppError } from './errors.js';

const ALGORITHM = 'aes-256-gcm';

function getKeyBuffer() {
  const key = env.security.tokenEncryptionKey;
  if (!/^[0-9a-fA-F]{64}$/.test(key)) {
    throw new AppError(
      'TOKEN_ENCRYPTION_KEY must be a 64-character hex string (32 bytes) to encrypt GitHub tokens.',
      503,
      'ENCRYPTION_KEY_MISSING'
    );
  }
  return Buffer.from(key, 'hex');
}

export function encryptToken(plainText) {
  if (!plainText) return '';
  const key = getKeyBuffer();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptToken(payload) {
  if (!payload) return '';
  const key = getKeyBuffer();
  const [ivHex, tagHex, dataHex] = payload.split(':');
  if (!ivHex || !tagHex || !dataHex) {
    throw new AppError('Invalid encrypted token format.', 500, 'TOKEN_DECRYPT_FAILED');
  }
  const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}
