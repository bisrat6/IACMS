/**
 * Staff and roles of the caller's agency, for IACMS's own admin screens. IAM owns people and roles; IACMS owns
 * departments. Reads that everyone needs (staff directory, role names for pickers) come from IACMS's directory copy
 * and IAM's app directory. Every change to people or roles goes to IAM with the signed-in admin's token in
 * `IAM-Actor-Token`, so IAM applies that admin's own rights (owner, admin, role manager); the IACMS permission
 * checked here first only decides who sees the screens.
 *
 *   GET    /staff                       directory (users:read)       ?q&departmentId&includeInactive=true
 *   GET    /staff/:userId               one person, with their roles (users:read)
 *   PATCH  /staff/:userId/department    { departmentId | null }       (users:update; IACMS data)
 *   PATCH  /staff/:userId/status        { status: active|suspended }  (users:update; IAM)
 *   GET|POST /staff/invitations, DELETE /staff/invitations/:id        (users:create; IAM mails the invitation)
 *   GET    /roles                       agency roles (roles:read or workflows:read: workflow designers pick roles)
 *   GET    /roles/catalog               permissions and role templates of the IACMS API (roles:read)
 *   POST   /roles, PATCH|DELETE /roles/:roleId                        (roles:create | roles:update | roles:delete)
 *   GET    /role-assignments            ?userId&roleId (roles:read)
 *   POST   /role-assignments            { userId, roleId, expiresAt? }  DELETE /role-assignments/:id (roles:assign)
 */
import express, { Router } from 'express';
import prisma from '../config/database.js';
import { hasAnyPermission } from '../../../../shared/iam/auth.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    Object.assign(this, { status, code, extra });
  }
}

const need = (...permissions) => (req, _res, next) => (hasAnyPermission(req.user?.permissions, permissions)
  ? next()
  : next(new HttpError(403, 'FORBIDDEN', `You don't have permission to perform this action. Required: ${permissions.join(' or ')}`)));

const peopleOnly = (req, _res, next) => (req.user?.isMachine ? next(new HttpError(403, 'FORBIDDEN', 'Staff and role management is for people signed in to IACMS')) : next());

