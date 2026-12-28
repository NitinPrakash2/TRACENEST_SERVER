import { Router } from 'express';
import { getSupabase } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { asyncHandler, AppError } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';
import { getOwnedRepository } from '../utils/repoAccess.js';
import { sanitizeSearchPattern } from '../utils/sanitize.js';
import { getOrSetCache } from '../services/cache.service.js';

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
    const payload = await getOrSetCache(res, `tn:repo:${repo.id}:codebase:tree`, 180, async () => {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('repo_files')
        .select('id, path, language, role, loc, is_entry_point')
        .eq('repository_id', repo.id)
        .order('path', { ascending: true });

      if (error) throw new AppError(error.message, 500, 'DB_ERROR');
      return { tree: buildTree(data || []), totalFiles: (data || []).length };
    });
    return sendSuccess(res, payload);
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
    if (req.query.search) {
      const safeSearch = sanitizeSearchPattern(req.query.search);
      if (safeSearch) query = query.ilike('path', `%${safeSearch}%`);
    }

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
 * /api/repositories/{repoId}/codebase/entry-points:
 *   get:
 *     tags: [Codebase Intelligence]
 *     summary: Identify entry points and most-imported (high-centrality) modules
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Entry points and important modules
 */
router.get(
  '/entry-points',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();

    const [{ data: files = [] }, { data: deps = [] }] = await Promise.all([
      supabase
        .from('repo_files')
        .select('id, path, name, role, language, loc, is_entry_point')
        .eq('repository_id', repo.id),
      supabase
        .from('file_dependencies')
        .select('target_file_id')
        .eq('repository_id', repo.id)
        .not('target_file_id', 'is', null),
    ]);

    const inboundCounts = new Map();
    for (const d of deps || []) {
      inboundCounts.set(d.target_file_id, (inboundCounts.get(d.target_file_id) || 0) + 1);
    }

    const entryPoints = (files || []).filter((f) => f.is_entry_point);
    const importantModules = (files || [])
      .map((f) => ({ ...f, importedByCount: inboundCounts.get(f.id) || 0 }))
      .filter((f) => f.importedByCount > 0)
      .sort((a, b) => b.importedByCount - a.importedByCount)
      .slice(0, 15);

    return sendSuccess(res, { entryPoints, importantModules });
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/codebase/symbols:
 *   get:
 *     tags: [Codebase Intelligence]
 *     summary: Search discovered functions, classes, and methods across the repository
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *       - in: query
 *         name: kind
 *         schema: { type: string, enum: [function, class, method] }
 *       - in: query
 *         name: exportedOnly
 *         schema: { type: boolean }
 *     responses:
 *       200:
 *         description: Discovered symbols
 */
router.get(
  '/symbols',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();

    let query = supabase
      .from('code_symbols')
      .select('id, name, kind, start_line, end_line, params, is_exported, repo_files!code_symbols_file_id_fkey(path)')
      .eq('repository_id', repo.id)
      .order('name', { ascending: true })
      .limit(200);

    if (req.query.search) {
      const safeSearch = sanitizeSearchPattern(req.query.search);
      if (safeSearch) query = query.ilike('name', `%${safeSearch}%`);
    }
    if (req.query.kind) query = query.eq('kind', String(req.query.kind));
    if (req.query.exportedOnly === 'true') query = query.eq('is_exported', true);

    const { data, error } = await query;
    if (error) throw new AppError(error.message, 500, 'DB_ERROR');

    return sendSuccess(
      res,
      (data || []).map((s) => ({
        ...s,
        filePath: s.repo_files?.path || null,
        repo_files: undefined,
      }))
    );
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/codebase/files/{fileId}/content:
 *   get:
 *     tags: [Codebase Intelligence]
 *     summary: View indexed source code content of a file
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
 *         description: File content
 */
router.get(
  '/files/:fileId/content',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { data: file, error } = await supabase
      .from('repo_files')
      .select('id, path, language, loc, content')
      .eq('id', req.params.fileId)
      .eq('repository_id', repo.id)
      .maybeSingle();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    if (!file) throw new AppError('File not found.', 404, 'FILE_NOT_FOUND');
    return sendSuccess(res, file);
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
    const payload = await getOrSetCache(res, `tn:repo:${repo.id}:codebase:dep-graph`, 180, async () => {
      const supabase = getSupabase();

    const [{ data: files = [] }, { data: deps = [] }, { data: symbols = [] }] = await Promise.all([
      supabase
        .from('repo_files')
        .select('id, path, name, language, role, loc, is_entry_point, is_test_file')
        .eq('repository_id', repo.id),
      supabase
        .from('file_dependencies')
        .select('id, source_file_id, target_file_id, target_path, import_type, imported_names, is_external, line_number')
        .eq('repository_id', repo.id),
      supabase
        .from('code_symbols')
        .select('file_id, name, kind, start_line, is_exported')
        .eq('repository_id', repo.id)
        .limit(3000),
    ]);

    const fileById = new Map((files || []).map((f) => [f.id, f]));

    // Group real symbols & exported functions per file
    const exportsByFile = new Map();
    const symbolsByFile = new Map();
    for (const s of symbols || []) {
      if (!symbolsByFile.has(s.file_id)) symbolsByFile.set(s.file_id, []);
      symbolsByFile.get(s.file_id).push({ name: s.name, kind: s.kind, line: s.start_line, exported: Boolean(s.is_exported) });
      if (s.is_exported) {
        if (!exportsByFile.has(s.file_id)) exportsByFile.set(s.file_id, []);
        exportsByFile.get(s.file_id).push(s.name);
      }
    }

    const nodes = (files || []).map((f) => ({
      id: f.id,
      label: f.name,
      path: f.path,
      language: f.language,
      role: f.role,
      loc: f.loc,
      isEntryPoint: f.is_entry_point,
      isTestFile: f.is_test_file,
      exports: [...new Set(exportsByFile.get(f.id) || [])].slice(0, 30),
      symbols: [...new Set((symbolsByFile.get(f.id) || []).map((s) => s.name))].slice(0, 60),
    }));

    // Deduplicate resolved internal edges by (source, target) and classify real relationship type
    const edgeMap = new Map();
    const unresolvedEdges = [];
    let duplicateEdgesRemoved = 0;

    for (const d of deps || []) {
      // Track unresolved local code imports separately — skip static assets (.css, .json, images, fonts)
      if (!d.target_file_id) {
        const isStaticAsset = /\.(css|scss|sass|less|json|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|mp3|mp4|pdf)$/i.test(d.target_path || '');
        if (!d.is_external && !isStaticAsset && d.target_path && (d.target_path.startsWith('.') || d.target_path.startsWith('/') || d.target_path.startsWith('@/'))) {
          const srcFile = fileById.get(d.source_file_id);
          unresolvedEdges.push({
            id: d.id,
            sourceId: d.source_file_id,
            sourcePath: srcFile?.path || null,
            targetPath: d.target_path,
            importType: d.import_type || 'import',
            importedNames: Array.isArray(d.imported_names) ? d.imported_names : [],
            lineNumber: d.line_number || null,
          });
        }
        continue;
      }

      if (d.source_file_id === d.target_file_id) continue; // skip self-loops
      const srcFile = fileById.get(d.source_file_id);
      const tgtFile = fileById.get(d.target_file_id);
      if (!srcFile || !tgtFile) continue;

      const key = `${d.source_file_id}->${d.target_file_id}`;
      const names = Array.isArray(d.imported_names) ? d.imported_names.filter(Boolean) : [];

      if (edgeMap.has(key)) {
        duplicateEdgesRemoved++;
        const existing = edgeMap.get(key);
        const merged = [...new Set([...existing.importedNames, ...names])];
        existing.importedNames = merged;
        if (d.line_number && (!existing.lineNumber || d.line_number < existing.lineNumber)) {
          existing.lineNumber = d.line_number;
        }
        continue;
      }

      let relationKind = 'import';
      if (d.import_type === 'dynamic') relationKind = 'dynamic_import';
      else if (srcFile.role === 'route' && tgtFile.role === 'middleware') relationKind = 'middleware';
      else if (srcFile.role === 'route' && tgtFile.role === 'controller') relationKind = 'route_mapping';
      else if (tgtFile.role === 'model' || /(\/|^)(models?|prisma|db)\//i.test(tgtFile.path)) relationKind = 'db_reference';

      const symLabel = names.length > 0 ? `{ ${names.slice(0, 5).join(', ')}${names.length > 5 ? '…' : ''} }` : d.target_path || tgtFile.name;
      const reason =
        relationKind === 'middleware'
          ? `Route attaches middleware ${symLabel}`
          : relationKind === 'route_mapping'
          ? `Route maps handler from ${symLabel}`
          : relationKind === 'db_reference'
          ? `References database model/schema ${symLabel}`
          : relationKind === 'dynamic_import'
          ? `Dynamically imports ${symLabel}`
          : `Imports ${symLabel}`;

      edgeMap.set(key, {
        id: d.id,
        source: d.source_file_id,
        target: d.target_file_id,
        sourcePath: srcFile.path,
        targetPath: d.target_path || tgtFile.path,
        resolvedTargetPath: tgtFile.path,
        importType: d.import_type || 'import',
        relationKind,
        importedNames: names,
        lineNumber: d.line_number || null,
        reason: d.line_number ? `${reason} at line ${d.line_number}.` : `${reason}.`,
        verified: true,
      });
    }

    const edges = [...edgeMap.values()];

    return {
      nodes,
      edges,
      unresolvedEdges: unresolvedEdges.slice(0, 100),
      stats: {
        nodeCount: nodes.length,
        edgeCount: edges.length,
        duplicateEdgesRemoved,
        unresolvedCount: unresolvedEdges.length,
      },
    };
    });
    return sendSuccess(res, payload);
  })
);

export default router;
