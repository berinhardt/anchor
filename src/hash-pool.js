import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { Worker } from 'node:worker_threads';

function defaultPoolSize() {
  const available = typeof os.availableParallelism === 'function'
    ? os.availableParallelism()
    : os.cpus().length;
  return Math.max(1, Math.min(4, available));
}

function makeError(payload) {
  const error = new Error(payload.message ?? 'hash worker failed');
  if (payload.code) error.code = payload.code;
  if (payload.name) error.name = payload.name;
  return error;
}

export class HashPool {
  constructor(options = {}) {
    const requested = options.size ?? defaultPoolSize();
    this.size = Math.max(1, requested);
    this.workers = [];
    this.queue = [];
    this.nextId = 1;
    this.started = false;
    this.closed = false;
    this.microtaskScheduled = false;
    this.inlineActive = 0;
    this.inlineTask = null;
    this.inFlight = new Map();
  }

  hashFile(filePath) {
    if (this.closed) {
      return Promise.reject(new Error('hash pool is closed'));
    }
    const existing = this.inFlight.get(filePath);
    if (existing) return existing;
    const promise = new Promise((resolve, reject) => {
      this.queue.push({ path: filePath, resolve, reject, id: this.nextId++ });
      if (!this.started) {
        if (!this.microtaskScheduled) {
          this.microtaskScheduled = true;
          queueMicrotask(() => {
            this.microtaskScheduled = false;
            if (this.closed) return;
            if (!this.started) {
              if (this.queue.length === 1 && this.inlineActive === 0) {
                this.runInline();
                return;
              }
              this.startWorkers();
            }
            this.pump();
          });
        }
      } else {
        this.pump();
      }
    });
    this.inFlight.set(filePath, promise);
    const clear = () => {
      if (this.inFlight.get(filePath) === promise) {
        this.inFlight.delete(filePath);
      }
    };
    promise.then(clear, clear);
    return promise;
  }

  async hashInlineFile(filePath) {
    const hash = crypto.createHash('sha256');
    await new Promise((resolve, reject) => {
      const stream = fs.createReadStream(filePath);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('error', reject);
      stream.on('end', resolve);
    });
    return hash.digest('hex');
  }

  runInline() {
    const item = this.queue.shift();
    if (!item) return;
    this.inlineActive += 1;
    this.inlineTask = item;
    this.hashInlineFile(item.path)
      .then(
        (sha256) => item.resolve(sha256),
        (error) => item.reject(error),
      )
      .finally(() => {
        this.inlineActive -= 1;
        if (this.inlineTask === item) this.inlineTask = null;
        this.pump();
      });
  }

  startWorkers() {
    if (this.started || this.closed) return;
    this.started = true;
    for (let index = 0; index < this.size; index += 1) {
      const worker = new Worker(new URL('./hash-worker.js', import.meta.url));
      const slot = { worker, busy: false, task: null, dead: false };
      worker.on('message', (message) => this.handleMessage(slot, message));
      worker.on('error', (error) => this.handleWorkerFailure(slot, error));
      worker.on('exit', (code) => {
        if (!this.closed && code !== 0) {
          this.handleWorkerFailure(slot, new Error(`hash worker exited with code ${code}`));
        }
      });
      this.workers.push(slot);
    }
  }

  handleMessage(slot, message) {
    if (!slot.task || message.id !== slot.task.id) return;
    const task = slot.task;
    slot.task = null;
    slot.busy = false;
    if (message.ok) task.resolve(message.sha256);
    else task.reject(makeError(message));
    this.pump();
  }

  handleWorkerFailure(slot, error) {
    if (slot.dead) return;
    slot.dead = true;
    if (slot.task) {
      const task = slot.task;
      slot.task = null;
      slot.busy = false;
      task.reject(error);
    }
    this.pump();
  }

  pump() {
    if (this.closed) return;
    for (const slot of this.workers) {
      if (this.queue.length === 0) return;
      if (slot.dead || slot.busy) continue;
      const task = this.queue.shift();
      slot.busy = true;
      slot.task = task;
      slot.worker.postMessage({ id: task.id, path: task.path });
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    const queued = this.queue.splice(0);
    for (const task of queued) {
      task.reject(new Error('hash pool closed'));
    }
    if (this.inlineTask) {
      this.inlineTask.reject(new Error('hash pool closed'));
      this.inlineTask = null;
    }
    const terminations = [];
    for (const slot of this.workers) {
      if (slot.task) {
        slot.task.reject(new Error('hash pool closed'));
        slot.task = null;
      }
      if (!slot.dead) {
        terminations.push(slot.worker.terminate().catch(() => {}));
      }
    }
    await Promise.allSettled(terminations);
    this.workers = [];
  }
}
