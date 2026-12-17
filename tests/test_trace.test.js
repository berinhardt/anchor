import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseTraceText, probeTraceCapability } from '../src/trace.js';
import {
  ObservationCache,
  ObservationContext,
  ObservationMetrics,
  observeEffectiveDependencies,
} from '../src/observations.js';
import { HashPool } from '../src/hash-pool.js';
import { createRepositoryContext } from '../src/repository.js';
import {
  makeTempDir,
  writeManifest,
  runAnchor,
  parseRunLine,
  readOnlyRecords,
  findCacheRecords,
} from './helpers.js';

function cryptoHash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

const capability = probeTraceCapability();

function skipWithoutTrace(t) {
  if (!capability.available) {
    t.skip(`strace/ptrace unavailable: ${capability.reason}`);
    return true;
  }
  return false;
}

function findDependency(record, storageSuffix) {
  return record.dependencies.find(
    (dependency) =>
      dependency.path === storageSuffix ||
      dependency.path.endsWith(`/${storageSuffix}`) ||
      path.basename(dependency.path) === storageSuffix,
  );
}

test('preflight capability probe detects usable strace/ptrace', (t) => {
  if (!capability.available) {
    assert.equal(typeof capability.reason, 'string');
    assert.ok(capability.reason.length > 0);
    return;
  }
  assert.equal(capability.available, true);
});

test('runtime trace records relative reads and reruns when traced content changes', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'one');
  writeManifest(dir, {
    'cat dep.txt >/dev/null': {},
  });

  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  const firstRun = parseRunLine(first.stdout)[0];
  assert.equal(firstRun.action, 'RUN');
  assert.equal(firstRun.status, 'PASS');
  const record = readOnlyRecords(home)[0].record;
  const dependency = findDependency(record, 'dep.txt');
  assert.ok(dependency, 'expected dep.txt in traced dependencies');
  assert.match(dependency.facets.content.sha256, /^[0-9a-f]{64}$/);

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'SKIP');

  fs.writeFileSync(path.join(dir, 'dep.txt'), 'two');
  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(parseRunLine(third.stdout)[0].action, 'RUN');
  assert.match(third.stdout, /dependency-changed\([^)]*dep\.txt/);
});

test('temporary trace files are removed after the run', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  const tmp = makeTempDir('anchor-tmpdir-');
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'one');
  writeManifest(dir, { 'cat dep.txt >/dev/null': {} });
  const result = runAnchor(['--hash-time-ms', '0'], {
    cwd: dir,
    home,
    env: { TMPDIR: tmp },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test('traces dirfd-relative opens and follows chdir inheritance across subprocesses', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'dep.txt'), 'alpha');
  fs.writeFileSync(
    path.join(dir, 'dirfd.py'),
    [
      'import os',
      "d = os.open('sub', os.O_RDONLY)",
      "f = os.open('dep.txt', os.O_RDONLY, dir_fd=d)",
      'os.read(f, 100)',
      'os.close(f)',
      'os.close(d)',
    ].join('\n'),
  );

  writeManifest(dir, {
    'python3 dirfd.py >/dev/null': {},
    'cd sub && cat dep.txt >/dev/null': {},
    "(cat sub/dep.txt >/dev/null) & wait": {},
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(parseRunLine(first.stdout).map((run) => run.action), ['RUN', 'RUN', 'RUN']);
  const records = readOnlyRecords(home);
  assert.equal(records.length, 3);
  for (const { record } of records) {
    const dependency = findDependency(record, 'dep.txt');
    assert.ok(dependency, `expected dep.txt in ${record.commandIdentity}`);
    assert.ok(dependency.facets.content);
  }

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(parseRunLine(second.stdout).map((run) => run.action), ['SKIP', 'SKIP', 'SKIP']);

  fs.writeFileSync(path.join(dir, 'sub', 'dep.txt'), 'beta');
  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.deepEqual(parseRunLine(third.stdout).map((run) => run.action), ['RUN', 'RUN', 'RUN']);
});

test('traces shared cwd and fd tables across CLONE_FS/CLONE_FILES threads', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.mkdirSync(path.join(dir, 'a'));
  fs.mkdirSync(path.join(dir, 'b'));
  fs.writeFileSync(path.join(dir, 'a', 'dep.txt'), 'from-a');
  fs.writeFileSync(path.join(dir, 'b', 'dep.txt'), 'from-b');
  fs.writeFileSync(path.join(dir, 'b', 'shared.txt'), 'shared-one');
  fs.writeFileSync(
    path.join(dir, 'threads.py'),
    [
      'import os, threading',
      'opened = []',
      "os.chdir('a')",
      'def worker():',
      "    os.chdir('../b')",
      "    opened.append(os.open('shared.txt', os.O_RDONLY))",
      't = threading.Thread(target=worker)',
      't.start()',
      't.join()',
      "with open('dep.txt', 'rb') as handle:",
      '    handle.read()',
      'os.read(opened[0], 100)',
      'os.close(opened[0])',
    ].join('\n'),
  );
  writeManifest(dir, { 'python3 threads.py >/dev/null': {} });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  const run = parseRunLine(first.stdout)[0];
  assert.equal(run.status, 'PASS');
  const record = readOnlyRecords(home)[0].record;
  const depB = findDependency(record, 'dep.txt');
  assert.ok(depB, 'expected shared-cwd dep.txt dependency');
  assert.match(depB.path, /b[/\\]dep\.txt$|^dep\.txt$/);
  assert.equal(depB.facets.content.sha256, cryptoHash('from-b'));
  const shared = findDependency(record, 'shared.txt');
  assert.ok(shared, 'expected shared-fd shared.txt dependency');
  assert.equal(shared.facets.content.sha256, cryptoHash('shared-one'));

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'SKIP');

  fs.writeFileSync(path.join(dir, 'b', 'shared.txt'), 'shared-two');
  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(parseRunLine(third.stdout)[0].action, 'RUN');
});

