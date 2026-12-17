import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  canonicalPath,
  createRepositoryContext,
  isInside,
  toPosix,
} from '../src/repository.js';
import {
  makeTempDir,
  runAnchor,
  runGit,
  initGitRepo,
  writeManifest,
  findCacheRecords,
  readOnlyRecords,
  parseRunLine,
} from './helpers.js';

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

test('canonicalPath resolves symlinks through the nearest existing ancestor and normalizes absent suffixes', () => {
  const base = makeTempDir();
  const real = path.join(base, 'real');
  fs.mkdirSync(path.join(real, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(real, 'sub', 'file.txt'), 'content');
  fs.symlinkSync(real, path.join(base, 'link'));
  fs.symlinkSync('absent-target.txt', path.join(base, 'dangling'));

  const realBase = fs.realpathSync(real);
  assert.equal(
    canonicalPath(path.join(base, 'link', 'sub', 'file.txt')),
    path.join(realBase, 'sub', 'file.txt'),
  );
  assert.equal(
    canonicalPath(path.join(base, 'link', 'missing', 'nested', 'file.txt')),
    path.join(realBase, 'missing', 'nested', 'file.txt'),
  );
  assert.equal(
    canonicalPath(path.join(base, 'link', 'sub', '..', 'sub', 'file.txt')),
    path.join(realBase, 'sub', 'file.txt'),
  );
  assert.equal(
    canonicalPath(path.join(base, 'dangling')),
    path.join(fs.realpathSync(base), 'absent-target.txt'),
  );
});

test('repository context owns roots, identity, storage forms, and path conversions in git', () => {
  const base = makeTempDir();
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo);
  initGitRepo(repo);
  const sub = path.join(repo, 'src', 'nested');
  fs.mkdirSync(sub, { recursive: true });
  const physicalRepo = fs.realpathSync(repo);
  const ctx = createRepositoryContext(path.join(repo, 'tests.anchor'));

  assert.equal(ctx.inGit, true);
  assert.equal(ctx.logicalRoot, path.resolve(repo));
  assert.equal(ctx.physicalRoot, physicalRepo);
  assert.equal(ctx.commonDir, canonicalPath(path.join(repo, '.git')));
  assert.equal(ctx.repoIdentity, sha256Hex(ctx.commonDir));
  assert.match(ctx.repoIdentity, /^[0-9a-f]{64}$/);
  assert.equal(ctx.manifestStorageForm, 'tests.anchor');

  const insideFile = path.join(physicalRepo, 'src', 'nested', 'a.txt');
  assert.equal(ctx.toStorage(insideFile), 'src/nested/a.txt');
  assert.equal(ctx.toStorage(physicalRepo), '.');
  assert.equal(ctx.fromStorage('src/nested/a.txt'), insideFile);
  assert.equal(ctx.fromStorage('.'), physicalRepo);

  const outsideFile = path.join(makeTempDir(), 'outside.txt');
  assert.equal(ctx.toStorage(outsideFile), canonicalPath(outsideFile));
  assert.equal(ctx.fromStorage(ctx.toStorage(outsideFile)), canonicalPath(outsideFile));
  assert.equal(isInside(insideFile, physicalRepo), true);
  assert.equal(isInside(outsideFile, physicalRepo), false);
  assert.equal(toPosix(path.join('src', 'nested')), 'src/nested');
});

test('logical and physical repository roots are tracked separately for symlinked checkouts', () => {
  const base = makeTempDir();
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo);
  initGitRepo(repo);
  const link = path.join(base, 'link');
  fs.symlinkSync(repo, link);
  const ctx = createRepositoryContext(path.join(link, 'tests.anchor'));

  assert.equal(ctx.inGit, true);
  assert.equal(ctx.logicalRoot, link);
  assert.equal(ctx.physicalRoot, fs.realpathSync(repo));
  const command = `cd '${link}' && '${fs.realpathSync(repo)}/build/test' --source '${link}/src/main.cpp'`;
  assert.equal(
    ctx.portableCommandIdentity(command),
    "cd '<repo>' && '<repo>/build/test' --source '<repo>/src/main.cpp'",
  );
});

test('outside git the identity falls back to the canonical manifest directory and storage stays absolute', () => {
  const base = makeTempDir();
  const dir = path.join(base, 'project');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'file.txt'), 'x');
  const ctx = createRepositoryContext(path.join(dir, 'tests.anchor'));
  const canonicalDir = canonicalPath(dir);

  assert.equal(ctx.inGit, false);
  assert.equal(ctx.logicalRoot, null);
  assert.equal(ctx.physicalRoot, null);
  assert.equal(ctx.repoIdentity, sha256Hex(canonicalDir));
  assert.equal(ctx.manifestStorageForm, path.join(canonicalDir, 'tests.anchor'));
  assert.equal(ctx.toStorage(path.join(dir, 'file.txt')), path.join(canonicalDir, 'file.txt'));
  assert.equal(ctx.toStorage(canonicalPath(dir)), canonicalPath(dir));
  const command = `cd '${canonicalDir}' && ./run`;
  assert.equal(ctx.portableCommandIdentity(command), command);

  const link = path.join(base, 'link-proj');
  fs.symlinkSync(dir, link);
  const linkCtx = createRepositoryContext(path.join(link, 'tests.anchor'));
  assert.equal(linkCtx.repoIdentity, ctx.repoIdentity);
  assert.equal(linkCtx.manifestStorageForm, ctx.manifestStorageForm);
});

