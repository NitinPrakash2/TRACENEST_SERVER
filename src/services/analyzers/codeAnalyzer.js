import path from 'node:path';
import { parse } from '@babel/parser';
import traverseModule from '@babel/traverse';

const traverse = traverseModule.default || traverseModule;

const JS_TS_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx']);

export function parseJsAst(content, filePath = 'file.js') {
  const isTs = filePath.endsWith('.ts') || filePath.endsWith('.tsx');
  const plugins = ['jsx', 'decorators-legacy', 'classProperties', 'dynamicImport', 'optionalChaining', 'nullishCoalescingOperator'];
  if (isTs) {
    plugins.push('typescript');
  }
  return parse(content, {
    sourceType: 'unambiguous',
    errorRecovery: true,
    plugins,
  });
}

function getParamNames(params = []) {
  return params
    .map((p) => {
      if (p.type === 'Identifier') return p.name;
      if (p.type === 'AssignmentPattern' && p.left?.type === 'Identifier') return `${p.left.name}=default`;
      if (p.type === 'RestElement' && p.argument?.type === 'Identifier') return `...${p.argument.name}`;
      if (p.type === 'ObjectPattern') return '{...}';
      if (p.type === 'ArrayPattern') return '[...]';
      return null;
    })
    .filter(Boolean);
}

export function analyzeFileCode(filePath, content) {
  const ext = path.extname(filePath).toLowerCase();
  const symbols = [];
  const imports = [];

  if (JS_TS_EXTS.has(ext)) {
    let ast = null;
    try {
      ast = parseJsAst(content, filePath);
    } catch {
      return { symbols, imports, ast: null };
    }

    const exportedNames = new Set();

    traverse(ast, {
      ExportNamedDeclaration(nodePath) {
        const { declaration, specifiers } = nodePath.node;
        if (declaration?.id?.name) exportedNames.add(declaration.id.name);
        if (declaration?.declarations) {
          for (const d of declaration.declarations) {
            if (d.id?.name) exportedNames.add(d.id.name);
          }
        }
        for (const s of specifiers || []) {
          if (s.local?.name) exportedNames.add(s.local.name);
        }
      },
      ExportDefaultDeclaration(nodePath) {
        const decl = nodePath.node.declaration;
        if (decl?.id?.name) exportedNames.add(decl.id.name);
        else if (decl?.name) exportedNames.add(decl.name);
      },
      ImportDeclaration(nodePath) {
        const source = nodePath.node.source?.value;
        if (!source) return;
        const importedNames = (nodePath.node.specifiers || []).map((s) =>
          s.local?.name || s.imported?.name || 'default'
        );
        imports.push({
          targetPath: source,
          importType: 'esm',
          importedNames,
          isExternal: !source.startsWith('.') && !source.startsWith('/') && !source.startsWith('@/'),
          lineNumber: nodePath.node.loc?.start?.line || 1,
        });
      },
      CallExpression(nodePath) {
        const callee = nodePath.node.callee;
        if (
          callee.type === 'Identifier' &&
          callee.name === 'require' &&
          nodePath.node.arguments[0]?.type === 'StringLiteral'
        ) {
          const source = nodePath.node.arguments[0].value;
          const importedNames = [];
          const parent = nodePath.parent;
          if (parent?.type === 'VariableDeclarator') {
            if (parent.id.type === 'Identifier') importedNames.push(parent.id.name);
            if (parent.id.type === 'ObjectPattern') {
              for (const prop of parent.id.properties || []) {
                if (prop.key?.name) importedNames.push(prop.key.name);
              }
            }
          }
          imports.push({
            targetPath: source,
            importType: 'commonjs',
            importedNames,
            isExternal: !source.startsWith('.') && !source.startsWith('/'),
            lineNumber: nodePath.node.loc?.start?.line || 1,
          });
        }
      },
      FunctionDeclaration(nodePath) {
        const name = nodePath.node.id?.name;
        if (!name) return;
        symbols.push({
          name,
          kind: 'function',
          startLine: nodePath.node.loc?.start?.line || 1,
          endLine: nodePath.node.loc?.end?.line || 1,
          params: getParamNames(nodePath.node.params),
          isExported: false,
        });
      },
      ClassDeclaration(nodePath) {
        const name = nodePath.node.id?.name;
        if (!name) return;
        symbols.push({
          name,
          kind: 'class',
          startLine: nodePath.node.loc?.start?.line || 1,
          endLine: nodePath.node.loc?.end?.line || 1,
          params: [],
          isExported: false,
        });
      },
      VariableDeclarator(nodePath) {
        if (nodePath.node.id?.type !== 'Identifier') return;
        const init = nodePath.node.init;
        if (!init) return;
        if (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') {
          symbols.push({
            name: nodePath.node.id.name,
            kind: 'function',
            startLine: nodePath.node.loc?.start?.line || 1,
            endLine: nodePath.node.loc?.end?.line || 1,
            params: getParamNames(init.params),
            isExported: false,
          });
        }
      },
      ClassMethod(nodePath) {
        const name = nodePath.node.key?.name;
        if (!name) return;
        symbols.push({
          name,
          kind: 'method',
          startLine: nodePath.node.loc?.start?.line || 1,
          endLine: nodePath.node.loc?.end?.line || 1,
          params: getParamNames(nodePath.node.params),
          isExported: false,
        });
      },
    });

    for (const sym of symbols) {
      if (exportedNames.has(sym.name)) {
        sym.isExported = true;
      }
    }

    return { symbols, imports, ast };
  }

  // Fallback lightweight analyzer for Python
  if (ext === '.py') {
    const lines = content.split(/\r?\n/);
    lines.forEach((line, idx) => {
      const fnMatch = line.match(/^\s*(?:async\s+)?def\s+([a-zA-Z_]\w*)\s*\(([^)]*)\)/);
      if (fnMatch) {
        symbols.push({
          name: fnMatch[1],
          kind: 'function',
          startLine: idx + 1,
          endLine: idx + 1,
          params: fnMatch[2]
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          isExported: !fnMatch[1].startsWith('_'),
        });
      }
      const clsMatch = line.match(/^\s*class\s+([a-zA-Z_]\w*)/);
      if (clsMatch) {
        symbols.push({
          name: clsMatch[1],
          kind: 'class',
          startLine: idx + 1,
          endLine: idx + 1,
          params: [],
          isExported: !clsMatch[1].startsWith('_'),
        });
      }
      const fromImport = line.match(/^\s*from\s+([\w.]+)\s+import\s+(.+)/);
      if (fromImport) {
        imports.push({
          targetPath: fromImport[1],
          importType: 'python',
          importedNames: fromImport[2].split(',').map((s) => s.trim().split(' as ')[0]).filter(Boolean),
          isExternal: !fromImport[1].startsWith('.'),
          lineNumber: idx + 1,
        });
      }
    });
  }

  return { symbols, imports, ast: null };
}

