// The handoff protocol between the mod and the working session. Engine-free.
//
// Past the threshold the mod sends the request (requestText). The session finishes its step,
// writes a handoff with the project's handoff skill and ends its turn with one sentinel line
// (parseSentinel). The mod then runs /clear and seeds the fresh session with the resume line
// (seedText), carrying the handoff's Mode as a marker (modeMarker).

import { MAX_REQUESTS, SEED_PREFIX, k, short } from './config.ts'

export const SENTINEL = 'AUTO-HANDOFF-READY:'

const DETECT = 'python3 ~/.claude/skills/session-handoff/scripts/handoff.py detect'
// Where the handoff goes when the project refuses it or the person forbade new files there.
export const FALLBACK_DIR = '~/.claude/state/auto-handoff/handoffs'
const TEMPLATE = `${SENTINEL} <skill name> <absolute path of the handoff file>`

/** The request the session reads, in a tool result's context or as a plugin prompt. */
export function requestText(o: { tokens: number; threshold: number; attempt: number; problem?: string }): string {
  const parts = [
    `[auto-handoff] AUTO HANDOFF: context is at ${k(o.tokens)} (threshold ${k(o.threshold)}).`,
    'Finish only the step in flight: do not start anything new, and do not stop or wait on running background agents.',
    `Then write a session handoff using this project's handoff skill (run \`${DETECT}\` to find it; use \`session-handoff\` if it names none), in auto mode: no AskUserQuestion about the handoff, and no resume line.`,
    `If writing the handoff into the project is refused or the user forbade creating files there, write it to ${FALLBACK_DIR}/<project>-<YYYY-MM-DD-HHMM>.md instead (expand ~ to the absolute path in the sentinel).`,
    'List the running background agents in the handoff (id or name, what each was asked, its output file if known, what to do with its result), or say none.',
    'Do not start a successor yourself (no relay script, no `claude -p`, no new terminal): the mod starts the next session. It clears this session and starts a fresh one from the file you name.',
  ]
  if (o.attempt > 1) parts.push(`This is request ${o.attempt} of ${MAX_REQUESTS}.`)
  if (o.attempt > 1 && o.problem) parts.push(`The last reply's sentinel was not usable: ${o.problem.replace(/\.$/, '')}.`)
  // Last, with nothing after it, so no punctuation gets copied onto the path.
  parts.push(`End your turn with exactly one line on its own, in plain text with no backticks, bold or quote: ${TEMPLATE}`)
  return parts.join(' ')
}

export type Sentinel = { skill: string; path: string }

// Formatting a model may wrap the whole line in: backticks, bold or italics, a blockquote.
const WRAPPING = /^[\s`*_>]+|[\s`*_]+$/g
const MARKS = /^[`*_]+|[`*_]+$/g
const HOW = `the sentinel must be a line on its own with an absolute path: ${SENTINEL} <skill name> </absolute/path/of/the/handoff.md>`

/**
 * The last line of the answer that, stripped of wrapping formatting, starts with the sentinel. The
 * path is the rest of the line after the skill name, so it may hold spaces. A sentinel quoted
 * inside a sentence does not count. undefined when the answer never names the sentinel; { error }
 * when it does but no line is usable.
 */
export function parseSentinel(answer: string): Sentinel | { error: string } | undefined {
  const line = answer.split('\n').map(l => l.replace(WRAPPING, '')).filter(l => l.startsWith(SENTINEL)).at(-1)
  if (line === undefined) return answer.includes(SENTINEL) ? { error: `${HOW}; it was not on a line of its own` } : undefined
  // After the sentinel: a skill name, perhaps in its own backticks or after a bold sentinel's marks.
  const m = /^[\s`*_]*([\w.:-]+)[`*_]*(?:\s+(.*))?$/.exec(line.slice(SENTINEL.length).trim())
  const path = (m?.[2] ?? '').replace(MARKS, '').trim()
  if (!m || !path) return { error: `${HOW}; got "${line}"` }
  if (!path.startsWith('/')) return { error: `path is not absolute: "${path}"; ${HOW}` }
  return { skill: m[1]!, path }
}

/** The seed's marker from the handoff's **Mode:** line: overnight and unattended carry across. */
export function modeMarker(handoff: string): '' | ' Overnight mode.' | ' Unattended mode.' {
  const line = handoff.split('\n').find(l => l.includes('**Mode:**'))
  if (line === undefined) return ''
  const value = line.slice(line.indexOf('**Mode:**') + '**Mode:**'.length).replace(/^[\s*_`]+/, '').toLowerCase()
  if (value.startsWith('overnight')) return ' Overnight mode.'
  if (value.startsWith('unattended')) return ' Unattended mode.'
  return ''
}

/**
 * The one line the fresh session gets: the resume line the handoff skills already understand. Then
 * anything the person typed while the handoff ran, so a cleared session does not lose it.
 */
export function seedText(o: { oldSession: string; skill: string; path: string; marker: string; notes?: readonly string[] }): string {
  const said = (o.notes ?? []).map(n => `\n\nWhile the handoff ran, the user also said: ${n}`).join('')
  return `${SEED_PREFIX} ${short(o.oldSession)}. Use ${o.skill} to resume from ${o.path}${o.marker}${said}`
}