test('trace parser handles quoted and spaced paths', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  const weirdName = 'dep "quoted" space.txt';
  fs.writeFileSync(path.join(dir, weirdName), 'weird-content');
  writeManifest(dir, {
    [`cat '${weirdName}' >/dev/null`]: {},
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(parseRunLine(first.stdout)[0].action, 'RUN');
  const record = readOnlyRecords(home)[0].record;
  const dependency = findDependency(record, weirdName);
  assert.ok(dependency, 'expected quoted path dependency');
  assert.equal(dependency.facets.content.sha256, cryptoHash('weird-content'));

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'SKIP');

  fs.writeFileSync(path.join(dir, weirdName), 'changed');
  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(parseRunLine(third.stdout)[0].action, 'RUN');
});

test('failed exec with an unresolvable path is ignored instead of making the trace untraceable', () => {
  const traceText = [
    '101 execve("", 0x0, 0x0) = -1 ENOENT (No such file or directory)',
    '101 execve(NULL, 0x0, 0x0) = -1 EFAULT (Bad address)',
    '101 execveat(-1, "", 0x0, 0x0, 0x1000) = -1 EBADF (Bad file descriptor)',
    '101 execveat(AT_FDCWD, "", 0x0, 0x0, 0) = -1 ENOTDIR (Not a directory)',
  ].join('\n');
  const parsed = parseTraceText(traceText, { initialCwd: '/tmp' });
  assert.equal(parsed.untraceable, false, parsed.reason);
  assert.equal(parsed.reason, null);
  assert.deepEqual(parsed.observations, []);
});

test('trace parser and effective dependencies preserve existence alongside content and metadata', async () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'both.txt');
  fs.writeFileSync(file, 'both');
  const repository = createRepositoryContext(path.join(dir, 'tests.anchor'));
  const traceText = [
    '101 openat(AT_FDCWD, "both.txt", O_RDONLY) = 3',
    '101 read(3, "both", 4) = 4',
    '101 newfstatat(AT_FDCWD, "both.txt", {st_mode=S_IFREG|0644, st_size=4, ...}, 0) = 0',
    '101 newfstatat(AT_FDCWD, "both.txt", 0x7fff, 0) = -1 ENOENT (No such file or directory)',
    '101 close(3) = 0',
  ].join('\n');
  const parsed = parseTraceText(traceText, { initialCwd: dir });
  assert.equal(parsed.untraceable, false, parsed.reason);
  const kinds = new Set(parsed.observations.map((observation) => observation.kind));
  assert.equal(kinds.has('content'), true);
  assert.equal(kinds.has('metadata'), true);
  assert.equal(kinds.has('existence'), true);

  const hashPool = new HashPool({ size: 1 });
  try {
    const observation = new ObservationContext(
      new ObservationCache(),
      hashPool,
      new ObservationMetrics(),
    );
    const observed = await observeEffectiveDependencies({
      traceObservations: parsed.observations,
      traceOutputs: parsed.outputs,
      declaredDependencies: [],
      suppressedPaths: [],
      repository,
      observation,
    });
    assert.equal(observed.complete, true);
    const dependency = observed.dependencies.find(
      (entry) => path.basename(entry.path) === 'both.txt',
    );
    assert.ok(dependency, 'expected both.txt dependency');
    assert.equal(dependency.facets.existence, 'EXISTS');
    assert.equal(dependency.facets.content.sha256, cryptoHash('both'));
    assert.equal(dependency.facets.metadata.type, 'file');
  } finally {
    await hashPool.close();
  }
});

test('failed existence lookups are recorded as NOTEXIST and retrigger when created', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  writeManifest(dir, {
    'if [ -f missing.txt ]; then cat missing.txt >/dev/null; fi': {},
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  const record = readOnlyRecords(home)[0].record;
  const missing = findDependency(record, 'missing.txt');
  assert.ok(missing, 'expected missing.txt dependency');
  assert.equal(missing.facets.existence, 'NOTEXIST');

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'SKIP');

  fs.writeFileSync(path.join(dir, 'missing.txt'), 'now-present');
  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(parseRunLine(third.stdout)[0].action, 'RUN');
  assert.match(third.stdout, /dependency-changed\([^)]*missing\.txt/);
  const thirdRecord = readOnlyRecords(home)[0].record;
  assert.ok(findDependency(thirdRecord, 'missing.txt').facets.content);

  const fourth = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(fourth.status, 0, fourth.stderr);
  assert.equal(parseRunLine(fourth.stdout)[0].action, 'SKIP');

  fs.writeFileSync(path.join(dir, 'missing.txt'), 'different');
  const fifth = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(fifth.status, 0, fifth.stderr);
  assert.equal(parseRunLine(fifth.stdout)[0].action, 'RUN');
});

