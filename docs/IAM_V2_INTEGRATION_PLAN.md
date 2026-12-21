# IACMS on IAM v2: integration plan

_Branch `feat/iam-v2-integration` (IACMS and Client-main). Started 2026-12-15. Written for the IACMS developers
who carry out and review the work._

## Goal

IACMS stops being its own identity provider. Every person and machine signs in at **IAM v2**
(`IACMS/iam-backend`), and IACMS trusts only IAM's access tokens. `services/iam-service`, the password and session
flows, the local role tables and the internal-token header trust are removed.

IAM's side of the contract is in `iam-backend/docs/IACMS_ONBOARDING.md`, `OIDC_INTEGRATION_CONTRACT.md` and
`AUTHORIZATION.md`. This plan is the IACMS side.

## Decisions

| Topic | Decision |
| --- | --- |
| Identity provider | IAM v2 only. The v1→v2 migration keeps user ids (`sub` = old user id) and agency ids (`org_id` = old tenant id), so IACMS data keeps pointing at the right people and agencies. |
| Agencies | An agency is an IAM organization with an active subscription to the IACMS API. One onboarding gate: the operator approves the subscription (`IAM_ORG_SIGNUP=open`). IACMS's own agency registration and approval screens go. |
| Sign-in | Authorization code + PKCE in the web client, `resource` = the IACMS API identifier. The web client uses login policy `member_select`, and `org_id` names the agency. |
| Authorization | The `permissions` claim (`resource:action`, the same strings as today). With `permissions_ref: true`, IAM's `/authz/permissions` (cached 30 s). The permission catalogue and default role templates are published to IAM on every deploy. |
| Roles in workflows | Role **keys** (the token's `roles` claim), not local role UUIDs. A migration converts existing `allowedRoleIds`. |
| Record-level rules | Stay in IACMS: departments, case ownership and custody, workflow state, referrals. |
| Staff and role screens | Stay in IACMS, backed by IAM's API: the IACMS machine client with `IAM-Actor-Token` = the signed-in admin's token, so IAM checks the admin's rights. |
| Staff directory | IACMS keeps `identity_projection` (name, email, active, department per agency), fed by IAM webhooks and the IAM directory API (see "IAM changes"). Departments stay IACMS data. |
| Services | Every service verifies the IAM token itself (shared module). `INTERNAL_SERVICE_TOKEN` and `x-user-*` header trust go. Calls between services, and from workers, use the IACMS machine client's token. |
| Partners / API keys | IAM machine clients (`client_credentials`) or IAM API keys. The token tells machines apart (`sub` = `client_id`). IACMS's own API key store goes. |
| Emails about accounts | IAM sends them (invitations, password, verification). IACMS's consumers for those topics go. |

## IAM changes (iam-backend, generic: no IACMS names in IAM's code) — done on `feature/app-directory` (`5960c21`)

IAM has no endpoint that lets an app read the people of the organizations that use its API. IACMS needs one for
assignee pickers and its staff screen.

- **I-1 App directory**: `GET /api/v1/orgs/:orgId/apis/:apiId/members` returns members (user id, name, email, status,
  org role) of an organization that actively subscribes to the caller's API. It is for the API owner's machine client
  with a new scope `iam:directory:read`. It is read-only, and limited to subscribers (which already receive the app's
  membership events).
- **I-2 Staff actions on behalf**: invite a member, suspend or reactivate one, under
  `/orgs/:orgId/apis/:apiId/…`. These follow the same rule as role management: `IAM-Actor-Token` (the action runs
  with the admin's rights) or delegation.
- Docs, OpenAPI and tests are updated with them. iam-backend's own workflow applies: commit per sub-phase behind lint
  + unit + integration, and push at the end.

## Phases (IACMS)

Each phase is one commit or a few on the branch, with that phase's tests passing. Status: `[ ]` todo, `[~]` in
progress, `[x]` done.

### P0 Plan and local setup
- [x] This plan.
- [x] `scripts/iam/` in IACMS: the permission catalogue and role templates as data (from `prisma/seed.js`), plus
      `sync-catalog.js` (SDK `syncCatalog`, dry run first).
- [x] Local setup doc (`docs/IAM_LOCAL_SETUP.md`): IAM running locally, the operator organization, the IACMS API (identifier), the web client
      (`member_select`, redirect `http://localhost:5174/auth/callback`), the backend machine client (scopes
      `iam:authz:read iam:roles:write iam:directory:read`, plus M2M access to the IACMS API), a webhook for
      `user.* membership.* role.* role_assignment.* api_subscription.*`.

### P1 Shared IAM module (`shared/iam/`)
- [x] The token verifier (SDK `createVerifier`): issuer, audience = `IACMS_API_IDENTIFIER`, `typ at+jwt`, RS256/PS256/ES256,
      JWKS from discovery.
- [x] Claims → actor: `{ id: sub, tenantId: org_id, roles, permissions, scopes, isMachine, clientId, apiKeyId }`.
      `permissions_ref` is resolved through `/authz/permissions`.
- [x] Express middleware `authenticate()`, which strips every inbound `x-user-*`, `x-tenant-*`, `x-department-id`,
      `x-api-key-*` and `x-internal-service-token` header, plus `requirePermission(p | [p…])` with the existing
      wildcard rules.
- [x] Department lookup from `identity_projection` (cached).
- [x] Machine client for IAM's API and for the IACMS API (calls between services). Webhook signature check.
- [x] Unit tests.

### P2 Gateway
- [x] Replace `auth.middleware.js` (session, HS256, RS256-without-audience, `X-API-Key`) with `shared/iam`.
- [x] Keep `ROUTE_PERMISSIONS`, checked against token permissions (`routePermissions.js`). Unmapped `/api/v1` routes
      need a valid token; the service behind them applies its own checks (P3).
- [x] `GET /api/v1/me`: actor + profile + agency + department + permissions (replaces `/session/status`).
- [x] Remove: express-session / Redis sessions, `/session/*`, `passwordChangeGate`, `authPasswordStatus`, the proxies
      to iam-service (`/.well-known`, `/oauth`, `/auth`, `/users`, `/tenants` IAM parts, `/platform` IAM parts), the
      API key routes and service, user provisioning, the local RBAC controller and routes, the Kafka identity
      consumer.
- [x] Forward the caller's `Authorization` header to services, and nothing else identity-related.
- [x] WebSocket `/ws`: the IAM token in `Sec-WebSocket-Protocol` (or `?token=`), verified.
- [x] Agencies: `tenants` stays as the IACMS agency registry keyed by `org_id`. Rows come from IAM's subscribers
      (webhook `api_subscription.approved` + reconcile); the short `code` (case numbers) is derived from the IAM slug.
- [x] Staff and roles API for the IACMS screens: `/api/v1/staff`, `/api/v1/roles`, `/api/v1/role-assignments`,
      backed by IAM (I-1, I-2 and the role API) with `IAM-Actor-Token`. Department assignment stays local.
- [x] Webhook receiver `POST /api/v1/iam/webhooks`: verify, deduplicate on `IAM-Event-Id`, update the directory.
      Periodic reconcile (`IAM_DIRECTORY_RECONCILE_MS`, default 15 min): IAM sends user events only to the user's own
      organizations. `role.deleted` → flag workflows: hook in place, wired in P3 (role keys).
- [x] GraphQL partner API: machine tokens. Scopes come from the token's `scope`; the actor is the client. The
      partner mutations `inviteUser`, `updateUser` and `deactivateUser` are removed (people are managed in IAM).
- [x] Rewrite the gateway tests (93 passing; `tests/iam-only.guard.test.js` keeps sessions, signing secrets, the
      internal token and identity headers out of the gateway).
- [x] **Agency data moves into IACMS** (`src/agency/`: `/tenants` incl. the department endpoints the web client
      already called but which never existed, `/platform`, public logos, an `AGENCY_SUSPENDED` guard). `/api/v1/tenants/*` (agency record, branding, logo, config, departments)
      and the IACMS parts of `/api/v1/platform/*` (agency list, status, stats, quota, settings, feature flags,
      announcements) were served by iam-service. They become gateway routes on IACMS tables (`tenants`,
      `departments`, …). Agency approval and agency/user registration are not ported: IAM does them.

### P3 Services
- [x] case-engine, audit, notification, file, chat and integration use `shared/iam`. Remove the internal-token
      checks, `x-user-*` reads, HS256 fallbacks, the `users` table fallback and hard-coded role-name lists.
- [x] case-engine: `allowedRoleIds` → `allowedRoles` (keys, migration `20261215120000`). `tenant_admin` checks → `cases:admin`.
- [x] chat: WebSocket and REST verify the token. The worker calls notification-service with the machine token
      (`createServiceTokenSource`); attachment ownership is a database check.
- [x] notification: recipient from the token only. Remove the account-email consumers (`user.created`,
      `password.*`, `email.verification.requested`, `tenant.approved`).
- [x] audit, notification, integration: fix the tenant scoping gaps found in the review (`?tenantId=`, `userId`
      from body, unscoped reads).

### P4 Database
- [x] Drop the foreign keys from IACMS tables to `users` (migration `20261215130000`). Actor columns (`created_by`, `actor_id`, `assigned_by`, …)
      become text: they hold an IAM subject, a user id or a machine client id (`c_…`, partner mutations). Replace `assignee`, `creator`,
      `actor`, `uploader`, `sender`, … includes with a directory lookup on `identity_projection`.
- [x] Remove the IAM-owned models from `prisma/schema.prisma` (`User`, `Role`, `Permission`, `RolePermission`,
      `UserRole`, `ApiKey`, `OidcPayload`, `OAuth*`, `FederatedIdentity`, `UserApplicationRole`, `iam_*`,
      `identity_event_outbox`). Dropping the tables is a separate, later migration, run after the production cutover.
- [x] `identity_projection`: profile + department per (user, agency). Seed rewritten (no accounts, roles or OAuth
      clients; staff are directory rows). Person objects in responses: `shared/iam/people.js` (`peopleInResponses`,
      `attachPeople`); partner GraphQL person relations read the directory too.

### P5 Remove iam-service
- [x] Delete `services/iam-service`. Update the compose files (dev and prod), CI, the root workspaces, `.env.example`
      files and docs.

### P6 Web client (Client-main)
- [x] OIDC only: discovery, `resource`, nonce, `organization` hint, ID token kept for logout, `end_session_endpoint`.
      Tokens in memory, with the refresh token in session storage. Refresh before expiry.
- [x] `/me` instead of `/session/status`. Remove the password, registration, tenant-code, forgot/reset/verify,
      forced-change pages and the API-key page.
- [x] Staff and role screens rebuilt on the new gateway endpoints. Departments stay. The agency approval and
      registration screens are removed (IAM console).
- [x] WebSocket token, files refresh path, developer docs.

### P7 End to end
- [~] IAM + IACMS + client locally: live stack booted (`iam-backend` :3001, `api-gateway` :3000, all 6 downstream services, `iam-frontend` :5173, `Client-main` :5174, fresh `iacms_v2` DB + Redis). Automated P7 API/protocol/security checks pass 20/20 (discovery, JWKS, M2M `at+jwt`, directory sync, forged-header 401, unauth file download 401, staff M2M 403, all downstream service proxies 200, GraphQL `cases` 200, webhook HMAC 401/202, `chat-service` `/health/ready` 200 & `/ws` invalid-token 401, Vite proxies). Remaining: interactive browser click-through (PKCE sign-in, `member_select`, case transition, file upload/voice playback, live chat, staff role change taking effect).

## Progress log

- 2026-12-15: branch created, current state mapped, decisions recorded (staff screens stay in IACMS on IAM's API;
  one onboarding gate).
- 2026-12-15: P0 + P1 done. `shared/iam` (verifier, actor, permissions incl. `permissions_ref`, header stripping, service tokens, department lookup) with 22 tests; catalogue + templates in `scripts/iam/catalog.js` (new `cases:admin` replaces the `tenant_admin` role-name check; `apikeys:*` dropped, machine credentials live in IAM). Follow-up for the v1→v2 migration: give former `tenant_admin` holders the `agency_admin` role, since IAM turns that v1 role into an organization role only.
- 2026-12-15: P2a done (gateway auth chain on `shared/iam`, `/me`, GraphQL on machine tokens; sessions, local RBAC,
  API keys, user provisioning, identity consumer and every iam-service proxy removed). Found: agency data
  (`/tenants`, `/platform`) is still served by iam-service — new P2 item. Catalogue gains `webhooks:read|manage`.
- 2026-12-15: P2b done: agency module in the gateway (agency record, branding, logo, departments, platform settings,
  flags, announcements, tickets, quotas, dashboard and stats from IACMS data). Suspending an agency is now an IACMS-only
  switch; accounts are IAM's. 107 gateway tests.
- 2026-12-15: IAM I-1/I-2 done (iam-backend `feature/app-directory`, full gate green). P2 gateway done: directory sync
  (agencies + staff from IAM), signed webhook receiver, staff/roles API on IAM with the admin's token. 118 gateway tests.
- 2026-12-15: P3 done. Services keep reading `x-user-*`/`x-tenant-id` headers, but `iamServiceAuth` strips the caller's and
  writes them from the verified token. file-service checks IAM permissions only (no scope or role-name shortcuts).
  Old shared auth modules (verifyOAuthToken, requireInternalRequest, gatewayIdentity, …) go with iam-service in P5.
- 2026-12-15: P4 done. All migrations apply to an empty Postgres; the remaining drift is the v1 identity tables (dropped after
  cutover) and older trigram/file-FK differences. SQL role keys verified equal to the v1→v2 tool's keys. Seed runs.
- 2026-12-15: P5 done. iam-service, its CI workflow and the old shared auth modules are gone; compose (dev + prod overlay,
  IAM settings required in prod), Dockerfiles, CI env, root scripts (chat-service tests now in test:services),
  lockfile, env examples and README updated; obsolete auth docs removed. `npm run test:all` green.
- 2026-12-15: P6 done (Client-main `905c1da`): IAM-only sign-in (memory tokens, refresh, nonce, end-session), `/me`,
  staff and roles screens on the gateway's IAM-backed API, role keys in workflows, IAM-owned pages removed. Type check,
  20+3 tests and the Vite build pass. P7 (live end-to-end run) is next.
- 2026-12-21: P7 live startup & API verification (`iacms_v2` DB migrated/seeded, old `iacms` v1 DB kept intact; IACMS
  Operator org, API, web client, machine client & webhook bootstrapped in IAM dev DB). Found and fixed 3 runtime bugs:
  (1) `chat-service/src/websocket/ws.server.js` imported removed `authenticateWsRequest` (fatal boot crash),
  (2) `notification-service/src/server.js` did not load root `.env` (`IAM_ISSUER`/`IACMS_API_IDENTIFIER` missing),
  (3) `api-gateway/src/iam/staff.routes.js` mounted `express.json(), peopleOnly` globally on `/api/v1`, blocking every
  machine token from reaching `/cases`, `/workflows`, `/audit`, `/files`, etc. — scoped to `['/staff', '/roles', '/role-assignments']`.
  All 20 live API/security/proxy checks pass; gateway (115/115) and chat-service (116/116) unit tests pass.
  Interactive browser walkthrough remains open to close P7.
