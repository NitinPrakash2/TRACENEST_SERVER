import dotenv from 'dotenv';

dotenv.config();

const toInt = (val, fallback) => {
  const parsed = Number.parseInt(val, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: toInt(process.env.PORT, 5000),
  corsOrigin: process.env.CORS_ORIGIN || '*',
  apiBaseUrl: process.env.API_BASE_URL || `http://localhost:${toInt(process.env.PORT, 5000)}`,

  supabase: {
    url: process.env.SUPABASE_URL || '',
    serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
  },

  firebase: {
    webApiKey: process.env.FIREBASE_WEB_API_KEY || '',
    serviceAccountJson: process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '',
    projectId: process.env.FIREBASE_PROJECT_ID || '',
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL || '',
    privateKey: process.env.FIREBASE_PRIVATE_KEY
      ? process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n')
      : '',
  },

  security: {
    tokenEncryptionKey: process.env.TOKEN_ENCRYPTION_KEY || '',
  },

  github: {
    clientId: process.env.GITHUB_CLIENT_ID || '',
    clientSecret: process.env.GITHUB_CLIENT_SECRET || '',
    callbackUrl:
      process.env.GITHUB_CALLBACK_URL ||
      `http://localhost:${toInt(process.env.PORT, 5000)}/api/github/callback`,
    publicToken: process.env.GITHUB_PUBLIC_TOKEN || '',
    timeoutMs: toInt(process.env.GITHUB_API_TIMEOUT_MS, 20000),
  },

  ai: {
    provider: (process.env.AI_PROVIDER || 'gemini').toLowerCase(),
    apiKey: process.env.AI_API_KEY || '',
    model: process.env.AI_MODEL || 'gemini-3.8-flash',
  },

  analysis: {
    maxFiles: toInt(process.env.ANALYSIS_MAX_FILES, 500),
    maxFileBytes: toInt(process.env.ANALYSIS_MAX_FILE_BYTES, 250000),
  },

  redis: {
    url: process.env.REDIS_URL || '',
    defaultTtlSeconds: toInt(process.env.REDIS_CACHE_TTL_SECONDS, 120),
  },
};

export function getConfigStatus() {
  return {
    supabase: Boolean(env.supabase.url && env.supabase.serviceRoleKey),
    firebase: Boolean(
      env.firebase.serviceAccountJson ||
        (env.firebase.projectId && env.firebase.clientEmail && env.firebase.privateKey)
    ),
    firebaseWebApiKey: Boolean(env.firebase.webApiKey),
    githubOAuth: Boolean(env.github.clientId && env.github.clientSecret),
    encryptionKey: /^[0-9a-fA-F]{64}$/.test(env.security.tokenEncryptionKey),
    aiProvider: Boolean(env.ai.apiKey),
    redis: Boolean(env.redis.url),
  };
}