test('metadata probes preserve metadata facets and rerun on mode or timestamp changes', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  const dep = path.join(dir, 'dep.txt');
  fs.writeFileSync(dep, 'metadata');
  fs.chmodSync(dep, 0o644);
  writeManifest(dir, {
    'stat -c %a dep.txt >/dev/null': {},
    'if [ -x dep.txt ]; then cat dep.txt >/dev/null; fi': {},
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  const record = readOnlyRecords(home)[0].record;
  const probe = record.dependencies.find(
    (dependency) =>
      dependency.path.endsWith('dep.txt') && dependency.facets.metadata,
  );
  assert.ok(probe, 'expected metadata facet for dep.txt');
  assert.equal(probe.facets.metadata.mode, 0o644);
  assert.equal(probe.facets.metadata.type, 'file');
  assert.equal(typeof probe.facets.metadata.size, 'string');
  assert.equal(typeof probe.facets.metadata.mtimeNs, 'string');

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(parseRunLine(second.stdout).map((run) => run.action), ['SKIP', 'SKIP']);

  fs.chmodSync(dep, 0o755);
  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.deepEqual(parseRunLine(third.stdout).map((run) => run.action), ['RUN', 'RUN']);

  const fourth = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(fourth.status, 0, fourth.stderr);
  assert.deepEqual(parseRunLine(fourth.stdout).map((run) => run.action), ['SKIP', 'SKIP']);

  const future = new Date(Date.now() + 120000);
  fs.utimesSync(dep, future, future);
  const fifth = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(fifth.status, 0, fifth.stderr);
  assert.deepEqual(parseRunLine(fifth.stdout).map((run) => run.action), ['RUN', 'RUN']);
});

test('readlink and symlink targets are observed and symlink retargeting reruns', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  const target1 = path.join(dir, 'target1.txt');
  const target2 = path.join(dir, 'target2.txt');
  const link = path.join(dir, 'link.txt');
  fs.writeFileSync(target1, 'one');
  fs.writeFileSync(target2, 'two');
  fs.symlinkSync('target1.txt', link);
  writeManifest(dir, {
    'readlink link.txt >/dev/null': {},
    'cat link.txt >/dev/null': {},
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(parseRunLine(first.stdout).map((run) => run.action), ['RUN', 'RUN']);
  const records = readOnlyRecords(home);
  assert.equal(records.length, 2);
  const readlinkRecord = records.find(({ record }) =>
    record.commandIdentity.includes('readlink'),
  ).record;
  const linkMetadata = readlinkRecord.dependencies.find(
    (dependency) => dependency.path.endsWith('link.txt') && dependency.facets.metadata,
  );
  assert.ok(linkMetadata, 'expected symlink metadata dependency');
  assert.equal(linkMetadata.facets.metadata.type, 'symlink');
  assert.equal(linkMetadata.facets.metadata.linkTarget, 'target1.txt');
  const catRecord = records.find(({ record }) => record.commandIdentity.startsWith('cat')).record;
  const content = findDependency(catRecord, 'link.txt');
  assert.ok(content.facets.content);

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(parseRunLine(second.stdout).map((run) => run.action), ['SKIP', 'SKIP']);

  fs.unlinkSync(link);
  fs.symlinkSync('target2.txt', link);
  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.deepEqual(parseRunLine(third.stdout).map((run) => run.action), ['RUN', 'RUN']);

  const fourth = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(fourth.status, 0, fourth.stderr);
  assert.deepEqual(parseRunLine(fourth.stdout).map((run) => run.action), ['SKIP', 'SKIP']);

  fs.writeFileSync(target2, 'two-changed');
  const fifth = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(fifth.status, 0, fifth.stderr);
  assert.deepEqual(parseRunLine(fifth.stdout).map((run) => run.action), ['SKIP', 'RUN']);
});

test('directory listings observe entry names and types but not file contents', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  const watched = path.join(dir, 'watched');
  fs.mkdirSync(watched);
  fs.writeFileSync(path.join(watched, 'a.txt'), 'one');
  fs.mkdirSync(path.join(watched, 'subdir'));
  writeManifest(dir, { 'ls watched >/dev/null': {} });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  const record = readOnlyRecords(home)[0].record;
  const watchedDep = record.dependencies.find(
    (dependency) => dependency.path.endsWith('watched') && dependency.facets.directory,
  );
  assert.ok(watchedDep, 'expected directory facet for watched');
  assert.match(watchedDep.facets.directory.sha256, /^[0-9a-f]{64}$/);

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'SKIP');

  fs.writeFileSync(path.join(watched, 'a.txt'), 'contents changed');
  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(parseRunLine(third.stdout)[0].action, 'SKIP');

  fs.symlinkSync('a.txt', path.join(watched, 'link.txt'));
  const fourth = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(fourth.status, 0, fourth.stderr);
  assert.equal(parseRunLine(fourth.stdout)[0].action, 'RUN');
  assert.match(fourth.stdout, /dependency-changed\([^)]*watched/);
});

test('test-written outputs are excluded, including read-and-written files', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'input-one');
  fs.writeFileSync(path.join(dir, 'both.txt'), 'original');
  writeManifest(dir, {
    'printf output > out.txt && cat out.txt >/dev/null && cat dep.txt >/dev/null && cat both.txt >/dev/null && printf overwritten > both.txt': {},
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(parseRunLine(first.stdout)[0].action, 'RUN');
  const record = readOnlyRecords(home)[0].record;
  assert.equal(
    record.dependencies.some((dependency) => path.basename(dependency.path) === 'out.txt'),
    false,
  );
  assert.equal(
    record.dependencies.some((dependency) => path.basename(dependency.path) === 'both.txt'),
    false,
  );
  assert.ok(findDependency(record, 'dep.txt'));

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'SKIP');

  fs.writeFileSync(path.join(dir, 'out.txt'), 'externally changed');
  fs.writeFileSync(path.join(dir, 'both.txt'), 'externally changed');
  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(parseRunLine(third.stdout)[0].action, 'SKIP');

  fs.writeFileSync(path.join(dir, 'dep.txt'), 'input-two');
  const fourth = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(fourth.status, 0, fourth.stderr);
  assert.equal(parseRunLine(fourth.stdout)[0].action, 'RUN');
});

