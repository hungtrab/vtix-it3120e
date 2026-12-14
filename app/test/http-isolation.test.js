'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createVTixApp } = require('../src/app-factory');
const { createPublicServer } = require('../src/server-public');
const { createInternalServer } = require('../src/server-internal');

test('HTTP Isolation: Public server (:3000) never exposes internal gate APIs; Internal server (:3001) enforces Staff Key', async () => {
  const app = createVTixApp({ dbPath: ':memory:', seed: true, defaultGateway: 'vietqr_sepay' });
  const pubSrv = createPublicServer(app);
  const intSrv = createInternalServer(app, { staffKey: 'secret-staff-key' });

  await new Promise((r) => pubSrv.listen(0, '127.0.0.1', r));
  await new Promise((r) => intSrv.listen(0, '127.0.0.1', r));

  const pubBase = `http://127.0.0.1:${pubSrv.address().port}`;
  const intBase = `http://127.0.0.1:${intSrv.address().port}`;

  try {
    // 1. Public server serves Ticketbox UI & events
    const evRes = await fetch(`${pubBase}/api/events`);
    assert.equal(evRes.status, 200);
    const evJson = await evRes.json();
    assert.ok(evJson.events.length >= 2);

    // 2. Public server MUST NOT expose internal gate endpoints (404)
    const leak = await fetch(`${pubBase}/internal/gate/snapshot?eventId=EVT-REAL-QR`);
    assert.equal(leak.status, 404);

    // 3. Internal server rejects requests without X-Staff-Key (401)
    const unauth = await fetch(`${intBase}/internal/gate/snapshot?eventId=EVT-REAL-QR`);
    assert.equal(unauth.status, 401);

    // 4. Full End-to-End Flow: Hold -> Real VietQR -> SePay Webhook -> Internal Gate Scan!
    const holdRes = await fetch(`${pubBase}/api/sales/hold`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventId: 'EVT-REAL-QR', zoneId: 'Z-VIP-A', userId: '0901000001', seatIds: ['VA-A1'] }),
    });
    assert.equal(holdRes.status, 201);
    const { order } = await holdRes.json();

    const payRes = await fetch(`${pubBase}/api/payments/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: order.id, userId: '0901000001', gateway: 'vietqr_sepay' }),
    });
    assert.equal(payRes.status, 200);
    const { paymentSession } = await payRes.json();
    assert.ok(paymentSession.qrImageUrl.includes('img.vietqr.io'));

    // Simulate SePay incoming real bank transfer webhook
    const whRes = await fetch(`${pubBase}/api/webhooks/sepay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Apikey vtix-sepay-dev-key' },
      body: JSON.stringify({
        id: 5001,
        transferType: 'in',
        transferAmount: 2000,
        content: `VCB ${paymentSession.transferContent}`,
        referenceCode: 'FT-REAL-001',
      }),
    });
    assert.equal(whRes.status, 200);
    const whJson = await whRes.json();
    assert.equal(whJson.outcome, 'CONFIRMED_AND_ISSUED');
    const ticketQr = whJson.tickets[0].signedPayload;

    // Staff scans customer QR on isolated Internal Gate Server!
    const scanRes = await fetch(`${intBase}/internal/gate/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Staff-Key': 'secret-staff-key' },
      body: JSON.stringify({ qrPayload: ticketQr, gateId: 'GATE-A', eventId: 'EVT-REAL-QR' }),
    });
    assert.equal(scanRes.status, 200);
    const scanJson = await scanRes.json();
    assert.equal(scanJson.admit, true);
    assert.equal(scanJson.code, 'ADMIT_ONLINE');

    // Second scan of same QR rejected!
    const scan2 = await (
      await fetch(`${intBase}/internal/gate/scan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Staff-Key': 'secret-staff-key' },
        body: JSON.stringify({ qrPayload: ticketQr, gateId: 'GATE-A', eventId: 'EVT-REAL-QR' }),
      })
    ).json();
    assert.equal(scan2.admit, false);
    assert.equal(scan2.code, 'ALREADY_SCANNED');

    // 5. UC15 Email + Password (Argon2id) Login & Registration + Session Cookie + Logout
    // 5a. Sample seeded account alice@gmail.com / 123456 verifies via Argon2id
    const badLogin = await fetch(`${pubBase}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'alice@gmail.com', password: 'wrongpassword' }),
    });
    assert.equal(badLogin.status, 401);

    const sampleLogin = await fetch(`${pubBase}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'alice@gmail.com', password: '123456' }),
    });
    assert.equal(sampleLogin.status, 200);
    const sampleJson = await sampleLogin.json();
    assert.equal(sampleJson.user.email, 'alice@gmail.com');
    const aliceCookie = sampleLogin.headers.get('set-cookie').split(';')[0];

    // 5a-ii. UC09 & UC10 HTTP routes: My Tickets (self 200, cross-user 403) + Transfer & Accept to bob@gmail.com
    const myTktRes = await fetch(`${pubBase}/api/users/alice@gmail.com/tickets`, { headers: { Cookie: aliceCookie } });
    assert.equal(myTktRes.status, 200);
    const idorRes = await fetch(`${pubBase}/api/users/bob@gmail.com/tickets`, { headers: { Cookie: aliceCookie } });
    assert.equal(idorRes.status, 403);

    // Hold, pay, and transfer a ticket via public HTTP routes as alice -> bob
    const h2 = await (
      await fetch(`${pubBase}/api/sales/hold`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({ eventId: 'EVT-REAL-QR', zoneId: 'Z-VIP-A', seatIds: ['VA-A2'] }),
      })
    ).json();
    const p2 = await (
      await fetch(`${pubBase}/api/payments/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({ orderId: h2.order.id, gateway: 'vietqr_sepay' }),
      })
    ).json();
    const w2 = await (
      await fetch(`${pubBase}/api/webhooks/sepay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Apikey vtix-sepay-dev-key' },
        body: JSON.stringify({ id: 5002, transferType: 'in', transferAmount: 2000, content: `VCB ${p2.paymentSession.transferContent}` }),
      })
    ).json();
    const aliceTicketId = w2.tickets[0].id;
    const trfRes = await fetch(`${pubBase}/api/tickets/${encodeURIComponent(aliceTicketId)}/transfer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({ recipientPhone: 'bob@gmail.com' }),
    });
    assert.equal(trfRes.status, 201);
    const { transfer } = await trfRes.json();
    const accRes = await fetch(`${pubBase}/api/transfers/${encodeURIComponent(transfer.id)}/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({ recipientUserId: 'bob@gmail.com' }),
    });
    assert.equal(accRes.status, 200);
    const accJson = await accRes.json();
    assert.equal(accJson.newTicket.ownerId, 'bob@gmail.com');
    assert.equal(accJson.newTicket.qrVersion, 2);

    // 5b. New Gmail registration hashes password with Argon2id & triggers Purelymail welcome mailer
    const regRes = await fetch(`${pubBase}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'newfan@gmail.com', password: '123456', fullName: 'Lê Hoàng Nam' }),
    });
    assert.equal(regRes.status, 201);
    const storedUser = app.repo.getUserByEmail('newfan@gmail.com');
    assert.ok(storedUser.passwordHash.startsWith('$argon2id$'));
    assert.ok(app.mailer.sentLog.some((m) => m.to === 'newfan@gmail.com'));

    const cookie = regRes.headers.get('set-cookie').split(';')[0];
    const meJson = await (await fetch(`${pubBase}/api/auth/me`, { headers: { Cookie: cookie } })).json();
    assert.equal(meJson.authenticated, true);
    assert.equal(meJson.user.fullName, 'Lê Hoàng Nam');

    await fetch(`${pubBase}/api/auth/logout`, { method: 'POST', headers: { Cookie: cookie } });
    const afterOut = await (await fetch(`${pubBase}/api/auth/me`, { headers: { Cookie: cookie } })).json();
    assert.equal(afterOut.authenticated, false);

    // 6. Rate Limit Defense-in-Depth: Auth IP bucket returns 429 + Retry-After against Argon2id DoS
    let got429 = false;
    let retryAfter = null;
    for (let i = 0; i < 12; i++) {
      const r = await fetch(`${pubBase}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.99' },
        body: JSON.stringify({ email: 'alice@gmail.com', password: 'wrong' }),
      });
      if (r.status === 429) {
        got429 = true;
        retryAfter = r.headers.get('retry-after');
        break;
      }
    }
    assert.equal(got429, true);
    assert.ok(Number(retryAfter) >= 1);

    // 7. Payment webhook is NEVER throttled by auth/sales rate limiters
    for (let i = 0; i < 15; i++) {
      const w = await fetch(`${pubBase}/api/webhooks/sepay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.99', Authorization: 'Apikey vtix-sepay-dev-key' },
        body: JSON.stringify({ id: 7000 + i, transferType: 'in', transferAmount: 2000, content: 'VTIX ORDUNKNOWN' }),
      });
      assert.notEqual(w.status, 429);
    }

    // 8. Strict RBAC on Internal Server (:3001): Customer -> 403; GateStaff -> 403 on Organizer/Ops; Organizer creates live event
    const custDenied = await fetch(`${intBase}/internal/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'alice@gmail.com', password: '123456', expectedRole: 'GateStaff' }),
    });
    assert.equal(custDenied.status, 403);

    const gateLogin = await fetch(`${intBase}/internal/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'gate1@vtix.vn', password: '123456', expectedRole: 'GateStaff' }),
    });
    assert.equal(gateLogin.status, 200);
    const gateCookie = gateLogin.headers.get('set-cookie').split(';')[0];

    // GateStaff can access /internal/gate/events, but is DENIED (403) on /internal/org/overview and /internal/ops/pu/kill
    assert.equal((await fetch(`${intBase}/internal/gate/events`, { headers: { Cookie: gateCookie } })).status, 200);
    assert.equal((await fetch(`${intBase}/internal/org/overview`, { headers: { Cookie: gateCookie } })).status, 403);
    assert.equal(
      (
        await fetch(`${intBase}/internal/ops/pu/kill`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: gateCookie },
          body: JSON.stringify({ puId: 'PU-1' }),
        })
      ).status,
      403
    );

    // Organizer logs in -> creates new event -> immediately visible on Public :3000!
    const orgLogin = await fetch(`${intBase}/internal/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'org@vtix.vn', password: '123456', expectedRole: 'Organizer' }),
    });
    assert.equal(orgLogin.status, 200);
    const orgCookie = orgLogin.headers.get('set-cookie').split(';')[0];

    const created = await fetch(`${intBase}/internal/org/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: orgCookie },
      body: JSON.stringify({ title: 'Indie Night RBAC Test', venueName: 'Hanoi Opera', seatedPrice: 3000, standingCap: 10 }),
    });
    assert.equal(created.status, 201);
    const { event: newEv } = await created.json();
    const pubList = await (await fetch(`${pubBase}/api/events`)).json();
    assert.ok(pubList.events.some((e) => e.id === newEv.id));
  } finally {
    pubSrv.close();
    intSrv.close();
    app.close();
  }
});
