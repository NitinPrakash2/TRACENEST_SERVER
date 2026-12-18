-- TraceNest Backend Database Schema (Supabase / PostgreSQL)
-- Run this migration in Supabase SQL Editor or via Supabase CLI.

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Helper trigger for updated_at
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 1. Users (synced from Firebase Auth)
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  firebase_uid TEXT UNIQUE NOT NULL,
  email TEXT,
  display_name TEXT,
  photo_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TRIGGER trg_users_updated_at
BEFORE UPDATE ON users
FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- 2. GitHub OAuth Connections (encrypted access token)
CREATE TABLE IF NOT EXISTS github_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  github_user_id TEXT NOT NULL,
  github_username TEXT NOT NULL,
  avatar_url TEXT,
  scopes TEXT,
  access_token_encrypted TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(user_id)
);

CREATE TRIGGER trg_github_connections_updated_at
BEFORE UPDATE ON github_connections
FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- 3. Connected Repositories
CREATE TABLE IF NOT EXISTS repositories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  github_repo_id TEXT,
  owner TEXT NOT NULL,
  name TEXT NOT NULL,
  full_name TEXT NOT NULL,
  description TEXT,
  default_branch TEXT NOT NULL DEFAULT 'main',
  is_private BOOLEAN NOT NULL DEFAULT FALSE,
  html_url TEXT,
  languages JSONB NOT NULL DEFAULT '{}'::jsonb,
  frameworks JSONB NOT NULL DEFAULT '[]'::jsonb,
  architecture_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  file_count INT NOT NULL DEFAULT 0,
  total_loc INT NOT NULL DEFAULT 0,
  last_commit_sha TEXT,
  last_analyzed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(user_id, full_name)
);

CREATE INDEX IF NOT EXISTS idx_repositories_user_id ON repositories(user_id);

CREATE TRIGGER trg_repositories_updated_at
BEFORE UPDATE ON repositories
FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- 4. Async Analysis Jobs
CREATE TABLE IF NOT EXISTS analysis_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  branch TEXT NOT NULL DEFAULT 'main',
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  progress INT NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 100),
  current_step TEXT,
  stats JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message TEXT,
  logs JSONB NOT NULL DEFAULT '[]'::jsonb,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_analysis_jobs_repo ON analysis_jobs(repository_id, created_at DESC);

-- 5. Indexed Repository Files
CREATE TABLE IF NOT EXISTS repo_files (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  extension TEXT,
  language TEXT,
  loc INT NOT NULL DEFAULT 0,
  size_bytes INT NOT NULL DEFAULT 0,
  sha TEXT,
  role TEXT DEFAULT 'module',
  is_entry_point BOOLEAN NOT NULL DEFAULT FALSE,
  is_test_file BOOLEAN NOT NULL DEFAULT FALSE,
  content TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(repository_id, path)
);

CREATE INDEX IF NOT EXISTS idx_repo_files_repo ON repo_files(repository_id);
CREATE INDEX IF NOT EXISTS idx_repo_files_language ON repo_files(repository_id, language);