export function createStaffRouter({ iam, apiId, db = prisma, sync }) {
  const router = Router();
  router.use(['/staff', '/roles', '/role-assignments'], express.json(), peopleOnly);

  const org = (req) => `/orgs/${req.user.tenantId}/apis/${apiId}`;
  /** IAM call; `asUser` adds the caller's token so IAM decides with the caller's rights. */
  async function callIam(req, method, path, body, { asUser = false } = {}) {
    try {
      return await iam.request(method, path, body, { headers: asUser ? { 'IAM-Actor-Token': req.user.token } : {} });
    } catch (err) {
      if (!err.status) throw new HttpError(503, 'IAM_UNAVAILABLE', 'IAM did not answer; try again');
      const e = err.body?.error ?? {};
      throw new HttpError(err.status >= 500 ? 502 : err.status, e.code ?? 'IAM_ERROR', e.message ?? err.message, e.details ? { details: e.details } : {});
    }
  }
  const query = (q) => {
    const params = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    return params.size ? `?${params}` : '';
  };
  /** Follows IAM cursor pagination (IAM caps `limit` at 100). */
  async function allPages(req, path, params = {}, maxPages = 20) {
    const items = [];
    let cursor;
    for (let i = 0; i < maxPages; i += 1) {
      const page = await callIam(req, 'GET', `${path}${query({ ...params, limit: 100, cursor })}`);
      if (Array.isArray(page?.items)) items.push(...page.items);
      cursor = page?.nextCursor || null;
      if (!cursor) break;
    }
    return { items, nextCursor: cursor ?? null };
  }
  async function membershipOf(req, userId) {
    const page = await callIam(req, 'GET', `${org(req)}/members?userId=${encodeURIComponent(userId)}`);
    const m = page.items.find((x) => x.userId === userId);
    if (!m) throw new HttpError(404, 'NOT_FOUND', 'Staff member not found');
    return m;
  }
  const staffSelect = { subjectId: true, email: true, username: true, firstName: true, lastName: true, phone: true, departmentId: true, isActive: true, deletedAt: true, sourceUpdatedAt: true };
  const staffOut = (r) => ({ id: r.subjectId, email: r.email, username: r.username, firstName: r.firstName, lastName: r.lastName, phone: r.phone, departmentId: r.departmentId, isActive: r.isActive && !r.deletedAt });

  // ── Staff ──
  router.get('/staff', need('users:read'), wrap(async (req, res) => {
    const { q, departmentId, includeInactive } = req.query;
    const where = {
      tenantId: req.user.tenantId,
      ...(includeInactive === 'true' ? {} : { isActive: true, deletedAt: null }),
      ...(departmentId ? { departmentId: String(departmentId) } : {}),
      ...(q ? { OR: ['email', 'firstName', 'lastName', 'username'].map((f) => ({ [f]: { contains: String(q), mode: 'insensitive' } })) } : {}),
    };
    const rows = await db.identityProjection.findMany({ where, select: staffSelect, orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }], take: 1000 });
    res.json({ users: rows.map(staffOut) });
  }));

  router.get('/staff/invitations', need('users:create'), wrap(async (req, res) => {
    res.json(await callIam(req, 'GET', `${org(req)}/invitations${query({ includeClosed: req.query.includeClosed })}`, undefined, { asUser: true }));
  }));
  router.post('/staff/invitations', need('users:create'), wrap(async (req, res) => {
    const { email, orgRole } = req.body ?? {};
    res.status(201).json(await callIam(req, 'POST', `${org(req)}/invitations`, { email, ...(orgRole ? { orgRole } : {}) }, { asUser: true }));
  }));
  router.delete('/staff/invitations/:id', need('users:create'), wrap(async (req, res) => {
    await callIam(req, 'DELETE', `${org(req)}/invitations/${encodeURIComponent(req.params.id)}`, undefined, { asUser: true });
    res.status(204).end();
  }));

  async function staffRow(req, userId) {
    if (!UUID.test(userId)) throw new HttpError(404, 'NOT_FOUND', 'Staff member not found');
    const row = await db.identityProjection.findUnique({ where: { subjectId_tenantId: { subjectId: userId, tenantId: req.user.tenantId } }, select: staffSelect });
    if (!row) throw new HttpError(404, 'NOT_FOUND', 'Staff member not found');
    return row;
  }

  router.get('/staff/:userId', need('users:read'), wrap(async (req, res) => {
    const row = await staffRow(req, req.params.userId);
    const m = await membershipOf(req, row.subjectId).catch(() => null);
    const assignments = m ? await callIam(req, 'GET', `${org(req)}/role-assignments?membershipId=${m.membershipId}`) : { items: [] };
    res.json({ user: { ...staffOut(row), orgRole: m?.orgRole ?? null, status: m?.status ?? 'removed', roleAssignments: assignments.items } });
  }));

  router.patch('/staff/:userId/department', need('users:update'), wrap(async (req, res) => {
    const row = await staffRow(req, req.params.userId);
    const departmentId = req.body?.departmentId ?? null;
    if (departmentId !== null) {
      const dept = UUID.test(departmentId) && await db.department.findFirst({ where: { id: departmentId, tenantId: req.user.tenantId, isActive: true }, select: { id: true } });
      if (!dept) throw new HttpError(400, 'VALIDATION_ERROR', 'departmentId must be an active department of your agency');
    }
    const updated = await db.$transaction(async (tx) => {
      const r = await tx.identityProjection.update({ where: { subjectId_tenantId: { subjectId: row.subjectId, tenantId: req.user.tenantId } }, data: { departmentId }, select: staffSelect });
      await tx.auditOutbox.create({ data: { tenantId: req.user.tenantId, payload: { tenantId: req.user.tenantId, entityType: 'user', entityId: row.subjectId, action: 'user.department_changed', userId: req.user.id, oldValues: { departmentId: row.departmentId }, newValues: { departmentId }, metadata: {} } } });
      return r;
    });
    res.json({ user: staffOut(updated) });
  }));

  router.patch('/staff/:userId/status', need('users:update'), wrap(async (req, res) => {
    const { status } = req.body ?? {};
    if (!['active', 'suspended'].includes(status)) throw new HttpError(400, 'VALIDATION_ERROR', 'status must be active or suspended');
    const m = await membershipOf(req, req.params.userId);
    const result = await callIam(req, 'PATCH', `${org(req)}/members/${m.membershipId}`, { status }, { asUser: true });
    await sync?.syncMember(req.user.tenantId, req.params.userId).catch(() => {});
    res.json({ membership: result });
  }));

  // ── Roles ──
  router.get('/roles', need('roles:read', 'workflows:read', 'workflows:create', 'workflows:update'), wrap(async (req, res) => {
    res.json(await allPages(req, `${org(req)}/roles`));
  }));
  router.get('/roles/catalog', need('roles:read'), wrap(async (req, res) => {
    res.json(await callIam(req, 'GET', `/apis/${apiId}/catalog`));
  }));
  router.post('/roles', need('roles:create'), wrap(async (req, res) => {
    const { key, name, description, permissions } = req.body ?? {};
    res.status(201).json(await callIam(req, 'POST', `${org(req)}/roles`, { key, name, description, permissions }, { asUser: true }));
  }));
  router.patch('/roles/:roleId', need('roles:update'), wrap(async (req, res) => {
    const { name, description, permissions } = req.body ?? {};
    res.json(await callIam(req, 'PATCH', `${org(req)}/roles/${encodeURIComponent(req.params.roleId)}`, { name, description, permissions }, { asUser: true }));
  }));
  router.delete('/roles/:roleId', need('roles:delete'), wrap(async (req, res) => {
    await callIam(req, 'DELETE', `${org(req)}/roles/${encodeURIComponent(req.params.roleId)}`, undefined, { asUser: true });
    res.status(204).end();
  }));

  // ── Role assignments ──
  router.get('/role-assignments', need('roles:read'), wrap(async (req, res) => {
    let membershipId;
    if (req.query.userId) membershipId = (await membershipOf(req, String(req.query.userId))).membershipId;
    res.json(await allPages(req, `${org(req)}/role-assignments`, { membershipId, roleId: req.query.roleId }));
  }));
  router.post('/role-assignments', need('roles:assign'), wrap(async (req, res) => {
    const { userId, roleId, expiresAt } = req.body ?? {};
    res.status(201).json(await callIam(req, 'POST', `${org(req)}/role-assignments`, { userId, roleId, ...(expiresAt ? { expiresAt } : {}) }, { asUser: true }));
  }));
  router.delete('/role-assignments/:id', need('roles:assign'), wrap(async (req, res) => {
    await callIam(req, 'DELETE', `${org(req)}/role-assignments/${encodeURIComponent(req.params.id)}`, undefined, { asUser: true });
    res.status(204).end();
  }));

  // eslint-disable-next-line no-unused-vars
  router.use((err, _req, res, next) => {
    if (!(err instanceof HttpError)) return next(err);
    return res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.extra } });
  });
  return router;
}
