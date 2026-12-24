import { getSupabase } from '../config/supabase.js';
import { computeImpactAnalysis } from './impact.service.js';

const NON_CODE_FILE_RE = /\.(md|txt|rst|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|eot|lock|map)$/i;
const DOC_OR_ASSET_RE = /(^|\/)(docs?|\.github|public|assets)\/|\.(md|txt|css|scss|sass|less|png|jpe?g|gif|svg|webp|ico)$/i;
const MODEL_FILE_RE = /(\/|^)(models?|schemas?|prisma|migrations?|drizzle|entities|db)\/|\.prisma$|\.sql$/i;
const ROUTE_FILE_RE = /(\/|^)(routes?|routers?|endpoints?|api)\//i;
const MW_FILE_RE = /(\/|^)(middlewares?|guards?|interceptors?)\//i;

/**
 * Parse a unified git patch hunk string into line-numbered added/removed changes.
 */
export function parsePatchChanges(patch = '') {
  const added = [];
  const removed = [];
  if (!patch) return { added, removed };

  let oldLine = 0;
  let newLine = 0;
  const lines = patch.split(/\r?\n/);

  for (const line of lines) {
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      oldLine = Number.parseInt(hunk[1], 10);
      newLine = Number.parseInt(hunk[2], 10);
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      added.push({ lineNumber: newLine, content: line.slice(1) });
      newLine++;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      removed.push({ lineNumber: oldLine, content: line.slice(1) });
      oldLine++;
    } else {
      oldLine++;
      newLine++;
    }
  }

  return { added, removed };
}

/**
 * Detect verified API changes inside a file's real diff patch.
 */
