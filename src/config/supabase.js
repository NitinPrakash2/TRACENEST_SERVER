import { createClient } from '@supabase/supabase-js';
import { env } from './env.js';
import { AppError } from '../utils/errors.js';

let supabaseClient = null;

export function isSupabaseConfigured() {
  return Boolean(env.supabase.url && env.supabase.serviceRoleKey);
}

export function getSupabase() {
  if (!isSupabaseConfigured()) {
    throw new AppError(
      'Supabase is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.',
      503,
      'SUPABASE_NOT_CONFIGURED'
    );
  }

  if (!supabaseClient) {
    supabaseClient = createClient(env.supabase.url, env.supabase.serviceRoleKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    });
  }

  return supabaseClient;
}
