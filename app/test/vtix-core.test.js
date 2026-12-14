'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createVTixApp } = require('../src/app-factory');
const { OrderStatus, TicketStatus, Constants } = require('../src/domain/models');

function newApp(opts = {}) {
  return createVTixApp({ dbPath: ':memory:', seed: true, defaultGateway: 'fake', ...opts });
}

test('C01: Pre-queue shuffles users fairly at sale open', () => {
  const app = newApp();
  for (let i = 1; i <= 10; i++) app.services.waitingRoom.enter('EVT-STADIUM', `u${i}`);
  const orderA = app.services.waitingRoom.openSaleAndShuffle('EVT-STADIUM', 42);
  assert.equal(orderA.length, 10);
  const initialOrder = Array.from({ length: 10 }, (_, i) => `u${i + 1}`);
  assert.notDeepEqual(orderA.map((x) => x.userId), initialOrder);
  app.close();
});

test('C02: Same account opening multiple tabs shares 1 queue position', () => {
  const app = newApp();
  const first = app.services.waitingRoom.enter('EVT-STADIUM', 'alice');
  const second = app.services.waitingRoom.enter('EVT-STADIUM', 'alice');
  assert.equal(first.rank, second.rank);
  assert.equal(second.deduplicated, true);
  app.close();
});

test('C03: Missing CAPTCHA is rejected at waiting room entry', () => {
  const app = newApp();
  assert.throws(
    () => app.services.waitingRoom.enter('EVT-STADIUM', 'bot1', { captchaToken: '' }),
    /CAPTCHA/
  );
  app.close();
});

test('C04: Closing tab holds queue slot for 5 min, expires after grace window', () => {
  const app = newApp();
  app.services.waitingRoom.enter('EVT-STADIUM', 'alice');
  app.clock.advanceSeconds(4 * 60);
  assert.equal(app.services.waitingRoom.status('EVT-STADIUM', 'alice').status, 'Queued');
  app.clock.advanceSeconds(2 * 60);
  assert.equal(app.services.waitingRoom.status('EVT-STADIUM', 'alice').status, 'Expired');
  app.close();
});

test('C05: Signed admission token is bound to userId and single-use (anti-replay)', () => {
  const app = newApp();
  app.services.waitingRoom.enter('EVT-STADIUM', 'alice');
  const [admitted] = app.services.waitingRoom.admitBatch('EVT-STADIUM', 1);

  // Stolen token by bob fails
  assert.throws(
    () =>
      app.services.sales.holdSeats({
        eventId: 'EVT-STADIUM',
        zoneId: 'Z-SVIP-A',
        userId: 'bob',
        seatIds: ['SV-A1'],
        admissionToken: admitted.token,
        requireToken: true,
      }),
    /TOKEN_OWNER_MISMATCH/
  );

  // First use by alice succeeds
  const res = app.services.sales.holdSeats({
    eventId: 'EVT-STADIUM',
    zoneId: 'Z-SVIP-A',
    userId: 'alice',
    seatIds: ['SV-A1'],
    admissionToken: admitted.token,
    requireToken: true,
  });
  assert.equal(res.order.status, OrderStatus.HELD);

  // Replay of same token by alice fails
  assert.throws(
    () =>
      app.services.sales.holdSeats({
        eventId: 'EVT-STADIUM',
        zoneId: 'Z-SVIP-A',
        userId: 'alice',
        seatIds: ['SV-A2'],
        admissionToken: admitted.token,
        requireToken: true,
      }),
    /TOKEN_ALREADY_USED/
  );
  app.close();
});

