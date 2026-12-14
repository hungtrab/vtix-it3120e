'use strict';

/**
 * VTix Flash-Sale Load Test Benchmark.
 * Default: 2,000 virtual users racing for 100 seats (50 seated SVIP + 50 seated CAT1).
 * Prints: sold, oversell=0, paidWithoutTicket=0, p50/p95 latency, SQLite DB file size!
 */

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { createVTixApp } = require('./src/app-factory');

function parseArgs() {
  const args = process.argv.slice(2);
  const get = (flag, fallback) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] ? Number(args[idx + 1]) : fallback;
  };
  return {
    users: get('--users', 2000),
    seats: get('--seats', 100),
  };
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(3));
}

async function run() {
  const { users, seats } = parseArgs();
  const dbPath = path.join(__dirname, 'data', 'load_test_tmp.db');
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(dbPath + suffix)) fs.unlinkSync(dbPath + suffix);
  }

  const app = createVTixApp({ dbPath, seed: true, defaultGateway: 'fake' });
  const eventId = 'EVT-STADIUM';

  // Collect first `seats` seated IDs across Z-SVIP-A (50) and Z-CAT1-B (50)
  const avail = app.grid.getEventAvailability(eventId);
  const pool = [];
  for (const z of avail) {
    if (z.kind === 'Seated') {
      for (const s of z.seats) {
        if (pool.length < seats) pool.push({ zoneId: z.zoneId, seatId: s.id });
      }
    }
  }

  const t0 = performance.now();

  // Phase 1: All N virtual users enter pre-queue & get shuffled fairly (C01)
  for (let i = 1; i <= users; i++) {
    app.services.waitingRoom.enter(eventId, `vu-${i}`);
  }
  app.services.waitingRoom.openSaleAndShuffle(eventId, 2026);
  const admitted = app.services.waitingRoom.admitBatch(eventId, users);

  // Phase 2: All N virtual users race concurrently for the M seats + pay!
  const latencies = [];
  let holdWins = 0;
  let holdConflicts = 0;
  let paidCount = 0;
  let autoRefunded = 0;

  await Promise.all(
    admitted.map(async (entry, idx) => {
      const target = pool[idx % pool.length];
      const start = performance.now();
      try {
        const { order } = app.services.sales.holdSeats({
          eventId,
          zoneId: target.zoneId,
          userId: entry.userId,
          seatIds: [target.seatId],
          admissionToken: entry.token,
          requireToken: true,
        });
        holdWins++;
        app.services.payment.startQrPayment({ orderId: order.id, userId: entry.userId });
        const wh = app.services.payment.handleWebhook({
          body: { orderId: order.id, gatewayTxnId: `LT-${order.id}`, amountVnd: order.totalAmount },
        });
        if (wh.outcome === 'CONFIRMED_AND_ISSUED') paidCount++;
        else if (wh.outcome.includes('REFUND')) autoRefunded++;
      } catch (err) {
        if (err.code === 'SEAT_CONFLICT') holdConflicts++;
      } finally {
        latencies.push(performance.now() - start);
      }
    })
  );

  await app.bus.dispatchPendingOutbox();
  const elapsedMs = performance.now() - t0;
  latencies.sort((a, b) => a - b);

  // Integrity verification directly from SQLite DB
  const tickets = app.repo.listEventTickets(eventId);
  const uniqueSeats = new Set(tickets.map((t) => t.seatId));
  const oversell = tickets.length - uniqueSeats.size;
  const paidWithoutTicket = Math.max(0, paidCount - tickets.length);
  const stats = app.repo.getStorageStats();

  console.log('=== VTix Flash-Sale Load Test Summary ===');
  console.log(`users=${users} targetSeats=${pool.length} elapsedMs=${elapsedMs.toFixed(1)}`);
  console.log(`holdWins=${holdWins} holdConflicts=${holdConflicts} autoRefunded=${autoRefunded}`);
  console.log(
    `sold=${tickets.length} oversell=${oversell} paidWithoutTicket=${paidWithoutTicket} ` +
      `p50Ms=${percentile(latencies, 50)} p95Ms=${percentile(latencies, 95)} dbKB=${stats.kb}`
  );

  app.close();
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(dbPath + suffix)) fs.unlinkSync(dbPath + suffix);
  }

  if (tickets.length !== pool.length || oversell !== 0 || paidWithoutTicket !== 0) {
    process.exit(1);
  }
}

run();
