// The handoff protocol between the mod and the working session. Engine-free.
//
// Past the threshold the mod sends the request (requestText). The session finishes its step,
// writes a handoff with the project's handoff skill and ends its turn with one sentinel line
// (parseSentinel). The mod then runs /clear and seeds the fresh session with the resume line
// (seedText), carrying the handoff's Mode as a marker (modeMarker).

import { MAX_REQUESTS, SEED_PREFIX, k, short } from './config.ts'

export const SENTINEL = 'AUTO-HANDOFF-READY:'

const SENTINEL_LINE = /^AUTO-HANDOFF-READY: ([\w.:-]+) (\/\S+)$/
const DETECT = 'python3 ~/.claude/skills/session-handoff/scripts/handoff.py detect'

/** The request the session reads, in a tool result's context or as a plugin prompt. */
export function requestText(o: { tokens: number; threshold: number; attempt: number; problem?: string }): string {
  const parts = [
    `[auto-handoff] AUTO HANDOFF: context is at ${k(o.tokens)} (threshold ${k(o.threshold)}).`,
    'Finish only the step in flight: do not start anything new, and do not stop or wait on running background agents.',
    `Then write a session handoff using this project's handoff skill (run \`${DETECT}\` to find it; use \`session-handoff\` if it names none), in auto mode: no AskUserQuestion about the handoff, and no resume line.`,
    'List the running background agents in the handoff (id or name, what each was asked, its output file if known, what to do with its result), or say none.',
    `End your turn with exactly one line, on its own: \`${SENTINEL} <skill name> <absolute path of the handoff file>\`.`,
    'The mod then clears this session and starts a fresh one from that file.',
  ]
  if (o.attempt > 1) parts.push(`This is request ${o.attempt} of ${MAX_REQUESTS}.`)
  if (o.attempt > 1 && o.problem) parts.push(`The last reply's sentinel was not usable: ${o.problem.replace(/\.$/, '')}.`)
  return parts.join(' ')
}

export type Sentinel = { skill: string; path: string }

/**
 * The last line of the answer that, trimmed, starts with the sentinel. A sentinel quoted inside a
 * sentence does not count. undefined when there is none; { error } when the line is malformed.
 */
export function parseSentinel(answer: string): Sentinel | { error: string } | undefined {
  const line = answer.split('\n').map(l => l.trim()).filter(l => l.startsWith(SENTINEL)).at(-1)
  if (line === undefined) return undefined
  const m = SENTINEL_LINE.exec(line)
  if (m) return { skill: m[1]!, path: m[2]! }
  const words = line.slice(SENTINEL.length).trim().split(/\s+/).filter(Boolean)
  if (words.length !== 2) return { error: `expected "${SENTINEL} <skill name> <absolute path>", got "${line}"` }
  const [skill, path] = words as [string, string]
  if (!/^[\w.:-]+$/.test(skill)) return { error: `skill name is not valid: "${skill}"` }
  return { error: `path is not absolute: "${path}"` }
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

/** The one line the fresh session gets: the resume line the handoff skills already understand. */
export function seedText(o: { oldSession: string; skill: string; path: string; marker: string }): string {
  return `${SEED_PREFIX} ${short(o.oldSession)}. Use ${o.skill} to resume from ${o.path}${o.marker}`
}
