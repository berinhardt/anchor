# Anchor

Language-agnostic, runtime-observed test dependency selection.

`anchor` runs the test commands declared in `tests.anchor` serially and skips
commands whose declared dependency inputs are unchanged since the last
successful run. The repository test gate is `./tests/run.sh`.

## Requirements

- Linux
- Node.js >= 22 (ESM package, no runtime dependencies)
- `strace` with ptrace permission for runtime dependency tracing. Anchor probes
  trace capability before running tests; if `strace` is absent or ptrace is
  denied, every test runs untraced and uncached with a warning instead of
  failing. Untraced runs never skip, never write records, and preserve existing
  records for passing tests (failed tests still invalidate them).
- For the CMake manifest helper: CMake >= 3.27 with either the Ninja or Unix
  Makefiles generator (`ninja` or `make`). Other generators are rejected with
  an unsupported-generator error. Set `CMAKE_EXPORT_COMPILE_COMMANDS ON` before
  creating targets.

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

Each selected test command runs under `strace -f` with a temporary separate
trace file that is removed afterward. The trace parser models process cwd and
fd tables (including `CLONE_FS`/`CLONE_FILES` sharing), resolves relative and
dirfd paths, and records reads/execs, metadata/existence probes, readlink
targets, and directory listings. Test-written outputs, pseudo-filesystems
(`/proc`, `/sys`, `/dev`), anonymous descriptors, deleted files, and Anchor's
cache directory are excluded. Unknown file-access syscalls, unrecognized
mutations, `io_uring`, and handle-based access make a trace untraceable: Anchor
warns, keeps the test result when its status is known (or exits `2` with an
error when status is unknown), invalidates any prior record, writes no record,
and never retries an already-started test. Traced observations are merged with
the manifest's declared replacement dependencies.

Dependency inputs are observed with the facets that fit the path:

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
4. On every run, execute the command under the tracer, measure its wall-clock
   duration, merge traced runtime observations with declared final inputs after
   a passing run, and atomically write the record only when observations are
   complete and stable. Failed, untraceable, or unstable runs invalidate prior
   records and persist none.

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

## CMake manifest helper

`cmake/AnchorManifest.cmake` integrates Anchor with existing `add_test`/CTest
registrations. One bulk call after all tests are declared:

```cmake
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)  # before creating targets

include("${CMAKE_SOURCE_DIR}/cmake/AnchorManifest.cmake")

# ... add_library / add_executable / add_test registrations ...

anchor_add_manifest(NAME anchor_manifest)  # optional: OUTPUT <path>
```

- One bulk call defines an explicit post-build target that is not part of `all`
  and does not build test targets. Invoke it after a completed test build, for
  example `cmake --build build --target anchor_manifest`.
- `OUTPUT` defaults to `${CMAKE_SOURCE_DIR}/tests.anchor`. The manifest and
  generated fingerprint files are written atomically only after full
  validation.
- `CMAKE_EXPORT_COMPILE_COMMANDS ON` is required at configure time before
  targets are created; the helper refuses to enable it retroactively and the
  extractor fails clearly if `compile_commands.json` is missing.
- The extractor reads CMake File API `codemodel-v2`, runs
  `ctest --test-dir <build> [-C <config>] --show-only=json-v1`, and joins
  target sources (including transitive linked/compile target dependencies) to
  compiler depfiles: Ninja uses `ninja -t deps` with validated `VALID` entries,
  and Unix Makefiles uses fresh compiler-produced `.o.d` depfiles tied to
  `compile_commands.json` outputs rather than lagging consolidated dependency
  files. Ninja and Unix Makefiles are supported; missing, stale, malformed, or
  unassociated depfiles and unsupported generators (including Ninja
  Multi-Config) fail clearly.
- Every enabled test needs a resolved command argv and working directory.
  Disabled tests are omitted. Each generated command preserves the exact CTest
  argv shell-quoted (no argument path rewriting), prefixes
  `cd <quoted-dir> &&` when its working directory differs from the manifest
  directory, and encodes non-empty `ENVIRONMENT` as a shell-quoted
  `env KEY=VALUE ...` prefix.
- Matched target artifacts become replacement keys whose declared dependencies
  are the target's flattened transitive source/header closure plus a generated
  toolchain/build fingerprint file under `build/.anchor/fingerprints/`. The
  fingerprint digest covers compiler/linker executable identity, content hash,
  version output, resolved compile/link command flags, build type/configuration,
  and generator. Repository-internal paths in fingerprint contents, commands,
  and `CMAKE_*` cache entries are canonicalized through the shared repository
  context, so linked worktrees agree on fingerprints for equivalent builds while
  toolchain or build-configuration changes still change the digest. One target
  per test source gives per-file granularity;
  monolithic targets get target-wide replacements. Tests whose executable or
  matched tokens are outside the CMake graph get an empty replacement map.
- Missing commands/depfiles, stale depfiles, ambiguous target matches,
  in-build-tree tokens matching no artifact, duplicate generated commands, and
  CTest properties Anchor cannot represent fail generation loudly. Rejected
  properties are `WILL_FAIL`, `SKIP_RETURN_CODE`, `TIMEOUT`,
  `PASS_REGULAR_EXPRESSION`, `FAIL_REGULAR_EXPRESSION`,
  `SKIP_REGULAR_EXPRESSION`, `ENVIRONMENT_MODIFICATION`, `FIXTURES_SETUP`,
  `FIXTURES_REQUIRED`, `FIXTURES_CLEANUP`, `RESOURCE_LOCK`, `REQUIRED_FILES`,
  and `DEPENDS`. Labels, cost, processors, and other metadata are ignored.
- Both Ninja and Unix Makefiles doctest fixture builds generate manifests and
  demonstrate Anchor selection.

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
cache, selection/reporting, runtime `strace`-based tracing, the CMake
`anchor_add_manifest` manifest helper and extractor for Ninja and Unix
Makefiles, and the fake doctest end-to-end flow under both generators.
