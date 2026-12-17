import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HashPool } from '../src/hash-pool.js';
import { cacheRecordPath } from '../src/cache.js';
import { loadManifest } from '../src/manifest.js';
import { createRepositoryContext } from '../src/repository.js';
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

function testFields(run) {
  return {
    hashed: Number(run.fields.hashed ?? 0),
    reused: Number(run.fields.reused ?? 0),
    probed: Number(run.fields.probed ?? 0),
  };
}

function contentDependencies(record) {
  return record.dependencies.filter((dependency) => dependency.facets?.content);
}

function contentDependencyCount(record) {
  return contentDependencies(record).length;
}

function findDependency(record, name) {
  return record.dependencies.find(
    (dependency) =>
      path.basename(dependency.path) === name ||
      dependency.path === name ||
      dependency.path.endsWith(`/${name}`),
  );
}

test('first run records, unchanged rerun skips, and reports saved/check/hash timings and counts', () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'alpha');
  writeManifest(dir, {
    'printf x >> runs.txt': {
      target: ['dep.txt'],
    },
  });

  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), 'x');
  const firstRuns = parseRunLine(first.stdout);
  assert.equal(firstRuns.length, 1);
  assert.equal(firstRuns[0].action, 'RUN');
  assert.equal(firstRuns[0].status, 'PASS');
  assert.equal(firstRuns[0].fields.reason, 'no-valid-record');

  const records = readOnlyRecords(home);
  assert.equal(records.length, 1);
  const record = records[0].record;
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.commandIdentity, 'printf x >> runs.txt');
  assert.match(record.replacementMapHash, /^[0-9a-f]{64}$/);
  assert.ok(record.durationMs >= 0);
  assert.equal(record.passed, undefined);
  assert.equal(testFields(firstRuns[0]).hashed, contentDependencyCount(record));
  const declaredDep = findDependency(record, 'dep.txt');
  assert.ok(declaredDep);
  assert.equal(declaredDep.facets.content.sha256, sha256Hex('alpha'));
  assert.equal(findCacheRecords(home).some((file) => file.endsWith('.tmp')), false);

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), 'x');
  const secondRuns = parseRunLine(second.stdout);
  assert.equal(secondRuns.length, 1);
  assert.equal(secondRuns[0].action, 'SKIP');
  assert.equal(secondRuns[0].fields.reason, 'unchanged');
  assert.equal(testFields(secondRuns[0]).hashed, contentDependencyCount(record));
  assert.equal(Number(secondRuns[0].fields.saved.slice(0, -2)), Number(record.durationMs.toFixed(3)));
  assert.ok(Number(secondRuns[0].fields.check.slice(0, -2)) >= 0);
  assert.ok(Number(secondRuns[0].fields.hash.slice(0, -2)) >= 0);

  const summary = parseSummary(second.stdout);
  assert.equal(summary.run, 0);
  assert.equal(summary.failed, 0);
  assert.equal(summary.skipped, 1);
  assert.ok(Math.abs(summary.saved - record.durationMs) < 0.002);
  assert.ok(summary.check >= 0);
  assert.ok(summary.hash >= 0);
  assert.ok(Math.abs(summary['net-saved'] - (summary.saved - summary.check)) < 0.002);
});

test('changed content reruns and unchanged content then skips', () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'one');
  writeManifest(dir, {
    'printf x >> runs.txt': {
      target: ['dep.txt'],
    },
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);

  fs.writeFileSync(path.join(dir, 'dep.txt'), 'two');
  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'RUN');
  assert.match(second.stdout, /reason=dependency-changed\([^)]*dep\.txt\)/);
  assert.equal(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), 'xx');

  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(parseRunLine(third.stdout)[0].action, 'SKIP');
  assert.equal(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), 'xx');
});

