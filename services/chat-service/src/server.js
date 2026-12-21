import express from 'express';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { errorHandler } from '../../../shared/middleware/errorHandler.js';
import Logger from '../../../shared/common/logger.js';
import { iamServiceAuth } from '../../../shared/iam/service.js';
import { peopleInResponses, PERSON_FIELDS } from '../../../shared/iam/people.js';
import prisma from './config/database.js';
import { redis } from './config/redis.js';

// Route imports
import conversationRoutes from './modules/conversations/conversation.routes.js';
import messageRoutes from './modules/messages/message.routes.js';
import participantRoutes from './modules/participants/participant.routes.js';

import { initWebSocketServer } from './websocket/ws.server.js';
import { getBulkPresence } from './websocket/presence.js';
import { getStats } from './websocket/connection.registry.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '..', '.env') });

process.on('unhandledRejection', (reason) => {
  console.warn('[chat-service] Unhandled rejection (non-fatal):', reason?.message || reason);
});

const app = express();
const PORT = process.env.PORT || 3010;
const logger = new Logger('chat-service');

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Health endpoints (before auth middleware — must be publicly reachable)
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'chat-service',
    timestamp: new Date().toISOString(),
    websocket: getStats(),
  });
});

app.get('/health/live', (req, res) => {
  res.json({ status: 'alive' });
});

app.get('/health/ready', async (req, res) => {
  const checks = { database: 'ok', redis: 'ok' };
  let healthy = true;
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch (err) {
    healthy = false;
    checks.database = 'error';
    logger.warn('Readiness check failed: database', { error: err?.message });
  }
  try {
    const pong = await Promise.race([
      redis.ping(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 2000)),
    ]);
    if (pong !== 'PONG') throw new Error(`Unexpected PING reply: ${pong}`);
  } catch (err) {
    healthy = false;
    checks.redis = 'error';
    logger.warn('Readiness check failed: redis', { error: err?.message });
  }
  res.status(healthy ? 200 : 503).json({ status: healthy ? 'ready' : 'not_ready', checks });
});

// Every request carries an IAM access token for the IACMS API; identity comes from the verified token only.
app.use(iamServiceAuth({ prisma }));
// People (sender, participants' user, …) come from the IACMS directory, filled into every JSON response.
app.use(peopleInResponses(prisma, { fields: { ...PERSON_FIELDS, userId: 'user' } }));

// ── Routes ──────────────────────────────────────────────────────────────
app.use('/conversations', conversationRoutes);
app.use('/conversations/:id/messages', messageRoutes);
app.use('/conversations/:id/participants', participantRoutes);

// Presence endpoint — get online status for a list of user IDs
app.post('/presence', async (req, res, next) => {
  try {
    const { userIds } = req.body;
    if (!Array.isArray(userIds)) {
      return res.status(400).json({ error: 'userIds array required' });
    }
    const presenceMap = await getBulkPresence(userIds);
    const result = {};
    for (const [id, online] of presenceMap) {
      result[id] = online ? 'ONLINE' : 'OFFLINE';
    }
    res.json({ presence: result });
  } catch (error) {
    next(error);
  }
});

// Global error handler
app.use(errorHandler);

let server;
if (process.env.NODE_ENV !== 'test') {
  server = app.listen(PORT, () => {
    console.log(`[chat-service] REST API running on port ${PORT}`);
  });

  // Initialize WebSocket server on the same HTTP server
  initWebSocketServer(server);
}

export { server };
export default app;