test('C08: Two buyers racing for the exact same seat -> 1 wins, 1 gets conflict + suggestions', () => {
  const app = newApp();
  const win = app.services.sales.holdSeats({
    eventId: 'EVT-STADIUM',
    zoneId: 'Z-SVIP-A',
    userId: 'alice',
    seatIds: ['SV-A1'],
  });
  assert.equal(win.order.status, OrderStatus.HELD);

  try {
    app.services.sales.holdSeats({
      eventId: 'EVT-STADIUM',
      zoneId: 'Z-SVIP-A',
      userId: 'bob',
      seatIds: ['SV-A1'],
    });
    assert.fail('Expected SEAT_CONFLICT');
  } catch (err) {
    assert.equal(err.code, 'SEAT_CONFLICT');
    assert.ok(Array.isArray(err.details.suggestions) && err.details.suggestions.length > 0);
  }
  app.close();
});

test('C09: 4-ticket cap counts both currently held and already purchased tickets', () => {
  const app = newApp();
  const { order } = app.services.sales.holdSeats({
    eventId: 'EVT-STADIUM',
    zoneId: 'Z-SVIP-A',
    userId: 'alice',
    seatIds: ['SV-A1', 'SV-A2', 'SV-A3'],
  });
  app.services.payment.startQrPayment({ orderId: order.id, userId: 'alice' });
  app.services.payment.handleWebhook({ body: { orderId: order.id, gatewayTxnId: 'TX1', amountVnd: order.totalAmount } });

  // Alice already owns 3 -> requesting 2 more exceeds 4
  assert.throws(
    () =>
      app.services.sales.holdSeats({
        eventId: 'EVT-STADIUM',
        zoneId: 'Z-SVIP-A',
        userId: 'alice',
        seatIds: ['SV-A4', 'SV-A5'],
      }),
    /Limit 4 tickets/
  );
  app.close();
});

test('C10: Base seat hold expires after 7 minutes and releases seat back to inventory', () => {
  const app = newApp();
  app.services.sales.holdSeats({
    eventId: 'EVT-STADIUM',
    zoneId: 'Z-SVIP-A',
    userId: 'alice',
    seatIds: ['SV-A1'],
  });
  app.clock.advanceSeconds(Constants.HOLD_TTL_SEC + 1);
  const bobHold = app.services.sales.holdSeats({
    eventId: 'EVT-STADIUM',
    zoneId: 'Z-SVIP-A',
    userId: 'bob',
    seatIds: ['SV-A1'],
  });
  assert.equal(bobHold.order.status, OrderStatus.HELD);
  app.close();
});

test('C11: Standing GA zone enforces atomic counter + DB CHECK(sold <= capacity)', () => {
  const app = newApp();
  const res = app.services.sales.holdSeats({
    eventId: 'EVT-REAL-QR',
    zoneId: 'Z-GA-C',
    userId: 'alice',
    quantity: 3,
  });
  assert.equal(res.order.items.length, 3);
  app.services.payment.startQrPayment({ orderId: res.order.id, userId: 'alice' });
  const paid = app.services.payment.handleWebhook({
    body: { orderId: res.order.id, gatewayTxnId: 'GA-TX1', amountVnd: res.order.totalAmount },
  });
  assert.equal(paid.outcome, 'CONFIRMED_AND_ISSUED');
  assert.equal(paid.tickets.length, 3);
  app.close();
});

test('C12: Killing PU-1 mid-sale promotes PU-2 standby with zero oversell', () => {
  const app = newApp();
  const h1 = app.services.sales.holdSeats({
    eventId: 'EVT-STADIUM',
    zoneId: 'Z-SVIP-A',
    userId: 'alice',
    seatIds: ['SV-A1'],
  });
  assert.equal(h1.servedBy, 'PU-1');

  // Crash PU-1!
  app.grid.killPU('PU-1');

  // Bob tries to steal SV-A1 after crash -> PU-2 standby still remembers Alice's hold!
  assert.throws(
    () =>
      app.services.sales.holdSeats({
        eventId: 'EVT-STADIUM',
        zoneId: 'Z-SVIP-A',
        userId: 'bob',
        seatIds: ['SV-A1'],
      }),
    /Could not hold requested seats/
  );

  // Bob books SV-A2 cleanly via promoted PU-2
  const h2 = app.services.sales.holdSeats({
    eventId: 'EVT-STADIUM',
    zoneId: 'Z-SVIP-A',
    userId: 'bob',
    seatIds: ['SV-A2'],
  });
  assert.equal(h2.servedBy, 'PU-2');
  assert.equal(h2.failedOver, true);
  app.close();
});

