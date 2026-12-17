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
  ObservationContext,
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

function outcomeFor(result) {
  const isIndeterminate =
    Boolean(result.error) || result.signal !== null || result.status === null;
  const passed = !isIndeterminate && result.status === 0;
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
    statusText = `FAIL(exit=${result.status})`;
  }
  return { isIndeterminate, passed, statusText };
}

function writeRunHeader(writeOut, command, decision, replacementMapHash) {
  writeOut(`RUN  ${command}`);
  writeOut(
    `       reason=${decision.reason} replacement-hash=${replacementMapHash.slice(0, 12)}`,
  );
}

function writeRunOutput(writeOut, writeErr, result) {
  for (const line of indentText(result.stdout, '       ')) writeOut(line);
  for (const line of indentText(result.stderr, '       [stderr] ')) writeErr(line);
}

function writeRunStatus(
  writeOut,
  { statusText, durationMs, checkTimeMs, metrics },
) {
  const hashTimeMs = metrics ? metrics.hashTimeMs : 0;
  const hashed = metrics ? metrics.hashed : 0;
  const reused = metrics ? metrics.reused : 0;
  const probed = metrics ? metrics.probed : 0;
  writeOut(
    `       ${statusText} duration=${formatMs(durationMs)}ms ` +
      `check=${formatMs(checkTimeMs)}ms hash=${formatMs(hashTimeMs)}ms ` +
      `hashed=${hashed} reused=${reused} probed=${probed}`,
  );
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
    const metrics = new ObservationMetrics();
    const observation = new ObservationContext(observationCache, hashPool, metrics);

    let record = null;
    let cacheDisabled = false;
    let decision;
    let checkTimeMs = 0;

    if (!traceAvailable) {
      cacheDisabled = true;
      decision = { action: 'run', reason: 'trace-unavailable' };
    } else {
      const readResult = readCacheRecord(cacheFile, expected);
      if (readResult.status === 'error') {
        warn(
          `cache read failed for ${cacheFile}: ${formatError(readResult.error)}; running uncached`,
        );
        cacheDisabled = true;
      } else if (readResult.status === 'ok') {
        record = readResult.record;
      }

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
        let unresolvable = null;
        for (const dependency of contentDependencies) {
          let absPath;
          try {
            absPath = repository.fromStorage(dependency.path);
          } catch (error) {
            unresolvable = { path: dependency.path, error };
            break;
          }
          if (!observationCache.hasConfirmedContent(absPath)) {
            unconfirmedCount += 1;
          }
        }
        if (unresolvable) {
          decision = {
            action: 'run',
            reason: `dependency-changed(${unresolvable.path}: unresolvable)`,
          };
        } else {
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
              observation,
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
    }

    runCount += 1;
    writeRunHeader(writeOut, command, decision, entry.replacementMapHash);

    if (!traceAvailable) {
      const executionStart = performance.now();
      const result = spawnSync('/bin/sh', ['-c', command], {
        cwd: repository.manifestDir,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      });
      const durationMs = performance.now() - executionStart;
      writeRunOutput(writeOut, writeErr, result);
      const outcome = outcomeFor(result);
      if (outcome.isIndeterminate) indeterminate = true;
      if (!outcome.passed) failedCount += 1;
      // Untraced fallback runs every test uncached without writing records;
      // passing tests leave existing records intact, failures still invalidate.
      if (!outcome.passed) {
        try {
          removeCacheRecord(cacheFile);
        } catch (error) {
          warn(`cache invalidation failed for ${cacheFile}: ${formatError(error)}`);
        }
      }
      writeRunStatus(writeOut, {
        statusText: outcome.statusText,
        durationMs,
        checkTimeMs: 0,
        metrics: null,
      });
      continue;
    }

    const traced = executeTraced(command, { cwd: repository.manifestDir });
    const durationMs = traced.durationMs;
    writeRunOutput(writeOut, writeErr, traced);
    const outcome = outcomeFor(traced);
    if (outcome.isIndeterminate) indeterminate = true;
    if (!outcome.passed) failedCount += 1;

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

    let invalidate = !outcome.passed;
    if (traceResult.untraceable) {
      if (outcome.isIndeterminate) {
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

    if (outcome.passed && !traceResult.untraceable && !cacheDisabled) {
      const observeStart = performance.now();
      const observed = await observeEffectiveDependencies({
        traceObservations: traceResult.observations,
        traceOutputs: traceResult.outputs,
        traceFollowOutputs: traceResult.followOutputs,
        traceOutputEvents: traceResult.outputEvents,
        declaredDependencies: entry.declaredDependencies,
        suppressedPaths: entry.suppressedPaths,
        repository,
        observation,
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
    }

    if (invalidate) {
      try {
        removeCacheRecord(cacheFile);
      } catch (error) {
        warn(`cache invalidation failed for ${cacheFile}: ${formatError(error)}`);
      }
    }

    totalCheckMs += checkTimeMs;
    totalHashMs += metrics.hashTimeMs;
    writeRunStatus(writeOut, {
      statusText: outcome.statusText,
      durationMs,
      checkTimeMs,
      metrics,
    });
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
