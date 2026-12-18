import { Router } from 'express';
import { getSupabase } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { asyncHandler, AppError } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';
import { getOwnedRepository } from '../utils/repoAccess.js';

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
 *     responses:
 *       200:
 *         description: Discovered API endpoints
 */
router.get(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();

    let query = supabase
      .from('api_endpoints')
      .select('*, repo_files!api_endpoints_file_id_fkey(path)')
      .eq('repository_id', repo.id)
      .order('path', { ascending: true });

    if (req.query.method) query = query.eq('method', String(req.query.method).toUpperCase());
    if (req.query.authRequired === 'true') query = query.eq('auth_required', true);
    if (req.query.authRequired === 'false') query = query.eq('auth_required', false);
    if (req.query.duplicatesOnly === 'true') query = query.eq('is_duplicate', true);
    if (req.query.search) query = query.ilike('path', `%${String(req.query.search)}%`);

    const { data, error } = await query;
    if (error) throw new AppError(error.message, 500, 'DB_ERROR');

    const formatted = (data || []).map((ep) => ({
      ...ep,
      filePath: ep.repo_files?.path || null,
      repo_files: undefined,
    }));

    return sendSuccess(res, formatted, 'OK', 200, { total: formatted.length });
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

    const result = (endpoints || []).map((ep) => ({
      id: ep.id,
      method: ep.method,
      path: ep.path,
      handlerName: ep.handler_name,
      filePath: ep.repo_files?.path || null,
      startLine: ep.start_line,
      authRequired: ep.auth_required,
      middlewares: ep.middlewares,
      databaseModels: (modelLinks || [])
        .filter((ml) => ml.endpoint_id === ep.id && ml.db_models)
        .map((ml) => ({ ...ml.db_models, accessType: ml.access_type })),
      frontendConsumers: (feLinks || [])
        .filter((fl) => fl.endpoint_id === ep.id)
        .map((fl) => ({
          filePath: fl.repo_files?.path || null,
          rawUrl: fl.raw_url,
          clientType: fl.client_type,
        })),
    }));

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