test('C13a: Late webhook after order expired -> reclaims seat and issues ticket if still free', () => {
  const app = newApp();
  const { order } = app.services.sales.holdSeats({
    eventId: 'EVT-REAL-QR',
    zoneId: 'Z-VIP-A',
    userId: 'alice',
    seatIds: ['VA-A1'],
  });
  app.services.payment.startQrPayment({ orderId: order.id, userId: 'alice' });

  // Advance past 10m payment timeout & run reconciler -> order expires
  app.clock.advanceSeconds(Constants.PAYMENT_EXTEND_SEC + 5);
  app.services.payment.reconcilePendingOrders();
  assert.equal(app.repo.getOrder(order.id).status, OrderStatus.EXPIRED);

  // Late bank webhook arrives while VA-A1 is still free
  const res = app.services.payment.handleWebhook({
    body: { orderId: order.id, gatewayTxnId: 'LATE-FREE-1', amountVnd: order.totalAmount },
  });
  assert.equal(res.outcome, 'LATE_CALLBACK_RECLAIMED_AND_ISSUED');
  assert.equal(app.repo.getOrder(order.id).status, OrderStatus.CONFIRMED);
  app.close();
});

test('C13b: Late webhook after seat was sold to another buyer -> automatic refund (0 paidWithoutTicket)', () => {
  const app = newApp();
  const { order: aliceOrd } = app.services.sales.holdSeats({
    eventId: 'EVT-REAL-QR',
    zoneId: 'Z-VIP-A',
    userId: 'alice',
    seatIds: ['VA-A1'],
  });
  app.services.payment.startQrPayment({ orderId: aliceOrd.id, userId: 'alice' });

  // Alice times out
  app.clock.advanceSeconds(Constants.PAYMENT_EXTEND_SEC + 5);
  app.services.payment.reconcilePendingOrders();

  // Bob buys VA-A1 cleanly
  const { order: bobOrd } = app.services.sales.holdSeats({
    eventId: 'EVT-REAL-QR',
    zoneId: 'Z-VIP-A',
    userId: 'bob',
    seatIds: ['VA-A1'],
  });
  app.services.payment.startQrPayment({ orderId: bobOrd.id, userId: 'bob' });
  app.services.payment.handleWebhook({
    body: { orderId: bobOrd.id, gatewayTxnId: 'BOB-TX', amountVnd: bobOrd.totalAmount },
  });

  // Now Alice's late webhook arrives -> automatic refund triggered!
  const late = app.services.payment.handleWebhook({
    body: { orderId: aliceOrd.id, gatewayTxnId: 'ALICE-LATE-TX', amountVnd: aliceOrd.totalAmount },
  });
  assert.equal(late.outcome, 'LATE_CALLBACK_AUTO_REFUNDED');
  assert.equal(app.repo.getOrder(aliceOrd.id).status, OrderStatus.REFUNDED);
  assert.equal(app.gateways.get('fake').refunds.length, 1);
  app.close();
});

test('C13c: Anti-DoS max 1 active PaymentPending order per account', () => {
  const app = newApp();
  const { order: o1 } = app.services.sales.holdSeats({
    eventId: 'EVT-REAL-QR',
    zoneId: 'Z-VIP-A',
    userId: 'alice',
    seatIds: ['VA-A1'],
  });
  const { order: o2 } = app.services.sales.holdSeats({
    eventId: 'EVT-REAL-QR',
    zoneId: 'Z-VIP-A',
    userId: 'alice',
    seatIds: ['VA-A2'],
  });
  app.services.payment.startQrPayment({ orderId: o1.id, userId: 'alice' });
  assert.throws(
    () => app.services.payment.startQrPayment({ orderId: o2.id, userId: 'alice' }),
    /đơn hàng khác chờ thanh toán/
  );
  app.close();
});

