'use strict';

const crypto = require('node:crypto');
const {
  OrderStatus,
  TicketStatus,
  Constants,
  DomainError,
} = require('../domain/models');

/**
 * UC08 — Real QR Payment, Webhook Idempotency, Late-Callback Recovery (C13) & Reconciler (C15).
 * Strictly follows diagrams/09-uc08-payment-sequence.puml & 11-state-order.puml.
 */
class PaymentService {
  constructor({ repo, grid, gateways, defaultGateway = 'vietqr_sepay', signer, bus, clock }) {
    this.repo = repo;
    this.grid = grid;
    this.gateways = gateways; // Map<name, PaymentGatewayPort>
    this.defaultGateway = defaultGateway;
    this.signer = signer;
    this.bus = bus;
    this.clock = clock;
  }

  getGateway(name = this.defaultGateway) {
    const gw = this.gateways.get(name);
    if (!gw) throw new DomainError('UNKNOWN_GATEWAY', `Payment gateway "${name}" not configured`);
    return gw;
  }

  /**
   * Phase 1: Atomic CAS Held -> PaymentPending (+10 min extension, max 1 pending/user)
   * + optional atomic PromoCode deduction (C17) + generate real VietQR / VNPay QR session.
   */
  startQrPayment({ orderId, userId, promoCode = null, gatewayName = this.defaultGateway, clientIp = '127.0.0.1' }) {
    const now = this.clock.now();
    const order = this.repo.getOrder(orderId);
    if (!order) throw new DomainError('ORDER_NOT_FOUND', `Order ${orderId} not found`);
    if (order.userId !== userId) throw new DomainError('FORBIDDEN', 'Order belongs to another user');

    // Check hold expiration before CAS
    if (order.status === OrderStatus.HELD && order.holdExpiresAt <= now) {
      this.repo.casOrderTransition(order.id, OrderStatus.HELD, OrderStatus.EXPIRED, { updatedAt: now });
      this.grid.releaseHold(order.holdId);
      throw new DomainError('HOLD_EXPIRED', 'Seat hold has expired');
    }

    // Re-open existing PaymentPending session for same order (idempotent UX)
    if (order.status === OrderStatus.PAYMENT_PENDING) {
      if (order.paymentExpiresAt <= now) {
        this.repo.casOrderTransition(order.id, OrderStatus.PAYMENT_PENDING, OrderStatus.EXPIRED, { updatedAt: now });
        this.grid.releaseHold(order.holdId);
        throw new DomainError('PAYMENT_EXPIRED', 'Payment window has expired');
      }
      const gw = this.getGateway(gatewayName);
      const session = gw.createQrPayment({
        orderId: order.id,
        amountVnd: order.totalAmount,
        memo: `VTIX ${order.id}`,
        clientIp,
        nowMs: now,
      });
      return { order, paymentSession: session };
    }

    if (order.status !== OrderStatus.HELD) {
      throw new DomainError('INVALID_ORDER_STATE', `Cannot start payment from state ${order.status}`);
    }

    // Anti-DoS guard (C13): max 1 active PaymentPending order per user (ignoring already-expired pending rows)
    if (this.repo.hasActivePaymentPending(userId, order.id, now)) {
      throw new DomainError(
        'CONCURRENT_PAYMENT_PENDING',
        'Bạn đang có một đơn hàng khác chờ thanh toán. Vui lòng hoàn tất hoặc hủy đơn đó trước.'
      );
    }

    // C17: Atomic promo code deduction
    let discountAmount = 0;
    let appliedPromo = null;
    if (promoCode) {
      const promoRes = this.repo.tryConsumePromo(promoCode.trim().toUpperCase(), order.eventId);
      if (!promoRes.ok) {
        throw new DomainError('PROMO_INVALID', 'Promo code is invalid or fully used');
      }
      discountAmount = Math.min(promoRes.discountValue, Math.max(0, order.totalAmount - 1000));
      appliedPromo = promoCode.trim().toUpperCase();
    }

    const newTotal = order.totalAmount - discountAmount;
    const paymentExpiresAt = now + Constants.PAYMENT_EXTEND_SEC * 1000;

    // Atomic CAS Held -> PaymentPending
    const casOk = this.repo.casOrderTransition(order.id, OrderStatus.HELD, OrderStatus.PAYMENT_PENDING, {
      paymentExpiresAt,
      discountAmount,
      totalAmount: newTotal,
      promoCode: appliedPromo,
      updatedAt: now,
    });
    if (!casOk) {
      throw new DomainError('CAS_CONFLICT', 'Order state changed concurrently (expired or already pending)');
    }

    // Extend PU hold to match payment window so seats are never stolen mid-payment!
    this.grid.extendHold(order.holdId, paymentExpiresAt);

    const updatedOrder = this.repo.getOrder(order.id);
    const gw = this.getGateway(gatewayName);
    const session = gw.createQrPayment({
      orderId: updatedOrder.id,
      amountVnd: updatedOrder.totalAmount,
      memo: `VTIX ${updatedOrder.id}`,
      clientIp,
      nowMs: now,
    });

    return { order: updatedOrder, paymentSession: session };
  }

