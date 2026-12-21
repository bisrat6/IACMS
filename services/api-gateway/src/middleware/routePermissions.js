/**
 * Gateway route → permission map, checked against the permissions in the caller's IAM access token
 * (`req.user.permissions`, set by shared/iam authenticate()). A value is one permission or an array meaning
 * "any of". Routes not listed only need a valid token here; the service behind them applies its own checks.
 * Paths are relative to /api/v1 (the middleware is mounted there).
 */
import { hasAnyPermission } from '../../../../shared/iam/auth.js';

// Paths match Express req.path when middleware is mounted at /api/v1 (no /api/v1 prefix).
export const ROUTE_PERMISSIONS = {
  // Platform — operational visibility (connectivity from gateway → microservices)
  'GET:/platform/service-probes': 'platform:manage_tenants',
  
  // Platform Admin (auth-service)

  'GET:/platform/settings': 'platform:manage_tenants',
  'PATCH:/platform/settings': 'platform:manage_tenants',
  'GET:/platform/feature-flags': 'platform:manage_tenants',
  'POST:/platform/feature-flags': 'platform:manage_tenants',
  'GET:/platform/announcements': 'platform:manage_tenants',
  'POST:/platform/announcements': 'platform:manage_tenants',
  'DELETE:/platform/announcements/:id': 'platform:manage_tenants',
  'GET:/platform/support-tickets': 'platform:manage_tenants',
  'POST:/platform/support-tickets': 'platform:manage_tenants',
  'PATCH:/platform/support-tickets/:id': 'platform:manage_tenants',
  'GET:/platform/quotas': 'platform:manage_tenants',
  'GET:/platform/tenants/:tenantId/quota': 'platform:manage_tenants',
  'PATCH:/platform/tenants/:tenantId/quota': 'platform:manage_tenants',
  


  // Cases
  'GET:/cases': 'cases:read',
  'POST:/cases': 'cases:create',
  'GET:/cases/:id': 'cases:read',
  'PUT:/cases/:id': 'cases:update',
  'PATCH:/cases/:id': 'cases:update',
  'DELETE:/cases/:id': 'cases:delete',
  'GET:/cases/:id/state': 'cases:read',
  'GET:/cases/:id/history': 'cases:read',
  'POST:/cases/:id/transitions/:transitionId/execute': 'cases:update',

  // Dashboard (case-service)
  'GET:/dashboard/tasks': 'cases:read',
  'GET:/dashboard/reports': 'cases:read',

  // Assignments (case-service mounts /assignments)
  'GET:/assignments': 'cases:read',
  'POST:/assignments': 'cases:assign',
  'POST:/assignments/:id/unassign': 'cases:assign',

  // Attachments
  'GET:/attachments/case/:caseId': 'cases:read',
  'POST:/attachments': 'cases:update',
  'DELETE:/attachments/:id': 'cases:update',

  // Workflows
  'GET:/workflows': 'workflows:read',
  'POST:/workflows': 'workflows:create',
  'GET:/workflows/published': 'workflows:read',
  'GET:/workflows/:id': 'workflows:read',
  'GET:/workflows/:id/full': 'workflows:read',
  'PUT:/workflows/:id': 'workflows:update',
  'DELETE:/workflows/:id': 'workflows:delete',
  'POST:/workflows/:id/new-version': 'workflows:update',
  'POST:/workflows/:id/steps': 'workflows:update',
  'PUT:/workflows/:id/steps/:stepId': 'workflows:update',
  'DELETE:/workflows/:id/steps/:stepId': 'workflows:update',
  'POST:/workflows/:id/transitions': 'workflows:update',
  'PUT:/workflows/:id/transitions/:transitionId': 'workflows:update',
  'DELETE:/workflows/:id/transitions/:transitionId': 'workflows:update',
  'POST:/workflows/:id/publish': 'workflows:update',

  // Staff and roles: checked inside src/iam/staff.routes.js (and by IAM for every change).

  // Audit
  'GET:/audit': 'audit:read',
  'GET:/audit/:id': 'audit:read',

  // Tenants — register orgs is platform-admin only (`platform:manage_tenants`)
  'GET:/tenants': 'tenants:read',
  'PATCH:/tenants/:id/config': 'tenants:update',
  'POST:/tenants/:id/logo': 'tenants:update',

  // Referrals (cross-agency — explicit permissions)
  'GET:/referrals': 'referrals:read',
  'GET:/referrals/:id': 'referrals:read',
  'POST:/referrals': 'referrals:create',
  'POST:/referrals/:id/accept': 'referrals:update',
  'POST:/referrals/:id/assign': 'referrals:update',
  'POST:/referrals/:id/reject': 'referrals:update',
  
  // Additional case operations
'POST:/cases/:id/assign': 'cases:assign',
'POST:/cases/:id/close': 'cases:close',
'GET:/cases/:id/assignments': 'cases:read',
'POST:/cases/:id/assignments': 'cases:assign',

// Workflow archive
'POST:/workflows/:id/archive': 'workflows:update',

// Referral completion
'POST:/referrals/:id/complete': 'referrals:update',

// Extra audit routes
'GET:/audit/cases/:caseId': 'audit:read',
'GET:/audit/users/:userId/actions': 'audit:read',
'GET:/audit/compliance/:tenantId': 'audit:read',

  // API Key Management (tenant admin only)

  // Webhook Management (tenant admin only)
  'POST:/webhooks': 'webhooks:manage',
  'GET:/webhooks': 'webhooks:read',
  'GET:/webhooks/events': 'webhooks:read',
  'GET:/webhooks/:id': 'webhooks:read',
  'PATCH:/webhooks/:id': 'webhooks:manage',
  'DELETE:/webhooks/:id': 'webhooks:manage',

  // File Management Service
  'POST:/files': 'file:upload',
  'POST:/files/batch': 'file:upload',
  'GET:/files': 'file:read',
  'GET:/files/:id': 'file:read',
  'GET:/files/:id/download': 'file:read',
  'GET:/files/:id/view': 'file:read',
  'GET:/files/:id/stream': 'file:read',
  'GET:/files/:id/signed-url': 'file:read',
  'DELETE:/files/:id': 'file:delete',
  'POST:/uploads/init': 'file:upload',
  'PUT:/uploads/:id/chunks/:number': 'file:upload',
  'POST:/uploads/:id/complete': 'file:upload',
  'GET:/uploads/:id/status': 'file:read',
};