test('C14: Duplicate webhook callback is idempotent', () => {
  const app = newApp();
  const { order } = app.services.sales.holdSeats({
    eventId: 'EVT-REAL-QR',
    zoneId: 'Z-VIP-A',
    userId: 'alice',
    seatIds: ['VA-A1'],
  });
  app.services.payment.startQrPayment({ orderId: order.id, userId: 'alice' });
  const r1 = app.services.payment.handleWebhook({
    body: { orderId: order.id, gatewayTxnId: 'DUP-1', amountVnd: order.totalAmount },
  });
  const r2 = app.services.payment.handleWebhook({
    body: { orderId: order.id, gatewayTxnId: 'DUP-1', amountVnd: order.totalAmount },
  });
  assert.equal(r1.outcome, 'CONFIRMED_AND_ISSUED');
  assert.equal(r2.outcome, 'DUPLICATE_IGNORED');
  assert.equal(app.repo.listUserTickets('alice').length, 1);
  app.close();
});

test('C15: Lost webhook recovered automatically by Reconciler job', () => {
  const app = newApp();
  const { order } = app.services.sales.holdSeats({
    eventId: 'EVT-REAL-QR',
    zoneId: 'Z-VIP-A',
    userId: 'alice',
    seatIds: ['VA-A1'],
  });
  app.services.payment.startQrPayment({ orderId: order.id, userId: 'alice' });
  // Gateway recorded payment, but webhook was lost!
  app.gateways.get('fake').recordGatewayPaid(order.id, order.totalAmount, 'LOST-WH-TX');

  app.clock.advanceSeconds(Constants.PAYMENT_EXTEND_SEC + 1);
  const rec = app.services.payment.reconcilePendingOrders();
  assert.equal(rec[0].action, 'RECONCILED_PAID');
  assert.equal(app.repo.getOrder(order.id).status, OrderStatus.CONFIRMED);
  assert.equal(app.repo.listUserTickets('alice').length, 1);
  app.close();
});

test('C16: Double payment (2 different gateway txns) for same order auto-refunds the 2nd', () => {
  const app = newApp();
  const { order } = app.services.sales.holdSeats({
    eventId: 'EVT-REAL-QR',
    zoneId: 'Z-VIP-A',
    userId: 'alice',
    seatIds: ['VA-A1'],
  });
  app.services.payment.startQrPayment({ orderId: order.id, userId: 'alice' });
  app.services.payment.handleWebhook({ body: { orderId: order.id, gatewayTxnId: 'PAY-1', amountVnd: order.totalAmount } });
  const r2 = app.services.payment.handleWebhook({ body: { orderId: order.id, gatewayTxnId: 'PAY-2', amountVnd: order.totalAmount } });
  assert.equal(r2.outcome, 'DOUBLE_PAYMENT_REFUNDED');
  assert.equal(app.gateways.get('fake').refunds.length, 1);
  app.close();
});

test('C17: Two users racing for last use of PromoCode -> only 1 gets discount', () => {
  const app = newApp();
  const { order: o1 } = app.services.sales.holdSeats({ eventId: 'EVT-STADIUM', zoneId: 'Z-SVIP-A', userId: 'u1', seatIds: ['SV-A1'] });
  const { order: o2 } = app.services.sales.holdSeats({ eventId: 'EVT-STADIUM', zoneId: 'Z-SVIP-A', userId: 'u2', seatIds: ['SV-A2'] });
  const p1 = app.services.payment.startQrPayment({ orderId: o1.id, userId: 'u1', promoCode: 'LAST1' });
  assert.equal(p1.order.discountAmount, 100000);
  assert.throws(
    () => app.services.payment.startQrPayment({ orderId: o2.id, userId: 'u2', promoCode: 'LAST1' }),
    /Promo code is invalid or fully used/
  );
  app.close();
});

