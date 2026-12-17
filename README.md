# Anchor

Language-agnostic, runtime-observed test dependency selection.

`anchor` runs the test commands declared in `tests.anchor` serially and skips
commands whose declared dependency inputs are unchanged since the last
successful run. The repository test gate is `./tests/run.sh`.

## Requirements

- Linux
- Node.js >= 22 (ESM package, no runtime dependencies)

## CLI usage

```text
anchor [--hash-time-ms <ms>] [tests.anchor]
```

- `tests.anchor` defaults to `tests.anchor` in the current directory. An
  explicit manifest path is resolved from the current directory, and every
  command runs with the manifest directory as its working directory.
- `--hash-time-ms <ms>` sets the per-file hash-cost heuristic used by the
  cheap-test rule. It defaults to `0.1` and accepts only a finite non-negative
  number (`--hash-time-ms=5` is also accepted). It is the only configuration
  flag.
- `--help` / `-h` prints usage and exits `0`.
- Unknown options, duplicate manifest arguments, invalid flag values, missing or
  malformed manifests, and invalid manifest schemas fail before any test or
  cache work.
- Commands execute serially in manifest property order through `/bin/sh -c`
  with the inherited environment.

Exit codes:

- `0` — every command passed or skipped.
- `1` — at least one test command exited non-zero.
- `2` — Anchor/usage/manifest error, or a test ended with an indeterminate
  status (for example, killed by a signal).

## Manifest format and replacement semantics

`tests.anchor` is a JSON object mapping a command string to a **replacement
map**:

```json
{
  "cd build && ./test_a --case=TestA.Case1": {
    "build/test_a": [
      "tests/TestA.cpp",
      "include/shared_feature.h",
      "/usr/include/some/system/header.h"
    ]
  }
}
```

- Each command is a non-empty string.
- Each command's value is an object mapping a non-empty suppressed path to an
  array of literal dependency paths (absolute or relative to the manifest
  directory). Empty replacement maps and empty dependency arrays are valid.
- Globs are not interpreted. Every path is resolved and canonicalized through
  the shared repository context.
- The replacement map's keys suppress hashing of those paths as runtime
  observations. Its lists name the final declared inputs that replace them.
  Every replacement list applies whether or not tracing observed the suppressed
  path. Listed dependencies are final inputs and are never recursively
  substituted, even if a dependency path also appears as a replacement key.
- Distinct replacement keys that canonicalize to the same path are rejected as
  a normalized collision.
- The replacement-map hash is canonicalized by normalizing paths to cache
  storage form, sorting and deduplicating keys and dependency lists. Equivalent
  relative/absolute maps hash equally; any map change forces a rerun before
  dependency hashing.

The manifest is fully validated before any command runs and before cache work
starts.

## Repository context and cache

One repository-context owner (`src/repository.js`) resolves:

- the logical checkout root and physical repository root;
- the canonical git common directory and repository identity (hashed git common
  directory, falling back to the canonical manifest directory outside git);
- canonical paths, resolving symlinks through the nearest existing ancestor and
  normalizing remaining absent segments;
- cache storage forms: repository-root-relative POSIX paths inside the
  repository, absolute paths outside it (absolute everywhere outside git);
- portable command identity: the exact execution command with occurrences of
  the logical/physical repository-root path prefix at path boundaries replaced
  by `<repo>`. Out-of-tree absolute paths stay literal and checkout-local.

Cache records live under:

```text
$HOME/.cache/anchor/<repo-identity-hash>/<entry-key>.json
```

The entry key hashes the portable command identity plus the manifest path
relative to the repository root (or absolute outside git). Linked git worktrees
therefore share records for repository-internal commands and paths, while
out-of-tree absolute paths remain checkout-local.

