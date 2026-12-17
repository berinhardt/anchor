import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeTempDir,
  parseRunLine,
  readOnlyRecords,
  repoRoot,
  runAnchor,
} from './helpers.js';
import { probeTraceCapability } from '../src/trace.js';

const cmakeDir = path.join(repoRoot, 'cmake');
const fixtureDir = path.join(repoRoot, 'tests', 'fixtures', 'cmake-doctest');
const prebuiltMode = 0o755;

function runCommand(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}

function requireTool(command, args = ['--version']) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  return result.status === 0;
}

const makefilesToolsAvailable =
  requireTool('cmake') && requireTool('make') && requireTool('c++') && requireTool('ctest');

const bothGeneratorsToolsAvailable =
  makefilesToolsAvailable && requireTool('ninja');

function createFixture(prefix = 'anchor-cmake-makefiles-fixture-') {
  const workspace = makeTempDir(prefix);
  const sourceDir = path.join(workspace, 'project');
  const buildDir = path.join(sourceDir, 'build');
  fs.cpSync(fixtureDir, sourceDir, { recursive: true });
  fs.chmodSync(path.join(sourceDir, 'prebuilt', 'fake_doctest.sh'), prebuiltMode);
  return {
    workspace,
    sourceDir,
    buildDir,
    manifestPath: path.join(sourceDir, 'tests.anchor'),
  };
}

function configureFixture(fixture, extraArgs = [], options = {}) {
  return runCommand('cmake', [
    '-S',
    fixture.sourceDir,
    '-B',
    fixture.buildDir,
    '-G',
    options.generator ?? 'Unix Makefiles',
    `-DANCHOR_CMAKE_DIR=${cmakeDir}`,
    ...extraArgs,
  ]);
}

function buildFixture(fixture, targets = [], options = {}) {
  const args = ['--build', fixture.buildDir];
  if (options.config) args.push('--config', options.config);
  if (targets.length > 0) args.push('--target', ...targets);
  return runCommand('cmake', args);
}

function runManifestTarget(fixture) {
  return buildFixture(fixture, ['anchor_manifest']);
}

function configureBuildExtract(fixture, options = {}) {
  const configure = configureFixture(fixture, options.extraArgs ?? [], options);
  assert.equal(configure.status, 0, `configure failed:\n${configure.stdout}\n${configure.stderr}`);
  const build = buildFixture(fixture);
  assert.equal(build.status, 0, `build failed:\n${build.stdout}\n${build.stderr}`);
  const extract = runManifestTarget(fixture);
  return { configure, build, extract };
}

function readManifest(fixture) {
  return JSON.parse(fs.readFileSync(fixture.manifestPath, 'utf8'));
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

function createMinimalProject(options = {}) {
  const workspace = makeTempDir('anchor-cmake-makefiles-minimal-');
  const sourceDir = path.join(workspace, 'project');
  const buildDir = path.join(sourceDir, 'build');
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'main.cpp'), 'int main() { return 0; }\n');
  const extraTests = [];
  if (options.duplicateCommand) {
    extraTests.push('add_test(NAME T2 COMMAND t)');
  }
  if (options.property) {
    extraTests.push(
      `set_tests_properties(T PROPERTIES ${options.property} "${options.propertyValue ?? ''}")`,
    );
  }
  fs.writeFileSync(
    path.join(sourceDir, 'CMakeLists.txt'),
    `cmake_minimum_required(VERSION 3.27)
project(anchor_makefiles_minimal CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)
include(CTest)
enable_testing()
add_executable(t main.cpp)
add_test(NAME T COMMAND t)
${extraTests.join('\n')}
include("\${ANCHOR_CMAKE_DIR}/AnchorManifest.cmake")
anchor_add_manifest(NAME anchor_manifest)
`,
  );
  return {
    workspace,
    sourceDir,
    buildDir,
    manifestPath: path.join(sourceDir, 'tests.anchor'),
  };
}

function assertNoTemporaryOutputs(directory) {
  const leftovers = fs
    .readdirSync(directory)
    .filter((name) => name.includes('.tmp-'));
  assert.deepEqual(leftovers, []);
}