export function resolveImportToFilePath(sourceFilePath, rawTarget, allFilePathsSet) {
  if (!rawTarget || (!rawTarget.startsWith('.') && !rawTarget.startsWith('/'))) {
    return null;
  }

  const baseDir = path.posix.dirname(sourceFilePath);
  const resolvedBase = path.posix.normalize(
    rawTarget.startsWith('/') ? rawTarget.slice(1) : path.posix.join(baseDir, rawTarget)
  );

  const candidates = [
    resolvedBase,
    `${resolvedBase}.js`,
    `${resolvedBase}.ts`,
    `${resolvedBase}.jsx`,
    `${resolvedBase}.tsx`,
    `${resolvedBase}.mjs`,
    `${resolvedBase}.cjs`,
    `${resolvedBase}/index.js`,
    `${resolvedBase}/index.ts`,
    `${resolvedBase}/index.jsx`,
    `${resolvedBase}/index.tsx`,
  ];

  // Handle ESM .js import pointing to .ts source
  if (resolvedBase.endsWith('.js')) {
    candidates.push(resolvedBase.replace(/\.js$/, '.ts'));
    candidates.push(resolvedBase.replace(/\.js$/, '.tsx'));
  }

  for (const candidate of candidates) {
    if (allFilePathsSet.has(candidate)) {
      return candidate;
    }
  }
  return null;
}
