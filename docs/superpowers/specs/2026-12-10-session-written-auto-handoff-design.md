# Session-written auto-handoff (fork of claude-auto-handoff)

Date: 2026-12-10 · Repo: `SamsSide/claude-auto-handoff` (fork of `alexknowshtml/claude-auto-handoff` at 0.8.7),
branch `feat/session-written-handoff`, checked out at `/home/samuel/dev/autoHandOff`.

## Intent

Sam wants Claude to keep working on one task for hours, including overnight, while each session's
context stays low. When a session reaches its context limit it should hand off on its own, a fresh
session should pick the work up straight away, and the chain should keep going until the task is
done or stuck. Today his `session-handoff` skill only warns (at 500k/600k on `opus[1m]`) and asks him
to hand off, then he pastes a resume line into a fresh session by hand.

Upstream already automates the mechanics inside one interactive session: at a threshold it writes a
brief, runs `/clear`, and seeds the fresh session with a pointer to the brief. The fork keeps that
mechanism and replaces the brief: **the working session writes the handoff itself with Sam's
handoff skill**, so the file has real git facts and his template.

## Goals

- Every session (no opt-in) hands off automatically at **300k** context tokens: the session writes
  the handoff file with the project's handoff skill, the mod runs `/clear`, and seeds
  `Use <skill> to resume from <path>`. The fresh session carries on with no input from Sam.
- **No cap** on handoffs in a row. The chain stops when the work is done, when it is blocked on Sam,
  or when handoffs stop making progress (guard below).
- **Attended by default.** Sessions ask Sam questions as usual (`AskUserQuestion`). Only when Sam
  says he is going overnight / away does the session act unattended (makes the `(Recommended)` call
  and records it as a ruling). Overnight mode carries across handoffs until Sam ends it.
- **Background subagents keep running** across a handoff unless Sam explicitly asks to stop them;
  the next session picks up their results.
- Works with every handoff skill Sam has: the global `session-handoff`, `fs25-session-handoff`, and
  project-local ones (`stitch-handoff`, `furrow-handoff`, `durhack-handoff`, ...).
- Remote Control / phone keep working: it is one interactive process throughout.

## Non-goals

- Haiku-written briefs, the Tailscale viewer server and pages, the status-line link script. Dropped
  from the fork (handoff files are Markdown in the project; Sam opens them directly).
- Changing what a handoff file contains beyond the additions below.
- Replacing Sam's existing context hook (`AITools/skills/session-handoff/hooks/context-check.sh`):
  it stays as the safety net if the mod is off or fails.

## Anti-goals (a failure even if it "works")

- A handoff that loses work: uncommitted changes, a running agent's result, or a decision Sam made.
- A chain that spins: handing off again and again without doing anything (burns tokens overnight).
- An unattended session that waits forever on a question nobody will answer, or an attended session
  that decides something Sam wanted to decide.
- Killing background agents as a side effect of the handoff.
- Any AI attribution in commits made during a chain (Sam's global rule).

## Constraints

- Claude Code 2.1.345 with mods (function-hook plugins). The mod API is the one upstream uses:
  `turn.complete`, `turn.step`, `tool.call`, `session.compact`, `prompt.submit`,
  `classic.SessionStart`, `ui.render`, `$.command.run({command:'clear'})`, `$.prompt.submit`,
  `$.session.usage/messages/id`, `$.store`, `$.ui.toast`. Module variables survive `/clear`;
  `$.state` does not.
- Sam's settings: `model: opus[1m]`, `autoCompactEnabled: false`, `permissions.defaultMode: auto`,
  Remote Control on at startup.
- Skill sources: global `session-handoff` lives in `~/dev/AITools/skills/session-handoff` (symlinked
  into `~/.claude/skills`); `fs25-session-handoff` in `~/dev/FarmingSimulator/skills/skills/`.
  Skill edits are additive and only fire on the new message, so a session without the mod behaves
  exactly as before.
- Sam's git rules: feature branches, his identity only, no AI trailers.

## Approaches

1. **Forked mod + session-written handoff (chosen).** The mod detects the threshold and asks the
   session to write its handoff through the handoff skill; when the session reports the file, the
   mod runs `/clear` and seeds the resume line. One interactive process; subagents can carry over;
   best handoff quality (the session knows what it was doing and runs `handoff.py facts`). Costs one
   extra turn of context near the threshold, which is cheap at 300k of a 1M window.
2. **`claude -p` relay loop** (what `fs25-session-handoff` overnight does today). No mods needed, but
   headless: Sam can't watch or steer, Remote Control is lost, and print mode stops background agents
   ~10 min after the turn ends. Rejected.
3. **Hooks only.** A hook cannot run `/clear`, so it collapses into approach 2. Rejected.

Also considered for the writer: Haiku (upstream) or session-with-Haiku-fallback. Sam chose
session-only.

## Design

### 1. The mod (this repo)

**Trigger.** Threshold default **300000**, `/config` row `threshold`, env `AUTO_HANDOFF_TOKENS`
overrides (as upstream). Keep upstream's measurement (`turn.complete`, `turn.step` projection with
`unmeasured`, `session.compact` catch) and the `MIN_HEADROOM` (40k) floor for seeded sessions.
Kill switches `AUTO_HANDOFF_DISABLE` / `DISABLE_AUTO_COMPACT` stay.

