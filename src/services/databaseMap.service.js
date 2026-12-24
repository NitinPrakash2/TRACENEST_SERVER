import { getSupabase } from '../config/supabase.js';
import { parseMongooseModelsAst } from './analyzers/dbAnalyzer.js';

const READ_METHODS = /\.(?:find|findOne|findById|findAll|findMany|findFirst|findUnique|count|countDocuments|aggregate|distinct|exists|select)\s*\(/;
const CREATE_METHODS = /\.(?:create|insert|insertMany|createMany|bulkCreate|save)\s*\(/;
const UPDATE_METHODS = /\.(?:update|updateOne|updateMany|findByIdAndUpdate|findOneAndUpdate|replaceOne|upsert)\s*\(/;
const DELETE_METHODS = /\.(?:delete|deleteOne|deleteMany|findByIdAndDelete|findOneAndDelete|destroy|remove)\s*\(/;

function findVerifiedApiModelOps(content, filePath, modelNamesSet) {
  const ops = new Map(); // modelName -> { ops: Set, lineNumber, snippet }
  if (!content || modelNamesSet.size === 0) return ops;

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const m of line.matchAll(/\b([a-zA-Z_$][\w$]*)\.([a-zA-Z_$][\w$]*)\s*\(/g)) {
      const target = m[1];
      if (!modelNamesSet.has(target)) continue;
      const callText = `.${m[2]}(`;
      let op = null;
      if (DELETE_METHODS.test(callText)) op = 'delete';
      else if (UPDATE_METHODS.test(callText)) op = 'update';
      else if (CREATE_METHODS.test(callText)) op = 'create';
      else if (READ_METHODS.test(callText)) op = 'read';
      if (!op) continue;

      if (!ops.has(target)) {
        ops.set(target, {
          ops: new Set(),
          lineNumber: i + 1,
          snippet: line.trim().slice(0, 120),
          filePath,
        });
      }
      ops.get(target).ops.add(op);
    }
  }
  return ops;
}

/**
 * Unwrap route handler like `asyncHandler(c.login)` from a route file line.
 */
function resolveRouteHandlerRef(routeContent, startLine) {
  if (!routeContent || !startLine) return { obj: null, fn: null };
  const lines = routeContent.split(/\r?\n/);
  const firstLine = (lines[startLine - 1] || '').trim();
  // Join continuation lines ONLY until the current statement closes with `);`
  let snippet = firstLine;
  let idx = startLine;
  while (!/\)\s*;/.test(snippet) && idx < Math.min(lines.length, startLine + 3)) {
    snippet += ' ' + (lines[idx] || '').trim();
    idx++;
  }
  const callMatch = snippet.match(/\.(?:get|post|put|patch|delete|all)\s*\(([\s\S]*?)\)\s*;/i)
    || snippet.match(/\.(?:get|post|put|patch|delete|all)\s*\(([\s\S]*)$/i);
  if (!callMatch) return { obj: null, fn: null };
  const args = callMatch[1].split(',');
  let last = (args[args.length - 1] || '').trim();
  const wrap = last.match(/^(?:asyncHandler|catchAsync|wrapAsync|wrap)\s*\(\s*([\s\S]+?)\s*\)$/);
  if (wrap) last = wrap[1].trim();
  const member = last.match(/^([a-zA-Z_$][\w$]*)\.([a-zA-Z_$][\w$]*)$/);
  if (member) return { obj: member[1], fn: member[2] };
  const plain = last.match(/^([a-zA-Z_$][\w$]*)$/);
  if (plain) return { obj: null, fn: plain[1] };
  return { obj: null, fn: null };
}

/**
 * Slice a named function body out of a controller/service file.
 */
function sliceFn(content, fnName, sym = null) {
  if (!content || !fnName) return { body: '', startLine: 1 };
  const lines = content.split(/\r?\n/);
  if (sym && sym.start_line > 0 && sym.end_line >= sym.start_line) {
    return {
      body: lines.slice(sym.start_line - 1, Math.min(lines.length, sym.end_line)).join('\n'),
      startLine: sym.start_line,
    };
  }
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:async\\s+)?function\\s+${escaped}\\s*\\(|(?:const|let|var)\\s+${escaped}\\s*=\\s*(?:async\\s*)?(?:\\([^)]*\\)|[a-zA-Z_$][\\w$]*)\\s*=>`);
  const startIdx = lines.findIndex((l) => re.test(l));
  if (startIdx === -1) return { body: '', startLine: 1 };
  let brace = 0;
  let started = false;
  let endIdx = startIdx;
  for (let i = startIdx; i < lines.length && i < startIdx + 250; i++) {
    for (const ch of lines[i]) {
      if (ch === '{') { brace++; started = true; }
      else if (ch === '}') brace--;
    }
    endIdx = i;
    if (started && brace <= 0) break;
  }
  return { body: lines.slice(startIdx, endIdx + 1).join('\n'), startLine: startIdx + 1 };
}

/**
 * Builds an AST-verified, deduplicated Database Map live from stored repo source code.
 * Works across Mongoose, Prisma, SQL, Postgres, Supabase, Sequelize, and Firestore.
 */
export async function buildVerifiedDatabaseMap(repoId) {
  const supabase = getSupabase();

  const [
    { data: dbModels = [] },
    { data: dbRels = [] },
    { data: files = [] },
    { data: endpoints = [] },
    { data: deps = [] },
    { data: symbols = [] },
    { data: storedApiLinks = [] },
  ] = await Promise.all([
    supabase.from('db_models').select('id, name, table_name, orm_type, file_id, fields').eq('repository_id', repoId),
    supabase.from('db_relationships').select('*').eq('repository_id', repoId),
    supabase.from('repo_files').select('id, path, role, content').eq('repository_id', repoId),
    supabase.from('api_endpoints').select('id, method, path, handler_name, file_id, start_line').eq('repository_id', repoId),
    supabase.from('file_dependencies').select('source_file_id, target_file_id, imported_names').eq('repository_id', repoId).not('target_file_id', 'is', null),
    supabase.from('code_symbols').select('file_id, name, start_line, end_line').eq('repository_id', repoId),
    supabase.from('api_model_links').select('model_id, endpoint_id, access_type, confidence, api_endpoints(id, method, path)').eq('repository_id', repoId),
  ]);

  const fileById = new Map((files || []).map((f) => [f.id, f]));
  const hasMongoose = (dbModels || []).some((m) => m.orm_type === 'mongoose');

  // Map stored DB model IDs by lowercase name so existing IDs remain stable
  const storedIdByName = new Map();
  for (const m of dbModels || []) {
    storedIdByName.set(m.name.toLowerCase(), m.id);
  }

  // Build AST-verified Mongoose metadata when repo uses Mongoose
  const modelMetaByName = new Map();
  const astRelationships = [];
  const allEmbeddedDocs = [];
  const allUnsupported = [];

  if (hasMongoose) {
    for (const f of files || []) {
      if (!f.content || !/mongoose\.Schema|new\s+Schema/.test(f.content)) continue;
      if (!/mongoose\.model\s*\(/.test(f.content)) continue;
      const parsed = parseMongooseModelsAst(f.path, f.content);
      for (const m of parsed.models) {
        if (!modelMetaByName.has(m.name.toLowerCase())) {
          modelMetaByName.set(m.name.toLowerCase(), {
            ...m,
            id: storedIdByName.get(m.name.toLowerCase()) || `ast-${m.name}`,
            embeddedDocs: parsed.embeddedDocs.filter((e) => e.modelName === m.name),
            unsupportedPatterns: parsed.unsupportedPatterns.filter((u) => u.modelName === m.name),
          });
        }
      }
      astRelationships.push(...parsed.relationships);
      allEmbeddedDocs.push(...parsed.embeddedDocs);
      allUnsupported.push(...parsed.unsupportedPatterns);
    }
  }

  // Deduplicate models (prefer AST-parsed Mongoose models when available)
  const nodesMap = new Map();
  for (const m of dbModels || []) {
    const key = m.name.toLowerCase();
    if (nodesMap.has(key)) continue;
    const astMeta = modelMetaByName.get(key);
    const filePath = astMeta?.filePath || fileById.get(m.file_id)?.path || null;

    nodesMap.set(key, {
      id: m.id,
      name: astMeta?.name || m.name,
      tableName: astMeta ? (astMeta.tableName || null) : m.table_name,
      collectionVerified: astMeta ? astMeta.collectionVerified : Boolean(m.table_name),
      ormType: m.orm_type,
      filePath,
      startLine: astMeta?.startLine || null,
      fields: astMeta ? astMeta.fields : (m.fields || []),
      embeddedDocs: astMeta?.embeddedDocs || [],
      unsupportedPatterns: astMeta?.unsupportedPatterns || [],
      linkedApis: [],
    });
  }

  // Catch any Mongoose model discovered by AST that wasn't in db_models
  for (const [key, astMeta] of modelMetaByName.entries()) {
    if (!nodesMap.has(key)) {
      nodesMap.set(key, {
        id: astMeta.id,
        name: astMeta.name,
        tableName: astMeta.tableName || null,
        collectionVerified: astMeta.collectionVerified,
        ormType: 'mongoose',
        filePath: astMeta.filePath,
        startLine: astMeta.startLine,
        fields: astMeta.fields,
        embeddedDocs: astMeta.embeddedDocs || [],
        unsupportedPatterns: astMeta.unsupportedPatterns || [],
        linkedApis: [],
      });
    }
  }

  const nodeIdByName = new Map();
  for (const n of nodesMap.values()) {
    nodeIdByName.set(n.name.toLowerCase(), n.id);
    if (n.tableName) nodeIdByName.set(n.tableName.toLowerCase(), n.id);
  }

  // Deduplicate relationships & separate confirmed vs inferred vs unresolved
  const edgeMap = new Map();
  const unresolvedReferences = [];
  const rawRels = hasMongoose && astRelationships.length > 0
    ? astRelationships
    : (dbRels || []).map((r) => ({
        id: r.id,
        sourceModelName: [...nodesMap.values()].find((n) => n.id === r.source_model_id)?.name || null,
        sourceModelId: r.source_model_id,
        targetModelName: r.target_model_name,
        targetModelId: r.target_model_id,
        relationType: r.relation_type,
        fieldName: r.field_name,
        lineNumber: r.line_number,
        confidence: r.relation_type === 'inferred_fk' ? 'inferred' : 'confirmed',
        isArray: r.relation_type === 'array_ref' || r.relation_type === 'hasMany',
        cardinality: r.relation_type === 'inferred_fk' ? 'unknown' : (r.relation_type === 'hasMany' || r.relation_type === 'array_ref' ? 'one-to-many' : 'many-to-one'),
      }));

  for (const r of rawRels) {
    const sourceId = r.sourceModelId || (r.sourceModelName ? nodeIdByName.get(r.sourceModelName.toLowerCase()) : null);
    const targetId = r.targetModelId || (r.targetModelName ? nodeIdByName.get(r.targetModelName.toLowerCase()) : null);
    const sourceName = r.sourceModelName || [...nodesMap.values()].find((n) => n.id === sourceId)?.name;

    if (!sourceId || !targetId) {
      unresolvedReferences.push({
        sourceModel: sourceName || 'unknown',
        targetModelName: r.targetModelName || 'unknown',
        fieldName: r.fieldName || null,
        filePath: r.filePath || [...nodesMap.values()].find((n) => n.id === sourceId)?.filePath || null,
        lineNumber: r.lineNumber || null,
        reason: `Declared ref '${r.targetModelName}' does not match any indexed model.`,
      });
      continue;
    }

    const dedupeKey = `${sourceId}:${r.fieldName || ''}:${targetId}`;
    if (edgeMap.has(dedupeKey)) continue;

    edgeMap.set(dedupeKey, {
      id: r.id || `rel-${dedupeKey}`,
      source: sourceId,
      target: targetId,
      sourceName,
      targetName: r.targetModelName,
      relationType: r.relationType,
      cardinality: r.cardinality || (r.isArray ? 'one-to-many' : 'many-to-one'),
      direction: `${sourceName} -> ${r.targetModelName}`,
      fieldName: r.fieldName || null,
      filePath: r.filePath || [...nodesMap.values()].find((n) => n.id === sourceId)?.filePath || null,
      lineNumber: r.lineNumber || null,
      confidence: r.confidence || 'confirmed',
      isArray: Boolean(r.isArray),
    });
  }

  // Verified API -> Model read/write links (source-code verified for Mongoose!)
  const nodeById = new Map([...nodesMap.values()].map((n) => [n.id, n]));
  const modelNamesSet = new Set([...nodesMap.values()].map((n) => n.name));

  if (hasMongoose) {
    const importedSymMap = new Map();
    for (const d of deps || []) {
      if (!Array.isArray(d.imported_names)) continue;
      if (!importedSymMap.has(d.source_file_id)) importedSymMap.set(d.source_file_id, new Map());
      for (const name of d.imported_names) {
        if (name) importedSymMap.get(d.source_file_id).set(name, d.target_file_id);
      }
    }

    const symbolsByFile = new Map();
    for (const s of symbols || []) {
      if (!symbolsByFile.has(s.file_id)) symbolsByFile.set(s.file_id, []);
      symbolsByFile.get(s.file_id).push(s);
    }

    const apiLinkSeen = new Set();
    for (const ep of endpoints || []) {
      const routeFile = fileById.get(ep.file_id);
      if (!routeFile?.content) continue;
      const ref = resolveRouteHandlerRef(routeFile.content, ep.start_line);
      const symMap = importedSymMap.get(ep.file_id) || new Map();

      let handlerFileId = ep.file_id;
      let fnName = ref.fn || ep.handler_name;
      if (ref.obj && symMap.has(ref.obj)) handlerFileId = symMap.get(ref.obj);
      else if (fnName && symMap.has(fnName)) handlerFileId = symMap.get(fnName);

      const handlerFile = fileById.get(handlerFileId);
      if (!handlerFile?.content) continue;

      const sym = (symbolsByFile.get(handlerFileId) || []).find((s) => s.name === fnName);
      const { body, startLine } = sliceFn(handlerFile.content, fnName, sym);
      if (!body) continue;

      const opsMap = findVerifiedApiModelOps(body, handlerFile.path, modelNamesSet);
      for (const [mName, info] of opsMap.entries()) {
        const mId = nodeIdByName.get(mName.toLowerCase());
        const node = nodeById.get(mId);
        if (!node) continue;
        const linkKey = `${mId}:${ep.id}`;
        if (apiLinkSeen.has(linkKey)) continue;
        apiLinkSeen.add(linkKey);

        const opList = [...info.ops];
        const hasWrite = opList.some((o) => o === 'create' || o === 'update' || o === 'delete');
        const hasRead = opList.includes('read');
        const accessType = hasWrite && hasRead ? 'read/write' : hasWrite ? 'write' : 'read';

        node.linkedApis.push({
          id: ep.id,
          method: ep.method,
          path: ep.path,
          handlerName: fnName,
          accessType,
          operations: opList,
          filePath: handlerFile.path,
          lineNumber: startLine + info.lineNumber - 1,
          verified: true,
        });
      }
    }
  } else {
    // Non-Mongoose repos keep stored verified API links (deduplicated)
    const apiLinkSeen = new Set();
    for (const l of storedApiLinks || []) {
      if (!l.api_endpoints) continue;
      const node = nodeById.get(l.model_id);
      if (!node) continue;
      const key = `${l.model_id}:${l.api_endpoints.id}`;
      if (apiLinkSeen.has(key)) continue;
      apiLinkSeen.add(key);
      node.linkedApis.push({
        id: l.api_endpoints.id,
        method: l.api_endpoints.method,
        path: l.api_endpoints.path,
        accessType: l.access_type,
        verified: true,
      });
    }
  }

  const nodes = [...nodesMap.values()];
  const edges = [...edgeMap.values()];

  return {
    nodes,
    edges,
    embeddedDocs: allEmbeddedDocs,
    unresolvedReferences,
    unsupportedPatterns: allUnsupported,
    stats: {
      modelCount: nodes.length,
      relationshipCount: edges.length,
      confirmedRelationshipCount: edges.filter((e) => e.confidence === 'confirmed').length,
      inferredRelationshipCount: edges.filter((e) => e.confidence === 'inferred').length,
      arrayRefCount: edges.filter((e) => e.isArray).length,
      embeddedDocCount: allEmbeddedDocs.length,
      unresolvedRefCount: unresolvedReferences.length,
      unsupportedPatternCount: allUnsupported.length,
    },
  };
}