test('creating a symlink excludes the link path but preserves the read target as an input', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  const target = path.join(dir, 'target.txt');
  fs.writeFileSync(target, 'target-one');
  writeManifest(dir, {
    'ln -sf target.txt link.txt && cat target.txt >/dev/null': {},
    'ln -sf target.txt link2.txt && cat link2.txt >/dev/null': {},
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(parseRunLine(first.stdout).map((run) => run.action), ['RUN', 'RUN']);
  assert.deepEqual(parseRunLine(first.stdout).map((run) => run.status), ['PASS', 'PASS']);
  const records = readOnlyRecords(home);
  assert.equal(records.length, 2);
  for (const { record } of records) {
    const targetDep = findDependency(record, 'target.txt');
    assert.ok(targetDep, `expected target.txt dependency for ${record.commandIdentity}`);
    assert.equal(targetDep.facets.content.sha256, cryptoHash('target-one'));
    assert.equal(
      record.dependencies.some((dependency) =>
        ['link.txt', 'link2.txt'].includes(path.basename(dependency.path)),
      ),
      false,
    );
  }

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(parseRunLine(second.stdout).map((run) => run.action), ['SKIP', 'SKIP']);

  fs.writeFileSync(target, 'target-two');
  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.deepEqual(parseRunLine(third.stdout).map((run) => run.action), ['RUN', 'RUN']);
});

test('reading and writing through a preexisting symlink excludes the followed target as an output', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  const target = path.join(dir, 'target.txt');
  const link = path.join(dir, 'link.txt');
  fs.writeFileSync(target, 'target-one');
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'dep-one');
  fs.symlinkSync('target.txt', link);
  writeManifest(dir, {
    'cat link.txt dep.txt >/dev/null && printf modified > link.txt': {},
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(parseRunLine(first.stdout)[0].action, 'RUN');
  assert.equal(parseRunLine(first.stdout)[0].status, 'PASS');
  assert.equal(fs.readFileSync(target, 'utf8'), 'modified');
  const record = readOnlyRecords(home)[0].record;
  assert.ok(findDependency(record, 'dep.txt'));
  assert.equal(findDependency(record, 'target.txt'), undefined);
  assert.equal(findDependency(record, 'link.txt'), undefined);

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'SKIP');

  fs.writeFileSync(target, 'external-change');
  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(parseRunLine(third.stdout)[0].action, 'SKIP');

  fs.writeFileSync(path.join(dir, 'dep.txt'), 'dep-two');
  const fourth = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(fourth.status, 0, fourth.stderr);
  assert.equal(parseRunLine(fourth.stdout)[0].action, 'RUN');
  assert.equal(fs.readFileSync(target, 'utf8'), 'modified');
});

test('renaming or unlinking a symlink does not exclude its separately-read target', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  const target = path.join(dir, 'target.txt');
  fs.writeFileSync(target, 'target-one');
  fs.symlinkSync('target.txt', path.join(dir, 'link1.txt'));
  fs.symlinkSync('target.txt', path.join(dir, 'link2.txt'));
  writeManifest(dir, {
    'cat target.txt >/dev/null && mv link1.txt moved.txt': {},
    'cat target.txt >/dev/null && rm link2.txt': {},
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(parseRunLine(first.stdout).map((run) => run.action), ['RUN', 'RUN']);
  const records = readOnlyRecords(home);
  assert.equal(records.length, 2);
  for (const { record } of records) {
    const targetDep = findDependency(record, 'target.txt');
    assert.ok(targetDep, `expected target.txt dependency for ${record.commandIdentity}`);
    assert.equal(targetDep.facets.content.sha256, cryptoHash('target-one'));
    for (const outputName of ['link1.txt', 'link2.txt', 'moved.txt']) {
      assert.equal(findDependency(record, outputName), undefined);
    }
  }
});

test('O_CREAT with O_RDONLY or O_RDWR marks created paths as outputs rather than inputs', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.writeFileSync(
    path.join(dir, 'create_open.py'),
    [
      'import os',
      "fd = os.open('read_created.txt', os.O_CREAT | os.O_RDONLY, 0o644)",
      'os.read(fd, 16)',
      'os.close(fd)',
      "fd = os.open('rw_created.txt', os.O_CREAT | os.O_RDWR, 0o644)",
      'os.close(fd)',
    ].join('\n'),
  );
  writeManifest(dir, { 'python3 create_open.py >/dev/null': {} });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(parseRunLine(first.stdout)[0].status, 'PASS');
  assert.equal(fs.existsSync(path.join(dir, 'read_created.txt')), true);
  assert.equal(fs.existsSync(path.join(dir, 'rw_created.txt')), true);
  const record = readOnlyRecords(home)[0].record;
  for (const name of ['read_created.txt', 'rw_created.txt']) {
    assert.equal(
      record.dependencies.some((dependency) => path.basename(dependency.path) === name),
      false,
      `${name} should be excluded as a test output`,
    );
  }

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'SKIP');
});

test('pseudo-filesystems and deleted files are excluded from traced dependencies', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  writeManifest(dir, {
    'cat /proc/version >/dev/null && cat /dev/null && cat /sys/kernel/uevent_seqnum >/dev/null 2>&1 || true': {},
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  const record = readOnlyRecords(home)[0].record;
  for (const dependency of record.dependencies) {
    assert.equal(dependency.path.startsWith('/proc'), false, dependency.path);
    assert.equal(dependency.path.startsWith('/sys'), false, dependency.path);
    assert.equal(dependency.path.startsWith('/dev'), false, dependency.path);
  }
  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'SKIP');
});

test('replacement suppression composes with traced observations and declared final inputs', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'dep-one');
  fs.writeFileSync(path.join(dir, 'suppressed.txt'), 'supp-one');
  fs.writeFileSync(path.join(dir, 'declared.txt'), 'decl-one');
  writeManifest(dir, {
    'cat dep.txt suppressed.txt >/dev/null': {
      'suppressed.txt': ['declared.txt'],
    },
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  const record = readOnlyRecords(home)[0].record;
  assert.ok(findDependency(record, 'dep.txt'));
  assert.ok(findDependency(record, 'declared.txt'));
  assert.equal(findDependency(record, 'suppressed.txt'), undefined);

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'SKIP');

  fs.writeFileSync(path.join(dir, 'suppressed.txt'), 'supp-two');
  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(parseRunLine(third.stdout)[0].action, 'SKIP');

  fs.writeFileSync(path.join(dir, 'dep.txt'), 'dep-two');
  const fourth = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(fourth.status, 0, fourth.stderr);
  assert.equal(parseRunLine(fourth.stdout)[0].action, 'RUN');

  fs.writeFileSync(path.join(dir, 'declared.txt'), 'decl-two');
  const fifth = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(fifth.status, 0, fifth.stderr);
  assert.equal(parseRunLine(fifth.stdout)[0].action, 'RUN');
});