test('absent dependencies are probed, rerun when created, and rerun when removed again', () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  writeManifest(dir, {
    'printf x >> runs.txt': {
      target: ['missing.txt'],
    },
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(parseRunLine(first.stdout)[0].action, 'RUN');
  const record = readOnlyRecords(home)[0].record;
  const missingDep = findDependency(record, 'missing.txt');
  assert.ok(missingDep);
  assert.equal(missingDep.facets.existence, 'NOTEXIST');

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'SKIP');
  assert.ok(testFields(parseRunLine(second.stdout)[0]).probed >= 1);
  assert.equal(parseRunLine(second.stdout)[0].fields.reason, 'unchanged');

  fs.writeFileSync(path.join(dir, 'missing.txt'), 'created');
  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(parseRunLine(third.stdout)[0].action, 'RUN');
  assert.match(third.stdout, /dependency-changed\([^)]*missing\.txt\)/);

  fs.unlinkSync(path.join(dir, 'missing.txt'));
  const fourth = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(fourth.status, 0, fourth.stderr);
  assert.equal(parseRunLine(fourth.stdout)[0].action, 'RUN');
  const fifth = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(fifth.status, 0, fifth.stderr);
  assert.equal(parseRunLine(fifth.stdout)[0].action, 'SKIP');
  assert.equal(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), 'xxx');
});

test('directory dependencies track names and entry types, not file contents', () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  const watched = path.join(dir, 'watched');
  fs.mkdirSync(watched);
  fs.writeFileSync(path.join(watched, 'a.txt'), 'one');
  fs.mkdirSync(path.join(watched, 'subdir'));
  writeManifest(dir, {
    true: {
      target: ['watched'],
    },
  });

  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(parseRunLine(first.stdout)[0].action, 'RUN');
  const record = readOnlyRecords(home)[0].record;
  const watchedDep = findDependency(record, 'watched');
  assert.ok(watchedDep);
  assert.match(watchedDep.facets.directory.sha256, /^[0-9a-f]{64}$/);

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'SKIP');

  fs.renameSync(path.join(watched, 'a.txt'), path.join(watched, 'b.txt'));
  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(parseRunLine(third.stdout)[0].action, 'RUN');
  assert.match(third.stdout, /dependency-changed\([^)]*watched\)/);

  fs.writeFileSync(path.join(watched, 'extra.txt'), 'new');
  const fourth = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(fourth.status, 0, fourth.stderr);
  assert.equal(parseRunLine(fourth.stdout)[0].action, 'RUN');

  fs.writeFileSync(path.join(watched, 'b.txt'), 'changed contents do not affect listing');
  const fifth = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(fifth.status, 0, fifth.stderr);
  assert.equal(parseRunLine(fifth.stdout)[0].action, 'SKIP');
});

test('metadata probe dependencies detect mode changes on special files', (t) => {
  const dir = makeTempDir();
  const home = makeTempDir();
  const fifo = path.join(dir, 'pipe.fifo');
  const mkfifo = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
  if (mkfifo.status !== 0) {
    t.skip('mkfifo is unavailable');
    return;
  }
  writeManifest(dir, {
    true: {
      target: ['pipe.fifo'],
    },
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(parseRunLine(first.stdout)[0].action, 'RUN');
  const record = readOnlyRecords(home)[0].record;
  const fifoDep = findDependency(record, 'pipe.fifo');
  assert.ok(fifoDep);
  assert.equal(fifoDep.facets.metadata.type, 'fifo');

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'SKIP');

  fs.chmodSync(fifo, 0o600);
  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(parseRunLine(third.stdout)[0].action, 'RUN');
  assert.equal(parseRunLine(third.stdout)[0].fields.reason.startsWith('dependency-changed'), true);

  const fourth = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(fourth.status, 0, fourth.stderr);
  assert.equal(parseRunLine(fourth.stdout)[0].action, 'SKIP');
});

test('corrupt and wrong-schema cache records are treated as absent and rewritten', () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'stable');
  writeManifest(dir, {
    true: {
      target: ['dep.txt'],
    },
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  const cacheFile = findCacheRecords(home)[0];
  const valid = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));

  const mutations = [
    () => fs.writeFileSync(cacheFile, '{not json'),
    () => fs.writeFileSync(cacheFile, JSON.stringify({ ...valid, schemaVersion: 2 })),
    () => fs.writeFileSync(cacheFile, JSON.stringify({ ...valid, dependencies: 'nope' })),
    () => fs.writeFileSync(cacheFile, JSON.stringify({ ...valid, durationMs: -1 })),
    () => fs.writeFileSync(cacheFile, JSON.stringify({ ...valid, commandIdentity: 'other' })),
    () => fs.writeFileSync(cacheFile, JSON.stringify({ ...valid, passed: false })),
    () => fs.writeFileSync(cacheFile, JSON.stringify({ ...valid, passed: true })),
    () => {
      const broken = {
        ...valid,
        dependencies: [{ path: 'dep.txt', facets: { content: { sha256: 'bad' } } }],
      };
      fs.writeFileSync(cacheFile, JSON.stringify(broken));
    },
  ];

  for (const mutate of mutations) {
    mutate();
    const rerun = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
    assert.equal(rerun.status, 0, rerun.stderr);
    const run = parseRunLine(rerun.stdout)[0];
    assert.equal(run.action, 'RUN');
    assert.equal(run.fields.reason, 'no-valid-record');
    assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).schemaVersion, 1);
  }
});

