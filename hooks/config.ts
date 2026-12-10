// Settings from /config and the constants built on them. Engine-free: the host follows $ only
// into functions declared in register.tsx, so anything taking $ stays there.

// Where the log lives, under the home folder.
export const BRIEF_DIR = '.claude/state/auto-handoff'

// threshold: the context size at which the mod asks the session to write its handoff. Sized for a
// 1M window: the request costs one more turn of context, cheap at 300k.
// ignoreFiles: paths that never count as progress (auto-synced state, caches).
export type Config = { threshold: number; ignoreFiles?: RegExp }
export const DEFAULTS: Config = { threshold: 300_000 }

// A seeded session must grow MIN_HEADROOM past its first-request size (its floor) before it is
// asked again. It only matters when the threshold is set low: the 2026-10-03 and 2026-10-04 live
// runs chained six and eight times with a threshold near the seeded sessions' starting size.
export const MIN_HEADROOM = 40_000
// Requests sent without a usable sentinel before the mod gives up on the session.
export const MAX_REQUESTS = 3
// Past threshold + this, the mod gives up on the session whatever the count.
export const GIVE_UP_MARGIN = 150_000
// Seeded sessions in a row with no progress (no prompt from the person between) before the mod pauses.
export const NO_PROGRESS_LIMIT = 2

export const k = (n: number) => `${Math.round(n / 1000)}k`
export const short = (sessionId: string) => sessionId.slice(0, 8)

// A non-positive or non-numeric value falls back to the default rather than handing off at 0.
const num = (v: unknown, fallback: number) => typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback
// A bad pattern is dropped, not fatal: a typo in /config should not stop handoffs.
function pattern(v: unknown): RegExp | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined
  try { return new RegExp(v) } catch { return undefined }
}

/** The /config values, each checked, with the manifest's defaults for anything missing or bad. */
export function parseConfig(options: Record<string, unknown>): Config {
  return {
    threshold: num(options.threshold, DEFAULTS.threshold),
    ignoreFiles: pattern(options.ignoreFiles),
  }
}

// The seed prompt's first characters; the render hook knows the seed row by them.
export const SEED_PREFIX = '[auto-handoff] ↪ Handoff from session'
// The seed text with its handoff path as a markdown file: link labelled by its file name.
// Exported for the test.
export function linkify(text: string): string {
  return text.replace(/(?<=\bresume from )(\/\S+\.md)(?=[\s)]|$)/, (p) => `[${p.slice(p.lastIndexOf('/') + 1)}](file://${p})`)
}
