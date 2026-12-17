import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  initGitRepo,
  makeTempDir,
  parseRunLine,
  parseSummary,
  readOnlyRecords,
  repoRoot,
  runAnchor,
  runGit,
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

const toolsAvailable =
  requireTool('cmake') && requireTool('ninja') && requireTool('c++') && requireTool('ctest');

function createFixture(prefix = 'anchor-cmake-fixture-') {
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
  const args = [
    '-S',
    fixture.sourceDir,
    '-B',
    fixture.buildDir,
    '-G',
    options.generator ?? 'Ninja',
    `-DANCHOR_CMAKE_DIR=${cmakeDir}`,
    ...extraArgs,
  ];
  return runCommand('cmake', args, options);
}

function buildFixture(fixture, targets = [], options = {}) {
  const args = ['--build', fixture.buildDir];
  if (options.config) args.push('--config', options.config);
  if (targets.length > 0) args.push('--target', ...targets);
  return runCommand('cmake', args, options);
}

function runManifestTarget(fixture, options = {}) {
  return buildFixture(fixture, ['anchor_manifest'], options);
}

function configureBuildExtract(fixture, options = {}) {
  const configure = configureFixture(fixture, options.extraArgs ?? [], options);
  assert.equal(configure.status, 0, `configure failed:\n${configure.stdout}\n${configure.stderr}`);
  const build = buildFixture(fixture, options.targets ?? []);
  assert.equal(build.status, 0, `build failed:\n${build.stdout}\n${build.stderr}`);
  const extract = runManifestTarget(fixture, options);
  return { configure, build, extract };
}