test('Unix Makefiles extractor generates a manifest from .o.d depfiles without consolidated files', { skip: !makefilesToolsAvailable }, () => {
  const fixture = createFixture();
  const configure = configureFixture(fixture);
  assert.equal(configure.status, 0, `${configure.stdout}\n${configure.stderr}`);
  const build = buildFixture(fixture);
  assert.equal(build.status, 0, `${build.stdout}\n${build.stderr}`);

  // Consolidated compiler dependency files can lag or be removed; extraction
  // must rely on the per-object compiler-produced .o.d depfiles.
  for (const name of ['compiler_depend.make', 'depend.make']) {
    fs.rmSync(path.join(fixture.buildDir, 'CMakeFiles', 'test_a.dir', name), {
      force: true,
    });
  }

  const extract = runManifestTarget(fixture);
  assert.equal(extract.status, 0, `${extract.stdout}\n${extract.stderr}`);
  const manifest = readManifest(fixture);

  const commandA1 = `cd 'build' && ${shellQuote(path.join(fixture.buildDir, 'test_a'))} '--case=TestA.Case1'`;
  assert.ok(Object.hasOwn(manifest, commandA1), Object.keys(manifest).join('\n'));
  const mapA1 = manifest[commandA1];
  assert.deepEqual(Object.keys(mapA1), ['build/test_a']);
  const depsA1 = mapA1['build/test_a'];
  assert.ok(depsA1.includes('tests/TestA.cpp'));
  assert.ok(depsA1.includes('include/shared_feature.h'));
  assert.ok(depsA1.includes('lib/fixture_lib.cpp'));
  assert.ok(depsA1.includes('lib/fixture_lib.h'));
  const fingerprintDeps = depsA1.filter((dep) => dep.startsWith('build/.anchor/fingerprints/'));
  assert.equal(fingerprintDeps.length, 1);
  const fingerprintDoc = JSON.parse(
    fs.readFileSync(path.join(fixture.sourceDir, fingerprintDeps[0]), 'utf8'),
  );
  assert.equal(fingerprintDoc.details.generator, 'Unix Makefiles');
  assert.ok(fingerprintDoc.details.compileCommands.length > 0);

  const commandB1 = Object.keys(manifest).find((command) =>
    command.endsWith("'--case=TestB.Case1'"),
  );
  assert.ok(commandB1);
  const depsB1 = manifest[commandB1]['build/test_b'];
  assert.ok(depsB1.includes('build/generated/generated_version.h'));
  assert.equal(depsB1.includes('include/shared_feature.h'), false);
});