test('suppressed replacement key read through a created output symlink is not recorded', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'dep-one');
  fs.writeFileSync(path.join(dir, 'suppressed.txt'), 'supp-one');
  writeManifest(dir, {
    'ln -sf suppressed.txt link.txt && cat link.txt dep.txt >/dev/null': {
      'suppressed.txt': [],
    },
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(parseRunLine(first.stdout)[0].status, 'PASS');
  const record = readOnlyRecords(home)[0].record;
  assert.ok(findDependency(record, 'dep.txt'));
  assert.equal(findDependency(record, 'suppressed.txt'), undefined);
  assert.equal(findDependency(record, 'link.txt'), undefined);

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'SKIP');
});

test('suppression blocks followed output-symlink targets before hashing', async () => {
  const dir = makeTempDir();
  const link = path.join(dir, 'link.txt');
  const suppressed = path.join(dir, 'suppressed.txt');
  fs.writeFileSync(suppressed, 'supp-one');
  fs.symlinkSync('suppressed.txt', link);
  const repository = createRepositoryContext(path.join(dir, 'tests.anchor'));
  const parsed = parseTraceText(
    [
      '101 symlinkat("suppressed.txt", AT_FDCWD, "link.txt") = 0',
      '101 openat(AT_FDCWD, "link.txt", O_RDONLY) = 3',
      '101 read(3, "supp-one", 8) = 8',
      '101 close(3) = 0',
    ].join('\n'),
    { initialCwd: dir },
  );
  assert.equal(parsed.untraceable, false, parsed.reason);
  assert.deepEqual(parsed.followOutputs, []);
  const hashPool = new HashPool({ size: 1 });
  try {
    const metrics = new ObservationMetrics();
    const observation = new ObservationContext(
      new ObservationCache(),
      hashPool,
      metrics,
    );
    const observed = await observeEffectiveDependencies({
      traceObservations: parsed.observations,
      traceOutputs: parsed.outputs,
      traceFollowOutputs: parsed.followOutputs,
      declaredDependencies: [],
      suppressedPaths: [suppressed],
      repository,
      observation,
    });
    assert.equal(observed.complete, true);
    assert.deepEqual(observed.dependencies, []);
    assert.equal(metrics.hashed, 0);
  } finally {
    await hashPool.close();
  }
});

function findRealStrace() {
  const pathResult = spawnSync('sh', ['-c', 'command -v strace'], { encoding: 'utf8' });
  return pathResult.status === 0 ? pathResult.stdout.trim() : null;
}

function makeFakeStrace(mode) {
  const binDir = makeTempDir('anchor-fake-bin-');
  const stracePath = findRealStrace() ?? '/usr/bin/strace';
  const scriptPath = path.join(binDir, 'strace');
  let script;
  if (mode === 'ptrace-denied') {
    script = `#!/bin/sh
printf 'strace: ptrace(PTRACE_TRACEME, 0, NULL, 0): Operation not permitted\\n' >&2
exit 1
`;
  } else if (mode === 'empty-trace') {
    script = `#!/bin/sh
out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-o" ]; then out="$arg"; fi
  prev="$arg"
done
if [ -n "$out" ]; then : > "$out"; fi
exit 0
`;
  } else if (mode === 'parse-fail') {
    script = `#!/bin/sh
out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-o" ]; then out="$arg"; fi
  prev="$arg"
done
case " $* " in
  *" /bin/true "*) exec ${JSON.stringify(stracePath)} "$@";;
esac
${JSON.stringify(stracePath)} "$@"
status=$?
if [ -n "$out" ]; then printf 'this is not a strace line\\n' >> "$out"; fi
exit $status
`;
  } else if (mode === 'unknown-status') {
    script = `#!/bin/sh
case " $* " in
  *" /bin/true "*) exec ${JSON.stringify(stracePath)} "$@";;
esac
while [ "$#" -gt 0 ] && [ "$1" != "/bin/sh" ]; do shift; done
"$@"
kill -KILL $$
`;
  } else {
    throw new Error(`unknown fake strace mode: ${mode}`);
  }
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return binDir;
}

test('unmodeled filesystem metadata syscall marks the trace untraceable and invalidates prior records', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'trigger');
  const command =
    'if [ -f trigger ]; then python3 -c "import os; os.statvfs(\'.\')"; fi; printf x >> runs.txt && cat dep.txt >/dev/null';
  writeManifest(dir, { [command]: {} });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(findCacheRecords(home).length, 1);
  assert.equal(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), 'x');

  fs.writeFileSync(path.join(dir, 'trigger'), 'go');
  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  const run = parseRunLine(second.stdout)[0];
  assert.equal(run.action, 'RUN');
  assert.equal(run.status, 'PASS');
  assert.match(second.stderr, /anchor: warning: trace untraceable/i);
  assert.match(second.stderr, /statfs|unmodeled/i);
  assert.equal(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), 'xx');
  assert.equal(findCacheRecords(home).length, 0);

  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(parseRunLine(third.stdout)[0].fields.reason, 'no-valid-record');
  assert.equal(findCacheRecords(home).length, 0);
});

test('io_uring syscalls mark a trace untraceable and write no record', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  const source = `
#include <unistd.h>
#include <sys/syscall.h>
#include <string.h>
#ifndef SYS_io_uring_setup
#define SYS_io_uring_setup 425
#endif
int main(void) {
  unsigned char params[256];
  memset(params, 0, sizeof(params));
  syscall(SYS_io_uring_setup, 8, params);
  return 0;
}
`;
  const compiled = spawnSync('cc', ['-x', 'c', '-', '-o', path.join(dir, 'io_uring_probe')], {
    input: source,
    encoding: 'utf8',
  });
  if (compiled.status !== 0) {
    t.skip('C compiler is unavailable');
    return;
  }
  writeManifest(dir, { './io_uring_probe': {} });
  const result = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(parseRunLine(result.stdout)[0].status, 'PASS');
  assert.match(result.stderr, /anchor: warning: trace untraceable/i);
  assert.match(result.stderr, /io_uring/i);
  assert.equal(findCacheRecords(home).length, 0);
});

