import path from 'node:path';

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  'out',
  '__pycache__',
  '.venv',
  'venv',
  'vendor',
  'target',
  '.cache',
]);

const EXTENSION_LANGUAGE_MAP = {
  // Web & JS/TS
  '.js': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.jsx': 'JavaScript (React)',
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript (React)',
  '.vue': 'Vue',
  '.svelte': 'Svelte',
  '.astro': 'Astro',
  // JVM & Mobile
  '.java': 'Java',
  '.kt': 'Kotlin',
  '.kts': 'Kotlin',
  '.groovy': 'Groovy',
  '.gradle': 'Gradle',
  '.scala': 'Scala',
  '.swift': 'Swift',
  '.dart': 'Dart',
  '.m': 'Objective-C',
  '.mm': 'Objective-C++',
  // Systems
  '.c': 'C',
  '.h': 'C/C++ Header',
  '.cpp': 'C++',
  '.cc': 'C++',
  '.cxx': 'C++',
  '.hpp': 'C++ Header',
  '.go': 'Go',
  '.rs': 'Rust',
  '.zig': 'Zig',
  // Backend & Scripting
  '.py': 'Python',
  '.pyw': 'Python',
  '.rb': 'Ruby',
  '.php': 'PHP',
  '.phtml': 'PHP',
  '.cs': 'C#',
  '.fs': 'F#',
  '.vb': 'Visual Basic',
  '.ex': 'Elixir',
  '.exs': 'Elixir',
  '.erl': 'Erlang',
  '.clj': 'Clojure',
  '.cljs': 'ClojureScript',
  '.hs': 'Haskell',
  '.ml': 'OCaml',
  '.lua': 'Lua',
  '.pl': 'Perl',
  '.r': 'R',
  '.jl': 'Julia',
  '.sh': 'Shell',
  '.bash': 'Shell',
  '.zsh': 'Shell',
  '.ps1': 'PowerShell',
  // Data, Schema & Markup
  '.sql': 'SQL',
  '.prisma': 'Prisma',
  '.graphql': 'GraphQL',
  '.gql': 'GraphQL',
  '.proto': 'Protobuf',
  '.tf': 'Terraform',
  '.hcl': 'HCL',
  '.xml': 'XML',
  '.json': 'JSON',
  '.yaml': 'YAML',
  '.yml': 'YAML',
  '.toml': 'TOML',
  '.ini': 'INI',
  '.env': 'Env',
  '.md': 'Markdown',
  '.css': 'CSS',
  '.scss': 'SCSS',
  '.sass': 'SASS',
  '.less': 'LESS',
  '.html': 'HTML',
  '.htm': 'HTML',
};

const ANALYZABLE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.vue', '.svelte', '.astro',
  '.py', '.pyw',
  '.java', '.kt', '.kts', '.groovy', '.scala',
  '.swift', '.dart', '.m', '.mm',
  '.go', '.rs', '.zig',
  '.c', '.h', '.cpp', '.cc', '.cxx', '.hpp',
  '.rb', '.php', '.cs', '.fs',
  '.ex', '.exs', '.erl', '.clj', '.cljs', '.hs', '.ml', '.lua', '.pl', '.r', '.jl',
  '.sh', '.bash', '.zsh', '.ps1',
  '.sql', '.prisma', '.graphql', '.gql', '.proto', '.tf', '.hcl',
]);

const MANIFEST_FILENAMES = new Set([
  'package.json',
  'requirements.txt',
  'pyproject.toml',
  'pipfile',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle.kts',
  'androidmanifest.xml',
  'go.mod',
  'cargo.toml',
  'pubspec.yaml',
  'composer.json',
  'gemfile',
  'package.swift',
  'cmakelists.txt',
  'makefile',
  'dockerfile',
  'docker-compose.yml',
  'docker-compose.yaml',
]);

