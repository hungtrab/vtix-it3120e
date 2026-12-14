'use strict';

const path = require('node:path');
const { assertPort, PortContracts } = require('./domain/ports');
const { Clock } = require('./infrastructure/clock');
const { Ed25519CryptoSigner } = require('./infrastructure/crypto-signer');
const { InMemoryQueueAdapter } = require('./infrastructure/queue-memory');
const { ZonePartitionedSeatGrid } = require('./infrastructure/seat-grid-pu');
const { SqliteOrderRepository } = require('./infrastructure/repo-sqlite');
const { VietQRSePayAdapter, VNPayAdapter, FakePaymentAdapter } = require('./infrastructure/payment-adapters');
const { OutboxEventBus } = require('./infrastructure/event-bus');
const { PurelymailSmtpMailer } = require('./infrastructure/mailer-smtp');
const { seedDemoData } = require('./infrastructure/seed');

const { WaitingRoomService } = require('./application/waiting-room');
const { AuthService } = require('./application/auth-service');
const { SalesService } = require('./application/sales-service');
const { PaymentService } = require('./application/payment-service');
const { TicketService } = require('./application/ticket-service');
const { CheckinService } = require('./application/checkin-service');

/**
 * Clean Composition Root wiring all Domain Ports -> Infrastructure Adapters -> Application Services.
 */
function createVTixApp({ dbPath = ':memory:', seed = true, defaultGateway = process.env.VTIX_PAYMENT_GATEWAY || 'vietqr_sepay', clock = new Clock() } = {}) {
  const keyFilePath = dbPath && dbPath !== ':memory:' ? path.join(path.dirname(dbPath), 'ed25519.key.json') : null;
  const signer = assertPort(new Ed25519CryptoSigner({ keyFilePath }), 'TicketSignerPort', PortContracts.TicketSignerPort);
  const repo = assertPort(new SqliteOrderRepository(dbPath), 'OrderRepositoryPort', PortContracts.OrderRepositoryPort);
  const queue = assertPort(new InMemoryQueueAdapter({ clock, signer }), 'QueueStorePort', PortContracts.QueueStorePort);
  const grid = assertPort(new ZonePartitionedSeatGrid({ clock }), 'SeatGridPort', PortContracts.SeatGridPort);
  const bus = assertPort(new OutboxEventBus({ repo, clock }), 'EventBusPort', PortContracts.EventBusPort);
  const mailer = assertPort(new PurelymailSmtpMailer(), 'EmailServicePort', PortContracts.EmailServicePort);

  const vietqr = assertPort(new VietQRSePayAdapter(), 'PaymentGatewayPort', PortContracts.PaymentGatewayPort);
  const vnpay = assertPort(new VNPayAdapter(), 'PaymentGatewayPort', PortContracts.PaymentGatewayPort);
  const fake = assertPort(new FakePaymentAdapter(), 'PaymentGatewayPort', PortContracts.PaymentGatewayPort);
  const gateways = new Map([
    [vietqr.getName(), vietqr],
    [vnpay.getName(), vnpay],
    [fake.getName(), fake],
  ]);

  const notifications = [];
  bus.subscribe('order.confirmed', 'email_notifier', async (payload) => {
    notifications.push({ type: 'TICKET_ISSUED', ...payload, at: clock.now() });
    if (String(payload.userId || '').includes('@')) {
      await mailer.sendMail({
        to: payload.userId,
        subject: `[VTix] Xác nhận vé điện tử đơn ${payload.orderId}`,
        text: `Đơn hàng ${payload.orderId} đã thanh toán thành công!\nMã vé điện tử: ${(payload.ticketIds || []).join(', ')}\nMở mục "Vé của tôi" trên VTix để xuất trình mã QR tại cổng.`,
      });
    }
  });
  bus.subscribe('order.auto_refunded', 'email_notifier', async (payload) => {
    notifications.push({ type: 'AUTO_REFUND', ...payload, at: clock.now() });
    if (String(payload.userId || '').includes('@')) {
      await mailer.sendMail({
        to: payload.userId,
        subject: `[VTix] Thông báo hoàn tiền tự động đơn ${payload.orderId}`,
        text: `Giao dịch đơn ${payload.orderId} về sau khi hết chỗ nên hệ thống đã tự động hoàn tiền (${payload.refund?.refundId || ''}).`,
      });
    }
  });
  bus.subscribe('event.order_refunded', 'email_notifier', (payload) => {
    notifications.push({ type: 'EVENT_CANCEL_REFUND', ...payload, at: clock.now() });
  });

  if (seed) {
    seedDemoData({ repo, grid, clock });
  }
  // Load ALL persisted events (including Organizer-created events) & rehydrate sold tickets into PU memory
  for (const ev of repo.listEvents()) {
    if (!grid.eventZones.has(ev.id)) {
      grid.loadEvent(ev);
    }
    grid.hydrateSoldTickets(repo.listEventTickets(ev.id));
  }

  const auth = new AuthService({ repo, mailer, clock });
  const waitingRoom = new WaitingRoomService({ queue, repo, clock });
  const sales = new SalesService({ queue, grid, repo, clock });
  const payment = new PaymentService({
    repo,
    grid,
    gateways,
    defaultGateway,
    signer,
    bus,
    clock,
  });
  const tickets = new TicketService({
    repo,
    signer,
    gateway: gateways.get(defaultGateway) || fake,
    bus,
    clock,
  });
  const checkin = new CheckinService({ repo, signer, clock });

  return {
    clock,
    signer,
    repo,
    queue,
    grid,
    bus,
    mailer,
    gateways,
    notifications,
    services: {
      auth,
      waitingRoom,
      sales,
      payment,
      tickets,
      checkin,
    },
    close() {
      repo.close();
    },
  };
}

module.exports = { createVTixApp };
