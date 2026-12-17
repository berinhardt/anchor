# Issue tracker: git-bug

Issues for this repo live in a **git-bug** tracker embedded in the checkout
(`refs/bugs/*`), not in a hosted tracker and not as files. Plans are untracked
OpenCode plan files under `~/.opencode/plan`; they are not issues and are never
staged or landed. Tickets point at their plan with a `Plan: <path>` line.
Historical specs may remain as tracked markdown under
`docs/efforts/<slug>/spec.md`; they are documents, not issues.

A clone has no bugs until it creates some: `refs/bugs` is not fetched by a
normal clone, nothing appears in `git status`, and this tracker is not pushed
or pulled by any normal flow. The refs are shared with linked worktrees, so an
agent working in a spawned worktree sees the same issues, labels, and status.

This template targets **git-bug v0.12.0**, whose CLI tree is `git bug bug …`.
The upstream README still shows `git bug add`, `git bug ls`, and `git bug
show`; none of those exist in v0.12.0. Worse, `git bug bug add` does not fail:
`add` is parsed as query text, so it prints a filtered list and exits `0`
instead of creating a bug. Use `git bug bug new`.

## Bootstrap

git-bug refuses to write without a local identity. Creating one blindly is also
wrong: `git bug user new` adds a duplicate identity even when one already has
this name and email, splitting attribution across two ids.

```sh
# 1. Already adopted in this checkout?
git config --get git-bug.identity

# 2. Find an identity that matches BOTH the repo's name and email.
git bug user -f json
#    -> id, human_id, name, login. The list carries no email.
git bug user show <id> --field email

# 3. Exactly one match: adopt it instead of creating another.
git bug user adopt <id>

# 4. No match: create one.
git bug user new -n "$(git config user.name)" -e "$(git config user.email)" --non-interactive
```

`git bug user show`'s `-f` is `--field`, not a format.

Rules:

- Match on **name and email together**. If several identities match, list them
  and ask which to adopt; don't pick one silently.
- If only the email matches and the name differs, report it and ask. Don't
  create a second identity under the same address.
- Never create a second identity in a checkout that already has one.
- `refs/identities/*` does not travel. A fresh clone repeats this bootstrap; it
  has no identity to adopt unless one already exists in that checkout.

Done when `git config --get git-bug.identity` prints an id. Record that id below.

## Identity

**Identity**: `1bcdd37072ebd9d1a486f66660c78d549c5177d57d4157df1bf763ad35d50a8c` — CREATED for DartaAgent deepseek@fireworks.ai.
git-bug stores the same id in git config as `git-bug.identity`; a fresh clone
has neither and repeats the bootstrap.

## Conventions

- **Effort**: every Ticket carries the label `effort/<slug>`. The slug is the
  one that names `docs/efforts/<slug>/`.
- **Ticket**: one issue per ticket, never several tickets in one issue. The
  title is `<slug> <NN> — <title>`, numbered from `01` in dependency order and
  continuing after the effort's existing numbers. The labels are
  `effort/<slug>`, exactly one `type/<kind>`, and — while the issue is open —
  one triage label. A closed issue carries no triage label, or `wontfix`. The
  ticket slug lives in the body as `Slug: <name>`, a lowercase-hyphenated name
  used in build paths.
- **Ticket slug**: every open ticket carries exactly one `Slug: <name>` body
  header line after `Blocked by:`, any optional `Plan:` line, and any
  `Focused tests:` header line, and before the work headings; a map has no
  blocker line and puts `Slug: map` first, a pull request carries
  `Slug: pull-request`, and a review ticket carries the
  `final-review`/`final-review-N` ticket slug. A missing, duplicated, malformed,
  or misplaced ticket slug is a shape violation. An open ticket carrying a `slug/*` label
  is a shape violation; publishing skills never create a slug label.
- **Type**: `type/task` for an implementation ticket; a wayfinder decision
  ticket carries `type/research`, `type/prototype`, or `type/grilling`; the
  wayfinder do-work kind is `type/chore`, manual work that unblocks a decision;
  the wayfinder map carries `type/map`; a pull request ticket carries
  `type/pullrequest`.
- **Bug report**: a tracker issue labelled `type/bug` with no `effort/*`
  label. It is not a Ticket: it carries no effort label, ticket slug, or triage
  label and is outside the shape checker. A `type/bug` issue that also carries
  an `effort/*` label is not a bug report.
