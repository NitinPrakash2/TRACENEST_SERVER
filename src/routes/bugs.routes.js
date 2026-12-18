import { Router } from 'express';
import { z } from 'zod';
import { getSupabase } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { validate } from '../middleware/validate.middleware.js';
import { asyncHandler, AppError } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';
import { getOwnedRepository } from '../utils/repoAccess.js';
import { generateGroundedCompletion } from '../services/ai.service.js';

const router = Router({ mergeParams: true });

const investigateSchema = z.object({
  errorMessage: z.string().min(3),
  stackTrace: z.string().optional().default(''),
});

function parseStackTrace(stackTrace = '') {
  const frames = [];
  const lines = stackTrace.split(/\r?\n/);
  for (const line of lines) {
    // Node/JS: at fnName (path/to/file.js:42:13) or at path/to/file.js:42:13
    const jsMatch = line.match(/at\s+(?:([a-zA-Z0-9_.$<>]+)\s+\()?([^():\s]+\.(?:js|ts|jsx|tsx|mjs|cjs)):(\d+)(?::(\d+))?\)?/);
    if (jsMatch) {
      frames.push({
        functionName: jsMatch[1] || 'anonymous',
        filePath: jsMatch[2].replace(/\\/g, '/'),
        line: Number(jsMatch[3]),
        column: jsMatch[4] ? Number(jsMatch[4]) : null,
      });
      continue;
    }
    // Python: File "path/to/file.py", line 42, in fn_name
    const pyMatch = line.match(/File\s+"([^"]+)",\s+line\s+(\d+),\s+in\s+([a-zA-Z_]\w*)/);
    if (pyMatch) {
      frames.push({
        functionName: pyMatch[3],
        filePath: pyMatch[1].replace(/\\/g, '/'),
        line: Number(pyMatch[2]),
        column: null,
      });
    }
  }
  return frames;
}

/**
 * @openapi
 * /api/repositories/{repoId}/bugs/investigate:
 *   post:
 *     tags: [Bug Investigation]
 *     summary: Investigate an error message or stack trace against repository source code
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [errorMessage]
 *             properties:
 *               errorMessage:
 *                 type: string
 *                 example: "TypeError: Cannot read properties of undefined (reading 'id')"
 *               stackTrace:
 *                 type: string
 *     responses:
 *       201:
 *         description: Bug investigation report created
 */
router.post(
  '/investigate',
  requireAuth,
  validate(investigateSchema),
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { errorMessage, stackTrace } = req.body;
    const parsedFrames = parseStackTrace(stackTrace);

    const [{ data: files = [] }, { data: symbols = [] }, { data: endpoints = [] }] = await Promise.all([
      supabase.from('repo_files').select('id, path, role, content').eq('repository_id', repo.id),
      supabase.from('code_symbols').select('file_id, name, kind, start_line, end_line').eq('repository_id', repo.id),
      supabase.from('api_endpoints').select('id, method, path, handler_name, file_id, start_line').eq('repository_id', repo.id),
    ]);

    const relatedFilesMap = new Map();
    const relatedSymbols = [];
    const rootCauseCandidates = [];

    for (const frame of parsedFrames) {
      const matchedFile = (files || []).find(
        (f) => frame.filePath.endsWith(f.path) || f.path.endsWith(frame.filePath.split('/').slice(-2).join('/'))
      );
      if (matchedFile) {
        relatedFilesMap.set(matchedFile.id, {
          id: matchedFile.id,
          path: matchedFile.path,
          role: matchedFile.role,
          matchedLine: frame.line,
          matchedFunction: frame.functionName,
        });

        const enclosingSyms = (symbols || []).filter(
          (s) => s.file_id === matchedFile.id && frame.line >= s.start_line && frame.line <= s.end_line
        );
        relatedSymbols.push(
          ...enclosingSyms.map((s) => ({
            filePath: matchedFile.path,
            name: s.name,
            kind: s.kind,
            startLine: s.start_line,
            endLine: s.end_line,
          }))
        );

        rootCauseCandidates.push({
          confidence: 'high',
          evidence: `Stack frame points to ${matchedFile.path}:${frame.line} in ${frame.functionName}.`,
          suggestion: 'Inspect variable initialization, null/undefined guards, and error handling around this line.',
        });
      }
    }

    // Fallback keyword match from errorMessage if no stack frames matched
    if (relatedFilesMap.size === 0) {
      const tokens = errorMessage
        .toLowerCase()
        .replace(/[^a-z0-9_]+/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length >= 4);
      for (const f of files || []) {
        if (tokens.some((t) => f.path.toLowerCase().includes(t))) {
          relatedFilesMap.set(f.id, { id: f.id, path: f.path, role: f.role, matchedLine: null, matchedFunction: null });
        }
      }
    }

    const relatedFiles = [...relatedFilesMap.values()].slice(0, 15);
    const relatedFileIds = new Set(relatedFiles.map((f) => f.id));
    const relatedApis = (endpoints || [])
      .filter((ep) => relatedFileIds.has(ep.file_id))
      .map((ep) => ({
        id: ep.id,
        method: ep.method,
        path: ep.path,
        handlerName: ep.handler_name,
        line: ep.start_line,
      }));

    const aiRes = await generateGroundedCompletion({
      systemPrompt:
        'You are TraceNest Bug Investigator. Provide evidence-based root cause analysis strictly referencing the matched files, lines, and symbols. Distinguish facts from hypotheses.',
      userPrompt: JSON.stringify({
        errorMessage,
        stackTrace,
        relatedFiles,
        relatedSymbols,
        relatedApis,
      }),
    });

    const { data: saved, error } = await supabase
      .from('bug_investigations')
      .insert({
        repository_id: repo.id,
        user_id: req.user.id,
        error_message: errorMessage,
        stack_trace: stackTrace || null,
        parsed_frames: parsedFrames,
        related_files: relatedFiles,
        related_symbols: relatedSymbols,
        related_apis: relatedApis,
        root_cause_candidates: rootCauseCandidates,
        ai_analysis: aiRes.available ? aiRes.text : null,
      })
      .select('*')
      .single();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    return sendSuccess(res, saved, 'Bug investigation completed', 201);
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/bugs/history:
 *   get:
 *     tags: [Bug Investigation]
 *     summary: Get bug investigation history
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Bug investigation history
 */
router.get(
  '/history',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('bug_investigations')
      .select('*')
      .eq('repository_id', repo.id)
      .order('created_at', { ascending: false })
      .limit(30);

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    return sendSuccess(res, data || []);
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/bugs/{investigationId}:
 *   get:
 *     tags: [Bug Investigation]
 *     summary: Get a specific bug investigation report
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: path
 *         name: investigationId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Bug investigation detail
 */
router.get(
  '/:investigationId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('bug_investigations')
      .select('*')
      .eq('id', req.params.investigationId)
      .eq('repository_id', repo.id)
      .maybeSingle();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    if (!data) throw new AppError('Bug investigation not found.', 404, 'INVESTIGATION_NOT_FOUND');
    return sendSuccess(res, data);
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/bugs/{investigationId}:
 *   delete:
 *     tags: [Bug Investigation]
 *     summary: Delete a bug investigation report
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: path
 *         name: investigationId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Deleted
 */
router.delete(
  '/:investigationId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    await supabase
      .from('bug_investigations')
      .delete()
      .eq('id', req.params.investigationId)
      .eq('repository_id', repo.id);
    return sendSuccess(res, { deleted: true, id: req.params.investigationId }, 'Bug investigation deleted');
  })
);

export default router;