test('failed tests persist no record and invalidate prior records', () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'good');
  writeManifest(dir, {
    'test "$(cat dep.txt)" = good': {
      target: ['dep.txt'],
    },
  });
  const passing = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(passing.status, 0, passing.stderr);
  assert.equal(findCacheRecords(home).length, 1);

  fs.writeFileSync(path.join(dir, 'dep.txt'), 'bad');
  const failing = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(failing.status, 1);
  assert.equal(parseRunLine(failing.stdout)[0].action, 'RUN');
  assert.equal(parseRunLine(failing.stdout)[0].status, 'FAIL');
  assert.match(failing.stdout, /FAIL\(exit=1\)/);
  assert.equal(findCacheRecords(home).length, 0);
  assert.equal(parseSummary(failing.stdout).failed, 1);

  const failingAgain = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(failingAgain.status, 1);
  assert.equal(parseRunLine(failingAgain.stdout)[0].fields.reason, 'no-valid-record');
  assert.equal(findCacheRecords(home).length, 0);
});

test('cache read failures warn and run uncached without failing tests', () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'stable');
  writeManifest(dir, {
    'printf x >> runs.txt': {
      target: ['dep.txt'],
    },
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  const cacheFile = findCacheRecords(home)[0];
  fs.chmodSync(cacheFile, 0o000);
  try {
    const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stderr, /cache read failed/i);
    assert.match(second.stderr, /anchor: warning/i);
    assert.equal(parseRunLine(second.stdout)[0].action, 'RUN');
    assert.equal(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), 'xx');
  } finally {
    fs.chmodSync(cacheFile, 0o600);
  }
});

test('cache write failures warn, keep test results, and leave no temp files', () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'one');
  const command = 'printf x >> runs.txt && if [ -f lock-write ]; then chmod 555 "$HOME"/.cache/anchor/*; fi';
  writeManifest(dir, {
    [command]: {
      target: ['dep.txt'],
    },
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(findCacheRecords(home).length, 1);
  const identityDir = path.dirname(findCacheRecords(home)[0]);

  fs.writeFileSync(path.join(dir, 'dep.txt'), 'two');
  fs.writeFileSync(path.join(dir, 'lock-write'), 'lock');
  try {
    const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stderr, /cache write failed/i);
    assert.match(second.stderr, /anchor: warning/i);
    assert.equal(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), 'xx');
    const entries = fs.readdirSync(identityDir);
    assert.equal(entries.some((name) => name.endsWith('.tmp')), false);
  } finally {
    fs.chmodSync(identityDir, 0o755);
  }
});

