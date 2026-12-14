'use strict';

const crypto = require('node:crypto');
const { ZoneKind } = require('../domain/models');

/**
 * Space-Based Zone-Partitioned Processing Unit Grid (SeatGridPort).
 * - PU-1 is Primary for partition 0 (Zone A/B) and Standby mirror for partition 1 (Zone C/D).
 * - PU-2 is Primary for partition 1 (Zone C/D) and Standby mirror for partition 0 (Zone A/B).
 * - Killing a PU (C12) automatically promotes the healthy standby mirror with zero oversell!
 */
class ProcessingUnitNode {
  constructor(id) {
    this.id = id;
    this.alive = true;
    // Map<zoneId, ZoneState>
    this.zones = new Map();
    // Map<holdId, HoldRecord>
    this.holds = new Map();
  }

  loadZone(zoneState) {
    this.zones.set(zoneState.zoneId, structuredClone(zoneState));
  }

  mirrorApply(zoneId, zoneState, holdRecord = null, deletedHoldId = null) {
    if (!this.alive) return;
    this.zones.set(zoneId, structuredClone(zoneState));
    if (holdRecord) this.holds.set(holdRecord.holdId, structuredClone(holdRecord));
    if (deletedHoldId) this.holds.delete(deletedHoldId);
  }
}

class ZonePartitionedSeatGrid {
  constructor({ clock }) {
    this.clock = clock;
    this.pus = [new ProcessingUnitNode('PU-1'), new ProcessingUnitNode('PU-2')];
    // Map<zoneId, { primaryIdx, standbyIdx, eventId }>
    this.routing = new Map();
    // Map<eventId, string[]> zoneIds
    this.eventZones = new Map();
    // Map<holdId, zoneId>
    this.holdToZone = new Map();
  }

  _getActiveNode(zoneId) {
    const route = this.routing.get(zoneId);
    if (!route) throw new Error(`Unknown zone: ${zoneId}`);
    const primary = this.pus[route.primaryIdx];
    const standby = this.pus[route.standbyIdx];
    if (primary.alive) return { active: primary, mirror: standby, failedOver: false };
    if (standby.alive) return { active: standby, mirror: null, failedOver: true };
    throw new Error('ALL_PUS_DOWN');
  }

  killPU(puId) {
    const pu = this.pus.find((p) => p.id === puId);
    if (!pu) throw new Error(`Unknown PU: ${puId}`);
    pu.alive = false;
    return this.getClusterHealth();
  }

  revivePU(puId) {
    const pu = this.pus.find((p) => p.id === puId);
    if (!pu) throw new Error(`Unknown PU: ${puId}`);
    const other = this.pus.find((p) => p.id !== puId);
    // Resync full state from surviving peer before rejoining
    if (other && other.alive) {
      pu.zones = new Map();
      for (const [zId, zState] of other.zones.entries()) {
        pu.zones.set(zId, structuredClone(zState));
      }
      pu.holds = new Map();
      for (const [hId, hRec] of other.holds.entries()) {
        pu.holds.set(hId, structuredClone(hRec));
      }
    }
    pu.alive = true;
    return this.getClusterHealth();
  }

  getClusterHealth() {
    const partitions = [];
    for (const [zoneId, route] of this.routing.entries()) {
      const p = this.pus[route.primaryIdx];
      const s = this.pus[route.standbyIdx];
      partitions.push({
        zoneId,
        eventId: route.eventId,
        primary: p.id,
        standby: s.id,
        activeNode: p.alive ? p.id : s.alive ? `${s.id} (PROMOTED)` : 'OFFLINE',
      });
    }
    return {
      nodes: this.pus.map((p) => ({
        id: p.id,
        alive: p.alive,
        zonesLoaded: p.zones.size,
        activeHolds: p.holds.size,
      })),
      partitions,
    };
  }

  // Rehydrate already-sold seats/standing counts from durable DB on container restart
  hydrateSoldTickets(tickets = []) {
    for (const t of tickets) {
      if (!['Active', 'TransferPending', 'Listed', 'CheckedIn'].includes(t.status)) continue;
      if (!this.routing.has(t.zoneId)) continue;
      const route = this.routing.get(t.zoneId);
      for (const idx of [route.primaryIdx, route.standbyIdx]) {
        const z = this.pus[idx].zones.get(t.zoneId);
        if (!z) continue;
        if (z.kind === ZoneKind.SEATED && t.seatId && z.seats[t.seatId]) {
          z.seats[t.seatId].status = 'SOLD';
          z.seats[t.seatId].holdId = null;
        } else if (z.kind === ZoneKind.STANDING) {
          z.soldCount = Math.min(z.capacity, z.soldCount + 1);
        }
      }
    }
  }

