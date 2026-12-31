import { Router } from 'express';
import { z } from 'zod';
import { getSupabase } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { validate } from '../middleware/validate.middleware.js';
import { asyncHandler, AppError } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';
import { getOwnedRepository } from '../utils/repoAccess.js';
import { generateGroundedCompletion } from '../services/ai.service.js';
import { buildVerifiedDatabaseMap } from '../services/databaseMap.service.js';

const router = Router({ mergeParams: true });

// Short-lived repo context cache (60s) so consecutive chat turns don't re-download all file contents
const repoContextCache = new Map();
const REPO_CONTEXT_TTL_MS = 60 * 1000;

export function invalidateRepoContextCache(repoId) {
  if (!repoId) {
    repoContextCache.clear();
    return;
  }
  repoContextCache.delete(repoId);
}

async function getRepoContext(supabase, repoId) {
  const cached = repoContextCache.get(repoId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }
  const [
    { data: files = [] },
    { data: endpoints = [] },
    { data: models = [] },
    { data: symbols = [] },
    { data: latestPrs = [] },
    { data: latestImpacts = [] },
    { data: latestBugs = [] },
    { data: latestTests = [] },
    verifiedDbMap,
  ] = await Promise.all([
    supabase.from('repo_files').select('id, path, role, language, content').eq('repository_id', repoId),
    supabase.from('api_endpoints').select('method, path, handler_name, auth_required, start_line, file_id').eq('repository_id', repoId),
    supabase.from('db_models').select('name, table_name, orm_type, start_line, file_id').eq('repository_id', repoId),
    supabase.from('code_symbols').select('name, kind, start_line, end_line, file_id').eq('repository_id', repoId),
    supabase.from('pr_analyses').select('pr_number, title, state, risk_level, change_summary, created_at').eq('repository_id', repoId).order('created_at', { ascending: false }).limit(5),
    supabase.from('impact_reports').select('input_type, input_payload, risk_level, created_at').eq('repository_id', repoId).order('created_at', { ascending: false }).limit(5),
    supabase.from('bug_investigations').select('error_message, root_cause_candidates, created_at').eq('repository_id', repoId).order('created_at', { ascending: false }).limit(5),
    supabase.from('test_suggestions').select('coverage_notes, created_at').eq('repository_id', repoId).order('created_at', { ascending: false }).limit(2),
    buildVerifiedDatabaseMap(repoId).catch(() => null),
  ]);

  let latestTestRun = null;
  for (const row of latestTests || []) {
    const meta = (row.coverage_notes || []).find((n) => n && typeof n === 'object' && n.__meta);
    if (meta?.runs?.[0]) {
      latestTestRun = {
        framework: meta.framework,
        summary: meta.runs[0].summary,
        coverage: meta.runs[0].coverage,
        executedAt: meta.runs[0].executedAt,
      };
      break;
    }
  }

  const data = {
    files: files || [],
    endpoints: endpoints || [],
    models: models || [],
    symbols: symbols || [],
    latestPrs: latestPrs || [],
    latestImpacts: (latestImpacts || []).map((i) => ({
      inputType: i.input_type,
      target: i.input_payload?.route || i.input_payload?.symbol || (i.input_payload?.filePaths || [])[0] || '',
      riskLevel: i.risk_level,
      riskScore: i.input_payload?.riskScore ?? null,
      riskFormula: i.input_payload?.riskFormula ?? null,
    })),
    latestBugs: (latestBugs || []).map((b) => {
      const m = (b.root_cause_candidates || []).find((c) => c?.__meta) || {};
      return {
        error: (b.error_message || '').slice(0, 140),
        severity: m.severity || null,
        rootCause: m.rootCause || null,
        fixStatus: m.fixStatus || 'none',
      };
    }),
    latestTestRun,
    dbStats: verifiedDbMap?.stats || null,
  };
  if (repoContextCache.size > 30) repoContextCache.clear();
  repoContextCache.set(repoId, { data, expiresAt: Date.now() + REPO_CONTEXT_TTL_MS });
  return data;
}

const askSchema = z.object({
  question: z.string().min(3).max(2000),
  conversationId: z.string().uuid().optional(),
});