test('portable command identity replaces repository root path prefixes only at path boundaries', () => {
  const base = makeTempDir();
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo);
  initGitRepo(repo);
  const ctx = createRepositoryContext(path.join(repo, 'tests.anchor'));
  const root = path.resolve(repo);
  const command =
    `cd '${root}' && ./build/test --path=${root}/src/main.cpp ` +
    `/prefix${root}/suffix ${root}2/not-replaced /elsewhere/${path.basename(root)}/x`;
  const identity = ctx.portableCommandIdentity(command);
  assert.equal(
    identity,
    `cd '<repo>' && ./build/test --path=<repo>/src/main.cpp ` +
      `/prefix${root}/suffix ${root}2/not-replaced /elsewhere/${path.basename(root)}/x`,
  );
  assert.match(identity, /<repo>\/src\/main\.cpp/);
});

test('linked worktrees share cache records for repository-internal commands and paths', () => {
  const base = makeTempDir();
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'dep.txt'), 'shared\n');
  runGit(['add', 'dep.txt'], repo);
  runGit(['commit', '-q', '-m', 'dep'], repo);
  const worktree2 = path.join(base, 'worktree2');
  runGit(['worktree', 'add', '-q', '-b', 'wt2', worktree2], repo);

  const home = makeTempDir();
  const repoRoot = fs.realpathSync(repo);
  const wt2Root = fs.realpathSync(worktree2);
  const replacementMap = {
    '.': [],
    'dep.txt': ['dep.txt'],
  };
  writeManifest(repo, {
    [`cat '${repoRoot}/dep.txt' >/dev/null`]: replacementMap,
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: repo, home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(parseRunLine(first.stdout)[0].action, 'RUN');
  const records = readOnlyRecords(home);
  assert.equal(records.length, 1);
  const record = records[0].record;
  assert.equal(record.commandIdentity, "cat '<repo>/dep.txt' >/dev/null");
  assert.ok(record.dependencies.some((dependency) => dependency.path === 'dep.txt'));
  assert.match(records[0].file, new RegExp(`/${sha256Hex(canonicalPath(path.join(repo, '.git')))}/`));

  writeManifest(worktree2, {
    [`cat '${wt2Root}/dep.txt' >/dev/null`]: replacementMap,
  });
  const second = runAnchor(['--hash-time-ms', '0'], { cwd: worktree2, home });
  assert.equal(second.status, 0, second.stderr);
  const secondRuns = parseRunLine(second.stdout);
  assert.equal(secondRuns.length, 1);
  assert.equal(secondRuns[0].action, 'SKIP');
  assert.equal(secondRuns[0].command, `cat '${wt2Root}/dep.txt' >/dev/null`);
  assert.equal(findCacheRecords(home).length, 1);
});

test('out-of-tree absolute paths remain literal and checkout-local across worktrees', () => {
  const base = makeTempDir();
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo);
  initGitRepo(repo);
  const worktree2 = path.join(base, 'worktree2');
  runGit(['worktree', 'add', '-q', '-b', 'wt2', worktree2], repo);
  const outside1 = path.join(base, 'outside1');
  const outside2 = path.join(base, 'outside2');
  fs.mkdirSync(outside1);
  fs.mkdirSync(outside2);
  fs.writeFileSync(path.join(outside1, 'script.sh'), 'exit 0\n');
  fs.writeFileSync(path.join(outside2, 'script.sh'), 'exit 0\n');

  const home = makeTempDir();
  writeManifest(repo, {
    [`sh '${fs.realpathSync(outside1)}/script.sh' && printf 'one\\n' >> runs.txt`]: {
      'build/target': [path.join(fs.realpathSync(outside1), 'script.sh')],
    },
  });
  const first = runAnchor(['--hash-time-ms', '0'], { cwd: repo, home });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(parseRunLine(first.stdout)[0].action, 'RUN');
  const firstRecords = readOnlyRecords(home);
  assert.equal(firstRecords.length, 1);
  assert.ok(
    firstRecords[0].record.dependencies.some(
      (dependency) =>
        dependency.path === path.join(fs.realpathSync(outside1), 'script.sh'),
    ),
  );

  writeManifest(worktree2, {
    [`sh '${fs.realpathSync(outside2)}/script.sh' && printf 'two\\n' >> runs.txt`]: {
      'build/target': [path.join(fs.realpathSync(outside2), 'script.sh')],
    },
  });
  const second = runAnchor(['--hash-time-ms', '0'], { cwd: worktree2, home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(parseRunLine(second.stdout)[0].action, 'RUN');
  assert.equal(findCacheRecords(home).length, 2);
});

test('non-git directories get distinct fallback cache identities', () => {
  const home = makeTempDir();
  const dirA = makeTempDir();
  const dirB = makeTempDir();
  for (const dir of [dirA, dirB]) {
    fs.writeFileSync(path.join(dir, 'dep.txt'), 'same');
    writeManifest(dir, { true: { target: ['dep.txt'] } });
    const result = runAnchor(['--hash-time-ms', '0'], { cwd: dir, home });
    assert.equal(result.status, 0, result.stderr);
  }
  const records = readOnlyRecords(home);
  assert.equal(records.length, 2);
  const identityDirs = new Set(
    records.map(({ file }) => path.relative(path.join(home, '.cache', 'anchor'), file).split(path.sep)[0]),
  );
  assert.equal(identityDirs.size, 2);
});
