# Session-written auto-handoff Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fork `claude-auto-handoff` so that at 300k context the working session writes its own handoff with Sam's handoff skill, then the mod runs `/clear` and seeds `Use <skill> to resume from <path>`, chaining with no cap until done, blocked, or no progress.

**Architecture:** One Claude Code mod (function-hook plugin, `hooks/register.tsx`) drives a per-session state machine: `idle → requested → clearing → seeded`. The request reaches the model as `context` on a tool result (or a plugin prompt at turn end); the session answers with a sentinel line; pure helpers in `hooks/protocol.ts` and `hooks/progress.ts` hold the text, parsing and git-progress logic. Two handoff skills get additive "AUTO HANDOFF" sections, edited in git worktrees.

**Tech Stack:** TypeScript/TSX mod for Claude Code 2.1.345 (`claude plugin validate`, `claude plugin test` under bun), Markdown skills, bash, git, tmux (live checks).

**Spec:** `docs/superpowers/specs/2026-12-10-session-written-auto-handoff-design.md` (read it first; this plan argues from it).

## Global Constraints

- Threshold default **300000**; `/config` row `threshold`; env `AUTO_HANDOFF_TOKENS` overrides; seeded sessions keep `MIN_HEADROOM` = 40000 above their floor.
- Re-nudge limit **3** requests per session; give up past **threshold + 150000**.
- No-progress pause after **2** consecutive seeded sessions with no progress; any prompt with origin `composer` or `bridge` resets it.
- No cap on handoffs: remove `maxConsecutiveHandoffs` entirely.
- The mod never denies a tool call and never stops a turn.
- Sentinel line, exactly: `AUTO-HANDOFF-READY: <skill name> <absolute path>`.
- Seed text: `[auto-handoff] ↪ Handoff from session <first 8 of old id>. Use <skill> to resume from <path>` + ` Overnight mode.` | ` Unattended mode.` | nothing.
- Kill switches stay: `AUTO_HANDOFF_DISABLE`, `DISABLE_AUTO_COMPACT`. Print mode (`(await $.session.surfaces()).length === 0`) = mod inactive.
- Subagent events (`e.agentId` set) are ignored everywhere.
- Log file stays `~/.claude/state/auto-handoff/auto-handoff.log`.
- Git: work on `feat/session-written-handoff` (this repo) and `feat/auto-handoff` (skill repos, in worktrees). Commits as Sam's configured identity, **no `Co-Authored-By`, no session links, no "Generated with" lines**.
- Skill edits are additive: a session that never sees an AUTO HANDOFF request or the word overnight behaves exactly as before.
- Mod API reference: `/tmp/claude-1000/bundled-skills/2.1.345/*/plugin-authoring/types/claude-code.d.ts` (or, once loaded with `--plugin-dir`, `.claude-plugin/types/claude-code/index.d.ts`). Grep it for `'tool.call'`, `ToolCallResult` (`context` field), `TurnCompleteInput` (`answer`, `reason`), `surfaces:`.

## Review Focus

1. **Sam interrupts a turn (Esc) while a request is pending** — `turn.complete` with `reason: 'aborted'` must not count as a failed attempt or submit a re-nudge; the request waits for the next turn. Test in Task 3.
2. **The sentinel is quoted, not emitted** — e.g. the session explains the protocol and writes `` `AUTO-HANDOFF-READY: <skill> <path>` `` mid-paragraph; only a line that *is* the sentinel (whole line, absolute existing path) counts. Test in Task 2 (`parseSentinel`) and Task 4 (missing file → re-nudge naming the problem).
3. **Sam types a real prompt while `requested`** — it's answered normally, the request is re-delivered afterwards, and the no-progress counter resets. Test in Task 3.
4. **Not a git repo, or git missing** — progress falls back to main-thread edits/commits (`extractFacts`); no crash, no pause on a session that edited files. Test in Task 5.
5. **Mod hot-reload mid-chain** — module variables reset; the `fired:<session>` and `lineage`/`floor` store keys must keep a seeded session from being treated as fresh or re-requesting instantly. Test in Task 4 (store seeded `fired:` value → no second request).