  /**
   * Phase 2: Async Webhook Handler (VietQR/SePay real transfer, VNPay IPN, or Fake).
   * Handles:
   * - C14: Duplicate callback idempotency
   * - C16: Double-payment refund for already Confirmed order
   * - C13: Late callback after Expired -> reclaim if free, else automatic refund!
   */
  handleWebhook({ gatewayName = this.defaultGateway, headers = {}, body = {} }) {
    const gw = this.getGateway(gatewayName);
    const verified = gw.verifyWebhook(headers, body);
    if (!verified.valid) {
      throw new DomainError('WEBHOOK_REJECTED', verified.reason || 'Invalid webhook signature');
    }
    return this._processVerifiedPayment(gw, verified);
  }

  _processVerifiedPayment(gw, verified) {
    const now = this.clock.now();
    const { orderId, gatewayTxnId, amountVnd, status } = verified;
    const order = this.repo.getOrder(orderId);
    if (!order) {
      return { handled: false, reason: 'ORDER_NOT_FOUND' };
    }

    if (status !== 'PAID') {
      return { handled: true, outcome: 'PAYMENT_FAILED', orderId };
    }

    if (amountVnd > 0 && amountVnd < order.totalAmount) {
      const rfd = gw.refund({
        gatewayTxnId,
        orderId,
        amountVnd,
        reason: 'UNDERPAYMENT_AUTO_REFUND',
      });
      return { handled: true, outcome: 'UNDERPAID_AUTO_REFUNDED', orderId, refund: rfd };
    }

    // C14: Idempotent transaction insert by (orderId, gatewayTxnId)
    const txnInsert = this.repo.insertPaymentTxnIdempotent({
      id: `TXN-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      orderId,
      gateway: gw.getName(),
      gatewayTxnId,
      amount: amountVnd || order.totalAmount,
      status: 'PAID',
      paidAt: now,
    });
    if (!txnInsert.inserted) {
      return { handled: true, outcome: 'DUPLICATE_IGNORED', orderId, gatewayTxnId };
    }

    // C16: Customer paid twice with a different gatewayTxnId for an already Confirmed order -> auto-refund 2nd payment
    if (order.status === OrderStatus.CONFIRMED) {
      const rfd = gw.refund({
        gatewayTxnId,
        orderId,
        amountVnd: amountVnd || order.totalAmount,
        reason: 'DOUBLE_PAYMENT_AUTO_REFUND',
      });
      return { handled: true, outcome: 'DOUBLE_PAYMENT_REFUNDED', orderId, refund: rfd };
    }

    // Normal (PaymentPending) or Late Callback (Expired — C13)
    if (order.status === OrderStatus.PAYMENT_PENDING || order.status === OrderStatus.EXPIRED) {
      const isLate = order.status === OrderStatus.EXPIRED;
      const gridConfirm = this.grid.confirmHold(order.holdId, order.items);

      if (!gridConfirm.ok) {
        // C13: Late callback & seats were sold to someone else -> NEVER leave paid-without-ticket!
        this.repo.casOrderTransition(order.id, order.status, OrderStatus.REFUND_PENDING, { updatedAt: now });
        const refund = gw.refund({
          gatewayTxnId,
          orderId: order.id,
          amountVnd: amountVnd || order.totalAmount,
          reason: 'LATE_CALLBACK_SOLD_OUT_C13',
        });
        this.repo.casOrderTransition(order.id, OrderStatus.REFUND_PENDING, OrderStatus.REFUNDED, { updatedAt: now });
        this.bus.publish('order.auto_refunded', { orderId: order.id, userId: order.userId, refund });
        return { handled: true, outcome: 'LATE_CALLBACK_AUTO_REFUNDED', orderId: order.id, refund };
      }

      // Build signed Ed25519 tickets
      const tickets = order.items.map((item) => {
        const ticketId = `TKT-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
        const signedPayload = this.signer.signTicket({
          ticketId,
          eventId: order.eventId,
          zoneId: item.zoneId,
          seatLabel: item.seatLabel,
          qrVersion: 1,
          ownerHint: order.userId,
        });
        return {
          id: ticketId,
          orderId: order.id,
          eventId: order.eventId,
          zoneId: item.zoneId,
          seatId: item.seatId,
          seatLabel: item.seatLabel,
          ownerId: order.userId,
          faceValue: item.unitPrice,
          qrVersion: 1,
          signedPayload,
          status: TicketStatus.ACTIVE,
        };
      });

      const commit = this.repo.syncCommitPaidAndTickets({
        orderId: order.id,
        expectedStatuses: [OrderStatus.PAYMENT_PENDING, OrderStatus.EXPIRED],
        tickets,
        outboxEvent: {
          id: `OUT-${crypto.randomBytes(5).toString('hex')}`,
          topic: 'order.confirmed',
          payload: { orderId: order.id, userId: order.userId, ticketIds: tickets.map((t) => t.id) },
        },
        nowMs: now,
      });

      if (!commit.ok) {
        // DB second layer anti-oversell triggered -> auto refund!
        this.repo.casOrderTransition(order.id, order.status, OrderStatus.REFUND_PENDING, { updatedAt: now });
        const refund = gw.refund({
          gatewayTxnId,
          orderId: order.id,
          amountVnd: amountVnd || order.totalAmount,
          reason: `DB_CONFLICT_${commit.reason}`,
        });
        this.repo.casOrderTransition(order.id, OrderStatus.REFUND_PENDING, OrderStatus.REFUNDED, { updatedAt: now });
        return { handled: true, outcome: 'DB_CONFLICT_AUTO_REFUNDED', orderId: order.id, refund };
      }

      return {
        handled: true,
        outcome: isLate ? 'LATE_CALLBACK_RECLAIMED_AND_ISSUED' : 'CONFIRMED_AND_ISSUED',
        orderId: order.id,
        tickets,
      };
    }