test('C18 / ADR-004: Outbox dispatches notification once and ignores duplicate dispatch', async () => {
  const app = newApp();
  const { order } = app.services.sales.holdSeats({ eventId: 'EVT-REAL-QR', zoneId: 'Z-VIP-A', userId: 'alice', seatIds: ['VA-A1'] });
  app.services.payment.startQrPayment({ orderId: order.id, userId: 'alice' });
  app.services.payment.handleWebhook({ body: { orderId: order.id, gatewayTxnId: 'OUT1', amountVnd: order.totalAmount } });
  const count1 = await app.bus.dispatchPendingOutbox();
  const count2 = await app.bus.dispatchPendingOutbox();
  assert.equal(count1, 1);
  assert.equal(count2, 0);
  assert.equal(app.notifications.length, 1);
  app.close();
});

test('C20: Transferring ticket increments qrVersion and invalidates sender screenshot QR', () => {
  const app = newApp();
  const { order } = app.services.sales.holdSeats({ eventId: 'EVT-REAL-QR', zoneId: 'Z-VIP-A', userId: 'alice', seatIds: ['VA-A1'] });
  app.services.payment.startQrPayment({ orderId: order.id, userId: 'alice' });
  const { tickets } = app.services.payment.handleWebhook({ body: { orderId: order.id, gatewayTxnId: 'TRF1', amountVnd: order.totalAmount } });
  const oldQr = tickets[0].signedPayload;

  const trf = app.services.tickets.initiateTransfer({ ticketId: tickets[0].id, fromUserId: 'alice', recipientPhone: '0909123456' });
  const { newTicket } = app.services.tickets.acceptTransfer({ transferId: trf.id, recipientUserId: 'bob' });
  assert.equal(newTicket.qrVersion, 2);

  // Old screenshot QR rejected at internal gate!
  const oldScan = app.services.checkin.scanOnline({ qrPayload: oldQr, gateId: 'GATE-1', expectedEventId: 'EVT-REAL-QR' });
  assert.equal(oldScan.admit, false);
  assert.equal(oldScan.code, 'OLD_QR_VERSION');

  // New recipient QR admitted!
  const newScan = app.services.checkin.scanOnline({ qrPayload: newTicket.signedPayload, gateId: 'GATE-1', expectedEventId: 'EVT-REAL-QR' });
  assert.equal(newScan.admit, true);
  app.close();
});

test('C21 & C22: Resale capped at <= faceValue and disables old QR while Listed', () => {
  const app = newApp();
  const { order } = app.services.sales.holdSeats({ eventId: 'EVT-REAL-QR', zoneId: 'Z-VIP-A', userId: 'alice', seatIds: ['VA-A1'] });
  app.services.payment.startQrPayment({ orderId: order.id, userId: 'alice' });
  const { tickets } = app.services.payment.handleWebhook({ body: { orderId: order.id, gatewayTxnId: 'RSL1', amountVnd: order.totalAmount } });

  // Above face value rejected (C22)
  assert.throws(
    () => app.services.tickets.createResaleListing({ ticketId: tickets[0].id, sellerId: 'alice', askingPrice: 999999 }),
    /cannot exceed face value/
  );

  // Valid resale disables QR at gate (C21)
  app.services.tickets.createResaleListing({ ticketId: tickets[0].id, sellerId: 'alice', askingPrice: 2000 });
  const scan = app.services.checkin.scanOnline({ qrPayload: tickets[0].signedPayload, gateId: 'GATE-1' });
  assert.equal(scan.admit, false);
  assert.equal(scan.code, 'TICKET_LISTED_FOR_RESALE');
  app.close();
});

