'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Auto-load app/.env (zero dependencies, never overrides shell env vars)
const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const { createVTixApp } = require('./app-factory');
const { createPublicServer } = require('./server-public');
const { createInternalServer } = require('./server-internal');

const PUBLIC_PORT = Number(process.env.VTIX_PUBLIC_PORT || 3000);
const INTERNAL_PORT = Number(process.env.VTIX_INTERNAL_PORT || 3001);
const HOST = process.env.VTIX_HOST || '0.0.0.0';
const DB_PATH = process.env.VTIX_DB_PATH || path.join(__dirname, '..', 'data', 'vtix.db');

const app = createVTixApp({
  dbPath: DB_PATH,
  seed: true,
  defaultGateway: process.env.VTIX_PAYMENT_GATEWAY || 'vietqr_sepay',
});

const publicServer = createPublicServer(app);
const internalServer = createInternalServer(app);

// Background Outbox & Reconciler tick (every 15s)
const timer = setInterval(() => {
  app.services.sales.expireStaleHolds();
  app.bus.dispatchPendingOutbox().catch((e) => console.error('[Outbox]', e));
}, 15_000);
timer.unref();

publicServer.listen(PUBLIC_PORT, HOST, () => {
  console.log(`[VTix PUBLIC   Customer Web] http://${HOST}:${PUBLIC_PORT}  (Ticketbox-style UI + Webhooks)`);
});

internalServer.listen(INTERNAL_PORT, HOST, () => {
  console.log(`[VTix INTERNAL Gate Ops Web] http://${HOST}:${INTERNAL_PORT}  (Staff-Only Camera QR Scanner)`);
  console.log(`[VTix Storage] SQLite WAL at ${DB_PATH}`);
});

function shutdown() {
  clearInterval(timer);
  publicServer.close();
  internalServer.close();
  app.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
