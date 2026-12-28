import { Router } from 'express';
import { getSupabase } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { asyncHandler, AppError } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';
import { getOwnedRepository } from '../utils/repoAccess.js';
import { sanitizeSearchPattern } from '../utils/sanitize.js';
import { getOrSetCache } from '../services/cache.service.js';

const router = Router({ mergeParams: true });

/**
 * @openapi
 * /api/repositories/{repoId}/apis:
 *   get:
 *     tags: [API Intelligence]
 *     summary: List all discovered backend API endpoints
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: method
 *         schema: { type: string }
 *       - in: query
 *         name: authRequired
 *         schema: { type: boolean }
 *       - in: query
 *         name: duplicatesOnly
 *         schema: { type: boolean }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1 }
 *         description: Page number (enables server-side pagination)
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 100 }
 *         description: Items per page (default 25 when page/limit is provided)
 *     responses:
 *       200:
 *         description: Discovered API endpoints
 */
router.get(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const hasPagination = req.query.page !== undefined || req.query.limit !== undefined;
    const page = hasPagination ? Math.max(1, Number.parseInt(req.query.page, 10) || 1) : 1;
    const limit = hasPagination
      ? Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 25))
      : null;

    const queryKey = JSON.stringify({
      m: req.query.method || '',
      a: req.query.authRequired || '',
      d: req.query.duplicatesOnly || '',
      s: req.query.search || '',
      p: hasPagination ? page : 'all',
      l: hasPagination ? limit : 'all',
    });

    const cachedResult = await getOrSetCache(
      res,
      `tn:repo:${repo.id}:apis:${queryKey}`,
      120,
      async () => {
        const supabase = getSupabase();

        let query = supabase
          .from('api_endpoints')
          .select(
            '*, repo_files!api_endpoints_file_id_fkey(path)',
            hasPagination ? { count: 'exact' } : undefined
          )
          .eq('repository_id', repo.id)
          .order('path', { ascending: true })
          .order('method', { ascending: true });

        if (req.query.method) query = query.eq('method', String(req.query.method).toUpperCase());
        if (req.query.authRequired === 'true') query = query.eq('auth_required', true);
        if (req.query.authRequired === 'false') query = query.eq('auth_required', false);
        if (req.query.duplicatesOnly === 'true') query = query.eq('is_duplicate', true);
        if (req.query.search) {
          const safeSearch = sanitizeSearchPattern(req.query.search);
          if (safeSearch) query = query.ilike('path', `%${safeSearch}%`);
        }

        if (hasPagination) {
          const from = (page - 1) * limit;
          const to = from + limit - 1;
          query = query.range(from, to);
        }

        const { data, error, count } = await query;
        if (error) throw new AppError(error.message, 500, 'DB_ERROR');

        const items = (data || []).map((ep) => ({
          ...ep,
          filePath: ep.repo_files?.path || null,
          repo_files: undefined,
        }));

        const total = hasPagination ? count ?? items.length : items.length;
        const totalPages = hasPagination ? Math.max(1, Math.ceil(total / limit)) : 1;

        return {
          items,
          meta: hasPagination
            ? {
                total,
                page,
                limit,
                totalPages,
                hasNextPage: page < totalPages,
                hasPrevPage: page > 1,
              }
            : { total },
        };
      }
    );

    return sendSuccess(res, cachedResult.items, 'OK', 200, cachedResult.meta);
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/apis/conflicts:
 *   get:
 *     tags: [API Intelligence]
 *     summary: Detect duplicate or conflicting API endpoints
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Duplicate or conflicting endpoints
 */
router.get(
  '/conflicts',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('api_endpoints')
      .select('id, method, path, normalized_path, handler_name, start_line, conflict_with, repo_files!api_endpoints_file_id_fkey(path)')
      .eq('repository_id', repo.id)
      .eq('is_duplicate', true);

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    return sendSuccess(
      res,
      (data || []).map((d) => ({
        ...d,
        filePath: d.repo_files?.path || null,
        repo_files: undefined,
      }))
    );
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/apis/docs:
 *   get:
 *     tags: [API Intelligence]
 *     summary: Auto-generate structured OpenAPI-compatible documentation for discovered APIs
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Generated OpenAPI 3.0 spec
 */
router.get(
  '/docs',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { data: endpoints = [], error } = await supabase
      .from('api_endpoints')
      .select('*')
      .eq('repository_id', repo.id);

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');

    const paths = {};
    for (const ep of endpoints || []) {
      const openApiPath = ep.path.replace(/:([a-zA-Z_]\w*)/g, '{$1}');
      if (!paths[openApiPath]) paths[openApiPath] = {};
      const params = [
        ...(ep.path_params || []).map((p) => ({
          name: p,
          in: 'path',
          required: true,
          schema: { type: 'string' },
        })),
        ...(ep.query_params || []).map((q) => ({
          name: q,
          in: 'query',
          required: false,
          schema: { type: 'string' },
        })),
      ];

      paths[openApiPath][ep.method.toLowerCase()] = {
        summary: `${ep.handler_name || 'handler'} (${ep.framework})`,
        parameters: params,
        security: ep.auth_required ? [{ bearerAuth: [] }] : [],
        responses: {
          200: { description: 'Discovered response' },
        },
        ...(ep.body_fields?.length
          ? {
              requestBody: {
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: Object.fromEntries(
                        ep.body_fields.map((f) => [f, { type: 'string' }])
                      ),
                    },
                  },
                },
              },
            }
          : {}),
      };
    }

    return sendSuccess(res, {
      openapi: '3.0.3',
      info: {
        title: `${repo.full_name} API (Auto-discovered by TraceNest)`,
        version: '1.0.0',
      },
      paths,
    });
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/apis/frontend-links:
 *   get:
 *     tags: [API Intelligence]
 *     summary: List all discovered Frontend <-> Backend API integrations
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Frontend to API integration links
 */