function tokenizeQuestion(q) {
  const stop = new Set(['how', 'does', 'what', 'where', 'which', 'this', 'that', 'with', 'from', 'the', 'and', 'for', 'are', 'in', 'is', 'of', 'to', 'a', 'an', 'work', 'project', 'repo']);
  const aliases = {
    authentication: ['auth', 'login', 'signup', 'jwt', 'token'],
    authorize: ['auth', 'middleware', 'role'],
    authorization: ['auth', 'middleware', 'role'],
    database: ['db', 'model', 'schema', 'sql', 'table'],
    databases: ['db', 'model', 'schema'],
    endpoints: ['route', 'router', 'api'],
    routes: ['route', 'router', 'api'],
    frontend: ['client', 'page', 'component', 'fetch'],
    users: ['user', 'auth'],
    playlists: ['playlist'],
    search: ['search', 'youtube'],
  };

  const baseTokens = q
    .toLowerCase()
    .replace(/[^a-z0-9_/.-]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !stop.has(t));

  const expanded = new Set(baseTokens);
  for (const t of baseTokens) {
    if (aliases[t]) {
      for (const a of aliases[t]) expanded.add(a);
    }
  }
  return [...expanded];
}

/**
 * @openapi
 * /api/repositories/{repoId}/assistant/ask:
 *   post:
 *     tags: [AI Codebase Assistant]
 *     summary: Ask a question grounded in actual repository code, APIs, and DB models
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
 *             required: [question]
 *             properties:
 *               question:
 *                 type: string
 *                 example: "How does authentication work in this project?"
 *               conversationId:
 *                 type: string
 *                 format: uuid
 *     responses:
 *       200:
 *         description: Grounded answer with facts, AI suggestions, and citations
 */
