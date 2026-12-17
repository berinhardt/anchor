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

export class ObservationContext {
  constructor(obsCache, hashPool, metrics) {
    this.obsCache = obsCache;
    this.hashPool = hashPool;
    this.metrics = metrics;
  }
}

function asObservationContext(value, hashPool, metrics) {
  if (value instanceof ObservationContext) return value;
  return new ObservationContext(value, hashPool, metrics);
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

function pathFingerprint(absPath) {
  let stat;
  try {
    stat = fs.statSync(absPath, { bigint: true });
  } catch {
    return null;
  }
  const follow = fingerprintFromStat(stat);
  let lstat;
  try {
    lstat = fs.lstatSync(absPath, { bigint: true });
  } catch {
    return follow;
  }
  if (!lstat.isSymbolicLink()) return follow;
  let target = '';
  try {
    target = fs.readlinkSync(absPath);
  } catch {
    // The lstat fingerprint still captures symlink metadata.
  }
  return `F:${follow}|L:${fingerprintFromStat(lstat)}|T:${target}`;
}

function typeFromEntry(entry) {
  if (entry.isFile()) return 'file';
  if (entry.isDirectory()) return 'directory';
  if (entry.isSymbolicLink()) return 'symlink';
  if (entry.isFIFO()) return 'fifo';
  if (entry.isSocket()) return 'socket';
  if (entry.isCharacterDevice()) return 'character';
  if (entry.isBlockDevice()) return 'block';
  return 'unknown';
}

async function observeContent(absPath, initialStat, observation) {
  const { hashPool, metrics } = observation;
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

function observeDirectory(absPath, initialStat, observation) {
  const { metrics } = observation;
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
      let entryType = typeFromEntry(dirent);
      if (entryType === 'unknown') {
        try {
          entryType = typeFromEntry(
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

function observeMetadata(absPath, observation) {
  const { metrics } = observation;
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
        type: typeFromEntry(afterStat),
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

async function observePathImpl(absPath, requestedKinds, extraKinds, observation) {
  const { obsCache, metrics } = observation;
  let stat;
  try {
    stat = fs.statSync(absPath, { bigint: true });
  } catch (error) {
    if (isAbsentError(error)) {
      const acceptsMissing =
        requestedKinds === 'auto' ||
        (Array.isArray(requestedKinds) && requestedKinds.includes('existence'));
      if (!acceptsMissing) {
        return { state: 'unreadable', error };
      }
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
    neededKinds = [...requestedKinds];
  }
  for (const extra of extraKinds) {
    if (!neededKinds.includes(extra)) neededKinds.push(extra);
  }
  neededKinds = [...new Set(neededKinds)].sort();

  if (stat.isFile() && neededKinds.includes('content') && !neededKinds.includes('metadata')) {
    try {
      if (fs.lstatSync(absPath, { bigint: true }).isSymbolicLink()) {
        neededKinds.push('metadata');
      }
    } catch {
      // The content observation below will report an unreadable path.
    }
  }

  const includeExistence = neededKinds.includes('existence');
  const facets = {};
  if (includeExistence) {
    metrics.probed += 1;
    facets.existence = 'EXISTS';
    if (neededKinds.length === 1) {
      return { state: 'observed', facets };
    }
  }

  const baseFingerprint = pathFingerprint(absPath);
  const existing = obsCache.entries.get(absPath);
  const cachedFacets =
    existing && existing.fingerprint === baseFingerprint ? existing.facets : null;

  const missingKinds = [];
  for (const kind of neededKinds) {
    if (kind === 'existence') continue;
    if (cachedFacets && Object.hasOwn(cachedFacets, kind)) {
      facets[kind] = cachedFacets[kind];
      metrics.reused += 1;
    } else {
      missingKinds.push(kind);
    }
  }

  let resultStat = stat;
  for (const kind of missingKinds) {
    if (kind === 'content') {
      if (!resultStat.isFile()) {
        metrics.probed += 1;
        facets.existence = 'EXISTS';
        continue;
      }
      const observed = await observeContent(absPath, resultStat, observation);
      if (observed.state !== 'observed') return observed;
      facets.content = observed.facet;
      resultStat = observed.stat;
    } else if (kind === 'directory') {
      if (!resultStat.isDirectory()) {
        metrics.probed += 1;
        facets.existence = 'EXISTS';
        continue;
      }
      const observed = observeDirectory(absPath, resultStat, observation);
      if (observed.state !== 'observed') return observed;
      facets.directory = observed.facet;
      resultStat = observed.stat;
    } else if (kind === 'metadata') {
      const observed = observeMetadata(absPath, observation);
      if (observed.state !== 'observed') return observed;
      facets.metadata = observed.facet;
    }
  }

  const finalFingerprint = pathFingerprint(absPath);
  const prior = obsCache.entries.get(absPath);
  let merged;
  if (finalFingerprint && prior && prior.fingerprint === finalFingerprint) {
    merged = { ...prior.facets, ...facets };
  } else if (cachedFacets) {
    merged = { ...cachedFacets, ...facets };
  } else {
    merged = { ...facets };
  }
  if (finalFingerprint) {
    obsCache.entries.set(absPath, { fingerprint: finalFingerprint, facets: merged });
  }

  return { state: 'observed', facets };
}

function observePathWithContext(absPath, kinds, extraKinds = [], observation) {
  const { obsCache } = observation;
  const normalizedKinds = kinds === 'auto' ? 'auto' : [...new Set(kinds)].sort();
  const normalizedExtra = [...new Set(extraKinds)].sort();
  const kindKey =
    (normalizedKinds === 'auto' ? 'auto' : normalizedKinds.join(',')) +
    (normalizedExtra.length > 0 ? `+${normalizedExtra.join(',')}` : '');
  const flightKey = `${absPath}\0${kindKey}`;
  if (obsCache.inFlight.has(flightKey)) {
    return obsCache.inFlight.get(flightKey);
  }
  const promise = observePathImpl(
    absPath,
    normalizedKinds,
    normalizedExtra,
    observation,
  ).finally(() => {
    obsCache.inFlight.delete(flightKey);
  });
  obsCache.inFlight.set(flightKey, promise);
  return promise;
}

export function observePath(absPath, kinds, obsCache, hashPool, metrics, extraKinds = []) {
  const observation = asObservationContext(obsCache, hashPool, metrics);
  return observePathWithContext(absPath, kinds, extraKinds, observation);
}

export async function observeDeclaredDependencies(
  declaredDependencies,
  obsCacheOrContext,
  hashPool,
  metrics,
) {
  const observation = asObservationContext(obsCacheOrContext, hashPool, metrics);
  const results = await Promise.all(
    declaredDependencies.map(async (dependency) => {
      const observed = await observePathWithContext(
        dependency.absolute,
        'auto',
        [],
        observation,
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

export async function observeEffectiveDependencies(options) {
  const {
    traceObservations,
    traceOutputs,
    traceFollowOutputs = [],
    traceOutputEvents = null,
    declaredDependencies,
    suppressedPaths,
    repository,
  } = options;
  const observation = options.observation
    ? options.observation
    : asObservationContext(options.obsCache, options.hashPool, options.metrics);
  const outputNoFollow = new Set();
  const outputFollow = new Set();
  if (Array.isArray(traceOutputEvents)) {
    for (const event of traceOutputEvents) {
      if (event.noFollowPath) outputNoFollow.add(event.noFollowPath);
      if (event.path) outputNoFollow.add(path.resolve(event.path));
      if (event.follow && event.followPath) outputFollow.add(event.followPath);
    }
  } else {
    for (const rawPath of traceOutputs) {
      try {
        outputNoFollow.add(repository.canonicalizeNoFollow(rawPath));
      } catch {
        // Fall back to the raw resolved path below.
      }
      outputNoFollow.add(path.resolve(rawPath));
    }
    for (const rawPath of traceFollowOutputs) {
      try {
        outputFollow.add(repository.canonicalize(rawPath));
      } catch {
        // Fall back to the raw resolved path below.
      }
      outputFollow.add(path.resolve(rawPath));
    }
  }
  const suppressed = new Set();
  for (const suppressedPath of suppressedPaths) {
    try {
      suppressed.add(repository.canonicalize(suppressedPath));
    } catch {
      suppressed.add(suppressedPath);
    }
  }

  const entries = new Map();
  const getEntry = (storage, absPath) => {
    let entry = entries.get(storage);
    if (!entry) {
      entry = { storage, absPath, kinds: new Set(), auto: false };
      entries.set(storage, entry);
    }
    return entry;
  };
  const isSuppressed = (absPath) => {
    if (suppressed.has(absPath)) return true;
    try {
      return suppressed.has(repository.canonicalize(absPath));
    } catch {
      return false;
    }
  };
  const addTraceKind = (absPath, kind, resolved = false) => {
    if (isSuppressed(absPath)) return;
    const storage = resolved
      ? repository.toStorageResolved(absPath)
      : repository.toStorageNoFollow(absPath);
    const entry = getEntry(storage, absPath);
    entry.kinds.add(kind);
  };

  for (const traceObservation of traceObservations) {
    const rawPath = traceObservation.path;
    let followAbs;
    let noFollowAbs;
    const hasNoFollowResolution = typeof traceObservation.noFollowPath === 'string';
    const hasFollowResolution = typeof traceObservation.followPath === 'string';
    const needsFollow =
      traceObservation.kind === 'content' ||
      traceObservation.kind === 'directory' ||
      (traceObservation.kind === 'metadata' && traceObservation.follow);
    try {
      if (hasNoFollowResolution) {
        noFollowAbs = traceObservation.noFollowPath;
      } else {
        noFollowAbs = repository.canonicalizeNoFollow(rawPath);
      }
      if (hasFollowResolution) {
        followAbs = traceObservation.followPath;
      } else if (!needsFollow && hasNoFollowResolution) {
        followAbs = noFollowAbs;
      } else {
        followAbs = repository.canonicalize(rawPath);
      }
    } catch (error) {
      return {
        complete: false,
        failedPath: rawPath,
        reason: 'unresolvable',
        error,
        dependencies: [],
      };
    }
    const normalizedRaw = path.resolve(rawPath);
    const noFollowIsOutput =
      outputNoFollow.has(noFollowAbs) || outputNoFollow.has(normalizedRaw);
    if (noFollowIsOutput) {
      // The no-follow path itself was created/modified/deleted/renamed by the
      // test. If it is a symlink, a read through it still depends on its
      // separately observed target unless that target is also an output.
      if (
        followAbs !== noFollowAbs &&
        !outputNoFollow.has(followAbs) &&
        !outputFollow.has(followAbs) &&
        needsFollow
      ) {
        addTraceKind(followAbs, traceObservation.kind, hasFollowResolution);
      }
      continue;
    }
    if (outputNoFollow.has(followAbs) || outputFollow.has(followAbs)) continue;
    if (suppressed.has(followAbs)) continue;
    if (traceObservation.kind === 'content') {
      addTraceKind(noFollowAbs, 'content', hasNoFollowResolution);
    } else if (traceObservation.kind === 'directory') {
      addTraceKind(noFollowAbs, 'directory', hasNoFollowResolution);
    } else if (traceObservation.kind === 'existence') {
      addTraceKind(noFollowAbs, 'existence', hasNoFollowResolution);
    } else if (traceObservation.kind === 'metadata') {
      if (traceObservation.follow) {
        addTraceKind(followAbs, 'metadata', hasFollowResolution);
        if (noFollowAbs !== followAbs) {
          addTraceKind(noFollowAbs, 'metadata', hasNoFollowResolution);
        }
      } else {
        addTraceKind(noFollowAbs, 'metadata', hasNoFollowResolution);
      }
    }
  }

  for (const dependency of declaredDependencies) {
    const entry = getEntry(dependency.storage, dependency.absolute);
    entry.auto = true;
  }

  const observations = await Promise.all(
    [...entries.values()].map(async (entry) => {
      const kinds = [...entry.kinds];
      let observed;
      if (entry.auto) {
        observed = await observePathWithContext(
          entry.absPath,
          'auto',
          kinds,
          observation,
        );
      } else {
        observed = await observePathWithContext(
          entry.absPath,
          kinds,
          [],
          observation,
        );
      }
      if (observed.state !== 'observed') {
        return {
          ok: false,
          storage: entry.storage,
          state: observed.state,
          error: observed.error,
        };
      }
      return {
        ok: true,
        dependency: {
          path: entry.storage,
          facets: observed.facets,
        },
      };
    }),
  );

  const failed = observations.find((result) => !result.ok);
  if (failed) {
    return {
      complete: false,
      failedPath: failed.storage,
      reason: failed.state,
      error: failed.error,
      dependencies: [],
    };
  }
  const dependencies = observations
    .map((result) => result.dependency)
    .sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
    );
  return { complete: true, dependencies };
}

export async function validateRecordDependencies(
  record,
  repository,
  obsCacheOrContext,
  hashPool,
  metrics,
) {
  const observation = asObservationContext(obsCacheOrContext, hashPool, metrics);
  const checks = await Promise.all(
    record.dependencies.map(async (dependency) => {
      try {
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
        const observed = await observePathWithContext(absPath, kinds, [], observation);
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
      } catch (error) {
        return {
          match: false,
          path: dependency.path,
          reason: `unreadable:${error?.message ?? String(error)}`,
        };
      }
    }),
  );

  const mismatches = checks.filter((check) => !check.match);
  return {
    allMatch: mismatches.length === 0,
    mismatches,
  };
}
