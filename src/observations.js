import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { sha256Hex } from './repository.js';

export class ObservationMetrics {
  constructor() {
    this.hashed = 0;
    this.reused = 0;
    this.probed = 0;
    this.hashTimeMs = 0;
    this.activeHashes = 0;
    this.hashStart = 0;
  }

  beginHash() {
    if (this.activeHashes === 0) {
      this.hashStart = performance.now();
    }
    this.activeHashes += 1;
  }

  endHash() {
    if (this.activeHashes === 0) return;
    this.activeHashes -= 1;
    if (this.activeHashes === 0) {
      this.hashTimeMs += performance.now() - this.hashStart;
    }
  }
}

export class ObservationCache {
  constructor() {
    this.entries = new Map();
    this.inFlight = new Map();
  }

  hasConfirmedContent(absPath) {
    const entry = this.entries.get(absPath);
    return Boolean(entry && entry.facets && entry.facets.content);
  }
}

function isAbsentError(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR' || error?.code === 'ELOOP';
}

function fingerprintFromStat(stat) {
  return (
    `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:` +
    `${Number(stat.mode & 0o7777n)}:${stat.uid}:${stat.gid}`
  );
}

function typeFromStat(stat) {
  if (stat.isFile()) return 'file';
  if (stat.isDirectory()) return 'directory';
  if (stat.isSymbolicLink()) return 'symlink';
  if (stat.isFIFO()) return 'fifo';
  if (stat.isSocket()) return 'socket';
  if (stat.isCharacterDevice()) return 'character';
  if (stat.isBlockDevice()) return 'block';
  return 'unknown';
}

function typeFromDirent(dirent) {
  if (dirent.isFile()) return 'file';
  if (dirent.isDirectory()) return 'directory';
  if (dirent.isSymbolicLink()) return 'symlink';
  if (dirent.isFIFO()) return 'fifo';
  if (dirent.isSocket()) return 'socket';
  if (dirent.isCharacterDevice()) return 'character';
  if (dirent.isBlockDevice()) return 'block';
  return 'unknown';
}

async function observeContent(absPath, initialStat, hashPool, metrics) {
  let currentStat = initialStat;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const beforeFingerprint = fingerprintFromStat(currentStat);
    let sha256;
    metrics.beginHash();
    try {
      sha256 = await hashPool.hashFile(absPath);
    } catch (error) {
      if (isAbsentError(error)) return { state: 'unstable', error };
      return { state: 'unreadable', error };
    } finally {
      metrics.endHash();
    }

    let afterStat;
    try {
      afterStat = fs.statSync(absPath, { bigint: true });
    } catch (error) {
      if (isAbsentError(error)) return { state: 'unstable', error };
      return { state: 'unreadable', error };
    }
    if (!afterStat.isFile()) return { state: 'unstable' };
    const afterFingerprint = fingerprintFromStat(afterStat);
    if (beforeFingerprint === afterFingerprint) {
      metrics.hashed += 1;
      return {
        state: 'observed',
        facet: { sha256 },
        stat: afterStat,
      };
    }
    currentStat = afterStat;
  }
  return { state: 'unstable' };
}

function observeDirectory(absPath, initialStat, metrics) {
  let currentStat = initialStat;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const beforeFingerprint = fingerprintFromStat(currentStat);
    let dirents;
    try {
      dirents = fs.readdirSync(absPath, { withFileTypes: true });
    } catch (error) {
      if (isAbsentError(error)) return { state: 'unstable', error };
      return { state: 'unreadable', error };
    }

    const pairs = [];
    for (const dirent of dirents) {
      let entryType = typeFromDirent(dirent);
      if (entryType === 'unknown') {
        try {
          entryType = typeFromStat(
            fs.lstatSync(path.join(absPath, dirent.name), { bigint: true }),
          );
        } catch (error) {
          if (isAbsentError(error)) return { state: 'unstable', error };
          return { state: 'unreadable', error };
        }
      }
      pairs.push([dirent.name, entryType]);
    }
    pairs.sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));

    let afterStat;
    try {
      afterStat = fs.statSync(absPath, { bigint: true });
    } catch (error) {
      if (isAbsentError(error)) return { state: 'unstable', error };
      return { state: 'unreadable', error };
    }
    if (!afterStat.isDirectory()) return { state: 'unstable' };
    const afterFingerprint = fingerprintFromStat(afterStat);
    if (beforeFingerprint !== afterFingerprint) {
      currentStat = afterStat;
      continue;
    }

    let sha256;
    metrics.beginHash();
    try {
      sha256 = sha256Hex(JSON.stringify(pairs));
    } finally {
      metrics.endHash();
    }
    metrics.hashed += 1;
    return {
      state: 'observed',
      facet: { sha256 },
      stat: afterStat,
    };
  }
  return { state: 'unstable' };
}

