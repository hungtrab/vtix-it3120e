'use strict';

const crypto = require('node:crypto');
const {
  EventStatus,
  OrderStatus,
  TicketStatus,
  Constants,
  isFrozenForEvent,
  DomainError,
} = require('../domain/models');

/**
 * UC09 (My Tickets), UC10 (Transfer — C19/C20), UC11 (Resale <= faceValue — C21/C22),
 * UC12 (Cancel/Reschedule + Batch Refund Saga — C27/C28), T-24h Freeze & T+7 Settlement (C30).
 */
class TicketService {
  constructor({ repo, signer, gateway, bus, clock }) {
    this.repo = repo;
    this.signer = signer;
    this.gateway = gateway;
    this.bus = bus;
    this.clock = clock;
  }

  listUserTickets(userId) {
    return this.repo.listUserTickets(userId);
  }

  // C19 + C20: Initiate ticket transfer (blocked at T-24h freeze)
  initiateTransfer({ ticketId, fromUserId, recipientPhone }) {
    const now = this.clock.now();
    const ticket = this.repo.getTicket(ticketId);
    if (!ticket) throw new DomainError('TICKET_NOT_FOUND', 'Ticket not found');
    if (ticket.ownerId !== fromUserId) throw new DomainError('FORBIDDEN', 'Not ticket owner');
    if (ticket.status !== TicketStatus.ACTIVE) {
      throw new DomainError('INVALID_TICKET_STATE', `Cannot transfer ticket in state ${ticket.status}`);
    }

    const event = this.repo.getEvent(ticket.eventId);
    if (isFrozenForEvent(event.startTime, now) || event.status === EventStatus.FROZEN) {
      throw new DomainError('TRANSFER_FROZEN', 'Transfers are locked within 24h of event start (T-24h)');
    }

    const freezeCutoff = event.startTime - Constants.FREEZE_BEFORE_EVENT_SEC * 1000;
    const expiresAt = Math.min(now + Constants.TRANSFER_INVITE_TTL_SEC * 1000, freezeCutoff);

    const transfer = {
      id: `TRF-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      ticketId: ticket.id,
      eventId: ticket.eventId,
      fromUserId,
      recipientPhone,
      expiresAt,
      status: 'Pending',
      createdAt: now,
    };
    this.repo.updateTicket(ticket.id, { status: TicketStatus.TRANSFER_PENDING });
    this.repo.createTransfer(transfer);
    return transfer;
  }

  // C20: Accepting transfer revokes old QR and issues new ticket with qrVersion + 1
  acceptTransfer({ transferId, recipientUserId }) {
    const now = this.clock.now();
    const trf = this.repo.getTransfer(transferId);
    if (!trf || trf.status !== 'Pending') {
      throw new DomainError('TRANSFER_NOT_PENDING', 'Transfer invite is no longer active');
    }
    const event = this.repo.getEvent(trf.eventId);
    if (now > trf.expiresAt || isFrozenForEvent(event.startTime, now)) {
      this.repo.updateTransfer(trf.id, 'Expired');
      this.repo.updateTicket(trf.ticketId, { status: TicketStatus.ACTIVE });
      throw new DomainError('TRANSFER_EXPIRED', 'Transfer invite expired or reached T-24h cutoff');
    }

    const oldTicket = this.repo.getTicket(trf.ticketId);
    const nextVersion = oldTicket.qrVersion + 1;
    const newTicketId = `TKT-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
    const signedPayload = this.signer.signTicket({
      ticketId: newTicketId,
      eventId: oldTicket.eventId,
      zoneId: oldTicket.zoneId,
      seatLabel: oldTicket.seatLabel,
      qrVersion: nextVersion,
      ownerHint: recipientUserId,
    });

    const newTicket = {
      ...oldTicket,
      id: newTicketId,
      ownerId: recipientUserId,
      qrVersion: nextVersion,
      signedPayload,
      status: TicketStatus.ACTIVE,
      createdAt: now,
    };
    this.repo.replaceTicketOnTransferOrResale(oldTicket.id, newTicket);
    this.repo.updateTransfer(trf.id, 'Completed');
    return { revokedTicketId: oldTicket.id, newTicket };
  }

  // C21 + C22: Official resale capped at askingPrice <= faceValue; old QR disabled while Listed
  createResaleListing({ ticketId, sellerId, askingPrice }) {
    const now = this.clock.now();
    const ticket = this.repo.getTicket(ticketId);
    if (!ticket) throw new DomainError('TICKET_NOT_FOUND', 'Ticket not found');
    if (ticket.ownerId !== sellerId) throw new DomainError('FORBIDDEN', 'Not ticket owner');
    if (ticket.status !== TicketStatus.ACTIVE) {
      throw new DomainError('INVALID_TICKET_STATE', `Ticket is ${ticket.status}`);
    }
    if (askingPrice <= 0 || askingPrice > ticket.faceValue) {
      throw new DomainError(
        'PRICE_ABOVE_FACE_VALUE',
        `Resale price (${askingPrice}) cannot exceed face value (${ticket.faceValue})`
      );
    }

    const event = this.repo.getEvent(ticket.eventId);
    if (isFrozenForEvent(event.startTime, now) || event.status === EventStatus.FROZEN) {
      throw new DomainError('RESALE_FROZEN', 'Resale is locked within 24h of event start (T-24h)');
    }

    const listing = {
      id: `RSL-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      ticketId: ticket.id,
      eventId: ticket.eventId,
      sellerId,
      askingPrice,
      faceValue: ticket.faceValue,
      status: 'Active',
      createdAt: now,
    };
    this.repo.updateTicket(ticket.id, { status: TicketStatus.LISTED });
    this.repo.createResaleListing(listing);
    return listing;
  }

  // Unified T-24h freeze: cancel pending transfers + delist active resales -> clean offline snapshot
  freezeEventForGateOps(eventId) {
    const cancelledTransfers = this.repo.cancelPendingTransfersForEvent(eventId);
    const cancelledResales = this.repo.cancelActiveResalesForEvent(eventId);
    this.repo.updateEventStatus(eventId, EventStatus.FROZEN);
    return { eventId, status: EventStatus.FROZEN, cancelledTransfers, cancelledResales };
  }

  // C27: Cancel event -> cancel resales/transfers + revoke active tickets + batch refund Saga
  cancelEventAndBatchRefund(eventId) {
    const now = this.clock.now();
    const ev = this.repo.getEvent(eventId);
    if (!ev) throw new DomainError('EVENT_NOT_FOUND', 'Event not found');

    const cancelledTransfers = this.repo.cancelPendingTransfersForEvent(eventId);
    const cancelledResales = this.repo.cancelActiveResalesForEvent(eventId);
    this.repo.updateEventStatus(eventId, EventStatus.CANCELLED);

    const tickets = this.repo.listEventTickets(eventId);
    const orderIds = new Set();
    for (const t of tickets) {
      if (t.status === TicketStatus.ACTIVE || t.status === TicketStatus.LISTED || t.status === TicketStatus.TRANSFER_PENDING) {
        this.repo.updateTicket(t.id, { status: TicketStatus.REFUNDED });
        orderIds.add(t.orderId);
      }
    }

    const refundedOrders = [];
    for (const orderId of orderIds) {
      const ord = this.repo.getOrder(orderId);
      if (ord && ord.status === OrderStatus.CONFIRMED) {
        this.repo.casOrderTransition(ord.id, OrderStatus.CONFIRMED, OrderStatus.REFUND_PENDING, { updatedAt: now });
        const rfd = this.gateway.refund({
          gatewayTxnId: `CANCEL-${ord.id}`,
          orderId: ord.id,
          amountVnd: ord.totalAmount,
          reason: 'EVENT_CANCELLED_BATCH_SAGA_C27',
        });
        this.repo.casOrderTransition(ord.id, OrderStatus.REFUND_PENDING, OrderStatus.REFUNDED, { updatedAt: now });
        this.bus.publish('event.order_refunded', { eventId, orderId: ord.id, refund: rfd });
        refundedOrders.push(ord.id);
      }
    }

    return { eventId, cancelledTransfers, cancelledResales, refundedOrders };
  }

  // C28 + C30: Reschedule shifts T_actual and settlement eligibility (T_new + 7d)
  rescheduleEvent(eventId, newStartTimeMs) {
    const ev = this.repo.getEvent(eventId);
    if (!ev) throw new DomainError('EVENT_NOT_FOUND', 'Event not found');
    this.repo.rescheduleEvent(eventId, newStartTimeMs);
    return {
      eventId,
      newStartTime: newStartTimeMs,
      settlementEligibleAt: newStartTimeMs + Constants.SETTLEMENT_AFTER_EVENT_SEC * 1000,
    };
  }

  isSettlementEligible(eventId) {
    const ev = this.repo.getEvent(eventId);
    if (!ev) throw new DomainError('EVENT_NOT_FOUND', 'Event not found');
    const eligibleAt = ev.startTime + Constants.SETTLEMENT_AFTER_EVENT_SEC * 1000;
    return {
      eligible: this.clock.now() >= eligibleAt && ev.status !== EventStatus.CANCELLED,
      eligibleAt,
    };
  }
}

module.exports = { TicketService };