**Asking for the handoff (state: `requested`).** Past the threshold the mod does *not* deny tool
calls (the session needs Bash/Read/Write to write the handoff and finish its step). Instead:

- The first tool result past the threshold gets the request appended to its text (via `tool.call`'s
  result). If no tool result comes, `turn.complete` submits it as a plugin-origin prompt.
- Request text (the protocol; exact wording is the builder's, content is not):
  `[auto-handoff] AUTO HANDOFF: context is at <N>k (threshold <T>k). Finish only the step in flight
  — do not start anything new and do not stop or wait on running background agents. Then write a
  session handoff using this project's handoff skill (run `python3 ~/.claude/skills/session-handoff/scripts/handoff.py detect`
  to find it; use `session-handoff` if it names none), in auto mode: no AskUserQuestion about the
  handoff, no resume line. List running background agents in the handoff. End your turn with exactly
  one line: `AUTO-HANDOFF-READY: <skill name> <absolute path of the handoff file>`.`
- Re-nudge: if a turn ends in `requested` without the sentinel, submit the request again (plugin
  prompt). After **3** requests without a sentinel, or once context passes **threshold + 150k**,
  give up for this session: sticky panel "handoff failed: the session did not write a handoff",
  toast, log. The existing context-check hook (500k/600k) then takes over as before.

**Clear and seed.** At `turn.complete`, if the last assistant message contains
`AUTO-HANDOFF-READY: <skill> <path>` and `<path>` exists and is non-empty: run `/clear`; on the
`clear` SessionStart, submit the seed as a plugin prompt:
`[auto-handoff] ↪ Handoff from session <short id>. Use <skill> to resume from <path>`
(the resume line Sam's skills already understand). The mod reads the handoff's `**Mode:**` line:
if it starts with `overnight`, append ` Overnight mode.` (the marker `fs25-session-handoff` uses for
relayed successors); if it starts with `unattended`, append ` Unattended mode.` (the marker Furrow and
StitchTracker's handoff skills use, with their `UNATTENDED` file). Anything else: nothing appended.
That line is all the mod reads from the file.

**Print mode.** The mod does nothing in non-interactive (`claude -p`) sessions: those are existing
relay successors (Furrow, StitchTracker, fs25's 800k fallback) that own their own chain, and `/clear`
has no meaning there. The builder finds the reliable signal (`$.session.info()`, surfaces, or an env
var) and logs `skip print-mode`.

A malformed sentinel or a missing file counts as "no sentinel" (re-nudge, saying what was wrong).

**If Sam types while a handoff is requested.** His prompt is answered normally; the request stays
pending and is re-appended at the next tool result / turn end. If Sam's prompt arrives after the
sentinel but before `/clear`, upstream's handling stands (builder confirms it doesn't lose the
prompt; if it would, defer `/clear` and re-check at the next turn end).

**Stop conditions (no cap).**
- *Done or blocked:* the session handles this itself. A resumed session whose handoff says the work
  is done, or whose `## Next` needs Sam, reports and ends its turn without working; it never reaches
  the threshold again, so the chain stops naturally.
- *No-progress guard:* progress is measured in git, so work done by subagents counts. When a
  session starts (seeded or first measured) the mod records `git rev-parse HEAD` and a hash of
  `git status --porcelain` for the session's cwd (`$.process.run`). At the moment it sends the
  handoff request it records them again: if HEAD moved or the status hash changed (excluding paths
  matching `ignoreFiles` and anything under a `handoffs/` directory), the session made progress.
  Commits made after the request (fs25's WIP commit, DurHack's handoff-file commit) don't count
  because they come after the snapshot. Outside git, fall back to upstream's `extractFacts`
  (main-thread Edit/Write/NotebookEdit and landed commits). After **2 consecutive
  seeded sessions with no progress** and no prompt from Sam in between, the mod pauses: no further
  request for this session, sticky panel "auto-handoff paused: two handoffs made no progress", toast,
  log. A prompt from Sam resets the counter (as upstream's `unattended`).
- Remove `maxConsecutiveHandoffs` (the cap) from config and code.

**UI.** Keep the panel above the prompt (spinner steps: `handoff requested` → `handoff written` →
`clearing` → `starting the fresh session` → `✓ handed off · 312k → 38k · open handoff`). The link
opens the handoff file (`file://`). Keep the seed-row linkify for the file path. Keep toasts for
off-band surfaces.

**Removed.** `brief.ts` Haiku path (`briefPrompt`, `isValidBrief`, `markUnverifiedFigures`,
`assembleBrief`), `viewer.ts`, `server.ts`, `templates.ts`, `templates/`, `statusline/`, the
`briefTemplate`/`instructionsTemplate`/`viewer` config rows. Keep `extractFacts` (progress guard)
and the log at `~/.claude/state/auto-handoff/auto-handoff.log`.

**Manifest/README.** `plugin.json` name stays `auto-handoff`, version `0.9.0`, author/repo updated to
the fork with upstream credited in the README. README rewritten for this behaviour.

**Tests.** Rework `tests/auto-handoff.test.tsx` for: request appended past threshold; plugin-prompt
fallback at turn end; sentinel parsed → `/clear` → seed text (with and without overnight); bad
sentinel/missing file → re-nudge; give-up after 3 / threshold+150k; no-progress pause after 2 and
reset on a user prompt; no tool denials; subagent (`agentId`) turns ignored. Drop viewer tests.
Gate: `claude plugin validate . && claude plugin test .`.

### 2. Background agents across a handoff

Requirement: running background agents are left alone; the fresh session picks them up.

- The request text tells the session not to stop or wait on them.
- Handoff files gain a section (all handoff skills via the protocol, and in the templates below):
  `## Background agents` — per running agent: id/name, what it was asked, its output file path if
  known, and what to do with its result; or "none".
- Resume step (skills): for each listed agent, check whether its notification has arrived; if not,
  read its output file; carry on with other work meanwhile, never block a turn just waiting.
- **Spike first (before building §1):** confirm in a throwaway session with the forked mod loaded
  that (a) a background agent keeps running through `/clear`, (b) where its completion notification
  lands (new session or nowhere), (c) whether `SendMessage`/agent ids still resolve after `/clear`.
  The resume step above is written to work in the worst case (notification lost): the output file.
  If (a) is false — `/clear` kills them — stop and bring it back to Sam: the design then needs the
  mod to delay `/clear` until agents finish, which he did not ask for.
- If Sam explicitly asks to stop agents on handoff, the session does so before writing the file
  (no mod setting).

### 3. Global `session-handoff` skill (`~/dev/AITools/skills/session-handoff`)

Additive edits to `SKILL.md` and `references/handoff-template.md`:

- **New section "AUTO HANDOFF (from the auto-handoff mod)":** when the `[auto-handoff] AUTO HANDOFF`
  request arrives: still run `detect` first (a project's own skill wins); finish the step in flight;
  don't ask about the handoff; don't touch running agents; write the handoff exactly as *Write the
  handoff* (facts, no commit, path, template); skip *The resume line*; end the turn with the
  sentinel line. Red-flag row: "I'll ask whether to hand off" → the mod already decided.
- **Template additions:** `**Mode:** attended | overnight` line under the header (overnight adds the
  user's instruction line: what was asked, allowed, forbidden); `## Background agents` section.
- **Resume additions:** handle `## Background agents` (as §2). If the handoff's Mode is overnight or
  the prompt ends "Overnight mode.", follow *Overnight mode*. If the work is done or `## Next` step 1
  needs the user: three-line status, then stop (attended: ask via `AskUserQuestion`; overnight:
  record it, notify, stop).
- **New section "Overnight mode"** (global equivalent of fs25's, lighter):
  - *Start:* only when Sam says he's going to bed / away / "overnight" / "work on your own". The
    session records his instruction (what to work on, what's allowed/forbidden) and writes `Mode:
    overnight` into every handoff from then on.
  - *Rule, don't ask:* no `AskUserQuestion`; take the `(Recommended)` option and record it under the
    handoff's `## Decisions` as `Ruled overnight: <decision> — <why> — <cost if wrong>`. A question
    only Sam can settle (approvals, logins, merges, destructive steps, anything his instruction
    forbids) is not ruled: it goes under `## Waiting on the user`, gets one `PushNotification`, and
    the session moves to other work or stops.
  - *Git:* commit finished work on the current feature branch with his identity, no AI trailers;
    never push, merge, or touch the default branch unless his instruction said so.
  - *End:* work done or nothing left that isn't waiting on Sam → write
    `docs/handoffs/morning-<YYYY-MM-DD>.md` (what got done with shas, rulings, waiting on Sam, not
    done and why, handoffs used), send one `PushNotification` naming it, stop. Sam saying he's back
    ends overnight mode (next handoff writes `Mode: attended`).
  - Notifications only for: waiting on Sam, blocked, finished. Never per handoff or per task.

### 3b. Project-local handoff skills

`furrow-handoff`, `stitch-handoff`, `durhack-handoff` and any others are **not edited**. They're
reached through the request text, which carries the whole protocol (finish the step, write the
handoff your skill's way, list background agents, no resume line, end with the sentinel). Their
`**Mode:** unattended` is carried forward by the mod's `Unattended mode.` marker (§1). Any commit or
push a project skill makes as part of writing its handoff is that skill's existing behaviour and is
left alone.

### 4. `fs25-session-handoff` (`~/dev/FarmingSimulator/skills/skills/fs25-session-handoff`)

Additive: an "AUTO HANDOFF" section that maps the mod's request onto its existing *Write the
handoff* (commit WIP, facts, path, template, ledger line) and replaces *Relay* when the request came
from the mod: no `handoff.sh relay`, no `claude -p`; end with the sentinel
(`AUTO-HANDOFF-READY: fs25-session-handoff <path>`). The mod's seed adds "Overnight mode." when the
handoff's Mode line says so, which the existing successor logic already recognises (marker relay
count: each mod handoff appends a `relay <n>` line as today; the `relays=` limit still applies in
fs25 overnight). **Sam's decision:** mod handoffs do **not** count against `relays=`. The skill
appends a log line `handoff <n> <file> <time> (auto-handoff)` to the marker (by hand or a tiny
`handoff.sh` subcommand, builder's choice) so the morning report can list them, but `handoff.sh
relay`'s limit check only counts its own `relay` lines. The chain stops on done / blocked / the mod's
no-progress guard, as everywhere else. Its template gets `## Background agents`. Its 800k thresholds are untouched; the
mod's 300k comes first.

### 5. Install

- `~/.claude/settings.json` `env`: `"CLAUDE_CODE_PLUGIN_DIRS": "/home/samuel/dev/autoHandOff"`
  (merge with any existing value). Threshold stays at the 300k default unless Sam sets it in `/config`.
- The global context-check hook stays installed, unchanged (safety net).
- Skill changes: `~/.claude/skills/session-handoff` and `fs25-session-handoff` are symlinks into the
  working trees of `~/dev/AITools` (on `main`, unrelated uncommitted changes) and
  `~/dev/FarmingSimulator/skills` (on `feat/fs25-integration`, many uncommitted edits). Per Sam: edit
  on a `feat/auto-handoff` branch in a **separate git worktree** per repo, so his in-progress work is
  untouched; they go live when merged into the branch each live checkout has (AITools `main`,
  FarmingSimulator `feat/fs25-integration`) at the end. Ask Sam before that merge (it lands in a live
  checkout with uncommitted work; a merge that would touch those files stops and asks).

## Decided by Sam (2026-12-10)

- Writer: the session via his handoff skill (not Haiku, no Haiku fallback).
- Threshold: 300k.
- Always on; unattended behaviour only after he says overnight; otherwise ask as normal.
- No cap; stop on done / blocked / no progress.
- Background agents keep running across handoffs unless he says otherwise.
- Approach: forked mod (not a `claude -p` loop).
- Skill edits: worktree branches, merged into the live checkouts at the end.
- FS25 overnight: mod handoffs don't count against `relays=`.

## My calls (Sam to check)

- Re-nudge up to 3 times or threshold + 150k, then give up and leave it to the old hook.
- No-progress = git HEAD and working tree unchanged between session start and the handoff request
  (subagent work counts; handoff-time commits don't); pause after 2 such handoffs in a row.
- Project-local handoff skills aren't edited; the mod carries `unattended` as well as `overnight`.
- The mod stays out of `claude -p` sessions.
- Overnight git default: commit on the feature branch, never push unless told.
- Drop the Haiku brief, viewer server and status-line link entirely.
- A question pending when the handoff fires goes into the handoff and is re-asked by the new session.

## Left to the builder

Exact wording of the request/seed/panel text; how the sentinel is matched (anchor to a line);
code structure inside `hooks/`; test fixtures; README prose; how the spike is run (keep it throwaway).
