# Spike: background agents across `/clear`

Date: 2026-12-10. Claude Code v2.1.345, interactive `claude --model sonnet` in tmux, scratch dir
`/tmp/claude-1000/spike`. Throwaway; no code kept.

## Setup

1. Asked the session to launch one background general-purpose agent: `sleep 120` in Bash, then reply
   `DONE-SPIKE`. Agent id `a60153741c3c18538`, launched 23:45:18, old session
   `769aecd0-15d0-4b65-8fc5-5b54ec7645d8`. Reported output file:
   `/tmp/claude-1000/-tmp-claude-1000-spike/769aecd0-.../tasks/a60153741c3c18538.output`
   (a symlink to `~/.claude/projects/-tmp-claude-1000-spike/769aecd0-.../subagents/agent-a60153741c3c18538.jsonl`).
   The agent's foreground `sleep 120` was blocked, so it re-ran it as its own background shell and
   waited on that.
2. `/clear` at ~23:46:00. New session `ad7e28f6-31d7-4cad-8fbf-1ed3bbbc3d1d`. Then
   `Say hello and end your turn.` (answered "Hello!").
3. Waited for the sleep to finish and watched the pane.

## Results

**(a) Agent keeps running through `/clear`: YES.**
- After `/clear` the footer still showed `◯ general-purpose  waiting on 1 shell · Sleep 120 then reply · since 11:45 PM`
  and `1 shell still running`.
- `ps` after `/clear` and after the hello turn: `321374 bash -c ... sleep 120` and `321385 sleep 120`
  (started 23:45) still alive; they exited at 23:47:2x.
- The agent then woke and called `SubagentHandback {"message": "DONE-SPIKE"}` at 23:47:20.

**(b) Completion notification arrives in the new session: YES.**
- Pane, new session: `› Message from @general-purpose`, then the model said
  "The subagent finished and reported DONE-SPIKE", then `● Agent "Sleep 120 then reply" finished · 2m 2s`.
- New session transcript `ad7e28f6-....jsonl`: line 55/60 `<agent-message from="a60153741c3c18538">`
  (the hand-back), line 58/69 `<task-notification><task-id>a60153741c3c18538</task-id><output-file>/tmp/claude-1000/-tmp-claude-1000-spike/769aecd0-.../tasks/a60153741c3c18538.output</output-file><status>completed</status>`.
  Both carry `sessionId: ad7e28f6-...`. The agent id still resolved; no error.

**(c) Output file still readable afterwards: YES.**
- `ls -laL <output file>` after completion: `146596 bytes, Dec 10 23:47`; `grep -c DONE-SPIKE` = 2.
- Contains the final `SubagentHandback {"message": "DONE-SPIKE"}`.

## Surprises (matter for the resume steps)

- **The output-file symlink is repointed at `/clear`.** The path under the *old* session's
  `tasks/` dir keeps working, but `readlink` now gives
  `~/.claude/projects/-tmp-claude-1000-spike/ad7e28f6-.../subagents/agent-a60153741c3c18538.jsonl`
  (the *new* session's dir). Harness migrated the running agent to the new session.
- **The transcript is split.** The old session's `subagents/agent-a6015....jsonl` (31 lines,
  23:45:18-23:45:24, sessionId old) holds everything before `/clear`; the new session's copy
  (18 lines, 23:47:19-23:47:20, sessionId new) holds only what happened after. Reading the
  output file after `/clear` gives the post-clear part, which includes the final result. Anything
  that needs the agent's full history must read both files.
- The new session also has `subagents/agent-a6015....meta.json` with `"finished": true`.
- The task-notification's `<output-file>` still names the old-session path (which works via the
  repointed symlink).

## Gate

(a) yes, so no "delay `/clear` until agents finish" decision is needed. (b) and (c) also yes.