function observeMetadata(absPath, metrics) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let beforeStat;
    try {
      beforeStat = fs.lstatSync(absPath, { bigint: true });
    } catch (error) {
      if (isAbsentError(error)) return { state: 'unstable', error };
      return { state: 'unreadable', error };
    }
    const beforeFingerprint = fingerprintFromStat(beforeStat);

    let linkTarget = null;
    if (beforeStat.isSymbolicLink()) {
      try {
        linkTarget = fs.readlinkSync(absPath);
      } catch (error) {
        if (isAbsentError(error)) return { state: 'unstable', error };
        return { state: 'unreadable', error };
      }
    }

    let afterStat;
    try {
      afterStat = fs.lstatSync(absPath, { bigint: true });
    } catch (error) {
      if (isAbsentError(error)) return { state: 'unstable', error };
      return { state: 'unreadable', error };
    }
    if (fingerprintFromStat(afterStat) !== beforeFingerprint) {
      continue;
    }

    metrics.probed += 1;
    return {
      state: 'observed',
      facet: {
        type: typeFromStat(afterStat),
        mode: Number(afterStat.mode & 0o7777n),
        uid: Number(afterStat.uid),
        gid: Number(afterStat.gid),
        size: afterStat.size.toString(),
        mtimeNs: afterStat.mtimeNs.toString(),
        ctimeNs: afterStat.ctimeNs.toString(),
        linkTarget,
      },
      stat: afterStat,
    };
  }
  return { state: 'unstable' };
}

async function observePathImpl(
  absPath,
  requestedKinds,
  obsCache,
  hashPool,
  metrics,
) {
  let stat;
  try {
    stat = fs.statSync(absPath, { bigint: true });
  } catch (error) {
    if (isAbsentError(error)) {
      metrics.probed += 1;
      return { state: 'observed', facets: { existence: 'NOTEXIST' } };
    }
    return { state: 'unreadable', error };
  }

  let neededKinds;
  if (requestedKinds === 'auto') {
    if (stat.isFile()) neededKinds = ['content'];
    else if (stat.isDirectory()) neededKinds = ['directory'];
    else neededKinds = ['metadata'];
  } else {
    neededKinds = requestedKinds;
  }

  if (neededKinds.length === 1 && neededKinds[0] === 'existence') {
    metrics.probed += 1;
    return { state: 'observed', facets: { existence: 'EXISTS' } };
  }

  const baseFingerprint = fingerprintFromStat(stat);
  const existing = obsCache.entries.get(absPath);
  const cachedFacets =
    existing && existing.fingerprint === baseFingerprint ? existing.facets : null;

  const facets = {};
  const missingKinds = [];
  for (const kind of neededKinds) {
    if (cachedFacets && Object.hasOwn(cachedFacets, kind)) {
      facets[kind] = cachedFacets[kind];
      metrics.reused += 1;
    } else {
      missingKinds.push(kind);
    }
  }

  let resultStat = stat;
  let usedMetadataStat = false;
  for (const kind of missingKinds) {
    if (kind === 'content') {
      if (!resultStat.isFile()) {
        metrics.probed += 1;
        facets.existence = 'EXISTS';
        continue;
      }
      const observed = await observeContent(absPath, resultStat, hashPool, metrics);
      if (observed.state !== 'observed') return observed;
      facets.content = observed.facet;
      resultStat = observed.stat;
    } else if (kind === 'directory') {
      if (!resultStat.isDirectory()) {
        metrics.probed += 1;
        facets.existence = 'EXISTS';
        continue;
      }
      const observed = observeDirectory(absPath, resultStat, metrics);
      if (observed.state !== 'observed') return observed;
      facets.directory = observed.facet;
      resultStat = observed.stat;
    } else if (kind === 'metadata') {
      const observed = observeMetadata(absPath, metrics);
      if (observed.state !== 'observed') return observed;
      facets.metadata = observed.facet;
      resultStat = observed.stat;
      usedMetadataStat = true;
    }
  }

  if (!facets.existence) {
    const finalFingerprint = fingerprintFromStat(resultStat);
    const prior = obsCache.entries.get(absPath);
    let merged;
    if (prior && prior.fingerprint === finalFingerprint) {
      merged = { ...prior.facets, ...facets };
    } else if (!usedMetadataStat && cachedFacets) {
      merged = { ...cachedFacets, ...facets };
    } else {
      merged = { ...facets };
    }
    obsCache.entries.set(absPath, { fingerprint: finalFingerprint, facets: merged });
  }

  return { state: 'observed', facets };
}

