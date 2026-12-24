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

const DB_METHOD_TO_OP = {
  // Read
  find: 'read',
  findOne: 'read',
  findById: 'read',
  findAll: 'read',
  findByPk: 'read',
  findMany: 'read',
  findFirst: 'read',
  findUnique: 'read',
  findUniqueOrThrow: 'read',
  findFirstOrThrow: 'read',
  count: 'read',
  countDocuments: 'read',
  estimatedDocumentCount: 'read',
  aggregate: 'read',
  distinct: 'read',
  exists: 'read',
  select: 'read',
  // Create
  create: 'create',
  insert: 'create',
  insertMany: 'create',
  createMany: 'create',
  save: 'create',
  bulkCreate: 'create',
  // Update
  update: 'update',
  updateOne: 'update',
  updateMany: 'update',
  findByIdAndUpdate: 'update',
  findOneAndUpdate: 'update',
  findOneAndReplace: 'update',
  replaceOne: 'update',
  upsert: 'update',
  increment: 'update',
  decrement: 'update',
  // Delete
  delete: 'delete',
  deleteOne: 'delete',
  deleteMany: 'delete',
  findByIdAndDelete: 'delete',
  findOneAndDelete: 'delete',
  findByIdAndRemove: 'delete',
  findOneAndRemove: 'delete',
  destroy: 'delete',
  remove: 'delete',
};

const REAL_AUTH_MW_RE = /^(auth|requireAuth|verifyToken|verifyJwt|authenticate|protect|isAuthenticated|ensureAuth|checkAuth|jwtAuth)$/i;
const AUTH_ENTRY_ROUTE_RE = /\/(login|signin|sign-in|token|refresh)\b/i;
const NON_AUTH_LIMITER_RE = /(limiter|rate|throttle|optional)/i;
const JS_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'switch', 'catch', 'return', 'new', 'typeof',
  'await', 'async', 'function', 'class', 'import', 'export', 'require', 'throw',
  'try', 'finally', 'const', 'let', 'var', 'true', 'false', 'null', 'undefined',
]);

/**
 * Determine whether a route truly requires authentication middleware
 * (ignoring rate limiters like `authLimiter` and `optionalAuth`).
 */
function hasStrictAuthMiddleware(ep, parsedMiddlewares = []) {
  const mws = [
    ...(Array.isArray(ep.auth_middlewares) ? ep.auth_middlewares : []),
    ...parsedMiddlewares,
  ].filter(Boolean);

  if (mws.length === 0) return Boolean(ep.auth_required && !AUTH_ENTRY_ROUTE_RE.test(ep.path));
  return mws.some((mw) => {
    const clean = String(mw).trim();
    if (!clean || NON_AUTH_LIMITER_RE.test(clean)) return false;
    return REAL_AUTH_MW_RE.test(clean) || /^auth/i.test(clean);
  });
}

/**
 * Extract raw route registration call text starting around `startLine`
 * to recover wrapped handlers like `asyncHandler(c.login)` and real middleware names.
 */
