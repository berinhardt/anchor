# Review scope

The first-party submodules `@code-review` expands when their gitlink moves, and
the standards files the Standards axis reads for each one.

Declare one path per line:

```text
- `<path>` — standards: `<file>`, `<file>`
```

An absent or empty list declares none. A path without standards files is a
finding, but its range is still expanded. Scope is flat and explicit: a nested
first-party submodule is declared by its full path and expanded from its parent
submodule's raw diff; the reviewer never recurses beyond declared paths. An
undeclared submodule is named once and never expanded.

## First-party submodules
