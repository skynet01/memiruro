/** Short-lived insertion-ordered memo with entry and retained-size limits. */
class BoundedMemo {
  constructor({ ttlMs, maxEntries, maxBytes = Infinity, sizeOf = () => 0 }) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.sizeOf = sizeOf;
    this.entries = new Map();
    this.bytes = 0;
    this.nextSweep = 0;
  }

  get(key) {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (hit.until <= Date.now()) {
      this.delete(key);
      return undefined;
    }
    return hit.value;
  }

  set(key, value, ttlMs = this.ttlMs) {
    const size = this.sizeOf(value, key);
    this.delete(key);
    if (size > this.maxBytes) return;
    const now = Date.now();
    if (now >= this.nextSweep) {
      for (const [id, item] of this.entries) {
        if (item.until <= now) this.delete(id);
      }
      this.nextSweep = now + 60000;
    }
    while (this.entries.size >= this.maxEntries || this.bytes + size > this.maxBytes) {
      this.delete(this.entries.keys().next().value);
    }
    this.entries.set(key, { value, size, until: now + ttlMs });
    this.bytes += size;
  }

  /** Drop expired entries now (sets only sweep once a minute). @returns {number} removed */
  prune(now = Date.now()) {
    let removed = 0;
    for (const [key, item] of this.entries) {
      if (item.until <= now) {
        this.delete(key);
        removed++;
      }
    }
    return removed;
  }

  delete(key) {
    const item = this.entries.get(key);
    if (!item) return;
    this.bytes -= item.size;
    this.entries.delete(key);
  }
}

module.exports = BoundedMemo;