function parseRouteRegistration(routeContent, startLine) {
  if (!routeContent || !startLine) {
    return { middlewares: [], handlerExpr: null, handlerObj: null, handlerName: null, rawLine: '' };
  }
  const lines = routeContent.split(/\r?\n/);
  const snippet = lines.slice(Math.max(0, startLine - 1), Math.min(lines.length, startLine + 4)).join(' ');
  const rawLine = (lines[startLine - 1] || '').trim();

  // Extract arguments inside router.<method>(...)
  const callMatch = snippet.match(/\.(?:get|post|put|patch|delete|all)\s*\(([\s\S]*?)\)\s*;/i)
    || snippet.match(/\.(?:get|post|put|patch|delete|all)\s*\(([\s\S]*)$/i);
  if (!callMatch) {
    return { middlewares: [], handlerExpr: null, handlerObj: null, handlerName: null, rawLine };
  }

  const argsStr = callMatch[1];
  const args = splitTopLevelArgs(argsStr);
  if (args.length < 2) {
    return { middlewares: [], handlerExpr: null, handlerObj: null, handlerName: null, rawLine };
  }

  // First arg is the path; middle args are middlewares; last arg is the route handler
  const middlewareArgs = args.slice(1, -1);
  const middlewares = [];
  for (const mw of middlewareArgs) {
    const trimmed = mw.trim();
    const idMatch = trimmed.match(/^([a-zA-Z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*)?)$/);
    if (idMatch) middlewares.push(idMatch[1]);
    else {
      const fnCall = trimmed.match(/^([a-zA-Z_$][\w$]*)\s*\(/);
      if (fnCall) middlewares.push(fnCall[1]);
    }
  }

  let handlerExpr = args[args.length - 1].trim();
  // Unwrap wrapper middleware like asyncHandler(c.login) / catchAsync(login)
  const wrapMatch = handlerExpr.match(/^(?:asyncHandler|catchAsync|wrapAsync|wrap|tryCatch)\s*\(\s*([\s\S]+?)\s*\)$/);
  if (wrapMatch) {
    handlerExpr = wrapMatch[1].trim();
  }

  let handlerObj = null;
  let handlerName = null;
  const memberMatch = handlerExpr.match(/^([a-zA-Z_$][\w$]*)\.([a-zA-Z_$][\w$]*)$/);
  if (memberMatch) {
    handlerObj = memberMatch[1];
    handlerName = memberMatch[2];
  } else {
    const plainMatch = handlerExpr.match(/^([a-zA-Z_$][\w$]*)$/);
    if (plainMatch && plainMatch[1] !== 'CallExpression') {
      handlerName = plainMatch[1];
    }
  }

  return { middlewares, handlerExpr, handlerObj, handlerName, rawLine };
}

function splitTopLevelArgs(str) {
  const args = [];
  let cur = '';
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let quote = null;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const prev = str[i - 1];
    if (quote) {
      cur += ch;
      if (ch === quote && prev !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') depthParen++;
    else if (ch === ')') depthParen--;
    else if (ch === '{') depthBrace++;
    else if (ch === '}') depthBrace--;
    else if (ch === '[') depthBracket++;
    else if (ch === ']') depthBracket--;
    else if (ch === ',' && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
      args.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) args.push(cur);
  return args;
}

/**
 * Find a function body in source code using symbol line range when available,
 * falling back to brace-matched search for `function fnName(...)`.
 */
function sliceFunctionBody(content, fnName, sym = null) {
  if (!content || !fnName) return { body: '', startLine: 0, endLine: 0 };
  const lines = content.split(/\r?\n/);

  if (sym && sym.start_line > 0 && sym.end_line >= sym.start_line) {
    const startLine = sym.start_line;
    const endLine = Math.min(lines.length, sym.end_line);
    return {
      body: lines.slice(startLine - 1, endLine).join('\n'),
      startLine,
      endLine,
    };
  }

  // Fallback: brace-balanced function declaration lookup
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const fnRe = new RegExp(`(?:async\\s+)?function\\s+${escaped}\\s*\\(|(?:const|let|var)\\s+${escaped}\\s*=\\s*(?:async\\s*)?(?:\\([^)]*\\)|[a-zA-Z_$][\\w$]*)\\s*=>`);
  const startIdx = lines.findIndex((l) => fnRe.test(l));
  if (startIdx === -1) return { body: '', startLine: 0, endLine: 0 };

  let braceCount = 0;
  let started = false;
  let endIdx = startIdx;
  for (let i = startIdx; i < lines.length && i < startIdx + 250; i++) {
    const line = lines[i];
    for (const ch of line) {
      if (ch === '{') {
        braceCount++;
        started = true;
      } else if (ch === '}') {
        braceCount--;
      }
    }
    endIdx = i;
    if (started && braceCount <= 0) break;
  }
  return {
    body: lines.slice(startIdx, endIdx + 1).join('\n'),
    startLine: startIdx + 1,
    endLine: endIdx + 1,
  };
}

/**
 * Extract concrete DB operations performed INSIDE a specific function body.
 */
function extractDbOperations(body, startLine, models, handlerName, filePath) {
  if (!body || !models.length) return [];
  const ops = [];
  const seen = new Set();
  const lines = body.split(/\r?\n/);
  const modelByName = new Map(models.map((m) => [m.name, m]));
  const modelByTable = new Map(
    models.filter((m) => m.table_name).map((m) => [m.table_name.toLowerCase(), m])
  );

  // Track local vars instantiated with `new Model(...)` so `doc.save()` counts as create
  const instanceToModel = new Map();
  for (const line of lines) {
    const newMatch = line.match(/(?:const|let|var)\s+([a-zA-Z_$][\w$]*)\s*=\s*new\s+([a-zA-Z_$][\w$]*)\s*\(/);
    if (newMatch && modelByName.has(newMatch[2])) {
      instanceToModel.set(newMatch[1], modelByName.get(newMatch[2]));
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = startLine + i;

    // 1. Direct ORM calls: Model.findOne(...), User.create(...), prisma.user.findUnique(...)
    for (const m of line.matchAll(/\b([a-zA-Z_$][\w$]*)\.([a-zA-Z_$][\w$]*)\s*\(/g)) {
      const target = m[1];
      const method = m[2];
      const op = DB_METHOD_TO_OP[method];
      if (!op) continue;

      let matchedModel = modelByName.get(target) || instanceToModel.get(target);
      if (!matchedModel && modelByTable.has(target.toLowerCase())) {
        matchedModel = modelByTable.get(target.toLowerCase());
      }
      if (!matchedModel) continue;

      const key = `${matchedModel.id}:${op}:${handlerName}:${method}`;
      if (!seen.has(key)) {
        seen.add(key);
        ops.push({
          modelId: matchedModel.id,
          modelName: matchedModel.name,
          tableName: matchedModel.table_name,
          ormType: matchedModel.orm_type,
          operation: op,
          methodName: `${target}.${method}()`,
          handlerName,
          filePath,
          line: lineNo,
          evidenceSnippet: line.trim().slice(0, 140),
        });
      }
    }

    // 2. Supabase .from('table_name') calls
    for (const m of line.matchAll(/\.from\(\s*['"`]([^'"`]+)['"`]\s*\)/g)) {
      const tbl = m[1].toLowerCase();
      const matchedModel = modelByTable.get(tbl) || modelByName.get(m[1]);
      if (!matchedModel) continue;
      let op = 'read';
      const windowText = lines.slice(i, Math.min(lines.length, i + 4)).join(' ');
      if (/\.delete\s*\(/.test(windowText)) op = 'delete';
      else if (/\.update\s*\(/.test(windowText)) op = 'update';
      else if (/\.upsert\s*\(/.test(windowText)) op = 'update';
      else if (/\.insert\s*\(/.test(windowText)) op = 'create';

      const key = `${matchedModel.id}:${op}:${handlerName}:from`;
      if (!seen.has(key)) {
        seen.add(key);
        ops.push({
          modelId: matchedModel.id,
          modelName: matchedModel.name,
          tableName: matchedModel.table_name,
          ormType: matchedModel.orm_type,
          operation: op,
          methodName: `.from('${m[1]}')`,
          handlerName,
          filePath,
          line: lineNo,
          evidenceSnippet: line.trim().slice(0, 140),
        });
      }
    }

    // 3. Raw SQL queries (pg, postgres.js tagged template sql`...`, mysql2, sqlite, knex.raw)
    const sqlPatterns = [
      { re: /\bDELETE\s+FROM\s+["'`]?([a-zA-Z_]\w*)["'`]?/gi, op: 'delete', label: 'SQL DELETE' },
      { re: /\bINSERT\s+INTO\s+["'`]?([a-zA-Z_]\w*)["'`]?/gi, op: 'create', label: 'SQL INSERT' },
      { re: /\bUPDATE\s+["'`]?([a-zA-Z_]\w*)["'`]?\s+SET\b/gi, op: 'update', label: 'SQL UPDATE' },
      { re: /\b(?:FROM|JOIN)\s+["'`]?([a-zA-Z_]\w*)["'`]?/gi, op: 'read', label: 'SQL SELECT' },
    ];
    for (const pat of sqlPatterns) {
      for (const m of line.matchAll(pat.re)) {
        const tbl = m[1].toLowerCase();
        const matchedModel = modelByTable.get(tbl) || modelByName.get(m[1]);
        if (!matchedModel) continue;
        // Skip duplicate "read" hit when the same line is already a DELETE FROM / INSERT INTO
        if (pat.op === 'read' && /\bDELETE\s+FROM\b|\bINSERT\s+INTO\b/i.test(line)) continue;
        const key = `${matchedModel.id}:${pat.op}:${handlerName}:sql`;
        if (!seen.has(key)) {
          seen.add(key);
          ops.push({
            modelId: matchedModel.id,
            modelName: matchedModel.name,
            tableName: matchedModel.table_name,
            ormType: matchedModel.orm_type,
            operation: pat.op,
            methodName: `${pat.label} ${m[1]}`,
            handlerName,
            filePath,
            line: lineNo,
            evidenceSnippet: line.trim().slice(0, 140),
          });
        }
      }
    }
  }

  return ops;
}

/**
 * Extract identifier function calls inside a function body.
 */
function extractCalledFunctionNames(body) {
  const called = new Set();
  if (!body) return called;
  for (const m of body.matchAll(/\b([a-zA-Z_$][\w$]*)\s*\(/g)) {
    const name = m[1];
    if (!JS_KEYWORDS.has(name)) called.add(name);
  }
  return called;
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
    supabase.from('file_dependencies').select('source_file_id, target_file_id, imported_names, is_external').eq('repository_id', repoId).not('target_file_id', 'is', null),
    supabase.from('api_endpoints').select('*').eq('repository_id', repoId),
    supabase.from('api_frontend_links').select('*').eq('repository_id', repoId),
    supabase.from('db_models').select('id, name, table_name, file_id, orm_type').eq('repository_id', repoId),
    supabase.from('api_model_links').select('*').eq('repository_id', repoId),
    supabase.from('code_symbols').select('file_id, name, kind, start_line, end_line, is_exported').eq('repository_id', repoId),
  ]);

  const fileById = new Map((files || []).map((f) => [f.id, f]));
  const fileByPath = new Map((files || []).map((f) => [f.path, f]));

  // Build adjacency maps AND imported-symbol lookup maps
  const reverseAdj = new Map();
  const forwardAdj = new Map();
  const importedSymbolMap = new Map(); // sourceFileId -> Map(localName -> targetFileId)

  for (const d of deps || []) {
    if (!d.target_file_id) continue;
    if (!reverseAdj.has(d.target_file_id)) reverseAdj.set(d.target_file_id, new Set());
    reverseAdj.get(d.target_file_id).add(d.source_file_id);

    if (!forwardAdj.has(d.source_file_id)) forwardAdj.set(d.source_file_id, new Set());
    forwardAdj.get(d.source_file_id).add(d.target_file_id);

    if (Array.isArray(d.imported_names) && d.imported_names.length > 0) {
      if (!importedSymbolMap.has(d.source_file_id)) importedSymbolMap.set(d.source_file_id, new Map());
      const symMap = importedSymbolMap.get(d.source_file_id);
      for (const name of d.imported_names) {
        if (name) symMap.set(String(name).trim(), d.target_file_id);
      }
    }
  }

  // Group code symbols by file for fast lookup
  const symbolsByFile = new Map();
  for (const s of symbols || []) {
    if (!symbolsByFile.has(s.file_id)) symbolsByFile.set(s.file_id, []);
    symbolsByFile.get(s.file_id).push(s);
  }

  // Match seed files & exact endpoints
  const seedFileIds = new Set();
  const exactMatchedEndpoints = [];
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
        if (f.path.endsWith(p) || f.path.includes(p)) seedFileIds.add(f.id);
      }
    }
  }

  if (inputType === 'route' && route) {
    const lowerRoute = route.toLowerCase().trim().replace(/\/+$/, '') || '/';
    const routeTail = lowerRoute.split('/').filter(Boolean).pop() || '';
    for (const ep of endpoints || []) {
      const epPath = ep.path.toLowerCase().replace(/\/+$/, '') || '/';
      const epNorm = (ep.normalized_path || ep.path).toLowerCase().replace(/\/+$/, '') || '/';
      const epTail = epPath.split('/').filter(Boolean).pop() || '';
      const exactMatch =
        epPath === lowerRoute ||
        epNorm === lowerRoute ||
        (lowerRoute.endsWith(epPath) && epPath !== '/') ||
        (routeTail.length >= 3 && epTail === routeTail);
      if (exactMatch) {
        seedFileIds.add(ep.file_id);
        exactMatchedEndpoints.push(ep);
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

  // If nothing matched at all, return immediately so caller can respond 404 TARGET_NOT_FOUND
  if (seedFileIds.size === 0) {
    return {
      matchedSeedCount: 0,
      directlyAffectedFiles: [],
      indirectlyAffectedFiles: [],
      impactedApis: [],
      protectedRoutes: [],
      authDependentRoutes: [],
      coLocatedRoutes: [],
      impactedModels: [],
      coLocatedUnusedModels: [],
      impactedFrontend: [],
      breakingChanges: [],
      suggestedTests: [],
      scoreBreakdown: [],
      riskScore: 0,
      riskLevel: 'low',
      dependencyChains: [],
    };
  }

  // Preload content for seed files + direct outgoing files (controllers/helpers/middleware)
  const contentCache = new Map();
  async function loadFileContents(ids) {
    const missing = [...new Set(ids)].filter((id) => id && !contentCache.has(id));
    if (missing.length === 0) return;
    const { data: rows = [] } = await supabase
      .from('repo_files')
      .select('id, content')
      .in('id', missing);
    for (const r of rows || []) {
      contentCache.set(r.id, r.content || '');
    }
  }

  const initialFetchIds = new Set(seedFileIds);
  for (const id of seedFileIds) {
    for (const outId of forwardAdj.get(id) || []) initialFetchIds.add(outId);
  }
  await loadFileContents([...initialFetchIds]);

  // =========================================================================
  // HANDLER-LEVEL CALL & DB OPERATION TRACING
  // =========================================================================
  const directFileRecords = new Map(); // fileId -> evidence object
  const indirectFileRecords = new Map(); // fileId -> evidence object
  const directDbOps = []; // verified DB operations in target handler(s) + called helpers
  const tracedHelpers = []; // { fileId, filePath, fnName, startLine, calledFrom, dependencyPath }
  const dependencyChains = [];
  const authHelperTouched = { value: false, via: null };
  const resolvedHandlerFiles = new Set();

  function addFileEvidence(map, fileId, meta) {
    if (!fileId || !fileById.has(fileId)) return;
    if (map === indirectFileRecords && directFileRecords.has(fileId)) return;
    const f = fileById.get(fileId);
    const existing = map.get(fileId);
    if (existing && existing.confidence === 'high' && meta.confidence !== 'high') return;
    map.set(fileId, {
      id: f.id,
      path: f.path,
      role: f.role,
      layer: meta.layer || (f.role === 'frontend' ? 'frontend' : 'backend'),
      isTestFile: f.is_test_file,
      relation: meta.relation,
      dependencyType: meta.dependencyType,
      category: meta.category,
      functionName: meta.functionName || null,
      lineNumber: meta.lineNumber || null,
      codeSnippet: meta.codeSnippet || null,
      dependencyPath: meta.dependencyPath,
      reason: meta.reason,
      confidence: meta.confidence,
      status: meta.status,
    });
  }

  async function traceFunctionRecursively({ fileId, fnName, chain, depth = 0, visited }) {
    if (depth > 2) return;
    const key = `${fileId}:${fnName}`;
    if (visited.has(key)) return;
    visited.add(key);

    await loadFileContents([fileId]);
    const file = fileById.get(fileId);
    const content = contentCache.get(fileId) || '';
    if (!file || !content) return;

    const fileSyms = symbolsByFile.get(fileId) || [];
    const sym = fileSyms.find((s) => s.name === fnName);
    const { body, startLine } = sliceFunctionBody(content, fnName, sym);
    if (!body) return;

    // 1. Check DB operations inside THIS function body only
    const dbOps = extractDbOperations(body, startLine, models || [], fnName, file.path);
    for (const op of dbOps) {
      const opChain = [...chain, `${op.methodName} [${op.operation}]`];
      directDbOps.push({ ...op, dependencyPath: opChain });
      const modelFileId = (models || []).find((m) => m.id === op.modelId)?.file_id;
      if (modelFileId && modelFileId !== fileId) {
        addFileEvidence(indirectFileRecords, modelFileId, {
          relation: 'db_model',
          layer: 'backend',
          dependencyType: 'db_operation',
          category: 'transitive_dependency',
          functionName: fnName,
          lineNumber: op.line,
          codeSnippet: op.evidenceSnippet,
          dependencyPath: opChain,
          reason: `Model ${op.modelName} is directly queried via ${op.methodName} (${op.operation}) inside ${fnName}() at ${file.path}:${op.line}.`,
          confidence: 'high',
          status: 'confirmed',
        });
      }
    }

    // 2. Check function calls inside THIS function body
    const calledNames = extractCalledFunctionNames(body);
    const symMap = importedSymbolMap.get(fileId) || new Map();

    // Detect JWT/token generation or verification inside target handler/helper
    if (/\bsignToken\b|\bjwt\.sign\b|\bjwt\.verify\b/.test(body)) {
      authHelperTouched.value = true;
      authHelperTouched.via = `${fnName}() in ${file.path}`;
    }

    const bodyLines = body.split(/\r?\n/);

    for (const calleeName of calledNames) {
      if (calleeName === fnName) continue;
      const callIdx = bodyLines.findIndex((l) => new RegExp(`\\b${calleeName}\\s*\\(`).test(l));
      const callLineNo = callIdx >= 0 ? startLine + callIdx : startLine;
      const callSnippet = callIdx >= 0 ? bodyLines[callIdx].trim().slice(0, 140) : '';

      // Case A: imported helper function from another file (e.g. signToken from utils/helpers.js)
      if (symMap.has(calleeName)) {
        const targetFileId = symMap.get(calleeName);
        const targetFile = fileById.get(targetFileId);
        if (!targetFile) continue;

        await loadFileContents([targetFileId]);
        const targetSym = (symbolsByFile.get(targetFileId) || []).find((s) => s.name === calleeName);
        const targetLine = targetSym?.start_line || null;

        const nextChain = [...chain, `${calleeName}() (${targetFile.path}${targetLine ? `:${targetLine}` : ''})`];
        tracedHelpers.push({
          fileId: targetFileId,
          filePath: targetFile.path,
          fnName: calleeName,
          calledFrom: fnName,
          lineNumber: targetLine,
          callSiteLine: callLineNo,
          codeSnippet: callSnippet,
          dependencyPath: nextChain,
        });

        addFileEvidence(indirectFileRecords, targetFileId, {
          relation: 'helper_callee',
          layer: 'backend',
          dependencyType: 'function_call',
          category: 'transitive_dependency',
          functionName: calleeName,
          lineNumber: targetLine || callLineNo,
          codeSnippet: callSnippet,
          dependencyPath: nextChain,
          reason: `${fnName}() calls imported helper ${calleeName}() (defined at ${targetFile.path}${targetLine ? `:${targetLine}` : ''}).`,
          confidence: 'high',
          status: 'confirmed',
        });

        if (/token|jwt|auth/i.test(calleeName)) {
          authHelperTouched.value = true;
          authHelperTouched.via = `${calleeName}() in ${targetFile.path}${targetLine ? `:${targetLine}` : ''}`;
        }

        await traceFunctionRecursively({
          fileId: targetFileId,
          fnName: calleeName,
          chain: nextChain,
          depth: depth + 1,
          visited,
        });
        continue;
      }

      // Case B: local helper function in the same file (e.g. publicUser in authController.js)
      const localSym = fileSyms.find((s) => s.name === calleeName && s.kind === 'function');
      if (localSym) {
        const nextChain = [...chain, `${calleeName}() (${file.path}:${localSym.start_line})`];
        tracedHelpers.push({
          fileId,
          filePath: file.path,
          fnName: calleeName,
          calledFrom: fnName,
          lineNumber: localSym.start_line,
          callSiteLine: callLineNo,
          codeSnippet: callSnippet,
          dependencyPath: nextChain,
        });
        await traceFunctionRecursively({
          fileId,
          fnName: calleeName,
          chain: nextChain,
          depth: depth + 1,
          visited,
        });
      }
    }
  }

  const visitedFns = new Set();
  const parsedRouteInfoByEpId = new Map();

  // Parse all routes in seed files to distinguish exact handler vs co-located siblings
  for (const ep of endpoints || []) {
    if (seedFileIds.has(ep.file_id) || exactMatchedEndpoints.some((e) => e.id === ep.id)) {
      await loadFileContents([ep.file_id]);
      const content = contentCache.get(ep.file_id) || '';
      parsedRouteInfoByEpId.set(ep.id, parseRouteRegistration(content, ep.start_line));
    }
  }

  // Case 1: Route-level analysis (strictly trace target handler, NOT sibling routes!)
  if (inputType === 'route' && exactMatchedEndpoints.length > 0) {
    for (const ep of exactMatchedEndpoints) {
      const routeFile = fileById.get(ep.file_id);
      if (!routeFile) continue;
      const routeLabel = `${ep.method} ${ep.path} (${routeFile.path}:${ep.start_line})`;
      const parsed = parsedRouteInfoByEpId.get(ep.id) || parseRouteRegistration(contentCache.get(ep.file_id), ep.start_line);

      addFileEvidence(directFileRecords, routeFile.id, {
        relation: 'target_route',
        layer: 'backend',
        dependencyType: 'route_handler',
        category: 'direct_dependency',
        functionName: parsed.handlerExpr || ep.handler_name,
        lineNumber: ep.start_line,
        codeSnippet: parsed.rawLine || '',
        dependencyPath: [routeLabel],
        reason: `Defines the target endpoint ${ep.method} ${ep.path} at line ${ep.start_line}.`,
        confidence: 'high',
        status: 'confirmed',
      });

      // Resolve imported controller function (e.g. c.login -> authController.js:login)
      const symMap = importedSymbolMap.get(routeFile.id) || new Map();
      let handlerFileId = routeFile.id;
      let handlerFnName = parsed.handlerName || (ep.handler_name !== 'CallExpression' ? ep.handler_name : null);

      if (parsed.handlerObj && symMap.has(parsed.handlerObj)) {
        handlerFileId = symMap.get(parsed.handlerObj);
        resolvedHandlerFiles.add(handlerFileId);
      } else if (handlerFnName && symMap.has(handlerFnName)) {
        handlerFileId = symMap.get(handlerFnName);
        resolvedHandlerFiles.add(handlerFileId);
      }

      const handlerFile = fileById.get(handlerFileId);
      if (handlerFile && handlerFnName) {
        await loadFileContents([handlerFileId]);
        const handlerSym = (symbolsByFile.get(handlerFileId) || []).find((s) => s.name === handlerFnName);
        const handlerLine = handlerSym ? `:${handlerSym.start_line}` : '';
        const ctrlLines = (contentCache.get(handlerFileId) || '').split(/\r?\n/);
        const ctrlSnippet = handlerSym?.start_line ? (ctrlLines[handlerSym.start_line - 1] || '').trim().slice(0, 140) : '';
        const ctrlLabel = `${handlerFnName}() (${handlerFile.path}${handlerLine})`;
        const chain = [routeLabel, ctrlLabel];
        dependencyChains.push(chain);

        if (handlerFileId !== routeFile.id) {
          addFileEvidence(directFileRecords, handlerFileId, {
            relation: 'target_controller',
            layer: 'backend',
            dependencyType: 'function_call',
            category: 'direct_dependency',
            functionName: handlerFnName,
            lineNumber: handlerSym?.start_line || null,
            codeSnippet: ctrlSnippet,
            dependencyPath: chain,
            reason: `Route ${ep.method} ${ep.path} delegates execution to ${handlerFnName}() at ${handlerFile.path}${handlerLine}.`,
            confidence: 'high',
            status: 'confirmed',
          });
        }

        await traceFunctionRecursively({
          fileId: handlerFileId,
          fnName: handlerFnName,
          chain,
          depth: 0,
          visited: visitedFns,
        });
      }

      // Check route-level middlewares used by THIS route (excluding rate limiters)
      for (const mwName of parsed.middlewares || []) {
        if (NON_AUTH_LIMITER_RE.test(mwName)) continue;
        const mwFileId = symMap.get(mwName);
        if (mwFileId && fileById.has(mwFileId)) {
          const mwFile = fileById.get(mwFileId);
          addFileEvidence(indirectFileRecords, mwFileId, {
            relation: 'middleware',
            layer: 'backend',
            dependencyType: 'shared_middleware',
            category: 'transitive_dependency',
            functionName: mwName,
            lineNumber: ep.start_line,
            codeSnippet: parsed.rawLine || '',
            dependencyPath: [routeLabel, `${mwName} (${mwFile.path})`],
            reason: `Route ${ep.method} ${ep.path} executes middleware ${mwName} from ${mwFile.path}.`,
            confidence: 'high',
            status: 'confirmed',
          });
        }
      }
    }

    // If this is a login/token-issuing route that interacts with JWT signing, mark JWT verification middleware as a *potential* Authentication Dependent (NOT a direct break)
    const isAuthEntry =
      exactMatchedEndpoints.some((ep) => AUTH_ENTRY_ROUTE_RE.test(ep.path)) &&
      authHelperTouched.value;
    if (isAuthEntry) {
      for (const f of files || []) {
        if (f.role === 'middleware' && /auth/i.test(f.path) && !directFileRecords.has(f.id) && !indirectFileRecords.has(f.id)) {
          await loadFileContents([f.id]);
          const mwLines = (contentCache.get(f.id) || '').split(/\r?\n/);
          const verifyIdx = mwLines.findIndex((l) => /jwt\.verify/.test(l));
          addFileEvidence(indirectFileRecords, f.id, {
            relation: 'runtime_auth_verifier',
            layer: 'backend',
            dependencyType: 'runtime_auth_dependency',
            category: 'authentication_dependent',
            functionName: 'jwt.verify',
            lineNumber: verifyIdx >= 0 ? verifyIdx + 1 : null,
            codeSnippet: verifyIdx >= 0 ? mwLines[verifyIdx].trim().slice(0, 140) : '',
            dependencyPath: [
              `${exactMatchedEndpoints[0].method} ${exactMatchedEndpoints[0].path}`,
              authHelperTouched.via || 'token signing',
              f.path,
            ],
            reason: `Verifies JWT tokens issued by ${authHelperTouched.via || 'login'}. Existing valid JWT sessions remain UNAFFECTED unless token verification, signing secret, token format, or shared auth middleware changes.`,
            confidence: 'medium',
            status: 'potential',
          });
        }
      }
    }
  } else {
    // Case 2: Files / Diff / Symbol analysis — trace targeted files and their real importers
    for (const id of seedFileIds) {
      const f = fileById.get(id);
      if (!f) continue;
      addFileEvidence(directFileRecords, id, {
        relation: 'target',
        dependencyType: 'file_import',
        category: 'directly_impacted',
        dependencyPath: [f.path],
        reason: inputType === 'symbol'
          ? `Defines target symbol "${symbol}".`
          : `Directly modified target file.`,
        confidence: 'high',
        status: 'confirmed',
      });

      // If analyzing a specific symbol, trace its body directly!
      if (inputType === 'symbol' && symbol) {
        const matchingSyms = (symbolsByFile.get(id) || []).filter(
          (s) => s.name.toLowerCase() === symbol.toLowerCase() || s.name.toLowerCase().includes(symbol.toLowerCase())
        );
        for (const s of matchingSyms) {
          await traceFunctionRecursively({
            fileId: id,
            fnName: s.name,
            chain: [`${s.name}() (${f.path}:${s.start_line})`],
            depth: 0,
            visited: visitedFns,
          });
        }
      }
    }

    // Traverse reverse importers (who imports the modified file) up to 2 hops
    const visitedRev = new Set(seedFileIds);
    const queue = [...seedFileIds].map((id) => ({ id, depth: 0, path: [fileById.get(id)?.path || id] }));
    while (queue.length > 0) {
      const { id, depth, path } = queue.shift();
      if (depth >= 2) continue;
      for (const impId of reverseAdj.get(id) || []) {
        if (visitedRev.has(impId)) continue;
        visitedRev.add(impId);
        const impFile = fileById.get(impId);
        if (!impFile) continue;
        const nextPath = [...path, impFile.path];
        const targetMap = depth === 0 ? directFileRecords : indirectFileRecords;
        addFileEvidence(targetMap, impId, {
          relation: 'imported_by',
          dependencyType: 'file_import',
          category: depth === 0 ? 'directly_impacted' : 'transitively_impacted',
          dependencyPath: nextPath,
          reason: `Imports ${fileById.get(id)?.path} directly${depth > 0 ? ' (transitive importer)' : ''}.`,
          confidence: depth === 0 ? 'high' : 'medium',
          status: depth === 0 ? 'confirmed' : 'potential',
        });
        queue.push({ id: impId, depth: depth + 1, path: nextPath });
      }
    }
  }

  // =========================================================================
  // API IMPACT CLASSIFICATION (NO shared-file false positives!)
  // =========================================================================
  const directApiIds = new Set(exactMatchedEndpoints.map((e) => e.id));
  const modifiedMiddlewarePaths = new Set(
    [...directFileRecords.values()]
      .filter((f) => f.role === 'middleware')
      .map((f) => f.path)
  );
  const isTargetAuthEntry =
    inputType === 'route' &&
    exactMatchedEndpoints.some((ep) => AUTH_ENTRY_ROUTE_RE.test(ep.path));
  const isTargetMiddleware =
    inputType !== 'route' &&
    [...seedFileIds].some((id) => fileById.get(id)?.role === 'middleware');

  const directlyImpactedApis = [];
  const transitivelyImpactedApis = [];
  const authDependentRoutes = [];
  const coLocatedRoutes = [];

  for (const ep of endpoints || []) {
    const epFile = fileById.get(ep.file_id);
    if (!epFile) continue;
    const parsed = parsedRouteInfoByEpId.get(ep.id);
    const reallyProtected = hasStrictAuthMiddleware(ep, parsed?.middlewares || []);
    const displayHandler = parsed?.handlerExpr || ep.handler_name;

    // 1. Direct target route
    if (directApiIds.has(ep.id) || (inputType !== 'route' && seedFileIds.has(ep.file_id))) {
      directlyImpactedApis.push({
        id: ep.id,
        method: ep.method,
        path: ep.path,
        handlerName: displayHandler,
        authRequired: reallyProtected,
        filePath: epFile.path,
        startLine: ep.start_line,
        scope: 'direct_target',
        category: 'directly_impacted',
        dependencyPath: [`${ep.method} ${ep.path} (${epFile.path}:${ep.start_line})`],
        reason: inputType === 'route'
          ? 'Exact target endpoint selected for impact analysis.'
          : `Defined directly inside modified target file ${epFile.path}.`,
        confidence: 'high',
        status: 'confirmed',
      });
      continue;
    }

    // 2. Transitively impacted route (if a shared middleware or direct importer file was modified)
    if (isTargetMiddleware && directFileRecords.has(ep.file_id)) {
      transitivelyImpactedApis.push({
        id: ep.id,
        method: ep.method,
        path: ep.path,
        handlerName: displayHandler,
        authRequired: reallyProtected,
        filePath: epFile.path,
        startLine: ep.start_line,
        scope: 'transitive_handler',
        category: 'transitively_impacted',
        dependencyPath: [[...modifiedMiddlewarePaths][0] || 'middleware', `${ep.method} ${ep.path}`],
        reason: `Route file imports modified middleware directly.`,
        confidence: 'high',
        status: 'confirmed',
      });
      continue;
    }

    // 3. Co-located sibling route in the same file (e.g. /signup, /google in routes/auth.js)
    if (inputType === 'route' && seedFileIds.has(ep.file_id)) {
      if (reallyProtected && isTargetAuthEntry) {
        authDependentRoutes.push({
          id: ep.id,
          method: ep.method,
          path: ep.path,
          handlerName: displayHandler,
          authRequired: true,
          filePath: epFile.path,
          startLine: ep.start_line,
          scope: 'auth_dependent',
          category: 'auth_dependent',
          dependencyPath: [
            `${exactMatchedEndpoints[0].method} ${exactMatchedEndpoints[0].path}`,
            'JWT session issuance',
            `${ep.method} ${ep.path}`,
          ],
          reason: `Protected by auth middleware. Existing valid tokens still work if only /login fails, but new users cannot obtain tokens.`,
          confidence: 'medium',
          status: 'potential',
        });
      } else {
        coLocatedRoutes.push({
          id: ep.id,
          method: ep.method,
          path: ep.path,
          handlerName: displayHandler,
          authRequired: reallyProtected,
          filePath: epFile.path,
          startLine: ep.start_line,
          scope: 'co_located_unrelated',
          category: 'co_located_unrelated',
          dependencyPath: [epFile.path],
          reason: `Shares file ${epFile.path} with target route, but uses an independent handler (${displayHandler}). Not directly broken by changes to ${exactMatchedEndpoints[0]?.path || route}.`,
          confidence: 'high',
          status: 'potential',
        });
      }
      continue;
    }

    // 4. Protected routes in OTHER files when login/auth token flow is targeted
    if (reallyProtected && (isTargetAuthEntry || isTargetMiddleware)) {
      authDependentRoutes.push({
        id: ep.id,
        method: ep.method,
        path: ep.path,
        handlerName: displayHandler,
        authRequired: true,
        filePath: epFile.path,
        startLine: ep.start_line,
        scope: 'auth_dependent',
        category: 'auth_dependent',
        dependencyPath: [
          exactMatchedEndpoints[0]
            ? `${exactMatchedEndpoints[0].method} ${exactMatchedEndpoints[0].path}`
            : [...seedFileIds].map((id) => fileById.get(id)?.path).join(', '),
          'auth middleware (JWT)',
          `${ep.method} ${ep.path}`,
        ],
        reason: isTargetMiddleware
          ? `Uses the modified auth middleware to authorize requests.`
          : `Requires a valid JWT/session token. Existing logged-in sessions keep working if only /login changes, but new logins fail.`,
        confidence: isTargetMiddleware ? 'high' : 'low',
        status: isTargetMiddleware ? 'confirmed' : 'potential',
      });
    }
  }

  // Confirmed impacted APIs = direct + transitive ONLY (NOT co-located unrelated siblings!)
  const impactedApis = [...directlyImpactedApis, ...transitivelyImpactedApis];
  const impactedApiIds = new Set(impactedApis.map((ep) => ep.id));

  // =========================================================================
  // DATABASE IMPACT CLASSIFICATION (Handler-level ONLY!)
  // =========================================================================
  const directModelMap = new Map();
  for (const op of directDbOps) {
    if (!directModelMap.has(op.modelId)) {
      directModelMap.set(op.modelId, {
        id: op.modelId,
        name: op.modelName,
        tableName: op.tableName,
        ormType: op.ormType,
        filePath: fileById.get((models || []).find((m) => m.id === op.modelId)?.file_id)?.path || op.filePath,
        scope: 'direct_handler',
        category: 'directly_impacted',
        handlerName: op.handlerName,
        operation: op.operation,
        operations: [op.operation],
        methodName: op.methodName,
        evidenceSnippet: op.evidenceSnippet,
        dependencyPath: op.dependencyPath,
        reason: `Directly executed via ${op.methodName} (${op.operation}) inside ${op.handlerName}() at line ${op.line}.`,
        confidence: 'high',
        status: 'confirmed',
      });
    } else {
      const existing = directModelMap.get(op.modelId);
      if (!existing.operations.includes(op.operation)) existing.operations.push(op.operation);
    }
  }

  // For file/diff edits without a specific route/symbol, include models defined directly in target files
  if (inputType !== 'route' && directModelMap.size === 0) {
    for (const m of models || []) {
      if (seedFileIds.has(m.file_id)) {
        directModelMap.set(m.id, {
          id: m.id,
          name: m.name,
          tableName: m.table_name,
          ormType: m.orm_type,
          filePath: fileById.get(m.file_id)?.path || null,
          scope: 'direct_handler',
          category: 'directly_impacted',
          handlerName: null,
          operation: 'schema',
          operations: ['schema'],
          dependencyPath: [fileById.get(m.file_id)?.path || m.name],
          reason: `Model schema is defined directly inside modified file.`,
          confidence: 'high',
          status: 'confirmed',
        });
      }
    }
  }

  const impactedModels = [...directModelMap.values()];

  // Track unrelated models imported in the SAME controller/helper file (deduplicated, never counted in risk score!)
  const coLocatedUnusedModels = [];
  const seenUnusedModelIds = new Set();
  const relevantHandlerFileIds = new Set([...seedFileIds, ...resolvedHandlerFiles]);
  for (const hFileId of relevantHandlerFileIds) {
    for (const outId of forwardAdj.get(hFileId) || []) {
      for (const m of models || []) {
        if (m.file_id === outId && !directModelMap.has(m.id) && !seenUnusedModelIds.has(m.id)) {
          seenUnusedModelIds.add(m.id);
          coLocatedUnusedModels.push({
            id: m.id,
            name: m.name,
            tableName: m.table_name,
            ormType: m.orm_type,
            filePath: fileById.get(m.file_id)?.path || null,
            scope: 'same_file_other_function',
            category: 'co_located_unused',
            dependencyPath: [fileById.get(hFileId)?.path || '', fileById.get(m.file_id)?.path || ''].filter(Boolean),
            reason: `Imported by ${fileById.get(hFileId)?.path}, but NOT referenced inside the target handler body. Used by other functions in that file.`,
            confidence: 'high',
            status: 'excluded',
          });
        }
      }
    }
  }

  // Frontend API callers of DIRECTLY / TRANSITIVELY impacted APIs only (kept strictly separate from backend importers!)
  const impactedFrontend = (feLinks || [])
    .filter((l) => impactedApiIds.has(l.endpoint_id))
    .map((l) => ({
      frontendFilePath: fileById.get(l.frontend_file_id)?.path || null,
      rawUrl: l.raw_url,
      httpMethod: l.http_method,
      clientType: l.client_type,
      line: l.line_number,
      lineNumber: l.line_number,
      confidence: Number(l.confidence) >= 0.8 ? 'high' : Number(l.confidence) >= 0.5 ? 'medium' : 'low',
      confidenceScore: Number(l.confidence),
      layer: 'frontend',
      category: 'upstream_consumer',
      status: 'confirmed',
      reason: `Frontend client calls ${l.http_method || 'HTTP'} ${l.raw_url} directly.`,
    }));

  // =========================================================================
  // 4 DISTINCT DEPENDENCY CATEGORIES (Backend vs Frontend strictly separated!)
  // =========================================================================
  const allBackendRecords = [
    ...directFileRecords.values(),
    ...indirectFileRecords.values(),
  ];

  const directDependencies = allBackendRecords.filter((f) => f.category === 'direct_dependency' || f.category === 'directly_impacted');
  const transitiveDependencies = allBackendRecords.filter((f) => f.category === 'transitive_dependency' || f.category === 'transitively_impacted');
  const backendUpstreamConsumers = allBackendRecords.filter((f) => f.relation === 'imported_by' && f.layer === 'backend');
  const authDependentFiles = allBackendRecords.filter((f) => f.category === 'authentication_dependent' || f.category === 'auth_dependent');

  const upstreamConsumers = [
    ...backendUpstreamConsumers,
    ...impactedFrontend.map((fe) => ({
      id: `fe-${fe.frontendFilePath}-${fe.lineNumber}`,
      path: fe.frontendFilePath,
      role: 'frontend',
      layer: 'frontend',
      relation: 'frontend_api_consumer',
      dependencyType: 'http_api_call',
      category: 'upstream_consumer',
      functionName: fe.clientType || 'http',
      lineNumber: fe.lineNumber,
      codeSnippet: `${fe.httpMethod || 'REQUEST'} ${fe.rawUrl}`,
      dependencyPath: [fe.frontendFilePath, `${fe.httpMethod || 'HTTP'} ${fe.rawUrl}`],
      reason: fe.reason,
      confidence: fe.confidence,
      status: 'confirmed',
    })),
  ];

  // =========================================================================
  // TRANSPARENT RISK SCORE (Confirmed functional impact ONLY — NO JWT inflation, NO double-counting!)
  // =========================================================================
  const scoreBreakdown = [];
  let score = 0;

  if (isTargetAuthEntry) {
    score += 3;
    scoreBreakdown.push({
      points: 3,
      counted: true,
      status: 'confirmed',
      category: 'functional_criticality',
      confidence: 'high',
      reason: `Target (${exactMatchedEndpoints.map((e) => e.path).join(', ')}) is a core authentication entry point — breaking it blocks new user sign-ins.`,
    });
  } else if (isTargetMiddleware) {
    score += 3;
    scoreBreakdown.push({
      points: 3,
      counted: true,
      status: 'confirmed',
      category: 'shared_middleware',
      confidence: 'high',
      reason: `Modifies shared middleware used directly by ${transitivelyImpactedApis.length} route(s).`,
    });
  } else if (directlyImpactedApis.length > 0 || directFileRecords.size > 0) {
    score += 1;
    scoreBreakdown.push({
      points: 1,
      counted: true,
      status: 'confirmed',
      category: 'direct_target',
      confidence: 'high',
      reason: `Directly modifies ${directlyImpactedApis.length || directFileRecords.size} target handler(s)/file(s).`,
    });
  }

  // Verified handler DB operations ONLY
  const hasDelete = impactedModels.some((m) => (m.operations || []).includes('delete'));
  const hasWrite = impactedModels.some((m) => (m.operations || []).includes('create') || (m.operations || []).includes('update') || (m.operations || []).includes('schema'));
  const hasRead = impactedModels.some((m) => (m.operations || []).includes('read'));

  if (hasDelete) {
    score += 3;
    scoreBreakdown.push({
      points: 3,
      counted: true,
      status: 'confirmed',
      category: 'database_impact',
      confidence: 'high',
      reason: `Target handler performs destructive DB delete on: ${impactedModels.filter((m) => (m.operations || []).includes('delete')).map((m) => m.name).join(', ')}.`,
    });
  } else if (hasWrite) {
    score += 2;
    scoreBreakdown.push({
      points: 2,
      counted: true,
      status: 'confirmed',
      category: 'database_impact',
      confidence: 'high',
      reason: `Target handler writes/modifies DB model(s): ${impactedModels.map((m) => `${m.name} (${m.operations.join('/')})`).join(', ')}.`,
    });
  } else if (hasRead) {
    score += 1;
    scoreBreakdown.push({
      points: 1,
      counted: true,
      status: 'confirmed',
      category: 'database_impact',
      confidence: 'high',
      reason: `Target handler performs confirmed read query on: ${impactedModels.map((m) => `${m.name} (${m.methodName || 'read'})`).join(', ')}.`,
    });
  }

  // Shared helper note (only count if NOT already counted as target auth entry to avoid double-counting!)
  if (tracedHelpers.length > 0) {
    const uniqueHelpers = [...new Set(tracedHelpers.map((h) => h.fnName))];
    const shouldCountHelper = authHelperTouched.value && !isTargetAuthEntry && !isTargetMiddleware;
    const pts = shouldCountHelper ? 1 : 0;
    score += pts;
    scoreBreakdown.push({
      points: pts,
      counted: pts > 0,
      status: 'confirmed',
      category: 'helper_dependency',
      confidence: 'high',
      reason: shouldCountHelper
        ? `Calls shared auth/token helper: ${authHelperTouched.via || uniqueHelpers[0]}.`
        : `Calls helper(s) (${uniqueHelpers.slice(0, 4).join(', ')})${authHelperTouched.value ? ' — not double-counted with auth entry point score.' : '.'}`,
    });
  }

  // Confirmed frontend API consumers of the EXACT target endpoint
  if (impactedFrontend.length >= 3) {
    score += 2;
    scoreBreakdown.push({
      points: 2,
      counted: true,
      status: 'confirmed',
      category: 'frontend_consumers',
      confidence: 'high',
      reason: `${impactedFrontend.length} frontend API consumer(s) directly call the target endpoint(s).`,
    });
  } else if (impactedFrontend.length > 0) {
    score += 1;
    scoreBreakdown.push({
      points: 1,
      counted: true,
      status: 'confirmed',
      category: 'frontend_consumers',
      confidence: 'high',
      reason: `${impactedFrontend.length} frontend API consumer(s) directly call the target endpoint(s).`,
    });
  }

  // Authentication-dependent routes: DO NOT inflate score when only /login handler breaks!
  if (authDependentRoutes.length > 0) {
    const pts = isTargetMiddleware ? 2 : 0;
    score += pts;
    scoreBreakdown.push({
      points: pts,
      counted: pts > 0,
      status: isTargetMiddleware ? 'confirmed' : 'potential',
      category: 'authentication_dependents',
      confidence: isTargetMiddleware ? 'high' : 'low',
      reason: isTargetMiddleware
        ? `${authDependentRoutes.length} protected route(s) execute the modified auth middleware directly.`
        : `${authDependentRoutes.length} protected route(s) use JWT auth (not added to score: existing valid JWT sessions remain unaffected unless verification, signing secret, token format, or auth middleware changes).`,
    });
  }

  // Explicit transparency notes for EXCLUDED false positives
  if (coLocatedRoutes.length > 0) {
    scoreBreakdown.push({
      points: 0,
      counted: false,
      status: 'excluded',
      category: 'excluded_siblings',
      confidence: 'high',
      reason: `Excluded ${coLocatedRoutes.length} unrelated sibling route(s) in the same file (e.g. ${coLocatedRoutes.slice(0, 3).map((r) => r.path).join(', ')}).`,
    });
  }
  if (coLocatedUnusedModels.length > 0) {
    scoreBreakdown.push({
      points: 0,
      counted: false,
      status: 'excluded',
      category: 'excluded_models',
      confidence: 'high',
      reason: `Excluded ${coLocatedUnusedModels.length} unused same-file DB model import(s) (${coLocatedUnusedModels.slice(0, 4).map((m) => m.name).join(', ')}) not queried by target handler.`,
    });
  }

  const riskScore = Math.min(10, score);
  const riskFormula = scoreBreakdown
    .filter((b) => b.counted && b.points > 0)
    .map((b) => `+${b.points} (${b.category})`)
    .join(' ') + ` = ${riskScore}/10`;

  let riskLevel = 'low';
  if (riskScore >= 8) riskLevel = 'critical';
  else if (riskScore >= 5) riskLevel = 'high';
  else if (riskScore >= 3) riskLevel = 'medium';

  // Breaking change risks (pure verified evidence)
  const breakingChanges = [];
  if (isTargetAuthEntry) {
    breakingChanges.push({
      severity: 'high',
      reason: `Breaking ${exactMatchedEndpoints.map((e) => `${e.method} ${e.path}`).join(', ')} prevents new users from signing in and obtaining JWT tokens.`,
    });
  }
  if (isTargetMiddleware) {
    breakingChanges.push({
      severity: 'high',
      reason: `Modifying middleware (${[...modifiedMiddlewarePaths].join(', ')}) directly affects ${transitivelyImpactedApis.length} route(s).`,
    });
  }
  if (impactedModels.length > 0) {
    breakingChanges.push({
      severity: hasDelete ? 'high' : hasWrite ? 'medium' : 'info',
      reason: `Verified DB impact in target handler: ${impactedModels.map((m) => `${m.name} (${m.operations.join('/')})`).join(', ')}.`,
    });
  }
  if (impactedFrontend.length > 0) {
    breakingChanges.push({
      severity: 'medium',
      reason: `${impactedFrontend.length} frontend API call(s) directly call the target endpoint contract.`,
    });
  }

  // Targeted regression tests
  const suggestedTests = [];
  for (const ep of impactedApis.slice(0, 10)) {
    suggestedTests.push({
      type: 'api_regression',
      target: `${ep.method} ${ep.path}`,
      reason: ep.authRequired
        ? 'Verify authorized (200) and unauthorized (401/403) behavior.'
        : 'Verify valid credentials/payload response contract and error handling (401/400).',
    });
  }
  for (const m of impactedModels) {
    suggestedTests.push({
      type: 'database_integrity',
      target: `${m.name} (${m.operations.join('/')})`,
      reason: `Verify ${m.operations.join('/')} behavior for ${m.name} inside ${m.handlerName || 'target handler'}().`,
    });
  }

  return {
    matchedSeedCount: seedFileIds.size,
    // 4 distinct dependency categories (Backend vs Frontend strictly separated)
    directDependencies,
    transitiveDependencies,
    upstreamConsumers,
    authenticationDependents: authDependentFiles,
    // Backward-compatible report fields
    directlyAffectedFiles: [...directFileRecords.values()],
    indirectlyAffectedFiles: [...indirectFileRecords.values()],
    impactedApis,
    protectedRoutes: authDependentRoutes,
    authDependentRoutes,
    coLocatedRoutes,
    impactedModels,
    coLocatedUnusedModels,
    impactedFrontend,
    breakingChanges,
    suggestedTests,
    scoreBreakdown,
    riskFormula,
    riskScore,
    riskLevel,
    dependencyChains,
  };
}
