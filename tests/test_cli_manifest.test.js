import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeTempDir,
  writeManifest,
  writeJson,
  runAnchor,
  parseRunLine,
  readOnlyRecords,
} from './helpers.js';

test('help prints usage and exits 0 without running tests', () => {
  const dir = makeTempDir();
  writeManifest(dir, { 'echo should-not-run > ran.txt': {} });
  const result = runAnchor(['--help'], { cwd: dir });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /usage: anchor \[--hash-time-ms <ms>\] \[tests\.anchor\]/i);
  assert.equal(fs.existsSync(path.join(dir, 'ran.txt')), false);
});

test('unknown options and duplicate manifests fail before any test or cache work', () => {
  const dir = makeTempDir();
  writeManifest(dir, { 'echo ran > ran.txt': {} });
  const unknown = runAnchor(['--not-a-flag'], { cwd: dir });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown option/i);
  assert.equal(fs.existsSync(path.join(dir, 'ran.txt')), false);

  const duplicate = runAnchor(['a.anchor', 'b.anchor'], { cwd: dir });
  assert.equal(duplicate.status, 2);
  assert.match(duplicate.stderr, /duplicate manifest/i);
  assert.equal(fs.existsSync(path.join(dir, 'ran.txt')), false);
});

test('--hash-time-ms validates finite non-negative numbers and accepts zero', () => {
  for (const args of [
    ['--hash-time-ms'],
    ['--hash-time-ms', 'abc'],
    ['--hash-time-ms', 'NaN'],
    ['--hash-time-ms', 'Infinity'],
    ['--hash-time-ms', '-0.1'],
    ['--hash-time-ms='],
  ]) {
    const dir = makeTempDir();
    writeManifest(dir, { 'echo ran > ran.txt': {} });
    const result = runAnchor(args, { cwd: dir });
    assert.equal(result.status, 2, `${args.join(' ')} should fail with exit 2`);
    assert.match(result.stderr, /hash-time-ms/i);
    assert.equal(fs.existsSync(path.join(dir, 'ran.txt')), false);
  }

  const dir = makeTempDir();
  writeManifest(dir, { 'echo ok': {} });
  const zero = runAnchor(['--hash-time-ms', '0'], { cwd: dir });
  assert.equal(zero.status, 0);
  const zeroEquals = runAnchor(['--hash-time-ms=0'], { cwd: dir });
  assert.equal(zeroEquals.status, 0);
});