---

### Task 1: Spike — background agents across `/clear` (throwaway, decision gate)

**Files:**
- Create: `docs/superpowers/spikes/2026-12-10-agents-across-clear.md` (findings only; no code kept)

**Interfaces:** Produces: a yes/no on each of (a) a background agent keeps running through `/clear`, (b) its completion notification arrives in the new session, (c) its output file is still readable afterwards.

- [ ] **Step 1: Run an interactive session in tmux** in a scratch dir:
  `tmux new-session -d -s spike -x 200 -y 50 'cd /tmp/claude-1000/spike && claude --model sonnet'` (make the dir first; `git init` it).
- [ ] **Step 2: Start a background agent** — `tmux send-keys -t spike 'Launch one background general-purpose agent (run_in_background) whose task is: run sleep 120 in Bash, then reply DONE-SPIKE. Tell me its output file path, then end your turn.' Enter`; wait ~30 s; `tmux capture-pane -pt spike -S -200` and note the output-file path.
- [ ] **Step 3: Clear** — `tmux send-keys -t spike '/clear' Enter`; then send `Say hello and end your turn.`; wait 150 s.
- [ ] **Step 4: Observe** — capture the pane: did a task notification for the agent arrive in the new session? `ls -la <output file>` and `grep -c DONE-SPIKE <output file>`: did the agent finish? `ps aux | grep -c "sleep 120"` during the wait: was it still running after `/clear`?
- [ ] **Step 5: Write findings** to the spike doc: (a)/(b)/(c) each yes/no with the evidence lines. Kill the tmux session (`tmux kill-session -t spike`).
- [ ] **Step 6: Gate.** If (a) is **no** (`/clear` kills background agents): stop and report to Sam — the spec says the design then needs a "delay `/clear` until agents finish" decision he hasn't made. If (b) is no but (c) yes: continue; the skill resume steps (Tasks 7–8) already rely on the output file. Commit the spike doc: `git add docs/superpowers/spikes && git commit -m "docs: spike on background agents across /clear"`.

### Task 2: Strip the Haiku brief and viewer; add the pure protocol helpers

**Files:**
- Delete: `hooks/viewer.ts`, `hooks/server.ts`, `hooks/templates.ts`, `templates/`, `statusline/`, `tests/viewer.test.ts`, `docs/demo.gif`, `docs/demo.mp4`
- Modify: `hooks/brief.ts` (keep only `Facts` as `{ filesModified, commits }`, `userText`, `extractFacts`; delete the rest), `hooks/config.ts`, `.claude-plugin/plugin.json`
- Create: `hooks/protocol.ts`, `tests/protocol.test.ts`
- Modify: `tests/seed-row.test.tsx` (seed text now `... resume from <path>`)