function matchPath(pattern, actualPath) {
  const patternParts = pattern.split('/');
  const actualParts = actualPath.split('/');
  if (patternParts.length !== actualParts.length) return false;
  return patternParts.every((part, i) => part.startsWith(':') || part === actualParts[i]);
}

/** Strip trailing slash so `/files/` matches `POST:/files` (except bare `/`). */
function normalizeRoutePath(path) {
  if (!path || path === '/') return path || '/';
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

export function getRequiredPermission(method, path) {
  const normalized = normalizeRoutePath(path);
  const exactKey = `${method}:${normalized}`;
  if (ROUTE_PERMISSIONS[exactKey]) return ROUTE_PERMISSIONS[exactKey];

  for (const [routeKey, permission] of Object.entries(ROUTE_PERMISSIONS)) {
    const sep = routeKey.indexOf(':');
    if (sep === -1) continue;
    const routeMethod = routeKey.slice(0, sep);
    const routePath = routeKey.slice(sep + 1);
    if (routeMethod === method && matchPath(routePath, normalized)) return permission;
  }
  return null;
}

export function createRoutePermissionMiddleware() {
  return function routePermission(req, res, next) {
    if (!req.user) return next();
    const required = getRequiredPermission(req.method, req.path);
    if (!required) return next();
    const list = Array.isArray(required) ? required : [required];
    if (hasAnyPermission(req.user.permissions, list)) return next();
    const label = list.length === 1 ? list[0] : `one of: ${list.join(', ')}`;
    return res.status(403).json({
      error: { code: 'FORBIDDEN', message: `You don't have permission to perform this action. Required: ${label}` },
    });
  };
}
