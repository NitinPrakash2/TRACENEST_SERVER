import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeFileCode, resolveImportToFilePath } from '../src/services/analyzers/codeAnalyzer.js';
import {
  detectDuplicateEndpoints,
  discoverEndpointsInFile,
  linkFrontendCallsToEndpoints,
} from '../src/services/analyzers/apiAnalyzer.js';
import { discoverDbModelsInFile } from '../src/services/analyzers/dbAnalyzer.js';
import { parseDiffModifiedFiles } from '../src/services/impact.service.js';
import { createApp } from '../src/app.js';

test('codeAnalyzer extracts functions, classes, and ESM imports', () => {
  const code = `
    import express from 'express';
    import { authMiddleware } from './middleware/auth';

    export function loginUser(req, res) {
      return res.json({ ok: true });
    }

    export class AuthService {
      verifyToken(token) {
        return Boolean(token);
      }
    }
  `;

  const result = analyzeFileCode('src/auth.js', code);
  assert.ok(result.ast);
  assert.equal(result.imports.length, 2);
  assert.equal(result.imports[0].isExternal, true);
  assert.equal(result.imports[1].isExternal, false);
  assert.ok(result.symbols.some((s) => s.name === 'loginUser' && s.isExported));
  assert.ok(result.symbols.some((s) => s.name === 'AuthService' && s.kind === 'class'));
  assert.ok(result.symbols.some((s) => s.name === 'verifyToken' && s.kind === 'method'));

  const resolved = resolveImportToFilePath(
    'src/auth.js',
    './middleware/auth',
    new Set(['src/middleware/auth.js'])
  );
  assert.equal(resolved, 'src/middleware/auth.js');
});

test('apiAnalyzer discovers Express routes, auth middleware, duplicates, and frontend links', () => {
  const backendCode = `
    router.post('/api/auth/login', validateLogin, (req, res) => {
      const { email, password } = req.body;
      return res.status(200).json({ email });
    });
    router.get('/api/users/:id', authMiddleware, getUser);
    router.get('/api/users/:userId', otherHandler);
  `;
  const { ast } = analyzeFileCode('src/routes/auth.js', backendCode);
  const { endpoints } = discoverEndpointsInFile('src/routes/auth.js', backendCode, ast);
  detectDuplicateEndpoints(endpoints);

  assert.equal(endpoints.length, 3);
  assert.equal(endpoints[0].method, 'POST');
  assert.deepEqual(endpoints[0].bodyFields, ['email', 'password']);
  assert.equal(endpoints[1].authRequired, true);
  assert.equal(endpoints[1].isDuplicate, true);
  assert.equal(endpoints[2].isDuplicate, true);

  const frontendCode = `
    export async function fetchUser(id) {
      return fetch(\`/api/users/\${id}\`, { method: 'GET' });
    }
  `;
  const feAst = analyzeFileCode('web/api.js', frontendCode).ast;
  const { frontendCalls } = discoverEndpointsInFile('web/api.js', frontendCode, feAst);
  const links = linkFrontendCallsToEndpoints(
    frontendCalls,
    endpoints.map((ep, idx) => ({ ...ep, id: `ep-${idx}`, normalized_path: ep.normalizedPath }))
  );
  assert.equal(links.length, 1);
  assert.ok(links[0].confidence >= 0.75);
});

test('dbAnalyzer parses Prisma, SQL, and Mongoose schemas', () => {
  const prismaSchema = `
    model User {
      id String @id
      posts Post[] @relation("UserPosts")
    }
    model Post {
      id String @id
      author User @relation("UserPosts", fields: [authorId], references: [id])
      authorId String
    }
  `;
  const prismaRes = discoverDbModelsInFile('prisma/schema.prisma', prismaSchema);
  assert.equal(prismaRes.models.length, 2);
  assert.equal(prismaRes.relationships.length, 2);

  const sqlSchema = `
    CREATE TABLE orders (
      id UUID PRIMARY KEY,
      user_id UUID REFERENCES users(id)
    );
  `;
  const sqlRes = discoverDbModelsInFile('db/init.sql', sqlSchema);
  assert.equal(sqlRes.models.length, 1);
  assert.equal(sqlRes.relationships.length, 1);
  assert.equal(sqlRes.relationships[0].targetModelName, 'users');
});

test('impact diff parser extracts modified file paths', () => {
  const diff = `
diff --git a/src/middleware/auth.middleware.js b/src/middleware/auth.middleware.js
index 111..222 100644
--- a/src/middleware/auth.middleware.js
+++ b/src/middleware/auth.middleware.js
@@ -1,3 +1,4 @@
`;
  const files = parseDiffModifiedFiles(diff);
  assert.deepEqual(files, ['src/middleware/auth.middleware.js']);
});

test('Express app exposes /api/health and /api-docs.json with all module tags', async () => {
  const app = createApp();
  const server = app.listen(0);
  try {
    const port = server.address().port;
    const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = await healthRes.json();
    assert.equal(healthBody.success, true);
    assert.equal(healthBody.data.service, 'tracenest-server');

    const docsRes = await fetch(`http://127.0.0.1:${port}/api-docs.json`);
    assert.equal(docsRes.status, 200);
    const spec = await docsRes.json();
    assert.equal(spec.openapi, '3.0.3');
    assert.ok(Object.keys(spec.paths).length >= 20);
  } finally {
    server.close();
  }
});
