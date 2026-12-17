import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex } from './repository.js';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isSha256(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function isPlainNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function validFacet(facetName, facet) {
  if (facetName === 'existence') {
    return facet === 'NOTEXIST' || facet === 'EXISTS';
  }
  if (!isPlainObject(facet)) return false;
  if (facetName === 'content' || facetName === 'directory') {
    return Object.keys(facet).length === 1 && isSha256(facet.sha256);
  }
  if (facetName === 'metadata') {
    return (
      isNonEmptyString(facet.type) &&
      isPlainNumber(facet.mode) &&
      isPlainNumber(facet.uid) &&
      isPlainNumber(facet.gid) &&
      (typeof facet.size === 'string' || isPlainNumber(facet.size)) &&
      (typeof facet.mtimeNs === 'string' || isPlainNumber(facet.mtimeNs)) &&
      (typeof facet.ctimeNs === 'string' || isPlainNumber(facet.ctimeNs)) &&
      (facet.linkTarget === null || facet.linkTarget === undefined || typeof facet.linkTarget === 'string')
    );
  }
  return false;
}

export function validateCacheRecord(record, expected) {
  if (!isPlainObject(record)) return false;
  const allowedTopLevel = new Set([
    'schemaVersion',
    'commandIdentity',
    'replacementMapHash',
    'durationMs',
    'dependencies',
  ]);
  const topLevelKeys = Object.keys(record);
  if (topLevelKeys.some((key) => !allowedTopLevel.has(key))) return false;
  if (record.schemaVersion !== 1) return false;
  if (record.commandIdentity !== expected.commandIdentity) return false;
  if (!isSha256(record.replacementMapHash)) return false;
  if (!isPlainNumber(record.durationMs) || record.durationMs < 0) return false;
  if (!Array.isArray(record.dependencies)) return false;

  for (const dependency of record.dependencies) {
    if (!isPlainObject(dependency)) return false;
    const dependencyKeys = Object.keys(dependency);
    if (
      dependencyKeys.length !== 2 ||
      !dependencyKeys.includes('path') ||
      !dependencyKeys.includes('facets')
    ) {
      return false;
    }
    if (!isNonEmptyString(dependency.path)) return false;
    if (!isPlainObject(dependency.facets)) return false;
    const facetNames = Object.keys(dependency.facets);
    if (facetNames.length === 0) return false;
    for (const facetName of facetNames) {
      if (!validFacet(facetName, dependency.facets[facetName])) return false;
    }
  }
  return true;
}

export function cacheRecordPath(repository, commandIdentity) {
  const entryKey = sha256Hex(
    JSON.stringify({
      commandIdentity,
      manifest: repository.manifestStorageForm,
    }),
  );
  return path.join(repository.cacheRoot, `${entryKey}.json`);
}

export function readCacheRecord(cacheFile, expected) {
  let text;
  try {
    text = fs.readFileSync(cacheFile, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'absent' };
    return { status: 'error', error };
  }

  let record;
  try {
    record = JSON.parse(text);
  } catch {
    return { status: 'invalid' };
  }
  if (!validateCacheRecord(record, expected)) {
    return { status: 'invalid' };
  }
  return { status: 'ok', record };
}

export function writeCacheRecordAtomic(cacheFile, record) {
  const directory = path.dirname(cacheFile);
  fs.mkdirSync(directory, { recursive: true });
  const tempFile = path.join(
    directory,
    `${path.basename(cacheFile)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const text = `${JSON.stringify(record, null, 2)}\n`;
  let fd;
  try {
    fd = fs.openSync(tempFile, 'wx', 0o600);
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tempFile, cacheFile);
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort cleanup of the descriptor.
      }
    }
    try {
      fs.unlinkSync(tempFile);
    } catch {
      // Best-effort cleanup of the temp file.
    }
    throw error;
  }
}

export function removeCacheRecord(cacheFile) {
  fs.rmSync(cacheFile, { force: true });
}
