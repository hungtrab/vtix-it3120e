'use strict';

/**
 * Injectable clock for deterministic TTL, T-24h freeze, and T+7 settlement testing.
 */
class Clock {
  constructor(initialMs = null) {
    this._offsetMs = initialMs === null ? 0 : initialMs - Date.now();
    this._frozenMs = null;
  }

  now() {
    return this._frozenMs !== null ? this._frozenMs : Date.now() + this._offsetMs;
  }

  advanceSeconds(sec) {
    if (this._frozenMs !== null) {
      this._frozenMs += sec * 1000;
    } else {
      this._offsetMs += sec * 1000;
    }
    return this.now();
  }

  freeze(ms = this.now()) {
    this._frozenMs = ms;
  }

  unfreeze() {
    if (this._frozenMs !== null) {
      this._offsetMs = this._frozenMs - Date.now();
      this._frozenMs = null;
    }
  }
}

module.exports = { Clock };