function detectApiChangesInPatch(filePath, status, parsedPatch) {
  const findings = [];
  const routeRe = /\b(?:router|app)\.(get|post|put|patch|delete|all|use)\s*\(\s*['"`]([^'"`]*)['"`]/i;
  const reqBodyRe = /req\.(?:body|params|query)\b/;
  const resContractRe = /res\.(?:status|json|send)\s*\(/;
  const authMwRe = /\b(auth|requireAuth|verifyToken|rbac|protect|authenticate|rateLimit)\b/;

  const removedRoutes = new Map();
  const addedRoutes = new Map();

  for (const r of parsedPatch.removed) {
    const m = r.content.match(routeRe);
    if (m) {
      const key = `${m[1].toUpperCase()} ${m[2]}`;
      removedRoutes.set(key, { lineNumber: r.lineNumber, snippet: r.content.trim().slice(0, 140), method: m[1].toUpperCase(), path: m[2] });
    }
  }

  for (const a of parsedPatch.added) {
    const m = a.content.match(routeRe);
    if (m) {
      const key = `${m[1].toUpperCase()} ${m[2]}`;
      addedRoutes.set(key, { lineNumber: a.lineNumber, snippet: a.content.trim().slice(0, 140), method: m[1].toUpperCase(), path: m[2] });
    }
  }

  // Routes removed (or changed method/path/middleware)
  for (const [key, info] of removedRoutes.entries()) {
    if (!addedRoutes.has(key)) {
      findings.push({
        type: status === 'removed' ? 'route_deleted' : 'route_modified_or_removed',
        severity: 'high',
        confidence: 'high',
        status: 'confirmed',
        filePath,
        lineNumber: info.lineNumber,
        target: key,
        reason: `Route definition "${key}" was ${status === 'removed' ? 'deleted' : 'removed or changed'} in this PR.`,
        evidenceSnippet: info.snippet,
      });
    } else {
      const newInfo = addedRoutes.get(key);
      if (info.snippet !== newInfo.snippet) {
        const mwChanged = authMwRe.test(info.snippet) !== authMwRe.test(newInfo.snippet);
        findings.push({
          type: mwChanged ? 'middleware_changed' : 'route_handler_changed',
          severity: mwChanged ? 'high' : 'medium',
          confidence: 'high',
          status: 'confirmed',
          filePath,
          lineNumber: newInfo.lineNumber,
          target: key,
          reason: mwChanged
            ? `Authentication/security middleware changed on route "${key}".`
            : `Handler or middleware wiring modified on route "${key}".`,
          evidenceSnippet: newInfo.snippet,
        });
      }
    }
  }

  // Newly added routes (informational / non-breaking)
  for (const [key, info] of addedRoutes.entries()) {
    if (!removedRoutes.has(key)) {
      findings.push({
        type: 'route_added',
        severity: 'info',
        confidence: 'high',
        status: 'confirmed',
        filePath,
        lineNumber: info.lineNumber,
        target: key,
        reason: `New route "${key}" added (typically non-breaking).`,
        evidenceSnippet: info.snippet,
      });
    }
  }

  // Request / response contract edits inside controllers or routes (only if real removed lines exist)
  if (removedRoutes.size === 0 && (ROUTE_FILE_RE.test(filePath) || /controllers?\//i.test(filePath))) {
    const reqChanged = parsedPatch.removed.find((r) => reqBodyRe.test(r.content));
    if (reqChanged) {
      findings.push({
        type: 'request_contract_changed',
        severity: 'medium',
        confidence: 'medium',
        status: 'potential',
        filePath,
        lineNumber: reqChanged.lineNumber,
        target: filePath,
        reason: 'Request input handling (req.body/params/query) was modified — verify caller compatibility.',
        evidenceSnippet: reqChanged.content.trim().slice(0, 140),
      });
    }
    const resChanged = parsedPatch.removed.find((r) => resContractRe.test(r.content));
    if (resChanged) {
      findings.push({
        type: 'response_contract_changed',
        severity: 'medium',
        confidence: 'medium',
        status: 'potential',
        filePath,
        lineNumber: resChanged.lineNumber,
        target: filePath,
        reason: 'Response status or JSON payload was modified — verify frontend/API consumers.',
        evidenceSnippet: resChanged.content.trim().slice(0, 140),
      });
    }
  }

  return findings;
}

/**
 * Detect database schema / model / SQL changes inside a file's real diff patch.
 */
function detectDbChangesInPatch(filePath, status, parsedPatch) {
  const findings = [];
  if (!MODEL_FILE_RE.test(filePath)) return findings;

  const isSchemaSql = /\b(CREATE|ALTER|DROP)\s+TABLE\b|\bREFERENCES\b/i;
  const isMongooseField = /^\s*[a-zA-Z_]\w*\s*:\s*\{[^}]*(?:type|ref|required|unique|enum|default)/;
  const isRefChange = /\bref\s*:\s*['"][^'"]+['"]/;

  if (status === 'removed') {
    findings.push({
      type: 'model_deleted',
      severity: 'high',
      confidence: 'high',
      status: 'confirmed',
      filePath,
      lineNumber: 1,
      reason: `Database model/schema file ${filePath} was deleted.`,
      evidenceSnippet: '(entire file deleted)',
    });
    return findings;
  }

  for (const r of parsedPatch.removed) {
    if (isRefChange.test(r.content)) {
      findings.push({
        type: 'relationship_changed',
        severity: 'high',
        confidence: 'high',
        status: 'confirmed',
        filePath,
        lineNumber: r.lineNumber,
        reason: 'Database model reference/relationship (ref) was removed or modified.',
        evidenceSnippet: r.content.trim().slice(0, 140),
      });
      break;
    }
  }

  const removedField = parsedPatch.removed.find((r) => isMongooseField.test(r.content) || isSchemaSql.test(r.content));
  if (removedField) {
    findings.push({
      type: 'schema_field_modified',
      severity: /\bDROP\s+TABLE\b/i.test(removedField.content) ? 'high' : 'medium',
      confidence: 'high',
      status: 'confirmed',
      filePath,
      lineNumber: removedField.lineNumber,
      reason: 'Database schema field/constraint or SQL DDL statement was modified or removed.',
      evidenceSnippet: removedField.content.trim().slice(0, 140),
    });
  } else {
    const addedField = parsedPatch.added.find((a) => isMongooseField.test(a.content) || isSchemaSql.test(a.content));
    if (addedField) {
      findings.push({
        type: 'schema_field_added',
        severity: 'low',
        confidence: 'high',
        status: 'confirmed',
        filePath,
        lineNumber: addedField.lineNumber,
        reason: 'Database schema field/table definition was added.',
        evidenceSnippet: addedField.content.trim().slice(0, 140),
      });
    }
  }

  return findings;
}

/**
 * Full dynamic, source-evidence-backed PR analysis for ANY GitHub repository.
 */
export async function analyzePullRequest(repoId, prDetail, prFiles = [], { diffTruncated = false } = {}) {
  const supabase = getSupabase();

  const modifiedFiles = prFiles.map((f) => ({
    path: f.filename,
    previousPath: f.previous_filename || null,
    status: f.status, // added | modified | removed | renamed
    additions: f.additions || 0,
    deletions: f.deletions || 0,
    changes: f.changes || 0,
    isCodeFile: !NON_CODE_FILE_RE.test(f.filename || ''),
    isDocOrAsset: DOC_OR_ASSET_RE.test(f.filename || ''),
    patchTruncated: Boolean(f.filename && f.changes > 0 && !f.patch),
  }));

  const deletedOrRenamedFiles = modifiedFiles.filter((f) => f.status === 'removed' || f.status === 'renamed');
  const codeFiles = modifiedFiles.filter((f) => f.isCodeFile && !f.isDocOrAsset);
  const pathsForGraph = [
    ...new Set([
      ...codeFiles.map((f) => f.path),
      ...deletedOrRenamedFiles.map((f) => f.previousPath).filter(Boolean),
    ]),
  ];

  // Parse real patches for API, DB, and middleware changes
  const apiChanges = [];
  const dbChanges = [];
  const middlewareChanges = [];

  for (const f of prFiles) {
    if (!f.patch && f.status !== 'removed') continue;
    const parsed = parsePatchChanges(f.patch || '');
    if (ROUTE_FILE_RE.test(f.filename) || /controllers?\//i.test(f.filename)) {
      apiChanges.push(...detectApiChangesInPatch(f.filename, f.status, parsed));
    }
    if (MODEL_FILE_RE.test(f.filename)) {
      dbChanges.push(...detectDbChangesInPatch(f.filename, f.status, parsed));
    }
    if (MW_FILE_RE.test(f.filename) && (parsed.removed.length > 0 || f.status === 'removed')) {
      middlewareChanges.push({
        type: f.status === 'removed' ? 'middleware_deleted' : 'middleware_modified',
        severity: 'high',
        confidence: 'high',
        status: 'confirmed',
        filePath: f.filename,
        lineNumber: parsed.removed[0]?.lineNumber || 1,
        reason: `Shared middleware file ${f.filename} was ${f.status === 'removed' ? 'deleted' : 'modified'}.`,
        evidenceSnippet: parsed.removed[0]?.content?.trim()?.slice(0, 140) || '(file deleted)',
      });
    }
  }

  // Check if any deleted or renamed file is STILL imported in the indexed dependency graph
  const brokenImports = [];
  if (deletedOrRenamedFiles.length > 0) {
    const [{ data: repoFiles = [] }, { data: deps = [] }] = await Promise.all([
      supabase.from('repo_files').select('id, path').eq('repository_id', repoId),
      supabase.from('file_dependencies').select('source_file_id, target_file_id, target_path, line_number').eq('repository_id', repoId),
    ]);
    const fileById = new Map((repoFiles || []).map((rf) => [rf.id, rf]));
    const targetIdsByPath = new Map();
    for (const rf of repoFiles || []) targetIdsByPath.set(rf.path, rf.id);

    for (const df of deletedOrRenamedFiles) {
      const checkPath = df.status === 'renamed' ? df.previousPath : df.path;
      const tid = checkPath ? targetIdsByPath.get(checkPath) : null;
      if (!tid) continue;
      for (const d of deps || []) {
        if (d.target_file_id !== tid) continue;
        const importer = fileById.get(d.source_file_id);
        if (!importer || pathsForGraph.includes(importer.path)) continue;
        brokenImports.push({
          type: df.status === 'removed' ? 'import_of_deleted_file' : 'import_of_renamed_file',
          severity: 'high',
          confidence: 'high',
          status: 'confirmed',
          filePath: importer.path,
          lineNumber: d.line_number || null,
          target: checkPath,
          reason: `${importer.path} imports ${df.status} file "${checkPath}"${df.status === 'renamed' ? ` (now "${df.path}")` : ''}.`,
          evidenceSnippet: d.target_path || checkPath,
        });
      }
    }
  }

  // Reuse existing TraceNest Impact Analysis engine on the REAL changed source paths
  const impact = pathsForGraph.length > 0
    ? await computeImpactAnalysis(repoId, { inputType: 'files', filePaths: pathsForGraph })
    : {
        matchedSeedCount: 0,
        directDependencies: [],
        transitiveDependencies: [],
        upstreamConsumers: [],
        authenticationDependents: [],
        impactedApis: [],
        impactedModels: [],
        impactedFrontend: [],
        breakingChanges: [],
        suggestedTests: [],
        riskScore: 0,
        riskLevel: 'low',
      };

  // Build transparent, evidence-backed PR risk score (never inflated by docs/assets or unverified files!)
  const scoreBreakdown = [];
  let score = 0;

  if (brokenImports.length > 0) {
    score += 3;
    scoreBreakdown.push({
      points: 3,
      counted: true,
      status: 'confirmed',
      category: 'broken_imports',
      reason: `${brokenImports.length} indexed file(s) still import a deleted or renamed file.`,
    });
  }

  const highApiBreaks = apiChanges.filter((c) => c.severity === 'high');
  const medApiChanges = apiChanges.filter((c) => c.severity === 'medium');
  if (highApiBreaks.length > 0 || middlewareChanges.length > 0) {
    score += 3;
    scoreBreakdown.push({
      points: 3,
      counted: true,
      status: 'confirmed',
      category: 'api_or_middleware_breaking',
      reason: `${highApiBreaks.length} breaking route/middleware diff(s) and ${middlewareChanges.length} middleware edit(s) detected in patch.`,
    });
  } else if (medApiChanges.length > 0) {
    score += 1;
    scoreBreakdown.push({
      points: 1,
      counted: true,
      status: 'potential',
      category: 'api_contract_change',
      reason: `${medApiChanges.length} potential request/response contract change(s) detected in patch.`,
    });
  }

  const highDbChanges = dbChanges.filter((c) => c.severity === 'high' || c.severity === 'medium');
  if (highDbChanges.length > 0) {
    score += 2;
    scoreBreakdown.push({
      points: 2,
      counted: true,
      status: 'confirmed',
      category: 'database_schema_change',
      reason: `${highDbChanges.length} DB model/schema/relationship modification(s) verified in patch.`,
    });
  } else if (dbChanges.length > 0) {
    score += 1;
    scoreBreakdown.push({
      points: 1,
      counted: true,
      status: 'confirmed',
      category: 'database_schema_addition',
      reason: `${dbChanges.length} additive DB schema change(s) detected in patch.`,
    });
  }

  if (impact.impactedFrontend.length >= 3) {
    score += 2;
    scoreBreakdown.push({
      points: 2,
      counted: true,
      status: 'confirmed',
      category: 'frontend_consumers',
      reason: `${impact.impactedFrontend.length} frontend API consumer(s) call impacted routes.`,
    });
  } else if (impact.impactedFrontend.length > 0) {
    score += 1;
    scoreBreakdown.push({
      points: 1,
      counted: true,
      status: 'confirmed',
      category: 'frontend_consumers',
      reason: `${impact.impactedFrontend.length} frontend API consumer(s) call impacted routes.`,
    });
  }

  if (codeFiles.length >= 10) {
    score += 1;
    scoreBreakdown.push({
      points: 1,
      counted: true,
      status: 'confirmed',
      category: 'change_surface',
      reason: `Large PR surface: ${codeFiles.length} source code file(s) modified.`,
    });
  } else if (codeFiles.length === 0 && modifiedFiles.length > 0) {
    scoreBreakdown.push({
      points: 0,
      counted: false,
      status: 'excluded',
      category: 'docs_or_assets_only',
      reason: `Only documentation/style/asset files changed (${modifiedFiles.length} file(s)) — low runtime risk.`,
    });
  }

  const riskScore = Math.min(10, score);
  const riskFormula = scoreBreakdown.filter((b) => b.counted && b.points > 0).length > 0
    ? scoreBreakdown.filter((b) => b.counted && b.points > 0).map((b) => `+${b.points} (${b.category})`).join(' ') + ` = ${riskScore}/10`
    : `0/10 (no confirmed breaking changes)`;

  let riskLevel = 'low';
  if (riskScore >= 8) riskLevel = 'critical';
  else if (riskScore >= 5) riskLevel = 'high';
  else if (riskScore >= 3) riskLevel = 'medium';

  const breakingChanges = [...brokenImports, ...middlewareChanges, ...apiChanges.filter((c) => c.severity !== 'info'), ...dbChanges];

  // Grounded regression tests
  const suggestedTests = [];
  const seenTests = new Set();
  for (const bi of brokenImports.slice(0, 5)) {
    const key = `imp:${bi.filePath}`;
    if (!seenTests.has(key)) {
      seenTests.add(key);
      suggestedTests.push({ type: 'import_integrity', target: bi.filePath, reason: bi.reason });
    }
  }
  for (const ac of apiChanges.slice(0, 8)) {
    const key = `api:${ac.target}`;
    if (!seenTests.has(key)) {
      seenTests.add(key);
      suggestedTests.push({ type: 'api_regression', target: ac.target, reason: ac.reason });
    }
  }
  for (const dc of dbChanges.slice(0, 5)) {
    const key = `db:${dc.filePath}`;
    if (!seenTests.has(key)) {
      seenTests.add(key);
      suggestedTests.push({ type: 'database_migration', target: dc.filePath, reason: dc.reason });
    }
  }
  for (const t of (impact.suggestedTests || []).slice(0, 6)) {
    const key = `t:${t.target}`;
    if (!seenTests.has(key)) {
      seenTests.add(key);
      suggestedTests.push(t);
    }
  }

  const totalAdditions = modifiedFiles.reduce((s, f) => s + f.additions, 0);
  const totalDeletions = modifiedFiles.reduce((s, f) => s + f.deletions, 0);
  const prStatus = prDetail.merged_at ? 'merged' : prDetail.state;

  const changeSummary =
    `PR #${prDetail.number} (${prStatus}) changes ${modifiedFiles.length} file(s) (+${totalAdditions} / -${totalDeletions}): ` +
    `${modifiedFiles.filter((f) => f.status === 'added').length} added, ` +
    `${modifiedFiles.filter((f) => f.status === 'modified').length} modified, ` +
    `${modifiedFiles.filter((f) => f.status === 'removed').length} deleted, ` +
    `${modifiedFiles.filter((f) => f.status === 'renamed').length} renamed. ` +
    `Detected ${apiChanges.length} API change(s), ${dbChanges.length} DB schema change(s), ` +
    `${brokenImports.length} broken import(s). Risk: ${riskLevel.toUpperCase()} (${riskScore}/10).` +
    (diffTruncated ? ' Note: Large PR diff was partially truncated.' : '');

  return {
    prStatus,
    isMerged: Boolean(prDetail.merged_at),
    mergedAt: prDetail.merged_at || null,
    modifiedFiles,
    totalAdditions,
    totalDeletions,
    diffTruncated,
    apiChanges,
    dbChanges,
    middlewareChanges,
    brokenImports,
    breakingChanges,
    impactedApis: impact.impactedApis || [],
    impactedModels: impact.impactedModels || [],
    impactedFrontend: impact.impactedFrontend || [],
    directDependencies: impact.directDependencies || [],
    transitiveDependencies: impact.transitiveDependencies || [],
    upstreamConsumers: impact.upstreamConsumers || [],
    authenticationDependents: impact.authenticationDependents || [],
    suggestedTests,
    scoreBreakdown,
    riskFormula,
    riskScore,
    riskLevel,
    changeSummary,
  };
}