export function shouldIgnorePath(filePath) {
  const parts = filePath.split('/');
  if (parts.some((p) => IGNORED_DIRS.has(p))) return true;
  if (filePath.endsWith('.min.js') || filePath.endsWith('.bundle.js')) return true;
  if (filePath.endsWith('package-lock.json') || filePath.endsWith('yarn.lock') || filePath.endsWith('pnpm-lock.yaml')) {
    return true;
  }
  return false;
}

export function isAnalyzableFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const base = path.basename(filePath).toLowerCase();
  if (MANIFEST_FILENAMES.has(base) || base.endsWith('.csproj') || base.endsWith('.sln')) {
    return true;
  }
  return ANALYZABLE_EXTENSIONS.has(ext);
}

export function detectLanguage(filePath) {
  const base = path.basename(filePath).toLowerCase();
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'Dockerfile';
  if (base === 'makefile') return 'Makefile';
  if (base === 'cmakelists.txt') return 'CMake';
  const ext = path.extname(filePath).toLowerCase();
  return EXTENSION_LANGUAGE_MAP[ext] || 'Other';
}

export function isTestFile(filePath) {
  const lower = filePath.toLowerCase();
  return (
    lower.includes('/__tests__/') ||
    lower.includes('/tests/') ||
    lower.includes('/test/') ||
    /\.test\.[a-z]+$/.test(lower) ||
    /\.spec\.[a-z]+$/.test(lower) ||
    /_test\.py$/.test(lower) ||
    /test_.*\.py$/.test(lower)
  );
}

export function isEntryPoint(filePath) {
  const lower = filePath.toLowerCase();
  const base = path.basename(lower);
  if (['main.kt', 'application.kt', 'mainactivity.kt', 'main.dart', 'main.go', 'main.rs', 'main.swift', 'program.cs', 'main.cpp', 'main.c', 'application.java', 'main.java', 'index.php', 'config.ru'].includes(base)) {
    return true;
  }
  return (
    ['server.js', 'server.ts', 'app.js', 'app.ts', 'index.js', 'index.ts', 'main.js', 'main.ts', 'main.py', 'manage.py', 'app.py'].includes(
      base
    ) && lower.split('/').length <= 3
  );
}

