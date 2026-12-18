import path from 'node:path';
import traverseModule from '@babel/traverse';

const traverse = traverseModule.default || traverseModule;

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'all']);
const AUTH_HINTS = /auth|jwt|token|verify|protect|guard|session|role|admin|permission|rbac|passport|firebase/i;

function normalizePath(p = '/') {
  let clean = `/${p}`.replace(/\/+/g, '/');
  if (clean.length > 1 && clean.endsWith('/')) clean = clean.slice(0, -1);
  // Normalize :id or ${id} into :param for duplicate/link matching
  clean = clean.replace(/\$\{[^}]+\}/g, ':param').replace(/:[a-zA-Z_]\w*/g, ':param');
  return clean;
}

function getCalleeName(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression') {
    const obj = getCalleeName(node.object);
    const prop = node.property?.name || node.property?.value;
    return obj && prop ? `${obj}.${prop}` : prop || obj;
  }
  return null;
}

function extractRequestFields(fnNode, content) {
  const params = new Set();
  const query = new Set();
  const body = new Set();
  const statuses = new Set();

  if (!fnNode || typeof fnNode.start !== 'number' || typeof fnNode.end !== 'number') {
    return { queryParams: [], bodyFields: [], responseInfo: {} };
  }

  const slice = content.slice(fnNode.start, fnNode.end);

  for (const m of slice.matchAll(/req\.params\.([a-zA-Z_]\w*)/g)) params.add(m[1]);
  for (const m of slice.matchAll(/req\.query\.([a-zA-Z_]\w*)/g)) query.add(m[1]);
  for (const m of slice.matchAll(/req\.body\.([a-zA-Z_]\w*)/g)) body.add(m[1]);

  // Destructuring patterns: const { a, b } = req.body
  for (const m of slice.matchAll(/\{([^{}]+)\}\s*=\s*req\.body/g)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().split(/[:=]/)[0].trim();
      if (/^[a-zA-Z_]\w*$/.test(name)) body.add(name);
    }
  }
  for (const m of slice.matchAll(/\{([^{}]+)\}\s*=\s*req\.query/g)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().split(/[:=]/)[0].trim();
      if (/^[a-zA-Z_]\w*$/.test(name)) query.add(name);
    }
  }

  for (const m of slice.matchAll(/res\.status\((\d{3})\)/g)) statuses.add(Number(m[1]));

  return {
    extraPathParams: [...params],
    queryParams: [...query],
    bodyFields: [...body],
    responseInfo: {
      statusCodes: [...statuses].sort((a, b) => a - b),
      returnsJson: /res\.(?:status\(\d+\)\.)?json\(/.test(slice),
    },
  };
}

