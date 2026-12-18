import { getSupabase } from '../config/supabase.js';

export function parseDiffModifiedFiles(diffText = '') {
  const files = new Set();
  for (const m of diffText.matchAll(/^diff --git a\/(.+?) b\/(.+?)$/gm)) {
    files.add(m[2].trim());
  }
  if (files.size === 0) {
    for (const m of diffText.matchAll(/^\+\+\+\s+b\/(.+?)$/gm)) {
      files.add(m[1].trim());
    }
  }
  return [...files];
}

export function extractSymbolsFromDiff(diffText = '') {
  const symbols = new Set();
  for (const m of diffText.matchAll(/^[+-].*?\b(?:function|class|const|let|var)\s+([a-zA-Z_]\w*)/gm)) {
    symbols.add(m[1]);
  }
  return [...symbols];
}

export async function computeImpactAnalysis(repoId, { inputType, filePaths = [], route = '', symbol = '', diffText = '' }) {
  const supabase = getSupabase();

  const [
    { data: files = [] },
    { data: deps = [] },
    { data: endpoints = [] },
    { data: feLinks = [] },
    { data: models = [] },
    { data: modelLinks = [] },
    { data: symbols = [] },
  ] = await Promise.all([
    supabase.from('repo_files').select('id, path, role, is_test_file, is_entry_point').eq('repository_id', repoId),
    supabase.from('file_dependencies').select('source_file_id, target_file_id').eq('repository_id', repoId).not('target_file_id', 'is', null),
    supabase.from('api_endpoints').select('*').eq('repository_id', repoId),
    supabase.from('api_frontend_links').select('*').eq('repository_id', repoId),
    supabase.from('db_models').select('id, name, table_name, file_id, orm_type').eq('repository_id', repoId),
    supabase.from('api_model_links').select('*').eq('repository_id', repoId),
    supabase.from('code_symbols').select('file_id, name, kind, start_line').eq('repository_id', repoId),
  ]);

  const fileById = new Map((files || []).map((f) => [f.id, f]));
  const fileByPath = new Map((files || []).map((f) => [f.path, f]));

  // Reverse dependency adjacency map: target_file_id -> Set(source_file_id that imports it)
  const reverseAdj = new Map();
  for (const d of deps || []) {
    if (!reverseAdj.has(d.target_file_id)) reverseAdj.set(d.target_file_id, new Set());
    reverseAdj.get(d.target_file_id).add(d.source_file_id);
  }

  // Determine seed file IDs
  const seedFileIds = new Set();
  let candidatePaths = [...filePaths];

  if (inputType === 'diff' && diffText) {
    candidatePaths = [...new Set([...candidatePaths, ...parseDiffModifiedFiles(diffText)])];
  }

  for (const p of candidatePaths) {
    const exact = fileByPath.get(p);
    if (exact) {
      seedFileIds.add(exact.id);
    } else {
      for (const f of files || []) {
        if (f.path.endsWith(p) || f.path.includes(p)) {
          seedFileIds.add(f.id);
        }
      }
    }
  }

  if (inputType === 'route' && route) {
    const lowerRoute = route.toLowerCase();
    for (const ep of endpoints || []) {
      if (ep.path.toLowerCase().includes(lowerRoute) || ep.normalized_path.toLowerCase().includes(lowerRoute)) {
        seedFileIds.add(ep.file_id);
      }
    }
  }

  if (inputType === 'symbol' && symbol) {
    const lowerSym = symbol.toLowerCase();
    for (const s of symbols || []) {
      if (s.name.toLowerCase() === lowerSym || s.name.toLowerCase().includes(lowerSym)) {
        seedFileIds.add(s.file_id);
      }
    }
  }

  // BFS reverse traversal for direct (depth 1) & indirect (depth 2..4) dependents
  const directlyAffectedIds = new Set([...seedFileIds]);
  const indirectlyAffectedIds = new Set();
  const visited = new Set([...seedFileIds]);
  const queue = [...seedFileIds].map((id) => ({ id, depth: 0 }));

  while (queue.length > 0) {
    const { id, depth } = queue.shift();
    if (depth >= 4) continue;
    const importers = reverseAdj.get(id);
    if (!importers) continue;
    for (const impId of importers) {
      if (!visited.has(impId)) {
        visited.add(impId);
        if (depth === 0) directlyAffectedIds.add(impId);
        else indirectlyAffectedIds.add(impId);
        queue.push({ id: impId, depth: depth + 1 });
      }
    }
  }

  const allAffectedFileIds = new Set([...directlyAffectedIds, ...indirectlyAffectedIds]);

  const impactedApis = (endpoints || []).filter(
    (ep) => allAffectedFileIds.has(ep.file_id) || (inputType === 'route' && route && ep.path.toLowerCase().includes(route.toLowerCase()))
  );
  const impactedApiIds = new Set(impactedApis.map((ep) => ep.id));

  const protectedRoutes = impactedApis
    .filter((ep) => ep.auth_required)
    .map((ep) => ({
      id: ep.id,
      method: ep.method,
      path: ep.path,
      authMiddlewares: ep.auth_middlewares,
      filePath: fileById.get(ep.file_id)?.path || null,
      line: ep.start_line,
    }));

  const impactedFrontend = (feLinks || [])
    .filter((l) => impactedApiIds.has(l.endpoint_id) || allAffectedFileIds.has(l.frontend_file_id))
    .map((l) => ({
      frontendFilePath: fileById.get(l.frontend_file_id)?.path || null,
      rawUrl: l.raw_url,
      httpMethod: l.http_method,
      clientType: l.client_type,
      line: l.line_number,
      confidence: Number(l.confidence),
    }));

  const impactedModelIds = new Set();
  for (const ml of modelLinks || []) {
    if (impactedApiIds.has(ml.endpoint_id)) impactedModelIds.add(ml.model_id);
  }
  for (const m of models || []) {
    if (allAffectedFileIds.has(m.file_id)) impactedModelIds.add(m.id);
  }

  const impactedModels = (models || [])
    .filter((m) => impactedModelIds.has(m.id))
    .map((m) => ({
      id: m.id,
      name: m.name,
      tableName: m.table_name,
      ormType: m.orm_type,
      filePath: fileById.get(m.file_id)?.path || null,
    }));

  // Breaking change heuristics (pure deterministic facts)
  const breakingChanges = [];
  for (const id of seedFileIds) {
    const f = fileById.get(id);
    if (!f) continue;
    if (f.role === 'middleware') {
      breakingChanges.push({
        severity: 'high',
        reason: `Modified middleware file (${f.path}) can alter request handling across ${impactedApis.length} endpoint(s).`,
        filePath: f.path,
      });
    }
    if (f.role === 'model') {
      breakingChanges.push({
        severity: 'high',
        reason: `Modified database model/schema file (${f.path}) may break queries or migrations.`,
        filePath: f.path,
      });
    }
  }
  if (protectedRoutes.length > 0) {
    breakingChanges.push({
      severity: 'high',
      reason: `${protectedRoutes.length} authenticated/protected API route(s) are in the blast radius.`,
    });
  }
  if (impactedFrontend.length > 0) {
    breakingChanges.push({
      severity: 'medium',
      reason: `${impactedFrontend.length} frontend API integration call(s) consume impacted endpoints.`,
    });
  }

  // Test suggestions
  const suggestedTests = [];
  for (const ep of impactedApis.slice(0, 15)) {
    suggestedTests.push({
      type: 'api_regression',
      target: `${ep.method} ${ep.path}`,
      reason: ep.auth_required
        ? 'Verify authorized (200) and unauthorized (401/403) behavior.'
        : 'Verify valid request response contract and error handling.',
    });
  }
  for (const m of impactedModels.slice(0, 10)) {
    suggestedTests.push({
      type: 'database_integrity',
      target: m.name,
      reason: `Verify CRUD operations and constraints on ${m.orm_type} model ${m.name}.`,
    });
  }

  let riskLevel = 'low';
  const score =
    (breakingChanges.some((b) => b.severity === 'high') ? 3 : 0) +
    (protectedRoutes.length > 0 ? 2 : 0) +
    (impactedApis.length >= 5 ? 2 : impactedApis.length > 0 ? 1 : 0) +
    (impactedModels.length >= 2 ? 2 : impactedModels.length > 0 ? 1 : 0) +
    (indirectlyAffectedIds.size >= 5 ? 2 : 0);

  if (score >= 7) riskLevel = 'critical';
  else if (score >= 4) riskLevel = 'high';
  else if (score >= 2) riskLevel = 'medium';

  const toFileObj = (id) => {
    const f = fileById.get(id);
    return f ? { id: f.id, path: f.path, role: f.role, isTestFile: f.is_test_file } : null;
  };

  return {
    directlyAffectedFiles: [...directlyAffectedIds].map(toFileObj).filter(Boolean),
    indirectlyAffectedFiles: [...indirectlyAffectedIds].map(toFileObj).filter(Boolean),
    impactedApis: impactedApis.map((ep) => ({
      id: ep.id,
      method: ep.method,
      path: ep.path,
      handlerName: ep.handler_name,
      authRequired: ep.auth_required,
      filePath: fileById.get(ep.file_id)?.path || null,
      startLine: ep.start_line,
    })),
    protectedRoutes,
    impactedModels,
    impactedFrontend,
    breakingChanges,
    suggestedTests,
    riskLevel,
  };
}