test('Unix Makefiles extraction rejects missing, stale, malformed, and untied .o.d depfiles', { skip: !makefilesToolsAvailable }, () => {
  // Missing .o.d depfile.
  {
    const fixture = createMinimalProject();
    const configure = configureFixture(fixture);
    assert.equal(configure.status, 0, configure.stderr);
    const build = buildFixture(fixture);
    assert.equal(build.status, 0, build.stderr);
    const depfile = path.join(
      fixture.buildDir,
      'CMakeFiles',
      't.dir',
      'main.cpp.o.d',
    );
    assert.equal(fs.existsSync(depfile), true);
    fs.rmSync(depfile);
    const extract = runManifestTarget(fixture);
    assert.notEqual(extract.status, 0);
    assert.match(extract.stderr, /missing Unix Makefiles depfile/i);
    assert.equal(fs.existsSync(fixture.manifestPath), false);
  }

  // Malformed .o.d depfile.
  {
    const fixture = createMinimalProject();
    const configure = configureFixture(fixture);
    assert.equal(configure.status, 0, configure.stderr);
    const build = buildFixture(fixture);
    assert.equal(build.status, 0, build.stderr);
    const depfile = path.join(
      fixture.buildDir,
      'CMakeFiles',
      't.dir',
      'main.cpp.o.d',
    );
    fs.writeFileSync(depfile, 'this is not a dependency rule\n');
    const extract = runManifestTarget(fixture);
    assert.notEqual(extract.status, 0);
    assert.match(extract.stderr, /malformed Unix Makefiles depfile/i);
    assert.equal(fs.existsSync(fixture.manifestPath), false);
  }

  // Source newer than the object file: stale depfile.
  {
    const fixture = createMinimalProject();
    const configure = configureFixture(fixture);
    assert.equal(configure.status, 0, configure.stderr);
    const build = buildFixture(fixture);
    assert.equal(build.status, 0, build.stderr);
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(fixture.sourceDir, 'main.cpp'), future, future);
    const extract = runManifestTarget(fixture);
    assert.notEqual(extract.status, 0);
    assert.match(extract.stderr, /stale Unix Makefiles depfile/i);
    assert.match(extract.stderr, /newer than the object/i);
    assert.equal(fs.existsSync(fixture.manifestPath), false);
  }

  // Dependency referenced by .o.d is missing.
  {
    const fixture = createMinimalProject();
    const configure = configureFixture(fixture);
    assert.equal(configure.status, 0, configure.stderr);
    const build = buildFixture(fixture);
    assert.equal(build.status, 0, build.stderr);
    const depfile = path.join(
      fixture.buildDir,
      'CMakeFiles',
      't.dir',
      'main.cpp.o.d',
    );
    const depfileContent = fs.readFileSync(depfile, 'utf8').trimEnd();
    fs.writeFileSync(
      depfile,
      `${depfileContent} \\\n /nonexistent/anchor_missing_header.h\n`,
    );
    const extract = runManifestTarget(fixture);
    assert.notEqual(extract.status, 0);
    assert.match(extract.stderr, /references missing dependency/i);
    assert.equal(fs.existsSync(fixture.manifestPath), false);
  }

  // Depfile rule target does not match the compile_commands.json output.
  {
    const fixture = createMinimalProject();
    const configure = configureFixture(fixture);
    assert.equal(configure.status, 0, configure.stderr);
    const build = buildFixture(fixture);
    assert.equal(build.status, 0, build.stderr);
    const depfile = path.join(
      fixture.buildDir,
      'CMakeFiles',
      't.dir',
      'main.cpp.o.d',
    );
    const original = fs.readFileSync(depfile, 'utf8');
    const mutated = original.replace(
      'CMakeFiles/t.dir/main.cpp.o:',
      'CMakeFiles/other.dir/main.cpp.o:',
    );
    assert.notEqual(mutated, original);
    fs.writeFileSync(depfile, mutated);
    const extract = runManifestTarget(fixture);
    assert.notEqual(extract.status, 0);
    assert.match(extract.stderr, /Unix Makefiles depfile/i);
    assert.match(extract.stderr, /does not match|mismatch/i);
    assert.equal(fs.existsSync(fixture.manifestPath), false);
  }

  // compile_commands.json output points to an object whose .o.d is missing:
  // depfile extraction is tied to compile_commands.json outputs.
  {
    const fixture = createMinimalProject();
    const configure = configureFixture(fixture);
    assert.equal(configure.status, 0, configure.stderr);
    const build = buildFixture(fixture);
    assert.equal(build.status, 0, build.stderr);
    const originalObject = path.join(
      fixture.buildDir,
      'CMakeFiles',
      't.dir',
      'main.cpp.o',
    );
    const alternateObject = path.join(
      fixture.buildDir,
      'CMakeFiles',
      't.dir',
      'alt.cpp.o',
    );
    fs.copyFileSync(originalObject, alternateObject);
    const compileCommandsPath = path.join(fixture.buildDir, 'compile_commands.json');
    const compileCommands = JSON.parse(fs.readFileSync(compileCommandsPath, 'utf8'));
    compileCommands[0].output = 'CMakeFiles/t.dir/alt.cpp.o';
    fs.writeFileSync(compileCommandsPath, `${JSON.stringify(compileCommands, null, 2)}\n`);
    const extract = runManifestTarget(fixture);
    assert.notEqual(extract.status, 0);
    assert.match(extract.stderr, /missing Unix Makefiles depfile/i);
    assert.match(extract.stderr, /alt\.cpp\.o\.d|alt\.cpp\.o/);
    assert.equal(fs.existsSync(fixture.manifestPath), false);
  }
});

test('Unix Makefiles coverage rejects unsupported generators, duplicate commands, unsupported properties, missing commands, and fingerprint write failures', { skip: !makefilesToolsAvailable }, () => {
  // Unsupported generator.
  {
    const workspace = makeTempDir('anchor-makefiles-generator-');
    const sourceDir = path.join(workspace, 'src');
    const buildDir = path.join(workspace, 'build');
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.mkdirSync(buildDir, { recursive: true });
    fs.writeFileSync(
      path.join(buildDir, 'CMakeCache.txt'),
      'CMAKE_GENERATOR:INTERNAL=Xcode\n',
    );
    const manifestPath = path.join(sourceDir, 'tests.anchor');
    const result = runCommand(process.execPath, [
      path.join(cmakeDir, 'anchor-manifest.mjs'),
      '--build-dir',
      buildDir,
      '--source-dir',
      sourceDir,
      '--manifest',
      manifestPath,
    ]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /unsupported CMake generator "Xcode"/i);
    assert.match(result.stderr, /supports Ninja, Ninja Multi-Config, and Unix Makefiles/i);
    assert.equal(fs.existsSync(manifestPath), false);
  }

  // Duplicate generated command.
  {
    const fixture = createMinimalProject({ duplicateCommand: true });
    const configure = configureFixture(fixture);
    assert.equal(configure.status, 0, configure.stderr);
    const build = buildFixture(fixture);
    assert.equal(build.status, 0, build.stderr);
    const extract = runManifestTarget(fixture);
    assert.notEqual(extract.status, 0);
    assert.match(extract.stderr, /duplicate generated test command/i);
    assert.equal(fs.existsSync(fixture.manifestPath), false);
  }

  // Unsupported CTest property.
  {
    const fixture = createMinimalProject({ property: 'TIMEOUT', propertyValue: '5' });
    const configure = configureFixture(fixture);
    assert.equal(configure.status, 0, configure.stderr);
    const build = buildFixture(fixture);
    assert.equal(build.status, 0, build.stderr);
    const extract = runManifestTarget(fixture);
    assert.notEqual(extract.status, 0);
    assert.match(extract.stderr, /unsupported CTest property TIMEOUT/i);
    assert.equal(fs.existsSync(fixture.manifestPath), false);
  }

  // Missing command before build.
  {
    const fixture = createMinimalProject();
    const configure = configureFixture(fixture);
    assert.equal(configure.status, 0, configure.stderr);
    const extract = runManifestTarget(fixture);
    assert.notEqual(extract.status, 0);
    assert.match(extract.stderr, /no resolved command argv/i);
    assert.match(extract.stderr, /build the test targets/i);
    assert.equal(fs.existsSync(fixture.manifestPath), false);
  }

  // Build fingerprint output failure preserves existing manifest and temp state.
  {
    const fixture = createMinimalProject();
    const configure = configureFixture(fixture);
    assert.equal(configure.status, 0, configure.stderr);
    const build = buildFixture(fixture);
    assert.equal(build.status, 0, build.stderr);
    fs.writeFileSync(fixture.manifestPath, '{"sentinel": {}}\n');
    fs.writeFileSync(path.join(fixture.buildDir, '.anchor'), 'not a directory\n');
    const extract = runManifestTarget(fixture);
    assert.notEqual(extract.status, 0);
    assert.match(extract.stderr, /anchor-manifest: ERROR/i);
    assert.equal(fs.readFileSync(fixture.manifestPath, 'utf8'), '{"sentinel": {}}\n');
    assertNoTemporaryOutputs(fixture.sourceDir);
  }
});