    return { handled: false, reason: `UNHANDLED_ORDER_STATE_${order.status}` };
  }

  /**
   * C15: Reconciler background job — checks stale PaymentPending orders against gateway.
   * If gateway says PAID (webhook was lost!), issues tickets/refunds automatically.
   * If still unpaid past timeout, expires order & releases seats back to PU!
   */
  reconcilePendingOrders(gatewayName = this.defaultGateway) {
    const now = this.clock.now();
    const stale = this.repo.findStalePaymentPending(now);
    const gw = this.getGateway(gatewayName);
    const results = [];

    for (const order of stale) {
      const status = gw.queryTransaction(order.id);
      if (status.status === 'PAID') {
        const res = this._processVerifiedPayment(gw, {
          valid: true,
          orderId: order.id,
          gatewayTxnId: status.gatewayTxnId || `REC-${order.id}`,
          amountVnd: status.amountVnd || order.totalAmount,
          status: 'PAID',
        });
        results.push({ orderId: order.id, action: 'RECONCILED_PAID', detail: res.outcome });
      } else {
        this.repo.casOrderTransition(order.id, OrderStatus.PAYMENT_PENDING, OrderStatus.EXPIRED, { updatedAt: now });
        this.grid.releaseHold(order.holdId);
        results.push({ orderId: order.id, action: 'EXPIRED_AND_RELEASED' });
      }
    }
    return results;
  }

  /**
   * Customer-initiated cancellation of a Held or PaymentPending order (11-state-order.puml).
   * Immediately releases seats back to the owning Zone PU.
   */
  cancelPendingOrder({ orderId, userId }) {
    const now = this.clock.now();
    const order = this.repo.getOrder(orderId);
    if (!order) throw new DomainError('ORDER_NOT_FOUND', 'Không tìm thấy đơn hàng');
    if (order.userId !== userId) throw new DomainError('FORBIDDEN', 'Đơn hàng thuộc tài khoản khác');
    if (order.status !== OrderStatus.HELD && order.status !== OrderStatus.PAYMENT_PENDING) {
      throw new DomainError('INVALID_ORDER_STATE', `Không thể hủy đơn ở trạng thái ${order.status}`);
    }
    this.repo.casOrderTransition(order.id, order.status, OrderStatus.EXPIRED, { updatedAt: now });
    this.grid.releaseHold(order.holdId);
    return { ok: true, orderId: order.id, status: OrderStatus.EXPIRED };
  }
}

module.exports = { PaymentService };