export function classifyFileRole(filePath) {
  const lower = filePath.toLowerCase();
  if (isTestFile(lower)) return 'test';
  if (/(\/|^)(routes?|routers?)\//.test(lower) || /\.routes?\.[a-z]+$/.test(lower)) return 'route';
  if (/(\/|^)controllers?\//.test(lower) || /\.controller\.[a-z]+$/.test(lower)) return 'controller';
  if (/(\/|^)middlewares?\//.test(lower) || /\.middleware\.[a-z]+$/.test(lower)) return 'middleware';
  if (/(\/|^)(models?|schemas?|entities?|dto)\//.test(lower) || lower.endsWith('.prisma') || lower.endsWith('.sql')) return 'model';
  if (/(\/|^)(services?|repositor(?:y|ies)|data)\//.test(lower) || /\.service\.[a-z]+$/.test(lower)) return 'service';
  if (/(\/|^)(components?|pages?|views?|screens?|hooks?|ui|activities|fragments|viewmodels?|app\/)\//.test(lower) && /\.(jsx|tsx|kt)$/.test(lower)) return 'frontend';
  if (/(\/|^)(network|api|remote)\//.test(lower) && /\.kt$/.test(lower)) return 'route';
  if (/(\/|^)(utils?|helpers?|lib)\//.test(lower)) return 'utility';
  if (/(\/|^)(config|configs|di)\//.test(lower) || lower.endsWith('.gradle.kts') || lower.endsWith('.gradle')) return 'config';
  if (isEntryPoint(lower)) return 'entry_point';
  return 'module';
}

export function detectFrameworksFromPackageJson(pkgContent) {
  const frameworks = new Set();
  try {
    const pkg = JSON.parse(pkgContent);
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    const has = (...names) => names.some((n) => Boolean(deps[n]));

    // Runtime & Backend Frameworks
    const isNodeBackend =
      Boolean(pkg.engines?.node) ||
      has('express', 'fastify', '@nestjs/core', 'koa', '@hapi/hapi', 'mongoose', 'pg', 'postgres', 'mysql2', 'sequelize', 'typeorm', 'drizzle-orm', 'nodemon', 'dotenv', 'socket.io', 'ioredis', 'redis', 'nodemailer', 'bcryptjs', 'jsonwebtoken');
    if (isNodeBackend) frameworks.add('Node.js');
    if (has('express')) frameworks.add('Express');
    if (has('fastify')) frameworks.add('Fastify');
    if (has('@nestjs/core')) frameworks.add('NestJS');
    if (has('koa')) frameworks.add('Koa');
    if (has('@hapi/hapi')) frameworks.add('Hapi');
    if (has('socket.io', 'socket.io-client')) frameworks.add('Socket.io');
    if (has('graphql', 'apollo-server', '@apollo/server', '@apollo/client')) frameworks.add('GraphQL');

    // Frontend & Build Tools
    if (has('react')) frameworks.add('React');
    if (has('next')) frameworks.add('Next.js');
    if (has('vue')) frameworks.add('Vue');
    if (has('nuxt')) frameworks.add('Nuxt');
    if (has('svelte')) frameworks.add('Svelte');
    if (has('@angular/core')) frameworks.add('Angular');
    if (has('vite')) frameworks.add('Vite');

    // Languages & Styling
    if (has('typescript')) frameworks.add('TypeScript');
    if (has('tailwindcss')) frameworks.add('Tailwind CSS');
    if (has('bootstrap', 'react-bootstrap')) frameworks.add('Bootstrap');
    if (has('sass', 'node-sass')) frameworks.add('Sass');

    // Databases, ORMs & Caching
    if (has('mongoose')) frameworks.add('Mongoose');
    if (has('mongodb') && !has('mongoose')) frameworks.add('MongoDB');
    if (has('prisma', '@prisma/client')) frameworks.add('Prisma');
    if (has('sequelize')) frameworks.add('Sequelize');
    if (has('typeorm')) frameworks.add('TypeORM');
    if (has('drizzle-orm')) frameworks.add('Drizzle');
    if (has('pg', 'postgres')) frameworks.add('PostgreSQL');
    if (has('mysql2', 'mysql')) frameworks.add('MySQL');
    if (has('sqlite3', 'better-sqlite3')) frameworks.add('SQLite');
    if (has('redis', 'ioredis')) frameworks.add('Redis');
    if (has('@supabase/supabase-js')) frameworks.add('Supabase');

    // Auth, Payments, AI & Cloud
    if (has('firebase-admin', 'firebase')) frameworks.add('Firebase');
    if (has('jsonwebtoken', 'jose')) frameworks.add('JWT');
    if (has('@clerk/nextjs', '@clerk/clerk-react')) frameworks.add('Clerk');
    if (has('stripe')) frameworks.add('Stripe');
    if (has('razorpay')) frameworks.add('Razorpay');
    if (has('openai')) frameworks.add('OpenAI');
    if (has('@google/generative-ai', '@google/genai')) frameworks.add('Gemini AI');
    if (has('cloudinary')) frameworks.add('Cloudinary');
    if (has('nodemailer')) frameworks.add('Nodemailer');

    // State Management
    if (has('redux', '@reduxjs/toolkit', 'react-redux')) frameworks.add('Redux');
    if (has('zustand')) frameworks.add('Zustand');
    if (has('@tanstack/react-query', 'react-query')) frameworks.add('React Query');

    // Testing
    if (has('jest')) frameworks.add('Jest');
    if (has('vitest')) frameworks.add('Vitest');
    if (has('mocha')) frameworks.add('Mocha');
    if (has('playwright', '@playwright/test')) frameworks.add('Playwright');
    if (has('cypress')) frameworks.add('Cypress');
  } catch {
    // ignore malformed package.json
  }
  return [...frameworks];
}
