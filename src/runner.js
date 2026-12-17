import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  cacheRecordPath,
  readCacheRecord,
  removeCacheRecord,
  writeCacheRecordAtomic,
} from './cache.js';
import {
  ObservationCache,
  ObservationMetrics,
  observeEffectiveDependencies,
  validateRecordDependencies,
} from './observations.js';
import { executeTraced, parseTraceText, probeTraceCapability } from './trace.js';

function formatMs(value) {
  const rounded = Math.round(value * 1000) / 1000;
  return (Object.is(rounded, -0) ? 0 : rounded).toFixed(3);
}

function formatError(error) {
  return error?.message ?? String(error);
}

function indentText(text, prefix) {
  if (!text) return [];
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (trimmed === '') return [];
  return trimmed.split(/\r?\n/).map((line) => `${prefix}${line}`);
}

function mismatchSummary(mismatches) {
  const shown = mismatches.slice(0, 3).map((mismatch) => mismatch.path).join(', ');
  const more = mismatches.length > 3 ? `, +${mismatches.length - 3} more` : '';
  return `${shown}${more}`;
}

export async function runManifest(options) {
  const {
    repository,
    manifest,
    hashTimeMs,
    hashPool,
    writeOut,
    writeErr,
  } = options;
  const observationCache = new ObservationCache();
  let runCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let indeterminate = false;
  let totalSavedMs = 0;
  let totalCheckMs = 0;
  let totalHashMs = 0;

  const warn = (message) => {
    writeErr(`anchor: warning: ${message}`);
  };
  const cacheRoot = path.join(repository.homeDir, '.cache', 'anchor');
  const traceCapability = options.traceCapability ?? probeTraceCapability();
  const traceAvailable = traceCapability.available;
  if (!traceAvailable) {
    warn(
      `strace trace capability unavailable (${traceCapability.reason}); ` +
        'running tests untraced and uncached',
    );
  }

  for (const entry of manifest.commands) {
    const command = entry.command;
    const commandIdentity = repository.portableCommandIdentity(command);
    const cacheFile = cacheRecordPath(repository, commandIdentity);
    const expected = { commandIdentity };

    let record = null;
    let cacheReadError = false;
    let cacheDisabled = false;
    let decision;

    if (!traceAvailable) {
      cacheDisabled = true;
      decision = { action: 'run', reason: 'trace-unavailable' };
    } else {
      const readResult = readCacheRecord(cacheFile, expected);
      if (readResult.status === 'error') {
        warn(
          `cache read failed for ${cacheFile}: ${formatError(readResult.error)}; running uncached`,
        );
        cacheReadError = true;
        cacheDisabled = true;
      } else if (readResult.status === 'ok') {
        record = readResult.record;
      }

      const metrics = new ObservationMetrics();
      let checkTimeMs = 0;

      if (cacheDisabled) {
        decision = { action: 'run', reason: 'cache-read-error' };
      } else if (!record) {
        decision = { action: 'run', reason: 'no-valid-record' };
      } else if (record.replacementMapHash !== entry.replacementMapHash) {
        decision = { action: 'run', reason: 'replacement-map-changed' };
      } else {
        const contentDependencies = record.dependencies.filter(
          (dependency) => dependency.facets && dependency.facets.content,
        );
        let unconfirmedCount = 0;
        for (const dependency of contentDependencies) {
          const absPath = repository.fromStorage(dependency.path);
          if (!observationCache.hasConfirmedContent(absPath)) {
            unconfirmedCount += 1;
          }
        }
        const threshold = unconfirmedCount * hashTimeMs;
        if (record.durationMs < threshold) {
          decision = {
            action: 'run',
            reason: `too-fast(${record.durationMs.toFixed(3)}ms<${threshold.toFixed(3)}ms)`,
          };
        } else {
          const checkStart = performance.now();
          const validation = await validateRecordDependencies(
            record,
            repository,
            observationCache,
            hashPool,
            metrics,
          );
          checkTimeMs += performance.now() - checkStart;
          if (validation.allMatch) {
            decision = { action: 'skip', reason: 'unchanged' };
          } else {
            decision = {
              action: 'run',
              reason: `dependency-changed(${mismatchSummary(validation.mismatches)})`,
            };
          }
        }
      }

      if (decision.action === 'skip') {
        skippedCount += 1;
        const savedMs = record.durationMs;
        const testHashMs = metrics.hashTimeMs;
        totalSavedMs += savedMs;
        totalCheckMs += checkTimeMs;
        totalHashMs += testHashMs;
        writeOut(`SKIP ${command}`);
        writeOut(
          `       reason=${decision.reason} replacement-hash=${entry.replacementMapHash.slice(0, 12)} ` +
            `saved=${formatMs(savedMs)}ms check=${formatMs(checkTimeMs)}ms ` +
            `hash=${formatMs(testHashMs)}ms hashed=${metrics.hashed} ` +
            `reused=${metrics.reused} probed=${metrics.probed}`,
        );
        continue;
      }

      runCount += 1;
      writeOut(`RUN  ${command}`);
      writeOut(
        `       reason=${decision.reason} replacement-hash=${entry.replacementMapHash.slice(0, 12)}`,
      );

      const traced = executeTraced(command, { cwd: repository.manifestDir });
      const durationMs = traced.durationMs;
      for (const line of indentText(traced.stdout, '       ')) writeOut(line);
      for (const line of indentText(traced.stderr, '       [stderr] ')) writeErr(line);

      const status = traced.status;
      const isIndeterminate =
        Boolean(traced.error) || traced.signal !== null || status === null;
      const passed = !isIndeterminate && status === 0;
      if (isIndeterminate) indeterminate = true;
      if (!passed) failedCount += 1;

      let traceResult;
      if (traced.traceReadError) {
        traceResult = {
          untraceable: true,
          reason: `cannot read trace file: ${formatError(traced.traceReadError)}`,
        };
      } else {
        traceResult = parseTraceText(traced.traceText, {
          initialCwd: repository.manifestDir,
          excludedRoots: [cacheRoot],
        });
      }

      let invalidate = false;
      if (!passed) {
        invalidate = true;
      }
      if (traceResult.untraceable) {
        if (isIndeterminate) {
          writeErr(
            `anchor: ERROR: trace failed and test status is unknown for ${JSON.stringify(command)}: ${traceResult.reason}`,
          );
        } else {
          warn(
            `trace untraceable for ${JSON.stringify(command)} (${traceResult.reason}); not caching`,
          );
        }
        invalidate = true;
      }

      if (passed && !traceResult.untraceable && !cacheDisabled) {
        const observeStart = performance.now();
        const observed = await observeEffectiveDependencies({
          traceObservations: traceResult.observations,
          traceOutputs: traceResult.outputs,
          declaredDependencies: entry.declaredDependencies,
          suppressedPaths: entry.suppressedPaths,
          repository,
          obsCache: observationCache,
          hashPool,
          metrics,
        });
        checkTimeMs += performance.now() - observeStart;

        if (observed.complete) {
          const newRecord = {
            schemaVersion: 1,
            commandIdentity,
            replacementMapHash: entry.replacementMapHash,
            durationMs: Math.round(durationMs * 1000) / 1000,
            dependencies: observed.dependencies,
          };
          try {
            writeCacheRecordAtomic(cacheFile, newRecord);
          } catch (error) {
            warn(
              `cache write failed for ${cacheFile}: ${formatError(error)}; running uncached`,
            );
          }
        } else {
          const detail = observed.error
            ? `${observed.reason}: ${formatError(observed.error)}`
            : observed.reason;
          warn(
            `dependency observation incomplete for ${JSON.stringify(command)} ` +
              `(${observed.failedPath}: ${detail}); not caching`,
          );
          invalidate = true;
        }
      } else if (passed && !traceResult.untraceable && cacheReadError) {
        // Cache read failure already warned; running uncached leaves the cache
        // file untouched, matching the cache I/O degradation contract.
      }

      if (invalidate) {
        try {
          removeCacheRecord(cacheFile);
        } catch (error) {
          warn(`cache invalidation failed for ${cacheFile}: ${formatError(error)}`);
        }
      }

      const testHashMs = metrics.hashTimeMs;
      totalCheckMs += checkTimeMs;
      totalHashMs += testHashMs;

      let statusText;
      if (passed) {
        statusText = 'PASS';
      } else if (isIndeterminate) {
        const reason = traced.error
          ? formatError(traced.error)
          : traced.signal
            ? `signal=${traced.signal}`
            : 'unknown status';
        statusText = `FAIL(${reason})`;
      } else {
        statusText = `FAIL(exit=${status})`;
      }

      writeOut(
        `       ${statusText} duration=${formatMs(durationMs)}ms ` +
          `check=${formatMs(checkTimeMs)}ms hash=${formatMs(testHashMs)}ms ` +
          `hashed=${metrics.hashed} reused=${metrics.reused} probed=${metrics.probed}`,
      );
      continue;
    }

    // Untraced fallback (strace or ptrace unavailable).
    runCount += 1;
    writeOut(`RUN  ${command}`);
    writeOut(
      `       reason=${decision.reason} replacement-hash=${entry.replacementMapHash.slice(0, 12)}`,
    );
    const executionStart = performance.now();
    const result = spawnSync('/bin/sh', ['-c', command], {
      cwd: repository.manifestDir,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    const durationMs = performance.now() - executionStart;
    for (const line of indentText(result.stdout, '       ')) writeOut(line);
    for (const line of indentText(result.stderr, '       [stderr] ')) writeErr(line);
    const status = result.status;
    const isIndeterminate =
      Boolean(result.error) || result.signal !== null || status === null;
    const passed = !isIndeterminate && status === 0;
    if (isIndeterminate) indeterminate = true;
    if (!passed) failedCount += 1;
    if (!passed || cacheDisabled) {
      try {
        removeCacheRecord(cacheFile);
      } catch (error) {
        warn(`cache invalidation failed for ${cacheFile}: ${formatError(error)}`);
      }
    }
    let statusText;
    if (passed) {
      statusText = 'PASS';
    } else if (isIndeterminate) {
      const reason = result.error
        ? formatError(result.error)
        : result.signal
          ? `signal=${result.signal}`
          : 'unknown status';
      statusText = `FAIL(${reason})`;
    } else {
      statusText = `FAIL(exit=${status})`;
    }
    writeOut(
      `       ${statusText} duration=${formatMs(durationMs)}ms ` +
        `check=0.000ms hash=0.000ms hashed=0 reused=0 probed=0`,
    );
  }

  const netSavedMs = totalSavedMs - totalCheckMs;
  writeOut(
    `anchor: summary run=${runCount} failed=${failedCount} skipped=${skippedCount} ` +
      `saved=${formatMs(totalSavedMs)}ms check=${formatMs(totalCheckMs)}ms ` +
      `hash=${formatMs(totalHashMs)}ms net-saved=${formatMs(netSavedMs)}ms`,
  );

  const exitCode = indeterminate ? 2 : failedCount > 0 ? 1 : 0;
  return { exitCode, runCount, failedCount, skippedCount };
}