test('handle-based access marks a trace untraceable and writes no record', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  const source = `
#include <fcntl.h>
#include <unistd.h>
#include <sys/syscall.h>
struct file_handle_stub {
  unsigned int handle_bytes;
  int handle_type;
  unsigned char f_handle[8];
};
#ifndef SYS_open_by_handle_at
#define SYS_open_by_handle_at 304
#endif
int main(void) {
  struct file_handle_stub handle;
  handle.handle_bytes = 0;
  handle.handle_type = 0;
  syscall(SYS_open_by_handle_at, AT_FDCWD, &handle, O_RDONLY);
  return 0;
}
`;
  const compiled = spawnSync('cc', ['-x', 'c', '-', '-o', path.join(dir, 'handle_probe')], {
    input: source,
    encoding: 'utf8',
  });
  if (compiled.status !== 0) {
    t.skip('C compiler is unavailable');
    return;
  }
  writeManifest(dir, { './handle_probe': {} });
  const result = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(parseRunLine(result.stdout)[0].status, 'PASS');
  assert.match(result.stderr, /anchor: warning: trace untraceable/i);
  assert.match(result.stderr, /open_by_handle_at|handle/i);
  assert.equal(findCacheRecords(home).length, 0);
});

test('trace parse failures with known status preserve the test result, never retry, and invalidate records', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'one');
  const command = 'cat dep.txt >/dev/null && printf x >> runs.txt';
  writeManifest(dir, { [command]: {} });
  const prime = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(prime.status, 0, prime.stderr);
  assert.equal(findCacheRecords(home).length, 1);
  assert.equal(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), 'x');

  fs.writeFileSync(path.join(dir, 'dep.txt'), 'two');
  const fakeBin = makeFakeStrace('parse-fail');
  const failingTree = runAnchor(['--hash-time-ms', '0'], {
    cwd: dir,
    home,
    env: { PATH: `${fakeBin}:${process.env.PATH}` },
  });
  assert.equal(failingTree.status, 0, failingTree.stderr);
  const run = parseRunLine(failingTree.stdout)[0];
  assert.equal(run.action, 'RUN');
  assert.equal(run.status, 'PASS');
  assert.match(failingTree.stderr, /anchor: warning: trace untraceable/i);
  assert.equal(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), 'xx');
  assert.equal(findCacheRecords(home).length, 0);

  const failDir = makeTempDir();
  const failHome = makeTempDir();
  writeManifest(failDir, { 'printf y >> failed-runs.txt; exit 7': {} });
  const failedResult = runAnchor(['--hash-time-ms', '0'], {
    cwd: failDir,
    home: failHome,
    env: { PATH: `${fakeBin}:${process.env.PATH}` },
  });
  assert.equal(failedResult.status, 1);
  assert.match(failedResult.stdout, /FAIL\(exit=7\)/);
  assert.match(failedResult.stderr, /anchor: warning: trace untraceable/i);
  assert.equal(fs.readFileSync(path.join(failDir, 'failed-runs.txt'), 'utf8'), 'y');
  assert.equal(findCacheRecords(failHome).length, 0);
});

test('trace failures with unknown test status exit 2 with an error, no record, and no retry', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  writeManifest(dir, { 'printf x >> runs.txt': {} });
  const fakeBin = makeFakeStrace('unknown-status');
  const result = runAnchor(['--hash-time-ms', '0'], {
    cwd: dir,
    home,
    env: { PATH: `${fakeBin}:${process.env.PATH}` },
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /anchor: ERROR:/i);
  assert.match(result.stdout, /FAIL\(/);
  assert.equal(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), 'x');
  assert.equal(findCacheRecords(home).length, 0);
});

test('unusable strace or denied ptrace falls back to untraced uncached execution with a warning', () => {
  for (const mode of ['ptrace-denied', 'empty-trace']) {
    const dir = makeTempDir();
    const home = makeTempDir();
    writeManifest(dir, { 'printf x >> runs.txt': {} });
    const fakeBin = makeFakeStrace(mode);
    const result = runAnchor(['--hash-time-ms', '0'], {
      cwd: dir,
      home,
      env: { PATH: `${fakeBin}:${process.env.PATH}` },
    });
    assert.equal(result.status, 0, result.stderr);
    const run = parseRunLine(result.stdout)[0];
    assert.equal(run.action, 'RUN');
    assert.equal(run.status, 'PASS');
    assert.match(result.stderr, /anchor: warning: strace trace capability unavailable/i);
    assert.match(result.stderr, /untraced and uncached/i);
    assert.equal(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), 'x');
    assert.equal(findCacheRecords(home).length, 0);
  }
});

test('untraced fallback preserves existing records for passing tests and invalidates them on failure', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'good');
  const command = 'test "$(cat dep.txt)" = good && printf x >> runs.txt';
  writeManifest(dir, {
    [command]: {
      target: ['dep.txt'],
    },
  });
  const prime = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(prime.status, 0, prime.stderr);
  const recordsAfterPrime = findCacheRecords(home);
  assert.equal(recordsAfterPrime.length, 1);
  const snapshot = fs.readFileSync(recordsAfterPrime[0], 'utf8');

  const fakeBin = makeFakeStrace('ptrace-denied');
  const passRun = runAnchor(['--hash-time-ms', '0'], {
    cwd: dir,
    home,
    env: { PATH: `${fakeBin}:${process.env.PATH}` },
  });
  assert.equal(passRun.status, 0, passRun.stderr);
  const passResult = parseRunLine(passRun.stdout)[0];
  assert.equal(passResult.action, 'RUN');
  assert.equal(passResult.status, 'PASS');
  assert.match(passRun.stderr, /untraced and uncached/i);
  assert.equal(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), 'xx');
  assert.deepEqual(findCacheRecords(home), recordsAfterPrime);
  assert.equal(fs.readFileSync(recordsAfterPrime[0], 'utf8'), snapshot);

  fs.writeFileSync(path.join(dir, 'dep.txt'), 'bad');
  const failRun = runAnchor(['--hash-time-ms', '0'], {
    cwd: dir,
    home,
    env: { PATH: `${fakeBin}:${process.env.PATH}` },
  });
  assert.equal(failRun.status, 1);
  assert.equal(parseRunLine(failRun.stdout)[0].action, 'RUN');
  assert.equal(parseRunLine(failRun.stdout)[0].status, 'FAIL');
  assert.equal(findCacheRecords(home).length, 0);
});

