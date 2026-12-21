/**
 * /api/v1/platform — IACMS platform operations (callers need `platform:manage_tenants`, except
 * `GET /announcements/active`, which every signed-in person reads, and `POST /support-tickets`, see the route map).
 *
 *   GET   /dashboard                         agencies, staff in the directory, service health, charts
 *   GET   /tenants/:tenantId/stats           one agency's IACMS figures
 *   PATCH /tenants/:tenantId/status          { isActive } — suspends or resumes the agency in IACMS
 *   GET|PATCH /settings                      platform settings
 *   GET|POST  /feature-flags                 global and per-agency flags
 *   GET|POST /announcements, DELETE /announcements/:id, GET /announcements/active
 *   GET|POST /support-tickets, PATCH /support-tickets/:id
 *   GET /quotas, GET|PATCH /tenants/:tenantId/quota
 *
 * Not here any more (IAM does them): platform user accounts, agency registration and approval. Platform content is
 * stored on the platform record (tenants row with code PLATFORM_TENANT_CODE), as in v1.
 */
import express, { Router } from 'express';
import crypto from 'node:crypto';
import prisma from '../config/database.js';
import {
  wrap, configOf, recordAudit, requirePlatform, agencyErrors, PLATFORM_TENANT_CODE,
  NotFoundError, ValidationError, ForbiddenError,
} from './common.js';