function readManifest(fixture) {
  return JSON.parse(fs.readFileSync(fixture.manifestPath, 'utf8'));
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

function createMinimalProject(options = {}) {
  const workspace = makeTempDir('anchor-cmake-minimal-');
  const sourceDir = path.join(workspace, 'project');
  const buildDir = path.join(sourceDir, 'build');
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'main.cpp'), 'int main() { return 0; }\n');
  const exportLine =
    options.exportCompileCommands === false
      ? ''
      : 'set(CMAKE_EXPORT_COMPILE_COMMANDS ON)\n';
  const extraTests = [];
  if (options.duplicateCommand) {
    extraTests.push('add_test(NAME T2 COMMAND t)');
  }
  if (options.inBuildTokenMissingArtifact) {
    extraTests.push(
      'add_test(NAME BadArg COMMAND t "${CMAKE_BINARY_DIR}/not_an_artifact.txt")',
    );
  }
  if (options.property) {
    if (options.property === 'DEPENDS') {
      extraTests.push('add_test(NAME Other COMMAND t --other)');
      extraTests.push('set_tests_properties(T PROPERTIES DEPENDS Other)');
    } else {
      extraTests.push(
        `set_tests_properties(T PROPERTIES ${options.property} "${options.propertyValue ?? ''}")`,
      );
    }
  }
  fs.writeFileSync(
    path.join(sourceDir, 'CMakeLists.txt'),
    `cmake_minimum_required(VERSION 3.27)
project(anchor_minimal CXX)
set(CMAKE_CXX_STANDARD 17)
${exportLine}include(CTest)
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

function unsupportedPropertyValues() {
  return [
    ['WILL_FAIL', 'TRUE'],
    ['SKIP_RETURN_CODE', '77'],
    ['TIMEOUT', '5'],
    ['PASS_REGULAR_EXPRESSION', 'PASS'],
    ['FAIL_REGULAR_EXPRESSION', 'FAIL'],
    ['SKIP_REGULAR_EXPRESSION', 'SKIP'],
    ['ENVIRONMENT_MODIFICATION', 'TEST_ENV:set:foo=bar'],
    ['FIXTURES_SETUP', 'fixture'],
    ['FIXTURES_REQUIRED', 'fixture'],
    ['FIXTURES_CLEANUP', 'fixture'],
    ['RESOURCE_LOCK', 'lock'],
    ['REQUIRED_FILES', 'somefile.txt'],
    ['DEPENDS', ''],
  ];
}

function findCommands(manifest, suffix) {
  return Object.keys(manifest).filter((command) => command.endsWith(suffix));
}

test('CMake helper and extractor generate a Ninja manifest from CTest registrations', { skip: !toolsAvailable }, () => {
  const fixture = createFixture();
  const { extract } = configureBuildExtract(fixture);
  assert.equal(extract.status, 0, `${extract.stdout}\n${extract.stderr}`);
  assert.equal(fs.existsSync(fixture.manifestPath), true);
  const manifest = readManifest(fixture);

  const commandA1 = `cd 'build' && ${shellQuote(path.join(fixture.buildDir, 'test_a'))} '--case=TestA.Case1'`;
  assert.ok(Object.hasOwn(manifest, commandA1), `missing command ${commandA1} in ${Object.keys(manifest).join('\n')}`);
  const mapA1 = manifest[commandA1];
  assert.deepEqual(Object.keys(mapA1), ['build/test_a']);
  const depsA1 = mapA1['build/test_a'];
  assert.ok(depsA1.includes('tests/TestA.cpp'));
  assert.ok(depsA1.includes('include/shared_feature.h'));
  assert.ok(depsA1.includes('lib/fixture_lib.cpp'));
  assert.ok(depsA1.includes('lib/fixture_lib.h'));
  const fingerprintDeps = depsA1.filter((dep) => dep.startsWith('build/.anchor/'));
  assert.equal(fingerprintDeps.length, 1);
  assert.equal(fs.existsSync(path.join(fixture.sourceDir, fingerprintDeps[0])), true);
});

test('extractor encodes ENVIRONMENT, working directories, exact argv, launchers, monolithic targets, and external binaries', { skip: !toolsAvailable }, () => {
  const fixture = createFixture();
  const { extract } = configureBuildExtract(fixture);
  assert.equal(extract.status, 0, `${extract.stdout}\n${extract.stderr}`);
  const manifest = readManifest(fixture);
  const testA = shellQuote(path.join(fixture.buildDir, 'test_a'));
  const testB = shellQuote(path.join(fixture.buildDir, 'test_b'));
  const testMono = shellQuote(path.join(fixture.buildDir, 'test_mono'));

  const envCommand = `cd 'build' && env 'ANCHOR_ENV_ONE=hello world' 'ANCHOR_ENV_TWO=second value' ${testB} '--case=Env.Check'`;
  assert.ok(Object.hasOwn(manifest, envCommand), Object.keys(manifest).join('\n'));
  assert.deepEqual(Object.keys(manifest[envCommand]), ['build/test_b']);
  const envDeps = manifest[envCommand]['build/test_b'];
  assert.ok(envDeps.includes('tests/TestB.cpp'));
  assert.ok(envDeps.includes('build/generated/generated_version.h'));
  assert.equal(envDeps.includes('include/shared_feature.h'), false);
  assert.equal(envDeps.includes('lib/fixture_lib.cpp'), false);

  const workDirCommand = `cd 'build/workdir' && ${testA} '--case=WorkDir.Check'`;
  assert.ok(Object.hasOwn(manifest, workDirCommand), Object.keys(manifest).join('\n'));

  const argPathCommand =
    `cd 'build' && ${testA} '--case=ArgPath.Check' ` +
    `${shellQuote(path.join(fs.realpathSync(fixture.sourceDir), 'data', 'arg_value.txt'))}`;
  assert.ok(Object.hasOwn(manifest, argPathCommand), Object.keys(manifest).join('\n'));

  const launcherCommand = findCommands(manifest, "'--case=Launch.Check'");
  assert.equal(launcherCommand.length, 1);
  assert.equal(launcherCommand[0].startsWith("cd 'build' && "), true);
  assert.ok(launcherCommand[0].includes(testB));
  assert.deepEqual(Object.keys(manifest[launcherCommand[0]]), ['build/test_b']);

  const argTargetCommand = Object.keys(manifest).find(
    (command) => command.startsWith("cd 'build' && '/bin/true' ") && command.includes(path.join(fixture.buildDir, 'test_b')),
  );
  assert.ok(argTargetCommand, Object.keys(manifest).join('\n'));
  assert.deepEqual(Object.keys(manifest[argTargetCommand]), ['build/test_b']);

  const externalCommands = Object.keys(manifest).filter((command) =>
    command.includes(path.join(fixture.sourceDir, 'prebuilt', 'fake_doctest.sh')),
  );
  assert.equal(externalCommands.length, 1);
  assert.deepEqual(manifest[externalCommands[0]], {});

  for (const suffix of ["'--case=Mono.One'", "'--case=Mono.Two'"]) {
    const commands = findCommands(manifest, suffix);
    assert.equal(commands.length, 1);
    assert.ok(commands[0].includes(testMono));
    assert.deepEqual(Object.keys(manifest[commands[0]]), ['build/test_mono']);
    const deps = manifest[commands[0]]['build/test_mono'];
    assert.ok(deps.includes('tests/mono_a.cpp'));
    assert.ok(deps.includes('tests/mono_b.cpp'));
  }

  const disabledCommands = Object.keys(manifest).filter((command) =>
    command.endsWith("'--case=TestA.Case1'"),
  );
  assert.equal(disabledCommands.length, 1);
  assert.equal(disabledCommands[0], `cd 'build' && ${testA} '--case=TestA.Case1'`);

  const fingerprints = new Set();
  for (const replacementMap of Object.values(manifest)) {
    for (const deps of Object.values(replacementMap)) {
      for (const dep of deps) {
        if (dep.startsWith('build/.anchor/fingerprints/')) fingerprints.add(dep);
      }
    }
  }
  assert.equal(fingerprints.size, 4);
  for (const fingerprint of fingerprints) {
    const doc = JSON.parse(fs.readFileSync(path.join(fixture.sourceDir, fingerprint), 'utf8'));
    assert.match(doc.digest, /^[0-9a-f]{64}$/);
    assert.ok(Array.isArray(doc.details.compileCommands));
    assert.ok(doc.details.tools.length > 0);
    assert.equal(doc.details.generator, 'Ninja');
  }
});

test('extractor rejects unsupported CTest properties and duplicate generated commands', { skip: !toolsAvailable }, () => {
  for (const [property, value] of unsupportedPropertyValues()) {
    const fixture = createMinimalProject({ property, propertyValue: value });
    const configure = configureFixture(fixture);
    assert.equal(configure.status, 0, `${property}: ${configure.stderr}`);
    const build = buildFixture(fixture);
    assert.equal(build.status, 0, `${property}: ${build.stderr}`);
    fs.writeFileSync(fixture.manifestPath, '{"sentinel": {}}\n');
    const extract = runManifestTarget(fixture);
    assert.notEqual(extract.status, 0, `${property} should be rejected`);
    assert.match(extract.stderr, new RegExp(`unsupported CTest property ${property}`));
    assert.equal(fs.readFileSync(fixture.manifestPath, 'utf8'), '{"sentinel": {}}\n');
    assertNoTemporaryOutputs(fixture.sourceDir);
  }

  const duplicate = createMinimalProject({ duplicateCommand: true });
  const configured = configureFixture(duplicate);
  assert.equal(configured.status, 0, configured.stderr);
  const built = buildFixture(duplicate);
  assert.equal(built.status, 0, built.stderr);
  const extract = runManifestTarget(duplicate);
  assert.notEqual(extract.status, 0);
  assert.match(extract.stderr, /duplicate generated test command/i);
  assert.equal(fs.existsSync(duplicate.manifestPath), false);
  assertNoTemporaryOutputs(duplicate.sourceDir);
});

test('helper requires CMAKE_EXPORT_COMPILE_COMMANDS at configure time and extractor requires generated compile_commands.json', { skip: !toolsAvailable }, () => {
  const missingVariable = createMinimalProject({ exportCompileCommands: false });
  const failedConfigure = configureFixture(missingVariable);
  assert.notEqual(failedConfigure.status, 0);
  assert.match(
    `${failedConfigure.stdout}\n${failedConfigure.stderr}`,
    /CMAKE_EXPORT_COMPILE_COMMANDS/,
  );
  assert.match(
    `${failedConfigure.stdout}\n${failedConfigure.stderr}`,
    /before targets are created/i,
  );

  const missingFile = createMinimalProject();
  const configured = configureFixture(missingFile);
  assert.equal(configured.status, 0, configured.stderr);
  const built = buildFixture(missingFile);
  assert.equal(built.status, 0, built.stderr);
  fs.rmSync(path.join(missingFile.buildDir, 'compile_commands.json'));
  const extract = runManifestTarget(missingFile);
  assert.notEqual(extract.status, 0);
  assert.match(extract.stderr, /compile_commands\.json is missing/i);
  assert.match(extract.stderr, /CMAKE_EXPORT_COMPILE_COMMANDS=ON/);
  assert.equal(fs.existsSync(missingFile.manifestPath), false);
});

test('extractor rejects missing commands before build and unmatched in-build-tree tokens', { skip: !toolsAvailable }, () => {
  const unbuilt = createMinimalProject();
  const configure = configureFixture(unbuilt);
  assert.equal(configure.status, 0, configure.stderr);
  const extractUnbuilt = runManifestTarget(unbuilt);
  assert.notEqual(extractUnbuilt.status, 0);
  assert.match(extractUnbuilt.stderr, /no resolved command argv/i);
  assert.match(extractUnbuilt.stderr, /build the test targets/i);
  assert.equal(fs.existsSync(unbuilt.manifestPath), false);

  const unmatched = createMinimalProject({ inBuildTokenMissingArtifact: true });
  const configured = configureFixture(unmatched);
  assert.equal(configured.status, 0, configured.stderr);
  const built = buildFixture(unmatched);
  assert.equal(built.status, 0, built.stderr);
  const extractUnmatched = runManifestTarget(unmatched);
  assert.notEqual(extractUnmatched.status, 0);
  assert.match(extractUnmatched.stderr, /matches no CMake target artifact/i);
  assert.equal(fs.existsSync(unmatched.manifestPath), false);
});

test('extractor fails loudly on missing or stale Ninja depfiles', { skip: !toolsAvailable }, () => {
  // Missing object file.
  {
    const fixture = createMinimalProject();
    const configure = configureFixture(fixture);
    assert.equal(configure.status, 0, configure.stderr);
    const built = buildFixture(fixture);
    assert.equal(built.status, 0, built.stderr);
    const objectPath = path.join(
      fixture.buildDir,
      'CMakeFiles',
      't.dir',
      'main.cpp.o',
    );
    fs.rmSync(objectPath);
    const extract = runManifestTarget(fixture);
    assert.notEqual(extract.status, 0);
    assert.match(extract.stderr, /object file .* is missing/i);
    assert.equal(fs.existsSync(fixture.manifestPath), false);
  }

  // Absent .ninja_deps depfile data.
  {
    const fixture = createMinimalProject();
    const configure = configureFixture(fixture);
    assert.equal(configure.status, 0, configure.stderr);
    const built = buildFixture(fixture);
    assert.equal(built.status, 0, built.stderr);
    fs.rmSync(path.join(fixture.buildDir, '.ninja_deps'));
    const extract = runManifestTarget(fixture);
    assert.notEqual(extract.status, 0);
    assert.match(extract.stderr, /stale or absent Ninja depfile data/i);
    assert.equal(fs.existsSync(fixture.manifestPath), false);
  }

  // Source newer than object file (stale depfile).
  {
    const fixture = createMinimalProject();
    const configure = configureFixture(fixture);
    assert.equal(configure.status, 0, configure.stderr);
    const built = buildFixture(fixture);
    assert.equal(built.status, 0, built.stderr);
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(fixture.sourceDir, 'main.cpp'), future, future);
    const extract = runManifestTarget(fixture);
    assert.notEqual(extract.status, 0);
    assert.match(extract.stderr, /stale Ninja depfile/i);
    assert.match(extract.stderr, /newer than the object/i);
    assert.equal(fs.existsSync(fixture.manifestPath), false);
  }
});

test('extractor rejects unsupported CMake generators clearly, including Ninja Multi-Config', () => {
  for (const generator of ['Xcode', 'Ninja Multi-Config']) {
    const workspace = makeTempDir('anchor-cmake-generator-');
    const sourceDir = path.join(workspace, 'src');
    const buildDir = path.join(workspace, 'build');
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.mkdirSync(buildDir, { recursive: true });
    fs.writeFileSync(
      path.join(buildDir, 'CMakeCache.txt'),
      `CMAKE_GENERATOR:INTERNAL=${generator}\n`,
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
    assert.match(
      result.stderr,
      new RegExp(`unsupported CMake generator "${generator.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`, 'i'),
    );
    assert.match(result.stderr, /supports only Ninja and Unix Makefiles/i);
    assert.equal(fs.existsSync(manifestPath), false);
  }
});