test('default manifest runs serially through /bin/sh -c in the manifest directory with inherited environment', () => {
  const dir = makeTempDir();
  const manifestDir = path.join(dir, 'nested');
  fs.mkdirSync(manifestDir, { recursive: true });
  writeManifest(manifestDir, {
    "printf A >> order.txt; test \"$(basename \"$PWD\")\" = nested && printf '%s' \"$ANCHOR_TEST_VALUE\" > env.txt": {},
    'printf B >> order.txt': {},
    'printf C >> order.txt': {},
  });
  const result = runAnchor([], {
    cwd: manifestDir,
    env: { ANCHOR_TEST_VALUE: 'from-parent' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(manifestDir, 'order.txt'), 'utf8'), 'ABC');
  assert.equal(fs.readFileSync(path.join(manifestDir, 'env.txt'), 'utf8'), 'from-parent');
  const runs = parseRunLine(result.stdout);
  assert.deepEqual(runs.map((entry) => entry.action), ['RUN', 'RUN', 'RUN']);
  assert.deepEqual(runs.map((entry) => entry.status), ['PASS', 'PASS', 'PASS']);
});

test('a failing command yields exit 1, continues serially, and reports failure', () => {
  const dir = makeTempDir();
  writeManifest(dir, {
    'exit 3': {},
    'echo after >> after.txt': {},
  });
  const result = runAnchor([], { cwd: dir });
  assert.equal(result.status, 1);
  assert.equal(fs.readFileSync(path.join(dir, 'after.txt'), 'utf8'), 'after\n');
  assert.match(result.stdout, /FAIL\(exit=3\)/);
  assert.match(result.stdout, /failed=1/);
});

test('indeterminate test status exits 2', () => {
  const dir = makeTempDir();
  writeManifest(dir, {
    'kill -TERM $$': {},
  });
  const result = runAnchor([], { cwd: dir });
  assert.equal(result.status, 2);
  assert.match(result.stdout, /FAIL\(signal=SIGTERM\)/);
  assert.match(result.stdout, /failed=1/);
});

test('malformed JSON and invalid manifest shapes fail with exit 2 before running anything', () => {
  const cases = [
    { name: 'missing file', setup: () => {} },
    { name: 'malformed JSON', setup: (dir) => fs.writeFileSync(path.join(dir, 'bad.anchor'), '{') },
    { name: 'array root', setup: (dir) => writeJson(path.join(dir, 'bad.anchor'), []) },
    { name: 'null root', setup: (dir) => writeJson(path.join(dir, 'bad.anchor'), null) },
    { name: 'empty command', setup: (dir) => writeJson(path.join(dir, 'bad.anchor'), { '': {} }) },
    { name: 'non-object replacement map', setup: (dir) => writeJson(path.join(dir, 'bad.anchor'), { 'true': [] }) },
    { name: 'empty replacement key', setup: (dir) => writeJson(path.join(dir, 'bad.anchor'), { true: { '': [] } }) },
    { name: 'non-array dependencies', setup: (dir) => writeJson(path.join(dir, 'bad.anchor'), { true: { a: 'b' } }) },
    { name: 'non-string dependency', setup: (dir) => writeJson(path.join(dir, 'bad.anchor'), { true: { a: [1] } }) },
    { name: 'empty dependency', setup: (dir) => writeJson(path.join(dir, 'bad.anchor'), { true: { a: [''] } }) },
  ];
  for (const testCase of cases) {
    const dir = makeTempDir();
    testCase.setup(dir);
    const manifest = testCase.name === 'missing file' ? 'missing.anchor' : 'bad.anchor';
    const result = runAnchor([manifest], { cwd: dir });
    assert.equal(result.status, 2, `${testCase.name}: ${result.stderr}`);
    assert.match(result.stderr, /anchor: ERROR/i);
  }

  const dir = makeTempDir();
  writeJson(path.join(dir, 'mixed.anchor'), {
    'echo ran > ran.txt': {},
    'bad': null,
  });
  const mixed = runAnchor(['mixed.anchor'], { cwd: dir });
  assert.equal(mixed.status, 2);
  assert.equal(fs.existsSync(path.join(dir, 'ran.txt')), false);
});

test('empty manifest and empty replacement maps are valid', () => {
  const dir = makeTempDir();
  writeManifest(dir, {});
  const empty = runAnchor([], { cwd: dir });
  assert.equal(empty.status, 0, empty.stderr);

  writeManifest(dir, { 'test -f marker || echo ok > marker': {} });
  const noMap = runAnchor([], { cwd: dir });
  assert.equal(noMap.status, 0, noMap.stderr);
  assert.equal(fs.readFileSync(path.join(dir, 'marker'), 'utf8'), 'ok\n');
});

test('explicit manifest path runs commands in the manifest directory', () => {
  const dir = makeTempDir();
  const nested = path.join(dir, 'nested');
  fs.mkdirSync(nested, { recursive: true });
  writeManifest(nested, { 'printf here > where.txt': {} }, 'custom.anchor');
  const result = runAnchor(['nested/custom.anchor'], { cwd: dir, home: makeTempDir() });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(nested, 'where.txt'), 'utf8'), 'here');
});

test('normalized replacement-key collisions are rejected before running tests', () => {
  const dir = makeTempDir();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.symlinkSync('a.txt', path.join(dir, 'link.txt'));
  const collisions = [
    { 'a.txt': [], './a.txt': [] },
    { 'a.txt': [], 'sub/../a.txt': [] },
    { 'a.txt': [], 'link.txt': [] },
    { [path.join(dir, 'a.txt')]: [], 'a.txt': [] },
  ];
  for (const replacementMap of collisions) {
    const manifestPath = path.join(dir, 'collide.anchor');
    writeJson(manifestPath, {
      'echo ran > ran.txt': replacementMap,
    });
    const result = runAnchor(['collide.anchor'], { cwd: dir });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /collision/i);
    assert.equal(fs.existsSync(path.join(dir, 'ran.txt')), false);
  }
});