router.get(
  '/frontend-links',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('api_frontend_links')
      .select(
        'id, raw_url, http_method, client_type, line_number, confidence, repo_files!api_frontend_links_frontend_file_id_fkey(path), api_endpoints(id, method, path, handler_name)'
      )
      .eq('repository_id', repo.id);

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    return sendSuccess(
      res,
      (data || []).map((l) => ({
        id: l.id,
        rawUrl: l.raw_url,
        httpMethod: l.http_method,
        clientType: l.client_type,
        lineNumber: l.line_number,
        confidence: Number(l.confidence),
        frontendFilePath: l.repo_files?.path || null,
        endpoint: l.api_endpoints || null,
      }))
    );
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/apis/dependencies:
 *   get:
 *     tags: [API Intelligence]
 *     summary: Get full API dependency map (Endpoint -> File -> Middlewares -> DB Models -> Frontend Consumers)
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: API dependency map
 */
router.get(
  '/dependencies',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const result = await getOrSetCache(res, `tn:repo:${repo.id}:apis:dependencies`, 180, async () => {
      const supabase = getSupabase();

      const [{ data: endpoints = [] }, { data: feLinks = [] }, { data: modelLinks = [] }] = await Promise.all([
        supabase
          .from('api_endpoints')
          .select('id, method, path, handler_name, middlewares, auth_required, start_line, repo_files!api_endpoints_file_id_fkey(path)')
          .eq('repository_id', repo.id),
        supabase
          .from('api_frontend_links')
          .select('endpoint_id, raw_url, client_type, repo_files!api_frontend_links_frontend_file_id_fkey(path)')
          .eq('repository_id', repo.id),
        supabase
          .from('api_model_links')
          .select('endpoint_id, access_type, db_models(id, name, orm_type)')
          .eq('repository_id', repo.id),
      ]);

      // Pre-index links by endpoint_id for O(1) lookup (eliminates O(N×M) nested filters)
      const modelsByEndpoint = new Map();
      for (const ml of modelLinks || []) {
        if (!ml.db_models) continue;
        if (!modelsByEndpoint.has(ml.endpoint_id)) modelsByEndpoint.set(ml.endpoint_id, []);
        modelsByEndpoint.get(ml.endpoint_id).push({ ...ml.db_models, accessType: ml.access_type });
      }

      const feByEndpoint = new Map();
      for (const fl of feLinks || []) {
        if (!feByEndpoint.has(fl.endpoint_id)) feByEndpoint.set(fl.endpoint_id, []);
        feByEndpoint.get(fl.endpoint_id).push({
          filePath: fl.repo_files?.path || null,
          rawUrl: fl.raw_url,
          clientType: fl.client_type,
        });
      }

      return (endpoints || []).map((ep) => ({
        id: ep.id,
        method: ep.method,
        path: ep.path,
        handlerName: ep.handler_name,
        filePath: ep.repo_files?.path || null,
        startLine: ep.start_line,
        authRequired: ep.auth_required,
        middlewares: ep.middlewares,
        databaseModels: modelsByEndpoint.get(ep.id) || [],
        frontendConsumers: feByEndpoint.get(ep.id) || [],
      }));
    });

    return sendSuccess(res, result);
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/apis/{endpointId}:
 *   get:
 *     tags: [API Intelligence]
 *     summary: Get full endpoint intelligence including frontend consumers and DB models
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: path
 *         name: endpointId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Full endpoint detail
 */
router.get(
  '/:endpointId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();

    const { data: endpoint, error } = await supabase
      .from('api_endpoints')
      .select('*, repo_files!api_endpoints_file_id_fkey(path)')
      .eq('id', req.params.endpointId)
      .eq('repository_id', repo.id)
      .maybeSingle();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    if (!endpoint) throw new AppError('Endpoint not found.', 404, 'ENDPOINT_NOT_FOUND');

    const [{ data: frontendConsumers = [] }, { data: modelLinks = [] }] = await Promise.all([
      supabase
        .from('api_frontend_links')
        .select('id, raw_url, http_method, client_type, line_number, confidence, repo_files!api_frontend_links_frontend_file_id_fkey(path)')
        .eq('endpoint_id', endpoint.id),
      supabase
        .from('api_model_links')
        .select('access_type, confidence, db_models(id, name, table_name, orm_type)')
        .eq('endpoint_id', endpoint.id),
    ]);

    return sendSuccess(res, {
      endpoint: {
        ...endpoint,
        filePath: endpoint.repo_files?.path || null,
        repo_files: undefined,
      },
      frontendConsumers: (frontendConsumers || []).map((c) => ({
        ...c,
        filePath: c.repo_files?.path || null,
        repo_files: undefined,
      })),
      databaseModels: (modelLinks || []).map((ml) => ({
        ...ml.db_models,
        accessType: ml.access_type,
        confidence: Number(ml.confidence),
      })),
    });
  })
);

export default router;
