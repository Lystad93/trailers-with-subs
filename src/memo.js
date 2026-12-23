import fs from 'node:fs';
import path from 'node:path';
import { env, log } from './env.js';

// A small TTL cache with in-flight de-duplication.
export class Memo {
  constructor({ max = 5000 } = {}) {
    this.max = max;
    this.store = new Map();
    this.pending = new Map();
  }

  get(key) {
    const hit = this.store.get(key);
    if (!hit) return undefined;
    if (hit.expires < Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    return hit.value;
  }

  set(key, value, ttlMs) {
    if (this.store.size >= this.max) {
      // Drop the oldest entry (Map keeps insertion order).
      this.store.delete(this.store.keys().next().value);
    }
    this.store.set(key, { value, expires: Date.now() + ttlMs });
  }

  // ttl may be a number or a function of the value (so empty results can expire sooner).
  async wrap(key, ttl, work) {
    const cached = this.get(key);
    if (cached !== undefined) return cached;
    if (this.pending.has(key)) return this.pending.get(key);
    const run = (async () => {
      const value = await work();
      const ttlMs = typeof ttl === 'function' ? ttl(value) : ttl;
      if (ttlMs > 0) this.set(key, value, ttlMs);
      return value;
    })().finally(() => this.pending.delete(key));
    this.pending.set(key, run);
    return run;
  }
}

const SAVE_AFTER_MS = 30 * 1000;
const onDisk = new Set();

// A Memo that outlives a restart, in a file in the cache folder. For values that JSON can hold.
export class DiskMemo extends Memo {
  constructor(name, options) {
    super(options);
    this.name = name;
    this.timer = null;
    onDisk.add(this);
  }

  get file() {
    return path.join(env.cacheDir, `${this.name}.json`);
  }

  load() {
    try {
      const now = Date.now();
      for (const [key, value, expires] of JSON.parse(fs.readFileSync(this.file, 'utf8'))) {
        if (expires > now && !this.store.has(key)) this.store.set(key, { value, expires });
      }
    } catch (err) {
      if (err.code !== 'ENOENT') log.warn(`could not read ${this.name}.json, starting without it: ${err.message}`);
    }
  }

  set(key, value, ttlMs) {
    super.set(key, value, ttlMs);
    // Many changes, one write.
    this.timer ||= setTimeout(() => this.save(), SAVE_AFTER_MS);
    this.timer.unref?.();
  }

  save() {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
    try {
      const now = Date.now();
      const entries = [...this.store].filter(([, e]) => e.expires > now).map(([key, e]) => [key, e.value, e.expires]);
      fs.mkdirSync(env.cacheDir, { recursive: true });
      fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(entries), { mode: 0o600 });
      fs.renameSync(`${this.file}.tmp`, this.file);
    } catch (err) {
      log.warn(`could not save ${this.name}.json: ${err.message}`);
    }
  }
}

export const loadMemos = () => onDisk.forEach((memo) => memo.load());
export const saveMemos = () => onDisk.forEach((memo) => memo.save());
