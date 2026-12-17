# Ticket execution

How this repository places, builds, gates, and reports one ticket. The shared
contract lives in `docs/agents/issue-tracker.md`. This file is repo-owned:
`@setup-skills` writes it once and never overwrites it.

## One ticket, one worktree, one branch

<one ticket, one worktree, one branch: name the worktree location and the branch naming rule>

## Acceptance rule

<the condition that resolves a ticket, including its review and recorded evidence>

## Build directories and the gate

Presets, build and run, and the full verification gate live in
`docs/agents/build.md`; a repository without that build doc keeps this placeholder.

<build directories and the gate invocation>

Each changed path's ancestor directories up to the repository root contribute
their `pr-gate.md`; the root gate covers shared and root paths. Each gate file
carries one `Command:` line and runs with its directory as cwd. The `pr_gate`
tool runs the discovered gate set, and `@update-pr-gate` refreshes the gate
files.

## Report shape

<the shape of the report a ticket leaves behind>

## Repository-specific cases

<this repository's exceptions to the procedure above>
