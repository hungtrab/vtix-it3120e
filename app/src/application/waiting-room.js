'use strict';

const { DomainError } = require('../domain/models');

/**
 * UC06 — Virtual Waiting Room Application Service.
 * Depends ONLY on QueueStorePort + OrderRepositoryPort + Clock.
 */
class WaitingRoomService {
  constructor({ queue, repo, clock }) {
    this.queue = queue;
    this.repo = repo;
    this.clock = clock;
  }

  enter(eventId, userId, { captchaToken = 'ok' } = {}) {
    if (!captchaToken) {
      throw new DomainError('CAPTCHA_REQUIRED', 'CAPTCHA verification is required (C03)');
    }
    const ev = this.repo.getEvent(eventId);
    if (!ev) throw new DomainError('EVENT_NOT_FOUND', `Event ${eventId} not found`);
    const isPreOpen = this.clock.now() < ev.saleOpenTime;
    return this.queue.joinQueue(eventId, userId, isPreOpen);
  }

  heartbeat(eventId, userId) {
    return this.queue.heartbeat(eventId, userId);
  }

  openSaleAndShuffle(eventId, seed = null) {
    return this.queue.shufflePreQueue(eventId, seed);
  }

  admitBatch(eventId, count = 10) {
    return this.queue.admitNextBatch(eventId, count);
  }

  status(eventId, userId) {
    return this.queue.getStatus(eventId, userId);
  }
}

module.exports = { WaitingRoomService };
