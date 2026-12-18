import { Router } from 'express';
import { getSupabase } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { asyncHandler, AppError } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';
import { getOwnedRepository } from '../utils/repoAccess.js';

const router = Router({ mergeParams: true });

/**
 * @openapi
 * /api/repositories/{repoId}/database/models:
 *   get:
 *     tags: [Database Intelligence]
 *     summary: List discovered database models, schemas, and tables
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Database models list
 */
router.get(
  '/models',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('db_models')
      .select('*, repo_files!db_models_file_id_fkey(path)')
      .eq('repository_id', repo.id)
      .order('name', { ascending: true });

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    return sendSuccess(
      res,
      (data || []).map((m) => ({
        ...m,
        filePath: m.repo_files?.path || null,
        repo_files: undefined,
      }))
    );
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/database/diagram:
 *   get:
 *     tags: [Database Intelligence]
 *     summary: Get interactive ER diagram data (nodes + relationship edges + API links)
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Database relationship graph
 */
router.get(
  '/diagram',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();

    const [{ data: models = [] }, { data: relationships = [] }, { data: apiLinks = [] }] = await Promise.all([
      supabase.from('db_models').select('id, name, table_name, orm_type, fields').eq('repository_id', repo.id),
      supabase.from('db_relationships').select('*').eq('repository_id', repo.id),
      supabase
        .from('api_model_links')
        .select('model_id, access_type, api_endpoints(id, method, path)')
        .eq('repository_id', repo.id),
    ]);

    const nodes = (models || []).map((m) => ({
      id: m.id,
      name: m.name,
      tableName: m.table_name,
      ormType: m.orm_type,
      fields: m.fields,
      linkedApis: (apiLinks || [])
        .filter((l) => l.model_id === m.id && l.api_endpoints)
        .map((l) => ({
          id: l.api_endpoints.id,
          method: l.api_endpoints.method,
          path: l.api_endpoints.path,
          accessType: l.access_type,
        })),
    }));

    const edges = (relationships || []).map((r) => ({
      id: r.id,
      source: r.source_model_id,
      target: r.target_model_id,
      targetName: r.target_model_name,
      relationType: r.relation_type,
      fieldName: r.field_name,
      lineNumber: r.line_number,
    }));

    return sendSuccess(res, {
      nodes,
      edges,
      stats: { modelCount: nodes.length, relationshipCount: edges.length },
    });
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/database/models/{modelId}:
 *   get:
 *     tags: [Database Intelligence]
 *     summary: Get single database model details, relationships, and referencing API endpoints
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: path
 *         name: modelId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Model details with relationships and API references
 */
router.get(
  '/models/:modelId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();

    const { data: model, error } = await supabase
      .from('db_models')
      .select('*, repo_files!db_models_file_id_fkey(path)')
      .eq('id', req.params.modelId)
      .eq('repository_id', repo.id)
      .maybeSingle();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    if (!model) throw new AppError('Database model not found.', 404, 'MODEL_NOT_FOUND');

    const [{ data: outgoing = [] }, { data: incoming = [] }, { data: apiLinks = [] }] = await Promise.all([
      supabase.from('db_relationships').select('*').eq('source_model_id', model.id),
      supabase.from('db_relationships').select('*').eq('target_model_id', model.id),
      supabase
        .from('api_model_links')
        .select('access_type, confidence, api_endpoints(id, method, path, handler_name, auth_required)')
        .eq('model_id', model.id),
    ]);

    return sendSuccess(res, {
      model: { ...model, filePath: model.repo_files?.path || null, repo_files: undefined },
      relationships: { outgoing, incoming },
      referencedByApis: (apiLinks || [])
        .filter((l) => l.api_endpoints)
        .map((l) => ({
          ...l.api_endpoints,
          accessType: l.access_type,
          confidence: Number(l.confidence),
        })),
    });
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/database/data-flow:
 *   get:
 *     tags: [Database Intelligence]
 *     summary: Overview of application data flow (Frontend -> API -> DB Model -> Related Models)
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Application data flow overview
 */
router.get(
  '/data-flow',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();

    const [{ data: models = [] }, { data: rels = [] }, { data: apiLinks = [] }, { data: feLinks = [] }] =
      await Promise.all([
        supabase.from('db_models').select('id, name, orm_type').eq('repository_id', repo.id),
        supabase.from('db_relationships').select('source_model_id, target_model_name, relation_type').eq('repository_id', repo.id),
        supabase
          .from('api_model_links')
          .select('model_id, access_type, api_endpoints(id, method, path)')
          .eq('repository_id', repo.id),
        supabase
          .from('api_frontend_links')
          .select('endpoint_id, raw_url, repo_files!api_frontend_links_frontend_file_id_fkey(path)')
          .eq('repository_id', repo.id),
      ]);

    const flows = (apiLinks || [])
      .filter((l) => l.api_endpoints)
      .map((l) => {
        const model = (models || []).find((m) => m.id === l.model_id);
        const consumers = (feLinks || [])
          .filter((fl) => fl.endpoint_id === l.api_endpoints.id)
          .map((fl) => fl.repo_files?.path || fl.raw_url);
        const relatedModels = (rels || [])
          .filter((r) => r.source_model_id === l.model_id)
          .map((r) => ({ name: r.target_model_name, relationType: r.relation_type }));

        return {
          frontendSources: consumers,
          api: `${l.api_endpoints.method} ${l.api_endpoints.path}`,
          accessType: l.access_type,
          databaseModel: model ? model.name : l.model_id,
          relatedModels,
        };
      });

    return sendSuccess(res, { totalFlows: flows.length, flows });
  })
);

export default router;
