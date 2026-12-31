import { env } from '../config/env.js';
import { getSupabase } from '../config/supabase.js';
import { decryptToken } from '../utils/crypto.js';
import { AppError } from '../utils/errors.js';
import { createCircuitBreaker } from '../utils/circuitBreaker.js';

const GITHUB_API_BASE = 'https://api.github.com';

// Trips only on upstream failures/timeouts (never on 404 repo/PR not found)
const githubBreaker = createCircuitBreaker('github_api', {
  failureThreshold: 4,
  resetTimeoutMs: 20_000,
  shouldTrip: (err) => !(err instanceof AppError && err.statusCode === 404),
});

async function githubFetch(url, { token = '', method = 'GET', body = null } = {}) {
  return githubBreaker.execute(async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), env.github.timeoutMs);

    const headers = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'TraceNest-Server',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (body) {
      headers['Content-Type'] = 'application/json';
    }

    try {
      const res = await fetch(url, {
        method,
        cache: 'no-store',
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      if (!res.ok) {
        let msg = res.statusText;
        try {
          const errJson = await res.json();
          msg = errJson.message || msg;
        } catch {
          // ignore JSON parse error
        }
        throw new AppError(
          `GitHub API error (${res.status}): ${msg}`,
          res.status === 404 ? 404 : 502,
          'GITHUB_API_ERROR'
        );
      }

      return await res.json();
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err.name === 'AbortError') {
        throw new AppError('GitHub API request timed out.', 504, 'GITHUB_TIMEOUT');
      }
      throw new AppError(`GitHub request failed: ${err.message}`, 502, 'GITHUB_API_ERROR');
    } finally {
      clearTimeout(timer);
    }
  });
}

export function buildGitHubOAuthUrl(state) {
  if (!env.github.clientId) {
    throw new AppError('GITHUB_CLIENT_ID is not configured in .env.', 503, 'GITHUB_OAUTH_NOT_CONFIGURED');
  }
  const params = new URLSearchParams({
    client_id: env.github.clientId,
    redirect_uri: env.github.callbackUrl,
    scope: 'repo read:user',
    state,
  });
  return `https://github.com/login/oauth/authorize?${params.toString()}`;
}

export async function exchangeCodeForToken(code) {
  if (!env.github.clientId || !env.github.clientSecret) {
    throw new AppError(
      'GitHub OAuth credentials (GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET) are not configured.',
      503,
      'GITHUB_OAUTH_NOT_CONFIGURED'
    );
  }

  const res = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      client_id: env.github.clientId,
      client_secret: env.github.clientSecret,
      code,
      redirect_uri: env.github.callbackUrl,
    }),
  });

  const data = await res.json();
  if (!res.ok || data.error || !data.access_token) {
    throw new AppError(
      `Failed to exchange GitHub OAuth code: ${data.error_description || data.error || res.statusText}`,
      400,
      'GITHUB_OAUTH_FAILED'
    );
  }

  return data;
}

export async function getUserGitHubToken(userId) {
  const supabase = getSupabase();
  const { data } = await supabase
    .from('github_connections')
    .select('access_token_encrypted')
    .eq('user_id', userId)
    .maybeSingle();

  if (data?.access_token_encrypted) {
    return decryptToken(data.access_token_encrypted);
  }
  return env.github.publicToken || '';
}

export async function getGitHubUserProfile(token) {
  return githubFetch(`${GITHUB_API_BASE}/user`, { token });
}

export async function listUserGitHubRepos(token, { page = 1, perPage = 30 } = {}) {
  return githubFetch(
    `${GITHUB_API_BASE}/user/repos?sort=updated&per_page=${perPage}&page=${page}`,
    { token }
  );
}

export async function getRepositoryMetadata(owner, repo, token = '') {
  return githubFetch(`${GITHUB_API_BASE}/repos/${owner}/${repo}`, { token });
}

export async function getRepositoryTree(owner, repo, branch = 'main', token = '') {
  return githubFetch(
    `${GITHUB_API_BASE}/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    { token }
  );
}

export async function getFileContentBySha(owner, repo, sha, token = '') {
  const blob = await githubFetch(`${GITHUB_API_BASE}/repos/${owner}/${repo}/git/blobs/${sha}`, {
    token,
  });
  if (blob.encoding === 'base64' && blob.content) {
    return Buffer.from(blob.content.replace(/\n/g, ''), 'base64').toString('utf8');
  }
  return '';
}

export async function getRepositoryFileContent(owner, repo, filePath, ref = 'main', token = '') {
  const data = await githubFetch(
    `${GITHUB_API_BASE}/repos/${owner}/${repo}/contents/${filePath
      .split('/')
      .map(encodeURIComponent)
      .join('/')}?ref=${encodeURIComponent(ref)}`,
    { token }
  );
  if (data.encoding === 'base64' && data.content) {
    return Buffer.from(data.content.replace(/\n/g, ''), 'base64').toString('utf8');
  }
  return '';
}

export async function listPullRequests(owner, repo, { state = 'all', perPage = 30 } = {}, token = '') {
  return githubFetch(
    `${GITHUB_API_BASE}/repos/${owner}/${repo}/pulls?state=${encodeURIComponent(state)}&sort=updated&direction=desc&per_page=${perPage}`,
    { token }
  );
}

export async function getPullRequestDetail(owner, repo, prNumber, token = '') {
  return githubFetch(`${GITHUB_API_BASE}/repos/${owner}/${repo}/pulls/${prNumber}`, { token });
}

export async function getPullRequestFiles(owner, repo, prNumber, token = '', { maxPages = 3 } = {}) {
  const all = [];
  for (let page = 1; page <= maxPages; page++) {
    const chunk = await githubFetch(
      `${GITHUB_API_BASE}/repos/${owner}/${repo}/pulls/${prNumber}/files?per_page=100&page=${page}`,
      { token }
    );
    if (!Array.isArray(chunk) || chunk.length === 0) break;
    all.push(...chunk);
    if (chunk.length < 100) break;
  }
  return all;
}

export async function getPullRequestDiff(owner, repo, prNumber, token = '', { maxChars = 120000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.github.timeoutMs);
  const headers = {
    Accept: 'application/vnd.github.v3.diff',
    'User-Agent': 'TraceNest-Server',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  try {
    const res = await fetch(`${GITHUB_API_BASE}/repos/${owner}/${repo}/pulls/${prNumber}`, {
      headers,
      signal: controller.signal,
    });
    if (!res.ok) return { diff: '', truncated: false };
    const text = await res.text();
    const truncated = text.length > maxChars;
    return { diff: truncated ? text.slice(0, maxChars) : text, truncated };
  } catch {
    return { diff: '', truncated: false };
  } finally {
    clearTimeout(timer);
  }
}

export function parseGitHubRepoInput(input) {
  const trimmed = (input || '').trim().replace(/\.git$/, '');
  const urlMatch = trimmed.match(/github\.com\/([^/]+)\/([^/]+)/i);
  if (urlMatch) {
    return { owner: urlMatch[1], name: urlMatch[2] };
  }
  const slashMatch = trimmed.match(/^([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)$/);
  if (slashMatch) {
    return { owner: slashMatch[1], name: slashMatch[2] };
  }
  throw new AppError(
    'Invalid repository format. Provide "owner/repo" or a valid GitHub repository URL.',
    400,
    'INVALID_REPO_INPUT'
  );
}
