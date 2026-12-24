import { getSupabase } from '../config/supabase.js';
import { computeImpactAnalysis } from './impact.service.js';
import { generateGroundedCompletion } from './ai.service.js';
import {
  executeRegressionTests,
  findImpactedRegressionTests,
  generateRegressionTestSuite,
} from './regressionTest.service.js';

export function parseStackTrace(stackTrace = '') {
  const frames = [];
  const lines = String(stackTrace || '').split(/\r?\n/);
  for (const line of lines) {
    // Node/JS/TS: at [async] fnName (path/to/file.js:42:13) or at path/to/file.js:42:13
    const jsMatch = line.match(
      /at\s+(?:async\s+)?(?:([a-zA-Z0-9_.$<>]+)\s+\()?([^():\s]+\.(?:js|ts|jsx|tsx|mjs|cjs)):(\d+)(?::(\d+))?\)?/
    );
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

export function detectErrorMetadata(errorMessage = '', stackTrace = '', matchedFiles = []) {
  const combined = `${errorMessage}\n${stackTrace}`;

  let errorType = 'RuntimeError';
  const typeMatch = combined.match(/\b(TypeError|ReferenceError|SyntaxError|RangeError|URIError|ValidationError|CastError|MongoServerError|MongoError|JsonWebTokenError|TokenExpiredError|PrismaClientKnownRequestError|AssertionError|AggregateError|Error)\b/);
  if (typeMatch) errorType = typeMatch[1];
  else if (/401|unauthorized|jwt|token/i.test(combined)) errorType = 'AuthenticationError';
  else if (/403|forbidden|permission/i.test(combined)) errorType = 'AuthorizationError';
  else if (/404|not found/i.test(combined)) errorType = 'NotFoundError';
  else if (/ECONNREFUSED|timeout|network/i.test(combined)) errorType = 'ConnectionError';
  else if (/SQL|postgres|duplicate key|unique constraint/i.test(combined)) errorType = 'DatabaseError';

  let language = 'JavaScript';
  if (matchedFiles.some((f) => /\.tsx?$/i.test(f.path)) || /\.tsx?:\d+/.test(stackTrace)) language = 'TypeScript';
  else if (matchedFiles.some((f) => /\.py$/i.test(f.path)) || /File ".*\.py"/.test(stackTrace)) language = 'Python';
  else if (/SELECT|INSERT|UPDATE|DELETE|postgres/i.test(combined) && !/\.jsx?/.test(stackTrace)) language = 'SQL';

  const frameworks = [];
  if (matchedFiles.some((f) => /\.jsx|\.tsx|client\//i.test(f.path))) frameworks.push('React');
  if (matchedFiles.some((f) => /routes?|controllers?|middleware/i.test(f.path)) || /express/i.test(combined)) frameworks.push('Express');
  if (/mongoose|ObjectId|CastError|Mongo/i.test(combined) || matchedFiles.some((f) => /models?\//i.test(f.path))) frameworks.push('Mongoose');
  if (/supabase|postgres|sql|relation/i.test(combined)) frameworks.push('PostgreSQL / Supabase');
  if (frameworks.length === 0) frameworks.push('Node.js');

  return { errorType, language, framework: frameworks.join(' + ') };
}

function extractSourceSnippet(content = '', targetLine = null, radius = 8) {
  if (!content) return null;
  const lines = content.split(/\r?\n/);
  if (!targetLine || targetLine < 1) {
    return {
      startLine: 1,
      endLine: Math.min(lines.length, 24),
      highlightLine: null,
      code: lines.slice(0, 24).join('\n'),
    };
  }
  const start = Math.max(1, targetLine - radius);
  const end = Math.min(lines.length, targetLine + radius);
  return {
    startLine: start,
    endLine: end,
    highlightLine: targetLine,
    code: lines.slice(start - 1, end).join('\n'),
  };
}

function classifySeverity(errorType, errorMessage, relatedFiles, impact) {
  const lowerMsg = `${errorType} ${errorMessage}`.toLowerCase();
  const touchesAuthOrDb =
    /auth|jwt|token|password|payment|escrow|security|sql|mongo|database|crash|fatal|unhandled/.test(lowerMsg) ||
    relatedFiles.some((f) => f.role === 'middleware' || f.role === 'model');

  if (touchesAuthOrDb && (impact.impactedApis?.length >= 3 || /auth|payment|fatal|crash|database|unhandled/.test(lowerMsg))) {
    return {
      level: 'critical',
      reason: 'Affects authentication, database integrity, payments, or core server stability with broad runtime impact.',
    };
  }
  if (/typeerror|referenceerror|syntaxerror|casterror|validationerror|500/.test(lowerMsg) || relatedFiles.some((f) => f.role === 'controller' || f.role === 'route')) {
    return {
      level: 'high',
      reason: 'Runtime exception or controller/route failure that can break user-facing API requests.',
    };
  }
  if (impact.impactedFrontend?.length > 0 || relatedFiles.some((f) => f.role === 'frontend')) {
    return {
      level: 'medium',
      reason: 'Localized component or client-side defect affecting a limited UI flow.',
    };
  }
  return {
    level: 'low',
    reason: 'Isolated warning or low-blast-radius issue with minimal downstream impact.',
  };
}

/**
 * Full AI-assisted + source-grounded bug investigation pipeline.
 */
export async function investigateBug(repoId, { errorMessage, stackTrace = '', reproductionSteps = '' }) {
  const supabase = getSupabase();
  const parsedFrames = parseStackTrace(stackTrace);

  const [{ data: files = [] }, { data: symbols = [] }, { data: endpoints = [] }] = await Promise.all([
    supabase.from('repo_files').select('id, path, role, content').eq('repository_id', repoId),
    supabase.from('code_symbols').select('file_id, name, kind, start_line, end_line').eq('repository_id', repoId),
    supabase.from('api_endpoints').select('id, method, path, handler_name, file_id, start_line').eq('repository_id', repoId),
  ]);

  const relatedFilesMap = new Map();
  const relatedSymbols = [];
  const evidenceSnippets = [];

  // 1. Match actual stack trace frames to indexed repository files
  for (const frame of parsedFrames) {
    const tail2 = frame.filePath.split('/').slice(-2).join('/');
    const matchedFile = (files || []).find(
      (f) => frame.filePath.endsWith(f.path) || f.path.endsWith(tail2) || f.path.endsWith(frame.filePath.split('/').pop())
    );
    if (!matchedFile) continue;

    const snippet = extractSourceSnippet(matchedFile.content || '', frame.line);
    if (!relatedFilesMap.has(matchedFile.id)) {
      relatedFilesMap.set(matchedFile.id, {
        id: matchedFile.id,
        path: matchedFile.path,
        role: matchedFile.role,
        matchedLine: frame.line,
        matchedFunction: frame.functionName,
        matchType: 'stack_trace',
        confidence: 'high',
        snippet,
      });
      if (snippet) evidenceSnippets.push({ filePath: matchedFile.path, ...snippet });
    }

    const enclosingSyms = (symbols || []).filter(
      (s) => s.file_id === matchedFile.id && frame.line >= s.start_line && frame.line <= s.end_line
    );
    for (const s of enclosingSyms) {
      relatedSymbols.push({
        filePath: matchedFile.path,
        name: s.name,
        kind: s.kind,
        startLine: s.start_line,
        endLine: s.end_line,
      });
    }
  }

  // 2. Fallback: search actual source code content & file paths for specific error tokens
  if (relatedFilesMap.size === 0) {
    const stopWords = new Set(['cannot', 'read', 'properties', 'undefined', 'null', 'error', 'failed', 'with', 'from', 'that', 'this', 'when', 'line', 'typeerror', 'referenceerror']);
    const tokens = `${errorMessage} ${reproductionSteps}`
      .toLowerCase()
      .replace(/[^a-z0-9_/.-]+/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 4 && !stopWords.has(t));

    // Also capture property name in `reading 'foo'`
    const readingMatch = errorMessage.match(/reading\s+['"`]([a-zA-Z_]\w*)['"`]/i);
    if (readingMatch) tokens.unshift(readingMatch[1].toLowerCase());

    const scored = [];
    for (const f of files || []) {
      const lowerPath = f.path.toLowerCase();
      const lowerContent = (f.content || '').toLowerCase();
      let score = 0;
      let hitLine = null;
      for (const tok of tokens.slice(0, 8)) {
        if (lowerPath.includes(tok)) score += 3;
        const idx = lowerContent.indexOf(tok);
        if (idx >= 0) {
          score += 1;
          if (!hitLine) {
            hitLine = (f.content || '').slice(0, idx).split(/\r?\n/).length;
          }
        }
      }
      if (score >= 2) scored.push({ file: f, score, hitLine });
    }

    scored.sort((a, b) => b.score - a.score);
    for (const item of scored.slice(0, 5)) {
      const snippet = extractSourceSnippet(item.file.content || '', item.hitLine, 6);
      relatedFilesMap.set(item.file.id, {
        id: item.file.id,
        path: item.file.path,
        role: item.file.role,
        matchedLine: item.hitLine,
        matchedFunction: null,
        matchType: 'source_search',
        confidence: item.score >= 4 ? 'medium' : 'low',
        snippet,
      });
      if (snippet && evidenceSnippets.length < 3) {
        evidenceSnippets.push({ filePath: item.file.path, ...snippet });
      }
    }
  }

  const relatedFiles = [...relatedFilesMap.values()].slice(0, 12);
  const meta = detectErrorMetadata(errorMessage, stackTrace, relatedFiles);

  // 3. Impact Analysis integration (confirmed vs potential blast radius!)
  const impact =
    relatedFiles.length > 0
      ? await computeImpactAnalysis(repoId, {
          inputType: 'files',
          filePaths: relatedFiles.map((f) => f.path),
        })
      : {
          directDependencies: [],
          transitiveDependencies: [],
          upstreamConsumers: [],
          authenticationDependents: [],
          impactedApis: [],
          impactedModels: [],
          impactedFrontend: [],
        };

  const severity = classifySeverity(meta.errorType, errorMessage, relatedFiles, impact);
  const primaryFile = relatedFiles[0] || null;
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

  const rootCauseSummary = primaryFile
    ? `Primary suspect: ${primaryFile.path}${primaryFile.matchedLine ? `:${primaryFile.matchedLine}` : ''}${primaryFile.matchedFunction ? ` in ${primaryFile.matchedFunction}()` : ''} (${primaryFile.confidence} confidence via ${primaryFile.matchType.replace('_', ' ')}).`
    : 'No exact matching stack frame or file was found in the indexed repository. Provide a stack trace or reproduction steps for higher precision.';

  // 4. Grounded AI Diagnosis (strictly using real code snippets!)
  const aiRes = await generateGroundedCompletion({
    systemPrompt:
      'You are TraceNest AI Bug Investigator. Respond in concise Markdown with sections: ### Root Cause, ### Why It Occurs, ### Recommended Fix, and ### Potential Side Effects. Strictly reference ONLY the provided source files, line numbers, symbols, and code snippets. Never invent files, functions, or line numbers.',
    userPrompt: JSON.stringify({
      errorMessage,
      errorType: meta.errorType,
      language: meta.language,
      framework: meta.framework,
      severity: severity.level,
      reproductionSteps,
      stackTrace: stackTrace.slice(0, 2500),
      relatedFiles: relatedFiles.map(({ snippet, ...rest }) => rest),
      relatedSymbols: relatedSymbols.slice(0, 10),
      evidenceSnippets: evidenceSnippets.slice(0, 3),
      impactSummary: {
        directDeps: impact.directDependencies?.length || 0,
        indirectDeps: impact.transitiveDependencies?.length || 0,
        apis: impact.impactedApis?.length || 0,
        models: impact.impactedModels?.length || 0,
        frontendConsumers: impact.impactedFrontend?.length || 0,
      },
    }),
  });

  // Pack structured metadata inside root_cause_candidates JSONB (zero SQL migration needed!)
  const rootCauseCandidates = [
    {
      __meta: true,
      errorType: meta.errorType,
      language: meta.language,
      framework: meta.framework,
      reproductionSteps: reproductionSteps || '',
      severity: severity.level,
      severityReason: severity.reason,
      rootCause: rootCauseSummary,
      primaryFile: primaryFile?.path || null,
      primaryLine: primaryFile?.matchedLine || null,
      primaryFunction: primaryFile?.matchedFunction || relatedSymbols[0]?.name || null,
      confidence: primaryFile?.confidence || 'low',
      impact: {
        directFiles: impact.directDependencies || [],
        indirectModules: impact.transitiveDependencies || [],
        impactedApis: impact.impactedApis || [],
        impactedModels: impact.impactedModels || [],
        frontendConsumers: impact.impactedFrontend || [],
      },
      fixStatus: 'none', // none | proposed | applied | verified | needs_review
      proposedFix: null,
      verification: null,
    },
    ...relatedFiles.map((f) => ({
      confidence: f.confidence,
      evidence: `${f.path}${f.matchedLine ? `:${f.matchedLine}` : ''}${f.matchedFunction ? ` in ${f.matchedFunction}()` : ''} (${f.matchType.replace('_', ' ')})`,
      suggestion: 'Inspect variable initialization, null/undefined guards, and error handling around the matched line.',
    })),
  ];

  return {
    parsedFrames,
    relatedFiles,
    relatedSymbols,
    relatedApis,
    rootCauseCandidates,
    aiAnalysis: aiRes.available ? aiRes.text : null,
  };
}

/**
 * Generate a grounded Before/After code fix strictly from the real indexed source file.
 */
export async function generateGroundedBugFix(repoId, investigation) {
  const supabase = getSupabase();
  const meta = (investigation.root_cause_candidates || []).find((c) => c?.__meta) || {};
  const targetPath = meta.primaryFile || investigation.related_files?.[0]?.path;
  if (!targetPath) {
    throw new Error('No source file was matched for this bug. Provide a stack trace to generate a grounded fix.');
  }

  const { data: file } = await supabase
    .from('repo_files')
    .select('id, path, content')
    .eq('repository_id', repoId)
    .eq('path', targetPath)
    .maybeSingle();

  if (!file?.content) {
    throw new Error(`Indexed content for "${targetPath}" is not available.`);
  }

  const targetLine = meta.primaryLine || investigation.related_files?.[0]?.matchedLine || 1;
  const snippet = extractSourceSnippet(file.content, targetLine, 14);

  const aiRes = await generateGroundedCompletion({
    systemPrompt:
      'You are TraceNest Code Fixer. Return ONLY valid raw JSON (no markdown fences, no commentary) with keys: {"summary": string, "explanation": string, "beforeCode": string, "afterCode": string, "alternativeSolutions": string[], "sideEffects": string[]}. "beforeCode" MUST be copied verbatim from the provided source snippet so it can be verified and previewed accurately.',
    userPrompt: JSON.stringify({
      errorMessage: investigation.error_message,
      filePath: file.path,
      targetLine,
      snippet: snippet.code,
    }),
  });

  if (!aiRes.available || !aiRes.text) {
    throw new Error('AI provider is currently unavailable to generate a fix.');
  }

  let parsed = null;
  try {
    const cleaned = aiRes.text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
    parsed = JSON.parse(cleaned);
  } catch {
    throw new Error('AI returned an invalid fix format. Please try again.');
  }

  const beforeExists = Boolean(parsed.beforeCode && file.content.includes(parsed.beforeCode));

  return {
    fileId: file.id,
    filePath: file.path,
    targetLine,
    summary: parsed.summary || 'Guard against invalid state or runtime exception',
    explanation: parsed.explanation || '',
    beforeCode: parsed.beforeCode || '',
    afterCode: parsed.afterCode || '',
    alternativeSolutions: Array.isArray(parsed.alternativeSolutions) ? parsed.alternativeSolutions : [],
    sideEffects: Array.isArray(parsed.sideEffects) ? parsed.sideEffects : [],
    exactMatchVerified: beforeExists,
    generatedAt: new Date().toISOString(),
  };
}

/**
 * Run related regression tests in isolated sandbox to verify a bug fix.
 */
export async function verifyBugFixWithTests(repoId, investigation) {
  const meta = (investigation.root_cause_candidates || []).find((c) => c?.__meta) || {};
  const changedFiles = (investigation.related_files || []).map((f) => f.path).filter(Boolean);
  const suite = await generateRegressionTestSuite(repoId);
  let relatedTests = await findImpactedRegressionTests(repoId, suite.testCases, changedFiles);

  // If no direct file matched a test case, run a small focused subset of API/unit tests
  if (relatedTests.length === 0) {
    relatedTests = suite.testCases.slice(0, 8);
  }

  const runReport = await executeRegressionTests(repoId, relatedTests);
  const resolved = runReport.summary.failed === 0 && runReport.summary.total > 0;

  return {
    verifiedAt: new Date().toISOString(),
    fixStatus: resolved ? 'verified' : 'needs_review',
    summary: runReport.summary,
    results: runReport.results.slice(0, 20),
    coverage: runReport.coverage,
    primaryFile: meta.primaryFile || null,
  };
}
