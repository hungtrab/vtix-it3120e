'use strict';

const crypto = require('node:crypto');
const { QueueStatus, Constants } = require('../domain/models');

/**
 * QueueStorePort adapter (externalized-state semantics identical to Redis).
 * Covers:
 * - C01: Pre-queue randomized shuffle at sale open
 * - C02: 1 queue position per (eventId, userId) across multiple tabs/devices
 * - C04: 5-minute grace window when user closes tab
 * - C05: One-time jti anti-replay for signed admission tokens
 */
class InMemoryQueueAdapter {
  constructor({ clock, signer }) {
    this.clock = clock;
    this.signer = signer;
    // Map<eventId, Map<userId, QueueEntry>>
    this.queues = new Map();
    // Set<jti> consumed one-time tokens
    this.consumedJtis = new Set();
    // Map<eventId, boolean>
    this.shuffled = new Map();
  }

  _eventQueue(eventId) {
    if (!this.queues.has(eventId)) this.queues.set(eventId, new Map());
    return this.queues.get(eventId);
  }

  _pruneStale(eventId) {
    const now = this.clock.now();
    const q = this._eventQueue(eventId);
    const graceMs = Constants.QUEUE_GRACE_SEC * 1000;
    for (const entry of q.values()) {
      if (
        (entry.status === QueueStatus.PRE_QUEUE || entry.status === QueueStatus.QUEUED) &&
        now - entry.lastSeenAt > graceMs
      ) {
        entry.status = QueueStatus.EXPIRED;
      }
      if (entry.status === QueueStatus.ADMITTED && entry.tokenExpiresAt && now > entry.tokenExpiresAt) {
        entry.status = QueueStatus.EXPIRED;
      }
    }
  }

  joinQueue(eventId, userId, isPreOpen = false) {
    this._pruneStale(eventId);
    const now = this.clock.now();
    const q = this._eventQueue(eventId);
    const existing = q.get(userId);

    // C02: Same user opening multiple tabs gets the SAME queue position/token
    if (existing && existing.status !== QueueStatus.EXPIRED && existing.status !== QueueStatus.CONSUMED) {
      existing.lastSeenAt = now;
      return { ...existing, deduplicated: true };
    }

    const activeEntries = [...q.values()].filter(
      (e) => e.status === QueueStatus.PRE_QUEUE || e.status === QueueStatus.QUEUED
    );
    const entry = {
      eventId,
      userId,
      status: isPreOpen ? QueueStatus.PRE_QUEUE : QueueStatus.QUEUED,
      rank: activeEntries.length + 1,
      joinedAt: now,
      lastSeenAt: now,
      token: null,
      tokenJti: null,
      tokenExpiresAt: null,
    };
    q.set(userId, entry);
    return { ...entry, deduplicated: false };
  }

  heartbeat(eventId, userId) {
    this._pruneStale(eventId);
    const entry = this._eventQueue(eventId).get(userId);
    if (!entry) return null;
    if (entry.status !== QueueStatus.EXPIRED) {
      entry.lastSeenAt = this.clock.now();
    }
    return { ...entry };
  }

  // C01: Deterministic/cryptographic Fisher-Yates shuffle of pre-queue entries at sale open
  shufflePreQueue(eventId, seed = null) {
    this._pruneStale(eventId);
    const q = this._eventQueue(eventId);
    const waiting = [...q.values()].filter(
      (e) => e.status === QueueStatus.PRE_QUEUE || e.status === QueueStatus.QUEUED
    );

    // Deterministic seeded PRNG if seed provided (for reproducible tests), else crypto random
    let s = seed !== null ? Number(seed) >>> 0 : null;
    const nextRand = () => {
      if (s === null) return crypto.randomInt(0, 1_000_000) / 1_000_000;
      s = (1664525 * s + 1013904223) >>> 0;
      return s / 0x100000000;
    };

    for (let i = waiting.length - 1; i > 0; i--) {
      const j = Math.floor(nextRand() * (i + 1));
      [waiting[i], waiting[j]] = [waiting[j], waiting[i]];
    }
    waiting.forEach((entry, idx) => {
      entry.status = QueueStatus.QUEUED;
      entry.rank = idx + 1;
    });
    this.shuffled.set(eventId, true);
    return waiting.map((e) => ({ userId: e.userId, rank: e.rank }));
  }

  admitNextBatch(eventId, count = 10) {
    this._pruneStale(eventId);
    const now = this.clock.now();
    const q = this._eventQueue(eventId);
    const queued = [...q.values()]
      .filter((e) => e.status === QueueStatus.QUEUED)
      .sort((a, b) => a.rank - b.rank)
      .slice(0, count);

    const admitted = [];
    for (const entry of queued) {
      const jti = crypto.randomUUID();
      const expMs = now + Constants.ADMISSION_TOKEN_TTL_SEC * 1000;
      const token = this.signer.signAdmissionToken({
        jti,
        eventId,
        userId: entry.userId,
        expMs,
      });
      entry.status = QueueStatus.ADMITTED;
      entry.tokenJti = jti;
      entry.token = token;
      entry.tokenExpiresAt = expMs;
      admitted.push({ ...entry });
    }
    return admitted;
  }

  getStatus(eventId, userId) {
    this._pruneStale(eventId);
    const q = this._eventQueue(eventId);
    const entry = q.get(userId);
    const totalQueued = [...q.values()].filter(
      (e) => e.status === QueueStatus.PRE_QUEUE || e.status === QueueStatus.QUEUED
    ).length;
    if (!entry) return { inQueue: false, totalQueued };
    const ahead =
      entry.status === QueueStatus.QUEUED || entry.status === QueueStatus.PRE_QUEUE
        ? [...q.values()].filter(
            (e) =>
              (e.status === QueueStatus.QUEUED || e.status === QueueStatus.PRE_QUEUE) &&
              e.rank < entry.rank
          ).length
        : 0;
    return {
      inQueue: true,
      ...entry,
      ahead,
      totalQueued,
    };
  }

  // C05: Verify signature + owner + event + TTL + one-time consumption
  consumeTokenOnce(token, userId, eventId) {
    const now = this.clock.now();
    const check = this.signer.verifyAdmissionToken(token, userId, eventId, now);
    if (!check.valid) return { ok: false, reason: check.reason };
    const { jti } = check.claims;
    if (this.consumedJtis.has(jti)) {
      return { ok: false, reason: 'TOKEN_ALREADY_USED' };
    }
    this.consumedJtis.add(jti);
    const entry = this._eventQueue(eventId).get(userId);
    if (entry && entry.tokenJti === jti) {
      entry.status = QueueStatus.CONSUMED;
    }
    return { ok: true, jti };
  }
}

module.exports = { InMemoryQueueAdapter };