-- 6. Code Symbols (functions, classes, exports, etc.)
CREATE TABLE IF NOT EXISTS code_symbols (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  file_id UUID NOT NULL REFERENCES repo_files(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  start_line INT NOT NULL DEFAULT 1,
  end_line INT NOT NULL DEFAULT 1,
  params JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_exported BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_code_symbols_repo ON code_symbols(repository_id);
CREATE INDEX IF NOT EXISTS idx_code_symbols_file ON code_symbols(file_id);
CREATE INDEX IF NOT EXISTS idx_code_symbols_name ON code_symbols(repository_id, name);

-- 7. File Dependency Graph Edges
CREATE TABLE IF NOT EXISTS file_dependencies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  source_file_id UUID NOT NULL REFERENCES repo_files(id) ON DELETE CASCADE,
  target_path TEXT NOT NULL,
  target_file_id UUID REFERENCES repo_files(id) ON DELETE SET NULL,
  import_type TEXT NOT NULL DEFAULT 'esm',
  imported_names JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_external BOOLEAN NOT NULL DEFAULT FALSE,
  line_number INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_file_deps_repo ON file_dependencies(repository_id);
CREATE INDEX IF NOT EXISTS idx_file_deps_source ON file_dependencies(source_file_id);
CREATE INDEX IF NOT EXISTS idx_file_deps_target ON file_dependencies(target_file_id);

-- 8. Discovered Backend API Endpoints
CREATE TABLE IF NOT EXISTS api_endpoints (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  file_id UUID NOT NULL REFERENCES repo_files(id) ON DELETE CASCADE,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  normalized_path TEXT NOT NULL,
  router_prefix TEXT,
  handler_name TEXT,
  middlewares JSONB NOT NULL DEFAULT '[]'::jsonb,
  path_params JSONB NOT NULL DEFAULT '[]'::jsonb,
  query_params JSONB NOT NULL DEFAULT '[]'::jsonb,
  body_fields JSONB NOT NULL DEFAULT '[]'::jsonb,
  response_info JSONB NOT NULL DEFAULT '{}'::jsonb,
  auth_required BOOLEAN NOT NULL DEFAULT FALSE,
  auth_middlewares JSONB NOT NULL DEFAULT '[]'::jsonb,
  start_line INT NOT NULL DEFAULT 1,
  end_line INT NOT NULL DEFAULT 1,
  is_duplicate BOOLEAN NOT NULL DEFAULT FALSE,
  conflict_with JSONB NOT NULL DEFAULT '[]'::jsonb,
  framework TEXT DEFAULT 'express',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_api_endpoints_repo ON api_endpoints(repository_id);
CREATE INDEX IF NOT EXISTS idx_api_endpoints_norm ON api_endpoints(repository_id, method, normalized_path);

-- 9. API <-> Frontend Integration Links
CREATE TABLE IF NOT EXISTS api_frontend_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  endpoint_id UUID REFERENCES api_endpoints(id) ON DELETE CASCADE,
  frontend_file_id UUID NOT NULL REFERENCES repo_files(id) ON DELETE CASCADE,
  http_method TEXT,
  raw_url TEXT NOT NULL,
  client_type TEXT NOT NULL DEFAULT 'fetch',
  line_number INT NOT NULL DEFAULT 1,
  confidence NUMERIC(3,2) NOT NULL DEFAULT 0.80,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_api_frontend_links_repo ON api_frontend_links(repository_id);
CREATE INDEX IF NOT EXISTS idx_api_frontend_links_ep ON api_frontend_links(endpoint_id);

-- 10. Database Models / Schemas / Tables
CREATE TABLE IF NOT EXISTS db_models (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  file_id UUID NOT NULL REFERENCES repo_files(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  table_name TEXT,
  orm_type TEXT NOT NULL DEFAULT 'mongoose',
  fields JSONB NOT NULL DEFAULT '[]'::jsonb,
  start_line INT NOT NULL DEFAULT 1,
  end_line INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_db_models_repo ON db_models(repository_id);

-- 11. Database Entity Relationships
CREATE TABLE IF NOT EXISTS db_relationships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  source_model_id UUID NOT NULL REFERENCES db_models(id) ON DELETE CASCADE,
  target_model_name TEXT NOT NULL,
  target_model_id UUID REFERENCES db_models(id) ON DELETE SET NULL,
  relation_type TEXT NOT NULL DEFAULT 'references',
  field_name TEXT,
  line_number INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_db_relationships_repo ON db_relationships(repository_id);

-- 12. API <-> Database Model Links
CREATE TABLE IF NOT EXISTS api_model_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  endpoint_id UUID NOT NULL REFERENCES api_endpoints(id) ON DELETE CASCADE,
  model_id UUID NOT NULL REFERENCES db_models(id) ON DELETE CASCADE,
  access_type TEXT NOT NULL DEFAULT 'reference',
  confidence NUMERIC(3,2) NOT NULL DEFAULT 0.75,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(endpoint_id, model_id)
);

CREATE INDEX IF NOT EXISTS idx_api_model_links_repo ON api_model_links(repository_id);

-- 13. Change Impact Reports
CREATE TABLE IF NOT EXISTS impact_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  input_type TEXT NOT NULL CHECK (input_type IN ('files', 'diff', 'route', 'symbol')),
  input_payload JSONB NOT NULL,
  directly_affected_files JSONB NOT NULL DEFAULT '[]'::jsonb,
  indirectly_affected_files JSONB NOT NULL DEFAULT '[]'::jsonb,
  impacted_apis JSONB NOT NULL DEFAULT '[]'::jsonb,
  protected_routes JSONB NOT NULL DEFAULT '[]'::jsonb,
  impacted_models JSONB NOT NULL DEFAULT '[]'::jsonb,
  impacted_frontend JSONB NOT NULL DEFAULT '[]'::jsonb,
  breaking_changes JSONB NOT NULL DEFAULT '[]'::jsonb,
  suggested_tests JSONB NOT NULL DEFAULT '[]'::jsonb,
  risk_level TEXT NOT NULL DEFAULT 'low' CHECK (risk_level IN ('low', 'medium', 'high', 'critical')),
  ai_summary TEXT,
  facts_only BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_impact_reports_repo ON impact_reports(repository_id, created_at DESC);

-- 14. Pull Request Analyses
CREATE TABLE IF NOT EXISTS pr_analyses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pr_number INT NOT NULL,
  title TEXT,
  author TEXT,
  state TEXT,
  base_branch TEXT,
  head_branch TEXT,
  html_url TEXT,
  modified_files JSONB NOT NULL DEFAULT '[]'::jsonb,
  impacted_apis JSONB NOT NULL DEFAULT '[]'::jsonb,
  impacted_models JSONB NOT NULL DEFAULT '[]'::jsonb,
  breaking_changes JSONB NOT NULL DEFAULT '[]'::jsonb,
  suggested_tests JSONB NOT NULL DEFAULT '[]'::jsonb,
  risk_level TEXT NOT NULL DEFAULT 'low',
  change_summary TEXT,
  ai_report TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pr_analyses_repo ON pr_analyses(repository_id, created_at DESC);

-- 15. AI Codebase Assistant Conversations
CREATE TABLE IF NOT EXISTS ai_conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT 'New Conversation',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_conversations_repo ON ai_conversations(repository_id, updated_at DESC);

CREATE TRIGGER trg_ai_conversations_updated_at
BEFORE UPDATE ON ai_conversations
FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- 16. AI Assistant Messages
CREATE TABLE IF NOT EXISTS ai_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES ai_conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  facts JSONB NOT NULL DEFAULT '[]'::jsonb,
  ai_suggestions JSONB NOT NULL DEFAULT '[]'::jsonb,
  citations JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_messages_conv ON ai_messages(conversation_id, created_at ASC);

-- 17. Bug Investigation History
CREATE TABLE IF NOT EXISTS bug_investigations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  error_message TEXT NOT NULL,
  stack_trace TEXT,
  parsed_frames JSONB NOT NULL DEFAULT '[]'::jsonb,
  related_files JSONB NOT NULL DEFAULT '[]'::jsonb,
  related_symbols JSONB NOT NULL DEFAULT '[]'::jsonb,
  related_apis JSONB NOT NULL DEFAULT '[]'::jsonb,
  root_cause_candidates JSONB NOT NULL DEFAULT '[]'::jsonb,
  ai_analysis TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_bug_investigations_repo ON bug_investigations(repository_id, created_at DESC);

-- 18. Automated Test Suggestions
CREATE TABLE IF NOT EXISTS test_suggestions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_id UUID NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL CHECK (target_type IN ('repository', 'file', 'endpoint', 'function')),
  target_id TEXT,
  target_name TEXT NOT NULL,
  file_path TEXT,
  unit_tests JSONB NOT NULL DEFAULT '[]'::jsonb,
  api_tests JSONB NOT NULL DEFAULT '[]'::jsonb,
  edge_cases JSONB NOT NULL DEFAULT '[]'::jsonb,
  has_existing_tests BOOLEAN NOT NULL DEFAULT FALSE,
  coverage_notes JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_test_suggestions_repo ON test_suggestions(repository_id, created_at DESC);

-- Note: TraceNest server accesses Supabase with SUPABASE_SERVICE_ROLE_KEY.
-- Keep RLS enabled on all tables if exposing Supabase directly to any client,
-- and never expose SUPABASE_SERVICE_ROLE_KEY to the frontend.
