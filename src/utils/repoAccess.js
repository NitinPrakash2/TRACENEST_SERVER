import { getSupabase } from '../config/supabase.js';
import { AppError } from './errors.js';

export async function getOwnedRepository(repoId, userId) {
  const supabase = getSupabase();
  const { data: repo, error } = await supabase
    .from('repositories')
    .select('*')
    .eq('id', repoId)
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    throw new AppError(`Database error: ${error.message}`, 500, 'DB_ERROR');
  }
  if (!repo) {
    throw new AppError('Repository not found or access denied.', 404, 'REPOSITORY_NOT_FOUND');
  }
  return repo;
}
