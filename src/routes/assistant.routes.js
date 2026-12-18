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

const askSchema = z.object({
  question: z.string().min(3).max(2000),
  conversationId: z.string().uuid().optional(),
});

function tokenizeQuestion(q) {
  const stop = new Set(['how', 'does', 'what', 'where', 'which', 'this', 'that', 'with', 'from', 'the', 'and', 'for', 'are', 'in', 'is', 'of', 'to', 'a', 'an', 'work', 'project', 'repo']);
  return [...new Set(
    q
      .toLowerCase()
      .replace(/[^a-z0-9_/.-]+/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !stop.has(t))
  )];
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

    // Retrieve real repository context
    const [{ data: files = [] }, { data: endpoints = [] }, { data: models = [] }, { data: symbols = [] }] =
      await Promise.all([
        supabase.from('repo_files').select('id, path, role, language, content').eq('repository_id', repo.id),
        supabase.from('api_endpoints').select('method, path, handler_name, auth_required, start_line, file_id').eq('repository_id', repo.id),
        supabase.from('db_models').select('name, table_name, orm_type, start_line, file_id').eq('repository_id', repo.id),
        supabase.from('code_symbols').select('name, kind, start_line, end_line, file_id').eq('repository_id', repo.id),
      ]);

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

    const citations = scoredFiles.map(({ file }) => {
      const fileSyms = (symbols || []).filter((s) => s.file_id === file.id).slice(0, 5);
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
        'You are TraceNest AI Codebase Assistant. Answer strictly based on the provided repository code snippets, endpoints, and models. Always cite exact file paths and line numbers when available. Clearly separate confirmed facts from suggestions.',
      userPrompt: JSON.stringify({
        repository: repo.full_name,
        question,
        facts,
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
