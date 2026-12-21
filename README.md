# IACMS — Inter-Agency Case Management System

A **multi-tenant microservices** backend for managing cases across government organizations.

---

## Technology Stack

| Layer | Technology |
|-------|-----------|
| Runtime | Node.js 20+ |
| Framework | Express.js 5.x |
| Database | PostgreSQL 15 |
| ORM | Prisma 6.x |
| Identity | IAM v2 (`IACMS/iam-backend`, OIDC): IACMS verifies IAM access tokens |
| Events | Apache Kafka |
| Containerization | Docker & Docker Compose |

---

## Services

| Service | Port | Responsibility |
|---------|------|---------------|
| API Gateway | 3000 | Single entry point: IAM token check, route permissions, agency data, staff/roles on IAM, routing |
| Case Engine Service | 3003 | Cases, workflows, referrals, assignments, transitions |
| Audit Service | 3006 | `audit.log` ingestion, trails, compliance CSV export |
| Integration Service | 3007 | Webhooks, external integrations |
| Notification Service | 3008 | Event-driven email notifications (Kafka consumer) + Redis in-app notifications & Web Push |
| File Service | 3009 | Uploads, chunked files, virus scan, thumbnails |
| Chat Service | 3010 | Direct/group messaging, REST + WebSocket `/ws`, Redis pub/sub |

Internal microservices are **not intended for direct public access**. In production, only the API gateway is published. The gateway forwards the caller's IAM access token, and every service verifies it again; no service trusts identity headers.

---

## Project Structure

```
IACMS/
├── services/
│   ├── api-gateway/
│   ├── case-engine-service/      # Cases + workflows + referrals (merged)
│   ├── audit-service/
│   ├── integration-service/
│   ├── notification-service/
│   └── file-service/
├── shared/
│   ├── common/                   # Logger, error classes
│   ├── iam/                      # IAM v2: token verification, permissions, directory, people, service tokens
│   ├── middleware/               # Error handler
│   ├── contracts/                # Kafka + HTTP fixtures
│   └── utils/                    # EventBus
├── infrastructure/
│   ├── docker-compose.yml        # Local / dev (all services)
│   ├── docker-compose.prod.yml   # Production overlay (gateway-only host ports)
│   └── .env.prod.example         # Production secrets template
├── prisma/
├── docs/
├── .github/workflows/ci.yml
└── IACMS_Platform_API.postman_collection.json
```

---

## Quick Start (Local Development)

