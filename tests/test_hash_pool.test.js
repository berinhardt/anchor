import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HashPool } from '../src/hash-pool.js';
import {
  ObservationCache,
  ObservationMetrics,
  observePath,
} from '../src/observations.js';
import { makeTempDir } from './helpers.js';

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function makeCountingPool(overrides = {}) {
  return {
    calls: 0,
    async hashFile(absPath) {
      this.calls += 1;
      if (overrides.onHash) return overrides.onHash.call(this, absPath);
      return sha256Hex(fs.readFileSync(absPath));
    },
  };
}

test('hash pool singleflights duplicate in-flight paths', async () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'shared.bin');
  fs.writeFileSync(file, Buffer.alloc(256 * 1024, 3));
  const pool = new HashPool({ size: 2 });
  try {
    const first = pool.hashFile(file);
    const second = pool.hashFile(file);
    assert.equal(first, second);
    const [firstDigest, secondDigest] = await Promise.all([first, second]);
    assert.equal(firstDigest, sha256Hex(fs.readFileSync(file)));
    assert.equal(secondDigest, firstDigest);

    const later = pool.hashFile(file);
    assert.notEqual(later, first);
    assert.equal(await later, firstDigest);
  } finally {
    await pool.close();
  }
});

test('hash pool digests match inline SHA-256 for deterministic parallel file sets', async () => {
  const dir = makeTempDir();
  const files = [];
  const expected = new Map();
  for (let index = 0; index < 12; index += 1) {
    const file = path.join(dir, `file-${String(index).padStart(2, '0')}.bin`);
    const content = Buffer.alloc(64 * 1024 + index * 137, index + 1);
    fs.writeFileSync(file, content);
    files.push(file);
    expected.set(file, sha256Hex(content));
  }

  const pool = new HashPool();
  try {
    assert.ok(pool.size >= 1 && pool.size <= 4);
    const singleDigest = await pool.hashFile(files[0]);
    assert.equal(singleDigest, expected.get(files[0]));

    const parallelDigests = await Promise.all(files.map((file) => pool.hashFile(file)));
    assert.deepEqual(
      parallelDigests,
      files.map((file) => expected.get(file)),
    );

    const repeated = await Promise.all(files.map((file) => pool.hashFile(file)));
    assert.deepEqual(repeated, parallelDigests);
  } finally {
    await pool.close();
  }
});

test('hash pool closes idempotently and rejects new or pending requests', async () => {
  const dir = makeTempDir();
  const files = [];
  for (let index = 0; index < 4; index += 1) {
    const file = path.join(dir, `pending-${index}.bin`);
    fs.writeFileSync(file, Buffer.alloc(32 * 1024, index));
    files.push(file);
  }
  const pool = new HashPool({ size: 2 });
  const pending = files.map((file) => pool.hashFile(file));
  await pool.close();
  await pool.close();
  const settled = await Promise.allSettled(pending);
  assert.equal(settled.every((result) => result.status === 'rejected'), true);
  await assert.rejects(pool.hashFile(files[0]), /closed/i);
});

test('run-scoped observation cache reuses validated hashes and rehashes on fingerprint change', async () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'dep.txt');
  fs.writeFileSync(file, 'alpha');
  const obsCache = new ObservationCache();
  const metrics = new ObservationMetrics();
  const hashPool = makeCountingPool();

  const first = await observePath(file, ['content'], obsCache, hashPool, metrics);
  assert.equal(first.state, 'observed');
  assert.equal(first.facets.content.sha256, sha256Hex('alpha'));
  assert.equal(hashPool.calls, 1);
  assert.equal(metrics.hashed, 1);
  assert.equal(metrics.reused, 0);

  const second = await observePath(file, ['content'], obsCache, hashPool, metrics);
  assert.equal(second.state, 'observed');
  assert.equal(second.facets.content.sha256, sha256Hex('alpha'));
  assert.equal(hashPool.calls, 1);
  assert.equal(metrics.hashed, 1);
  assert.equal(metrics.reused, 1);

  fs.writeFileSync(file, 'beta-with-new-length');
  const third = await observePath(file, ['content'], obsCache, hashPool, metrics);
  assert.equal(third.state, 'observed');
  assert.equal(third.facets.content.sha256, sha256Hex('beta-with-new-length'));
  assert.equal(hashPool.calls, 2);
  assert.equal(metrics.hashed, 2);
  assert.equal(metrics.reused, 1);
});

test('NOTEXIST results are re-probed instead of memoized', async () => {
  const dir = makeTempDir();
  const missing = path.join(dir, 'later.txt');
  const obsCache = new ObservationCache();
  const metrics = new ObservationMetrics();
  const hashPool = makeCountingPool();

  const first = await observePath(missing, 'auto', obsCache, hashPool, metrics);
  assert.equal(first.state, 'observed');
  assert.equal(first.facets.existence, 'NOTEXIST');
  assert.equal(metrics.probed, 1);
  assert.equal(obsCache.entries.has(missing), false);

  const second = await observePath(missing, 'auto', obsCache, hashPool, metrics);
  assert.equal(second.state, 'observed');
  assert.equal(second.facets.existence, 'NOTEXIST');
  assert.equal(metrics.probed, 2);
  assert.equal(obsCache.entries.has(missing), false);

  fs.writeFileSync(missing, 'created');
  const third = await observePath(missing, 'auto', obsCache, hashPool, metrics);
  assert.equal(third.state, 'observed');
  assert.equal(third.facets.content.sha256, sha256Hex('created'));
  assert.equal(hashPool.calls, 1);
  assert.equal(metrics.hashed, 1);
});

