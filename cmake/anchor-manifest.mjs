#!/usr/bin/env node
// Post-build Anchor manifest extractor for CMake projects.
//
// Joins:
//   1. CMake File API codemodel-v2 (targets, artifacts, sources, dependencies)
//   2. ctest --show-only=json-v1 (enabled tests, argv, working directory, env)
//   3. Compiler depfiles: Ninja via `ninja -t deps`, Unix Makefiles via
//      compiler-produced `.o.d` files tied to compile_commands.json outputs
//      (source + header closure)
//   4. Generated per-target toolchain/build fingerprint files
//
// Fails loudly on unsupported generators/properties, missing commands,
// missing/stale depfiles, ambiguous target matches, and duplicate commands,
// and writes outputs atomically only after full validation.

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  canonicalPath,
  canonicalPathNoFollow,
  createRepositoryContext,
  isInside,
  sha256Hex,
  toPosix,
} from '../src/repository.js';

const SUPPORTED_GENERATORS = new Set(['Ninja', 'Unix Makefiles']);

const UNSUPPORTED_TEST_PROPERTIES = [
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
];

const COMPILER_LAUNCHERS = new Set(['ccache', 'sccache', 'distcc', 'icecc']);

class ExtractError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ExtractError';
  }
}

function fail(message) {
  throw new ExtractError(message);
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

function parseArgs(argv) {
  const parsed = {
    buildDir: null,
    sourceDir: null,
    manifest: null,
    config: '',
  };
  const takeValue = (flag, index) => {
    if (index + 1 >= argv.length) fail(`${flag} requires a value`);
    return argv[index + 1];
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--build-dir') {
      parsed.buildDir = takeValue(arg, index);
      index += 1;
    } else if (arg.startsWith('--build-dir=')) {
      parsed.buildDir = arg.slice('--build-dir='.length);
    } else if (arg === '--source-dir') {
      parsed.sourceDir = takeValue(arg, index);
      index += 1;
    } else if (arg.startsWith('--source-dir=')) {
      parsed.sourceDir = arg.slice('--source-dir='.length);
    } else if (arg === '--manifest') {
      parsed.manifest = takeValue(arg, index);
      index += 1;
    } else if (arg.startsWith('--manifest=')) {
      parsed.manifest = arg.slice('--manifest='.length);
    } else if (arg === '--config') {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) {
        parsed.config = '';
      } else {
        parsed.config = next;
        index += 1;
      }
    } else if (arg.startsWith('--config=')) {
      parsed.config = arg.slice('--config='.length);
    } else {
      fail(`unknown argument: ${arg}`);
    }
  }
  if (!parsed.buildDir || !parsed.sourceDir || !parsed.manifest) {
    fail(
      'usage: anchor-manifest.mjs --build-dir DIR --source-dir DIR ' +
        '--manifest FILE [--config CFG]',
    );
  }
  return parsed;
}

function splitShellWords(command) {
  const words = [];
  let current = '';
  let hasCurrent = false;
  let quote = null;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (quote === "'") {
      if (char === "'") quote = null;
      else current += char;
      hasCurrent = true;
      continue;
    }
    if (quote === '"') {
      if (char === '"') {
        quote = null;
      } else if (char === '\\' && index + 1 < command.length) {
        const next = command[index + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
          index += 1;
        } else {
          current += char;
        }
      } else {
        current += char;
      }
      hasCurrent = true;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      hasCurrent = true;
      continue;
    }
    if (char === '\\' && index + 1 < command.length) {
      current += command[index + 1];
      hasCurrent = true;
      index += 1;
      continue;
    }
    if (/\s/.test(char)) {
      if (hasCurrent) {
        words.push(current);
        current = '';
        hasCurrent = false;
      }
      continue;
    }
    current += char;
    hasCurrent = true;
  }
  if (quote !== null) fail(`unterminated quote in command: ${command}`);
  if (hasCurrent) words.push(current);
  return words;
}

function readCMakeCache(buildDir) {
  const cachePath = path.join(buildDir, 'CMakeCache.txt');
  if (!fs.existsSync(cachePath)) {
    fail(`CMakeCache.txt is missing in ${buildDir}; configure the project first`);
  }
  const entries = new Map();
  const text = fs.readFileSync(cachePath, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    if (line === '' || line.startsWith('//') || line.startsWith('#')) continue;
    const match = /^([^:=]+):[^=]+=(.*)$/.exec(line);
    if (!match) continue;
    entries.set(match[1], match[2]);
  }
  return {
    entries,
    get(name) {
      return entries.get(name);
    },
  };
}

