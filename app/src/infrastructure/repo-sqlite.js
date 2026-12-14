'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { OrderStatus, TicketStatus, ZoneKind } = require('../domain/models');

/**
 * OrderRepositoryPort implemented on Node 22 built-in SQLite (WAL mode).
 * Enforces database-level anti-oversell guarantees identical to PostgreSQL 16:
 * - Partial UNIQUE index on active seated tickets: UNIQUE(event_id, seat_id) WHERE status IN ('Active','TransferPending','Listed','CheckedIn')
 * - CHECK(sold_count <= capacity) on standing zones (C11)
 * - UNIQUE(order_id, gateway_txn_id) for payment webhook idempotency (C14)
 * - Transactional Outbox table for reliable async notifications & refund Sagas (ADR-004)
 */
class SqliteOrderRepository {
  constructor(dbPath = ':memory:') {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this._initSchema();
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        full_name TEXT NOT NULL,
        phone TEXT,
        role TEXT NOT NULL DEFAULT 'Customer',
        verified_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        email TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        subtitle TEXT,
        category TEXT NOT NULL DEFAULT 'Nhạc sống',
        description TEXT,
        venue_name TEXT NOT NULL,
        banner_url TEXT,
        start_time INTEGER NOT NULL,
        sale_open_time INTEGER NOT NULL,
        layout_version INTEGER NOT NULL DEFAULT 1,
        max_tickets_per_user INTEGER NOT NULL DEFAULT 4,
        status TEXT NOT NULL,
        zones_json TEXT NOT NULL,
        i18n_json TEXT
      );

      CREATE TABLE IF NOT EXISTS zone_counters (
        zone_id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        capacity INTEGER NOT NULL,
        sold_count INTEGER NOT NULL DEFAULT 0 CHECK (sold_count >= 0 AND sold_count <= capacity)
      );