  loadEvent(event) {
    const zIds = [];
    event.zones.forEach((z, idx) => {
      const primaryIdx = idx % 2;
      const standbyIdx = (idx + 1) % 2;
      this.routing.set(z.id, { primaryIdx, standbyIdx, eventId: event.id });
      zIds.push(z.id);

      const zoneState = {
        zoneId: z.id,
        eventId: event.id,
        name: z.name,
        kind: z.kind,
        price: z.price,
        capacity: z.capacity,
        heldCount: 0,
        soldCount: z.soldCount || 0,
        // Map-like object for seated zones: seatId -> { id, row, number, status: 'FREE'|'HELD'|'SOLD', holdId }
        seats: {},
      };
      if (z.kind === ZoneKind.SEATED && Array.isArray(z.seats)) {
        for (const s of z.seats) {
          zoneState.seats[s.id] = {
            id: s.id,
            row: s.row,
            number: s.number,
            status: s.status || 'FREE',
            holdId: null,
          };
        }
      }
      this.pus[primaryIdx].loadZone(zoneState);
      this.pus[standbyIdx].loadZone(zoneState);
    });
    this.eventZones.set(event.id, zIds);
  }

  expireHolds(nowMs = this.clock.now()) {
    const expiredIds = [];
    for (const [zoneId] of this.routing.entries()) {
      const { active, mirror } = this._getActiveNode(zoneId);
      const z = active.zones.get(zoneId);
      if (!z) continue;
      for (const [holdId, hold] of [...active.holds.entries()]) {
        if (hold.zoneId === zoneId && hold.expiresAt <= nowMs) {
          this._releaseHoldOnNode(active, z, holdId);
          if (mirror) mirror.mirrorApply(zoneId, z, null, holdId);
          this.holdToZone.delete(holdId);
          expiredIds.push(holdId);
        }
      }
    }
    return expiredIds;
  }

  _releaseHoldOnNode(node, z, holdId) {
    const hold = node.holds.get(holdId);
    if (!hold) return false;
    if (z.kind === ZoneKind.SEATED) {
      for (const seatId of hold.seatIds) {
        const seat = z.seats[seatId];
        if (seat && seat.status === 'HELD' && seat.holdId === holdId) {
          seat.status = 'FREE';
          seat.holdId = null;
        }
      }
    } else {
      z.heldCount = Math.max(0, z.heldCount - hold.quantity);
    }
    node.holds.delete(holdId);
    return true;
  }

  getEventAvailability(eventId) {
    this.expireHolds();
    const zIds = this.eventZones.get(eventId) || [];
    return zIds.map((zoneId) => {
      const { active, failedOver } = this._getActiveNode(zoneId);
      const z = active.zones.get(zoneId);
      if (z.kind === ZoneKind.SEATED) {
        const seats = Object.values(z.seats);
        const free = seats.filter((s) => s.status === 'FREE').length;
        const held = seats.filter((s) => s.status === 'HELD').length;
        const sold = seats.filter((s) => s.status === 'SOLD').length;
        return {
          zoneId: z.zoneId,
          name: z.name,
          kind: z.kind,
          price: z.price,
          capacity: seats.length,
          available: free,
          held,
          sold,
          servedBy: active.id,
          failedOver,
          seats,
        };
      }
      const available = Math.max(0, z.capacity - z.soldCount - z.heldCount);
      return {
        zoneId: z.zoneId,
        name: z.name,
        kind: z.kind,
        price: z.price,
        capacity: z.capacity,
        available,
        held: z.heldCount,
        sold: z.soldCount,
        servedBy: active.id,
        failedOver,
        seats: [],
      };
    });
  }

  // C08: Atomic lock of numbered seats on owning Zone PU, with nearest-seat conflict suggestions
  atomicHoldSeats({ eventId, zoneId, userId, seatIds, ttlSec }) {
    this.expireHolds();
    const { active, mirror, failedOver } = this._getActiveNode(zoneId);
    const z = active.zones.get(zoneId);
    if (!z || z.kind !== ZoneKind.SEATED) {
      return { ok: false, reason: 'INVALID_SEATED_ZONE' };
    }

    const uniqueIds = [...new Set(seatIds)];
    if (uniqueIds.length === 0) return { ok: false, reason: 'NO_SEATS_SELECTED' };

    const unavailable = [];
    for (const id of uniqueIds) {
      const seat = z.seats[id];
      if (!seat) return { ok: false, reason: 'SEAT_NOT_FOUND', seatId: id };
      if (seat.status !== 'FREE') unavailable.push(id);
    }

    if (unavailable.length > 0) {
      const suggestions = Object.values(z.seats)
        .filter((s) => s.status === 'FREE')
        .slice(0, uniqueIds.length + 2)
        .map((s) => ({ id: s.id, row: s.row, number: s.number }));
      return {
        ok: false,
        reason: 'SEAT_CONFLICT',
        unavailable,
        suggestions,
        servedBy: active.id,
      };
    }

    const holdId = `HLD-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
    const expiresAt = this.clock.now() + ttlSec * 1000;
    for (const id of uniqueIds) {
      z.seats[id].status = 'HELD';
      z.seats[id].holdId = holdId;
    }

    const hold = {
      holdId,
      eventId,
      zoneId,
      userId,
      kind: ZoneKind.SEATED,
      seatIds: uniqueIds,
      quantity: uniqueIds.length,
      unitPrice: z.price,
      expiresAt,
    };
    active.holds.set(holdId, hold);
    this.holdToZone.set(holdId, zoneId);
    if (mirror) mirror.mirrorApply(zoneId, z, hold);

    return { ok: true, hold, servedBy: active.id, failedOver };
  }

  // C11: Atomic capacity decrement for Standing GA zones
  atomicHoldStanding({ eventId, zoneId, userId, quantity, ttlSec }) {
    this.expireHolds();
    const { active, mirror, failedOver } = this._getActiveNode(zoneId);
    const z = active.zones.get(zoneId);
    if (!z || z.kind !== ZoneKind.STANDING) {
      return { ok: false, reason: 'INVALID_STANDING_ZONE' };
    }
    if (!Number.isInteger(quantity) || quantity <= 0) {
      return { ok: false, reason: 'INVALID_QUANTITY' };
    }

    const remaining = z.capacity - z.soldCount - z.heldCount;
    if (remaining < quantity) {
      return { ok: false, reason: 'INSUFFICIENT_CAPACITY', remaining, servedBy: active.id };
    }

    const holdId = `HLD-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
    const expiresAt = this.clock.now() + ttlSec * 1000;
    z.heldCount += quantity;

    const hold = {
      holdId,
      eventId,
      zoneId,
      userId,
      kind: ZoneKind.STANDING,
      seatIds: [],
      quantity,
      unitPrice: z.price,
      expiresAt,
    };
    active.holds.set(holdId, hold);
    this.holdToZone.set(holdId, zoneId);
    if (mirror) mirror.mirrorApply(zoneId, z, hold);

    return { ok: true, hold, servedBy: active.id, failedOver };
  }