test('absent strace falls back to untraced uncached execution without skipping or writing records', () => {
  const dir = makeTempDir();
  const home = makeTempDir();
  writeManifest(dir, { 'printf x >> runs.txt': {} });
  const emptyBin = makeTempDir('anchor-empty-bin-');
  const result = runAnchor(['--hash-time-ms', '0'], {
    cwd: dir,
    home,
    env: { PATH: emptyBin },
  });
  assert.equal(result.status, 0, result.stderr);
  const run = parseRunLine(result.stdout)[0];
  assert.equal(run.action, 'RUN');
  assert.equal(run.status, 'PASS');
  assert.match(result.stderr, /anchor: warning: strace trace capability unavailable/i);
  assert.equal(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), 'x');
  assert.equal(findCacheRecords(home).length, 0);
});

test('reading a symlink created and removed by the test preserves the actually read target', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  const target = path.join(dir, 'target.txt');
  fs.writeFileSync(target, 'target-one');
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'dep-one');
  writeManifest(dir, {
    'ln -s target.txt link.txt && cat link.txt dep.txt >/dev/null && rm link.txt': {},
  });

  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(parseRunLine(first.stdout)[0].status, 'PASS');
  const record = readOnlyRecords(home)[0].record;
  const targetDep = findDependency(record, 'target.txt');
  assert.ok(targetDep, 'expected target.txt dependency');
  assert.equal(targetDep.facets.content.sha256, cryptoHash('target-one'));
  assert.ok(findDependency(record, 'dep.txt'));
  assert.equal(findDependency(record, 'link.txt'), undefined);

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'SKIP');

  fs.writeFileSync(target, 'target-two');
  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  const thirdRun = parseRunLine(third.stdout)[0];
  assert.equal(thirdRun.action, 'RUN');
  assert.match(thirdRun.fields.reason, /dependency-changed\([^)]*target\.txt/);
  const updated = readOnlyRecords(home)[0].record;
  assert.equal(findDependency(updated, 'target.txt').facets.content.sha256, cryptoHash('target-two'));

  const fourth = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(fourth.status, 0, fourth.stderr);
  assert.equal(parseRunLine(fourth.stdout)[0].action, 'SKIP');
});

test('retargeting a symlink in the test records the target actually read, not the final link target', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  const targetA = path.join(dir, 'targetA');
  const targetB = path.join(dir, 'targetB');
  fs.writeFileSync(targetA, 'a-one');
  fs.writeFileSync(targetB, 'b-one');
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'dep-one');
  writeManifest(dir, {
    'ln -sf targetA link && cat link dep.txt >/dev/null && ln -sf targetB link': {},
  });

  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(parseRunLine(first.stdout)[0].status, 'PASS');
  const record = readOnlyRecords(home)[0].record;
  const aDep = findDependency(record, 'targetA');
  assert.ok(aDep, 'expected actually read targetA dependency');
  assert.equal(aDep.facets.content.sha256, cryptoHash('a-one'));
  const bDep = findDependency(record, 'targetB');
  assert.equal(bDep?.facets?.content, undefined);
  assert.ok(findDependency(record, 'dep.txt'));
  assert.equal(findDependency(record, 'link'), undefined);

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'SKIP');

  fs.writeFileSync(targetA, 'a-two');
  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  const thirdRun = parseRunLine(third.stdout)[0];
  assert.equal(thirdRun.action, 'RUN');
  assert.match(thirdRun.fields.reason, /dependency-changed\([^)]*targetA/);

  const fourth = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(fourth.status, 0, fourth.stderr);
  assert.equal(parseRunLine(fourth.stdout)[0].action, 'SKIP');
});

test('reading both sides of a retargeted test symlink records both targets', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  const targetA = path.join(dir, 'targetA');
  const targetB = path.join(dir, 'targetB');
  fs.writeFileSync(targetA, 'a-one');
  fs.writeFileSync(targetB, 'b-one');
  writeManifest(dir, {
    'ln -sf targetA link && cat link >/dev/null && ln -sf targetB link && cat link >/dev/null': {},
  });

  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(parseRunLine(first.stdout)[0].status, 'PASS');
  const record = readOnlyRecords(home)[0].record;
  assert.equal(findDependency(record, 'targetA').facets.content.sha256, cryptoHash('a-one'));
  assert.equal(findDependency(record, 'targetB').facets.content.sha256, cryptoHash('b-one'));
  assert.equal(findDependency(record, 'link'), undefined);

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'SKIP');

  fs.writeFileSync(targetA, 'a-two');
  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(parseRunLine(third.stdout)[0].action, 'RUN');

  const fourth = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(fourth.status, 0, fourth.stderr);
  assert.equal(parseRunLine(fourth.stdout)[0].action, 'SKIP');

  fs.writeFileSync(targetB, 'b-two');
  const fifth = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(fifth.status, 0, fifth.stderr);
  assert.equal(parseRunLine(fifth.stdout)[0].action, 'RUN');
});

