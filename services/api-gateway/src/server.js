/**
 * IACMS API Gateway
 * Single entry point for the IACMS services.
 *
 * Identity: IAM v2 only. Every /api/v1 request carries an IAM access token for the IACMS API (Bearer); the gateway
 * verifies it (shared/iam), checks the route's permission against the token's permissions and forwards the request
 * with the same Authorization header. Services verify the token again; no identity headers are trusted anywhere.
 * See docs/IAM_V2_INTEGRATION_PLAN.md.
 */

import express from 'express';
import { createProxyMiddleware } from 'http-proxy-middleware';
import cors from 'cors';
import helmet from 'helmet';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { apiRateLimiter, partnerApiRateLimiter } from './middleware/rateLimit.middleware.js';
import { createRoutePermissionMiddleware } from './middleware/routePermissions.js';
import { closeRedisClient } from './config/redis.config.js';
import webhookRoutes from './routes/webhook.routes.js';
import { createMeRouter } from './routes/me.routes.js';
import { createTenantsRouter, logoAssets } from './agency/tenants.routes.js';
import { createPlatformRouter } from './agency/platform.routes.js';
import { createAgencyStatusGuard } from './agency/agencyStatus.js';

import { createGraphQLMiddleware } from './graphql/server.js';
import { startOutboxPublisher, stopOutboxPublisher } from './workers/outboxPublisher.js';
import { startWebhookDispatcher, stopWebhookDispatcher } from './workers/webhookDispatcher.js';
import { setupSwagger } from '../../../shared/swagger.js';
import Logger from '../../../shared/common/logger.js';
import { stripIdentityHeaders, bearerToken } from '../../../shared/iam/index.js';

// Load .env from service directory (before the IAM settings are read)
const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const { iamConfig, iamAuth, withDepartment, iamApi, directorySync, webhookSecrets } = await import('./iam.js');
const { createIamWebhookRouter } = await import('./iam/webhooks.routes.js');
const { createStaffRouter } = await import('./iam/staff.routes.js');
const { default: prisma } = await import('./config/database.js');

const app = express();
const PORT = process.env.PORT || 3000;
const logger = new Logger('api-gateway');

// Service URLs
const services = {
  caseEngine: process.env.CASE_ENGINE_SERVICE_URL || process.env.CASE_SERVICE_URL || 'http://localhost:3003',
  case: process.env.CASE_SERVICE_URL || process.env.CASE_ENGINE_SERVICE_URL || 'http://localhost:3003',
  workflow: process.env.WORKFLOW_SERVICE_URL || process.env.CASE_ENGINE_SERVICE_URL || 'http://localhost:3003',
  referral: process.env.REFERRAL_SERVICE_URL || process.env.CASE_ENGINE_SERVICE_URL || 'http://localhost:3003',
  audit: process.env.AUDIT_SERVICE_URL || 'http://localhost:3006',
  integration: process.env.INTEGRATION_SERVICE_URL || 'http://localhost:3007',
  notification: process.env.NOTIFICATION_SERVICE_URL || 'http://localhost:3008',
  file: process.env.FILE_SERVICE_URL || 'http://localhost:3009',
  chat: process.env.CHAT_SERVICE_URL || 'http://localhost:3010',
};

/** Fail hung/slow downstreams before the browser's client timeout (~30s). */
const PROXY_TIMEOUT_MS = Number(process.env.PROXY_TIMEOUT_MS || 120_000);

function proxyOnError(label) {
  return (err, req, res) => {
    console.error(`Proxy error (${label}):`, err.message);
    if (res.headersSent) return;
    const timedOut = err.code === 'ECONNRESET' || /timeout/i.test(err.message || '');
    res.status(timedOut ? 504 : 503).json({
      error: {
        code: timedOut ? 'GATEWAY_TIMEOUT' : 'SERVICE_UNAVAILABLE',
        message: timedOut
          ? `${label} did not respond in time. Check that the service is running and not blocked.`
          : `${label} unavailable`,
      },
    });
  };
}