test('replacement-map hash is reorder-insensitive and equivalent for relative and absolute paths', () => {
  const dir = makeTempDir();
  fs.writeFileSync(path.join(dir, 'dep-a.txt'), 'a');
  fs.writeFileSync(path.join(dir, 'dep-b.txt'), 'b');
  fs.writeFileSync(path.join(dir, 'suppressed.txt'), 's');

  const runAndReadHash = (manifest) => {
    writeManifest(dir, manifest);
    const run = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home: makeTempDir() });
    assert.equal(run.status, 0, run.stderr);
    const records = readOnlyRecords(run.home);
    assert.equal(records.length, 1);
    return records[0].record.replacementMapHash;
  };

  const relativeHash = runAndReadHash({
    true: {
      'suppressed.txt': ['dep-b.txt', 'dep-a.txt', 'dep-a.txt'],
    },
  });
  const reorderedHash = runAndReadHash({
    true: {
      [path.join(dir, 'suppressed.txt')]: [
        path.join(dir, 'dep-a.txt'),
        path.join(dir, 'dep-b.txt'),
      ],
    },
  });
  assert.match(relativeHash, /^[0-9a-f]{64}$/);
  assert.equal(relativeHash, reorderedHash);

  const changedHash = runAndReadHash({
    true: {
      'suppressed.txt': ['dep-a.txt'],
    },
  });
  assert.notEqual(changedHash, relativeHash);
});

test('replacement-map changes force a rerun even when effective dependencies are unchanged', () => {
  const dir = makeTempDir();
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'dep');
  fs.writeFileSync(path.join(dir, 'extra.txt'), 'extra');
  writeManifest(dir, {
    'printf x >> runs.txt': {
      'suppressed.txt': ['dep.txt'],
    },
  });
  const home = makeTempDir();

  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), 'x');

  writeManifest(dir, {
    'printf x >> runs.txt': {
      'suppressed.txt': ['dep.txt'],
      'unused-key.txt': ['extra.txt'],
    },
  });
  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), 'xx');
  assert.match(second.stdout, /reason=replacement-map-changed/);
  assert.equal(parseRunLine(second.stdout)[0].action, 'RUN');

  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), 'xx');
  assert.equal(parseRunLine(third.stdout)[0].action, 'SKIP');
});

test('replacement keys suppress their own hash and listed dependencies are final inputs', () => {
  const dir = makeTempDir();
  fs.writeFileSync(path.join(dir, 'suppressed.txt'), 'sleep 1');
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'dep-1');
  writeManifest(dir, {
    true: {
      'suppressed.txt': ['dep.txt'],
      'dep.txt': ['dep.txt'],
    },
  });
  const home = makeTempDir();

  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  const records = readOnlyRecords(home);
  assert.equal(records.length, 1);
  const record = records[0].record;
  assert.equal(record.passed, undefined);
  const depDependency = record.dependencies.find(
    (dependency) => path.basename(dependency.path) === 'dep.txt',
  );
  assert.ok(depDependency);
  assert.equal(
    record.dependencies.some((dependency) => path.basename(dependency.path) === 'suppressed.txt'),
    false,
  );

  fs.writeFileSync(path.join(dir, 'suppressed.txt'), 'changed-suppressed');
  const suppressedChanged = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(suppressedChanged.status, 0, suppressedChanged.stderr);
  assert.equal(parseRunLine(suppressedChanged.stdout)[0].action, 'SKIP');

  fs.writeFileSync(path.join(dir, 'dep.txt'), 'dep-2');
  const depChanged = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(depChanged.status, 0, depChanged.stderr);
  assert.equal(parseRunLine(depChanged.stdout)[0].action, 'RUN');
  assert.match(depChanged.stdout, /reason=dependency-changed/);
});

test('declared dependencies apply even when the suppressed path was never observed', () => {
  const dir = makeTempDir();
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'one');
  writeManifest(dir, {
    true: {
      'missing-suppressed.txt': ['dep.txt'],
    },
  });
  const home = makeTempDir();
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  const record = readOnlyRecords(home)[0].record;
  assert.ok(
    record.dependencies.some((dependency) => path.basename(dependency.path) === 'dep.txt'),
  );

  fs.writeFileSync(path.join(dir, 'dep.txt'), 'two');
  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'RUN');
});
