import express from 'express';
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorHandler } from '../../../shared/middleware/errorHandler.js';
import notificationRoutes from './routes/notification.routes.js';
import Logger from '../../../shared/common/logger.js';
import { setupSwagger } from '../../../shared/swagger.js';
import { iamServiceAuth } from '../../../shared/iam/service.js';
import EventBus, { TOPICS } from '../../../shared/utils/eventBus.js';
import {
  handleCaseCreated,
  handleCaseAssigned,
  handleCaseTransitioned,
  handleReferralCreated,
  handleReferralAccepted,
  handleReferralRejected,
} from './consumers/case-notification.consumer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '..', '..', '..', '.env') });
dotenv.config();

// Prevent KafkaJS retry overflows or other async errors from killing the process
process.on('unhandledRejection', (reason) => {
  console.warn('[notification-service] Unhandled rejection (non-fatal):', reason?.message || reason);
});

const app = express();
const PORT = process.env.PORT || 3008;
const logger = new Logger('notification-service');

app.use(express.json());

// Setup Swagger OpenAPI Documentation
setupSwagger(app, 'Notification Service', PORT);

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'notification-service', timestamp: new Date().toISOString() });
});

// Every request carries an IAM access token for the IACMS API (people via the gateway, IACMS services and workers
// with the backend machine client's token). Identity headers are written from the verified token only.
// No database here: no department lookup.
app.use(iamServiceAuth());

// ── Kafka event subscriptions ─────────────────────────────────────────────────
const eventBus = new EventBus(process.env.KAFKA_BROKERS || 'localhost:9092', 'notification-service');

async function registerSubscriptions() {
  // IMPORTANT:
  // KafkaJS requires all topic subscriptions to be registered BEFORE consumer.run() starts.
  // So we register all subscriptions synchronously (same tick) and then await them together.
  const subscriptions = [
    // Account e-mails (welcome, password, verification, agency approval) are sent by IAM, not IACMS.

    // Case / workflow / referral events
    eventBus.subscribe(TOPICS.CASE_CREATED, handleCaseCreated),
    eventBus.subscribe(TOPICS.CASE_ASSIGNED, handleCaseAssigned),
    eventBus.subscribe(TOPICS.CASE_UPDATED, (data) => {
      logger.info('Case update event received', { caseId: data?.id || data?.caseId });
    }),
    eventBus.subscribe(TOPICS.CASE_TRANSITIONED, handleCaseTransitioned),
    eventBus.subscribe(TOPICS.REFERRAL_CREATED, handleReferralCreated),
    eventBus.subscribe(TOPICS.REFERRAL_ACCEPTED, handleReferralAccepted),
    eventBus.subscribe(TOPICS.REFERRAL_REJECTED, handleReferralRejected),
  ];

  await Promise.all(subscriptions);
}

registerSubscriptions().catch(err =>
  logger.warn('Kafka subscriptions failed to initialize — service will still handle HTTP requests', { error: err.message })
);

// Log when the Kafka consumer becomes active (helps debug missed emails after Kafka starts late)
setInterval(() => {
  if (eventBus.consumerConnected) return;
  logger.warn('Kafka consumer not connected — notification emails will not be sent until Kafka is reachable');
}, 60_000).unref();

app.use('/notifications', notificationRoutes);
app.use('/internal/notifications', notificationRoutes);

app.use(errorHandler);

app.listen(PORT, () => {
  logger.info(`Notification Service running on port ${PORT}`);
});

export default app;
