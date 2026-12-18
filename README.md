# TraceNest Server

AI-Powered Codebase & Backend Intelligence Platform API built with **Node.js + Express**, **Supabase (PostgreSQL)**, **Firebase Auth**, and **Swagger OpenAPI 3.0**.

> **Understand the Code. Discover the Connections. Predict the Impact.**

## Quick Start

### 1. Install Dependencies
```bash
npm install
```

### 2. Configure Environment Variables
Copy `.env.example` to `.env` and fill in your credentials:
- `SUPABASE_URL` & `SUPABASE_SERVICE_ROLE_KEY`
- `FIREBASE_SERVICE_ACCOUNT_JSON` (or `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`)
- `TOKEN_ENCRYPTION_KEY` (64 hex chars: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`)
- Optional: `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_PUBLIC_TOKEN`, `AI_PROVIDER` (`gemini` | `openai`), `AI_API_KEY`, `AI_MODEL`

### 3. Run Supabase Migration
Open Supabase **SQL Editor** and run:
- `supabase/migrations/001_init.sql`

### 4. Start Server
```bash
npm run dev
```

- **API Base:** `http://localhost:5000`
- **Swagger UI:** `http://localhost:5000/api-docs`
- **OpenAPI JSON:** `http://localhost:5000/api-docs.json`
- **Health Check:** `http://localhost:5000/api/health`

## Testing with Swagger
1. Open `http://localhost:5000/api-docs`
2. Click **Authorize** and paste a valid **Firebase ID Token** (no `Bearer ` prefix needed).
3. Test endpoints in order:
   - `GET /api/health` (public)
   - `GET /api/auth/me` (syncs Firebase user into Supabase)
   - `POST /api/github/connect/token` or `GET /api/github/oauth/url`
   - `POST /api/repositories` (e.g. `{"repository": "expressjs/express", "autoAnalyze": true}`)
   - `GET /api/repositories/{repoId}/jobs` (poll async analysis status)
   - Explore `codebase`, `apis`, `database`, `impact`, `prs`, `assistant`, `bugs`, `tests`, and `dashboard` endpoints.
