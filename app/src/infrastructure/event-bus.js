'use strict';

/**
 * Transactional Outbox Event Bus (ADR-004):
 * At-least-once delivery from DB outbox table + per-consumer idempotency table.
 */
class OutboxEventBus {
  constructor({ repo, clock }) {
    this.repo = repo;
    this.clock = clock;
    this.handlers = new Map(); // topic -> [{ consumer, fn }]
    this.deliveryLog = [];
  }

  subscribe(topic, consumer, fn) {
    if (!this.handlers.has(topic)) this.handlers.set(topic, []);
    this.handlers.get(topic).push({ consumer, fn });
  }

  publish(topic, payload, id = `EVT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`) {
    this.repo.enqueueOutbox({ id, topic, payload, createdAt: this.clock.now() });
    return id;
  }

  async dispatchPendingOutbox() {
    const pending = this.repo.fetchPendingOutbox(100);
    let dispatched = 0;
    for (const evt of pending) {
      const subs = this.handlers.get(evt.topic) || [];
      for (const sub of subs) {
        const isFirst = this.repo.markEventProcessedIdempotent(sub.consumer, evt.id, this.clock.now());
        if (!isFirst) continue;
        await sub.fn(evt.payload, evt);
        this.deliveryLog.push({
          eventId: evt.id,
          topic: evt.topic,
          consumer: sub.consumer,
          at: this.clock.now(),
        });
      }
      this.repo.markOutboxDispatched(evt.id, this.clock.now());
      dispatched++;
    }
    return dispatched;
  }
}

module.exports = { OutboxEventBus };