test('unreadable dependencies invalidate records and still run the test', (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('root can read mode-000 files');
    return;
  }
  const dir = makeTempDir();
  const home = makeTempDir();
  const dep = path.join(dir, 'dep.txt');
  fs.writeFileSync(dep, 'readable');
  writeManifest(dir, {
    true: {
      target: ['dep.txt'],
    },
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(findCacheRecords(home).length, 1);

  fs.chmodSync(dep, 0o000);
  try {
    const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(parseRunLine(second.stdout)[0].action, 'RUN');
    assert.match(second.stderr, /anchor: warning/i);
    assert.equal(findCacheRecords(home).length, 0);
  } finally {
    fs.chmodSync(dep, 0o644);
  }

  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(parseRunLine(third.stdout)[0].action, 'RUN');
  assert.equal(parseRunLine(third.stdout)[0].fields.reason, 'no-valid-record');
  assert.equal(findCacheRecords(home).length, 1);
});

test('cheap tests run without pre-run dependency checks when duration is below the hash threshold', () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'alpha');
  writeManifest(dir, {
    'sleep 0.05': {
      target: ['dep.txt'],
    },
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  const record = readOnlyRecords(home)[0].record;
  assert.ok(record.durationMs >= 30);

  const second = runAnchor(['--hash-time-ms', '1000'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  const cheapRun = parseRunLine(second.stdout)[0];
  assert.equal(cheapRun.action, 'RUN');
  assert.match(cheapRun.fields.reason, /^too-fast\(/);
  assert.equal(testFields(cheapRun).hashed, contentDependencyCount(record));
  assert.equal(testFields(cheapRun).reused, 0);

  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(parseRunLine(third.stdout)[0].action, 'SKIP');
});

test('unresolvable dependency paths during cheap-test counting run the test safely', () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'stable');
  writeManifest(dir, { true: {} });
  const manifestPath = path.join(dir, 'tests.anchor');
  const repository = createRepositoryContext(manifestPath, { home });
  const manifest = loadManifest(manifestPath, repository);
  const command = manifest.commands[0];
  const cacheFile = cacheRecordPath(repository, command.command);
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.symlinkSync('loop', path.join(dir, 'loop'));
  fs.writeFileSync(
    cacheFile,
    JSON.stringify({
      schemaVersion: 1,
      commandIdentity: command.command,
      replacementMapHash: command.replacementMapHash,
      durationMs: 5,
      dependencies: [
        {
          path: 'loop/dep.txt',
          facets: { content: { sha256: sha256Hex('whatever') } },
        },
      ],
    }),
  );

  const result = runAnchor(['--hash-time-ms', '1000'], { cwd: dir, home });
  assert.equal(result.status, 0, result.stderr);
  const run = parseRunLine(result.stdout)[0];
  assert.equal(run.action, 'RUN');
  assert.equal(run.status, 'PASS');
  assert.match(run.fields.reason, /unresolvable|dependency-changed/);
});

test('cheap-test threshold counts only unconfirmed content dependencies in the run-scoped cache', () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.writeFileSync(path.join(dir, 'shared.txt'), 'shared');
  fs.writeFileSync(path.join(dir, 'unique.txt'), 'unique');
  writeManifest(dir, {
    'true': {
      target: ['shared.txt', 'unique.txt'],
    },
    ':': {
      target: ['shared.txt'],
    },
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  const records = readOnlyRecords(home);
  assert.equal(records.length, 2);
  const secondRecord = records.find(({ record }) => record.commandIdentity === ':').record;

  const second = runAnchor(['--hash-time-ms', '1000'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  const runs = parseRunLine(second.stdout);
  assert.equal(runs.length, 2);
  assert.equal(runs[0].action, 'RUN');
  assert.match(runs[0].fields.reason, /^too-fast\(/);
  assert.equal(runs[1].action, 'SKIP');
  assert.equal(runs[1].fields.reason, 'unchanged');
  assert.equal(testFields(runs[1]).hashed, 0);
  assert.ok(testFields(runs[1]).reused >= contentDependencyCount(secondRecord));
});

test('run-scoped memoization reuses hashes across tests in one invocation', () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.writeFileSync(path.join(dir, 'shared.txt'), 'shared');
  writeManifest(dir, {
    'printf 1 >> runs.txt': {
      target: ['shared.txt'],
    },
    'printf 2 >> runs.txt': {
      target: ['shared.txt'],
    },
  });
  const result = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(result.status, 0, result.stderr);
  const runs = parseRunLine(result.stdout);
  assert.equal(runs.length, 2);
  const records = readOnlyRecords(home);
  const firstRecord = records.find(({ record }) => record.commandIdentity.startsWith('printf 1')).record;
  const secondRecord = records.find(({ record }) => record.commandIdentity.startsWith('printf 2')).record;
  assert.equal(runs[0].action, 'RUN');
  assert.equal(testFields(runs[0]).hashed, contentDependencyCount(firstRecord));
  assert.equal(testFields(runs[0]).reused, 0);
  assert.equal(runs[1].action, 'RUN');
  assert.equal(testFields(runs[1]).hashed, 0);
  assert.ok(testFields(runs[1]).reused >= contentDependencyCount(secondRecord));
  assert.equal(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), '12');
});

test('NOTEXIST probes are not memoized so files created by earlier tests are observed', () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.writeFileSync(path.join(dir, 'mode.txt'), 'no');
  const createCommand =
    'sh -c \'if [ "$(cat mode.txt)" = create ]; then : > late.txt; fi\'';
  writeManifest(dir, {
    [createCommand]: {
      target: ['mode.txt', 'late.txt'],
    },
    'true': {
      target: ['late.txt'],
    },
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(fs.existsSync(path.join(dir, 'late.txt')), false);
  assert.equal(parseRunLine(first.stdout).every((run) => run.action === 'RUN'), true);

  fs.writeFileSync(path.join(dir, 'mode.txt'), 'create');
  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(fs.existsSync(path.join(dir, 'late.txt')), true);
  const runs = parseRunLine(second.stdout);
  assert.equal(runs.length, 2);
  assert.equal(runs[0].action, 'RUN');
  assert.equal(runs[1].action, 'RUN');
  assert.match(second.stdout, /dependency-changed\([^)]*late\.txt/);
});

test('multiple content dependencies are hashed with parallel workers and match independent digests', () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  const contents = { 'a.txt': 'alpha', 'b.txt': 'beta', 'c.txt': 'gamma' };
  for (const [name, content] of Object.entries(contents)) {
    fs.writeFileSync(path.join(dir, name), content);
  }
  writeManifest(dir, {
    true: {
      target: ['a.txt', 'b.txt', 'c.txt'],
    },
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  const record = readOnlyRecords(home)[0].record;
  for (const [name, content] of Object.entries(contents)) {
    const dependency = findDependency(record, name);
    assert.ok(dependency, `expected ${name}`);
    assert.equal(dependency.facets.content.sha256, sha256Hex(content));
  }
  const run = parseRunLine(first.stdout)[0];
  assert.equal(testFields(run).hashed, contentDependencyCount(record));

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  const skip = parseRunLine(second.stdout)[0];
  assert.equal(skip.action, 'SKIP');
  assert.equal(testFields(skip).hashed, contentDependencyCount(record));
});

test('hash pool produces identical digests inline and across worker threads', async () => {
  const dir = makeTempDir();
  const fileA = path.join(dir, 'a.bin');
  const fileB = path.join(dir, 'b.bin');
  fs.writeFileSync(fileA, Buffer.alloc(128 * 1024, 7));
  fs.writeFileSync(fileB, 'worker digest content');
  const pool = new HashPool({ size: 2 });
  try {
    const inlineDigest = await pool.hashFile(fileA);
    assert.equal(inlineDigest, sha256Hex(fs.readFileSync(fileA)));
    const [first, second, firstAgain] = await Promise.all([
      pool.hashFile(fileA),
      pool.hashFile(fileB),
      pool.hashFile(fileA),
    ]);
    assert.equal(first, inlineDigest);
    assert.equal(firstAgain, inlineDigest);
    assert.equal(second, sha256Hex(fs.readFileSync(fileB)));
  } finally {
    await pool.close();
  }
});
