import { Router } from 'express';
import { getSupabase } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { asyncHandler, AppError } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';
import { getOwnedRepository } from '../utils/repoAccess.js';

const router = Router({ mergeParams: true });

function buildTree(paths) {
  const root = { name: '', type: 'directory', children: [] };
  for (const item of paths) {
    const parts = item.path.split('/');
    let current = root;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const isFile = i === parts.length - 1;
      let existing = current.children.find((c) => c.name === part);
      if (!existing) {
        existing = isFile
          ? {
              name: part,
              path: item.path,
              type: 'file',
              id: item.id,
              language: item.language,
              role: item.role,
              loc: item.loc,
              isEntryPoint: item.is_entry_point,
            }
          : { name: part, type: 'directory', children: [] };
        current.children.push(existing);
      }
      current = existing;
    }
  }
  return root.children;
}

/**
 * @openapi
 * /api/repositories/{repoId}/codebase/tree:
 *   get:
 *     tags: [Codebase Intelligence]
 *     summary: Get repository directory hierarchy tree
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Directory hierarchy
 */
router.get(
  '/tree',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('repo_files')
      .select('id, path, language, role, loc, is_entry_point')
      .eq('repository_id', repo.id)
      .order('path', { ascending: true });

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    return sendSuccess(res, { tree: buildTree(data || []), totalFiles: (data || []).length });
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/codebase/files:
 *   get:
 *     tags: [Codebase Intelligence]
 *     summary: List analyzed source files with optional filters
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: language
 *         schema: { type: string }
 *       - in: query
 *         name: role
 *         schema: { type: string }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: File list
 */
router.get(
  '/files',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    let query = supabase
      .from('repo_files')
      .select('id, path, name, extension, language, loc, size_bytes, role, is_entry_point, is_test_file')
      .eq('repository_id', repo.id)
      .order('path', { ascending: true });

    if (req.query.language) query = query.eq('language', String(req.query.language));
    if (req.query.role) query = query.eq('role', String(req.query.role));
    if (req.query.search) query = query.ilike('path', `%${String(req.query.search)}%`);

    const { data, error } = await query;
    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    return sendSuccess(res, data || []);
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/codebase/files/{fileId}:
 *   get:
 *     tags: [Codebase Intelligence]
 *     summary: Get single file metadata, symbols (functions/classes), and imports
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: path
 *         name: fileId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: File details with symbols and dependencies
 */
router.get(
  '/files/:fileId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();

    const { data: file, error } = await supabase
      .from('repo_files')
      .select('*')
      .eq('id', req.params.fileId)
      .eq('repository_id', repo.id)
      .maybeSingle();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    if (!file) throw new AppError('File not found.', 404, 'FILE_NOT_FOUND');

    const [{ data: symbols = [] }, { data: outgoing = [] }, { data: incoming = [] }] = await Promise.all([
      supabase.from('code_symbols').select('*').eq('file_id', file.id).order('start_line', { ascending: true }),
      supabase.from('file_dependencies').select('*').eq('source_file_id', file.id),
      supabase.from('file_dependencies').select('source_file_id, target_path, line_number, imported_names').eq('target_file_id', file.id),
    ]);

    return sendSuccess(res, { file, symbols, imports: outgoing, importedBy: incoming });
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/codebase/dependency-graph:
 *   get:
 *     tags: [Codebase Intelligence]
 *     summary: Get interactive file dependency graph (nodes and edges)
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Graph nodes and edges
 */
router.get(
  '/dependency-graph',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();

    const [{ data: files = [] }, { data: deps = [] }] = await Promise.all([
      supabase
        .from('repo_files')
        .select('id, path, name, language, role, loc, is_entry_point, is_test_file')
        .eq('repository_id', repo.id),
      supabase
        .from('file_dependencies')
        .select('id, source_file_id, target_file_id, target_path, import_type, imported_names, line_number')
        .eq('repository_id', repo.id)
        .not('target_file_id', 'is', null),
    ]);

    const nodes = (files || []).map((f) => ({
      id: f.id,
      label: f.name,
      path: f.path,
      language: f.language,
      role: f.role,
      loc: f.loc,
      isEntryPoint: f.is_entry_point,
      isTestFile: f.is_test_file,
    }));

    const edges = (deps || []).map((d) => ({
      id: d.id,
      source: d.source_file_id,
      target: d.target_file_id,
      importType: d.import_type,
      importedNames: d.imported_names,
      lineNumber: d.line_number,
    }));

    return sendSuccess(res, {
      nodes,
      edges,
      stats: { nodeCount: nodes.length, edgeCount: edges.length },
    });
  })
);

export default router;
