import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../../src/config/database.js', () => ({ default: {} }));

import { createTenantsRouter, logoAssets } from '../../src/agency/tenants.routes.js';
import { createPlatformRouter } from '../../src/agency/platform.routes.js';
import { createAgencyStatusGuard } from '../../src/agency/agencyStatus.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const D = '33333333-3333-4333-8333-333333333333';

const staff = (permissions = ['tenants:read'], tenantId = A) => ({ id: 'u1', tenantId, permissions, roles: [], scopes: [], isMachine: false });
const operator = () => staff(['platform:manage_tenants'], 'op-org');

function makeDb() {
  const db = {
    tenant: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn() },
    department: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    identityProjection: { groupBy: vi.fn(), count: vi.fn() },
    workflow: { count: vi.fn().mockResolvedValue(2) },
    caseReferral: { findMany: vi.fn().mockResolvedValue([{ fromTenantId: A, toTenantId: B }]) },
    auditOutbox: { create: vi.fn() },
  };
  db.$transaction = vi.fn((fn) => fn(db));
  return db;
}

function app(user, router) {
  const a = express();
  a.use((req, _res, next) => { req.user = user; next(); });
  a.use('/x', router);
  return a;
}

describe('/tenants', () => {
  let db;
  beforeEach(() => { db = makeDb(); });

  it('lists only the caller\'s agency, or all for platform operators', async () => {
    db.tenant.findMany.mockResolvedValue([]);
    await request(app(staff(), createTenantsRouter({ db }))).get('/x');
    expect(db.tenant.findMany.mock.calls[0][0].where).toEqual({ id: A });
    await request(app(operator(), createTenantsRouter({ db }))).get('/x');
    expect(db.tenant.findMany.mock.calls[1][0].where).toEqual({});
  });

  it('hides other agencies from agency staff (404) and shows the own one with branding', async () => {
    db.tenant.findUnique.mockResolvedValue({ id: A, name: 'Agency', code: 'AG', description: null, isActive: true, createdAt: new Date(), config: { primaryColor: '#112233', featureFlags: { x: true } } });
    expect((await request(app(staff(), createTenantsRouter({ db }))).get(`/x/${B}`)).status).toBe(404);
    const own = await request(app(staff(), createTenantsRouter({ db }))).get(`/x/${A}`);
    expect(own.status).toBe(200);
    expect(own.body.tenant.config).toMatchObject({ primaryColor: '#112233', logoUrl: null });
    expect(own.body.tenant.config.featureFlags).toBeUndefined();
  });

  it('updates branding with tenants:update, validates it and audits it', async () => {
    db.tenant.findUnique.mockResolvedValue({ id: A, config: { letterHeader: 'old' } });
    db.tenant.update.mockImplementation(({ data }) => ({ id: A, name: 'Agency', code: 'AG', config: data.config }));
    const noPerm = await request(app(staff(['tenants:read']), createTenantsRouter({ db }))).patch(`/x/${A}/config`).send({ config: { primaryColor: '#000000' } });
    expect(noPerm.status).toBe(403);
    const bad = await request(app(staff(['tenants:update']), createTenantsRouter({ db }))).patch(`/x/${A}/config`).send({ config: { primaryColor: 'red' } });
    expect(bad.status).toBe(400);
    const unknown = await request(app(staff(['tenants:update']), createTenantsRouter({ db }))).patch(`/x/${A}/config`).send({ config: { featureFlags: {} } });
    expect(unknown.status).toBe(400);
    const ok = await request(app(staff(['tenants:update']), createTenantsRouter({ db }))).patch(`/x/${A}/config`).send({ config: { primaryColor: '#AABBCC' } });
    expect(ok.status).toBe(200);
    expect(ok.body.tenant.config).toMatchObject({ primaryColor: '#aabbcc', letterHeader: 'old' });
    expect(db.auditOutbox.create).toHaveBeenCalledWith({ data: expect.objectContaining({ tenantId: A, payload: expect.objectContaining({ action: 'tenant_branding_updated', userId: 'u1' }) }) });
  });

  it('looks agencies up by code for referrals', async () => {
    db.tenant.findFirst.mockResolvedValue({ id: B, name: 'Other', code: 'OT', isActive: true });
    const res = await request(app(staff(), createTenantsRouter({ db }))).get('/x/validate/ot');
    expect(res.body).toEqual({ valid: true, tenant: { id: B, name: 'Other', code: 'OT' } });
  });

  describe('departments', () => {
    it('lets anyone read the active departments of an active agency (referrals), and refuses inactive ones', async () => {
      db.tenant.findUnique.mockResolvedValue({ id: B, isActive: true });
      db.department.findMany.mockResolvedValue([{ id: D, name: 'Intake' }]);
      const res = await request(app(staff(), createTenantsRouter({ db }))).get(`/x/${B}/departments?includeInactive=true`);
      expect(res.body.departments).toHaveLength(1);
      expect(db.department.findMany.mock.calls[0][0].where).toEqual({ tenantId: B, isActive: true });
      db.tenant.findUnique.mockResolvedValue({ id: B, isActive: false });
      expect((await request(app(staff(), createTenantsRouter({ db }))).get(`/x/${B}/departments`)).status).toBe(404);
    });

    it('creates departments in the own agency only, with a valid code, and refuses duplicates', async () => {
      db.tenant.findUnique.mockResolvedValue({ id: A });
      const r = createTenantsRouter({ db });
      expect((await request(app(staff(['tenants:update']), r)).post(`/x/${B}/departments`).send({ code: 'X', name: 'X' })).status).toBe(404);
      expect((await request(app(staff(['tenants:update']), r)).post(`/x/${A}/departments`).send({ code: 'bad code', name: 'X' })).status).toBe(400);
      db.department.findFirst.mockResolvedValueOnce({ id: D });
      expect((await request(app(staff(['tenants:update']), r)).post(`/x/${A}/departments`).send({ code: 'INT', name: 'Intake' })).status).toBe(409);
      db.department.findFirst.mockResolvedValueOnce(null);
      db.department.create.mockResolvedValue({ id: D, tenantId: A, code: 'INT', name: 'Intake' });
      const created = await request(app(staff(['tenants:update']), r)).post(`/x/${A}/departments`).send({ code: 'INT', name: 'Intake' });
      expect(created.status).toBe(201);
      expect(db.department.create).toHaveBeenCalledWith(expect.objectContaining({ data: { tenantId: A, code: 'INT', name: 'Intake', description: null } }));
    });

    it('deactivates instead of deleting', async () => {
      db.department.findFirst.mockResolvedValue({ id: D, tenantId: A, isActive: true });
      const res = await request(app(staff(['tenants:update']), createTenantsRouter({ db }))).delete(`/x/${A}/departments/${D}`);
      expect(res.status).toBe(204);
      expect(db.department.update).toHaveBeenCalledWith({ where: { id: D }, data: { isActive: false } });
    });
  });

  it('stores an uploaded logo and serves it publicly', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iacms-logo-'));
    process.env.TENANT_ASSETS_DIR = dir;
    try {
      db.tenant.findUnique.mockResolvedValue({ id: A, config: {} });
      const r = createTenantsRouter({ db });
      const wrongType = await request(app(staff(['tenants:update']), r)).post(`/x/${A}/logo`).attach('file', Buffer.from('x'), { filename: 'a.txt', contentType: 'text/plain' });
      expect(wrongType.status).toBe(400);
      const png = Buffer.from('89504e470d0a1a0a', 'hex');
      const up = await request(app(staff(['tenants:update']), r)).post(`/x/${A}/logo`).attach('file', png, { filename: 'l.png', contentType: 'image/png' });
      expect(up.status).toBe(201);
      expect(up.body.logoUrl).toBe(`/api/v1/tenants/assets/tenants/${A}/logo.png`);
      const pub = express().use('/api/v1/tenants/assets', logoAssets());
      expect((await request(pub).get(`/api/v1/tenants/assets/tenants/${A}/logo.png`)).status).toBe(200);
      expect((await request(pub).get('/api/v1/tenants/assets/tenants/not-a-uuid/logo.png')).status).toBe(404);
    } finally {
      delete process.env.TENANT_ASSETS_DIR;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('/platform', () => {
  let db;
  beforeEach(() => { db = makeDb(); });

  it('is for platform operators, except active announcements', async () => {
    db.tenant.findFirst.mockResolvedValue({ id: 'p', config: { announcements: [{ id: '1', expiresAt: null }, { id: '2', expiresAt: '2000-01-01' }] } });
    const r = createPlatformRouter({ db });
    expect((await request(app(staff(), r)).get('/x/settings')).status).toBe(403);
    const active = await request(app(staff(), r)).get('/x/announcements/active');
    expect(active.body.data.announcements.map((a) => a.id)).toEqual(['1']);
  });

  it('suspends an agency, audits it and tells the status guard', async () => {
    db.tenant.findUnique.mockResolvedValue({ id: A, code: 'AG', name: 'Agency', isActive: true });
    db.tenant.update.mockResolvedValue({ id: A, name: 'Agency', code: 'AG', isActive: false });
    const onAgencyStatusChanged = vi.fn();
    const res = await request(app(operator(), createPlatformRouter({ db, onAgencyStatusChanged }))).patch(`/x/tenants/${A}/status`).send({ isActive: false });
    expect(res.status).toBe(200);
    expect(onAgencyStatusChanged).toHaveBeenCalledWith(A);
    expect(db.auditOutbox.create.mock.calls[0][0].data.payload.action).toBe('tenant.suspended');
  });

  it('builds the dashboard from IACMS data', async () => {
    db.tenant.findMany.mockResolvedValue([{ id: A, name: 'Agency', code: 'AG', isActive: true, createdAt: new Date() }, { id: B, name: 'Other', code: 'OT', isActive: false, createdAt: new Date() }]);
    db.identityProjection.groupBy.mockResolvedValue([{ tenantId: A, _count: { subjectId: 5 } }, { tenantId: 'op-org', _count: { subjectId: 2 } }]);
    const res = await request(app(operator(), createPlatformRouter({ db, probeServices: async () => [{ key: 'iam', ok: true }] }))).get('/x/dashboard');
    expect(res.body.data).toMatchObject({ totalTenants: 2, activeTenants: 1, inactiveTenantsCount: 1, totalUsersAcrossPlatform: 5, pendingOnboardingCount: 0, serviceHealth: { up: 1, down: 0, total: 1, services: [{ key: 'iam', ok: true }] }, tenantUserCounts: [{ name: 'AG', users: 5 }] });
    expect(res.body.data.monthlyTrend).toHaveLength(6);
  });

  it('reports agency stats from IACMS data', async () => {
    db.tenant.findUnique.mockResolvedValue({ id: A, code: 'AG', name: 'Agency', isActive: true, createdAt: new Date() });
    db.identityProjection.count.mockResolvedValue(7);
    const res = await request(app(operator(), createPlatformRouter({ db }))).get(`/x/tenants/${A}/stats`);
    expect(res.body.data).toMatchObject({ userCount: 7, publishedWorkflowCount: 2, activeReferralPartners: 1 });
  });

  it('files support tickets for the caller\'s agency', async () => {
    db.tenant.findFirst.mockResolvedValue({ id: 'p', config: {} });
    const res = await request(app(staff(), createPlatformRouter({ db }))).post('/x/support-tickets').send({ title: 't', body: 'b', tenantId: B });
    expect(res.status).toBe(201);
    expect(res.body.data.ticket).toMatchObject({ tenantId: A, createdBy: 'u1', status: 'open' });
  });
});

describe('agency status guard', () => {
  it('refuses suspended agencies, caches, and spares platform operators', async () => {
    const db = { tenant: { findUnique: vi.fn().mockResolvedValue({ isActive: false }) } };
    const guard = createAgencyStatusGuard({ db });
    const a = (user) => express().use((req, _res, next) => { req.user = user; next(); }).use(guard).get('/', (_req, res) => res.send('ok'));
    const res = await request(a(staff())).get('/');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('AGENCY_SUSPENDED');
    await request(a(staff())).get('/');
    expect(db.tenant.findUnique).toHaveBeenCalledTimes(1);
    expect((await request(a(operator())).get('/')).status).toBe(200);
    guard.forget(A);
    db.tenant.findUnique.mockResolvedValue(null);
    expect((await request(a(staff())).get('/')).status).toBe(200);
  });
});
