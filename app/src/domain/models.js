'use strict';

/**
 * Canonical domain enums & pure state-transition rules matching docs/glossary.md
 * and diagrams/11..13-state-*.puml.
 * Zero framework or I/O dependencies — trivially portable to Go / Java / Rust / Python.
 */

const EventStatus = Object.freeze({
  DRAFT: 'Draft',
  PENDING_REVIEW: 'PendingReview',
  PUBLISHED: 'Published',
  ON_SALE: 'OnSale',
  FROZEN: 'Frozen',
  LIVE: 'Live',
  COMPLETED: 'Completed',
  SETTLED: 'Settled',
  CANCELLED: 'Cancelled',
});

const ZoneKind = Object.freeze({
  SEATED: 'Seated',
  STANDING: 'Standing',
});

const QueueStatus = Object.freeze({
  PRE_QUEUE: 'PreQueue',
  QUEUED: 'Queued',
  ADMITTED: 'Admitted',
  CONSUMED: 'Consumed',
  EXPIRED: 'Expired',
});

const OrderStatus = Object.freeze({
  HELD: 'Held',
  PAYMENT_PENDING: 'PaymentPending',
  CONFIRMED: 'Confirmed',
  EXPIRED: 'Expired',
  REFUND_PENDING: 'RefundPending',
  REFUNDED: 'Refunded',
});

const TicketStatus = Object.freeze({
  ACTIVE: 'Active',
  TRANSFER_PENDING: 'TransferPending',
  LISTED: 'Listed',
  CHECKED_IN: 'CheckedIn',
  REVOKED: 'Revoked',
  REFUNDED: 'Refunded',
});

const Constants = Object.freeze({
  MAX_TICKETS_PER_USER: 4,          // BR / C09
  HOLD_TTL_SEC: 7 * 60,             // 7 minutes base seat hold (C10)
  PAYMENT_EXTEND_SEC: 10 * 60,      // +10 min max on Held -> PaymentPending (C13)
  QUEUE_GRACE_SEC: 5 * 60,          // 5 min tab-close grace (C04)
  ADMISSION_TOKEN_TTL_SEC: 10 * 60, // 10 min one-time entry token (C05)
  TRANSFER_INVITE_TTL_SEC: 48 * 3600, // 48h recipient claim window (C19)
  FREEZE_BEFORE_EVENT_SEC: 24 * 3600, // T-24h freeze cutoff (C19/C21/C23)
  SETTLEMENT_AFTER_EVENT_SEC: 7 * 24 * 3600, // T+7 organizer payout (C30)
});

const ALLOWED_ORDER_TRANSITIONS = Object.freeze({
  [OrderStatus.HELD]: [OrderStatus.PAYMENT_PENDING, OrderStatus.EXPIRED],
  [OrderStatus.PAYMENT_PENDING]: [OrderStatus.CONFIRMED, OrderStatus.EXPIRED],
  [OrderStatus.EXPIRED]: [OrderStatus.CONFIRMED, OrderStatus.REFUND_PENDING],
  [OrderStatus.CONFIRMED]: [OrderStatus.REFUND_PENDING],
  [OrderStatus.REFUND_PENDING]: [OrderStatus.REFUNDED],
  [OrderStatus.REFUNDED]: [],
});

const ALLOWED_TICKET_TRANSITIONS = Object.freeze({
  [TicketStatus.ACTIVE]: [
    TicketStatus.TRANSFER_PENDING,
    TicketStatus.LISTED,
    TicketStatus.CHECKED_IN,
    TicketStatus.REFUNDED,
  ],
  [TicketStatus.TRANSFER_PENDING]: [
    TicketStatus.ACTIVE,
    TicketStatus.REVOKED,
    TicketStatus.REFUNDED,
  ],
  [TicketStatus.LISTED]: [
    TicketStatus.ACTIVE,
    TicketStatus.REVOKED,
    TicketStatus.REFUNDED,
  ],
  [TicketStatus.CHECKED_IN]: [],
  [TicketStatus.REVOKED]: [],
  [TicketStatus.REFUNDED]: [],
});

function canTransitionOrder(from, to) {
  return Boolean(ALLOWED_ORDER_TRANSITIONS[from]?.includes(to));
}

function canTransitionTicket(from, to) {
  return Boolean(ALLOWED_TICKET_TRANSITIONS[from]?.includes(to));
}

function isFrozenForEvent(eventStartMs, nowMs) {
  return nowMs >= eventStartMs - Constants.FREEZE_BEFORE_EVENT_SEC * 1000;
}

class DomainError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}

module.exports = {
  EventStatus,
  ZoneKind,
  QueueStatus,
  OrderStatus,
  TicketStatus,
  Constants,
  canTransitionOrder,
  canTransitionTicket,
  isFrozenForEvent,
  DomainError,
};
