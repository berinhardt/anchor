import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRepositoryContext } from '../src/repository.js';
import { loadManifest } from '../src/manifest.js';
import { runManifest } from '../src/runner.js';
import {
  makeTempDir,
  writeManifest,
  runAnchor,
  parseRunLine,
  parseSummary,
  readOnlyRecords,
  findCacheRecords,
} from './helpers.js';

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function msField(run, name) {
  const raw = run.fields[name];
  assert.equal(typeof raw, 'string', `missing field ${name}`);
  assert.match(raw, /^-?\d+(?:\.\d+)?ms$/);
  return Number(raw.slice(0, -2));
}

function countField(run, name) {
  const value = Number(run.fields[name]);
  assert.equal(Number.isInteger(value), true, `field ${name} is not an integer`);
  return value;
}

function contentDependencyCount(record) {
  return record.dependencies.filter((dependency) => dependency.facets?.content).length;
}

async function runManifestWithPool(dir, home, hashPool, command = 'true') {
  const manifestPath = path.join(dir, 'tests.anchor');
  const repository = createRepositoryContext(manifestPath, { cwd: dir, home });
  const manifest = loadManifest(repository.manifestPath, repository);
  const out = [];
  const err = [];
  const result = await runManifest({
    repository,
    manifest,
    hashTimeMs: 0,
    hashPool,
    writeOut: (line) => out.push(line),
    writeErr: (line) => err.push(line),
  });
  return {
    result,
    stdout: out.join('\n'),
    stderr: err.join('\n'),
    repository,
    manifest,
  };
}

test('per-test reports separate saved/check/hash timings and counts with matching summary totals', () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.writeFileSync(path.join(dir, 'shared.bin'), Buffer.alloc(96 * 1024, 9));
  writeManifest(dir, {
    'printf x >> runs.txt': {
      target: ['shared.bin', 'missing.txt'],
    },
    'printf y >> runs2.txt': {
      target: ['shared.bin', 'missing.txt'],
    },
  });

  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  const firstRuns = parseRunLine(first.stdout);
  assert.equal(firstRuns.length, 2);
  assert.equal(firstRuns[0].action, 'RUN');
  assert.equal(firstRuns[0].status, 'PASS');
  assert.ok(msField(firstRuns[0], 'duration') >= 0);
  assert.ok(msField(firstRuns[0], 'hash') > 0);
  assert.ok(msField(firstRuns[0], 'check') >= msField(firstRuns[0], 'hash'));
  assert.equal(firstRuns[1].action, 'RUN');
  assert.equal(firstRuns[1].status, 'PASS');
  assert.ok(msField(firstRuns[1], 'duration') >= 0);
  assert.ok(msField(firstRuns[1], 'check') >= msField(firstRuns[1], 'hash'));

  const records = new Map(
    readOnlyRecords(home).map((entry) => [entry.record.commandIdentity, entry.record]),
  );
  assert.equal(records.size, 2);
  assert.equal(
    countField(firstRuns[0], 'hashed'),
    contentDependencyCount(records.get('printf x >> runs.txt')),
  );
  assert.equal(countField(firstRuns[0], 'reused'), 0);
  assert.ok(countField(firstRuns[0], 'probed') >= 1);
  assert.equal(countField(firstRuns[1], 'hashed'), 0);
  assert.ok(
    countField(firstRuns[1], 'reused') >=
      contentDependencyCount(records.get('printf y >> runs2.txt')),
  );
  assert.ok(countField(firstRuns[1], 'probed') >= 1);

  const firstSummary = parseSummary(first.stdout);
  assert.equal(firstSummary.run, 2);
  assert.equal(firstSummary.failed, 0);
  assert.equal(firstSummary.skipped, 0);
  assert.equal(firstSummary.saved, 0);
  assert.ok(firstSummary.check >= firstSummary.hash);
  assert.ok(firstSummary.hash > 0);
  assert.ok(Math.abs(firstSummary['net-saved'] + firstSummary.check) < 0.002);
  assert.ok(
    Math.abs(
      firstSummary.check -
        (msField(firstRuns[0], 'check') + msField(firstRuns[1], 'check')),
    ) < 0.002,
  );

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  const secondRuns = parseRunLine(second.stdout);
  assert.equal(secondRuns.length, 2);
  for (const [index, command] of [
    [0, 'printf x >> runs.txt'],
    [1, 'printf y >> runs2.txt'],
  ]) {
    const run = secondRuns[index];
    assert.equal(run.action, 'SKIP');
    assert.equal(run.fields.reason, 'unchanged');
    assert.ok(
      Math.abs(msField(run, 'saved') - Number(records.get(command).durationMs.toFixed(3))) <
        0.002,
    );
    assert.ok(msField(run, 'check') >= msField(run, 'hash'));
  }
  assert.ok(msField(secondRuns[0], 'hash') > 0);
  assert.equal(msField(secondRuns[1], 'hash'), 0);
  assert.equal(
    countField(secondRuns[0], 'hashed'),
    contentDependencyCount(records.get('printf x >> runs.txt')),
  );
  assert.equal(countField(secondRuns[0], 'reused'), 0);
  assert.ok(countField(secondRuns[0], 'probed') >= 1);
  assert.equal(countField(secondRuns[1], 'hashed'), 0);
  assert.ok(
    countField(secondRuns[1], 'reused') >=
      contentDependencyCount(records.get('printf y >> runs2.txt')),
  );
  assert.ok(countField(secondRuns[1], 'probed') >= 1);

  const secondSummary = parseSummary(second.stdout);
  assert.equal(secondSummary.run, 0);
  assert.equal(secondSummary.failed, 0);
  assert.equal(secondSummary.skipped, 2);
  const expectedSaved =
    Number(records.get('printf x >> runs.txt').durationMs) +
    Number(records.get('printf y >> runs2.txt').durationMs);
  assert.ok(Math.abs(secondSummary.saved - expectedSaved) < 0.004);
  assert.ok(secondSummary.saved > 0);
  assert.ok(secondSummary.hash > 0);
  assert.ok(secondSummary.check >= secondSummary.hash);
  assert.ok(
    Math.abs(
      secondSummary.check -
        (msField(secondRuns[0], 'check') + msField(secondRuns[1], 'check')),
    ) < 0.004,
  );
  assert.ok(
    Math.abs(
      secondSummary.hash -
        (msField(secondRuns[0], 'hash') + msField(secondRuns[1], 'hash')),
    ) < 0.004,
  );
  assert.ok(
    Math.abs(
      secondSummary['net-saved'] - (secondSummary.saved - secondSummary.check),
    ) < 0.004,
  );
});

