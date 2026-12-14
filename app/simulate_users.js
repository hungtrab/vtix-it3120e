#!/usr/bin/env node
'use strict';

/**
 * VTix Live HTTP Multi-User Flash-Sale Simulator (Zero Dependencies).
 * Fires real concurrent HTTP requests against a running VTix public server
 * (localhost:3000 or deployed Oracle Cloud / GCP HTTPS URL).
 *
 * Examples:
 *   node app/simulate_users.js --users 500 --event EVT-STADIUM
 *   node app/simulate_users.js --users 200 --event EVT-REAL-QR --hold-only --delay 25
 *   node app/simulate_users.js --url https://vtix.example.com --users 1000 --concurrency 80
 */

const { performance } = require('node:perf_hooks');

function parseArgs() {
  const args = process.argv.slice(2);
  const val = (flag, def) => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
  };
  return {
    url: val('--url', 'http://localhost:3000').replace(/\/$/, ''),
    eventId: val('--event', 'EVT-STADIUM'),
    zoneId: val('--zone', ''),
    users: Number(val('--users', 300)),
    concurrency: Number(val('--concurrency', 50)),
    delayMs: Number(val('--delay', 0)),
    holdOnly: args.includes('--hold-only'),
    help: args.includes('--help') || args.includes('-h'),
  };
}

function sleep(ms) {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

function pct(sorted, p) {
  if (!sorted.length) return 0;
  return Number(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))].toFixed(2));
}

