#!/usr/bin/env node
import path from 'node:path';
import { createRepositoryContext } from './repository.js';
import { loadManifest } from './manifest.js';
import { HashPool } from './hash-pool.js';
import { runManifest } from './runner.js';

const DEFAULT_HASH_TIME_MS = 0.1;
const DEFAULT_MANIFEST = 'tests.anchor';
const USAGE = 'usage: anchor [--hash-time-ms <ms>] [tests.anchor]';

class UsageError extends Error {}

function parseHashTimeValue(rawValue) {
  if (rawValue === undefined) {
    throw new UsageError('--hash-time-ms requires a value');
  }
  if (typeof rawValue !== 'string' || rawValue.trim() === '') {
    throw new UsageError(`invalid --hash-time-ms value: ${JSON.stringify(rawValue)}`);
  }
  const value = Number(rawValue.trim());
  if (!Number.isFinite(value) || value < 0) {
    throw new UsageError(`invalid --hash-time-ms value: ${rawValue}`);
  }
  return value;
}

function parseArgs(argv) {
  let hashTimeMs = DEFAULT_HASH_TIME_MS;
  let manifestArg = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      return { help: true };
    }
    if (arg === '--hash-time-ms') {
      hashTimeMs = parseHashTimeValue(argv[index + 1]);
      index += 1;
      continue;
    }
    if (arg.startsWith('--hash-time-ms=')) {
      hashTimeMs = parseHashTimeValue(arg.slice('--hash-time-ms='.length));
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') {
      throw new UsageError(`unknown option: ${arg}`);
    }
    if (manifestArg !== null) {
      throw new UsageError('duplicate manifest argument');
    }
    manifestArg = arg;
  }
  return {
    help: false,
    hashTimeMs,
    manifestArg: manifestArg ?? DEFAULT_MANIFEST,
  };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`anchor: ERROR: ${error.message}`);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }

  if (options.help) {
    console.log(USAGE);
    return;
  }

  const manifestPath = path.resolve(process.cwd(), options.manifestArg);
  const repository = createRepositoryContext(manifestPath);

  let manifest;
  try {
    manifest = loadManifest(manifestPath, repository);
  } catch (error) {
    console.error(`anchor: ERROR: ${error.message}`);
    process.exitCode = 2;
    return;
  }

  const hashPool = new HashPool();
  try {
    const result = await runManifest({
      repository,
      manifest,
      hashTimeMs: options.hashTimeMs,
      hashPool,
      writeOut: (line) => console.log(line),
      writeErr: (line) => console.error(line),
    });
    process.exitCode = result.exitCode;
  } catch (error) {
    console.error(`anchor: ERROR: ${error?.message ?? String(error)}`);
    process.exitCode = 2;
  } finally {
    await hashPool.close();
  }
}

await main();