- **Pull request ticket**: a `type/pullrequest` issue labels `effort/<slug>`
  and `type/pullrequest`, carries no triage label, and is never `claimed`; it
  is a human gate, so the compact lister shows it as the `pr` flag, after
  `map`, and `--frontier` excludes it. Its body carries `Slug: pull-request`,
  and its next three non-blank lines after that header line are
  `Source branch: <branch>`, `Target branch: <branch>`, and
  `Owner session: <session id or none>`; everything after them is freeform,
  and later comments never change the fields. The `pull-request` skill creates and reworks it, checks only
  that a `pr-gate.md` gate file exists anywhere (refusing with
  `no pre-merge gate is documented; run @setup-skills` when none exists), and
  reports that the gate set is selected per changed path at merge time by the
  sandbox `pr_gate` tool, which owns coverage and malformed `Command:`
  validation. It
  hands the human `ocvm pr <id> read`, `ocvm pr <id> review`, then
  `ocvm pr <id> merge`, and carries no per-PR gate command. An agent claims an
  ownerless pull request by making a single-field edit that changes only
  `Owner session:` from `none` to its own session id, preserving the rest of
  the body.
- **Body**: the issue's first comment. Its first line is
  `Blocked by: <slug>#NN, …` or `Blocked by: none`, followed by the ticket's
  content. An implementation or final-review ticket whose effort has a plan
  carries `Plan: <path>` on the next line, immediately after the blocker line.
  An ordinary implementation ticket carries `Focused tests: <command>` on the
  next line: immediately after `Plan:` when a plan line is present, otherwise
  immediately after `Blocked by:`. The value is either a runnable focused
  command selecting the affected tests or the explicit fallback
  `full suite — <reason>` with a non-empty reason; a bare `full suite` is
  invalid. The landing ticket and final-review
  tickets carry no `Focused tests:` line: final review uses the full suite, and
  the landing ticket lands docs only. The shape checker enforces the line for
  open ordinary `type/task` implementation tickets; chores and decision tickets
  are unaffected. The `Slug: <name>` header line follows the blocker line, any
  `Plan:` line, and any `Focused tests:` line, and precedes the work headings.
  One trailing parenthesised note is allowed, so a resolver may record what it
  cleared in place: `Blocked by: none (was <slug>#NN, closed)`. git-bug has no
  native blocking edge. An implementation ticket or a chore carries
  `## What to build` and `## Acceptance criteria`, the criteria holding at least
  one unchecked `- [ ]` item; a decision ticket carries `## Question`.
- **Status**: git-bug records only `open` and `closed`. The five triage roles
  are labels (see `triage-labels.md`); closing is what resolves a ticket.
- **Conversation**: comments after the first. Triage notes, the triage
  disclaimer, a wayfinder ticket's `## Answer`, a review's findings as a
  `## Review` comment carrying `Round: <n>` and `Reviewed tip: <sha>`, and
  resolution evidence go there, one comment per event. A pull request's
  lifecycle events also go there as one comment each: `## Human Review`,
  `## Gate PASS`, `## Gate FAIL`, `## Merge Request`, `## Rejection`,
  `## Refusal`, and `## Rejection Response`. These are not the only allowed
  headings; a comment may carry any heading its event needs.
- **Reference**: in tracked prose, `<effort>#NN` — effort slug, `#`, ticket
  number — or the ticket's title. A bare `NN` is legal only inside that
  effort's own artifacts. A git-bug short id identifies one bug exactly and is
  what the CLI takes.
- **Labels never contain `:`**. The query tokenizer splits on it, so the
  separator is `/`.

## Commands

| Intent | Command |
| --- | --- |
| List an effort | `git bug bug -l effort/<slug> -f json` |
| List one status | `git bug bug -l effort/<slug> -s open -f json` |
| List an effort (compact) | `node "<base directory for this skill>/../../scripts/tickets.mjs" <slug> [--all\|--frontier]` |
| Publish | `git bug bug new -t "<slug> 03 — <title>" -m "$(cat body.md)" --non-interactive` |
| Label | `git bug bug label new <id> effort/<slug> type/task ready-for-agent` |
| Remove a label | `git bug bug label rm <id> ready-for-agent` |
| Show | `git bug bug show <id>`; `-f json`; `--field labels` |
| Comment | `git bug bug comment new <id> -m "<comment>"` |
| Edit the body | `git bug bug comment <id>` for the first comment's `Id:`, then `git bug bug comment edit <comment-id> -m "<whole body>"` |
| Close / reopen | `git bug bug status close <id>`, `git bug bug status open <id>` |