export function discoverEndpointsInFile(filePath, content, ast) {
  const endpoints = [];
  const routerMounts = [];
  const frontendCalls = [];
  const ext = path.extname(filePath).toLowerCase();

  if (ast) {
    traverse(ast, {
      CallExpression(nodePath) {
        const callee = nodePath.node.callee;
        const args = nodePath.node.arguments || [];
        if (args.length === 0) return;

        // Express/Router: app.use('/api/users', userRouter)
        if (
          callee.type === 'MemberExpression' &&
          callee.property?.name === 'use' &&
          args[0]?.type === 'StringLiteral'
        ) {
          const prefix = args[0].value;
          const mountedNames = args
            .slice(1)
            .map((a) => getCalleeName(a))
            .filter(Boolean);
          routerMounts.push({ prefix, mountedNames, filePath });
          return;
        }

        // Express/Router: router.get('/users', authMiddleware, getUsers)
        if (callee.type === 'MemberExpression' && callee.property?.type === 'Identifier') {
          const method = callee.property.name.toLowerCase();
          const objName = getCalleeName(callee.object) || '';

          // Frontend axios calls: axios.get('/api/users')
          if (/axios|api|http|client/i.test(objName) && HTTP_METHODS.has(method)) {
            const firstArg = args[0];
            if (firstArg?.type === 'StringLiteral' && firstArg.value.includes('/')) {
              frontendCalls.push({
                filePath,
                httpMethod: method.toUpperCase(),
                rawUrl: firstArg.value,
                clientType: objName.toLowerCase().includes('axios') ? 'axios' : 'http-client',
                lineNumber: nodePath.node.loc?.start?.line || 1,
              });
            } else if (firstArg?.type === 'TemplateLiteral') {
              const rawUrl = firstArg.quasis
                .map((q, i) => q.value.cooked + (i < firstArg.expressions.length ? ':param' : ''))
                .join('');
              if (rawUrl.includes('/')) {
                frontendCalls.push({
                  filePath,
                  httpMethod: method.toUpperCase(),
                  rawUrl,
                  clientType: 'axios',
                  lineNumber: nodePath.node.loc?.start?.line || 1,
                });
              }
            }
          }

          // Backend route registration
          const looksLikeRouter = /app|router|server|route|express/i.test(objName);
          if (looksLikeRouter && HTTP_METHODS.has(method) && args[0]?.type === 'StringLiteral') {
            const routePath = args[0].value;
            const handlers = args.slice(1);
            const middlewares = [];
            let handlerName = 'anonymous';
            let inlineHandlerNode = null;

            handlers.forEach((h, idx) => {
              const isLast = idx === handlers.length - 1;
              if (h.type === 'ArrowFunctionExpression' || h.type === 'FunctionExpression') {
                if (isLast) {
                  inlineHandlerNode = h;
                  handlerName = h.id?.name || 'inlineHandler';
                } else {
                  middlewares.push('inlineMiddleware');
                }
              } else {
                const name = getCalleeName(h) || h.type;
                if (isLast) {
                  handlerName = name;
                } else {
                  middlewares.push(name);
                }
              }
            });

            const authMiddlewares = middlewares.filter((m) => AUTH_HINTS.test(m));
            const authRequired = authMiddlewares.length > 0 || AUTH_HINTS.test(handlerName);
            const pathParams = [...routePath.matchAll(/:([a-zA-Z_]\w*)/g)].map((m) => m[1]);
            const extracted = extractRequestFields(inlineHandlerNode, content);

            endpoints.push({
              filePath,
              method: method.toUpperCase(),
              path: routePath,
              normalizedPath: normalizePath(routePath),
              routerPrefix: null,
              handlerName,
              middlewares,
              pathParams: [...new Set([...pathParams, ...(extracted.extraPathParams || [])])],
              queryParams: extracted.queryParams,
              bodyFields: extracted.bodyFields,
              responseInfo: extracted.responseInfo,
              authRequired,
              authMiddlewares,
              startLine: nodePath.node.loc?.start?.line || 1,
              endLine: nodePath.node.loc?.end?.line || 1,
              framework: 'express',
            });
          }
        }

        // Frontend fetch('/api/...')
        if (callee.type === 'Identifier' && callee.name === 'fetch' && args[0]) {
          let rawUrl = '';
          if (args[0].type === 'StringLiteral') rawUrl = args[0].value;
          if (args[0].type === 'TemplateLiteral') {
            rawUrl = args[0].quasis
              .map((q, i) => q.value.cooked + (i < args[0].expressions.length ? ':param' : ''))
              .join('');
          }
          if (rawUrl && rawUrl.includes('/')) {
            let httpMethod = 'GET';
            if (args[1]?.type === 'ObjectExpression') {
              const methodProp = args[1].properties.find((p) => p.key?.name === 'method');
              if (methodProp?.value?.type === 'StringLiteral') {
                httpMethod = methodProp.value.value.toUpperCase();
              }
            }
            frontendCalls.push({
              filePath,
              httpMethod,
              rawUrl,
              clientType: 'fetch',
              lineNumber: nodePath.node.loc?.start?.line || 1,
            });
          }
        }
      },
    });
  } else if (ext === '.py') {
    // FastAPI / Flask route fallback
    const lines = content.split(/\r?\n/);
    lines.forEach((line, idx) => {
      const m = line.match(/@\w+\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/i);
      if (m) {
        const nextFn = lines[idx + 1]?.match(/def\s+([a-zA-Z_]\w*)/);
        endpoints.push({
          filePath,
          method: m[1].toUpperCase(),
          path: m[2],
          normalizedPath: normalizePath(m[2]),
          routerPrefix: null,
          handlerName: nextFn?.[1] || 'handler',
          middlewares: [],
          pathParams: [...m[2].matchAll(/\{([a-zA-Z_]\w*)\}/g)].map((p) => p[1]),
          queryParams: [],
          bodyFields: [],
          responseInfo: {},
          authRequired: false,
          authMiddlewares: [],
          startLine: idx + 1,
          endLine: idx + 2,
          framework: 'python',
        });
      }
    });
  }

  return { endpoints, routerMounts, frontendCalls };
}

export function detectDuplicateEndpoints(endpoints) {
  const seen = new Map();
  for (const ep of endpoints) {
    const key = `${ep.method} ${ep.normalizedPath}`;
    if (!seen.has(key)) seen.set(key, []);
    seen.get(key).push(ep);
  }

  for (const group of seen.values()) {
    if (group.length > 1) {
      for (const ep of group) {
        ep.isDuplicate = true;
        ep.conflictWith = group
          .filter((other) => other !== ep)
          .map((other) => ({
            filePath: other.filePath,
            line: other.startLine,
            handlerName: other.handlerName,
          }));
      }
    } else {
      group[0].isDuplicate = false;
      group[0].conflictWith = [];
    }
  }
  return endpoints;
}

export function linkFrontendCallsToEndpoints(frontendCalls, savedEndpoints) {
  const links = [];
  for (const call of frontendCalls) {
    const callPath = call.rawUrl.replace(/^https?:\/\/[^/]+/i, '').split('?')[0];
    const normCall = normalizePath(callPath);

    let bestMatch = null;
    let bestScore = 0;

    for (const ep of savedEndpoints) {
      const epNorm = ep.normalized_path || ep.normalizedPath;
      if (epNorm === normCall) {
        const methodBonus = !call.httpMethod || call.httpMethod === ep.method ? 0.25 : 0;
        const score = 0.75 + methodBonus;
        if (score > bestScore) {
          bestScore = score;
          bestMatch = ep;
        }
      } else if (epNorm.length > 3 && normCall.endsWith(epNorm)) {
        const methodBonus = !call.httpMethod || call.httpMethod === ep.method ? 0.2 : 0;
        const score = 0.6 + methodBonus;
        if (score > bestScore) {
          bestScore = score;
          bestMatch = ep;
        }
      }
    }

    if (bestMatch) {
      links.push({
        endpointId: bestMatch.id,
        frontendFilePath: call.filePath,
        httpMethod: call.httpMethod,
        rawUrl: call.rawUrl,
        clientType: call.clientType,
        lineNumber: call.lineNumber,
        confidence: Number(bestScore.toFixed(2)),
      });
    }
  }
  return links;
}