function readJsonFile(filePath, description) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    fail(`cannot read ${description} ${filePath}: ${error.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    fail(`${description} ${filePath} is not valid JSON: ${error.message}`);
  }
}

function canonicalForCompare(inputPath) {
  const absolute = path.resolve(inputPath);
  try {
    return canonicalPath(absolute);
  } catch {
    return absolute;
  }
}

function manifestPathFor(absPath) {
  const canonical = canonicalForCompare(absPath);
  if (isInside(canonical, sourceDir) || isInside(canonical, buildDir)) {
    return toPosix(path.relative(manifestDir, canonical));
  }
  return canonical;
}

let sourceDir;
let buildDir;
let manifestPath;
let manifestDir;
let repository;

function portablePath(absPath) {
  return repository.toStorage(absPath);
}

function portableArg(value) {
  const text = String(value);
  if (repository.inGit && path.isAbsolute(text)) {
    try {
      const canonical = canonicalPath(text);
      if (isInside(canonical, repository.physicalRoot)) {
        return repository.toStorage(canonical);
      }
    } catch {
      // Fall back to text-prefix portability below.
    }
  }
  return repository.portableText(text);
}

function propertyMap(testInfo) {
  const map = new Map();
  for (const property of testInfo.properties ?? []) {
    if (property && typeof property.name === 'string') {
      map.set(property.name, property.value);
    }
  }
  return map;
}

function isTruthyBoolean(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return !['', '0', 'false', 'off', 'no', 'notfound'].includes(normalized);
  }
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function isUnsupportedPropertyActive(name, value) {
  if (value === undefined || value === null) return false;
  if (name === 'WILL_FAIL') return isTruthyBoolean(value);
  if (name === 'TIMEOUT') {
    if (typeof value === 'number') return value > 0;
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase();
      if (['', '0', 'false', 'off', 'no'].includes(normalized)) return false;
      return true;
    }
    return true;
  }
  if (name === 'SKIP_RETURN_CODE') {
    if (typeof value === 'string' && value.trim() === '') return false;
    return true;
  }
  if (Array.isArray(value)) {
    return value.some((item) => String(item).trim() !== '');
  }
  if (typeof value === 'string') return value.trim() !== '';
  if (typeof value === 'number') return true;
  if (typeof value === 'boolean') return value;
  return Object.keys(value).length > 0;
}

function parseEnvironmentProperty(testName, value) {
  if (value === undefined || value === null) return [];
  let entries;
  if (Array.isArray(value)) {
    entries = value.map(String);
  } else if (typeof value === 'string') {
    entries = value.split(';');
  } else {
    fail(`test "${testName}" has an invalid ENVIRONMENT property`);
  }
  const nonEmpty = entries.filter((entry) => entry.length > 0);
  for (const entry of nonEmpty) {
    if (!entry.includes('=')) {
      fail(
        `test "${testName}" ENVIRONMENT entry ${JSON.stringify(entry)} ` +
          'is not in KEY=VALUE form and cannot be encoded',
      );
    }
  }
  return nonEmpty;
}

function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value !== null && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortKeysDeep(value[key]);
    }
    return sorted;
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(sortKeysDeep(value));
}

function prettyCanonicalJson(value) {
  return `${JSON.stringify(sortKeysDeep(value), null, 2)}\n`;
}

function hashFileSync(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function resolveExecutable(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.endsWith('-NOTFOUND')) return null;
  if (/[\s;]/.test(trimmed)) return null;
  if (path.isAbsolute(trimmed)) {
    try {
      if (fs.statSync(trimmed).isFile()) return canonicalPath(trimmed);
    } catch {
      return null;
    }
    return null;
  }
  if (trimmed.includes('/')) return null;
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, trimmed);
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile() && (stat.mode & 0o111) !== 0) return canonicalPath(candidate);
    } catch {
      // Continue searching PATH.
    }
  }
  return null;
}

function writeOutputsAtomically(outputs) {
  const staged = [];
  try {
    for (const output of outputs) {
      let existing = null;
      try {
        existing = fs.readFileSync(output.path, 'utf8');
      } catch {
        existing = null;
      }
      if (existing === output.content) continue;
      const directory = path.dirname(output.path);
      fs.mkdirSync(directory, { recursive: true });
      const tempPath = path.join(
        directory,
        `.${path.basename(output.path)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
      );
      const fd = fs.openSync(tempPath, 'wx', 0o644);
      try {
        fs.writeFileSync(fd, output.content, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      staged.push({ tempPath, finalPath: output.path, renamed: false });
    }
    for (const entry of staged) {
      fs.renameSync(entry.tempPath, entry.finalPath);
      entry.renamed = true;
    }
  } catch (error) {
    for (const entry of staged) {
      if (entry.renamed) continue;
      try {
        fs.unlinkSync(entry.tempPath);
      } catch {
        // Ignore cleanup errors.
      }
    }
    throw error;
  }
}