test('content whose fingerprint changes during a read retries once and records the stable content', async () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'racing.txt');
  fs.writeFileSync(file, 'one');
  const obsCache = new ObservationCache();
  const metrics = new ObservationMetrics();
  const hashPool = makeCountingPool({
    async onHash(absPath) {
      const content = fs.readFileSync(absPath);
      const digest = sha256Hex(content);
      if (this.calls === 1) {
        fs.writeFileSync(absPath, 'two-longer');
      }
      return digest;
    },
  });

  const result = await observePath(file, 'auto', obsCache, hashPool, metrics);
  assert.equal(result.state, 'observed');
  assert.equal(result.facets.content.sha256, sha256Hex('two-longer'));
  assert.equal(hashPool.calls, 2);
  assert.equal(metrics.hashed, 1);

  const followUpPool = makeCountingPool();
  const followUpMetrics = new ObservationMetrics();
  const reused = await observePath(
    file,
    'auto',
    obsCache,
    followUpPool,
    followUpMetrics,
  );
  assert.equal(reused.state, 'observed');
  assert.equal(reused.facets.content.sha256, sha256Hex('two-longer'));
  assert.equal(followUpPool.calls, 0);
  assert.equal(followUpMetrics.reused, 1);
});

test('content that keeps changing across both attempts is marked unstable and not memoized', async () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'unstable.txt');
  fs.writeFileSync(file, 'base');
  const obsCache = new ObservationCache();
  const metrics = new ObservationMetrics();
  const hashPool = makeCountingPool({
    async onHash(absPath) {
      const content = fs.readFileSync(absPath);
      const digest = sha256Hex(content);
      fs.writeFileSync(absPath, `${content}x`);
      return digest;
    },
  });

  const result = await observePath(file, 'auto', obsCache, hashPool, metrics);
  assert.equal(result.state, 'unstable');
  assert.equal(hashPool.calls, 2);
  assert.equal(metrics.hashed, 0);
  assert.equal(obsCache.entries.has(file), false);
});

test('metadata probe retries once when its fingerprint changes during the probe', async () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'meta-race.txt');
  fs.writeFileSync(file, 'metadata');
  const obsCache = new ObservationCache();
  const metrics = new ObservationMetrics();
  const hashPool = makeCountingPool();

  const originalLstatSync = fs.lstatSync;
  let lstatCalls = 0;
  fs.lstatSync = function patchedLstatSync(target, options) {
    const stat = originalLstatSync.call(this, target, options);
    if (target === file) {
      lstatCalls += 1;
      if (lstatCalls === 1) fs.chmodSync(file, 0o600);
    }
    return stat;
  };
  try {
    const result = await observePath(file, ['metadata'], obsCache, hashPool, metrics);
    assert.equal(result.state, 'observed');
    assert.equal(result.facets.metadata.mode, 0o600);
    assert.equal(metrics.probed, 1);
    assert.ok(lstatCalls >= 4);
  } finally {
    fs.lstatSync = originalLstatSync;
  }
});

test('directory digests and metadata probes are memoized and invalidated by stat changes', async () => {
  const dir = makeTempDir();
  const watched = path.join(dir, 'watched');
  fs.mkdirSync(watched);
  fs.writeFileSync(path.join(watched, 'a.txt'), 'one');
  const file = path.join(dir, 'probe.txt');
  fs.writeFileSync(file, 'probe');
  const obsCache = new ObservationCache();
  const metrics = new ObservationMetrics();
  const hashPool = makeCountingPool();

  const dirFirst = await observePath(watched, 'auto', obsCache, hashPool, metrics);
  assert.equal(dirFirst.state, 'observed');
  assert.match(dirFirst.facets.directory.sha256, /^[0-9a-f]{64}$/);
  assert.equal(metrics.hashed, 1);

  const dirSecond = await observePath(watched, 'auto', obsCache, hashPool, metrics);
  assert.equal(dirSecond.state, 'observed');
  assert.equal(dirSecond.facets.directory.sha256, dirFirst.facets.directory.sha256);
  assert.equal(metrics.hashed, 1);
  assert.equal(metrics.reused, 1);

  fs.writeFileSync(path.join(watched, 'b.txt'), 'new');
  const bumped = new Date(Date.now() + 2000);
  fs.utimesSync(watched, bumped, bumped);
  const dirThird = await observePath(watched, 'auto', obsCache, hashPool, metrics);
  assert.equal(dirThird.state, 'observed');
  assert.notEqual(dirThird.facets.directory.sha256, dirFirst.facets.directory.sha256);
  assert.equal(metrics.hashed, 2);

  const metaFirst = await observePath(file, ['metadata'], obsCache, hashPool, metrics);
  assert.equal(metaFirst.state, 'observed');
  assert.equal(metaFirst.facets.metadata.type, 'file');
  assert.equal(metrics.probed, 1);
  const metaSecond = await observePath(file, ['metadata'], obsCache, hashPool, metrics);
  assert.equal(metaSecond.state, 'observed');
  assert.equal(metaSecond.facets.metadata.mode, metaFirst.facets.metadata.mode);
  assert.equal(metrics.probed, 1);
  assert.equal(metrics.reused, 2);

  fs.chmodSync(file, 0o600);
  const metaThird = await observePath(file, ['metadata'], obsCache, hashPool, metrics);
  assert.equal(metaThird.state, 'observed');
  assert.notEqual(metaThird.facets.metadata.mode, metaFirst.facets.metadata.mode);
  assert.equal(metrics.probed, 2);
});
