import swaggerJsdoc from 'swagger-jsdoc';
import { env } from './env.js';

const options = {
  definition: {
    openapi: '3.0.3',
    info: {
      title: 'TraceNest API',
      version: '1.0.0',
      description:
        'AI-Powered Codebase & Backend Intelligence Platform API (Node.js + Express + Supabase + Firebase Auth). Understand the Code. Discover the Connections. Predict the Impact.',
    },
    servers: [
      {
        url: env.apiBaseUrl,
        description: `${env.nodeEnv} server`,
      },
    ],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'Paste your Firebase ID Token (from Firebase Auth client SDK).',
        },
      },
    },
    security: [{ bearerAuth: [] }],
    tags: [
      { name: 'Health', description: 'Server health and environment readiness' },
      { name: 'Auth', description: 'Firebase Auth verification & Supabase user profile sync' },
      { name: 'GitHub', description: 'GitHub OAuth & encrypted token connection' },
      { name: 'Repositories', description: 'Repository import & async analysis jobs' },
      { name: 'Codebase Intelligence', description: 'Directory tree, symbols & dependency graph' },
      { name: 'API Intelligence', description: 'Auto-discovered APIs, conflicts & OpenAPI docs' },
      { name: 'Database Intelligence', description: 'Models, schemas & ER relationship diagram' },
      { name: 'Change Impact Analysis', description: 'Blast radius analysis for files, diffs, routes & symbols' },
      { name: 'Pull Request Intelligence', description: 'GitHub PR diff impact analysis & reports' },
      { name: 'AI Codebase Assistant', description: 'Repo-grounded Q&A with citations & facts vs AI separation' },
      { name: 'Bug Investigation', description: 'Stack trace & error investigation against repo code' },
      { name: 'Automated Test Suggestions', description: 'Unit/API test scenarios & coverage gap checks' },
      { name: 'Dashboard', description: 'Unified metrics, architecture summary & codebase health' },
    ],
  },
  apis: ['./src/routes/*.js'],
};

export const swaggerSpec = swaggerJsdoc(options);
