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

  // Analyzer for Kotlin (.kt / .kts) — classes, objects, interfaces, functions, and package imports
  if (ext === '.kt' || ext === '.kts') {
    const lines = content.split(/\r?\n/);
    lines.forEach((line, idx) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) return;

      const impMatch = trimmed.match(/^import\s+([\w.]+)(?:\.\*)?(?:\s+as\s+(\w+))?/);
      if (impMatch) {
        const fq = impMatch[1];
        const parts = fq.split('.');
        const symName = impMatch[2] || parts[parts.length - 1];
        // Treat common Android/Kotlin/JDK stdlib packages as external; project packages resolved against repo tree
        const isStdExt = /^(kotlin|kotlinx|java|javax|android|androidx|io\.ktor|com\.google|org\.jetbrains|retrofit2|okhttp3|coil|dagger|hilt)\./.test(fq);
        imports.push({
          targetPath: fq,
          importType: 'kotlin',
          importedNames: [symName].filter(Boolean),
          isExternal: isStdExt,
          lineNumber: idx + 1,
        });
        return;
      }

      const clsMatch = trimmed.match(
        /^(?:(?:public|private|internal|protected|open|abstract|sealed|data|enum|inner|annotation|value)\s+)*(class|interface|object)\s+([a-zA-Z_]\w*)/
      );
      if (clsMatch) {
        symbols.push({
          name: clsMatch[2],
          kind: clsMatch[1] === 'interface' ? 'interface' : 'class',
          startLine: idx + 1,
          endLine: idx + 1,
          params: [],
          isExported: !/\bprivate\b/.test(trimmed),
        });
        return;
      }

      const fnMatch = trimmed.match(
        /^(?:@[a-zA-Z_]\w*(?:\([^)]*\))?\s+)*(?:(?:public|private|internal|protected|override|suspend|inline|open|operator|infix|tailrec|external)\s+)*fun\s+(?:<[^>]+>\s+)?(?:[a-zA-Z_]\w*\.)?([a-zA-Z_]\w*)\s*\(([^)]*)\)/
      );
      if (fnMatch) {
        symbols.push({
          name: fnMatch[1],
          kind: 'function',
          startLine: idx + 1,
          endLine: idx + 1,
          params: fnMatch[2]
            .split(',')
            .map((s) => s.trim().split(':')[0].trim())
            .filter(Boolean),
          isExported: !/\bprivate\b/.test(trimmed),
        });
      }
    });
  }

  // Universal polyglot analyzer for Java, Go, Rust, C#, Swift, Dart, PHP, Ruby, C/C++, Scala, Elixir, Lua, Shell, etc.
  const UNIVERSAL_LANG_RE = /\.(java|scala|groovy|go|rs|cs|swift|dart|php|rb|c|h|cpp|cc|cxx|hpp|ex|exs|lua|sh|bash|zsh|ps1|zig|vue|svelte|astro)$/i;
  if (UNIVERSAL_LANG_RE.test(ext)) {
    const lines = content.split(/\r?\n/);
    lines.forEach((line, idx) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#') && !trimmed.startsWith('#include') || trimmed.startsWith('*')) return;

      // C/C++ #include "..."
      const incMatch = trimmed.match(/^#include\s+"([^"]+)"/);
      if (incMatch) {
        imports.push({
          targetPath: incMatch[1].startsWith('.') ? incMatch[1] : `./${incMatch[1]}`,
          importType: 'include',
          importedNames: [path.posix.basename(incMatch[1])],
          isExternal: false,
          lineNumber: idx + 1,
        });
        return;
      }

      // Java / Scala / Groovy / Dart / Swift / C# imports
      const impMatch = trimmed.match(/^(?:import|using)\s+(?:static\s+)?['"]?([^'";\s]+)['"]?/);
      if (impMatch && !trimmed.startsWith('import {')) {
        const target = impMatch[1];
        const parts = target.split(/[./:]/).filter(Boolean);
        const isExt = /^(java|javax|kotlin|kotlinx|android|androidx|System|Microsoft|Foundation|UIKit|SwiftUI|dart:|package:flutter|google|org\.springframework|io\.ktor)/.test(target);
        imports.push({
          targetPath: target,
          importType: ext.slice(1),
          importedNames: [parts[parts.length - 1] || target],
          isExternal: isExt,
          lineNumber: idx + 1,
        });
        return;
      }

      // Rust `use foo::bar;` or PHP `use App\Models\User;`
      const useMatch = trimmed.match(/^use\s+([\w\\:]+)(?:\s+as\s+(\w+))?/);
      if (useMatch) {
        const target = useMatch[1];
        const isExt = /^(std|core|alloc|tokio|serde|axum|actix_web|Illuminate|Symfony)::|^Illuminate\\|^Symfony\\/.test(target);
        imports.push({
          targetPath: target.replace(/::|\\/g, '/'),
          importType: ext.slice(1),
          importedNames: [useMatch[2] || target.split(/::|\\/).pop()],
          isExternal: isExt,
          lineNumber: idx + 1,
        });
        return;
      }

      // Ruby `require './foo'` / `require_relative 'foo'`
      const reqMatch = trimmed.match(/^require(?:_relative)?\s+['"]([^'"]+)['"]/);
      if (reqMatch) {
        const target = reqMatch[1];
        imports.push({
          targetPath: target,
          importType: 'ruby',
          importedNames: [path.posix.basename(target)],
          isExternal: !target.startsWith('.') && !trimmed.startsWith('require_relative'),
          lineNumber: idx + 1,
        });
        return;
      }

      // Universal type declarations (class, struct, interface, trait, enum, record, protocol, module, defmodule)
      const typeMatch = trimmed.match(
        /^(?:(?:pub(?:\([^)]*\))?|public|private|internal|protected|export|open|abstract|final|sealed|static|data|case)\s+)*(class|struct|interface|trait|enum|record|protocol|object|defmodule|module|type)\s+([a-zA-Z_]\w*)/
      );
      if (typeMatch && typeMatch[1] !== 'type') {
        symbols.push({
          name: typeMatch[2],
          kind: typeMatch[1] === 'interface' || typeMatch[1] === 'trait' || typeMatch[1] === 'protocol' ? 'interface' : 'class',
          startLine: idx + 1,
          endLine: idx + 1,
          params: [],
          isExported: !/\bprivate\b/.test(trimmed),
        });
        return;
      }

      // Universal function declarations (func, fn, def, function, fun, sub, public T name(...))
      const fnMatch =
        trimmed.match(/^(?:(?:pub(?:\([^)]*\))?|public|private|internal|protected|static|async|override|export|virtual)\s+)*(?:func|fn|def|defp|function|fun)\s+(?:\([^)]*\)\s+)?([a-zA-Z_]\w*)\s*\(([^)]*)\)/) ||
        trimmed.match(/^(?:public|private|protected|static|final|virtual|async|override)\s+(?:[\w<>[\]?.,\s]+)\s+([a-zA-Z_]\w*)\s*\(([^)]*)\)\s*\{?/);
      if (fnMatch && !['if', 'for', 'while', 'switch', 'catch', 'return'].includes(fnMatch[1])) {
        symbols.push({
          name: fnMatch[1],
          kind: 'function',
          startLine: idx + 1,
          endLine: idx + 1,
          params: (fnMatch[2] || '')
            .split(',')
            .map((s) => s.trim().split(/[\s:]+/).pop())
            .filter(Boolean)
            .slice(0, 8),
          isExported: !/\b(private|defp)\b/.test(trimmed),
        });
      }
    });
  }

  return { symbols, imports, ast: null };
}

