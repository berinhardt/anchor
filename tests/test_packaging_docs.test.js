import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, repoRoot, runAnchor } from './helpers.js';

test('npm pack tarball includes the bin entry and both CMake helpers without leaving repo artifacts', () => {
  const packDir = makeTempDir('anchor-pack-');
  const result = spawnSync('npm', ['pack', '--pack-destination', packDir], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    env: {
      ...process.env,
      npm_config_cache: path.join(packDir, 'npm-cache'),
    },
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

  const tarballs = fs
    .readdirSync(packDir)
    .filter((name) => name.endsWith('.tgz'));
  assert.equal(tarballs.length, 1, `expected one tarball, got ${tarballs.join(', ')}`);
  const tarballPath = path.join(packDir, tarballs[0]);
  const extractDir = path.join(packDir, 'extract');
  fs.mkdirSync(extractDir);
  const extract = spawnSync('tar', ['-xzf', tarballPath, '-C', extractDir], {
    encoding: 'utf8',
  });
  if (extract.error) throw extract.error;
  assert.equal(extract.status, 0, extract.stderr);

  const packageDir = path.join(extractDir, 'package');
  const packedPackage = JSON.parse(
    fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'),
  );
  assert.equal(packedPackage.bin.anchor, 'src/cli.js');
  const cliFile = path.join(packageDir, 'src', 'cli.js');
  assert.equal(fs.existsSync(cliFile), true);
  assert.notEqual(fs.statSync(cliFile).mode & 0o111, 0);
  assert.equal(
    fs.existsSync(path.join(packageDir, 'cmake', 'AnchorManifest.cmake')),
    true,
  );
  assert.equal(
    fs.existsSync(path.join(packageDir, 'cmake', 'anchor-manifest.mjs')),
    true,
  );
  assert.equal(fs.existsSync(path.join(packageDir, 'README.md')), true);

  const leftoverArtifacts = fs
    .readdirSync(repoRoot)
    .filter((name) => name.endsWith('.tgz') || name.endsWith('.tar.gz'));
  assert.deepEqual(leftoverArtifacts, []);
});

test('README and CLI help document usage, manifest semantics, cache, tracing, and CMake support', () => {
  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  assert.match(readme, /anchor \[--hash-time-ms <ms>\] \[tests\.anchor\]/);
  assert.match(readme, /--hash-time-ms/);
  assert.match(readme, /replacement map|replacement-map/i);
  assert.match(readme, /tests\.anchor/);
  assert.match(readme, /\$HOME\/\.cache\/anchor/);
  assert.match(readme, /Linux/);
  assert.match(readme, /strace/);
  assert.match(readme, /untraced and uncached/i);
  assert.match(readme, /Ninja or Unix Makefiles|Ninja and Unix Makefiles/i);
  assert.doesNotMatch(readme, /Ninja,Ninja Multi-Config|Ninja\/Ninja\s+Multi-Config/i);
  assert.match(readme, /CMAKE_EXPORT_COMPILE_COMMANDS/);
  for (const property of [
    'WILL_FAIL',
    'SKIP_RETURN_CODE',
    'TIMEOUT',
    'PASS_REGULAR_EXPRESSION',
    'FAIL_REGULAR_EXPRESSION',
    'SKIP_REGULAR_EXPRESSION',
    'ENVIRONMENT_MODIFICATION',
    'FIXTURES_SETUP',
    'FIXTURES_REQUIRED',
    'FIXTURES_CLEANUP',
    'RESOURCE_LOCK',
    'REQUIRED_FILES',
    'DEPENDS',
  ]) {
    assert.match(readme, new RegExp(property));
  }

  const dir = makeTempDir();
  const help = runAnchor(['--help'], { cwd: dir });
  assert.equal(help.status, 0, help.stderr);
  assert.match(
    help.stdout,
    /usage: anchor \[--hash-time-ms <ms>\] \[tests\.anchor\]/,
  );
  assert.match(help.stdout, /--hash-time-ms/);
  assert.match(help.stdout, /tests\.anchor/);
});