**Interfaces:**
- Produces (`hooks/config.ts`): `type Config = { threshold: number; ignoreFiles?: RegExp }`; `DEFAULTS = { threshold: 300_000 }`; `MIN_HEADROOM = 40_000`; `MAX_REQUESTS = 3`; `GIVE_UP_MARGIN = 150_000`; `NO_PROGRESS_LIMIT = 2`; `BRIEF_DIR` (unchanged, used for the log); `SEED_PREFIX = '[auto-handoff] ↪ Handoff from session'`; `k`, `short`, `parseConfig(options)`; `linkify(text)` now links the `/…\.md` path after `resume from `.
- Produces (`hooks/protocol.ts`):
  - `SENTINEL = 'AUTO-HANDOFF-READY:'`
  - `requestText(o: { tokens: number; threshold: number; attempt: number; problem?: string }): string` — starts with `[auto-handoff] AUTO HANDOFF:`; carries the spec §1 request content (finish only the step in flight; don't stop/wait on background agents; run `python3 ~/.claude/skills/session-handoff/scripts/handoff.py detect` to find the skill, `session-handoff` if none; auto mode: no AskUserQuestion about the handoff, no resume line; list running background agents; end the turn with exactly one sentinel line). `attempt > 1` adds `This is request <attempt> of 3.` and, with `problem`, `The last reply's sentinel was not usable: <problem>.`
  - `parseSentinel(answer: string): { skill: string; path: string } | { error: string } | undefined` — the **last** line that, trimmed, starts with `SENTINEL`; `undefined` if none; must match `^AUTO-HANDOFF-READY: ([\w.:-]+) (/\S+)$` else `{ error }` describing why (e.g. `path is not absolute`).
  - `modeMarker(handoff: string): '' | ' Overnight mode.' | ' Unattended mode.'` — from the first line containing `**Mode:**`, value lower-cased, `startsWith('overnight')` / `startsWith('unattended')`.
  - `seedText(o: { oldSession: string; skill: string; path: string; marker: string }): string` — `${SEED_PREFIX} ${short(oldSession)}. Use ${skill} to resume from ${path}${marker}`.
- `plugin.json`: version `0.9.0`, description updated, `author` Sam's GitHub (`SamsSide`, `https://github.com/SamsSide`), `repository` `https://github.com/SamsSide/claude-auto-handoff`, `userConfig` only `threshold` (default 300000, description per spec) and `ignoreFiles`.

- [ ] **Step 1: Write the failing tests** in `tests/protocol.test.ts` (import from `claude-code/testing` like the existing tests):
  - `parseSentinel finds the last sentinel line`: `'done.\nAUTO-HANDOFF-READY: session-handoff /p/docs/handoffs/a.md'` → `{ skill: 'session-handoff', path: '/p/docs/handoffs/a.md' }`; two sentinel lines → the second.
  - `parseSentinel ignores a quoted sentinel mid-line`: ``'end with `AUTO-HANDOFF-READY: <skill> <path>` please'`` → `undefined`.
  - `parseSentinel reports a relative path`: `'AUTO-HANDOFF-READY: s docs/a.md'` → object with `error` containing `absolute`.
  - `modeMarker`: `'**Mode:** overnight — build the parser'` → `' Overnight mode.'`; `'**Mode:** unattended (relay 2 of 6)'` → `' Unattended mode.'`; `'**Mode:** attended'` and no Mode line → `''`.
  - `seedText`: `seedText({ oldSession: 'abcdef1234', skill: 'fs25-session-handoff', path: '/r/.claude/handoffs/x.md', marker: ' Overnight mode.' })` === `'[auto-handoff] ↪ Handoff from session abcdef12. Use fs25-session-handoff to resume from /r/.claude/handoffs/x.md Overnight mode.'`
  - `requestText`: contains `AUTO HANDOFF`, `312k`, `300k`, `handoff.py detect`, `AUTO-HANDOFF-READY:`, `background agents`; with `{ attempt: 2, problem: 'file not found' }` contains `request 2 of 3` and `file not found`.
  - `parseConfig`: `{}` → threshold `300000`; `{ threshold: -5 }` → `300000`; no `maxUnattended` key on the result.
- [ ] **Step 2: Run** `claude plugin test .` — Expected: the new tests FAIL (`protocol.ts` missing).
- [ ] **Step 3: Implement** `hooks/protocol.ts`, trim `config.ts`, `brief.ts`, `plugin.json`, delete the listed files. In `register.tsx` remove imports/uses of the deleted modules and the Haiku call so it compiles; the old handoff body can be stubbed to a log line until Task 3. Delete tests in `tests/auto-handoff.test.tsx` that cover removed features (Haiku brief, templates, viewer, sh/Windows server launch, `maxConsecutiveHandoffs`, tool gate refusals, turn.step stopping, auto-compact replacement); keep the `extractFacts` describe block minus brief-validation tests.
- [ ] **Step 4: Run** `claude plugin validate . && claude plugin test .` — Expected: validate clean; protocol and remaining tests PASS.
- [ ] **Step 5: Commit** — `git add -A && git commit -m "refactor: drop Haiku brief and viewer; add handoff protocol helpers"`

### Task 3: Request the handoff (state `requested`, delivery, re-nudge, give-up)

**Files:**
- Modify: `hooks/register.tsx`
- Modify: `tests/auto-handoff.test.tsx` (engine fake: `turn.complete` input gains `answer`; `tool.call` returns `{ result, text, context? }`; drop `model.complete`)

**Interfaces:**
- Consumes: `requestText`, `MAX_REQUESTS`, `GIVE_UP_MARGIN`, `thresholdFor` (kept from upstream).
- Produces: module state `phase: Map<sessionId, { state: 'requested'; attempts: number; delivered: boolean }>` mirrored to store key `fired:<session>` = `requested:<attempts>` | `clearing` | `seeded:<newId>` | `gave-up` | `paused-no-progress` | `skipped-<reason>`. Helper `startRequest($, sessionId, tokens, threshold, via): Promise<boolean>` (returns false when kill switch, print mode, already fired or paused). Panel lines via existing `showPanel`.

Behaviour (spec §1): past threshold and idle → `startRequest`. In `tool.call` (main thread only): after `next(e)`, if the session is `requested` and not yet `delivered`, return `{ ...r, context: [...(r.context ?? []), requestText(...)] }` and mark delivered. In `turn.complete` (main thread only): if `requested` and the answer has no usable sentinel (Task 4 handles a usable one): if `e.reason === 'aborted'` do nothing; else if `attempts >= MAX_REQUESTS` or tokens `>= threshold + GIVE_UP_MARGIN` → give up (store `gave-up`, sticky fail panel "the session did not write a handoff", toast, log); else `attempts++` and `$.prompt.submit({ text: requestText({ ..., attempt, problem }) })`. If a turn ends with the session past threshold and no request yet (idle), start one and submit it as a prompt (attempt 1). Remove the `turn.step` stop branch and the `session.compact` hook; keep `turn.step`'s floor/unmeasured bookkeeping.

- [ ] **Step 1: Write the failing tests:**
  - `below the threshold nothing is requested` (tokens 250_000 → no `context` on tool results, no prompts).
  - `past the threshold the next tool result carries the request, once`: tokens 310_000, run two `$.tool.call`s → first result's `context` has one string containing `AUTO HANDOFF`; second has none; `calls.ran === 2` (nothing denied).
  - `a turn that ends past the threshold with no tool call submits the request as a prompt`: tokens 310_000, `$.turn.complete({ ...TURN, answer: 'ok' })` → `calls.seeded` has one text starting `[auto-handoff] AUTO HANDOFF:`.
  - `no sentinel at turn end: re-nudge, then give up after 3`: three turn completes without sentinel → prompts for attempts 2 and 3; the fourth turn complete → no new prompt, store `fired:old-session` === `'gave-up'`, band text contains `did not write a handoff`.
  - `give up once context passes threshold + 150k`: tokens 460_000 at the second turn end → `gave-up`, no prompt.
  - `an interrupted turn neither re-nudges nor counts` (Review Focus 1): `reason: 'aborted'` → no prompt; store still `requested:1`.
  - `a prompt from Sam while requested is answered and the request redelivered` (Review Focus 3): `$.prompt.submit({ text: 'what about X?', origin: { kind: 'composer' } })` passes through unchanged; the next tool result carries the request again.
  - `AUTO_HANDOFF_TOKENS and the threshold field still set the line` (adapt the two upstream tests to 300k-scale numbers).
  - `kill switches and print mode: nothing requested`: env `AUTO_HANDOFF_DISABLE=1`, `DISABLE_AUTO_COMPACT=1`, and `surfaces: []` → no context, no prompt; log line contains `skip`.
  - `subagent tool calls and turns are ignored`: events with `agentId` set → no context, no prompt.
- [ ] **Step 2: Run** `claude plugin test .` — Expected: these FAIL.
- [ ] **Step 3: Implement** in `hooks/register.tsx` per the behaviour above. Add `surfaces: []` support to the test engine fake (it already has `opts.surfaces`).
- [ ] **Step 4: Run** `claude plugin validate . && claude plugin test .` — Expected: PASS.
- [ ] **Step 5: Commit** — `git commit -am "feat: request a session-written handoff past the threshold"`

### Task 4: Sentinel → `/clear` → seed

**Files:**
- Modify: `hooks/register.tsx`, `tests/auto-handoff.test.tsx`, `tests/seed-row.test.tsx`

**Interfaces:**
- Consumes: `parseSentinel`, `modeMarker`, `seedText`, `linkify`; Task 3's phase/store keys.
- Produces: `pending: { oldSession; skill; path; tokens; marker }` (module variable, survives `/clear`); on the `clear` `classic.SessionStart`: `seededSession`, `floor = undefined`, store `lineage:<new>` (keep upstream's `{ from, chain, depth }`), store `fired:<old>` = `seeded:<new>`; panel ends `handed off · <old k> → <floor k>` with `link: 'file://' + path`.

Behaviour: at main-thread `turn.complete` while `requested`, `parseSentinel(e.answer)`: `{skill,path}` and `$.fs.read(path)` returns non-empty text → `pending`, store `clearing`, `$.command.run({ command: 'clear' })` (on rejection: sticky fail panel, log, phase back to `requested` so the next turn re-nudges). `{error}` or unreadable/empty file → treat as no sentinel with `problem` = the error / `handoff file not found: <path>`. A sentinel while **not** requested is ignored.

- [ ] **Step 1: Write the failing tests:**
  - `sentinel with an existing file: clear, then seed the resume line`: files `{ '/home/test/proj/docs/handoffs/main-x.md': '# Session handoff\n**Mode:** attended\n' }`; tokens 310_000; tool call (request delivered); `turn.complete({ answer: 'Written.\nAUTO-HANDOFF-READY: session-handoff /home/test/proj/docs/handoffs/main-x.md' })`; fire `classic.SessionStart({ source: 'clear' })` → `calls.cleared === 1`; `calls.seeded.at(-1) === '[auto-handoff] ↪ Handoff from session old-sess. Use session-handoff to resume from /home/test/proj/docs/handoffs/main-x.md'`.
  - `overnight and unattended handoffs carry their marker`: Mode `overnight …` → seed ends ` Overnight mode.`; Mode `unattended (relay 1 of 6)` → ` Unattended mode.`.
  - `a sentinel naming a missing file re-nudges with the reason`: no file → no clear; next prompt contains `handoff file not found`.
  - `a sentinel before any request is ignored`: tokens 100_000, answer contains a valid sentinel → no clear.
  - `a hot-reloaded seeded session is not requested again at once` (Review Focus 5): store `{ 'fired:old-session': 'seeded:new-1', 'lineage:new-1': {...} }`, session id `new-1`, floor via first `turn.step` usage at 40_000, tokens 60_000 → no request.
  - `the seeded session gets 40k headroom above its floor` (adapt upstream test: floor 290_000 → effective line 330_000; 320_000 → no request; 335_000 → request).
  - `the panel walks requested → written → clearing → handed off, then collapses` (adapt upstream panel test; band text includes `handed off · 310k → 40k` and `open`).
  - `seed-row`: the seed row renders the `.md` path as a `file://` Markdown link (update `tests/seed-row.test.tsx`).
- [ ] **Step 2: Run** `claude plugin test .` — Expected: FAIL.
- [ ] **Step 3: Implement** in `hooks/register.tsx`.
- [ ] **Step 4: Run** `claude plugin validate . && claude plugin test .` — Expected: PASS.
- [ ] **Step 5: Commit** — `git commit -am "feat: clear and seed the resume line once the session reports its handoff"`

### Task 5: No-progress guard (git fingerprint)

**Files:**
- Create: `hooks/progress.ts`, `tests/progress.test.ts`
- Modify: `hooks/register.tsx`, `tests/auto-handoff.test.tsx` (engine fake answers `git` argv from `opts.git: { head, diff, status } | 'none'`, mutable through `calls.git`)

**Interfaces:**
- Produces (`hooks/progress.ts`, engine-free):
  - `isHandoffPath(path: string): boolean` — true when any path segment is `handoffs`.
  - `filterStatus(porcelain: string, ignore?: RegExp): string` — drops lines whose path (after the 3-char status prefix; for renames the part after ` -> `) is a handoff path or matches `ignore`; keeps order.
  - `filterDiff(diff: string, ignore?: RegExp): string` — drops whole `diff --git a/<p> b/<p>` blocks for those paths.
  - `fingerprint(head: string, diff: string, porcelain: string, ignore?: RegExp): string` — `head + ':' + fnv1a32(filterDiff(diff) + '\0' + filterStatus(porcelain))` as hex.
- Produces (`register.tsx`): `snapshot($): Promise<string | undefined>` — runs `git rev-parse HEAD`, `git diff HEAD --no-ext-diff`, `git status --porcelain --untracked-files=all` with `{ cwd: await $.session.cwd() }`; `undefined` if any exits non-zero or throws. Stored as `start:<session>` at the first measured turn of a user-started session and at the `clear` SessionStart for a seeded one. Module counter `noProgress` (reset to 0 on a `prompt.submit` whose origin kind is `composer` or `bridge`).

Behaviour: in `startRequest`, for a **seeded** session only: `now = await snapshot($)`; progress = `now !== start` when both defined, else `extractFacts(messages, cfg.ignoreFiles)` has any file or commit. No progress → `noProgress++`; if `noProgress >= NO_PROGRESS_LIMIT` → store `paused-no-progress`, sticky warn panel "auto-handoff paused: two handoffs made no progress · send a message to resume", toast, log, return false. Progress → `noProgress = 0`.

- [ ] **Step 1: Write the failing tests** (`tests/progress.test.ts`):
  - `filterStatus drops handoff files and ignored paths`: `' M src/a.ts\n?? docs/handoffs/main-1.md\n?? .claude/handoffs/x.md\n M cache/y.json'` with `/^cache\//` → `' M src/a.ts'`.
  - `filterDiff drops handoff blocks` (two-block diff, one under `docs/handoffs/`) → only the other block remains.
  - `fingerprint changes with HEAD, with diff content, and not with a handoff file`.
  And in `tests/auto-handoff.test.tsx`:
  - `two seeded sessions with no progress pause the chain`: git unchanged across seed → request → seed → request: the second seeded session gets no request; store `paused-no-progress`; band text contains `made no progress`.
  - `a subagent's commit counts as progress` (HEAD changes between seed and request with no main-thread edits) → request goes out, `noProgress` stays 0.
  - `a typed prompt resets the guard`: after one no-progress handoff, a `composer` prompt, then another no-progress handoff → still requested (not paused).
  - `outside git, main-thread edits count` (Review Focus 4): `git: 'none'`, messages include an `Edit` → requested; with no edits on the second seeded session → paused only on the second.
- [ ] **Step 2: Run** `claude plugin test .` — Expected: FAIL.
- [ ] **Step 3: Implement** `hooks/progress.ts` and the register wiring.
- [ ] **Step 4: Run** `claude plugin validate . && claude plugin test .` — Expected: PASS.
- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat: pause the chain after two handoffs with no git progress"`

### Task 6: README, type-check, local load

**Files:**
- Modify: `README.md` (rewrite), `.gitignore` (add `.claude-plugin/types/` if not ignored)

- [ ] **Step 1: Rewrite README** for the fork: one-paragraph what/why; credit upstream (`alexknowshtml/claude-auto-handoff`, MIT) at the top; "What happens" as the spec's §1 flow (request → session writes handoff with its skill → sentinel → `/clear` → seed); the sentinel and request protocol (so any handoff skill can follow it); settings table (`threshold` 300000, `ignoreFiles`; env `AUTO_HANDOFF_TOKENS`, `AUTO_HANDOFF_DISABLE`, `DISABLE_AUTO_COMPACT`); stop conditions; background agents; print mode; install via `CLAUDE_CODE_PLUGIN_DIRS`; logs; develop commands; changelog entry `0.9.0`.
- [ ] **Step 2: Type-check** — start `claude --plugin-dir /home/samuel/dev/autoHandOff -p "say ok"` once so the engine lays `.claude-plugin/types/`, then `npx -y -p typescript tsc -p .` — Expected: no errors (fix any).
- [ ] **Step 3: Run** `claude plugin validate . && claude plugin test .` — Expected: PASS.
- [ ] **Step 4: Commit** — `git add -A && git commit -m "docs: README for the session-written fork"`

### Task 7: Global `session-handoff` skill (AITools worktree)

**Files (in worktree `~/dev/AITools-auto-handoff`, branch `feat/auto-handoff` from `main`):**
- Modify: `skills/session-handoff/SKILL.md`, `skills/session-handoff/references/handoff-template.md`

- [ ] **Step 1: Create the worktree** — `git -C ~/dev/AITools worktree add ~/dev/AITools-auto-handoff -b feat/auto-handoff main`. Do not touch `~/dev/AITools` itself (Sam has uncommitted work there).
- [ ] **Step 2: Baseline** — `bash ~/dev/AITools-auto-handoff/skills/session-handoff/tests/run.sh` — Expected: all `ok`, exit 0.
- [ ] **Step 3: Edit `SKILL.md`** (additive; spec §3):
  - Description: append triggers `an [auto-handoff] AUTO HANDOFF request arrives, a prompt ends "Overnight mode.", or the user says overnight, going to bed or work on your own`.
  - New section `## AUTO HANDOFF (from the auto-handoff mod)` after *The two messages*: run `detect` first (project skill wins); finish only the step in flight; no `AskUserQuestion` about the handoff; leave background agents running (unless the user asked to stop them); *Write the handoff* exactly as written (facts, no commit, path, template); skip *The resume line*; end the turn with exactly one line `AUTO-HANDOFF-READY: <skill> <absolute path>` and nothing after it.
  - *Resume*: add step for `## Background agents` (check for the notification; if none, read the output file; never block a turn waiting); add: Mode `overnight` or prompt ending `Overnight mode.` → *Overnight mode*; work done or `## Next` step 1 needs the user → three-line status then stop (attended: `AskUserQuestion`; overnight: record, notify, stop).
  - New section `## Overnight mode` (spec §3 bullets: start, rule-don't-ask with `Ruled overnight: <decision> — <why> — <cost if wrong>` under `## Decisions`, owner-only items under `## Waiting on the user` + one `PushNotification`, git: commit finished work on the feature branch with Sam's identity and no AI trailers, never push/merge/touch the default branch unless his instruction said so; end: `docs/handoffs/morning-<YYYY-MM-DD>.md` + one `PushNotification`, stop; Sam saying he's back → `Mode: attended`; notifications only waiting/blocked/finished).
  - Red flags rows: "I'll ask whether to hand off" → the mod decided; "I'll wait for the agents first" → leave them running, list them; "Overnight, I'll just ask" → nobody answers: rule it.
- [ ] **Step 4: Edit the template**: under the header add `**Mode:** attended | overnight — <the user's overnight instruction: what to work on, allowed, forbidden>`; add section `## Background agents` (`- <id or name> — <what it was asked> — output: <file path> — then: <what to do with the result>`, or "none") after `## In flight`. Rules list: Mode and Background agents always present.
- [ ] **Step 5: Verify** — `bash .../tests/run.sh` still all `ok`; `grep -c "AUTO-HANDOFF-READY" SKILL.md` ≥ 1; `grep -n "## Background agents\|\*\*Mode:\*\*" references/handoff-template.md` shows both.
- [ ] **Step 6: Commit** in the worktree — `git add skills/session-handoff && git commit -m "feat(session-handoff): auto-handoff protocol and overnight mode"`

### Task 8: `fs25-session-handoff` skill (FarmingSimulator/skills worktree)

**Files (in worktree `~/dev/FarmingSimulator-skills-auto-handoff`, branch `feat/auto-handoff` from `feat/fs25-integration`):**
- Modify: `skills/fs25-session-handoff/SKILL.md`, `skills/fs25-session-handoff/references/handoff-template.md`, `skills/fs25-session-handoff/references/overnight.md`

- [ ] **Step 1: Create the worktree** — `git -C ~/dev/FarmingSimulator/skills worktree add ~/dev/FarmingSimulator-skills-auto-handoff -b feat/auto-handoff feat/fs25-integration`. Don't touch the live checkout.
- [ ] **Step 2: Edit `SKILL.md`**: description gains `an [auto-handoff] AUTO HANDOFF request arrives`; new section `## AUTO HANDOFF (from the auto-handoff mod)`: maps the request onto *Write the handoff* steps 1–5 unchanged (WIP commit, facts, path, template, ledger line), keeps the Mode line, **replaces *Relay*** — no `handoff.sh relay`, no `claude -p`; in overnight mode append `handoff <n> <file> $(date -Iseconds) (auto-handoff)` to the marker (n = count of `^handoff ` lines + 1); end the turn with `AUTO-HANDOFF-READY: fs25-session-handoff <path>`. Successor detection of `Overnight mode.` is unchanged.
- [ ] **Step 3: Edit `references/overnight.md`**: *The relay*: mod handoffs are logged as `handoff …` lines and **do not count** against `relays=` (only `relay` lines do); morning report's *Relays and notifications* lists both. Template: add `## Background agents`.
- [ ] **Step 4: Verify** — `bash skills/fs25-session-handoff/scripts/handoff.sh relay <any file> --dry-run` in an overnight test dir still counts only `relay` lines (create a temp marker with one `handoff 1 …` line and `relays=1` → expect `relay 1 of 1 (dry run)`, not the limit); `grep -c AUTO-HANDOFF-READY SKILL.md` ≥ 1.
- [ ] **Step 5: Commit** in the worktree — `git add skills/fs25-session-handoff && git commit -m "feat(fs25-session-handoff): handle auto-handoff requests in-session"`

### Task 9: Install and live end-to-end check

**Files:** `~/.claude/settings.json` (env block only)

- [ ] **Step 1: Ask Sam** (`AskUserQuestion`) before editing his global settings: **Install now** *(Recommended)*: adds `CLAUDE_CODE_PLUGIN_DIRS` so every new session loads the mod · **Not yet**: test with `--plugin-dir` only.
- [ ] **Step 2: Live test** with the skill worktrees standing in for the live skills — run in tmux from a scratch git repo: `AUTO_HANDOFF_TOKENS=60000 claude --plugin-dir /home/samuel/dev/autoHandOff --add-dir ~/dev/AITools-auto-handoff`, prompt a task that reads several large files and makes a small edit; instruct it that the session-handoff skill to use is at `~/dev/AITools-auto-handoff/skills/session-handoff/SKILL.md`. Expected in `~/.claude/state/auto-handoff/auto-handoff.log`: `threshold … requested`, `sentinel … clearing`, `seeding new=…`; the pane shows the seed line and the new session resumes (`↪`/three-line status). Also start a background agent (sleep 90) before the threshold and confirm the new session picks up its result. Record the log excerpt in the spike doc's "Live check" section and commit.
- [ ] **Step 3: If approved in Step 1**, add `"CLAUDE_CODE_PLUGIN_DIRS": "/home/samuel/dev/autoHandOff"` to `env` in `~/.claude/settings.json` (merge; keep all other keys).

### Task 10: Ship

- [ ] **Step 1: Push the fork branch** — `git push -u origin feat/session-written-handoff` (Sam's fork). Offer (`AskUserQuestion`) to merge it into the fork's `main`.
- [ ] **Step 2: Ask Sam** before merging the skill branches into the live checkouts (they hold his uncommitted work): **Merge both now** *(Recommended)*: `git -C ~/dev/AITools merge --no-ff feat/auto-handoff` and the same in `~/dev/FarmingSimulator/skills` into `feat/fs25-integration`; a merge that touches a file with uncommitted changes aborts and is reported · **Leave the branches**: he merges later. Then remove the worktrees (`git worktree remove`).