      CREATE TABLE IF NOT EXISTS promo_codes (
        code TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        discount_value INTEGER NOT NULL,
        max_uses INTEGER NOT NULL,
        used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count <= max_uses)
      );

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        hold_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        status TEXT NOT NULL,
        total_amount INTEGER NOT NULL,
        discount_amount INTEGER NOT NULL DEFAULT 0,
        promo_code TEXT,
        hold_expires_at INTEGER NOT NULL,
        payment_expires_at INTEGER,
        items_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_orders_user_event ON orders(user_id, event_id, status);

      CREATE TABLE IF NOT EXISTS payment_transactions (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        gateway TEXT NOT NULL,
        gateway_txn_id TEXT NOT NULL,
        amount INTEGER NOT NULL,
        status TEXT NOT NULL,
        paid_at INTEGER NOT NULL,
        UNIQUE(order_id, gateway_txn_id)
      );

      CREATE TABLE IF NOT EXISTS tickets (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        zone_id TEXT NOT NULL,
        seat_id TEXT,
        seat_label TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        face_value INTEGER NOT NULL,
        qr_version INTEGER NOT NULL DEFAULT 1,
        signed_payload TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_active_event_seat
        ON tickets(event_id, seat_id)
        WHERE seat_id IS NOT NULL AND status IN ('Active', 'TransferPending', 'Listed', 'CheckedIn');

      CREATE TABLE IF NOT EXISTS ticket_transfers (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        from_user_id TEXT NOT NULL,
        recipient_phone TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS resale_listings (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        seller_id TEXT NOT NULL,
        asking_price INTEGER NOT NULL,
        face_value INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS checkin_records (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        zone_id TEXT NOT NULL,
        gate_id TEXT NOT NULL,
        scanned_at INTEGER NOT NULL,
        offline_flag INTEGER NOT NULL DEFAULT 0,
        conflict_flag INTEGER NOT NULL DEFAULT 0,
        conflict_detail TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_checkin_ticket ON checkin_records(ticket_id);

      CREATE TABLE IF NOT EXISTS outbox_events (
        id TEXT PRIMARY KEY,
        topic TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        dispatched_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS processed_events (
        consumer TEXT NOT NULL,
        event_id TEXT NOT NULL,
        processed_at INTEGER NOT NULL,
        PRIMARY KEY (consumer, event_id)
      );
    `);

    // Safe migration for pre-existing SQLite files created before bilingual event metadata
    const evCols = this.db.prepare('PRAGMA table_info(events)').all().map((c) => c.name);
    if (!evCols.includes('i18n_json')) {
      this.db.exec('ALTER TABLE events ADD COLUMN i18n_json TEXT');
    }
  }

  close() {
    this.db.close();
  }

  saveEvent(event) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const i18n =
        event.titleEn || event.subtitleEn || event.descriptionEn || event.venueNameEn
          ? JSON.stringify({
              titleEn: event.titleEn || '',
              subtitleEn: event.subtitleEn || '',
              descriptionEn: event.descriptionEn || '',
              venueNameEn: event.venueNameEn || '',
            })
          : null;
      this.db
        .prepare(`
          INSERT OR REPLACE INTO events
          (id, title, subtitle, category, description, venue_name, banner_url, start_time, sale_open_time, layout_version, max_tickets_per_user, status, zones_json, i18n_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          event.id,
          event.title,
          event.subtitle || '',
          event.category || 'Nhạc sống',
          event.description || '',
          event.venueName,
          event.bannerUrl || '',
          event.startTime,
          event.saleOpenTime,
          event.layoutVersion || 1,
          event.maxTicketsPerUser || 4,
          event.status,
          JSON.stringify(event.zones),
          i18n
        );
      for (const z of event.zones) {
        this.db
          .prepare(`
            INSERT OR IGNORE INTO zone_counters (zone_id, event_id, kind, capacity, sold_count)
            VALUES (?, ?, ?, ?, ?)
          `)
          .run(z.id, event.id, z.kind, z.capacity, z.soldCount || 0);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  _mapEvent(row) {
    if (!row) return null;
    let i18n = {};
    if (row.i18n_json) {
      try {
        i18n = JSON.parse(row.i18n_json);
      } catch {}
    }
    return {
      id: row.id,
      title: row.title,
      titleEn: i18n.titleEn || '',
      subtitle: row.subtitle,
      subtitleEn: i18n.subtitleEn || '',
      category: row.category || 'Nhạc sống',
      description: row.description || '',
      descriptionEn: i18n.descriptionEn || '',
      venueName: row.venue_name,
      venueNameEn: i18n.venueNameEn || '',
      bannerUrl: row.banner_url,
      startTime: row.start_time,
      saleOpenTime: row.sale_open_time,
      layoutVersion: row.layout_version,
      maxTicketsPerUser: row.max_tickets_per_user,
      status: row.status,
      zones: JSON.parse(row.zones_json),
    };
  }

  createUser({ id, email, passwordHash, fullName, phone = '', role = 'Customer', nowMs }) {
    const norm = String(email).trim().toLowerCase();
    this.db
      .prepare(`
        INSERT OR IGNORE INTO users (id, email, password_hash, full_name, phone, role, verified_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(id || norm, norm, passwordHash, fullName || norm.split('@')[0], phone, role, nowMs, nowMs);
    return this.getUserByEmail(norm);
  }

  getUserByEmail(email) {
    const r = this.db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || '').trim().toLowerCase());
    if (!r) return null;
    return {
      id: r.id,
      email: r.email,
      passwordHash: r.password_hash,
      fullName: r.full_name,
      phone: r.phone || '',
      role: r.role,
      verifiedAt: r.verified_at,
    };
  }

  createSession({ token, userId, email, expiresAt, nowMs }) {
    this.db
      .prepare('INSERT INTO sessions (token, user_id, email, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(token, userId, email, expiresAt, nowMs);
  }

  getSession(token, nowMs) {
    if (!token) return null;
    const r = this.db
      .prepare('SELECT * FROM sessions WHERE token = ? AND expires_at > ?')
      .get(token, nowMs);
    if (!r) return null;
    const user = this.getUserByEmail(r.email);
    return user ? { token: r.token, expiresAt: r.expires_at, user } : null;
  }

  deleteSession(token) {
    if (!token) return;
    this.db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  }

  getEvent(eventId) {
    const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(eventId);
    return this._mapEvent(row);
  }

  listEvents() {
    return this.db
      .prepare('SELECT * FROM events ORDER BY start_time ASC')
      .all()
      .map((r) => this._mapEvent(r));
  }

  updateEventStatus(eventId, status) {
    this.db.prepare('UPDATE events SET status = ? WHERE id = ?').run(status, eventId);
  }

  rescheduleEvent(eventId, newStartTime) {
    this.db.prepare('UPDATE events SET start_time = ? WHERE id = ?').run(newStartTime, eventId);
  }

  savePromo(promo) {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO promo_codes (code, event_id, discount_value, max_uses, used_count)
        VALUES (?, ?, ?, ?, ?)
      `)
      .run(promo.code, promo.eventId, promo.discountValue, promo.maxUses, promo.usedCount || 0);
  }

  // C17: Atomic promo counter
  tryConsumePromo(code, eventId) {
    const info = this.db
      .prepare(`
        UPDATE promo_codes
        SET used_count = used_count + 1
        WHERE code = ? AND event_id = ? AND used_count < max_uses
      `)
      .run(code, eventId);
    if (info.changes === 0) return { ok: false, reason: 'PROMO_EXHAUSTED_OR_INVALID' };
    const row = this.db.prepare('SELECT * FROM promo_codes WHERE code = ?').get(code);
    return { ok: true, discountValue: row.discount_value };
  }

  countUserActiveTickets(userId, eventId) {
    const row = this.db
      .prepare(`
        SELECT COUNT(*) AS cnt FROM tickets
        WHERE owner_id = ? AND event_id = ? AND status IN ('Active', 'TransferPending', 'Listed', 'CheckedIn')
      `)
      .get(userId, eventId);
    return Number(row.cnt);
  }

  createHeldOrder(order) {
    this.db
      .prepare(`
        INSERT INTO orders
        (id, hold_id, event_id, user_id, status, total_amount, discount_amount, promo_code, hold_expires_at, payment_expires_at, items_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        order.id,
        order.holdId,
        order.eventId,
        order.userId,
        order.status,
        order.totalAmount,
        order.discountAmount || 0,
        order.promoCode || null,
        order.holdExpiresAt,
        order.paymentExpiresAt || null,
        JSON.stringify(order.items),
        order.createdAt,
        order.updatedAt
      );
  }

  _mapOrder(row) {
    if (!row) return null;
    return {
      id: row.id,
      holdId: row.hold_id,
      eventId: row.event_id,
      userId: row.user_id,
      status: row.status,
      totalAmount: row.total_amount,
      discountAmount: row.discount_amount,
      promoCode: row.promo_code,
      holdExpiresAt: row.hold_expires_at,
      paymentExpiresAt: row.payment_expires_at,
      items: JSON.parse(row.items_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getOrder(orderId) {
    return this._mapOrder(this.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId));
  }

  listUserOrders(userId) {
    return this.db
      .prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC')
      .all(userId)
      .map((r) => this._mapOrder(r));
  }

  hasActivePaymentPending(userId, excludeOrderId = null, nowMs = Date.now()) {
    const row = this.db
      .prepare(`
        SELECT COUNT(*) AS cnt FROM orders
        WHERE user_id = ? AND status = ? AND (? IS NULL OR id != ?)
          AND (payment_expires_at IS NULL OR payment_expires_at > ?)
      `)
      .get(userId, OrderStatus.PAYMENT_PENDING, excludeOrderId, excludeOrderId, nowMs);
    return Number(row.cnt) > 0;
  }

  // Atomic Compare-And-Swap transition
  casOrderTransition(orderId, fromStatus, toStatus, patch = {}) {
    const sets = ['status = ?', 'updated_at = ?'];
    const params = [toStatus, patch.updatedAt ?? Date.now()];
    if (patch.paymentExpiresAt !== undefined) {
      sets.push('payment_expires_at = ?');
      params.push(patch.paymentExpiresAt);
    }
    if (patch.discountAmount !== undefined) {
      sets.push('discount_amount = ?');
      params.push(patch.discountAmount);
    }
    if (patch.totalAmount !== undefined) {
      sets.push('total_amount = ?');
      params.push(patch.totalAmount);
    }
    if (patch.promoCode !== undefined) {
      sets.push('promo_code = ?');
      params.push(patch.promoCode);
    }
    params.push(orderId, fromStatus);
    const info = this.db
      .prepare(`UPDATE orders SET ${sets.join(', ')} WHERE id = ? AND status = ?`)
      .run(...params);
    return info.changes === 1;
  }

  // C14: Idempotent webhook payment record
  insertPaymentTxnIdempotent(txn) {
    try {
      this.db
        .prepare(`
          INSERT INTO payment_transactions (id, order_id, gateway, gateway_txn_id, amount, status, paid_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run(txn.id, txn.orderId, txn.gateway, txn.gatewayTxnId, txn.amount, txn.status, txn.paidAt);
      return { inserted: true };
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) {
        return { inserted: false, duplicate: true };
      }
      throw err;
    }
  }

  /**
   * ADR-003 / C11 / C12:
   * Synchronous DB commit of Order Confirmed + Issued Tickets + Standing Capacity CHECK + Transactional Outbox.
   * Second layer of anti-oversell protection guaranteed by SQLite/PostgreSQL ACID constraints.
   */
  syncCommitPaidAndTickets({ orderId, expectedStatuses, tickets, outboxEvent, nowMs }) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const orderRow = this.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
      if (!orderRow || !expectedStatuses.includes(orderRow.status)) {
        this.db.exec('ROLLBACK');
        return { ok: false, reason: 'ORDER_STATE_MISMATCH', currentStatus: orderRow?.status };
      }

      // Check & increment standing zone counters (CHECK constraint enforces sold_count <= capacity)
      const standingCounts = new Map();
      for (const t of tickets) {
        if (!t.seatId) {
          standingCounts.set(t.zoneId, (standingCounts.get(t.zoneId) || 0) + 1);
        }
      }
      for (const [zoneId, qty] of standingCounts.entries()) {
        const res = this.db
          .prepare(`
            UPDATE zone_counters
            SET sold_count = sold_count + ?
            WHERE zone_id = ? AND kind = ? AND sold_count + ? <= capacity
          `)
          .run(qty, zoneId, ZoneKind.STANDING, qty);
        if (res.changes !== 1) {
          this.db.exec('ROLLBACK');
          return { ok: false, reason: 'DB_STANDING_CAPACITY_EXCEEDED' };
        }
      }

      // Insert tickets — partial UNIQUE index blocks any seated oversell
      const insertTicket = this.db.prepare(`
        INSERT INTO tickets
        (id, order_id, event_id, zone_id, seat_id, seat_label, owner_id, face_value, qr_version, signed_payload, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const t of tickets) {
        insertTicket.run(
          t.id,
          t.orderId,
          t.eventId,
          t.zoneId,
          t.seatId || null,
          t.seatLabel,
          t.ownerId,
          t.faceValue,
          t.qrVersion,
          t.signedPayload,
          t.status,
          nowMs
        );
      }

      this.db
        .prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?')
        .run(OrderStatus.CONFIRMED, nowMs, orderId);

      if (outboxEvent) {
        this.db
          .prepare('INSERT INTO outbox_events (id, topic, payload_json, created_at) VALUES (?, ?, ?, ?)')
          .run(outboxEvent.id, outboxEvent.topic, JSON.stringify(outboxEvent.payload), nowMs);
      }

      this.db.exec('COMMIT');
      return { ok: true, tickets };
    } catch (err) {
      this.db.exec('ROLLBACK');
      if (String(err.message).includes('UNIQUE') || String(err.message).includes('CHECK')) {
        return { ok: false, reason: 'DB_ANTI_OVERSELL_CONFLICT' };
      }
      throw err;
    }
  }

  findStalePaymentPending(nowMs) {
    return this.db
      .prepare('SELECT * FROM orders WHERE status = ? AND payment_expires_at <= ?')
      .all(OrderStatus.PAYMENT_PENDING, nowMs)
      .map((r) => this._mapOrder(r));
  }

  findExpiredHeldOrders(nowMs) {
    return this.db
      .prepare('SELECT * FROM orders WHERE status = ? AND hold_expires_at <= ?')
      .all(OrderStatus.HELD, nowMs)
      .map((r) => this._mapOrder(r));
  }

  _mapTicket(row) {
    if (!row) return null;
    return {
      id: row.id,
      orderId: row.order_id,
      eventId: row.event_id,
      zoneId: row.zone_id,
      seatId: row.seat_id,
      seatLabel: row.seat_label,
      ownerId: row.owner_id,
      faceValue: row.face_value,
      qrVersion: row.qr_version,
      signedPayload: row.signed_payload,
      status: row.status,
      createdAt: row.created_at,
    };
  }

  getTicket(ticketId) {
    return this._mapTicket(this.db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId));
  }

  listUserTickets(userId) {
    return this.db
      .prepare('SELECT * FROM tickets WHERE owner_id = ? ORDER BY created_at DESC')
      .all(userId)
      .map((r) => this._mapTicket(r));
  }

  listEventTickets(eventId, zoneId = null) {
    if (zoneId) {
      return this.db
        .prepare('SELECT * FROM tickets WHERE event_id = ? AND zone_id = ?')
        .all(eventId, zoneId)
        .map((r) => this._mapTicket(r));
    }
    return this.db
      .prepare('SELECT * FROM tickets WHERE event_id = ?')
      .all(eventId)
      .map((r) => this._mapTicket(r));
  }

  updateTicket(ticketId, patch) {
    const sets = [];
    const params = [];
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }
    if (patch.ownerId !== undefined) {
      sets.push('owner_id = ?');
      params.push(patch.ownerId);
    }
    if (patch.qrVersion !== undefined) {
      sets.push('qr_version = ?');
      params.push(patch.qrVersion);
    }
    if (patch.signedPayload !== undefined) {
      sets.push('signed_payload = ?');
      params.push(patch.signedPayload);
    }
    params.push(ticketId);
    this.db.prepare(`UPDATE tickets SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  }

  replaceTicketOnTransferOrResale(oldTicketId, newTicket) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('UPDATE tickets SET status = ? WHERE id = ?')
        .run(TicketStatus.REVOKED, oldTicketId);
      this.db
        .prepare(`
          INSERT INTO tickets
          (id, order_id, event_id, zone_id, seat_id, seat_label, owner_id, face_value, qr_version, signed_payload, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          newTicket.id,
          newTicket.orderId,
          newTicket.eventId,
          newTicket.zoneId,
          newTicket.seatId || null,
          newTicket.seatLabel,
          newTicket.ownerId,
          newTicket.faceValue,
          newTicket.qrVersion,
          newTicket.signedPayload,
          newTicket.status,
          newTicket.createdAt
        );
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  createTransfer(t) {
    this.db
      .prepare(`
        INSERT INTO ticket_transfers (id, ticket_id, event_id, from_user_id, recipient_phone, expires_at, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(t.id, t.ticketId, t.eventId, t.fromUserId, t.recipientPhone, t.expiresAt, t.status, t.createdAt);
  }

  getTransfer(id) {
    const r = this.db.prepare('SELECT * FROM ticket_transfers WHERE id = ?').get(id);
    if (!r) return null;
    return {
      id: r.id,
      ticketId: r.ticket_id,
      eventId: r.event_id,
      fromUserId: r.from_user_id,
      recipientPhone: r.recipient_phone,
      expiresAt: r.expires_at,
      status: r.status,
      createdAt: r.created_at,
    };
  }

  updateTransfer(id, status) {
    this.db.prepare('UPDATE ticket_transfers SET status = ? WHERE id = ?').run(status, id);
  }

  cancelPendingTransfersForEvent(eventId) {
    const pending = this.db
      .prepare("SELECT ticket_id FROM ticket_transfers WHERE event_id = ? AND status = 'Pending'")
      .all(eventId);
    this.db
      .prepare("UPDATE ticket_transfers SET status = 'Cancelled' WHERE event_id = ? AND status = 'Pending'")
      .run(eventId);
    for (const row of pending) {
      this.db
        .prepare("UPDATE tickets SET status = 'Active' WHERE id = ? AND status = 'TransferPending'")
        .run(row.ticket_id);
    }
    return pending.length;
  }

  createResaleListing(l) {
    this.db
      .prepare(`
        INSERT INTO resale_listings (id, ticket_id, event_id, seller_id, asking_price, face_value, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(l.id, l.ticketId, l.eventId, l.sellerId, l.askingPrice, l.faceValue, l.status, l.createdAt);
  }

  listActiveResales(eventId = null) {
    const rows = eventId
      ? this.db
          .prepare("SELECT * FROM resale_listings WHERE event_id = ? AND status = 'Active'")
          .all(eventId)
      : this.db.prepare("SELECT * FROM resale_listings WHERE status = 'Active'").all();
    return rows.map((r) => ({
      id: r.id,
      ticketId: r.ticket_id,
      eventId: r.event_id,
      sellerId: r.seller_id,
      askingPrice: r.asking_price,
      faceValue: r.face_value,
      status: r.status,
      createdAt: r.created_at,
    }));
  }

  updateResaleListing(id, status) {
    this.db.prepare('UPDATE resale_listings SET status = ? WHERE id = ?').run(status, id);
  }

  cancelActiveResalesForEvent(eventId) {
    const active = this.db
      .prepare("SELECT ticket_id FROM resale_listings WHERE event_id = ? AND status = 'Active'")
      .all(eventId);
    this.db
      .prepare("UPDATE resale_listings SET status = 'Cancelled' WHERE event_id = ? AND status = 'Active'")
      .run(eventId);
    for (const row of active) {
      this.db
        .prepare("UPDATE tickets SET status = 'Active' WHERE id = ? AND status = 'Listed'")
        .run(row.ticket_id);
    }
    return active.length;
  }

  upsertCheckinRecord(rec) {
    const existing = this.db
      .prepare('SELECT * FROM checkin_records WHERE ticket_id = ? ORDER BY scanned_at ASC LIMIT 1')
      .get(rec.ticketId);
    const isConflict = Boolean(existing && existing.gate_id !== rec.gateId);
    const conflictDetail = isConflict
      ? `DUPLICATE_OFFLINE_SCAN: first at ${existing.gate_id}, again at ${rec.gateId}`
      : null;

    this.db
      .prepare(`
        INSERT INTO checkin_records
        (id, ticket_id, event_id, zone_id, gate_id, scanned_at, offline_flag, conflict_flag, conflict_detail)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        rec.id,
        rec.ticketId,
        rec.eventId,
        rec.zoneId,
        rec.gateId,
        rec.scannedAt,
        rec.offlineFlag ? 1 : 0,
        isConflict ? 1 : 0,
        conflictDetail
      );

    if (!existing) {
      this.db
        .prepare('UPDATE tickets SET status = ? WHERE id = ? AND status = ?')
        .run(TicketStatus.CHECKED_IN, rec.ticketId, TicketStatus.ACTIVE);
    }

    return {
      isFirstScan: !existing,
      conflict: isConflict,
      conflictDetail,
      firstGateId: existing?.gate_id || rec.gateId,
    };
  }

  listCheckinConflicts(eventId = null) {
    const rows = eventId
      ? this.db
          .prepare('SELECT * FROM checkin_records WHERE event_id = ? AND conflict_flag = 1 ORDER BY scanned_at DESC')
          .all(eventId)
      : this.db.prepare('SELECT * FROM checkin_records WHERE conflict_flag = 1 ORDER BY scanned_at DESC').all();
    return rows.map((r) => ({
      id: r.id,
      ticketId: r.ticket_id,
      eventId: r.event_id,
      zoneId: r.zone_id,
      gateId: r.gate_id,
      scannedAt: r.scanned_at,
      offlineFlag: Boolean(r.offline_flag),
      conflictDetail: r.conflict_detail,
    }));
  }

  enqueueOutbox(evt) {
    this.db
      .prepare('INSERT INTO outbox_events (id, topic, payload_json, created_at) VALUES (?, ?, ?, ?)')
      .run(evt.id, evt.topic, JSON.stringify(evt.payload), evt.createdAt);
  }

  fetchPendingOutbox(limit = 50) {
    return this.db
      .prepare('SELECT * FROM outbox_events WHERE dispatched_at IS NULL ORDER BY created_at ASC LIMIT ?')
      .all(limit)
      .map((r) => ({
        id: r.id,
        topic: r.topic,
        payload: JSON.parse(r.payload_json),
        createdAt: r.created_at,
      }));
  }

  markOutboxDispatched(id, nowMs) {
    this.db.prepare('UPDATE outbox_events SET dispatched_at = ? WHERE id = ?').run(nowMs, id);
  }

  markEventProcessedIdempotent(consumer, eventId, nowMs) {
    try {
      this.db
        .prepare('INSERT INTO processed_events (consumer, event_id, processed_at) VALUES (?, ?, ?)')
        .run(consumer, eventId, nowMs);
      return true;
    } catch (err) {
      if (String(err.message).includes('UNIQUE') || String(err.message).includes('PRIMARY')) {
        return false;
      }
      throw err;
    }
  }

  getStorageStats() {
    let bytes = 0;
    if (this.dbPath !== ':memory:' && fs.existsSync(this.dbPath)) {
      bytes = fs.statSync(this.dbPath).size;
      const wal = `${this.dbPath}-wal`;
      if (fs.existsSync(wal)) bytes += fs.statSync(wal).size;
    }
    const tickets = Number(this.db.prepare('SELECT COUNT(*) AS c FROM tickets').get().c);
    const orders = Number(this.db.prepare('SELECT COUNT(*) AS c FROM orders').get().c);
    return { dbPath: this.dbPath, bytes, kb: Number((bytes / 1024).toFixed(1)), orders, tickets };
  }

  listEventOrders(eventId) {
    return this.db
      .prepare('SELECT * FROM orders WHERE event_id = ? ORDER BY created_at DESC LIMIT 200')
      .all(eventId)
      .map((r) => this._mapOrder(r));
  }

  listEventPromos(eventId) {
    return this.db
      .prepare('SELECT * FROM promo_codes WHERE event_id = ? ORDER BY code ASC')
      .all(eventId)
      .map((r) => ({
        code: r.code,
        eventId: r.event_id,
        discountValue: r.discount_value,
        maxUses: r.max_uses,
        usedCount: r.used_count,
      }));
  }

  getEventRevenueReport(eventId) {
    const orders = this.listEventOrders(eventId);
    const tickets = this.listEventTickets(eventId);
    const confirmed = orders.filter((o) => o.status === OrderStatus.CONFIRMED);
    const refunded = orders.filter((o) => o.status === OrderStatus.REFUNDED);
    const grossRevenue = confirmed.reduce((s, o) => s + o.totalAmount, 0);
    const totalDiscount = confirmed.reduce((s, o) => s + o.discountAmount, 0);
    const checkedInCount = tickets.filter((t) => t.status === TicketStatus.CHECKED_IN).length;
    const activeCount = tickets.filter((t) => t.status === TicketStatus.ACTIVE).length;
    return {
      eventId,
      confirmedOrders: confirmed.length,
      refundedOrders: refunded.length,
      grossRevenue,
      platformFee: Math.round(grossRevenue * 0.05),
      netOrganizerPayout: Math.round(grossRevenue * 0.95),
      totalDiscount,
      ticketsIssued: activeCount + checkedInCount,
      checkedInCount,
      promos: this.listEventPromos(eventId),
      recentOrders: orders.slice(0, 30),
      attendees: tickets.slice(0, 100),
    };
  }
}

module.exports = { SqliteOrderRepository };
