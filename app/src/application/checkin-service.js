'use strict';

const crypto = require('node:crypto');
const { TicketStatus, DomainError } = require('../domain/models');

/**
 * UC13 — Internal Staff Gate QR Check-in (Online & Offline CAP-AP Sync).
 * Strictly exposed ONLY on the isolated Internal Ops Server (Port 3001).
 */
class CheckinService {
  constructor({ repo, signer, clock }) {
    this.repo = repo;
    this.signer = signer;
    this.clock = clock;
  }

  /**
   * Export AES-256-GCM encrypted zone snapshot + Ed25519 public key for offline scanning.
   */
  exportZoneSnapshot(eventId, zoneId = null) {
    const event = this.repo.getEvent(eventId);
    if (!event) throw new DomainError('EVENT_NOT_FOUND', `Event ${eventId} not found`);

    const tickets = this.repo
      .listEventTickets(eventId, zoneId)
      .filter((t) => t.status === TicketStatus.ACTIVE || t.status === TicketStatus.CHECKED_IN)
      .map((t) => ({
        ticketId: t.id,
        eventId: t.eventId,
        zoneId: t.zoneId,
        seatLabel: t.seatLabel,
        qrVersion: t.qrVersion,
        status: t.status,
      }));

    const payload = {
      eventId,
      zoneId,
      exportedAt: this.clock.now(),
      tickets,
    };

    return {
      eventId,
      zoneId,
      ticketCount: tickets.length,
      publicKeyPem: this.signer.getPublicKeyPem(),
      encryptedSnapshot: this.signer.encryptSnapshot(payload),
      // Plain snapshot provided to authenticated internal staff device after local decrypt
      plainSnapshot: payload,
    };
  }

  /**
   * Pure offline verification helper (mirrors what InternalGateWebApp executes locally with no network).
   * Checks: (1) Ed25519 signature (C24), (2) Event & Zone match (C26), (3) Active status & qrVersion (C20/C21),
   * (4) Local already-scanned set.
   */
  verifyOfflineScan({ qrPayload, expectedEventId, expectedZoneId = null, snapshotTickets, localScannedSet }) {
    const sig = this.signer.verifyTicket(qrPayload);
    if (!sig.valid) {
      return { admit: false, code: 'FAKE_OR_TAMPERED_QR', reason: sig.reason };
    }
    const { ticketId, eventId, zoneId, seatLabel, qrVersion } = sig.claims;
    if (expectedEventId && eventId !== expectedEventId) {
      return { admit: false, code: 'WRONG_EVENT', reason: `Ticket belongs to ${eventId}` };
    }
    if (expectedZoneId && zoneId !== expectedZoneId) {
      return { admit: false, code: 'WRONG_ZONE', reason: `Ticket is for zone ${zoneId}, not ${expectedZoneId}` };
    }
    const entry = snapshotTickets.find((t) => t.ticketId === ticketId);
    if (!entry) {
      return { admit: false, code: 'TICKET_NOT_ACTIVE', reason: 'Ticket revoked, listed, or not in frozen snapshot' };
    }
    if (entry.qrVersion !== qrVersion) {
      return { admit: false, code: 'OLD_QR_VERSION', reason: 'QR invalidated after ticket transfer' };
    }
    if (entry.status === TicketStatus.CHECKED_IN || localScannedSet.has(ticketId)) {
      return { admit: false, code: 'ALREADY_SCANNED', reason: 'Ticket already used at this gate' };
    }

    localScannedSet.add(ticketId);
    return {
      admit: true,
      code: 'ADMIT_OFFLINE',
      ticketId,
      eventId,
      zoneId,
      seatLabel,
      qrVersion,
    };
  }