async function httpJson(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

async function main() {
  const cfg = parseArgs();
  if (cfg.help) {
    console.log(
      'Usage: node app/simulate_users.js [options]\n' +
        '  --url <baseUrl>        Target public server (default: http://localhost:3000)\n' +
        '  --event <eventId>      Event ID (default: EVT-STADIUM; also EVT-REAL-QR, EVT-THEATER, EVT-TECH)\n' +
        '  --zone <zoneId>        Optional specific zone ID (default: all zones of event)\n' +
        '  --users <N>            Number of virtual users (default: 300)\n' +
        '  --concurrency <C>      Max simultaneous in-flight users (default: 50)\n' +
        '  --delay <ms>           Delay per user start for visual seat-map animation (default: 0)\n' +
        '  --hold-only            Stop after holding seats (leaves seats yellow HELD on UI)\n'
    );
    return;
  }

  // 1. Fetch live event & zone layout
  const init = await httpJson(`${cfg.url}/api/events/${encodeURIComponent(cfg.eventId)}/availability`);
  if (!init.ok) {
    console.error(`Failed to reach ${cfg.url} for event ${cfg.eventId}:`, init.status, init.data);
    process.exit(1);
  }

  const zones = cfg.zoneId
    ? init.data.zones.filter((z) => z.zoneId === cfg.zoneId)
    : init.data.zones;
  if (!zones.length) {
    console.error(`No matching zones found for event ${cfg.eventId}`);
    process.exit(1);
  }

  // Build candidate target list (seated seats + standing zones)
  const targets = [];
  for (const z of zones) {
    if (z.kind === 'Seated') {
      for (const s of z.seats) {
        if (s.status === 'FREE') targets.push({ zoneId: z.zoneId, kind: 'Seated', seatId: s.id });
      }
    } else if (z.available > 0) {
      targets.push({ zoneId: z.zoneId, kind: 'Standing', seatId: null });
    }
  }

  if (!targets.length) {
    console.log(`Event ${cfg.eventId} has 0 free seats left (already sold out / held).`);
    return;
  }

  console.log(
    `==> Launching ${cfg.users} virtual users (concurrency=${cfg.concurrency}, mode=${cfg.holdOnly ? 'HOLD_ONLY' : 'HOLD+PAY'})\n` +
      `    Target: ${cfg.url} · Event: ${cfg.eventId} · Free targets: ${targets.length}`
  );

  const runId = Date.now().toString(36);
  const latencies = [];
  const stats = {
    holdWins: 0,
    paidConfirmed: 0,
    conflicts: 0,
    rejectedOther: 0,
    httpErrors: 0,
    totalRequests: 0,
  };

  let cursor = 0;
  const tStart = performance.now();

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= cfg.users) break;
      if (cfg.delayMs > 0) await sleep(cfg.delayMs);

      const userId = `bot-${runId}-${idx + 1}@sim.vtix`;
      const target = targets[idx % targets.length];
      const uStart = performance.now();

      try {
        // Step 1: Enter Waiting Room (UC06)
        stats.totalRequests++;
        const qRes = await httpJson(`${cfg.url}/api/queue/enter`, {
          method: 'POST',
          body: JSON.stringify({ eventId: cfg.eventId, userId, captchaToken: 'sim-ok', autoAdmit: true }),
        });
        if (!qRes.ok || !qRes.data.token) {
          stats.rejectedOther++;
          continue;
        }

        // Step 2: Race to hold seat / standing slot (UC07)
        stats.totalRequests++;
        const holdBody =
          target.kind === 'Seated'
            ? {
                eventId: cfg.eventId,
                zoneId: target.zoneId,
                userId,
                seatIds: [target.seatId],
                admissionToken: qRes.data.token,
                requireToken: true,
              }
            : {
                eventId: cfg.eventId,
                zoneId: target.zoneId,
                userId,
                quantity: 1,
                admissionToken: qRes.data.token,
                requireToken: true,
              };

        const hRes = await httpJson(`${cfg.url}/api/sales/hold`, {
          method: 'POST',
          body: JSON.stringify(holdBody),
        });

        if (hRes.status === 409 || hRes.data?.error === 'SEAT_CONFLICT' || hRes.data?.error === 'INSUFFICIENT_CAPACITY') {
          stats.conflicts++;
          continue;
        }
        if (!hRes.ok) {
          stats.rejectedOther++;
          continue;
        }
        stats.holdWins++;

        // Step 3: Optionally pay via fake webhook (UC08)
        if (!cfg.holdOnly) {
          const order = hRes.data.order;
          stats.totalRequests++;
          const pRes = await httpJson(`${cfg.url}/api/payments/start`, {
            method: 'POST',
            body: JSON.stringify({ orderId: order.id, userId, gateway: 'fake' }),
          });
          if (pRes.ok) {
            stats.totalRequests++;
            const wRes = await httpJson(`${cfg.url}/api/webhooks/fake`, {
              method: 'POST',
              body: JSON.stringify({
                orderId: order.id,
                gatewayTxnId: `SIM-${runId}-${order.id}`,
                amountVnd: order.totalAmount,
              }),
            });
            if (wRes.ok && wRes.data?.outcome === 'CONFIRMED_AND_ISSUED') {
              stats.paidConfirmed++;
            }
          }
        }
      } catch {
        stats.httpErrors++;
      } finally {
        latencies.push(performance.now() - uStart);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(cfg.concurrency, cfg.users) }, () => worker()));
  const elapsedSec = (performance.now() - tStart) / 1000;
  latencies.sort((a, b) => a - b);

  // Verify live zone counts after storm
  const after = await httpJson(`${cfg.url}/api/events/${encodeURIComponent(cfg.eventId)}/availability`);
  const afterZones = cfg.zoneId
    ? after.data.zones.filter((z) => z.zoneId === cfg.zoneId)
    : after.data.zones;
  let oversellDetected = false;
  console.log('\n=== VTix Live HTTP User Simulation Summary ===');
  console.log(
    `users=${cfg.users} requests=${stats.totalRequests} elapsed=${elapsedSec.toFixed(2)}s ` +
      `throughput=${(stats.totalRequests / Math.max(elapsedSec, 0.001)).toFixed(0)} req/s`
  );
  console.log(
    `holdWins=${stats.holdWins} paidConfirmed=${stats.paidConfirmed} conflicts=${stats.conflicts} ` +
      `otherRejected=${stats.rejectedOther} httpErrors=${stats.httpErrors}`
  );
  console.log(
    `userLatency: p50=${pct(latencies, 50)}ms p95=${pct(latencies, 95)}ms max=${pct(latencies, 100)}ms`
  );
  console.log('\nZone state after simulation:');
  for (const z of afterZones) {
    if (z.sold + z.held > z.capacity) oversellDetected = true;
    console.log(
      `  - ${z.zoneId} (${z.kind}, ${z.servedBy}): sold=${z.sold} held=${z.held} free=${z.available} / cap=${z.capacity}`
    );
  }
  console.log(`\nOversell check: ${oversellDetected ? 'FAIL (OVERSELL!)' : 'PASS (0 oversell)'}`);
  if (oversellDetected) process.exit(1);
}

main();
