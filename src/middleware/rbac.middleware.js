import { AppError } from '../utils/errors.js';

export const ROLES = ['viewer', 'developer', 'admin'];

const ROLE_LEVEL = {
  viewer: 1,
  developer: 2,
  admin: 3,
};

export const ROLE_PERMISSIONS = {
  viewer: [
    'repositories:read',
    'dashboard:read',
    'codebase:read',
    'apis:read',
    'database:read',
    'reports:read',
  ],
  developer: [
    'repositories:read',
    'repositories:write',
    'repositories:analyze',
    'repositories:delete',
    'dashboard:read',
    'codebase:read',
    'apis:read',
    'database:read',
    'reports:read',
    'impact:run',
    'prs:analyze',
    'bugs:investigate',
    'tests:run',
    'assistant:chat',
  ],
  admin: [
    '*',
    'users:manage_roles',
  ],
};

function getAdminEmails() {
  return new Set(
    String(process.env.ADMIN_EMAILS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

/**
 * Resolves the effective RBAC role for an authenticated user without requiring a DB migration.
 * Priority: ADMIN_EMAILS env -> Firebase custom claim -> DB user.role -> default 'developer'.
 */
export function resolveUserRole(user, firebaseToken) {
  const email = String(user?.email || firebaseToken?.email || '').trim().toLowerCase();
  if (email && getAdminEmails().has(email)) return 'admin';

  const claimRole = String(firebaseToken?.role || '').toLowerCase();
  if (ROLE_LEVEL[claimRole]) return claimRole;

  const dbRole = String(user?.role || '').toLowerCase();
  if (ROLE_LEVEL[dbRole]) return dbRole;

  return 'developer';
}

/**
 * Requires the authenticated user to hold one of the explicitly allowed roles.
 */
export function requireRole(...allowedRoles) {
  const allowed = new Set(allowedRoles.map((r) => String(r).toLowerCase()));
  return (req, _res, next) => {
    const role = req.userRole || resolveUserRole(req.user, req.firebaseToken);
    if (!allowed.has(role)) {
      return next(
        new AppError(
          `Access denied. Required role: ${[...allowed].join(' or ')}. Your role: ${role}.`,
          403,
          'FORBIDDEN_ROLE'
        )
      );
    }
    return next();
  };
}

/**
 * Requires the user's role hierarchy level to be >= minRole (viewer < developer < admin).
 */
export function requireMinRole(minRole) {
  const requiredLevel = ROLE_LEVEL[String(minRole).toLowerCase()] || ROLE_LEVEL.developer;
  return (req, _res, next) => {
    const role = req.userRole || resolveUserRole(req.user, req.firebaseToken);
    const userLevel = ROLE_LEVEL[role] || 0;
    if (userLevel < requiredLevel) {
      return next(
        new AppError(
          `Insufficient permissions. Minimum required role: ${minRole}. Your role: ${role}.`,
          403,
          'FORBIDDEN_ROLE'
        )
      );
    }
    return next();
  };
}