Formats are not uniform. Listing accepts `default`, `plain`, `id`, `json`, and
`org-mode`; `show` accepts only `default`, `json`, and `org-mode`, plus
`--field` for one field.

`-l` repeats to mean AND; `-s` filters status, `-t` filters on the title, and
`-b` / `-d` sort and set direction. `-n label` means **no labels at all**
(`no:label`), not "lacks this label": there is no missing-label filter, so read
`-f json` and filter in the tool.

**Never pass ticket text through `-F`.** In git-bug v0.12.0, lines beginning
with `#` are comments there and are silently dropped, which deletes every `##`
heading in a body or comment. Pass the message with `-m` instead:
`-m "$(cat body.md)"` or a quoted string.

The behaviour is version-scoped: v0.12.0 is the version this template targets.
An upgrade is the trigger to re-verify it — check `git bug version`, then
confirm the behaviour in a scratch repo with a throwaway issue whose body
contains a `#` heading, a sanctioned verification outside ticket text — not to
assume it still holds.

## When a skill says "publish to the issue tracker"

1. Create one issue per ticket, in dependency order (blockers first), so each
   `Blocked by:` names a real number. Take the body from a file with
   `-m "$(cat ticket.md)"` — never `-F` — and pass `--non-interactive`.
2. Add `effort/<slug>`, one `type/<kind>`, and the triage label in the same
   pass; the body carries its `Slug: <name>` line. Tickets are agent-grabbable
   by construction, so the label is `ready-for-agent` unless the user says
   otherwise.
3. Validate the effort's issues before the step completes. If the repo ships a
   ticket-shape checker (this one keeps it at `config/scripts/check_tickets.mjs`),
   run it with `node config/scripts/check_tickets.mjs <slug>`. Otherwise check
   inline from the JSON listing:
   - every issue has `effort/<slug>`, one `type/<kind>`, and at most one triage
     label, and no open issue carries a `slug/*` label;
   - the title is `<slug> <NN> — <title>` and `NN` is unique within the effort;
   - the first body line is `Blocked by: …` or `Blocked by: none`, and every
     named ticket exists;
   - the body carries exactly one valid `Slug: <name>` header line after
     `Blocked by:`, any `Plan:` line, and any `Focused tests:` line (or
     `Slug: map` first on a map), and a map, pull request, or review ticket
     uses its required ticket slug;
   - a blocker that is still open is legitimate; a blocker number that names
     nothing is a violation.

   Repair a violation on an issue this step published; report a violation on an
   issue it did not publish rather than editing it.

## When a skill says "fetch the relevant ticket"

Read `git bug bug show <id>` (add `-f json` when a tool consumes it). Resolve
`<effort>#NN` with `git bug bug -l effort/<effort> -t "<NN>" -f json`.

## Claiming work

Any session about to work one ticket claims it first, so concurrent sessions and
linked worktrees skip it. The claim is advisory: git-bug has no lock, and the
earliest claim wins.

> A ticket is claimable only when it is on its effort's frontier: open, not the
> map, not carrying `claimed` or `resolved`, and every ticket named by its
> `Blocked by:` line closed. Merging does not unblock a dependant; closing does.
> `@wayfinder` takes the lowest `NN` on the frontier; `@implement-plan` may
> claim every frontier ticket.

1. Re-read the ticket immediately before claiming, and skip it if it carries
   `claimed` or `resolved`.
