import { baseEnv, loadConfig, port } from '@winfield/shared';
import { createDb, createPool, verifyPoolRole } from '@winfield/shared/db';
import { z } from 'zod';
import { createHealthServer } from './health.js';
import { generatePendingSchedules } from './jobs/schedule.js';

const config = loadConfig(
  baseEnv.extend({ WORKER_HEALTH_PORT: port(4200), DATABASE_URL_ENGINE: z.string().min(1) }),
);
const pool = createPool('app_engine', { env: { DATABASE_URL_ENGINE: config.DATABASE_URL_ENGINE }, max: 4 });
await verifyPoolRole(pool, 'app_engine'); // never runs as the migration owner
const db = createDb(pool);

const server = createHealthServer();
server.listen(config.WORKER_HEALTH_PORT, '0.0.0.0', () =>
  console.log(`worker health on :${config.WORKER_HEALTH_PORT}`),
);

// Scheduler tick. M6 moves recurring work to BullMQ; schedule generation is idempotent either way.
const TICK_MS = 30_000;
let running = false;
const tick = async () => {
  if (running) return;
  running = true;
  try {
    await generatePendingSchedules(db, (m) => console.log(m));
  } catch (e) {
    console.error(`scheduler tick failed: ${(e as Error).message}`);
  } finally {
    running = false;
  }
};
void tick();
const timer = setInterval(() => void tick(), TICK_MS);

const shutdown = () => {
  clearInterval(timer);
  server.close(() => void pool.end().then(() => process.exit(0)));
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
