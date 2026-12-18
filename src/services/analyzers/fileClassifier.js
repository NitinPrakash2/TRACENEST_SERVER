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
    if (deps.express) frameworks.add('Express');
    if (deps.fastify) frameworks.add('Fastify');
    if (deps['@nestjs/core']) frameworks.add('NestJS');
    if (deps.koa) frameworks.add('Koa');
    if (deps.react) frameworks.add('React');
    if (deps.next) frameworks.add('Next.js');
    if (deps.vue) frameworks.add('Vue');
    if (deps['@angular/core']) frameworks.add('Angular');
    if (deps.mongoose) frameworks.add('Mongoose');
    if (deps.prisma || deps['@prisma/client']) frameworks.add('Prisma');
    if (deps.sequelize) frameworks.add('Sequelize');
    if (deps['@supabase/supabase-js']) frameworks.add('Supabase');
    if (deps['firebase-admin'] || deps.firebase) frameworks.add('Firebase');
    if (deps.typescript) frameworks.add('TypeScript');
    if (deps.tailwindcss) frameworks.add('Tailwind CSS');
    if (deps.graphql || deps['apollo-server']) frameworks.add('GraphQL');
    if (deps.jest || deps.vitest || deps.mocha) frameworks.add('Testing Suite');
  } catch {
    // ignore malformed package.json
  }
  return [...frameworks];
}
