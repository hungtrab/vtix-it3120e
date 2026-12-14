'use strict';

const crypto = require('node:crypto');
const {
  OrderStatus,
  EventStatus,
  ZoneKind,
  Constants,
  DomainError,
} = require('../domain/models');

/**
 * UC07 (Select & Hold Seats) + UC-I01 (Verify Purchase Eligibility).
 * Strictly follows diagrams/06-uc07-ecb-vopc.puml & 07-uc07-sequence.puml.
 */
class SalesService {
  constructor({ queue, grid, repo, clock }) {
    this.queue = queue;
    this.grid = grid;
    this.repo = repo;
    this.clock = clock;
  }

  getEventAvailability(eventId) {
    const event = this.repo.getEvent(eventId);
    if (!event) throw new DomainError('EVENT_NOT_FOUND', `Event ${eventId} not found`);
    return {
      event,
      zones: this.grid.getEventAvailability(eventId),
    };
  }

  /**
   * UC-I01: Verify admission token (optional bypass when waiting room disabled)
   * + 4-ticket cap counting BOTH held + already-purchased tickets (C09).
   */
  _verifyEligibility({ eventId, userId, requestedQty, admissionToken, requireToken }) {
    const event = this.repo.getEvent(eventId);
    if (!event) throw new DomainError('EVENT_NOT_FOUND', `Event ${eventId} not found`);
    if (event.status !== EventStatus.ON_SALE) {
      throw new DomainError('EVENT_NOT_ON_SALE', `Event is currently ${event.status}`);
    }

    const maxAllowed = event.maxTicketsPerUser || Constants.MAX_TICKETS_PER_USER;
    const owned = this.repo.countUserActiveTickets(userId, eventId);
    const held = this.grid.countUserActiveHolds(userId, eventId);
    if (owned + held + requestedQty > maxAllowed) {
      throw new DomainError(
        'TICKET_LIMIT_EXCEEDED',
        `Limit ${maxAllowed} tickets/account (owned=${owned}, held=${held}, requested=${requestedQty})`,
        { owned, held, requestedQty, maxAllowed }
      );
    }

    if (requireToken || admissionToken) {
      const check = this.queue.consumeTokenOnce(admissionToken, userId, eventId);
      if (!check.ok) {
        throw new DomainError('INVALID_ADMISSION_TOKEN', `Admission token rejected: ${check.reason}`, {
          reason: check.reason,
        });
      }
    }
    return event;
  }

  holdSeats({ eventId, zoneId, userId, seatIds = [], quantity = 0, admissionToken = null, requireToken = false }) {
    this.expireStaleHolds();

    const avail = this.grid.getEventAvailability(eventId);
    const zone = avail.find((z) => z.zoneId === zoneId);
    if (!zone) throw new DomainError('ZONE_NOT_FOUND', `Zone ${zoneId} not found in event ${eventId}`);

    const requestedQty = zone.kind === ZoneKind.SEATED ? new Set(seatIds).size : Number(quantity);
    if (requestedQty <= 0) {
      throw new DomainError('INVALID_SELECTION', 'Select at least 1 seat or standing ticket');
    }

    this._verifyEligibility({ eventId, userId, requestedQty, admissionToken, requireToken });

    const lockResult =
      zone.kind === ZoneKind.SEATED
        ? this.grid.atomicHoldSeats({
            eventId,
            zoneId,
            userId,
            seatIds,
            ttlSec: Constants.HOLD_TTL_SEC,
          })
        : this.grid.atomicHoldStanding({
            eventId,
            zoneId,
            userId,
            quantity: requestedQty,
            ttlSec: Constants.HOLD_TTL_SEC,
          });

    if (!lockResult.ok) {
      throw new DomainError(lockResult.reason, 'Could not hold requested seats', lockResult);
    }

    const hold = lockResult.hold;
    const now = this.clock.now();
    const orderId = `ORD${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    const items =
      zone.kind === ZoneKind.SEATED
        ? hold.seatIds.map((seatId) => ({
            zoneId,
            zoneName: zone.name,
            seatId,
            seatLabel: seatId,
            unitPrice: zone.price,
          }))
        : Array.from({ length: hold.quantity }, (_, i) => ({
            zoneId,
            zoneName: zone.name,
            seatId: null,
            seatLabel: `${zone.name} #GA-${i + 1}`,
            unitPrice: zone.price,
          }));

    const order = {
      id: orderId,
      holdId: hold.holdId,
      eventId,
      userId,
      status: OrderStatus.HELD,
      totalAmount: items.reduce((s, it) => s + it.unitPrice, 0),
      discountAmount: 0,
      promoCode: null,
      holdExpiresAt: hold.expiresAt,
      paymentExpiresAt: null,
      items,
      createdAt: now,
      updatedAt: now,
    };
    this.repo.createHeldOrder(order);

    return {
      order,
      servedBy: lockResult.servedBy,
      failedOver: lockResult.failedOver,
    };
  }

  expireStaleHolds() {
    const now = this.clock.now();
    this.grid.expireHolds(now);
    const expiredOrders = this.repo.findExpiredHeldOrders(now);
    for (const ord of expiredOrders) {
      this.repo.casOrderTransition(ord.id, OrderStatus.HELD, OrderStatus.EXPIRED, { updatedAt: now });
      this.grid.releaseHold(ord.holdId);
    }
    return expiredOrders.length;
  }
}

module.exports = { SalesService };