test('parallel hashing reports wall-clock hash time inside dependency-check time', async () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  const files = [];
  for (let index = 0; index < 8; index += 1) {
    const name = `file-${index}.bin`;
    fs.writeFileSync(path.join(dir, name), Buffer.alloc(4096 + index, index));
    files.push(name);
  }
  writeManifest(dir, {
    true: {
      target: files,
    },
  });

  const delayMs = 50;
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  const hashPool = {
    async hashFile(absPath) {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return sha256Hex(fs.readFileSync(absPath));
      } finally {
        active -= 1;
      }
    },
  };

  const { result, stdout, stderr } = await runManifestWithPool(dir, home, hashPool);
  assert.equal(result.exitCode, 0, stderr);
  const record = readOnlyRecords(home)[0].record;
  assert.ok(calls >= files.length);
  assert.equal(calls, contentDependencyCount(record));
  assert.ok(maxActive >= 2, `expected parallel hashing, maxActive=${maxActive}`);

  const runs = parseRunLine(stdout);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'PASS');
  assert.equal(countField(runs[0], 'hashed'), calls);
  const hashMs = msField(runs[0], 'hash');
  const checkMs = msField(runs[0], 'check');
  assert.ok(hashMs >= delayMs * 0.5);
  assert.ok(hashMs < delayMs * files.length * 0.75);
  assert.ok(checkMs >= hashMs);

  const summary = parseSummary(stdout);
  assert.equal(summary.run, 1);
  assert.equal(summary.saved, 0);
  assert.ok(summary.hash >= delayMs * 0.5);
  assert.ok(summary.hash < delayMs * files.length * 0.75);
  assert.ok(summary.check >= summary.hash);
  assert.ok(Math.abs(summary['net-saved'] + summary.check) < 0.002);
});

test('reported check and hash times exclude test execution duration', async () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'content');
  writeManifest(dir, {
    'sleep 0.2': {
      target: ['dep.txt'],
    },
  });

  const hashPool = {
    async hashFile(absPath) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return sha256Hex(fs.readFileSync(absPath));
    },
  };
  const { result, stdout, stderr } = await runManifestWithPool(dir, home, hashPool);
  assert.equal(result.exitCode, 0, stderr);
  const runs = parseRunLine(stdout);
  assert.equal(runs.length, 1);
  const durationMs = msField(runs[0], 'duration');
  const checkMs = msField(runs[0], 'check');
  const hashMs = msField(runs[0], 'hash');
  assert.ok(durationMs >= 150);
  assert.ok(hashMs >= 5);
  assert.ok(checkMs >= hashMs);
  assert.ok(checkMs < durationMs);
});

test('unstable observations invalidate prior records while the test still executes safely', async () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  const dep = path.join(dir, 'dep.txt');
  fs.writeFileSync(dep, 'stable');
  writeManifest(dir, {
    'printf z >> runs.txt': {
      target: ['dep.txt'],
    },
  });

  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(findCacheRecords(home).length, 1);
  assert.equal(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), 'z');

  const hashPool = {
    calls: 0,
    depCalls: 0,
    async hashFile(absPath) {
      this.calls += 1;
      const content = fs.readFileSync(absPath);
      const digest = sha256Hex(content);
      if (path.resolve(absPath) === path.resolve(dep)) {
        this.depCalls += 1;
        fs.writeFileSync(absPath, `${content}-${this.depCalls}`);
      }
      return digest;
    },
  };
  const { result, stdout, stderr } = await runManifestWithPool(
    dir,
    home,
    hashPool,
  );
  assert.equal(result.exitCode, 0, stderr);
  assert.equal(hashPool.depCalls, 4);
  assert.ok(hashPool.calls >= hashPool.depCalls);
  const runs = parseRunLine(stdout);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].action, 'RUN');
  assert.equal(runs[0].status, 'PASS');
  assert.match(runs[0].fields.reason, /^dependency-changed\(/);
  assert.match(stderr, /anchor: warning/i);
  assert.match(stderr, /incomplete|unstable/i);
  assert.equal(findCacheRecords(home).length, 0);
  assert.match(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), /^z+$/);
  assert.ok(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8').length >= 2);

  const after = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(after.status, 0, after.stderr);
  const afterRuns = parseRunLine(after.stdout);
  assert.equal(afterRuns[0].action, 'RUN');
  assert.equal(afterRuns[0].fields.reason, 'no-valid-record');
  assert.equal(findCacheRecords(home).length, 1);
});