test('fake doctest fixture generates manifests and drives Anchor selection under both Ninja and Unix Makefiles', { skip: !bothGeneratorsToolsAvailable || !probeTraceCapability().available }, () => {
  const enabledCount = 14;
  for (const generator of ['Ninja', 'Unix Makefiles']) {
    const fixture = createFixture(
      `anchor-cmake-both-${generator === 'Ninja' ? 'ninja' : 'makefiles'}-`,
    );
    const { extract } = configureBuildExtract(fixture, { generator });
    assert.equal(extract.status, 0, `${generator}: ${extract.stdout}\n${extract.stderr}`);
    const manifest = readManifest(fixture);
    assert.equal(Object.keys(manifest).length, enabledCount, generator);
    assert.equal(
      Object.values(manifest).every((replacementMap) => typeof replacementMap === 'object'),
      true,
    );

    const commandA1 = `cd 'build' && ${shellQuote(path.join(fixture.buildDir, 'test_a'))} '--case=TestA.Case1'`;
    assert.ok(Object.hasOwn(manifest, commandA1), `${generator}: ${Object.keys(manifest).join('\n')}`);
    assert.ok(manifest[commandA1]['build/test_a'].includes('include/shared_feature.h'));

    const home = makeTempDir('anchor-cmake-both-home-');
    const run = () =>
      runAnchor(['--hash-time-ms', '0'], { cwd: fixture.sourceDir, home });

    const first = run();
    assert.equal(first.status, 0, `${generator}: ${first.stdout}\n${first.stderr}`);
    const firstRuns = parseRunLine(first.stdout);
    assert.equal(firstRuns.length, enabledCount, generator);
    assert.deepEqual(new Set(firstRuns.map((entry) => entry.action)), new Set(['RUN']));
    assert.deepEqual(new Set(firstRuns.map((entry) => entry.status)), new Set(['PASS']));
    assert.equal(readOnlyRecords(home).length, enabledCount, generator);

    const unchanged = run();
    assert.equal(unchanged.status, 0, `${generator}: ${unchanged.stdout}\n${unchanged.stderr}`);
    const unchangedRuns = parseRunLine(unchanged.stdout);
    assert.equal(unchangedRuns.length, enabledCount, generator);
    assert.deepEqual(new Set(unchangedRuns.map((entry) => entry.action)), new Set(['SKIP']));

    fs.appendFileSync(path.join(fixture.sourceDir, 'tests', 'TestA.cpp'), '// source change\n');
    const sourceChanged = run();
    assert.equal(sourceChanged.status, 0, `${generator}: ${sourceChanged.stdout}\n${sourceChanged.stderr}`);
    const sourceChangedRuns = parseRunLine(sourceChanged.stdout).filter(
      (entry) => entry.action === 'RUN',
    );
    assert.equal(sourceChangedRuns.length, 4, generator);
    for (const entry of sourceChangedRuns) {
      assert.ok(entry.command.includes(path.join(fixture.buildDir, 'test_a')), generator);
      assert.match(entry.detail, /reason=dependency-changed/, generator);
    }
  }
});