2. Add `claimed`, then post a `## Claim` comment naming the OpenCode session id
   and the git-bug identity. A ticket whose work is reviewed at a fixed point
   also names the branch or worktree, `Base: <sha>`, the commit the work starts
   from, and `Target branch: <branch>`, the branch the work merges into. A
   parent may claim on a dispatched child's behalf; the comment then names the
   parent session, the child's branch or worktree, and — when the child's work
   is reviewed at a fixed point — the child's `Base: <sha>` and
   `Target branch: <branch>`. A final-review claim names the integration
   branch, the branch-creation `Base:`, and the target branch the integration
   branch was cut from.
   A final-review claim may also record the review focus, only when the review
   is narrower than the branch-creation base. Put the block immediately after
   `Base: <sha>`:

   ```text
   Focus (judgement calls only):
   - superproject: <old>..<new>
   - <submodule path>: <old>..<new>
   ```

   `superproject` is reserved. Every other key is a path declared in
   `docs/agents/review.md`. No focus block means no narrowing: the review
   covers the whole review diff. The ticket body's Focus line names ticket
   references; only the claim's block carries ranges.
3. Re-read the ticket. If `resolved` has appeared, or an earlier claim names a
   different session, back off without removing the label.

Only the holder removes a live `claimed` label. **Resolution** posts the
evidence as a comment under `## Answer` for a wayfinder ticket (a chore
included) or `## Resolution` for an implementation ticket, adds `resolved`,
removes `claimed` and the triage label, and closes the issue. A rejected ticket
is closed with `wontfix` and no `resolved`. **Abandonment** removes only
`claimed` and leaves a comment saying what stopped. A claim whose work was
never taken up can be unclaimed; a stale claim is recovered only after reading
its `## Claim` comment and confirming the session is gone, then removing
`claimed` by hand. There is no timeout.

Who claims: wayfinder claims each decision ticket or chore it works;
`implement-plan` claims each implementation ticket before spawning its
implementer; `implement` claims the ticket it works; a session acting on
`/fog-bust`'s handoff delegates every agent ticket to `@general`, and that
delegate claims the ticket before working it; `diagnosing-bugs` claims a
referenced bug ticket. Never work a ticket another session has claimed.

## Tracker visibility across worktrees

`refs/bugs/*` is shared with linked worktrees, so `git bug bug` works inside a
spawned child and sees the same issues, labels, and status. Claiming is still
advisory (see Claiming work).

Two things do not cross a boundary:

- A **fresh clone** has no bugs and no identity. Inline the ticket's body in the
  spawn prompt whenever the child may run in a clone rather than a worktree.
- Nothing carries the identity. A child that must comment needs the bootstrap
  above.

Pass the ticket's short id and its `<effort>#NN` reference, not a path. In
OpenCode, a `subagent` child in a linked worktree inherits the tracker; the
write verbs (`new`, `label`, `comment`, `status`) also need the child's own
shell permission and an identity.

## Tracker writes are planning work

Using the issue tracker is planning work, not an implementation change. A Plan
session creates, labels, comments on, edits, claims, resolves, and closes issues
directly, without asking for permission. Issues are git refs (`refs/bugs/*`),
not working-tree files, so Plan's write-tool restriction covers repository files
only. Only pushing, wiping, or deleting the tracker asks first; the ask is a
prompt, not permission, and the danger rules below still forbid a wipe outright.

## Plan staging

Plan cannot write the repository, so when its edit tool is confined to the plan
directory it stages planning artifacts instead. This section is the single home
of that contract. The restriction covers repository files only: tracker writes
are planning work (see Tracker writes are planning work), so a Plan session
still writes the issue tracker directly.

- **Staging root**: `~/.opencode/plan/<effort-slug>/`, one directory per
  effort.
- **Two forms**: one glossary operation per file; one complete ADR per file.
  Nothing else is staged. No plan or spec is staged or landed. A legacy staged
  `spec.md` from an effort that predates plans is a historical draft read only
  by `code-review`'s legacy fallback. Research findings stay tracker comments,
  and prototype artifacts belong to the prototype resolver.
- **Effort slug**: take the existing `effort/<slug>` label when the effort
  already has issues; otherwise choose a new lowercase-hyphenated slug and use
  it for both the effort and the staging directory.
- **Collisions**: every collision gets a numeric suffix, `-2`, `-3`, …, and is
  never overwritten.

Every staged file begins with frontmatter naming its operation:

```yaml
---
artifact: glossary
operation: revise
target: <term or ADR id>
supersedes: <ADR id>  # optional
base: <hash>
---
```