export function observePath(absPath, kinds, obsCache, hashPool, metrics) {
  const normalizedKinds = kinds === 'auto' ? 'auto' : [...new Set(kinds)].sort();
  const kindKey = normalizedKinds === 'auto' ? 'auto' : normalizedKinds.join(',');
  const flightKey = `${absPath}\0${kindKey}`;
  if (obsCache.inFlight.has(flightKey)) {
    return obsCache.inFlight.get(flightKey);
  }
  const promise = observePathImpl(
    absPath,
    normalizedKinds,
    obsCache,
    hashPool,
    metrics,
  ).finally(() => {
    obsCache.inFlight.delete(flightKey);
  });
  obsCache.inFlight.set(flightKey, promise);
  return promise;
}

export async function observeDeclaredDependencies(
  declaredDependencies,
  obsCache,
  hashPool,
  metrics,
) {
  const results = await Promise.all(
    declaredDependencies.map(async (dependency) => {
      const observed = await observePath(
        dependency.absolute,
        'auto',
        obsCache,
        hashPool,
        metrics,
      );
      if (observed.state !== 'observed') {
        return {
          ok: false,
          storage: dependency.storage,
          state: observed.state,
          error: observed.error,
        };
      }
      return {
        ok: true,
        dependency: {
          path: dependency.storage,
          facets: observed.facets,
        },
      };
    }),
  );

  const failed = results.find((result) => !result.ok);
  if (failed) {
    return {
      complete: false,
      failedPath: failed.storage,
      reason: failed.state,
      error: failed.error,
      dependencies: [],
    };
  }
  return {
    complete: true,
    dependencies: results.map((result) => result.dependency),
  };
}

export async function validateRecordDependencies(
  record,
  repository,
  obsCache,
  hashPool,
  metrics,
) {
  const checks = await Promise.all(
    record.dependencies.map(async (dependency) => {
      let absPath;
      try {
        absPath = repository.fromStorage(dependency.path);
      } catch (error) {
        return {
          match: false,
          path: dependency.path,
          reason: `unresolvable:${error.message}`,
        };
      }

      const kinds = Object.keys(dependency.facets);
      const observed = await observePath(absPath, kinds, obsCache, hashPool, metrics);
      if (observed.state !== 'observed') {
        return {
          match: false,
          path: dependency.path,
          reason: observed.state,
        };
      }

      for (const kind of kinds) {
        if (
          !Object.hasOwn(observed.facets, kind) ||
          !isDeepStrictEqual(observed.facets[kind], dependency.facets[kind])
        ) {
          return { match: false, path: dependency.path, reason: kind };
        }
      }
      return { match: true, path: dependency.path };
    }),
  );

  const mismatches = checks.filter((check) => !check.match);
  return {
    allMatch: mismatches.length === 0,
    mismatches,
  };
}