### Prerequisites
- [Docker Desktop](https://www.docker.com/products/docker-desktop)
- [Node.js 20+](https://nodejs.org/)
- [Postman](https://www.postman.com/) (for testing)

### 1. Start Infrastructure

```powershell
cd infrastructure
docker compose up -d postgres redis kafka
```

Verify containers are healthy:
```powershell
docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
```

Expected output:
```
NAMES             STATUS              PORTS
iacms-postgres    Up (healthy)        0.0.0.0:5434->5432/tcp
iacms-redis       Up (healthy)        0.0.0.0:6379->6379/tcp
iacms-zookeeper   Up (healthy)        0.0.0.0:2181->2181/tcp
iacms-kafka       Up (healthy)        0.0.0.0:9092->9092/tcp
```

### 2. Run Database Migrations

```powershell
cd ..
npx prisma migrate deploy
npx prisma db seed
```

### 3. Start Services

**Option A — everything in Docker (easiest):**

```bash
cd infrastructure
docker compose up -d
```

**Option B — infrastructure in Docker, services with npm:**

```bash
# From repo root — install once
npm install

# Start each service (separate terminals)
cd services/case-engine-service && npm start
cd services/audit-service && npm start
cd services/integration-service && npm start
cd services/notification-service && npm start
cd services/file-service && npm start
cd services/api-gateway && npm start
```

Copy each service's `.env.example` to `.env` before starting. Every service needs the IAM settings (`IAM_ISSUER`, `IACMS_API_IDENTIFIER`, …): run IAM v2 and register IACMS in it first, see [docs/IAM_LOCAL_SETUP.md](docs/IAM_LOCAL_SETUP.md).

### 4. Verify Everything Works

```powershell
Invoke-RestMethod -Uri "http://localhost:3000/health"
```

Expected:
```json
{ "status": "ok", "service": "api-gateway", "identity": { "provider": "iam-v2", "issuer": "http://localhost:3001", "audience": "https://api.iacms.local" } }
```

---

## Authentication

IACMS has no accounts or passwords of its own. People sign in at **IAM v2** (`IACMS/iam-backend`) with the
authorization code flow + PKCE; the web client asks for an access token for the IACMS API and sends it as
`Authorization: Bearer <token>`. The token names the person (`sub`), the agency (`org_id`) and what they may do
(`roles`, `permissions`). Partner systems use IAM machine clients (client credentials) or IAM API keys.

- Sign-in, password reset, two-step verification and sessions: IAM's hosted pages.
- Agencies: IAM organizations subscribed to the IACMS API (the operator approves the subscription).
- Roles and permissions: managed in IAM; IACMS publishes its permission catalogue (`scripts/iam/sync-catalog.js`).
- IACMS keeps only its own data about people: the directory copy (names) and departments.

Design and status: [docs/IAM_V2_INTEGRATION_PLAN.md](docs/IAM_V2_INTEGRATION_PLAN.md). IAM's side:
`iam-backend/docs/OIDC_INTEGRATION_CONTRACT.md` and `AUTHORIZATION.md`.

---

## API Endpoints (via Gateway on port 3000)

```
GET    /api/v1/me                       who is calling (from the IAM token + IACMS directory)

GET    /api/v1/cases
POST   /api/v1/cases
GET    /api/v1/cases/:id

GET    /api/v1/staff                    agency staff directory
POST   /api/v1/staff/invitations        invite (IAM, as the signed-in admin)
GET    /api/v1/roles                    agency roles (IAM)
POST   /api/v1/role-assignments         assign a role (IAM, as the signed-in admin)

GET    /api/v1/workflows
GET    /api/v1/referrals
GET    /api/v1/tenants/:id/departments
GET    /api/v1/audit
GET    /api/v1/integrations
GET    /api/v1/notifications

POST   /api/v1/iam/webhooks             IAM events (signed by IAM)
POST   /api/v1/graphql                  partner API (IAM machine tokens)
```

---

## Testing with Postman

Import `IACMS_Platform_API.postman_collection.json` and set the `Authorization` header to an IAM access token for
the IACMS API (get one from the web client after signing in, or with a machine client's client credentials).

---

## Common Commands

### Docker

```powershell
# Start infrastructure only
cd infrastructure
docker-compose up -d postgres zookeeper kafka

# Start all services (including microservices via Docker)
docker-compose up -d

# Stop everything
docker-compose down

# Stop and delete all data
docker-compose down -v

# View logs
docker-compose logs -f kafka
```

### Database

```powershell
# Run migrations
npx prisma migrate deploy

# Seed test data
npx prisma db seed

# Open database GUI
npx prisma studio

# Connect to database directly
docker exec -it iacms-postgres psql -U postgres -d iacms
```

### Kafka

```powershell
# List topics (shows after first event is published)
docker exec iacms-kafka kafka-topics --bootstrap-server localhost:9092 --list

# Watch events in real time
docker exec iacms-kafka kafka-console-consumer --bootstrap-server localhost:9092 --topic case.created --from-beginning
```

---

## Environment Variables

### Root `.env`
```env
DATABASE_URL=postgresql://postgres:postgres@localhost:5434/iacms?schema=public
KAFKA_BROKERS=localhost:9092
```

### IAM settings (every service)
```env
IAM_ISSUER=http://localhost:3001          # exactly IAM's issuer
IACMS_API_IDENTIFIER=https://api.iacms.local
IACMS_API_ID=<IACMS API id in IAM>
IAM_CLIENT_ID=<IACMS backend machine client>
IAM_CLIENT_SECRET=<its secret>
IAM_WEBHOOK_SECRET=<IAM webhook secret>   # gateway only
```

### `services/api-gateway/.env`
```env
PORT=3000
CASE_ENGINE_SERVICE_URL=http://localhost:3003
AUDIT_SERVICE_URL=http://localhost:3006
INTEGRATION_SERVICE_URL=http://localhost:3007
NOTIFICATION_SERVICE_URL=http://localhost:3008
FILE_SERVICE_URL=http://localhost:3009
CHAT_SERVICE_URL=http://localhost:3010
DATABASE_URL=postgresql://postgres:postgres@localhost:5434/iacms
CORS_ORIGIN=http://localhost:5173
KAFKA_BROKERS=localhost:9092
REDIS_URL=redis://localhost:6379
```

### Production secrets

For production, copy `infrastructure/.env.prod.example` to `infrastructure/.env.prod`, generate strong values (`openssl rand -base64 32`), then:

```bash
cd infrastructure
docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file .env.prod up -d
```

The production overlay refuses to start without the IAM settings (`IAM_ISSUER`, `IACMS_API_IDENTIFIER`, `IACMS_API_ID`, `IAM_CLIENT_ID`, `IAM_CLIENT_SECRET`, `IAM_WEBHOOK_SECRET`).

---

## Run on your LAN (network / IP access)

Other devices on the same network reach services via your machine’s LAN IP (not `localhost`).

### Option A — all backend services in Docker (recommended)

1. Generate `infrastructure/.env` (CORS, Kafka, email links):

```bash
npm run network:env
# or: cd infrastructure && ./setup-network-env.sh
```

2. Start everything:

```bash
cd infrastructure
docker compose up -d
```

3. From the repo root, migrate/seed if this is a fresh DB:

```bash
npx prisma migrate deploy
npx prisma db seed
```

4. Frontend (in `../client` or your client folder):

```bash
# client/.env — use your LAN IP from setup-network-env.sh
VITE_API_URL=http://192.168.x.x:3000

npm run dev -- --host
```

Open `http://<your-lan-ip>:5173` on any device on the LAN. API gateway: `http://<your-lan-ip>:3000/health`.

Published ports (dev compose — all bind on `0.0.0.0` on the host):

| Service | Port |
|---------|------|
| API Gateway | 3000 |
| Case Engine | 3003 |
| Audit | 3006 |
| Integration | 3007 |
| Notification | 3008 |
| File | 3009 |
| Chat | 3010 |
| Postgres | 5434 |
| Redis | 6379 |
| Kafka | 9092 |
| MinIO (API / Console) | 9000 / 9001 |

IAM v2 (`IACMS/iam-backend`) runs separately on port `3001`; see [docs/IAM_LOCAL_SETUP.md](docs/IAM_LOCAL_SETUP.md).

The UI only needs the gateway (`3000`). In **production** (`docker-compose.prod.yml`), only the gateway is published on the host.

### Option B — infrastructure in Docker, microservices with `npm start`

1. Start infra only:

```bash
npm run docker:up
```

2. In `services/api-gateway/.env`, add your LAN origin to CORS (comma-separated):

```env
CORS_ORIGIN=http://192.168.x.x:5173,http://localhost:5173
```

3. Start each service in its own terminal (`npm start` or `npm run dev` in `services/*`). Node listens on all interfaces by default.

4. Set `VITE_API_URL=http://192.168.x.x:3000` and run the client with `--host` as above.

### Firewall

Allow inbound TCP on the ports you use (at least `3000` and `5173`).

---

## Troubleshooting

| Problem | Solution |
|---------|----------|
| Docker not starting | Open Docker Desktop, wait for engine to fully start |
| `iacms-postgres` name conflict | `docker rm iacms-postgres` then re-run docker-compose |
| Database auth failed | Check `DATABASE_URL` port is `5434` not `5432` |
| Kafka not connecting | Wait ~30s after starting, Kafka takes time to initialize |
| 401 on API calls | Verify the `Authorization: Bearer <token>` header holds a valid IAM v2 access token for `IACMS_API_IDENTIFIER` |
| CORS error | Set `CORS_ORIGIN` to your frontend URL |

---

## Documentation

Technical documentation lives in `docs/`:

- [docs/IAM_V2_INTEGRATION_PLAN.md](docs/IAM_V2_INTEGRATION_PLAN.md) — IAM v2 migration plan & P0–P7 status
- [docs/IAM_LOCAL_SETUP.md](docs/IAM_LOCAL_SETUP.md) — running IACMS locally against IAM v2
- [docs/DOCUMENTATION.md](docs/DOCUMENTATION.md) — architecture, Kafka event streaming & API reference
- [docs/FMS_API.md](docs/FMS_API.md) — File Management Service API