/** Forwards the request as is (including the caller's Authorization header) to a service. */
function serviceProxy({ target, pathRewrite, label }) {
  return createProxyMiddleware({
    target,
    changeOrigin: true,
    pathRewrite,
    timeout: PROXY_TIMEOUT_MS,
    proxyTimeout: PROXY_TIMEOUT_MS,
    on: { error: proxyOnError(label) },
  });
}

/** The IAM access token of a WebSocket upgrade: `?token=` or a `Sec-WebSocket-Protocol` entry (`access_token, <jwt>`). */
function wsToken(req) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const fromQuery = url.searchParams.get('token');
  if (fromQuery && fromQuery !== 'null' && fromQuery !== 'undefined') return fromQuery;
  const protocols = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((p) => p.trim());
  const i = protocols.indexOf('access_token');
  return i >= 0 ? protocols[i + 1] ?? null : null;
}

/**
 * Initialize and start the server
 */
async function startServer() {
  app.use(helmet({ contentSecurityPolicy: false }));

  // CORS (comma-separated origins; dev adds the Vite ports). No cookies: the web client sends a Bearer token.
  const corsOrigins = (process.env.CORS_ORIGIN || 'http://localhost:5173').split(',').map((o) => o.trim()).filter(Boolean);
  if (process.env.NODE_ENV !== 'production') {
    for (const o of ['http://localhost:5173', 'http://localhost:5174']) if (!corsOrigins.includes(o)) corsOrigins.push(o);
  }
  app.use(cors({
    origin: corsOrigins.length === 1 ? corsOrigins[0] : corsOrigins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  }));

  // No caller may send v1 identity headers, on any path.
  app.use((req, _res, next) => { stripIdentityHeaders(req); next(); });

  // Request logging
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      const who = req.user ? `[${req.user.isMachine ? 'client' : 'user'} ${req.user.id} @ ${req.user.tenantId}]` : '[anonymous]';
      logger.info(`${req.method} ${req.path} ${res.statusCode} ${Date.now() - start}ms ${who}`);
    });
    next();
  });

  // Setup Swagger OpenAPI Documentation
  setupSwagger(app, 'API Gateway', PORT);

  app.get('/health', (req, res) => {
    res.json({
      status: 'ok',
      service: 'api-gateway',
      timestamp: new Date().toISOString(),
      identity: { provider: 'iam-v2', issuer: iamConfig.issuer, audience: iamConfig.audience },
    });
  });

  // IAM events (signed by IAM, no token): directory and agency registry updates.
  if (directorySync) {
    const onRoleDeleted = async ({ organizationId, roleId, key }) => {
      if (!organizationId || !key) return;
      const impacted = await prisma.workflow.findMany({
        where: {
          tenantId: organizationId,
          OR: [
            { steps: { some: { allowedRoles: { has: key } } } },
            { transitions: { some: { allowedRoles: { has: key } } } },
          ],
        },
        select: {
          id: true,
          key: true,
          name: true,
          version: true,
          status: true,
          steps: { where: { allowedRoles: { has: key } }, select: { id: true, key: true, name: true } },
          transitions: { where: { allowedRoles: { has: key } }, select: { id: true, name: true } },
        },
      });
      if (impacted.length === 0) return;
      logger.warn('IAM role deleted while still referenced by workflows', {
        organizationId,
        roleId,
        roleKey: key,
        workflowCount: impacted.length,
        workflows: impacted.map((w) => ({ id: w.id, key: w.key, version: w.version, status: w.status })),
      });
      await prisma.auditOutbox.create({
        data: {
          tenantId: organizationId,
          payload: {
            tenantId: organizationId,
            entityType: 'workflow',
            entityId: impacted[0].id,
            action: 'workflow.role_deleted_impact',
            userId: null,
            oldValues: { roleId: roleId ?? null, roleKey: key },
            newValues: null,
            metadata: {
              roleKey: key,
              roleId: roleId ?? null,
              impactedWorkflows: impacted.map((w) => ({
                id: w.id,
                key: w.key,
                name: w.name,
                version: w.version,
                status: w.status,
                stepIds: w.steps.map((s) => s.id),
                transitionIds: w.transitions.map((t) => t.id),
              })),
            },
          },
        },
      });
    };
    app.use('/api/v1/iam/webhooks', createIamWebhookRouter({ secrets: webhookSecrets, sync: directorySync, db: prisma, onRoleDeleted }));
  }

  // Agency logos are public branding (shown before sign-in).
  app.use('/api/v1/tenants/assets', logoAssets());

  // Every /api/v1 route: a valid IAM token, the agency not suspended in IACMS, the caller's department, rate limit,
  // then the route's permission.
  const agencyStatus = createAgencyStatusGuard();
  app.use('/api/v1', iamAuth.authenticate(), agencyStatus, withDepartment, apiRateLimiter, createRoutePermissionMiddleware());

  app.use('/api/v1/me', createMeRouter({ issuer: iamConfig.issuer }));

  // ─── Partner API: GraphQL Endpoint (machine tokens) ─────────────────────
  const graphqlMiddleware = await createGraphQLMiddleware();
  app.use(
    '/api/v1/graphql',
    express.json({ limit: '1mb' }),
    partnerApiRateLimiter,
    graphqlMiddleware,
  );

  // ─── Outbound webhook management (people only) ──────────────────────────
  app.use('/api/v1/webhooks', express.json(), webhookRoutes);

  /** Platform operators: reachability of downstream services (HTTP /health). */
  async function probeDownstreamHealth(url) {
    const target = url.replace(/\/$/, '');
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 5000);
      const res = await fetch(`${target}/health`, { signal: ac.signal });
      clearTimeout(timer);
      return { ok: res.ok, status: res.status, error: null };
    } catch (e) {
      const msg = e?.name === 'AbortError' ? 'Request timed out' : String(e?.message || e);
      return { ok: false, status: 0, error: msg };
    }
  }

  async function probeServices() {
    const definitions = [
      { key: 'iam', label: 'IAM (identity provider)', baseUrl: iamConfig.issuer },
      { key: 'case-engine', label: 'Case Engine service (Cases + Workflows + Referrals)', baseUrl: services.caseEngine },
      { key: 'audit', label: 'Audit service', baseUrl: services.audit },
      { key: 'integration', label: 'Integration service', baseUrl: services.integration },
      { key: 'notification', label: 'Notification service', baseUrl: services.notification },
      { key: 'file', label: 'File service', baseUrl: services.file },
      { key: 'chat', label: 'Chat service (Messaging + Rooms + WS)', baseUrl: services.chat },
    ];
    return Promise.all(definitions.map(async (d) => {
      const r = await probeDownstreamHealth(d.baseUrl);
      return { key: d.key, label: d.label, target: `${d.baseUrl.replace(/\/$/, '')}/health`, ok: r.ok, status: r.status, error: r.error };
    }));
  }

  app.get('/api/v1/platform/service-probes', async (req, res) => {
    res.json({ at: new Date().toISOString(), gateway: { ok: true, service: 'api-gateway' }, probes: await probeServices() });
  });

  // ── Staff and roles of the caller's agency (IAM on behalf of the signed-in admin; departments local) ──
  if (iamApi && iamConfig.apiId) app.use('/api/v1', createStaffRouter({ iam: iamApi, apiId: iamConfig.apiId, sync: directorySync }));

  // ── IACMS agency data (moved from the v1 identity service) ──────────────
  app.use('/api/v1/tenants', createTenantsRouter());
  app.use('/api/v1/platform', createPlatformRouter({ probeServices, onAgencyStatusChanged: (id) => agencyStatus.forget(id) }));

  // ── Service proxies ──────────────────────────────────────────────────────
  const proxies = [
    ['/api/v1/chat/conversations', services.chat, (p) => '/conversations' + p, 'Chat service'],
    ['/api/v1/chat/presence', services.chat, () => '/presence', 'Chat service (presence)'],
    ['/api/v1/dashboard', services.case, (p) => '/dashboard' + p, 'Case service'],
    ['/api/v1/cases', services.case, (p) => '/cases' + p, 'Case service'],
    ['/api/v1/assignments', services.case, (p) => '/assignments' + p, 'Case service'],
    ['/api/v1/attachments', services.case, (p) => '/attachments' + p, 'Case service'],
    ['/api/v1/workflows', services.workflow, (p) => '/workflows' + p, 'Workflow service'],
    ['/api/v1/referrals', services.referral, (p) => '/referrals' + p, 'Referral service'],
    ['/api/v1/audit', services.audit, (p) => '/audit' + p, 'Audit service'],
    ['/api/v1/integrations', services.integration, (p) => '/integrations' + p, 'Integration service'],
    ['/api/v1/notifications', services.notification, (p) => '/notifications' + p, 'Notification service'],
    ['/api/v1/files', services.file, (p) => '/files' + p, 'File service'],
    ['/api/v1/uploads', services.file, (p) => '/uploads' + p, 'File service'],
  ];
  for (const [mount, target, pathRewrite, label] of proxies) {
    app.use(mount, serviceProxy({ target, pathRewrite, label }));
  }

  // 404 handler
  app.use((req, res) => {
    res.status(404).json({
      error: { code: 'NOT_FOUND', message: `Route ${req.method} ${req.path} not found` },
    });
  });

  // Error handler
  app.use((err, req, res, next) => {
    logger.error('Gateway error', { message: err.message, path: req.path });
    res.status(err.status || 500).json({
      error: { code: err.code || 'INTERNAL_ERROR', message: err.message || 'Internal server error' },
    });
  });

  // Start background workers
  startOutboxPublisher();
  startWebhookDispatcher();
  let reconcileTimer = null;
  if (directorySync) {
    const every = Number(process.env.IAM_DIRECTORY_RECONCILE_MS || 15 * 60_000);
    const run = () => directorySync.reconcile()
      .then((r) => logger.info('IAM directory reconciled', r))
      .catch((err) => logger.error('IAM directory reconcile failed', { error: err.message }));
    setTimeout(run, 5_000).unref();
    reconcileTimer = setInterval(run, every);
    reconcileTimer.unref();
  } else {
    logger.warn('IAM directory sync is off: set IAM_CLIENT_ID, IAM_CLIENT_SECRET and IACMS_API_ID');
  }

  const httpServer = app.listen(PORT, () => {
    logger.info(`API Gateway running on port ${PORT}`, { identity: 'iam-v2', issuer: iamConfig.issuer });
  });

  // WebSocket upgrade — /ws goes to chat-service once the IAM token is valid (chat-service checks it again).
  const chatWsProxy = createProxyMiddleware({
    target: services.chat,
    ws: true,
    changeOrigin: true,
    on: {
      error: (err, req, socket) => {
        console.error('[gateway] WebSocket proxy error:', err.message);
        if (socket && !socket.destroyed) socket.destroy();
      },
    },
  });

  httpServer.on('upgrade', async (req, socket, head) => {
    if (!req.url?.startsWith('/ws')) return socket.destroy();
    stripIdentityHeaders(req);
    const token = wsToken(req) ?? bearerToken(req);
    try {
      if (!token) throw Object.assign(new Error('missing token'), { status: 401 });
      await iamAuth.actorFromToken(token);
    } catch {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return socket.destroy();
    }
    return chatWsProxy.upgrade(req, socket, head);
  });

  // Graceful shutdown
  process.on('SIGTERM', async () => {
    logger.info('SIGTERM received — shutting down gracefully');
    stopOutboxPublisher();
    stopWebhookDispatcher();
    if (reconcileTimer) clearInterval(reconcileTimer);
    if (typeof graphqlMiddleware.stop === 'function') await graphqlMiddleware.stop();
    await closeRedisClient();
    process.exit(0);
  });
}

startServer().catch((err) => {
  logger.error('Failed to start API Gateway', { message: err.message });
  process.exit(1);
});

export default app;