export function createPlatformRouter({ db = prisma, probeServices = async () => [], onAgencyStatusChanged = () => {} } = {}) {
  const router = Router();
  router.use(express.json());

  const platformRecord = () => db.tenant.findFirst({ where: { code: PLATFORM_TENANT_CODE }, select: { id: true, config: true } });
  async function platformRecordOr404() {
    const p = await platformRecord();
    if (!p) throw new NotFoundError('Platform record');
    return p;
  }
  async function agencyOr404(tenantId, select = { id: true, code: true, name: true, isActive: true, createdAt: true, config: true }) {
    const t = await db.tenant.findUnique({ where: { id: tenantId }, select });
    if (!t) throw new NotFoundError('Tenant');
    return t;
  }

  // Everyone signed in: banners.
  router.get('/announcements/active', wrap(async (_req, res) => {
    const stored = configOf(await platformRecord()).announcements;
    const list = Array.isArray(stored) ? stored : [];
    const now = new Date();
    res.json({ success: true, data: { announcements: list.filter((a) => !a.expiresAt || new Date(a.expiresAt) >= now) } });
  }));

  // Any agency may open a ticket for the operator (the route map decides who reaches it).
  router.post('/support-tickets', wrap(async (req, res) => {
    const { title, body, priority } = req.body || {};
    if (!title || !body) throw new ValidationError('title and body are required');
    const platform = await platformRecordOr404();
    const conf = { ...configOf(platform) };
    const ticket = {
      id: crypto.randomUUID(),
      title: String(title).trim().slice(0, 300),
      body: String(body).trim().slice(0, 10_000),
      status: 'open',
      priority: ['low', 'normal', 'high', 'urgent'].includes(priority) ? priority : 'normal',
      tenantId: req.user.tenantId,
      createdBy: req.user.id,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    conf.supportTickets = [ticket, ...(Array.isArray(conf.supportTickets) ? conf.supportTickets : [])].slice(0, 500);
    await db.tenant.update({ where: { id: platform.id }, data: { config: conf } });
    res.status(201).json({ success: true, data: { ticket } });
  }));

  // Everything below: platform operators only.
  router.use((req, _res, next) => {
    try {
      requirePlatform(req);
      next();
    } catch (err) {
      next(err);
    }
  });

  router.get('/dashboard', wrap(async (_req, res) => {
    const [tenants, directory, probes] = await Promise.all([
      db.tenant.findMany({ where: { code: { not: PLATFORM_TENANT_CODE } }, select: { id: true, name: true, code: true, isActive: true, createdAt: true }, orderBy: { createdAt: 'desc' } }),
      db.identityProjection.groupBy({ by: ['tenantId'], where: { isActive: true, deletedAt: null }, _count: { subjectId: true } }),
      probeServices(),
    ]);
    const services = Array.isArray(probes) ? probes.map((p) => ({ key: p.key, ok: Boolean(p.ok) })) : [];
    const up = services.filter((s) => s.ok).length;
    const serviceHealth = { up, down: services.length - up, total: services.length, services };
    const byTenant = new Map(directory.map((d) => [d.tenantId, d._count.subjectId]));
    const operational = new Set(tenants.map((t) => t.id));
    const activeTenants = tenants.filter((t) => t.isActive).length;
    const now = new Date();
    const monthlyTrend = [];
    for (let i = 5; i >= 0; i -= 1) {
      const start = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const end = new Date(now.getFullYear(), now.getMonth() - i + 1, 0, 23, 59, 59);
      monthlyTrend.push({
        month: start.toLocaleString('en-US', { month: 'short', year: '2-digit' }),
        registrations: tenants.filter((t) => t.createdAt >= start && t.createdAt <= end).length,
      });
    }
    const codeOf = new Map(tenants.map((t) => [t.id, t.code]));
    res.json({
      success: true,
      data: {
        totalTenants: tenants.length,
        activeTenants,
        inactiveTenantsCount: tenants.length - activeTenants,
        pendingOnboardingCount: 0, // agencies are approved in IAM (IACMS API subscriptions)
        totalUsersAcrossPlatform: directory.filter((d) => operational.has(d.tenantId)).reduce((n, d) => n + d._count.subjectId, 0),
        platformUsersCount: null, // operator staff live in IAM
        recentRegistrations: tenants.slice(0, 5).map((t) => ({ id: t.id, name: t.name, code: t.code, createdAt: t.createdAt.toISOString(), isActive: t.isActive, adminEmail: null })),
        serviceHealth,
        monthlyTrend,
        tenantUserCounts: [...byTenant.entries()].filter(([id]) => operational.has(id)).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([id, users]) => ({ name: codeOf.get(id) ?? '—', users })),
        tenantStatusBreakdown: [
          { name: 'Active', value: activeTenants, color: '#10b981' },
          { name: 'Suspended', value: tenants.length - activeTenants, color: '#f59e0b' },
        ],
      },
    });
  }));

  router.get('/tenants/:tenantId/stats', wrap(async (req, res) => {
    const t = await agencyOr404(req.params.tenantId);
    const [userCount, publishedWorkflowCount, partners] = await Promise.all([
      db.identityProjection.count({ where: { tenantId: t.id, isActive: true, deletedAt: null } }),
      db.workflow.count({ where: { tenantId: t.id, status: 'PUBLISHED' } }).catch(() => 0),
      db.caseReferral.findMany({ where: { OR: [{ fromTenantId: t.id }, { toTenantId: t.id }] }, select: { fromTenantId: true, toTenantId: true }, distinct: ['fromTenantId', 'toTenantId'] }).catch(() => []),
    ]);
    const partnerIds = new Set(partners.flatMap((p) => [p.fromTenantId, p.toTenantId]).filter((id) => id !== t.id));
    res.json({
      success: true,
      data: {
        tenantId: t.id, tenantCode: t.code, tenantName: t.name, isActive: t.isActive, createdAt: t.createdAt,
        userCount, lastLoginDate: null, roleCount: null, oauthClientsCount: null, apiKeysCount: null, // in IAM
        publishedWorkflowCount, activeReferralPartners: partnerIds.size,
      },
    });
  }));

  router.patch('/tenants/:tenantId/status', wrap(async (req, res) => {
    const { isActive } = req.body || {};
    if (typeof isActive !== 'boolean') throw new ValidationError('isActive (boolean) is required');
    const t = await agencyOr404(req.params.tenantId, { id: true, code: true, name: true, isActive: true });
    if (t.code === PLATFORM_TENANT_CODE) throw new ForbiddenError('Cannot modify the status of the platform record');
    const updated = await db.$transaction(async (tx) => {
      const row = await tx.tenant.update({ where: { id: t.id }, data: { isActive }, select: { id: true, name: true, code: true, isActive: true } });
      await recordAudit(tx, req, { tenantId: t.id, entityType: 'tenant', entityId: t.id, action: isActive ? 'tenant.activated' : 'tenant.suspended', oldValues: { isActive: t.isActive }, newValues: { isActive } });
      return row;
    });
    onAgencyStatusChanged(t.id);
    res.json({ success: true, data: { tenant: updated } });
  }));

  router.get('/settings', wrap(async (_req, res) => {
    res.json({ success: true, data: { settings: configOf(await platformRecord()).settings || {} } });
  }));

  router.patch('/settings', wrap(async (req, res) => {
    const updates = req.body;
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) throw new ValidationError('Settings must be a key-value object');
    const platform = await platformRecordOr404();
    const conf = { ...configOf(platform) };
    conf.settings = { ...(conf.settings || {}), ...updates };
    await db.tenant.update({ where: { id: platform.id }, data: { config: conf } });
    res.json({ success: true, data: { settings: conf.settings } });
  }));

  router.get('/feature-flags', wrap(async (_req, res) => {
    const [tenants, platform] = await Promise.all([
      db.tenant.findMany({ where: { code: { not: PLATFORM_TENANT_CODE } }, select: { id: true, code: true, name: true, config: true } }),
      platformRecord(),
    ]);
    res.json({
      success: true,
      data: {
        global: configOf(platform).featureFlags || {},
        tenants: tenants.map((t) => ({ tenantId: t.id, tenantCode: t.code, tenantName: t.name, flags: configOf(t).featureFlags || {} })),
      },
    });
  }));

  router.post('/feature-flags', wrap(async (req, res) => {
    const { key, enabled, tenantId } = req.body || {};
    if (!key || typeof key !== 'string') throw new ValidationError('key is required');
    if (typeof enabled !== 'boolean') throw new ValidationError('enabled (boolean) is required');
    const target = tenantId ? await agencyOr404(String(tenantId), { id: true, config: true }) : await platformRecordOr404();
    const conf = { ...configOf(target) };
    conf.featureFlags = { ...(conf.featureFlags || {}), [key]: enabled };
    await db.tenant.update({ where: { id: target.id }, data: { config: conf } });
    res.json({ success: true, data: { key, enabled, tenantId: target.id } });
  }));

  router.get('/announcements', wrap(async (_req, res) => {
    const list = configOf(await platformRecord()).announcements;
    res.json({ success: true, data: { announcements: Array.isArray(list) ? list : [] } });
  }));

  router.post('/announcements', wrap(async (req, res) => {
    const { title, body, expiresAt } = req.body || {};
    if (!title || !body) throw new ValidationError('title and body are required');
    const platform = await platformRecordOr404();
    const conf = { ...configOf(platform) };
    const item = { id: crypto.randomUUID(), title: String(title).trim(), body: String(body).trim(), expiresAt: expiresAt || null, createdBy: req.user.id, createdAt: new Date().toISOString() };
    conf.announcements = [item, ...(Array.isArray(conf.announcements) ? conf.announcements : [])].slice(0, 100);
    await db.tenant.update({ where: { id: platform.id }, data: { config: conf } });
    res.status(201).json({ success: true, data: { announcement: item } });
  }));

  router.delete('/announcements/:id', wrap(async (req, res) => {
    const platform = await platformRecordOr404();
    const conf = { ...configOf(platform) };
    conf.announcements = (Array.isArray(conf.announcements) ? conf.announcements : []).filter((a) => a.id !== req.params.id);
    await db.tenant.update({ where: { id: platform.id }, data: { config: conf } });
    res.json({ success: true, message: 'Announcement deleted' });
  }));

  router.get('/support-tickets', wrap(async (req, res) => {
    let tickets = configOf(await platformRecord()).supportTickets;
    tickets = Array.isArray(tickets) ? tickets : [];
    if (req.query.status) tickets = tickets.filter((t) => t.status === req.query.status);
    res.json({ success: true, data: { tickets } });
  }));

  router.patch('/support-tickets/:id', wrap(async (req, res) => {
    const { status, priority } = req.body || {};
    const platform = await platformRecordOr404();
    const conf = { ...configOf(platform) };
    const tickets = Array.isArray(conf.supportTickets) ? [...conf.supportTickets] : [];
    const i = tickets.findIndex((t) => t.id === req.params.id);
    if (i === -1) throw new NotFoundError('Support ticket');
    tickets[i] = { ...tickets[i], ...(status && { status }), ...(priority && { priority }), updatedAt: new Date().toISOString() };
    conf.supportTickets = tickets;
    await db.tenant.update({ where: { id: platform.id }, data: { config: conf } });
    res.json({ success: true, data: { ticket: tickets[i] } });
  }));

  router.get('/quotas', wrap(async (_req, res) => {
    const tenants = await db.tenant.findMany({ where: { code: { not: PLATFORM_TENANT_CODE } }, select: { id: true, code: true, name: true, isActive: true, config: true } });
    res.json({
      success: true,
      data: { tenants: tenants.map((t) => ({ tenantId: t.id, tenantCode: t.code, tenantName: t.name, isActive: t.isActive, quota: configOf(t).quota || { storageLimitMb: null, rateLimitMax: null, storageUsedMb: 0 } })) },
    });
  }));

  router.get('/tenants/:tenantId/quota', wrap(async (req, res) => {
    const t = await agencyOr404(req.params.tenantId, { id: true, code: true, config: true });
    res.json({ success: true, data: { tenantId: t.id, tenantCode: t.code, quota: configOf(t).quota || { storageLimitMb: null, rateLimitMax: null, rateLimitWindow: 60, alertThreshold: 80 } } });
  }));

  router.patch('/tenants/:tenantId/quota', wrap(async (req, res) => {
    const t = await agencyOr404(req.params.tenantId, { id: true, config: true });
    const { storageLimitMb, rateLimitMax, rateLimitWindow, alertThreshold } = req.body || {};
    const conf = { ...configOf(t) };
    conf.quota = {
      ...(conf.quota || {}),
      ...(storageLimitMb !== undefined && { storageLimitMb }),
      ...(rateLimitMax !== undefined && { rateLimitMax }),
      ...(rateLimitWindow !== undefined && { rateLimitWindow }),
      ...(alertThreshold !== undefined && { alertThreshold }),
    };
    await db.tenant.update({ where: { id: t.id }, data: { config: conf } });
    res.json({ success: true, data: { quota: conf.quota } });
  }));

  router.use(agencyErrors);
  return router;
}
