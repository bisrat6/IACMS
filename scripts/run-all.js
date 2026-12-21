import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

// Load root .env if present (without overriding explicit shell env vars)
const rootEnvPath = path.join(rootDir, '.env');
if (fs.existsSync(rootEnvPath)) {
  for (const line of fs.readFileSync(rootEnvPath, 'utf8').split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2];
    }
  }
}

const required = ['IAM_ISSUER', 'IACMS_API_IDENTIFIER'];
const missing = required.filter((k) => !process.env[k]);
if (missing.length > 0) {
  throw new Error(
    `[run-all] Missing required IAM v2 settings: ${missing.join(', ')}. See docs/IAM_LOCAL_SETUP.md.`,
  );
}

const commonEnv = {
  ...process.env,
  DATABASE_URL:
    process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5434/iacms?schema=public',
  REDIS_URL: process.env.REDIS_URL || 'redis://localhost:6379',
  KAFKA_BROKERS: process.env.KAFKA_BROKERS || 'localhost:9092',
  STORAGE_PROVIDER: process.env.STORAGE_PROVIDER || 'minio',
  MINIO_ENDPOINT: process.env.MINIO_ENDPOINT || 'localhost',
  MINIO_PORT: process.env.MINIO_PORT || '9000',
  MINIO_ACCESS_KEY: process.env.MINIO_ACCESS_KEY || 'minioadmin',
  MINIO_SECRET_KEY: process.env.MINIO_SECRET_KEY || 'minioadmin',
  MINIO_BUCKET: process.env.MINIO_BUCKET || 'iacms-files',
  MINIO_USE_SSL: process.env.MINIO_USE_SSL || 'false',
  WORKER_MODE: process.env.WORKER_MODE || 'embedded',
  CASE_ENGINE_SERVICE_URL: process.env.CASE_ENGINE_SERVICE_URL || 'http://localhost:3003',
  CASE_SERVICE_URL: process.env.CASE_SERVICE_URL || 'http://localhost:3003',
  WORKFLOW_SERVICE_URL: process.env.WORKFLOW_SERVICE_URL || 'http://localhost:3003',
  REFERRAL_SERVICE_URL: process.env.REFERRAL_SERVICE_URL || 'http://localhost:3003',
  AUDIT_SERVICE_URL: process.env.AUDIT_SERVICE_URL || 'http://localhost:3006',
  INTEGRATION_SERVICE_URL: process.env.INTEGRATION_SERVICE_URL || 'http://localhost:3007',
  NOTIFICATION_SERVICE_URL: process.env.NOTIFICATION_SERVICE_URL || 'http://localhost:3008',
  FILE_SERVICE_URL: process.env.FILE_SERVICE_URL || 'http://localhost:3009',
  CHAT_SERVICE_URL: process.env.CHAT_SERVICE_URL || 'http://localhost:3010',
};

const services = [
  { name: 'case-engine-service', dir: 'services/case-engine-service', port: 3003 },
  { name: 'audit-service', dir: 'services/audit-service', port: 3006 },
  { name: 'integration-service', dir: 'services/integration-service', port: 3007 },
  { name: 'notification-service', dir: 'services/notification-service', port: 3008 },
  { name: 'file-service', dir: 'services/file-service', port: 3009 },
  { name: 'chat-service', dir: 'services/chat-service', port: 3010 },
  { name: 'api-gateway', dir: 'services/api-gateway', port: 3000 },
];

const children = [];

for (const svc of services) {
  const svcPath = path.join(rootDir, svc.dir);
  const child = spawn('node', ['src/server.js'], {
    cwd: svcPath,
    env: { ...commonEnv, PORT: String(svc.port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout.on('data', (d) => {
    process.stdout.write(`[${svc.name}] ${d}`);
  });

  child.stderr.on('data', (d) => {
    process.stderr.write(`[${svc.name} ERR] ${d}`);
  });

  child.on('exit', (code, sig) => {
    console.log(`[${svc.name}] exited with code ${code} signal ${sig}`);
  });

  children.push(child);
  console.log(`Started ${svc.name} on :${svc.port} (PID ${child.pid})`);
}

function shutdown() {
  console.log('Shutting down all microservices...');
  children.forEach((c) => c.kill('SIGTERM'));
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