Only successful runs are recorded. A record contains `schemaVersion`,
`commandIdentity`, `replacementMapHash`, `durationMs`, and `dependencies`
(path plus observed facets), with no `passed` field. Corrupt, wrong-schema, or
invalid records are treated as absent. Writes are atomic: a same-directory temp
file is written, fsynced, and renamed into place; temp files are cleaned up on
failure. Failed tests invalidate any prior record and write no record. Cache
read/write failures warn on stderr and degrade to uncached execution without
changing test results.

## Dependency observations and selection

Declared dependency inputs are observed with the facets that fit the path:

- regular file / content: SHA-256 of content (streamed in workers for larger
  sets);
- directory: SHA-256 digest of sorted child names paired with entry types
  (`file`, `directory`, `symlink`, `fifo`, `socket`, `character`, `block`);
- absent path: `NOTEXIST`;
- other path types: metadata probe (`type`, permission `mode`, `uid`, `gid`,
  `size`, `mtimeNs`, `ctimeNs`, optional symlink `linkTarget`).

Observation is run-scoped and memoized by canonical path plus a stable stat
fingerprint (`dev`, `ino`, `size`, `mtimeNs`, `ctimeNs`). Reuse re-stats the
path and rehashes on fingerprint change. Positive file hashes, directory
digests, and probes are memoized; `NOTEXIST` is re-probed so files created by a
later test are seen. Content reads and directory scans capture the fingerprint
before and after, retry once on change, and treat a still-changing path as
unstable (rerun pre-check, write no record post-check). Concurrent requests for
the same path share an in-flight promise. Hashing uses a lazy bounded
`worker_threads` pool (default `min(4, availableParallelism)` workers) with an
inline path for a single pending hash; the pool shuts down in `finally`.

For each command, serially:

1. Run when there is no valid successful record or the replacement-map hash
   differs.
2. Count recorded content-hash dependencies whose hash is not already confirmed
   in the run-scoped observation cache. If
   `durationMs < count × hashTimeMs`, run without pre-run observation/hashing
   (the cheap-test branch).
3. Otherwise validate every recorded facet (uncached hashes computed in
   parallel and memoized). Any mismatch, missing expected path, unexpected
   existence for `NOTEXIST`, metadata/listing change, unreadable/unstable path,
   or hash mismatch runs the test; otherwise skip with reason `unchanged`.
4. On every run, execute the command, measure its wall-clock duration, observe
   the declared final inputs after a passing run, and atomically write the
   record only when observations are complete and stable. Failed or unstable
   runs invalidate prior records and persist none.

## Reporting

Per-test output reports:

```text
RUN  <command>
       reason=... replacement-hash=...
       PASS duration=12.345ms check=1.234ms hash=0.567ms hashed=2 reused=1 probed=0
SKIP <command>
       reason=unchanged replacement-hash=...
       saved=123.000ms check=0.900ms hash=0.400ms hashed=1 reused=0 probed=0
```

`duration` is test wall-clock time, `saved` is the cached duration of a skipped
test, `check` is wall-clock time in dependency observation phases (pre-run
validation plus post-run recording), and `hash` is the subset spent computing
SHA-256 content/directory digests (including worker waits). `hashed`, `reused`,
and `probed` count new hashes, memoized facet reuse, and metadata/existence
probes. Values are rendered in milliseconds.

The final line summarizes:

```text
anchor: summary run=1 failed=0 skipped=2 saved=246.000ms check=2.000ms hash=1.000ms net-saved=244.000ms
```

`net-saved` is `saved - check`.

## Development and tests

```sh
./tests/run.sh
```

The gate script accepts explicit Node test files, for example:

```sh
./tests/run.sh tests/test_cli_manifest.test.js \
  tests/test_repository_context.test.js \
  tests/test_cache_selection.test.js
```

`pr-gate.md` declares `Command: ./tests/run.sh`.

## Current slice scope

This slice delivers the declared-dependency runner, repository context, shared
cache, selection/reporting, and gate baseline. Runtime `strace`-based tracing
and the CMake `anchor_add_manifest` manifest extractor are delivered in
subsequent slices.