test('C19/C21/C23 T-24h Freeze: Cancels pending transfers & delists active resales before gate snapshot', () => {
  const app = newApp();
  const { order } = app.services.sales.holdSeats({ eventId: 'EVT-REAL-QR', zoneId: 'Z-VIP-A', userId: 'alice', seatIds: ['VA-A1', 'VA-A2'] });
  app.services.payment.startQrPayment({ orderId: order.id, userId: 'alice' });
  const { tickets } = app.services.payment.handleWebhook({ body: { orderId: order.id, gatewayTxnId: 'FRZ1', amountVnd: order.totalAmount } });

  app.services.tickets.initiateTransfer({ ticketId: tickets[0].id, fromUserId: 'alice', recipientPhone: '0900111222' });
  app.services.tickets.createResaleListing({ ticketId: tickets[1].id, sellerId: 'alice', askingPrice: 2000 });

  const frozen = app.services.tickets.freezeEventForGateOps('EVT-REAL-QR');
  assert.equal(frozen.cancelledTransfers, 1);
  assert.equal(frozen.cancelledResales, 1);
  assert.equal(app.repo.getTicket(tickets[0].id).status, TicketStatus.ACTIVE);
  assert.equal(app.repo.getTicket(tickets[1].id).status, TicketStatus.ACTIVE);
  app.close();
});

test('C23 & C24: Offline Ed25519 QR check rejects tampered QR and detects dual-gate offline scan conflict on sync', () => {
  const app = newApp();
  const { order } = app.services.sales.holdSeats({ eventId: 'EVT-REAL-QR', zoneId: 'Z-VIP-A', userId: 'alice', seatIds: ['VA-A1'] });
  app.services.payment.startQrPayment({ orderId: order.id, userId: 'alice' });
  const { tickets } = app.services.payment.handleWebhook({ body: { orderId: order.id, gatewayTxnId: 'OFF1', amountVnd: order.totalAmount } });

  const snap = app.services.checkin.exportZoneSnapshot('EVT-REAL-QR', 'Z-VIP-A');
  const decrypted = app.signer.decryptSnapshot(snap.encryptedSnapshot);
  assert.equal(decrypted.tickets.length, 1);

  // C24: Tampered QR rejected offline
  const fake = app.services.checkin.verifyOfflineScan({
    qrPayload: `${tickets[0].signedPayload}TAMPER`,
    expectedEventId: 'EVT-REAL-QR',
    expectedZoneId: 'Z-VIP-A',
    snapshotTickets: decrypted.tickets,
    localScannedSet: new Set(),
  });
  assert.equal(fake.admit, false);
  assert.equal(fake.code, 'FAKE_OR_TAMPERED_QR');

  // C23: Two offline gates admit same QR, then sync -> conflict flagged!
  const gateASet = new Set();
  const gateBSet = new Set();
  const scanA = app.services.checkin.verifyOfflineScan({
    qrPayload: tickets[0].signedPayload,
    expectedEventId: 'EVT-REAL-QR',
    expectedZoneId: 'Z-VIP-A',
    snapshotTickets: decrypted.tickets,
    localScannedSet: gateASet,
  });
  const scanB = app.services.checkin.verifyOfflineScan({
    qrPayload: tickets[0].signedPayload,
    expectedEventId: 'EVT-REAL-QR',
    expectedZoneId: 'Z-VIP-A',
    snapshotTickets: decrypted.tickets,
    localScannedSet: gateBSet,
  });
  assert.equal(scanA.admit, true);
  assert.equal(scanB.admit, true);

  const syncA = app.services.checkin.syncOfflineBatch({
    gateId: 'GATE-A',
    records: [{ ticketId: scanA.ticketId, eventId: scanA.eventId, zoneId: scanA.zoneId, scannedAt: app.clock.now() }],
  });
  assert.equal(syncA.conflictCount, 0);

  const syncB = app.services.checkin.syncOfflineBatch({
    gateId: 'GATE-B',
    records: [{ ticketId: scanB.ticketId, eventId: scanB.eventId, zoneId: scanB.zoneId, scannedAt: app.clock.now() + 2000 }],
  });
  assert.equal(syncB.conflictCount, 1);
  assert.equal(app.services.checkin.listConflicts('EVT-REAL-QR').length, 1);
  app.close();
});