  /**
   * Online live scan at internal gate (verifies Ed25519 + live DB state immediately).
   */
  scanOnline({ qrPayload, gateId, expectedEventId = null, expectedZoneId = null }) {
    const sig = this.signer.verifyTicket(qrPayload);
    if (!sig.valid) {
      return { admit: false, code: 'FAKE_OR_TAMPERED_QR', reason: sig.reason };
    }
    const { ticketId, eventId, zoneId, seatLabel, qrVersion } = sig.claims;
    if (expectedEventId && eventId !== expectedEventId) {
      return { admit: false, code: 'WRONG_EVENT', eventId, reason: `Ticket belongs to event ${eventId}` };
    }
    if (expectedZoneId && zoneId !== expectedZoneId) {
      return { admit: false, code: 'WRONG_ZONE', zoneId, reason: `Ticket belongs to zone ${zoneId}` };
    }
    const ticket = this.repo.getTicket(ticketId);
    if (!ticket) {
      return { admit: false, code: 'TICKET_NOT_FOUND', reason: 'Ticket not found' };
    }
    if (ticket.qrVersion !== qrVersion || ticket.status === TicketStatus.REVOKED) {
      return { admit: false, code: 'OLD_QR_VERSION', reason: 'QR invalidated after ticket transfer' };
    }
    if (ticket.status === TicketStatus.LISTED) {
      return { admit: false, code: 'TICKET_LISTED_FOR_RESALE', reason: 'QR disabled while listed' };
    }
    if (ticket.status === TicketStatus.REFUNDED) {
      return { admit: false, code: 'TICKET_REFUNDED', reason: 'Ticket has been refunded' };
    }
    if (ticket.status === TicketStatus.CHECKED_IN) {
      return { admit: false, code: 'ALREADY_SCANNED', reason: 'Ticket already checked in' };
    }

    const res = this.repo.upsertCheckinRecord({
      id: `CHK-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      ticketId,
      eventId,
      zoneId,
      gateId,
      scannedAt: this.clock.now(),
      offlineFlag: false,
    });

    return {
      admit: res.isFirstScan,
      code: res.isFirstScan ? 'ADMIT_ONLINE' : 'ALREADY_SCANNED',
      ticketId,
      eventId,
      zoneId,
      seatLabel,
      gateId,
      conflict: res.conflict,
    };
  }

  /**
   * C23: Reconnect sync batch from offline gates -> flags duplicate scans across 2 offline gates!
   */
  syncOfflineBatch({ gateId, records = [] }) {
    const conflicts = [];
    let synced = 0;

    for (const r of records) {
      const outcome = this.repo.upsertCheckinRecord({
        id: `CHK-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
        ticketId: r.ticketId,
        eventId: r.eventId,
        zoneId: r.zoneId,
        gateId: r.gateId || gateId,
        scannedAt: r.scannedAt || this.clock.now(),
        offlineFlag: true,
      });
      synced++;
      if (outcome.conflict) {
        conflicts.push({
          ticketId: r.ticketId,
          firstGateId: outcome.firstGateId,
          duplicateGateId: r.gateId || gateId,
          detail: outcome.conflictDetail,
        });
      }
    }

    return { gateId, synced, conflictCount: conflicts.length, conflicts };
  }

  listConflicts(eventId = null) {
    return this.repo.listCheckinConflicts(eventId);
  }

  /**
   * Manual check-in fallback (when attendee's phone screen is broken/unreadable).
   */
  manualCheckin({ ticketId, gateId, expectedEventId = null }) {
    const ticket = this.repo.getTicket(String(ticketId || '').trim().toUpperCase());
    if (!ticket) {
      return { admit: false, code: 'TICKET_NOT_FOUND', reason: 'Ticket not found' };
    }
    if (expectedEventId && ticket.eventId !== expectedEventId) {
      return { admit: false, code: 'WRONG_EVENT', eventId: ticket.eventId, reason: `Ticket belongs to event ${ticket.eventId}` };
    }
    if (ticket.status === TicketStatus.CHECKED_IN) {
      return { admit: false, code: 'ALREADY_SCANNED', reason: 'Ticket already checked in' };
    }
    if (ticket.status !== TicketStatus.ACTIVE) {
      return { admit: false, code: 'TICKET_NOT_ACTIVE', status: ticket.status, reason: `Ticket status is ${ticket.status}` };
    }
    const res = this.repo.upsertCheckinRecord({
      id: `CHK-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      ticketId: ticket.id,
      eventId: ticket.eventId,
      zoneId: ticket.zoneId,
      gateId: gateId || 'GATE-MANUAL',
      scannedAt: this.clock.now(),
      offlineFlag: false,
    });
    return {
      admit: res.isFirstScan,
      code: res.isFirstScan ? 'ADMIT_MANUAL' : 'ALREADY_SCANNED',
      ticketId: ticket.id,
      eventId: ticket.eventId,
      zoneId: ticket.zoneId,
      seatLabel: ticket.seatLabel,
      ownerId: ticket.ownerId,
      gateId: gateId || 'GATE-MANUAL',
    };
  }
}

module.exports = { CheckinService };