test('retargeting a preexisting symlink after reading records the target actually read', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  const targetA = path.join(dir, 'targetA');
  const targetB = path.join(dir, 'targetB');
  const link = path.join(dir, 'link');
  fs.writeFileSync(targetA, 'a-one');
  fs.writeFileSync(targetB, 'b-one');
  fs.writeFileSync(path.join(dir, 'dep.txt'), 'dep-one');
  fs.symlinkSync('targetA', link);
  const command =
    'cat link dep.txt >/dev/null && ln -sf targetB link && printf x >> runs.txt';
  writeManifest(dir, { [command]: {} });

  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(parseRunLine(first.stdout)[0].status, 'PASS');
  assert.doesNotMatch(first.stderr, /trace untraceable|dependency observation incomplete/i);
  assert.equal(fs.readFileSync(path.join(dir, 'runs.txt'), 'utf8'), 'x');
  const firstRecord = readOnlyRecords(home)[0].record;
  const aDep = findDependency(firstRecord, 'targetA');
  assert.ok(aDep, 'expected actually read targetA dependency');
  assert.equal(aDep.facets.content.sha256, cryptoHash('a-one'));
  assert.equal(findDependency(firstRecord, 'targetB')?.facets?.content, undefined);
  assert.equal(findDependency(firstRecord, 'link'), undefined);

  fs.rmSync(link, { force: true });
  fs.symlinkSync('targetA', link);
  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'SKIP');

  fs.writeFileSync(targetA, 'a-two');
  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(parseRunLine(third.stdout)[0].action, 'RUN');
  const updatedRecord = readOnlyRecords(home)[0].record;
  assert.equal(
    findDependency(updatedRecord, 'targetA').facets.content.sha256,
    cryptoHash('a-two'),
  );
});

test('output-only tests remain traceable when a created file is read and removed', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  writeManifest(dir, {
    'printf x > tmp && cat tmp >/dev/null && rm tmp': {},
  });

  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  const firstRun = parseRunLine(first.stdout)[0];
  assert.equal(firstRun.action, 'RUN');
  assert.equal(firstRun.status, 'PASS');
  assert.doesNotMatch(first.stderr, /trace untraceable|dependency observation incomplete/i);
  assert.equal(findCacheRecords(home).length, 1);

  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'SKIP');
});

test('pre-existing regular files read then unlinked or renamed remain traceable', (t) => {
  if (skipWithoutTrace(t)) return;
  for (const suffix of ['rm dep.txt', 'mv dep.txt moved.txt']) {
    const dir = makeTempDir();
    const home = makeTempDir();
    fs.writeFileSync(path.join(dir, 'dep.txt'), 'one');
    writeManifest(dir, {
      [`cat dep.txt >/dev/null && ${suffix}`]: {},
    });

    const result = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
    assert.equal(result.status, 0, result.stderr);
    const run = parseRunLine(result.stdout)[0];
    assert.equal(run.action, 'RUN');
    assert.equal(run.status, 'PASS');
    assert.doesNotMatch(result.stderr, /trace untraceable|dependency observation incomplete/i);
    assert.equal(findCacheRecords(home).length, 1);
  }
});

test('pre-existing symlink read then unlinked preserves the actually read target', (t) => {
  if (skipWithoutTrace(t)) return;
  const dir = makeTempDir();
  const home = makeTempDir();
  const target = path.join(dir, 'target.txt');
  fs.writeFileSync(target, 'target-one');
  fs.symlinkSync('target.txt', path.join(dir, 'link.txt'));
  writeManifest(dir, {
    'cat link.txt >/dev/null && rm link.txt': {},
  });

  const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(first.status, 0, first.stderr);
  const firstRun = parseRunLine(first.stdout)[0];
  assert.equal(firstRun.status, 'PASS');
  assert.doesNotMatch(first.stderr, /trace untraceable|dependency observation incomplete/i);
  const record = readOnlyRecords(home)[0].record;
  const targetDep = findDependency(record, 'target.txt');
  assert.ok(targetDep, 'expected actually read target.txt dependency');
  assert.equal(targetDep.facets.content.sha256, cryptoHash('target-one'));
  assert.equal(findDependency(record, 'link.txt'), undefined);

  fs.symlinkSync('target.txt', path.join(dir, 'link.txt'));
  const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'SKIP');

  fs.writeFileSync(target, 'target-two');
  const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(parseRunLine(third.stdout)[0].action, 'RUN');
});

test('symlinked directory aliases resolve test symlink changes at syscall time', (t) => {
  if (skipWithoutTrace(t)) return;
  for (const command of [
    'ln -s ../targetA symdir/link && cat symdir/link >/dev/null && ln -sf targetB symdir/link',
    'ln -s ../targetA symdir/link && cat symdir/link >/dev/null && rm symdir/link',
  ]) {
    const dir = makeTempDir();
    const home = makeTempDir();
    fs.mkdirSync(path.join(dir, 'realdir'));
    const targetA = path.join(dir, 'targetA');
    const targetB = path.join(dir, 'realdir', 'targetB');
    fs.writeFileSync(targetA, 'a-one');
    fs.writeFileSync(targetB, 'b-one');
    fs.symlinkSync('realdir', path.join(dir, 'symdir'));
    writeManifest(dir, { [command]: {} });

    const first = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
    assert.equal(first.status, 0, first.stderr);
    const firstRun = parseRunLine(first.stdout)[0];
    assert.equal(firstRun.status, 'PASS', command);
    assert.doesNotMatch(first.stderr, /trace untraceable|dependency observation incomplete/i);
    const record = readOnlyRecords(home)[0].record;
    const aDep = findDependency(record, 'targetA');
    assert.ok(aDep, `expected actually read targetA dependency for ${command}`);
    assert.equal(aDep.facets.content.sha256, cryptoHash('a-one'));
    assert.equal(findDependency(record, 'targetB')?.facets?.content, undefined);
    assert.equal(findDependency(record, 'link'), undefined);

    fs.rmSync(path.join(dir, 'symdir', 'link'), { force: true });
    const second = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(parseRunLine(second.stdout)[0].action, 'SKIP');

    fs.writeFileSync(targetA, 'a-two');
    const third = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
    assert.equal(third.status, 0, third.stderr);
    assert.equal(parseRunLine(third.stdout)[0].action, 'RUN');
  }
});