test('extractor rejects a real Ninja Multi-Config build with an unsupported-generator error', { skip: !toolsAvailable }, (t) => {
  const fixture = createMinimalProject();
  const configure = configureFixture(fixture, [], { generator: 'Ninja Multi-Config' });
  if (configure.status !== 0) {
    if (/not a known generator|Could not create named generator/i.test(`${configure.stdout}\n${configure.stderr}`)) {
      t.skip('Ninja Multi-Config generator is unavailable');
      return;
    }
    assert.fail(`configure failed:\n${configure.stdout}\n${configure.stderr}`);
  }
  const build = buildFixture(fixture, [], { config: 'Debug' });
  assert.equal(build.status, 0, build.stderr);
  const extract = runManifestTarget(fixture, { config: 'Debug' });
  assert.notEqual(extract.status, 0);
  assert.match(extract.stderr, /unsupported CMake generator "Ninja Multi-Config"/i);
  assert.match(extract.stderr, /supports only Ninja and Unix Makefiles/i);
  assert.equal(fs.existsSync(fixture.manifestPath), false);
});

test('target fingerprint file is deterministic and changes with build flags/config', { skip: !toolsAvailable }, () => {
  const fixture = createMinimalProject();
  const firstConfigure = configureFixture(fixture, ['-DCMAKE_BUILD_TYPE=Debug']);
  assert.equal(firstConfigure.status, 0, firstConfigure.stderr);
  const firstBuild = buildFixture(fixture);
  assert.equal(firstBuild.status, 0, firstBuild.stderr);
  const firstExtract = runManifestTarget(fixture);
  assert.equal(firstExtract.status, 0, firstExtract.stderr);
  const firstManifest = readManifest(fixture);
  const command = Object.keys(firstManifest)[0];
  const replacementMap = firstManifest[command];
  const replacementKey = Object.keys(replacementMap)[0];
  const fingerprintPath = replacementMap[replacementKey].find((dep) =>
    dep.startsWith('build/.anchor/fingerprints/'),
  );
  assert.ok(fingerprintPath);
  const fingerprintAbs = path.join(fixture.sourceDir, fingerprintPath);
  const firstFingerprintContent = fs.readFileSync(fingerprintAbs, 'utf8');
  const firstDoc = JSON.parse(firstFingerprintContent);
  assert.equal(firstDoc.details.buildType, 'Debug');
  assert.equal(firstDoc.details.generator, 'Ninja');
  assert.ok(
    firstDoc.details.compileCommands.some(
      (entry) => entry.target === 't' && entry.argv.includes('-g'),
    ),
  );
  assert.ok(
    firstDoc.details.tools.some(
      (tool) => tool.sha256.match(/^[0-9a-f]{64}$/) && tool.version.stdout.length > 0,
    ),
  );

  const secondExtract = runManifestTarget(fixture);
  assert.equal(secondExtract.status, 0, secondExtract.stderr);
  assert.equal(fs.readFileSync(fingerprintAbs, 'utf8'), firstFingerprintContent);
  assert.equal(
    JSON.parse(fs.readFileSync(fingerprintAbs, 'utf8')).digest,
    firstDoc.digest,
  );

  const changedConfigure = configureFixture(fixture, [
    '-DCMAKE_BUILD_TYPE=Debug',
    '-DCMAKE_CXX_FLAGS=-DANCHOR_FLAG_CHANGE=1',
  ]);
  assert.equal(changedConfigure.status, 0, changedConfigure.stderr);
  const changedBuild = buildFixture(fixture);
  assert.equal(changedBuild.status, 0, changedBuild.stderr);
  const changedExtract = runManifestTarget(fixture);
  assert.equal(changedExtract.status, 0, changedExtract.stderr);
  const secondManifest = readManifest(fixture);
  const secondCommand = Object.keys(secondManifest)[0];
  const secondFingerprintPath = secondManifest[secondCommand][Object.keys(secondManifest[secondCommand])[0]].find((dep) =>
    dep.startsWith('build/.anchor/fingerprints/'),
  );
  assert.equal(secondFingerprintPath, fingerprintPath);
  const secondDoc = JSON.parse(fs.readFileSync(fingerprintAbs, 'utf8'));
  assert.notEqual(secondDoc.digest, firstDoc.digest);
  assert.ok(
    secondDoc.details.compileCommands.some((entry) =>
      entry.argv.includes('-DANCHOR_FLAG_CHANGE=1'),
    ),
  );
});