  extendHold(holdId, newExpiresAt) {
    const zoneId = this.holdToZone.get(holdId);
    if (!zoneId) return false;
    const { active, mirror } = this._getActiveNode(zoneId);
    const hold = active.holds.get(holdId);
    if (!hold) return false;
    hold.expiresAt = newExpiresAt;
    if (mirror) mirror.mirrorApply(zoneId, active.zones.get(zoneId), hold);
    return true;
  }

  confirmHold(holdId, fallbackItems = null) {
    const zoneId = this.holdToZone.get(holdId) || fallbackItems?.[0]?.zoneId;
    if (!zoneId) return { ok: false, reason: 'ZONE_NOT_FOUND' };
    const { active, mirror } = this._getActiveNode(zoneId);
    const z = active.zones.get(zoneId);
    const hold = active.holds.get(holdId);

    if (hold) {
      if (z.kind === ZoneKind.SEATED) {
        for (const id of hold.seatIds) {
          z.seats[id].status = 'SOLD';
          z.seats[id].holdId = null;
        }
      } else {
        z.heldCount = Math.max(0, z.heldCount - hold.quantity);
        z.soldCount += hold.quantity;
      }
      active.holds.delete(holdId);
      this.holdToZone.delete(holdId);
      if (mirror) mirror.mirrorApply(zoneId, z, null, holdId);
      return { ok: true };
    }

    // Late webhook reclaim (C13): hold expired, check if seats/capacity are still free!
    if (!fallbackItems || fallbackItems.length === 0) return { ok: false, reason: 'HOLD_GONE' };
    if (z.kind === ZoneKind.SEATED) {
      const seatIds = fallbackItems.map((it) => it.seatId);
      for (const id of seatIds) {
        if (!z.seats[id] || z.seats[id].status !== 'FREE') {
          return { ok: false, reason: 'SEAT_NO_LONGER_FREE' };
        }
      }
      for (const id of seatIds) {
        z.seats[id].status = 'SOLD';
        z.seats[id].holdId = null;
      }
      if (mirror) mirror.mirrorApply(zoneId, z);
      return { ok: true, reclaimed: true };
    }

    const qty = fallbackItems.length;
    if (z.capacity - z.soldCount - z.heldCount < qty) {
      return { ok: false, reason: 'CAPACITY_NO_LONGER_FREE' };
    }
    z.soldCount += qty;
    if (mirror) mirror.mirrorApply(zoneId, z);
    return { ok: true, reclaimed: true };
  }

  releaseHold(holdId) {
    const zoneId = this.holdToZone.get(holdId);
    if (!zoneId) return false;
    const { active, mirror } = this._getActiveNode(zoneId);
    const z = active.zones.get(zoneId);
    const released = this._releaseHoldOnNode(active, z, holdId);
    if (mirror) mirror.mirrorApply(zoneId, z, null, holdId);
    this.holdToZone.delete(holdId);
    return released;
  }

  countUserActiveHolds(userId, eventId) {
    this.expireHolds();
    let count = 0;
    const seen = new Set();
    for (const [zoneId, route] of this.routing.entries()) {
      if (route.eventId !== eventId) continue;
      const { active } = this._getActiveNode(zoneId);
      for (const hold of active.holds.values()) {
        if (hold.userId === userId && hold.eventId === eventId && !seen.has(hold.holdId)) {
          seen.add(hold.holdId);
          count += hold.quantity;
        }
      }
    }
    return count;
  }
}

module.exports = { ZonePartitionedSeatGrid };
