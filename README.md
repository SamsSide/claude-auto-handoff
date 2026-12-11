# claude-auto-handoff (session-written fork)

A fork of [alexknowshtml/claude-auto-handoff](https://github.com/alexknowshtml/claude-auto-handoff) (MIT) by Alex Hillman. Upstream's mechanism is kept: at a token threshold the mod runs `/clear` and seeds the fresh session with one line. What changed is who writes the handoff. Upstream had Haiku summarise the transcript. Here the working session writes it itself, with the project's own handoff skill, so the file has real git facts and the project's template.

The point is long unattended work. A session that reaches the threshold hands off on its own, the fresh session picks the work up straight away, and the chain keeps going until the work is done, blocked on you, or no longer making progress. It all happens in one interactive process, so Remote Control and the phone app keep working throughout.

## What happens

1. **Request.** Once the context passes the threshold (300k by default), the mod asks the session for a handoff. The request rides on the next tool result, in the text the model reads after the result and you never see. If the turn ends with no tool call, the mod sends it as a plugin prompt instead. No tool call is refused and no turn is cut short: the session needs its tools to finish its step and write the file.
2. **The session writes the handoff.** It finishes only the step in flight, then writes the handoff with the project's handoff skill (`handoff.py detect` finds it; `session-handoff` is the fallback). Auto mode means no questions about the handoff and no resume line. If writing into the project is refused, or you told the session not to create files there, it writes the handoff to `~/.claude/state/auto-handoff/handoffs/<project>-<YYYY-MM-DD-HHMM>.md` instead. It does not start a successor itself (no relay script, no `claude -p`): the mod does that. It lists any background agents still running and ends its turn with one line, in plain text:

   ```
   AUTO-HANDOFF-READY: <skill name> <absolute path of the handoff file>
   ```

3. **Clear and seed.** If that line is the last sentinel line of the answer and the file exists and isn't empty, the mod runs `/clear` and sends the fresh session:

   ```
   [auto-handoff] ↪ Handoff from session 1a2b3c4d. Use session-handoff to resume from /path/to/handoff.md
   ```

   If the handoff's `**Mode:**` line starts with `overnight`, ` Overnight mode.` is appended; if it starts with `unattended`, ` Unattended mode.` is. That line is the only thing the mod reads from the file. In the transcript the path is drawn as a `file://` link.

   Anything you type once the request has reached the session, or between the sentinel and the seed, is added to the seed as `While the handoff ran, the user also said: …`, so `/clear` doesn't erase it.
4. **Panel.** A panel above the prompt follows the steps: `handoff requested` → `handoff written` → `clearing` → `starting the fresh session` → `✓ handed off · 312k → 38k` with an `open handoff` link. It collapses 10 seconds after the hand-off. Failures and the pause stay up until you press Dismiss. On the mobile app and in VS Code, which don't draw the panel, the key moments arrive as toasts.

A seeded session is asked no sooner than 40k past the size it started at (its floor), however low the threshold is set. If the threshold is that tight, the panel says where the line actually is.

## The protocol

Any handoff skill can take part. The request text carries the whole protocol, so a project's own skill needs no changes to follow it:

- finish only the step in flight; start nothing new; don't stop or wait on background agents;
- write the handoff the skill's usual way, in auto mode: no `AskUserQuestion` about the handoff, no resume line;
- if the project write is refused or forbidden, write it under `~/.claude/state/auto-handoff/handoffs/` instead, with `~` expanded in the sentinel;
- list the running background agents (id or name, what each was asked, its output file, what to do with its result), or say none;
- don't start a successor (no relay script, no `claude -p`, no new terminal);
- end the turn with exactly one line, on its own: `AUTO-HANDOFF-READY: <skill name> <absolute path>`.

A sentinel quoted inside a sentence doesn't count; only a line that is the sentinel does. Backticks, bold or a `> ` quote around that line are ignored, and the path is everything after the skill name, so it may contain spaces. A malformed line, a relative path, a missing or empty file, or a file last written before the request counts as no sentinel, and the next request says what was wrong.

## When it stops

There is no cap on handoffs in a row. The chain stops when:

- **The work is done or blocked.** The resumed session reports and ends its turn without working, so it never reaches the threshold again.
- **The session doesn't write a handoff.** If a turn ends without a usable sentinel, the mod asks again. After 3 requests, or once the context passes threshold + 150k, it gives up on that session. The panel shows the failure, and whatever else watches your context (a context-check hook, say) takes over. Only the mod's own asking counts toward the 3: when you send a message, the request goes out again with the next tool result and after your turn, and neither counts. A turn that ends in an API error does count.
- **Handoffs stop making progress.** Progress is measured in git, so work a background agent commits or leaves in the tree counts. Before a session's first request the mod records `git rev-parse HEAD` and a hash of `git diff HEAD` and `git status --porcelain`, with the folder it measured in (git runs with `--no-optional-locks`, so it never holds the index lock). When it asks for the handoff it takes them again. Files under any `handoffs/` folder and paths matching `ignoreFiles` never count, and commits made while writing the handoff come after the second snapshot, so they don't either. If the session has since moved to another folder (into a worktree, say), or outside git, the session's own edits and commits count instead. After 2 seeded sessions in a row with no progress the mod pauses: no more requests, a panel that stays up, and a toast. Send any message to resume: the paused session is then asked again and isn't counted a second time, so two more seeded sessions without progress are needed before the next pause. A message you type (or send from the phone) also resets the count. The count is kept in the mod's store, so a hot reload doesn't reset it.

## Background agents

Running background agents are left alone across a handoff. The request tells the session not to stop or wait on them and to list them in the handoff; the resumed session checks for their results and reads their output files if the notification didn't arrive.

## Print mode and kill switches

The mod does nothing in `claude -p` runs (a session with no surfaces). Those are relay successors that own their own chain, and `/clear` means nothing there. The log says `skip print-mode`. A session the mod sits out runs no git and writes nothing to the mod's store.

- `AUTO_HANDOFF_DISABLE=1` turns the mod off for one session.
- `DISABLE_AUTO_COMPACT` also turns it off: something else owns the context limit, such as a wrapper that pipes the session, where `/clear` would break the pipe.

## Configure

Settings are rows in `/config` under auto-handoff, stored in `~/.claude/settings.json` under `pluginConfigs`.

| Setting | Default | What it does |
|---|---|---|
| `threshold` | `300000` | Context tokens at which the session is asked for its handoff. Sized for a 1M window. A seeded session is asked no sooner than 40k past its starting size |
| `ignoreFiles` | blank | Regex for changed files that never count as progress, such as caches or synced state. In git it's matched against the repo-relative path; outside git, against the edited file's path |

`AUTO_HANDOFF_TOKENS=60000` overrides the threshold, for example to watch a handoff without filling 300k first. It stays set in that shell afterwards; if it leaves a seeded session less than 40k of room, the panel names it.

## Install

Requires a Claude Code build with mods (function-hook plugins).

```sh
git clone https://github.com/SamsSide/claude-auto-handoff.git ~/claude-auto-handoff
claude --plugin-dir ~/claude-auto-handoff
```

To load it in every session, set `CLAUDE_CODE_PLUGIN_DIRS` in your shell or in the `env` block of `~/.claude/settings.json`:

```json
{ "env": { "CLAUDE_CODE_PLUGIN_DIRS": "/home/you/claude-auto-handoff" } }
```

Use the absolute path: a `~` in an `env` value is not expanded.

## Logs

Everything the mod does goes to `~/.claude/state/auto-handoff/auto-handoff.log`: the threshold tripping, each request, the sentinel and file, the git snapshots, the clear and the seed.

## Develop

```sh
claude plugin validate .
claude plugin test .
```

The mod hot-reloads when you save while it's loaded with `--plugin-dir`. A request, a seeded session's floor and the no-progress count survive the reload through the mod's store. A handoff between its sentinel and the fresh session's start does not, and after a reload a request no longer knows when it went out, so the file-age check is skipped for it.

## Changelog

- **0.9.0** Fork. The working session writes the handoff with the project's handoff skill and reports it with `AUTO-HANDOFF-READY: <skill> <path>`; the mod clears and seeds `Use <skill> to resume from <path>`, carrying an overnight or unattended Mode. The threshold is 300k. Tool calls are never refused and turns never stopped; the request rides on a tool result or a plugin prompt, with up to 3 requests before giving up. The cap on handoffs in a row is gone, replaced by a git-based no-progress guard. The mod stays out of `claude -p` runs. The sentinel may be wrapped in backticks, bold or a quote, and its path may contain spaces; a handoff file older than the request is refused. A refused or forbidden project write falls back to `~/.claude/state/auto-handoff/handoffs/`. What you type during the handoff is carried into the seed, and your messages don't use up requests. Removed: the Haiku brief, its templates, the viewer server and pages, the status line script, and the `maxConsecutiveHandoffs`, `briefTemplate`, `instructionsTemplate` and `viewer` settings.
- **0.8.7 and earlier** Upstream; see [alexknowshtml/claude-auto-handoff](https://github.com/alexknowshtml/claude-auto-handoff).

## License

MIT. Original work by Alex Hillman; see [LICENSE](LICENSE).