export function resolveImportToFilePath(sourceFilePath, rawTarget, allFilePathsSet) {
  if (!rawTarget) return null;

  // Handle package/module imports (Kotlin, Java, Dart, Rust, Go, PHP, C#)
  if (!rawTarget.startsWith('.') && !rawTarget.startsWith('/')) {
    const cleanTarget = rawTarget.replace(/^package:[^/]+\//, '');
    if (/^[a-zA-Z_][\w]*(?:[./\\:]+[a-zA-Z_][\w]*)+$/.test(cleanTarget)) {
      const asPath = cleanTarget.replace(/::|\\|\./g, '/');
      const parentPath = asPath.includes('/') ? asPath.slice(0, asPath.lastIndexOf('/')) : asPath;
      const suffixes = [
        `${asPath}.kt`,
        `${asPath}.java`,
        `${asPath}.scala`,
        `${asPath}.dart`,
        `${asPath}.rs`,
        `${asPath}.go`,
        `${asPath}.cs`,
        `${asPath}.php`,
        `${asPath}.swift`,
        `${parentPath}.kt`,
        `${parentPath}.java`,
      ];
      for (const filePath of allFilePathsSet) {
        for (const suf of suffixes) {
          if (filePath.endsWith(`/${suf}`) || filePath === suf) {
            return filePath;
          }
        }
      }
    }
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