async function extractManifest(rawArgs) {
  const args = parseArgs(rawArgs);
  buildDir = canonicalPath(path.resolve(args.buildDir));
  sourceDir = canonicalPath(path.resolve(args.sourceDir));
  manifestPath = canonicalPathNoFollow(path.resolve(args.manifest));
  manifestDir = path.dirname(manifestPath);
  repository = createRepositoryContext(manifestPath);
  const requestedConfig = args.config ?? '';

  for (const [label, dir] of [
    ['build directory', buildDir],
    ['source directory', sourceDir],
  ]) {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      fail(`${label} does not exist or is not a directory: ${dir}`);
    }
  }

  const cache = readCMakeCache(buildDir);
  const generator = cache.get('CMAKE_GENERATOR');
  if (!generator) {
    fail('CMakeCache.txt does not declare CMAKE_GENERATOR');
  }
  if (!SUPPORTED_GENERATORS.has(generator)) {
    fail(
      `unsupported CMake generator ${JSON.stringify(generator)}; ` +
        'Anchor manifest extraction supports only Ninja and Unix Makefiles',
    );
  }
  const ninjaGenerator = generator === 'Ninja';
  if (ninjaGenerator) {
    if (!fs.existsSync(path.join(buildDir, 'build.ninja'))) {
      fail('build.ninja is missing; configure and build the test targets first');
    }
  } else if (!fs.existsSync(path.join(buildDir, 'Makefile'))) {
    fail('Makefile is missing; configure and build the test targets first');
  }

  const compileCommandsPath = path.join(buildDir, 'compile_commands.json');
  if (!fs.existsSync(compileCommandsPath)) {
    fail(
      `compile_commands.json is missing in ${buildDir}; set ` +
        'CMAKE_EXPORT_COMPILE_COMMANDS=ON before targets are created and ' +
        'reconfigure so compile commands are exported',
    );
  }
  const compileCommandsRaw = readJsonFile(compileCommandsPath, 'compile_commands.json');
  if (!Array.isArray(compileCommandsRaw)) {
    fail('compile_commands.json must contain a JSON array');
  }

  // ---- CMake File API codemodel-v2 --------------------------------------
  const replyDir = path.join(buildDir, '.cmake', 'api', 'v1', 'reply');
  if (!fs.existsSync(replyDir)) {
    fail(
      'CMake File API reply directory is missing; call anchor_add_manifest so ' +
        'codemodel-v2 is requested, then reconfigure and build',
    );
  }
  const indexFiles = fs
    .readdirSync(replyDir)
    .filter((name) => /^index.*\.json$/.test(name))
    .sort();
  if (indexFiles.length === 0) {
    fail('CMake File API reply index is missing');
  }
  const index = readJsonFile(path.join(replyDir, indexFiles.at(-1)), 'File API index');
  const codemodelObject = (index.objects ?? []).find(
    (object) => object.kind === 'codemodel' && object.version?.major === 2,
  );
  if (!codemodelObject) {
    fail(
      'CMake File API reply has no codemodel-v2 object; request it with ' +
        'anchor_add_manifest and reconfigure',
    );
  }
  const codemodel = readJsonFile(
    path.join(replyDir, codemodelObject.jsonFile),
    'codemodel-v2 object',
  );
  const configurations = codemodel.configurations ?? [];
  if (configurations.length === 0) {
    fail('codemodel-v2 contains no configurations');
  }
  const configurationTypes = (cache.get('CMAKE_CONFIGURATION_TYPES') ?? '')
    .split(';')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const multiConfig = configurationTypes.length > 1;
  let configuration;
  if (requestedConfig !== '') {
    configuration = configurations.find((entry) => entry.name === requestedConfig);
    if (!configuration) {
      fail(
        `cannot select codemodel configuration ${JSON.stringify(requestedConfig)}; ` +
          `available: ${configurations.map((entry) => JSON.stringify(entry.name)).join(', ')}`,
      );
    }
  } else if (multiConfig) {
    fail(
      `multi-config generator ${JSON.stringify(generator)} requires an explicit ` +
        `--config <configuration>; available: ` +
        configurations.map((entry) => JSON.stringify(entry.name)).join(', '),
    );
  } else if (configurations.length === 1) {
    [configuration] = configurations;
  } else {
    fail(
      'cannot choose a codemodel configuration without --config; available: ' +
        configurations.map((entry) => JSON.stringify(entry.name)).join(', '),
    );
  }

  const targetsById = new Map();
  const targetList = [];
  for (const targetRef of configuration.targets ?? []) {
    const target = readJsonFile(
      path.join(replyDir, targetRef.jsonFile),
      `target object for ${targetRef.name}`,
    );
    const id = target.id ?? targetRef.id;
    targetsById.set(id, target);
    targetList.push(target);
  }

  // ---- Compile commands index ------------------------------------------
  const compileBySource = new Map();
  for (const rawEntry of compileCommandsRaw) {
    if (!rawEntry || typeof rawEntry !== 'object') {
      fail('compile_commands.json contains a non-object entry');
    }
    if (typeof rawEntry.file !== 'string' || rawEntry.file.length === 0) {
      fail('compile_commands.json entry is missing "file"');
    }
    const directoryAbs = canonicalPath(
      path.isAbsolute(rawEntry.directory ?? buildDir)
        ? rawEntry.directory ?? buildDir
        : path.resolve(buildDir, rawEntry.directory ?? '.'),
    );
    const fileAbs = canonicalPath(
      path.isAbsolute(rawEntry.file)
        ? rawEntry.file
        : path.resolve(directoryAbs, rawEntry.file),
    );
    if (typeof rawEntry.output !== 'string' || rawEntry.output.length === 0) {
      fail(
        `compile_commands.json entry for ${rawEntry.file} is missing "output"`,
      );
    }
    const outputAbs = canonicalPath(
      path.isAbsolute(rawEntry.output)
        ? rawEntry.output
        : path.resolve(directoryAbs, rawEntry.output),
    );
    let argv;
    if (Array.isArray(rawEntry.arguments)) {
      argv = rawEntry.arguments.map(String);
    } else if (typeof rawEntry.command === 'string') {
      argv = splitShellWords(rawEntry.command);
    } else {
      fail(
        `compile_commands.json entry for ${rawEntry.file} has neither ` +
          '"command" nor "arguments"',
      );
    }
    const entry = {
      directoryAbs,
      fileAbs,
      outputAbs,
      argv,
      raw: rawEntry,
    };
    const list = compileBySource.get(fileAbs) ?? [];
    list.push(entry);
    compileBySource.set(fileAbs, list);
  }

  // ---- Target artifacts and association map -----------------------------
  const artifactToTargets = new Map();
  const artifactTargets = new Set([
    'EXECUTABLE',
    'STATIC_LIBRARY',
    'SHARED_LIBRARY',
    'MODULE_LIBRARY',
    'OBJECT_LIBRARY',
  ]);
  for (const target of targetList) {
    if (!artifactTargets.has(target.type)) continue;
    for (const artifact of target.artifacts ?? []) {
      if (!artifact || typeof artifact.path !== 'string') continue;
      let artifactAbs;
      if (path.isAbsolute(artifact.path)) {
        artifactAbs = artifact.path;
      } else {
        const primary = path.resolve(buildDir, artifact.path);
        const alternate =
          target.paths?.build && target.paths.build !== '.'
            ? path.resolve(buildDir, target.paths.build, artifact.path)
            : null;
        artifactAbs =
          !fs.existsSync(primary) && alternate && fs.existsSync(alternate)
            ? alternate
            : primary;
      }
      const canonicalArtifact = canonicalForCompare(artifactAbs);
      const matched = artifactToTargets.get(canonicalArtifact) ?? [];
      if (!matched.includes(target)) matched.push(target);
      artifactToTargets.set(canonicalArtifact, matched);
    }
  }

  // ---- CTest JSON enumeration ------------------------------------------
  const ctestCommand = index.cmake?.paths?.ctest ?? 'ctest';
  const ctestArgs = ['--test-dir', buildDir];
  if (multiConfig) ctestArgs.push('-C', configuration.name);
  ctestArgs.push('--show-only=json-v1');
  const ctestResult = spawnSync(ctestCommand, ctestArgs, {
    cwd: buildDir,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  });
  if (ctestResult.error) {
    fail(`failed to run ${ctestCommand}: ${ctestResult.error.message}`);
  }
  if (ctestResult.status !== 0) {
    fail(
      `ctest ${ctestArgs.join(' ')} failed: ` +
        `${(ctestResult.stderr || ctestResult.stdout || '').trim()}`,
    );
  }
  let ctestInfo;
  try {
    ctestInfo = JSON.parse(ctestResult.stdout);
  } catch (error) {
    fail(`ctest JSON output is invalid: ${error.message}`);
  }

  const ninjaCommand = ninjaGenerator
    ? (resolveExecutable(cache.get('CMAKE_MAKE_PROGRAM')) ?? 'ninja')
    : null;
  const toolCache = new Map();
  const closureCache = new Map();
  const fingerprintOutputs = new Map();

  function toolDetails(toolPath) {
    const cached = toolCache.get(toolPath);
    if (cached) return cached;
    let contentHash = null;
    try {
      contentHash = hashFileSync(toolPath);
    } catch (error) {
      fail(`cannot hash tool executable ${toolPath}: ${error.message}`);
    }
    const versionResult = spawnSync(toolPath, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' },
    });
    const version = {
      status: versionResult.status,
      stdout: versionResult.stdout ?? '',
      stderr: versionResult.stderr ?? '',
    };
    if (versionResult.error) version.error = versionResult.error.code ?? versionResult.error.message;
    const details = {
      path: portablePath(toolPath),
      sha256: contentHash,
      version,
    };
    toolCache.set(toolPath, details);
    return details;
  }

  function collectToolsFromArgv(argv) {
    const paths = [];
    let index = 0;
    if (argv.length === 0) return paths;
    if (path.basename(argv[0]) === 'env') {
      index += 1;
      while (index < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[index])) {
        index += 1;
      }
    }
    if (index < argv.length && COMPILER_LAUNCHERS.has(path.basename(argv[index]))) {
      const launcher = resolveExecutable(argv[index]);
      if (launcher) paths.push(launcher);
      index += 1;
    }
    if (index < argv.length) {
      const compiler = resolveExecutable(argv[index]);
      if (compiler) paths.push(compiler);
    }
    return paths;
  }

  function selectCompileEntry(target, sourceAbs, sourceDisplay) {
    let entries = compileBySource.get(sourceAbs) ?? [];
    if (entries.length === 0) {
      fail(
        `no compile_commands.json entry found for target "${target.name}" ` +
          `source ${sourceDisplay}; ensure CMAKE_EXPORT_COMPILE_COMMANDS=ON ` +
          'was set before targets were created and reconfigure',
      );
    }
    if (multiConfig) {
      const filtered = entries.filter((entry) => {
        const relative = toPosix(path.relative(buildDir, entry.outputAbs));
        return relative.split('/').includes(configuration.name);
      });
      if (filtered.length > 0) entries = filtered;
      else entries = [];
      if (entries.length === 0) {
        fail(
          `no compile_commands.json entry for target "${target.name}" source ` +
            `${sourceDisplay} in configuration ${JSON.stringify(configuration.name)}`,
        );
      }
    }
    if (entries.length > 1) {
      const marker = `CMakeFiles/${target.name}.dir/`;
      const targetFiltered = entries.filter((entry) =>
        toPosix(path.relative(buildDir, entry.outputAbs)).includes(marker),
      );
      if (targetFiltered.length > 0) entries = targetFiltered;
    }
    if (entries.length > 1) {
      fail(
        `ambiguous compile_commands.json entries for target "${target.name}" ` +
          `source ${sourceDisplay}`,
      );
    }
    return entries[0];
  }

  function unescapeNinjaPath(rawPath) {
    return rawPath.replace(/\$(.)/g, (whole, char) => {
      if (char === ' ') return ' ';
      if (char === ':') return ':';
      if (char === '$') return '$';
      return whole;
    });
  }

  function statObjectForTarget(objectAbs, targetName) {
    const objectRel = toPosix(path.relative(buildDir, objectAbs));
    let objectStat;
    try {
      objectStat = fs.statSync(objectAbs, { bigint: true });
    } catch (error) {
      fail(
        `object file ${objectRel} for target "${targetName}" is missing ` +
          `(${error.code ?? error.message}); build the test targets before ` +
          'running the Anchor manifest target',
      );
    }
    if (!objectStat.isFile()) {
      fail(`object output ${objectRel} for target "${targetName}" is not a regular file`);
    }
    return { objectRel, objectStat };
  }

  function ninjaDepsForObject(objectAbs, targetName) {
    const { objectRel, objectStat } = statObjectForTarget(objectAbs, targetName);
    const objectArg = isInside(objectAbs, buildDir) ? objectRel : objectAbs;
    const result = spawnSync(ninjaCommand, ['-C', buildDir, '-t', 'deps', objectArg], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error) {
      fail(`failed to run ninja -t deps for ${objectRel}: ${result.error.message}`);
    }
    const output = result.stdout ?? '';
    if (result.status !== 0) {
      fail(
        `ninja -t deps failed for ${objectRel}: ` +
          `${(result.stderr || result.stdout || '').trim() || `exit ${result.status}`}`,
      );
    }
    const lines = output.split(/\r?\n/);
    const header = lines[0] ?? '';
    if (header.trim() === '' || /deps not found/i.test(header)) {
      fail(
        `stale or absent Ninja depfile data for ${objectRel}: ` +
          `${header.trim() || '<empty>'}; rebuild the test targets`,
      );
    }
    const headerMatch = /^(.+): #deps (\d+),/.exec(header);
    if (!headerMatch) {
      fail(`unexpected ninja -t deps output for ${objectRel}: ${header.trim()}`);
    }
    if (!/\(VALID\)/.test(header)) {
      fail(
        `stale Ninja depfile data for ${objectRel}: dependency entry is not ` +
          `marked VALID (${header.trim()}); rebuild the test targets`,
      );
    }
    const depsMtimeMatch = /deps mtime (\d+)/.exec(header);
    if (
      depsMtimeMatch &&
      BigInt(depsMtimeMatch[1]) !== objectStat.mtimeNs
    ) {
      fail(
        `stale Ninja depfile data for ${objectRel}: recorded dependency mtime ` +
          `does not match the object file; rebuild the test targets`,
      );
    }
    const declaredCount = Number(headerMatch[2]);
    const deps = [];
    for (let index = 1; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.trim() === '') break;
      if (!line.startsWith('    ')) {
        fail(`unexpected ninja -t deps output for ${objectRel}: ${line}`);
      }
      const rawDep = unescapeNinjaPath(line.slice(4).replace(/\r$/, ''));
      if (rawDep === '') continue;
      const rawAbs = path.isAbsolute(rawDep) ? rawDep : path.resolve(buildDir, rawDep);
      const depAbs = canonicalForCompare(rawAbs);
      let depStat;
      try {
        depStat = fs.statSync(depAbs, { bigint: true });
      } catch (error) {
        fail(
          `Ninja depfile for ${objectRel} references missing dependency ` +
            `${rawDep} (${error.code ?? error.message}); rebuild the test targets`,
        );
      }
      if (depStat.mtimeNs > objectStat.mtimeNs) {
        fail(
          `stale Ninja depfile for ${objectRel}: dependency ${rawDep} is newer ` +
            'than the object file; rebuild the test targets before generating ' +
            'the Anchor manifest',
        );
      }
      deps.push({ raw: rawDep, abs: depAbs });
    }
    if (deps.length === 0) {
      fail(`Ninja depfile for ${objectRel} lists no compiler inputs`);
    }
    if (declaredCount !== deps.length) {
      fail(
        `malformed or stale Ninja depfile for ${objectRel}: header declares ` +
          `${declaredCount} dependencies but ${deps.length} were listed`,
      );
    }
    return deps;
  }

  function foldMakefileLineContinuations(text) {
    const lines = [];
    let current = '';
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index];
      if (char === '\\') {
        if (text[index + 1] === '\n') {
          current += ' ';
          index += 1;
          continue;
        }
        if (text[index + 1] === '\r' && text[index + 2] === '\n') {
          current += ' ';
          index += 2;
          continue;
        }
        current += char;
        if (index + 1 < text.length) {
          current += text[index + 1];
          index += 1;
        }
        continue;
      }
      if (char === '\n') {
        lines.push(current);
        current = '';
        continue;
      }
      current += char;
    }
    if (current.length > 0) lines.push(current);
    return lines;
  }

  function tokenizeMakefileLine(line) {
    const tokens = [];
    let current = '';
    let hasCurrent = false;
    const pushCurrent = () => {
      if (!hasCurrent) return;
      tokens.push(current);
      current = '';
      hasCurrent = false;
    };
    for (let index = 0; index < line.length; index += 1) {
      const char = line[index];
      if (char === '\\') {
        if (index + 1 >= line.length) {
          current += '\\';
          hasCurrent = true;
          continue;
        }
        current += line[index + 1];
        hasCurrent = true;
        index += 1;
        continue;
      }
      if (char === '$' && line[index + 1] === '$') {
        current += '$';
        hasCurrent = true;
        index += 1;
        continue;
      }
      if (char === '#') break;
      if (char === ':') {
        pushCurrent();
        tokens.push(':');
        continue;
      }
      if (/\s/.test(char)) {
        pushCurrent();
        continue;
      }
      current += char;
      hasCurrent = true;
    }
    pushCurrent();
    return tokens;
  }

  function makefileDepsForObject(objectAbs, targetName, compileDirectoryAbs) {
    const { objectRel, objectStat } = statObjectForTarget(objectAbs, targetName);
    const depfileAbs = `${objectAbs}.d`;
    const depfileRel = toPosix(path.relative(buildDir, depfileAbs));
    let depfileStat;
    try {
      depfileStat = fs.statSync(depfileAbs, { bigint: true });
    } catch (error) {
      if (error.code === 'ENOENT') {
        fail(
          `missing Unix Makefiles depfile ${depfileRel} for target ` +
            `"${targetName}" (object ${objectRel}); build the test targets ` +
            'before running the Anchor manifest target',
        );
      }
      fail(
        `cannot read Unix Makefiles depfile ${depfileRel} for object ` +
          `${objectRel}: ${error.code ?? error.message}`,
      );
    }
    if (!depfileStat.isFile()) {
      fail(
        `Unix Makefiles depfile ${depfileRel} for object ${objectRel} is not ` +
          'a regular file',
      );
    }
    let content;
    try {
      content = fs.readFileSync(depfileAbs, 'utf8');
    } catch (error) {
      fail(
        `cannot read Unix Makefiles depfile ${depfileRel} for object ` +
          `${objectRel}: ${error.code ?? error.message}`,
      );
    }

    const rules = [];
    for (const line of foldMakefileLineContinuations(content)) {
      if (line.trim() === '') continue;
      const tokens = tokenizeMakefileLine(line);
      if (tokens.length === 0) continue;
      const colonIndex = tokens.indexOf(':');
      if (colonIndex <= 0) {
        fail(
          `malformed Unix Makefiles depfile ${depfileRel} for object ${objectRel}: ` +
            'expected "target: dependencies"',
        );
      }
      if (tokens.indexOf(':', colonIndex + 1) !== -1) {
        fail(
          `malformed Unix Makefiles depfile ${depfileRel} for object ${objectRel}: ` +
            'unexpected ":" in dependency list',
        );
      }
      const targets = tokens.slice(0, colonIndex);
      const prerequisites = tokens.slice(colonIndex + 1);
      rules.push({ targets, prerequisites });
    }
    if (rules.length === 0) {
      fail(
        `malformed Unix Makefiles depfile ${depfileRel} for object ${objectRel}: ` +
          'depfile is empty',
      );
    }

    const canonicalObject = canonicalForCompare(objectAbs);
    const prerequisiteTokens = [];
    let matchedRule = false;
    for (const rule of rules) {
      let targetMatches = false;
      for (const target of rule.targets) {
        const targetAbs = path.isAbsolute(target)
          ? target
          : path.resolve(compileDirectoryAbs ?? buildDir, target);
        if (canonicalForCompare(targetAbs) === canonicalObject) {
          targetMatches = true;
          break;
        }
      }
      if (!targetMatches) continue;
      matchedRule = true;
      prerequisiteTokens.push(...rule.prerequisites);
    }
    if (!matchedRule) {
      fail(
        `stale or mismatched Unix Makefiles depfile ${depfileRel} for object ` +
          `${objectRel}: rule target does not match compile_commands.json output; ` +
          'rebuild the test targets before generating the Anchor manifest',
      );
    }
    if (prerequisiteTokens.length === 0) {
      fail(`Unix Makefiles depfile ${depfileRel} for ${objectRel} lists no compiler inputs`);
    }

    const deps = [];
    const seen = new Set();
    for (const rawDep of prerequisiteTokens) {
      if (rawDep === '') continue;
      const rawAbs = path.isAbsolute(rawDep)
        ? rawDep
        : path.resolve(compileDirectoryAbs ?? buildDir, rawDep);
      const depAbs = canonicalForCompare(rawAbs);
      let depStat;
      try {
        depStat = fs.statSync(depAbs, { bigint: true });
      } catch (error) {
        fail(
          `Unix Makefiles depfile for ${objectRel} references missing ` +
            `dependency ${rawDep} (${error.code ?? error.message}); rebuild ` +
            'the test targets',
        );
      }
      if (depStat.mtimeNs > objectStat.mtimeNs) {
        fail(
          `stale Unix Makefiles depfile for ${objectRel}: dependency ${rawDep} ` +
            'is newer than the object file; rebuild the test targets before ' +
            'generating the Anchor manifest',
        );
      }
      if (depStat.mtimeNs > depfileStat.mtimeNs) {
        fail(
          `stale Unix Makefiles depfile for ${objectRel}: dependency ${rawDep} ` +
            'is newer than the depfile; rebuild the test targets before ' +
            'generating the Anchor manifest',
        );
      }
      if (!seen.has(depAbs)) {
        seen.add(depAbs);
        deps.push({ raw: rawDep, abs: depAbs });
      }
    }
    if (deps.length === 0) {
      fail(`Unix Makefiles depfile for ${objectRel} lists no compiler inputs`);
    }
    return deps;
  }

  function computeClosure(target) {
    const cacheKey = target.id ?? target.name;
    if (closureCache.has(cacheKey)) return closureCache.get(cacheKey);
    const closureTargets = [];
    const visited = new Set();
    const visit = (current) => {
      const key = current.id ?? current.name;
      if (visited.has(key)) return;
      visited.add(key);
      closureTargets.push(current);
      for (const dependency of current.dependencies ?? []) {
        const dependencyTarget = targetsById.get(dependency.id);
        if (dependencyTarget) visit(dependencyTarget);
      }
    };
    visit(target);
    closureTargets.sort((left, right) => {
      const leftKey = `${left.name}\0${left.id ?? ''}`;
      const rightKey = `${right.name}\0${right.id ?? ''}`;
      return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
    });

    const compiledEntries = [];
    const targetCompiledSources = new Map();
    for (const current of closureTargets) {
      const compiledSources = (current.sources ?? []).filter(
        (source) => source.compileGroupIndex !== undefined,
      );
      targetCompiledSources.set(current, compiledSources);
      for (const source of compiledSources) {
        const sourceAbs = canonicalPath(
          path.isAbsolute(source.path)
            ? source.path
            : path.resolve(sourceDir, source.path),
        );
        const entry = selectCompileEntry(current, sourceAbs, source.path);
        compiledEntries.push({ target: current, sourceAbs, entry });
      }
    }
    const ownCompiled = targetCompiledSources.get(target) ?? [];
    if (ownCompiled.length === 0) {
      fail(`target "${target.name}" has no compiled sources to replace`);
    }
    compiledEntries.sort((left, right) => {
      const leftKey = `${left.entry.outputAbs}\0${left.sourceAbs}`;
      const rightKey = `${right.entry.outputAbs}\0${right.sourceAbs}`;
      return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
    });

    const dependencyAbs = new Set();
    const objectsSeen = new Set();
    const sourceByObject = new Map();
    for (const compiled of compiledEntries) {
      const deps = ninjaGenerator
        ? ninjaDepsForObject(compiled.entry.outputAbs, compiled.target.name)
        : makefileDepsForObject(
            compiled.entry.outputAbs,
            compiled.target.name,
            compiled.entry.directoryAbs,
          );
      if (!objectsSeen.has(compiled.entry.outputAbs)) {
        objectsSeen.add(compiled.entry.outputAbs);
        sourceByObject.set(compiled.entry.outputAbs, compiled.sourceAbs);
        for (const dep of deps) dependencyAbs.add(dep.abs);
      }
      try {
        fs.statSync(compiled.sourceAbs, { bigint: true });
      } catch (error) {
        fail(
          `source ${compiled.sourceAbs} for target "${compiled.target.name}" ` +
            `is missing (${error.code ?? error.message})`,
        );
      }
      if (!dependencyAbs.has(compiled.sourceAbs)) {
        fail(
          `${ninjaGenerator ? 'Ninja' : 'Unix Makefiles'} depfile for ` +
            `${toPosix(path.relative(buildDir, compiled.entry.outputAbs))} ` +
            `does not include compiled source ${compiled.sourceAbs}`,
        );
      }
    }
    for (const sourceAbs of sourceByObject.values()) dependencyAbs.add(sourceAbs);

    // ---- Toolchain/build fingerprint ------------------------------------
    const toolPaths = new Set();
    for (const compiled of compiledEntries) {
      for (const toolPath of collectToolsFromArgv(compiled.entry.argv)) {
        toolPaths.add(toolPath);
      }
    }
    for (const [key, value] of cache.entries) {
      if (
        /^CMAKE_(?:[A-Z0-9]+_)?(?:COMPILER(?:_AR|_RANLIB|_LAUNCHER)?|LINKER|AR|RANLIB)$/.test(
          key,
        )
      ) {
        const resolved = resolveExecutable(value);
        if (resolved) toolPaths.add(resolved);
      }
    }
    const tools = [...toolPaths]
      .map((toolPath) => toolDetails(toolPath))
      .sort((left, right) =>
        left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
      );

    const compileRecords = compiledEntries.map((compiled) => ({
      target: compiled.target.name,
      directory: portablePath(compiled.entry.directoryAbs),
      file: portablePath(compiled.sourceAbs),
      output: portablePath(compiled.entry.outputAbs),
      argv: compiled.entry.argv.map(portableArg),
    }));
    const portableFragments = (fragments) =>
      (fragments ?? []).map((fragment) => ({
        role: fragment.role ?? null,
        fragment: portableArg(fragment.fragment ?? ''),
      }));
    const linkRecords = closureTargets.map((current) => ({
      name: current.name,
      type: current.type ?? null,
      link: current.link
        ? {
            language: current.link.language ?? null,
            commandFragments: portableFragments(current.link.commandFragments),
          }
        : null,
      archive: current.archive
        ? {
            commandFragments: portableFragments(current.archive.commandFragments),
          }
        : null,
    }));
    const cacheRecords = [...cache.entries.entries()]
      .filter(([key]) => key.startsWith('CMAKE_') && !key.endsWith('-ADVANCED'))
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, value]) => [key, portableArg(value)]);

    const details = {
      schemaVersion: 1,
      target: target.name,
      configuration: configuration.name,
      buildType: cache.get('CMAKE_BUILD_TYPE') ?? configuration.name ?? '',
      generator,
      multiConfig,
      tools,
      compileCommands: compileRecords,
      linkCommands: linkRecords,
      cmakeCache: cacheRecords,
    };
    const digest = sha256Hex(canonicalJson(details));
    const fingerprintDocument = {
      schemaVersion: 1,
      target: target.name,
      digest,
      details,
    };
    const fingerprintName =
      `${target.name.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 80) || 'target'}` +
      `-${sha256Hex(target.name).slice(0, 12)}.json`;
    const fingerprintAbs = canonicalForCompare(
      path.join(buildDir, '.anchor', 'fingerprints', fingerprintName),
    );
    const fingerprintContent = prettyCanonicalJson(fingerprintDocument);
    fingerprintOutputs.set(fingerprintAbs, fingerprintContent);
    dependencyAbs.add(fingerprintAbs);

    const dependencies = [...dependencyAbs]
      .map((abs) => manifestPathFor(abs))
      .sort();

    const closure = {
      target,
      dependencies,
      fingerprintAbs,
      fingerprintDigest: digest,
    };
    closureCache.set(cacheKey, closure);
    return closure;
  }

  function matchTargetsForTest(testName, argv, workingDirAbs) {
    const matched = new Map();
    for (const token of argv) {
      if (typeof token !== 'string' || token.length === 0) continue;
      let candidate;
      if (path.isAbsolute(token)) {
        candidate = path.resolve(token);
      } else if (token.includes('/') || token === '.' || token === '..') {
        candidate = path.resolve(workingDirAbs, token);
      } else {
        continue;
      }
      const canonical = canonicalForCompare(candidate);
      const matches = artifactToTargets.get(canonical) ?? [];
      if (matches.length > 1) {
        fail(
          `ambiguous target match for test "${testName}" token ` +
            `${JSON.stringify(token)}: matches targets ` +
            matches.map((entry) => `"${entry.name}"`).join(', '),
        );
      }
      if (matches.length === 1) {
        if (!matched.has(canonical)) {
          matched.set(canonical, {
            artifactAbs: canonical,
            target: matches[0],
            token,
          });
        }
        continue;
      }
      if (isInside(canonical, buildDir)) {
        fail(
          `test "${testName}" command token ${JSON.stringify(token)} resolves ` +
            `inside the build tree (${toPosix(path.relative(buildDir, canonical))}) ` +
            'but matches no CMake target artifact',
        );
      }
    }
    return [...matched.values()];
  }

  const manifestEntries = new Map();
  const testNameByCommand = new Map();

  for (const testInfo of ctestInfo.tests ?? []) {
    const testName = String(testInfo.name ?? '<unnamed>');
    const properties = propertyMap(testInfo);
    if (isTruthyBoolean(properties.get('DISABLED'))) continue;

    for (const propertyName of UNSUPPORTED_TEST_PROPERTIES) {
      if (
        properties.has(propertyName) &&
        isUnsupportedPropertyActive(propertyName, properties.get(propertyName))
      ) {
        fail(
          `test "${testName}" uses unsupported CTest property ${propertyName}; ` +
            'Anchor cannot represent its semantics in tests.anchor',
        );
      }
    }

    const rawCommand = testInfo.command;
    if (!Array.isArray(rawCommand) || rawCommand.length === 0) {
      fail(
        `test "${testName}" has no resolved command argv; build the test ` +
          'targets before running the Anchor manifest target',
      );
    }
    const argv = rawCommand.map(String);
    const workingDirValue = properties.get('WORKING_DIRECTORY');
    if (
      typeof workingDirValue !== 'string' ||
      workingDirValue.trim() === ''
    ) {
      fail(`test "${testName}" has no resolved WORKING_DIRECTORY`);
    }
    const workingDirAbs = canonicalPath(
      path.isAbsolute(workingDirValue)
        ? workingDirValue
        : path.resolve(buildDir, workingDirValue),
    );
    if (
      !fs.existsSync(workingDirAbs) ||
      !fs.statSync(workingDirAbs).isDirectory()
    ) {
      fail(
        `working directory for test "${testName}" does not exist: ${workingDirAbs}`,
      );
    }

    const environment = parseEnvironmentProperty(
      testName,
      properties.get('ENVIRONMENT'),
    );
    const matchedTargets = matchTargetsForTest(testName, argv, workingDirAbs);

    const needsCd = workingDirAbs !== manifestDir;
    const cdPrefix = needsCd
      ? `cd ${shellQuote(manifestPathFor(workingDirAbs))} && `
      : '';
    const envPrefix =
      environment.length > 0
        ? `env ${environment.map(shellQuote).join(' ')} `
        : '';
    const commandText = `${cdPrefix}${envPrefix}${argv.map(shellQuote).join(' ')}`;

    if (manifestEntries.has(commandText)) {
      fail(
        `duplicate generated test command for tests ` +
          `"${testNameByCommand.get(commandText)}" and "${testName}": ${commandText}`,
      );
    }

    const replacementMap = new Map();
    for (const match of matchedTargets) {
      let artifactStat;
      try {
        artifactStat = fs.statSync(match.artifactAbs);
      } catch (error) {
        fail(
          `artifact for target "${match.target.name}" is missing ` +
            `(${error.code ?? error.message}); build the test targets before ` +
            'running the Anchor manifest target',
        );
      }
      if (!artifactStat.isFile()) {
        fail(
          `artifact for target "${match.target.name}" is not a file: ` +
            match.artifactAbs,
        );
      }
      const closure = computeClosure(match.target);
      const replacementKey = manifestPathFor(match.artifactAbs);
      if (!replacementMap.has(replacementKey)) {
        replacementMap.set(replacementKey, closure.dependencies);
      }
    }
    const replacementObject = Object.fromEntries(
      [...replacementMap.entries()].sort(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0,
      ),
    );
    manifestEntries.set(commandText, replacementObject);
    testNameByCommand.set(commandText, testName);
  }

  const manifestObject = Object.fromEntries(manifestEntries.entries());
  const manifestContent = `${JSON.stringify(manifestObject, null, 2)}\n`;
  const outputs = [
    ...[...fingerprintOutputs.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([fingerprintPath, content]) => ({ path: fingerprintPath, content })),
    { path: manifestPath, content: manifestContent },
  ];
  writeOutputsAtomically(outputs);

  return {
    manifestPath,
    commandCount: manifestEntries.size,
    fingerprintCount: fingerprintOutputs.size,
  };
}

async function main() {
  try {
    const result = await extractManifest(process.argv.slice(2));
    const shown = toPosix(path.relative(process.cwd(), result.manifestPath)) || '.';
    console.log(
      `anchor-manifest: wrote ${shown} (${result.commandCount} commands, ` +
        `${result.fingerprintCount} target fingerprints)`,
    );
  } catch (error) {
    console.error(`anchor-manifest: ERROR: ${error?.message ?? String(error)}`);
    process.exitCode = 1;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
  await main();
}

export { extractManifest };