test('end-to-end fake doctest flow drives the real Anchor CLI through selection changes', { skip: !toolsAvailable || !probeTraceCapability().available }, () => {
  const fixture = createFixture();
  const extracted = configureBuildExtract(fixture);
  assert.equal(extracted.extract.status, 0, extracted.extract.stderr);
  const home = makeTempDir('anchor-cmake-home-');
  const run = (extraArgs = []) =>
    runAnchor(['--hash-time-ms', '0', ...extraArgs], {
      cwd: fixture.sourceDir,
      home,
    });

  const enabledCount = 14;
  const first = run();
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
  const firstRuns = parseRunLine(first.stdout);
  assert.equal(firstRuns.length, enabledCount);
  assert.deepEqual(new Set(firstRuns.map((entry) => entry.action)), new Set(['RUN']));
  assert.deepEqual(new Set(firstRuns.map((entry) => entry.status)), new Set(['PASS']));
  const firstSummary = parseSummary(first.stdout);
  assert.equal(firstSummary.run, enabledCount);
  assert.equal(firstSummary.failed, 0);
  assert.equal(firstSummary.skipped, 0);
  assert.equal(readOnlyRecords(home).length, enabledCount);

  const unchanged = run();
  assert.equal(unchanged.status, 0, `${unchanged.stdout}\n${unchanged.stderr}`);
  const unchangedRuns = parseRunLine(unchanged.stdout);
  assert.equal(unchangedRuns.length, enabledCount);
  assert.deepEqual(new Set(unchangedRuns.map((entry) => entry.action)), new Set(['SKIP']));
  for (const entry of unchangedRuns) {
    assert.equal(entry.fields.reason, 'unchanged');
    assert.match(entry.detail, /reason=unchanged/);
    assert.match(entry.detail, /saved=[0-9.]+ms/);
    assert.match(entry.detail, /check=[0-9.]+ms/);
    assert.match(entry.detail, /hash=[0-9.]+ms/);
    assert.match(entry.detail, /hashed=\d+ reused=\d+ probed=\d+/);
  }
  const unchangedSummary = parseSummary(unchanged.stdout);
  assert.equal(unchangedSummary.run, 0);
  assert.equal(unchangedSummary.skipped, enabledCount);
  assert.equal(unchangedSummary.failed, 0);

  // Source change: only the per-file target TestA commands rerun.
  fs.appendFileSync(path.join(fixture.sourceDir, 'tests', 'TestA.cpp'), '// source change\n');
  const sourceChanged = run();
  assert.equal(sourceChanged.status, 0, `${sourceChanged.stdout}\n${sourceChanged.stderr}`);
  const sourceChangedRuns = parseRunLine(sourceChanged.stdout).filter((entry) => entry.action === 'RUN');
  assert.equal(sourceChangedRuns.length, 4);
  for (const entry of sourceChangedRuns) {
    assert.ok(entry.command.includes(path.join(fixture.buildDir, 'test_a')));
    assert.match(entry.detail, /reason=dependency-changed/);
  }

  // Shared header change: TestA and TestC rerun; TestB and mono stay skipped.
  fs.appendFileSync(path.join(fixture.sourceDir, 'include', 'shared_feature.h'), '// shared change\n');
  const headerChanged = run();
  assert.equal(headerChanged.status, 0, `${headerChanged.stdout}\n${headerChanged.stderr}`);
  const headerChangedRuns = parseRunLine(headerChanged.stdout).filter((entry) => entry.action === 'RUN');
  assert.equal(headerChangedRuns.length, 6);
  for (const entry of headerChangedRuns) {
    assert.ok(
      entry.command.includes(path.join(fixture.buildDir, 'test_a')) ||
        entry.command.includes(path.join(fixture.buildDir, 'test_c')),
      entry.command,
    );
    assert.match(entry.detail, /reason=dependency-changed/);
  }

  // Replacement-map change for one command forces only that command to rerun.
  const manifest = readManifest(fixture);
  const testBCommand = Object.keys(manifest).find((value) =>
    value.endsWith("'--case=TestB.Case1'"),
  );
  assert.ok(testBCommand);
  manifest[testBCommand]['tests/unused_replacement_alias.txt'] = [
    'tests/fake_doctest.h',
  ];
  fs.writeFileSync(fixture.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const mapChanged = run();
  assert.equal(mapChanged.status, 0, `${mapChanged.stdout}\n${mapChanged.stderr}`);
  const mapChangedRuns = parseRunLine(mapChanged.stdout).filter((entry) => entry.action === 'RUN');
  assert.equal(mapChangedRuns.length, 1);
  assert.equal(mapChangedRuns[0].command, testBCommand);
  assert.match(mapChangedRuns[0].detail, /reason=replacement-map-changed/);
  assert.equal(
    parseSummary(mapChanged.stdout).skipped,
    enabledCount - 1,
  );
  const mapStable = run();
  assert.equal(mapStable.status, 0, mapStable.stderr);
  assert.deepEqual(
    new Set(parseRunLine(mapStable.stdout).map((entry) => entry.action)),
    new Set(['SKIP']),
  );

  // Rebuild with changed compiler flags: fingerprints change, so every
  // target-associated command reruns. The external prebuilt command has an
  // empty replacement map; it may rerun if its runtime directory probes changed
  // while the build tree was rewritten.
  const reconfigure = configureFixture(fixture, ['-DCMAKE_CXX_FLAGS=-DANCHOR_E2E_FLAG=1']);
  assert.equal(reconfigure.status, 0, reconfigure.stderr);
  const rebuild = buildFixture(fixture);
  assert.equal(rebuild.status, 0, rebuild.stderr);
  const reExtract = runManifestTarget(fixture);
  assert.equal(reExtract.status, 0, reExtract.stderr);
  const rebuilt = run();
  assert.equal(rebuilt.status, 0, `${rebuilt.stdout}\n${rebuilt.stderr}`);
  const rebuiltRuns = parseRunLine(rebuilt.stdout);
  assert.equal(rebuiltRuns.length, enabledCount);
  const rebuiltRunEntries = rebuiltRuns.filter((entry) => entry.action === 'RUN');
  const rebuiltSkipEntries = rebuiltRuns.filter((entry) => entry.action === 'SKIP');
  const matchedRunEntries = rebuiltRunEntries.filter(
    (entry) => !entry.command.includes('prebuilt'),
  );
  assert.equal(matchedRunEntries.length, enabledCount - 1);
  for (const entry of matchedRunEntries) {
    assert.match(entry.detail, /reason=(dependency-changed|replacement-map-changed)/);
  }
  for (const entry of rebuiltSkipEntries) {
    assert.ok(entry.command.includes('prebuilt'));
    assert.match(entry.detail, /reason=unchanged/);
  }
  assert.equal(rebuiltRunEntries.length + rebuiltSkipEntries.length, enabledCount);
  const rebuiltSummary = parseSummary(rebuilt.stdout);
  assert.equal(rebuiltSummary.run, rebuiltRunEntries.length);
  assert.equal(rebuiltSummary.skipped, rebuiltSkipEntries.length);
  assert.equal(rebuiltSummary.failed, 0);
});

test('CMake fingerprints are canonicalized to repository storage form and share records across linked worktrees', { skip: !toolsAvailable || !probeTraceCapability().available }, () => {
  const base = fs.realpathSync(makeTempDir('anchor-cmake-worktrees-'));
  const repo = path.join(base, 'a', 'repo');
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);
  fs.writeFileSync(
    path.join(repo, 'ccache'),
    [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then',
      '  echo "anchor fake ccache 1.0"',
      '  exit 0',
      'fi',
      'exec "$@"',
      '',
    ].join('\n'),
  );
  fs.chmodSync(path.join(repo, 'ccache'), 0o755);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.cache/\nbuild/\n');
  fs.writeFileSync(path.join(repo, 'main.cpp'), 'int main() { return 0; }\n');
  fs.writeFileSync(
    path.join(repo, 'CMakeLists.txt'),
    `cmake_minimum_required(VERSION 3.27)
project(anchor_worktree CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)
set(CMAKE_CXX_COMPILER_LAUNCHER "\${CMAKE_SOURCE_DIR}/ccache" CACHE FILEPATH "")
include(CTest)
enable_testing()
add_executable(t main.cpp)
add_test(NAME T COMMAND t)
include("\${ANCHOR_CMAKE_DIR}/AnchorManifest.cmake")
anchor_add_manifest(NAME anchor_manifest)
`,
  );
  runGit(['add', '.gitignore', 'ccache', 'main.cpp', 'CMakeLists.txt'], repo);
  runGit(['commit', '-q', '-m', 'worktree fixture'], repo);
  const externalDir = path.join(base, 'm');
  fs.mkdirSync(externalDir, { recursive: true });
  const externalCompiler = path.join(externalDir, 'cxx-wrapper');
  fs.writeFileSync(externalCompiler, '#!/bin/sh\nexec c++ "$@"\n');
  fs.chmodSync(externalCompiler, 0o755);
  const worktree2 = path.join(base, 'z', 'wt2');
  fs.mkdirSync(path.dirname(worktree2), { recursive: true });
  runGit(['worktree', 'add', '-q', '-b', 'wt2', worktree2], repo);

  const externalTool = fs.realpathSync(externalCompiler);
  const localToolRepo = fs.realpathSync(path.join(repo, 'ccache'));
  const localToolWt2 = fs.realpathSync(path.join(worktree2, 'ccache'));
  // Raw canonical ordering flips between worktrees relative to the external
  // compiler, while portable storage order keeps the external tool first.
  assert.equal(localToolRepo < externalTool, true);
  assert.equal(externalTool < localToolWt2, true);
  assert.equal(externalTool < 'ccache', true);

  const prepared = [];
  for (const root of [repo, worktree2]) {
    const buildDir = path.join(root, 'build');
    const configure = runCommand('cmake', [
      '-S',
      root,
      '-B',
      buildDir,
      '-G',
      'Ninja',
      `-DANCHOR_CMAKE_DIR=${cmakeDir}`,
      `-DCMAKE_CXX_COMPILER=${externalCompiler}`,
    ]);
    assert.equal(configure.status, 0, `configure failed:\n${configure.stdout}\n${configure.stderr}`);
    const build = runCommand('cmake', ['--build', buildDir]);
    assert.equal(build.status, 0, `build failed:\n${build.stdout}\n${build.stderr}`);
    const extract = runCommand('cmake', ['--build', buildDir, '--target', 'anchor_manifest']);
    assert.equal(extract.status, 0, `extract failed:\n${extract.stdout}\n${extract.stderr}`);
    const manifestPath = path.join(root, 'tests.anchor');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const replacementMap = Object.values(manifest)[0];
    const fingerprintRel = Object.values(replacementMap)[0].find((dep) =>
      dep.startsWith('build/.anchor/fingerprints/'),
    );
    assert.ok(fingerprintRel);
    // The shell probes its working directory, whose metadata differs between
    // linked worktrees (an accepted metadata cross-worktree limitation); this
    // test isolates portability of the generated CMake fingerprint record.
    for (const map of Object.values(manifest)) {
      map['.'] = [];
    }
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    prepared.push({
      root,
      manifestPath,
      fingerprintRel,
      fingerprintText: fs.readFileSync(path.join(root, fingerprintRel), 'utf8'),
    });
  }

  assert.equal(prepared[0].fingerprintRel, prepared[1].fingerprintRel);
  assert.equal(prepared[0].fingerprintText, prepared[1].fingerprintText);
  const firstDoc = JSON.parse(prepared[0].fingerprintText);
  assert.match(firstDoc.digest, /^[0-9a-f]{64}$/);
  const toolPaths = firstDoc.details.tools.map((tool) => tool.path);
  assert.ok(toolPaths.includes('ccache'));
  assert.ok(toolPaths.includes(externalTool));
  assert.deepEqual(
    toolPaths,
    [...toolPaths].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
  );
  for (const root of [repo, worktree2]) {
    const realRoot = fs.realpathSync(root);
    assert.equal(prepared[0].fingerprintText.includes(realRoot), false);
    assert.equal(prepared[1].fingerprintText.includes(realRoot), false);
  }

  const home = makeTempDir('anchor-cmake-worktree-home-');
  const firstRun = runAnchor(['--hash-time-ms', '0'], { cwd: repo, home });
  assert.equal(firstRun.status, 0, `${firstRun.stdout}\n${firstRun.stderr}`);
  assert.equal(parseRunLine(firstRun.stdout)[0].action, 'RUN');
  assert.equal(readOnlyRecords(home).length, 1);

  const secondRun = runAnchor(['--hash-time-ms', '0'], { cwd: worktree2, home });
  assert.equal(secondRun.status, 0, `${secondRun.stdout}\n${secondRun.stderr}`);
  assert.equal(
    parseRunLine(secondRun.stdout)[0].action,
    'SKIP',
    `${secondRun.stdout}\n${secondRun.stderr}`,
  );
  assert.equal(readOnlyRecords(home).length, 1);
});

test('package assets include the CMake helper and extractor', () => {
  const packageJson = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
  );
  assert.ok(packageJson.files.includes('cmake/'));
  assert.equal(fs.existsSync(path.join(cmakeDir, 'AnchorManifest.cmake')), true);
  assert.equal(fs.existsSync(path.join(cmakeDir, 'anchor-manifest.mjs')), true);
});