`artifact` is `artifact: glossary` for a term and `artifact: adr` for an ADR.
`operation` is `add` or `revise`. `target` is the term or ADR id. `supersedes`
names the old ADR id when a new ADR replaces it, and is omitted otherwise.
`base` is the hash of the repository target as it was when the file was staged.
The body is the full replacement text; never a patch or a diff.

- **`add`** appends a term or copies a new ADR, and stops if the target already
  exists.
- **`revise`** replaces the named entry or file only after confirming the
  target still matches `base`. A mismatch stops the landing and reports a
  concurrent change.
- **`supersedes`** adds the new ADR and changes only the old ADR's status line,
  leaving the old body untouched.

**Landing acceptance** is a diff of each named target against the staged content
plus the existence of one commit. The commit is required because each
implementation ticket gets a fresh worktree; uncommitted changes do not cross
into it. Plan stages only with the write tool under the plan directory and never
commits.

The contract binds only when Plan's **write tool** is confined to the plan
directory by its `edit` permission; the denial begins `Cannot use write to
modify files outside the Plan directory`. Every other agent, including Build,
writes repository paths directly: it stages nothing and creates no landing
ticket. The landing-ticket template belongs to `to-tickets`.

## Wayfinding operations

Used by `@wayfinder`. The **map** is one issue; each **child ticket** is another
issue in the same effort.

- **Map**: the effort's `type/map` issue carries `effort/<slug>` and
  `type/map`, with no triage label —
  `git bug bug -l effort/<effort> -l type/map`. A new effort titles it
  `<slug> 01 — map`; an existing effort uses the next free number. Its body
  starts `Slug: map` and holds Destination, Notes, Decisions so far, Not yet
  specified, and Out of scope. Edit the body through the first comment's id.
- **Child ticket**: its own issue with `effort/<slug>`, exactly one of
  `type/research`, `type/prototype`, `type/grilling`, or `type/chore`, and a
  body whose first line is `Blocked by:` and which carries `Slug: <name>`,
  still open.
- **Triage mapping**: `ready-for-human` for a grilling or prototype ticket;
  `ready-for-agent` for research; either for a chore, depending on whether it
  is HITL or AFK. Closing removes the triage label; `wontfix` is the only
  triage label a closed ticket may keep, and only when it was rejected.
- **Frontier**: `node "<base directory for this skill>/../../scripts/tickets.mjs" <effort> --frontier`
  prints the takeable rows, lowest `NN` first: open, not the map, not carrying
  `claimed` or `resolved`, and blocked `-`; an absent blocker keeps its ticket
  off the frontier. The first row is the lowest `NN`. Read routine status with
  `tickets.mjs <effort>`; the JSON listing and `git bug bug show` stay for an
  exact label, ticket slug, body, or comment.
- **Reference**: in tracked prose and on the map, name a ticket by its title in
  bold followed by the effort-qualified reference in backticks, for example
  **<ticket title>** `<effort>#NN`. Never use a bare short id.
- **Claiming**: use the Claiming work handshake. A prototype claim whose work
  was never taken up — no `prototype/<slug>` branch — can be unclaimed.
- **Prototype branch**: a prototype ticket's artifact is the
  `prototype/<slug>` branch; the full prototype protocol lives in the
  `wayfinder` skill.
- **Resolution lifecycle**: resolve the ticket with the Claiming work lifecycle,
  then append a gist plus the effort-qualified reference to the map's Decisions
  so far. A rejected ticket is closed with `wontfix` and no `resolved`.
- **Research**: delegate to `@general`, because the exploration subagent cannot
  load the research skill. The prompt overrides the research skill's file
  output: investigate against primary sources, cite every claim, report the
  findings back, and write no file. The parent posts one cited comment under
  `## Answer` that doubles as the resolution comment, then resolves and closes.
  There is no findings file, branch, push, or pull request; a resolver never
  writes the tracker.

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external
pull requests as feature requests; `@triage` reads this flag.)_

git-bug has no pull-request surface: it tracks issues only. External PRs are
not part of the triage queue in this repo.

## Sync and danger

- `git bug wipe` deletes the entire tracker. Never run it.
- `git bug bug rm` removes the bug from this checkout only; on a bridged issue
  it leaves the remote copy. It is for local mistakes, not for resolving work.
- Do not push or pull the tracker unless the user explicitly asks. Bugs stay in
  this checkout and its linked worktrees; publishing the tracker would expose
  every ticket.