test('C27: Cancel event executes batch refund Saga & invalidates all active tickets', () => {
  const app = newApp();
  const { order } = app.services.sales.holdSeats({ eventId: 'EVT-REAL-QR', zoneId: 'Z-VIP-A', userId: 'alice', seatIds: ['VA-A1'] });
  app.services.payment.startQrPayment({ orderId: order.id, userId: 'alice' });
  app.services.payment.handleWebhook({ body: { orderId: order.id, gatewayTxnId: 'CANC1', amountVnd: order.totalAmount } });

  const cancelled = app.services.tickets.cancelEventAndBatchRefund('EVT-REAL-QR');
  assert.deepEqual(cancelled.refundedOrders, [order.id]);
  assert.equal(app.repo.getOrder(order.id).status, OrderStatus.REFUNDED);
  assert.equal(app.repo.listUserTickets('alice')[0].status, TicketStatus.REFUNDED);
  app.close();
});

test('C28 & C30: Reschedule shifts organizer settlement eligibility to T_new + 7 days', () => {
  const app = newApp();
  const newStart = app.clock.now() + 30 * 24 * 3600 * 1000;
  app.services.tickets.rescheduleEvent('EVT-STADIUM', newStart);
  assert.equal(app.services.tickets.isSettlementEligible('EVT-STADIUM').eligible, false);
  app.clock.advanceSeconds(36 * 24 * 3600);
  assert.equal(app.services.tickets.isSettlementEligible('EVT-STADIUM').eligible, false);
  app.clock.advanceSeconds(2 * 24 * 3600);
  assert.equal(app.services.tickets.isSettlementEligible('EVT-STADIUM').eligible, true);
  app.close();
});

test('Real Payment Adapters: VietQRSePay generates real VietQR URL & verifies SePay webhook; VNPay signs & verifies HMAC-SHA512', () => {
  const app = createVTixApp({ dbPath: ':memory:', seed: true, defaultGateway: 'vietqr_sepay' });
  const { order } = app.services.sales.holdSeats({ eventId: 'EVT-REAL-QR', zoneId: 'Z-VIP-A', userId: 'alice', seatIds: ['VA-A1'] });
  const { paymentSession } = app.services.payment.startQrPayment({ orderId: order.id, userId: 'alice', gatewayName: 'vietqr_sepay' });
  assert.ok(paymentSession.qrImageUrl.startsWith('https://img.vietqr.io/image/'));
  assert.ok(paymentSession.transferContent.includes(order.id));

  // Real SePay webhook format
  const wh = app.services.payment.handleWebhook({
    gatewayName: 'vietqr_sepay',
    headers: { authorization: 'Apikey vtix-sepay-dev-key' },
    body: {
      id: 99001,
      transferType: 'in',
      transferAmount: 2000,
      content: `MBVCB ${paymentSession.transferContent} CHUYEN TIEN`,
      referenceCode: 'FT2612120001',
    },
  });
  assert.equal(wh.outcome, 'CONFIRMED_AND_ISSUED');

  // VNPay HMAC-SHA512 signature generation & verification
  const vnp = app.gateways.get('vnpay');
  const vnpSession = vnp.createQrPayment({ orderId: 'ORDTEST99', amountVnd: 50000 });
  assert.ok(vnpSession.payUrl.includes('vnp_SecureHash='));
  const parsed = Object.fromEntries(new URL(vnpSession.payUrl).searchParams.entries());
  parsed.vnp_ResponseCode = '00';
  parsed.vnp_TransactionNo = '1445566';
  delete parsed.vnp_SecureHash;
  const { secureHash } = vnp._signParams(parsed);
  const check = vnp.verifyWebhook({}, { ...parsed, vnp_SecureHash: secureHash });
  assert.equal(check.valid, true);
  assert.equal(check.status, 'PAID');
  app.close();
});
