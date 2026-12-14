'use strict';

/**
 * Lightweight, zero-dependency Token-Bucket Rate Limiter (App-Tier Defense-in-Depth).
 * Complements Nginx IP rate limiting by enforcing per-userId and per-IP quotas
 * across distributed/proxied clients. Easily swappable to Redis Lua script for multi-pod.
 */
class TokenBucketRateLimiter {
  constructor({ clock = { now: () => Date.now() } } = {}) {
    this.clock = clock;
    // Map<bucketKey, { tokens, lastRefillMs }>
    this.buckets = new Map();
  }

  /**
   * @param {string} key         Unique bucket key (e.g. "auth:1.2.3.4" or "hold:alice@gmail.com")
   * @param {number} capacity    Max burst tokens
   * @param {number} refillPerSec Sustained refill rate (tokens per second)
   */
  consume(key, { capacity, refillPerSec }) {
    const now = this.clock.now();
    let b = this.buckets.get(key);
    if (!b) {
      b = { tokens: capacity, lastRefillMs: now };
      this.buckets.set(key, b);
    } else {
      const elapsedSec = Math.max(0, (now - b.lastRefillMs) / 1000);
      b.tokens = Math.min(capacity, b.tokens + elapsedSec * refillPerSec);
      b.lastRefillMs = now;
    }

    if (b.tokens >= 1) {
      b.tokens -= 1;
      return {
        allowed: true,
        remaining: Math.floor(b.tokens),
        retryAfterSec: 0,
      };
    }

    const deficit = 1 - b.tokens;
    const retryAfterSec = Math.max(1, Math.ceil(deficit / Math.max(refillPerSec, 0.0001)));
    return {
      allowed: false,
      remaining: 0,
      retryAfterSec,
    };
  }

  reset() {
    this.buckets.clear();
  }
}

module.exports = { TokenBucketRateLimiter };