router.post(
  '/ask',
  requireAuth,
  validate(askSchema),
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { question } = req.body;
    const keywords = tokenizeQuestion(question);

    // Ensure conversation exists
    let conversationId = req.body.conversationId;
    if (!conversationId) {
      const { data: conv, error: convErr } = await supabase
        .from('ai_conversations')
        .insert({
          repository_id: repo.id,
          user_id: req.user.id,
          title: question.slice(0, 80),
        })
        .select('*')
        .single();
      if (convErr) throw new AppError(convErr.message, 500, 'DB_ERROR');
      conversationId = conv.id;
    }

    // Retrieve real repository context (cached 60s for fast multi-turn chats + synced with all upgraded engines)
    const {
      files,
      endpoints,
      models,
      symbols,
      latestPrs,
      latestImpacts,
      latestBugs,
      latestTestRun,
      dbStats,
    } = await getRepoContext(supabase, repo.id);

    const fileById = new Map((files || []).map((f) => [f.id, f]));

    // Score files by keyword match in path, role, symbols, and content
    const scoredFiles = (files || [])
      .map((f) => {
        const lowerPath = f.path.toLowerCase();
        const lowerContent = (f.content || '').toLowerCase();
        let score = 0;
        for (const kw of keywords) {
          if (lowerPath.includes(kw)) score += 6;
          if ((f.role || '').toLowerCase().includes(kw)) score += 4;
          if (lowerContent.includes(kw)) score += 2;
        }
        return { file: f, score };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 6);

    const matchingEndpoints = (endpoints || []).filter((ep) =>
      keywords.some((kw) => ep.path.toLowerCase().includes(kw) || (ep.handler_name || '').toLowerCase().includes(kw))
    );
    const matchingModels = (models || []).filter((m) =>
      keywords.some((kw) => m.name.toLowerCase().includes(kw) || (m.table_name || '').toLowerCase().includes(kw))
    );

    const symbolsByFile = new Map();
    for (const s of symbols || []) {
      let arr = symbolsByFile.get(s.file_id);
      if (!arr) {
        arr = [];
        symbolsByFile.set(s.file_id, arr);
      }
      if (arr.length < 5) arr.push(s);
    }

    const citations = scoredFiles.map(({ file }) => {
      const fileSyms = symbolsByFile.get(file.id) || [];
      return {
        filePath: file.path,
        role: file.role,
        startLine: fileSyms[0]?.start_line || 1,
        endLine: fileSyms[0]?.end_line || 1,
        symbols: fileSyms.map((s) => `${s.name} (L${s.start_line})`),
      };
    });

    const facts = [
      ...matchingEndpoints.slice(0, 10).map((ep) => ({
        type: 'api_endpoint',
        detail: `${ep.method} ${ep.path} -> ${ep.handler_name} (${fileById.get(ep.file_id)?.path || 'unknown'}:L${ep.start_line})`,
        authRequired: ep.auth_required,
      })),
      ...matchingModels.slice(0, 10).map((m) => ({
        type: 'db_model',
        detail: `${m.orm_type} model ${m.name} (${fileById.get(m.file_id)?.path || 'unknown'}:L${m.start_line})`,
      })),
      ...scoredFiles.slice(0, 6).map(({ file }) => ({
        type: 'source_file',
        detail: `${file.path} (role: ${file.role}, language: ${file.language})`,
      })),
    ];

    const contextSnippets = scoredFiles.map(({ file }) => ({
      path: file.path,
      role: file.role,
      snippet: (file.content || '').slice(0, 1800),
    }));

    const aiRes = await generateGroundedCompletion({
      systemPrompt:
        'You are TraceNest AI Codebase Assistant. Answer strictly based on the provided live repository code snippets, endpoints, AST-verified database stats, recent PR analyses, impact analysis reports, bug investigations, and regression test run results. Always cite exact file paths and line numbers when available. Clearly separate confirmed facts from suggestions.',
      userPrompt: JSON.stringify({
        repository: repo.full_name,
        question,
        facts,
        liveIntelligence: {
          verifiedDbStats: dbStats,
          latestImpactReports: latestImpacts,
          latestPullRequestAnalyses: latestPrs,
          latestBugInvestigations: latestBugs,
          latestRegressionTestRun: latestTestRun,
        },
        codeSnippets: contextSnippets,
      }),
    });

    const answerContent = aiRes.available
      ? aiRes.text
      : `AI provider is not configured (${aiRes.reason}). Below are the verified repository facts matching your question: found ${scoredFiles.length} relevant file(s), ${matchingEndpoints.length} API endpoint(s), and ${matchingModels.length} DB model(s).`;

    const aiSuggestions = aiRes.available
      ? ['Answer generated using live AI provider grounded in the cited repository files.']
      : ['Set AI_API_KEY in .env to enable full natural-language explanations over these facts.'];

    // Persist messages
    await supabase.from('ai_messages').insert([
      {
        conversation_id: conversationId,
        role: 'user',
        content: question,
      },
      {
        conversation_id: conversationId,
        role: 'assistant',
        content: answerContent,
        facts,
        ai_suggestions: aiSuggestions,
        citations,
      },
    ]);

    return sendSuccess(res, {
      conversationId,
      question,
      answer: answerContent,
      aiPowered: aiRes.available,
      facts,
      aiSuggestions,
      citations,
    });
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/assistant/conversations:
 *   get:
 *     tags: [AI Codebase Assistant]
 *     summary: List AI assistant conversation history for a repository
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Conversations list
 */
router.get(
  '/conversations',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('ai_conversations')
      .select('*')
      .eq('repository_id', repo.id)
      .order('updated_at', { ascending: false });

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    return sendSuccess(res, data || []);
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/assistant/conversations/{conversationId}:
 *   get:
 *     tags: [AI Codebase Assistant]
 *     summary: Get full message history of a conversation
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: path
 *         name: conversationId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Conversation messages
 */
router.get(
  '/conversations/:conversationId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { data: conv } = await supabase
      .from('ai_conversations')
      .select('*')
      .eq('id', req.params.conversationId)
      .eq('repository_id', repo.id)
      .maybeSingle();
    if (!conv) throw new AppError('Conversation not found.', 404, 'CONVERSATION_NOT_FOUND');

    const { data: messages = [] } = await supabase
      .from('ai_messages')
      .select('*')
      .eq('conversation_id', conv.id)
      .order('created_at', { ascending: true });

    return sendSuccess(res, { conversation: conv, messages });
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/assistant/conversations:
 *   delete:
 *     tags: [AI Codebase Assistant]
 *     summary: Clear all AI assistant conversations and messages for a repository from DB
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: All conversations cleared from database
 */
router.delete(
  '/conversations',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    await supabase.from('ai_conversations').delete().eq('repository_id', repo.id);
    return sendSuccess(res, { cleared: true }, 'All chat history cleared from database');
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/assistant/conversations/{conversationId}:
 *   delete:
 *     tags: [AI Codebase Assistant]
 *     summary: Delete an AI assistant conversation and its messages
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: path
 *         name: conversationId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Conversation deleted
 */
router.delete(
  '/conversations/:conversationId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    await supabase
      .from('ai_conversations')
      .delete()
      .eq('id', req.params.conversationId)
      .eq('repository_id', repo.id);
    return sendSuccess(res, { deleted: true, id: req.params.conversationId }, 'Conversation deleted');
  })
);

export default router;
