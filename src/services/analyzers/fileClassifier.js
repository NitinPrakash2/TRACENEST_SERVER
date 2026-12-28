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
  '.js': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.jsx': 'JavaScript (React)',
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript (React)',
  '.py': 'Python',
  '.java': 'Java',
  '.go': 'Go',
  '.rs': 'Rust',
  '.rb': 'Ruby',
  '.php': 'PHP',
  '.cs': 'C#',
  '.sql': 'SQL',
  '.prisma': 'Prisma',
  '.json': 'JSON',
  '.yaml': 'YAML',
  '.yml': 'YAML',
  '.env': 'Env',
  '.md': 'Markdown',
  '.css': 'CSS',
  '.scss': 'SCSS',
  '.html': 'HTML',
};

const ANALYZABLE_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.tsx',
  '.py',
  '.java',
  '.go',
  '.sql',
  '.prisma',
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
  if (base === 'package.json' || base === 'requirements.txt' || base === 'pom.xml' || base === 'go.mod') {
    return true;
  }
  return ANALYZABLE_EXTENSIONS.has(ext);
}

export function detectLanguage(filePath) {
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
  if (/(\/|^)(models?|schemas?|entities?)\//.test(lower) || lower.endsWith('.prisma') || lower.endsWith('.sql')) return 'model';
  if (/(\/|^)services?\//.test(lower) || /\.service\.[a-z]+$/.test(lower)) return 'service';
  if (/(\/|^)(components?|pages?|views?|screens?|hooks?|app\/)\//.test(lower) && /\.(jsx|tsx)$/.test(lower)) return 'frontend';
  if (/(\/|^)(utils?|helpers?|lib)\//.test(lower)) return 'utility';
  if (/(\/|^)(config|configs)\//.test(lower)) return 'config';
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
