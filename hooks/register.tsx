import type { EngineInterface, Register, Timer } from 'claude-code'
import { isSpinning, panelTree } from './panel.tsx'
import type { Line, Panel } from './panel.tsx'
import { extractFacts } from './brief.ts'
import { BRIEF_DIR, DEFAULTS, GIVE_UP_MARGIN, MAX_REQUESTS, MIN_HEADROOM, NO_PROGRESS_LIMIT, SEED_PREFIX, k, linkify, parseConfig } from './config.ts'
import type { Config } from './config.ts'
import { fingerprint, isHandoffPath } from './progress.ts'
import { modeMarker, parseSentinel, requestText, seedText } from './protocol.ts'

// Past the token threshold the mod asks the working session to write its own handoff with the
// project's handoff skill, and to end its turn with a sentinel line naming the file. Then it runs
// /clear and seeds the fresh session with the resume line. Interactive sessions only: a -p run
// (no surfaces) or a session where something else owns the context limit (DISABLE_AUTO_COMPACT)
// is left alone. The mod never refuses a tool call and never stops a turn.

let cfg: Config = DEFAULTS
// Origins the engine stamps on a prompt the person sent; the mod's own arrive as { kind: 'plugin' }.
const USER_ORIGINS = new Set(['composer', 'bridge'])
// Rough chars-per-token for tool output, used to project the next request's size.
const CHARS_PER_TOKEN = 4
// The panel above the prompt (panel.tsx) is the whole UI. No status entry: the host draws one
// as "⚠ auto-handoff:", which reads as an error.
const LOG = `~/${BRIEF_DIR}/auto-handoff.log`

// A session asked for its handoff. attempts: requests counted so far. delivered: the latest request
// reached the model; a prompt from the person clears it, so the request goes out again.
// problem: why the last sentinel was not usable, said once in the next request.
// byUser: the person stepped in since the last turn end; the redelivery and that turn's re-nudge
// are not counted. notes: what the person typed since the request reached the model, carried into
// the seed. requestedAt: when the request first went out (unknown after a hot reload).
type Phase = { state: 'requested'; attempts: number; delivered: boolean; problem?: string; byUser?: boolean; notes: string[]; requestedAt?: number }
const CLEAR_REJECTED = 'the handoff was fine, but /clear was rejected; report the same file again'

// Module variables survive /clear; $.state does not. The store mirrors what must survive a hot
// reload: fired:<session> is requested:<attempts> | clearing | seeded:<new> | gave-up |
// paused-no-progress. An inactive session (kill switch, print mode) writes nothing.
const phase = new Map<string, Phase>()
// A handoff the session reported, between its turn's end and the fresh session's SessionStart.
type Pending = { oldSession: string; skill: string; path: string; tokens: number; marker: string; notes: string[] }
let pending: Pending | undefined
let seededSession: string | undefined
// The seeded session's size at its first request; mirrored to the store as floor:<session>.
let floor: number | undefined
// The handoff the fresh session came from, until its first request is measured and shown on the panel.
let handedFrom: { tokens: number; link?: string } | undefined
// Seeded sessions in a row that made no progress; a prompt from the person resets it. Mirrored to
// the store as noprogress:<chain> once the session belongs to a chain, so a hot reload keeps it.
let noProgress = 0
let chain: string | undefined
// Tokens added since the last response measured the context: tool results and the response's
// own output. turn.complete alone missed a turn whose reads jumped from 63k straight past the window.
let unmeasured = 0

// Windows sets USERPROFILE, not HOME. With HOME unset, every path built on it began with
// "undefined/", which $.fs resolves under the session's working directory.
async function homeDir($: EngineInterface): Promise<string | undefined> {
  return (await $.env.get('HOME')) || (await $.env.get('USERPROFILE'))
}

// On Windows the `sh -c` calls must not run at all: on some machines the command text reaches
// cmd instead, whose `mkdir` makes a folder of every word (#4). Asked once.
let windows: boolean | undefined
async function isWindows($: EngineInterface): Promise<boolean> {
  if (windows === undefined) {
    try { windows = (await $.session.info()).platform === 'windows' } catch { return false }
  }
  return windows
}

async function log($: EngineInterface, line: string) {
  try {
    const path = `${await homeDir($)}/${BRIEF_DIR}/auto-handoff.log`
    const stamped = `${new Date().toISOString()} ${line}`
    // Where there is a `sh`, append: an append is atomic, so concurrent sessions never drop each other's lines.
    if (!await isWindows($)) try {
      const { exitCode } = await $.process.run(['sh', '-c', 'mkdir -p "$(dirname "$2")" && printf "%s\\n" "$1" >> "$2"', 'sh', stamped, path])
      if (exitCode === 0) return
    } catch {}
    // Windows has no `sh`. $.fs has no append, so the log is read and rewritten: two lines logged
    // at the same instant can lose one. It keeps the last ~500 KB, cut at a line.
    const old = await $.fs.read(path).catch(() => '')
    const kept = typeof old !== 'string' ? '' : old.length > 1_000_000 ? old.slice(old.indexOf('\n', old.length - 500_000) + 1) : old
    await $.fs.write(path, `${kept}${stamped}\n`)
  } catch {}
}

// Kill switches. AUTO_HANDOFF_DISABLE turns the mod off for one session. DISABLE_AUTO_COMPACT
// means something else owns the context limit (a wrapper that pipes the session, where /clear
// would break the pipe), so the mod stays out of its way too.
async function paneVar($: EngineInterface): Promise<string | undefined> {
  // Literal names: the host lists the variables a module reads.
  if (await $.env.get('AUTO_HANDOFF_DISABLE')) return 'AUTO_HANDOFF_DISABLE'
  if (await $.env.get('DISABLE_AUTO_COMPACT')) return 'DISABLE_AUTO_COMPACT'
  return undefined
}

// A plain -p run draws on no surface. Those are relay successors that own their own chain, and
// /clear means nothing there.
async function isPrintMode($: EngineInterface): Promise<boolean> {
  try { return (await $.session.surfaces()).length === 0 } catch { return false }
}

// The engine runs the tool hooks of a parallel batch concurrently. The main thread's threshold
// handling runs one at a time, so two calls in a batch never both find no request and both start
// one (sending it twice and counting the no-progress guard twice). The claim is synchronous: the
// queue is extended before the first await.
let queue: Promise<unknown> = Promise.resolve()
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn)
  queue = run.catch(() => {})
  return run
}

// Why the mod sits this session out (a kill switch or print mode), or undefined when it is
// active. Asked once per session and logged once; an inactive session runs no git and writes
// nothing to the store.
let activity: { session: string; skip?: string } | undefined
async function skipReason($: EngineInterface, sessionId: string): Promise<string | undefined> {
  if (activity?.session !== sessionId) {
    const skip = await paneVar($) ?? (await isPrintMode($) ? 'print-mode' : undefined)
    activity = { session: sessionId, skip }
    if (skip) await log($, `skip ${skip} session=${sessionId}`)
  }
  return activity.skip
}

async function setNoProgress($: EngineInterface, n: number) {
  if (noProgress === n) return
  noProgress = n
  if (chain) await $.store.set(`noprogress:${chain}`, n)
}

// The session's request, from memory or, after a hot reload, from its store marker.
async function phaseOf($: EngineInterface, sessionId: string): Promise<Phase | undefined> {
  const known = phase.get(sessionId)
  if (known) return known
  const fired = await $.store.get(`fired:${sessionId}`)
  const m = typeof fired === 'string' ? /^requested:(\d+)$/.exec(fired) : null
  if (!m) return undefined
  const restored: Phase = { state: 'requested', attempts: Number(m[1]), delivered: false, notes: [] }
  phase.set(sessionId, restored)
  await log($, `request restored session=${sessionId} attempts=${restored.attempts} (mod reloaded)`)
  return restored
}

// The seeded session's place in its chain, in the store as lineage:<session>: a hot reload resets
// module variables, and the chain must not restart.
type Lineage = { from: string; chain: string; depth?: number }
async function storedLineage($: EngineInterface, sessionId: string): Promise<Lineage | undefined> {
  try {
    const v = await $.store.get(`lineage:${sessionId}`) as Partial<Lineage> | undefined
    return typeof v?.from === 'string' && typeof v.chain === 'string' ? { from: v.from, chain: v.chain, depth: typeof v.depth === 'number' ? v.depth : undefined } : undefined
  } catch {
    return undefined
  }
}

// After a hot reload the module no longer knows the session was seeded: the store's lineage says
// so, and its floor (if it was measured) comes back too; else the next response measures one.
// Without this a reloaded seeded session went by the bare threshold. Checked once per session.
let adoptChecked: string | undefined
async function adoptSeeded($: EngineInterface, sessionId: string) {
  if (seededSession === sessionId || adoptChecked === sessionId) return
  adoptChecked = sessionId
  const lineage = await storedLineage($, sessionId)
  if (!lineage) return
  seededSession = sessionId
  chain = lineage.chain
  const stored = await $.store.get(`floor:${sessionId}`)
  floor = typeof stored === 'number' ? stored : undefined
  const count = await $.store.get(`noprogress:${chain}`)
  noProgress = typeof count === 'number' ? count : 0
  await log($, `seeded session adopted session=${sessionId} floor=${floor ?? 'unmeasured'} noProgress=${noProgress} (mod reloaded)`)
}

async function setFloor($: EngineInterface, sessionId: string, tokens: number, how: string) {
  floor = tokens
  await $.store.set(`floor:${sessionId}`, tokens)
  await log($, `floor session=${sessionId} tokens=${tokens} (${how})`)
  showHandedOff($, tokens)
  await warnTightThreshold($, sessionId)
}

const readText = async ($: EngineInterface, path: string) => {
  try {
    const text = await $.fs.read(path)
    if (typeof text === 'string' && text.trim()) return text
  } catch {}
  return undefined
}

// The working tree's fingerprint (progress.ts) in `cwd`, or undefined outside git or when git
// fails. --no-optional-locks: a snapshot never takes index.lock from a background agent's commit.
// Fixed prefixes and no color or textconv, so user config cannot change what filterDiff reads.
async function snapshot($: EngineInterface, cwd: string): Promise<string | undefined> {
  try {
    const git = async (...args: string[]) => {
      const r = await $.process.run(['git', '--no-optional-locks', ...args], { cwd })
      return r.exitCode === 0 ? r.stdout : undefined
    }
    const head = await git('rev-parse', 'HEAD')
    if (head === undefined) return undefined
    const diff = await git('diff', 'HEAD', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/')
    const status = await git('status', '--porcelain', '--untracked-files=all')
    return diff === undefined || status === undefined ? undefined : fingerprint(head.trim(), diff, status, cfg.ignoreFiles)
  } catch {
    return undefined
  }
}

// Where a session started, as start:<session>: the folder it was measured in and the fingerprint
// there ('none' outside git). byUser: re-taken when the person lifted a pause in this session.
type Start = { cwd?: string; fp: string; byUser?: true }
function asStart(v: unknown): Start | undefined {
  if (typeof v === 'string') return { fp: v } // before the cwd was stored
  const o = v as Partial<Start> | undefined
  return typeof o?.fp === 'string' ? { cwd: typeof o.cwd === 'string' ? o.cwd : undefined, fp: o.fp, ...(o.byUser ? { byUser: true as const } : {}) } : undefined
}

async function takeStart($: EngineInterface, sessionId: string, when: string, byUser = false) {
  const cwd = await $.session.cwd()
  const start: Start = { cwd, fp: await snapshot($, cwd) ?? 'none', ...(byUser ? { byUser: true as const } : {}) }
  await $.store.set(`start:${sessionId}`, start)
  await log($, `start session=${sessionId} git=${start.fp} cwd=${cwd} (${when})`)
}

// Records where the session started, once, before any request.
let startKnown: string | undefined
async function recordStart($: EngineInterface, sessionId: string, when: string) {
  if (startKnown === sessionId) return
  startKnown = sessionId
  if (await $.store.get(`start:${sessionId}`) !== undefined) return
  await takeStart($, sessionId, when)
}

// Whether the seeded session moved the work on: the git fingerprint changed since its start (work a
// background agent committed counts), measured in the folder the start was taken in. When the
// session has moved to another folder (a worktree), or outside git, the main thread's own edits
// and commits decide: two trees' fingerprints say nothing about each other.
async function madeProgress($: EngineInterface, sessionId: string, start: Start | undefined): Promise<boolean> {
  const cwd = await $.session.cwd()
  const moved = start?.cwd !== undefined && start.cwd !== cwd
  if (start && start.fp !== 'none' && !moved) {
    const now = await snapshot($, cwd)
    if (now !== undefined) {
      await log($, `progress session=${sessionId} start=${start.fp} now=${now}`)
      return now !== start.fp
    }
  }
  const facts = extractFacts(await $.session.messages(), cfg.ignoreFiles)
  const edited = facts.filesModified.filter(f => !isHandoffPath(f))
  await log($, `progress session=${sessionId} ${moved ? `cwd moved ${start?.cwd} -> ${cwd}` : 'outside git'}: ${edited.length} files edited, ${facts.commits.length} commits`)
  return edited.length > 0 || facts.commits.length > 0
}

// The session reported its handoff and the file is there: clear, and seed at the clear's SessionStart.
async function clearFor($: EngineInterface, sessionId: string, p: Phase, skill: string, path: string, handoff: string, tokens: number) {
  pending = { oldSession: sessionId, skill, path, tokens, marker: modeMarker(handoff), notes: [...p.notes] }
  phase.delete(sessionId)
  steps($, [{ mark: 'done', text: 'handoff written' }, { mark: 'spin', text: 'clearing' }])
  // Queued before any store write, so a failed write cannot leave `pending` set with no /clear
  // coming. Not awaited: /clear runs once the session is idle, after this turn.
  const mine = pending
  $.command.run({ command: 'clear' }).catch(async (err: unknown) => {
    pending = undefined
    // Back to requested, keeping what the person typed meanwhile: the next turn's end asks
    // again, and that counts as a request.
    phase.set(sessionId, { ...p, delivered: true, problem: CLEAR_REJECTED, notes: mine.notes })
    failed($, '/clear was rejected', `the handoff is at ${path}; the next turn asks again`)
    await log($, `clear rejected session=${sessionId} ${String(err)}`)
    await $.store.set(`fired:${sessionId}`, `requested:${p.attempts}`).catch(() => {})
  })
  try {
    await $.store.set(`fired:${sessionId}`, 'clearing')
  } catch (err) {
    await log($, `store error while clearing session=${sessionId} ${String(err)}`)
  }
  await log($, `handoff written session=${sessionId} skill=${skill} path=${path} tokens=${tokens}; queueing /clear`)
}

// A handoff file last written well before the request is a stale one (the handoff this session
// was seeded from, say). The slack covers file systems with coarse timestamps. Unknown when the
// request time is (after a hot reload) or the stat fails.
const MTIME_SLACK_MS = 2_000
async function isStale($: EngineInterface, path: string, requestedAt: number | undefined): Promise<boolean> {
  if (requestedAt === undefined) return false
  try {
    const { mtimeMs } = await $.fs.stat(path)
    return mtimeMs > 0 && mtimeMs < requestedAt - MTIME_SLACK_MS
  } catch {
    return false
  }
}

// Puts the session in `requested`, unless an earlier outcome or the no-progress guard says no.
// Returns whether it did. The request itself goes out with deliver(). Callers run it in serial().
async function startRequest($: EngineInterface, sessionId: string, tokens: number, threshold: number, via: string): Promise<boolean> {
  if (phase.has(sessionId) || await $.store.get(`fired:${sessionId}`)) return false
  // Only a seeded session is checked: the session the person started is theirs. One whose pause
  // the person lifted was counted already, at the pause; it is not counted again.
  if (sessionId === seededSession) {
    const start = asStart(await $.store.get(`start:${sessionId}`))
    if (start?.byUser) await log($, `progress session=${sessionId} not counted: the person resumed it after a pause`)
    else await setNoProgress($, await madeProgress($, sessionId, start) ? 0 : noProgress + 1)
    if (noProgress >= NO_PROGRESS_LIMIT) {
      await $.store.set(`fired:${sessionId}`, 'paused-no-progress')
      await log($, `paused session=${sessionId}: ${noProgress} seeded sessions in a row made no progress; send a message to resume`)
      showPanel($, { header: { mark: 'warn', text: 'auto-handoff paused: two handoffs made no progress' }, steps: [{ mark: 'warn', text: 'send a message to resume' }], sticky: true },
        'auto-handoff paused: two handoffs made no progress. Send a message to resume')
      return false
    }
  }
  phase.set(sessionId, { state: 'requested', attempts: 0, delivered: false, notes: [], requestedAt: Date.now() })
  await $.store.set(`fired:${sessionId}`, 'requested:0')
  await log($, `threshold session=${sessionId} tokens=${tokens} threshold=${threshold} via=${via}`)
  showPanel($, { header: { mark: 'spin', text: `auto-handoff · ${k(tokens)} / ${k(threshold)}` }, steps: [{ mark: 'spin', text: 'handoff requested' }] },
    `context ${k(tokens)} is past ${k(threshold)}: handoff requested`)
  return true
}

// The next request's text; marks it delivered and, unless the person caused it, counts it.
async function deliver($: EngineInterface, sessionId: string, p: Phase, tokens: number, threshold: number, via: string, counted: boolean): Promise<string> {
  // The first request always counts.
  const counts = counted || p.attempts === 0
  if (counts) p.attempts++
  p.delivered = true
  await $.store.set(`fired:${sessionId}`, `requested:${p.attempts}`)
  await log($, `request ${p.attempts}/${MAX_REQUESTS}${counts ? '' : ' (again after a prompt from the person, not counted)'} session=${sessionId} tokens=${tokens} via=${via}${p.problem ? ` problem=${p.problem}` : ''}`)
  if (p.attempts > 1) steps($, [{ mark: 'spin', text: `handoff requested (${p.attempts} of ${MAX_REQUESTS})` }])
  const text = requestText({ tokens, threshold, attempt: p.attempts, problem: p.problem })
  p.problem = undefined // said once
  return text
}

// At a turn's end with no usable sentinel: ask again as a prompt, or give up. counted: false
// after a turn the person stepped into, which does not use up a request.
async function nudge($: EngineInterface, sessionId: string, p: Phase, tokens: number | undefined, threshold: number, problem?: string, counted = true) {
  if (problem) p.problem = problem
  if ((counted && p.attempts >= MAX_REQUESTS) || (p.attempts > 0 && tokens !== undefined && tokens >= threshold + GIVE_UP_MARGIN)) {
    phase.delete(sessionId)
    await $.store.set(`fired:${sessionId}`, 'gave-up')
    await log($, `gave up session=${sessionId} after ${p.attempts} requests tokens=${tokens}${p.problem ? ` last problem=${p.problem}` : ''}`)
    failed($, 'the session did not write a handoff', 'the context-check hook takes over from here')
    return
  }
  const text = await deliver($, sessionId, p, tokens ?? 0, threshold, 'prompt', counted)
  // Not awaited: the prompt waits for the session to go idle, after this turn.
  $.prompt.submit({ text }).catch((err: unknown) => log($, `request prompt rejected ${String(err)}`))
}

// The panel above the prompt. A module variable rather than $.state: $.state does not survive
// /clear, and the panel carries the handoff across it.
const FRAME_MS = 100 // the host redraws the band ten times a second at most
const DONE_MS = 10_000
let shown: Panel | undefined
let frame = 0
let spin: Timer | undefined
let collapse: Timer | undefined

// The band above the prompt is drawn on the terminal and desktop only. On the mobile app or in
// VS Code nothing shows it, so the moments that matter go out as a toast there too: the
// threshold tripping, the result, and anything that stays up until dismissed. Never per step.
const BAND_SURFACES = new Set(['terminal', 'desktop'])
async function toastOffBand($: EngineInterface, text: string) {
  try {
    if ((await $.session.surfaces()).some((s) => !BAND_SURFACES.has(s))) $.ui.toast(text, { timeoutMs: 30_000 })
  } catch (err) {
    await log($, `surfaces error ${String(err)}`)
  }
}

function showPanel($: EngineInterface, p: Panel, toast?: string) {
  if (toast) void toastOffBand($, toast)
  shown = p
  collapse?.cancel()
  collapse = undefined
  if (isSpinning(p)) {
    spin ??= $.clock.every(FRAME_MS, () => {
      frame++
      $.ui.invalidate('ui.render')
    })
  } else {
    spin?.cancel()
    spin = undefined
    if (!p.sticky) collapse = $.clock.after(DONE_MS, () => hidePanel($))
  }
  $.ui.invalidate('ui.render')
}

function hidePanel($: EngineInterface) {
  shown = undefined
  spin?.cancel()
  collapse?.cancel()
  spin = collapse = undefined
  $.ui.invalidate('ui.render')
}

// The steps under the panel's current header; a panel lost to a reload gets a plain one.
function steps($: EngineInterface, lines: Line[]) {
  showPanel($, { header: shown?.header ?? { mark: 'spin', text: 'auto-handoff' }, steps: lines })
}

// Adds a step to the panel on screen, or opens one under `header` when nothing is showing.
function addStep($: EngineInterface, step: Line, header: Line, sticky = false) {
  const p = shown ?? { header, steps: [] }
  showPanel($, { ...p, steps: [...p.steps, step], sticky: p.sticky || sticky }, step.mark === 'spin' || step.mark === 'done' ? undefined : step.text)
}

function failed($: EngineInterface, what: string, next: string) {
  showPanel($, { header: { mark: 'fail', text: `handoff failed: ${what}` }, steps: [{ mark: 'fail', text: next }, { mark: 'fail', text: `log: ${LOG}` }], sticky: true },
    `handoff failed: ${what}. ${next}`)
}

// The fresh session's first measurement: the panel's last step, which says the handoff worked.
function showHandedOff($: EngineInterface, fresh: number) {
  if (!handedFrom) return
  const { tokens, link } = handedFrom
  showPanel($, { header: { mark: 'done', text: `handed off · ${k(tokens)} → ${k(fresh)}` }, steps: [], link },
    `↪ handed off · ${k(tokens)} → ${k(fresh)}`)
  handedFrom = undefined
}

// The configured threshold and where it came from. The env var wins so a test run needs no
// /config change; it also outlives the test in that shell, which is why the headroom warning names it.
async function configured($: EngineInterface): Promise<{ base: number; source: string }> {
  const env = Number(await $.env.get('AUTO_HANDOFF_TOKENS'))
  return env > 0 ? { base: env, source: 'AUTO_HANDOFF_TOKENS' } : { base: cfg.threshold, source: 'threshold in /config' }
}

// A seeded session is asked no sooner than MIN_HEADROOM past its floor, whatever the threshold says.
async function thresholdFor($: EngineInterface, sessionId: string): Promise<number> {
  const { base } = await configured($)
  return sessionId === seededSession ? Math.max(base, (floor ?? 0) + MIN_HEADROOM) : base
}

// Once per seeded session, as its floor lands: when the configured threshold leaves less than
// MIN_HEADROOM above the floor, say so, with the number, the source, and where the line moved to.
let warnedSession: string | undefined
async function warnTightThreshold($: EngineInterface, sessionId: string) {
  if (floor === undefined || warnedSession === sessionId) return
  warnedSession = sessionId
  const { base, source } = await configured($)
  const headroom = base - floor
  if (headroom >= MIN_HEADROOM) return
  await log($, `tight threshold session=${sessionId} threshold=${base} source=${source} floor=${floor} headroom=${headroom} effective=${floor + MIN_HEADROOM}`)
  const left = headroom > 0 ? `leaves ${k(headroom)}` : 'is below'
  addStep($, { mark: 'warn', text: `threshold ${k(base)} (${source}) ${left} this session's ${k(floor)} start: handing off at ${k(floor + MIN_HEADROOM)} instead` }, { mark: 'warn', text: 'auto-handoff' }, true)
}

export const register: Register = (on, options) => {
  cfg = parseConfig(options)

  // A turn's end: a requested session that did not report its handoff is asked again (or given
  // up on); a session past the line that has not been asked is asked now, as a prompt.
  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId) return r // subagent turns fire turn.complete too
    return serial(async () => {
      try {
        if (pending) return r
        const sessionId = await $.session.id()
        if (await skipReason($, sessionId)) return r
        const tokens = (await $.session.usage()).context.tokens
        await adoptSeeded($, sessionId)
        if (tokens !== undefined && sessionId !== seededSession) await recordStart($, sessionId, 'first measured turn')
        if (sessionId === seededSession && floor === undefined && tokens !== undefined) {
          // Fallback only: turn.step sets the floor from the seed turn's first response. Reached
          // when that response carried no usage.
          await setFloor($, sessionId, tokens, 'turn end: first response carried no usage')
          return r
        }
        const threshold = await thresholdFor($, sessionId)
        const p = await phaseOf($, sessionId)
        if (p) {
          // An interrupt is the person stepping in: not a failed attempt. The request waits.
          if (e.reason === 'aborted') return r
          // Only a line that is the sentinel, naming a file that is there, not empty and written
          // since the request, counts. The handoff may live anywhere, the fallback folder included.
          const sentinel = parseSentinel(e.answer)
          let problem: string | undefined
          if (sentinel && 'error' in sentinel) problem = sentinel.error
          else if (sentinel) {
            const handoff = await readText($, sentinel.path)
            if (!handoff) problem = `handoff file not found: ${sentinel.path}`
            else if (await isStale($, sentinel.path, p.requestedAt)) problem = `handoff file is older than this request: ${sentinel.path}`
            else {
              await clearFor($, sessionId, p, sentinel.skill, sentinel.path, handoff, tokens ?? 0)
              return r
            }
          }
          if (problem) await log($, `sentinel not usable session=${sessionId}: ${problem}`)
          // A turn the person stepped into does not use up a request; one that ended in an API
          // error does.
          const counted = !p.byUser || e.reason === 'error'
          p.byUser = false
          await nudge($, sessionId, p, tokens, threshold, problem, counted)
          return r
        }
        if (tokens === undefined || tokens < threshold) return r
        if (await startRequest($, sessionId, tokens, threshold, 'turn.complete')) await nudge($, sessionId, phase.get(sessionId)!, tokens, threshold)
      } catch (err) {
        await log($, `turn.complete error ${String(err)}`)
      }
      return r
    })
  })

  // Every tool runs. Its output lands in the next request, so it counts toward the projection;
  // past the threshold the result carries the request in its context, which the model reads
  // after the result and the person never sees.
  on('tool.call', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId) return r
    if (typeof r.text === 'string') unmeasured += Math.ceil(r.text.length / CHARS_PER_TOKEN)
    if (r.deny !== undefined) return r
    return serial(async () => {
      try {
        if (pending) return r
        const sessionId = await $.session.id()
        if (await skipReason($, sessionId)) return r
        await adoptSeeded($, sessionId)
        // The person's own session takes its baseline at its first tool call, before any request.
        if (sessionId !== seededSession) await recordStart($, sessionId, 'first tool call')
        let p = await phaseOf($, sessionId)
        const tokens = (await $.session.usage()).context.tokens
        const projected = (tokens ?? 0) + unmeasured
        const threshold = await thresholdFor($, sessionId)
        if (!p) {
          const isSeedTurn = sessionId === seededSession && floor === undefined
          if (tokens === undefined || isSeedTurn || projected < threshold) return r
          if (!await startRequest($, sessionId, projected, threshold, 'tool.call')) return r
          p = phase.get(sessionId)!
        }
        if (p.delivered) return r
        const text = await deliver($, sessionId, p, projected, threshold, `tool.call ${e.tool}`, !p.byUser)
        return { ...r, context: [...(r.context ?? []), text] }
      } catch (err) {
        await log($, `tool.call error ${String(err)}`)
      }
      return r
    })
  })

  // Bookkeeping only: what each response measured, and a seeded session's floor.
  on('turn.step', async function* ($, e, next) {
    if (!e.agentId && seededSession === undefined) {
      try { await adoptSeeded($, await $.session.id()) } catch {}
    }
    const before = unmeasured
    const seeding = !e.agentId && seededSession !== undefined && floor === undefined
    const r = yield* next(e)
    // The response measured everything up to its request; its own output is new, and so is
    // any tool output that landed while it streamed (core runs tools before the stream ends).
    if (!e.agentId && r.usage) unmeasured = unmeasured - before + r.usage.output_tokens
    // The seed turn's first request is the fresh session's true starting size. Measuring at
    // the end of that turn instead let a busy first turn (47k to 129k of reads) set the floor at 129k.
    if (seeding && r.usage) {
      await setFloor($, seededSession!, r.usage.input_tokens + r.usage.cache_read_input_tokens + r.usage.cache_creation_input_tokens, "seed turn's first request")
    }
    return r
  })

  // The band above the prompt. Yields to a survey, and passes when there is nothing to show.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!shown || e.props.hasSurvey) return next(e)
    return panelTree($.ui.resolve(e), shown, frame, () => hidePanel($))
  })

  // The seed row in the transcript: the handoff path drawn as a file: link, so a click opens it.
  // The stored message stays as submitted; only the drawing changes.
  on('ui.render', { component: 'UserMessage', props: { origin: { kind: 'plugin' } } }, async ($, e, next) => {
    const origin = e.props.origin
    if (origin.kind !== 'plugin' || origin.name !== $.plugin.name || !e.props.text.startsWith(SEED_PREFIX)) return next(e)
    const { Markdown } = $.ui.resolve(e)
    return <Markdown text={linkify(e.props.text)} />
  })

  // A prompt from the person while a request is pending: answered as usual, and the request
  // goes out again at the next tool result or turn end without using up a request. What they
  // type once the request reached the model, or between the sentinel and the seed, is carried
  // into the seed: /clear would otherwise erase it.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin && USER_ORIGINS.has(e.origin.kind)) {
      const note = e.command || !e.text.trim() ? undefined : e.text
      if (pending && note) pending.notes.push(note)
      try {
        await setNoProgress($, 0)
        if (pending) return next(e)
        const sessionId = await $.session.id()
        const p = phase.get(sessionId)
        if (p) {
          p.delivered = false
          p.byUser = true
          if (note && p.attempts > 0) p.notes.push(note)
        }
        // The pause panel's "send a message to resume" is done: the session can be asked again.
        // Its baseline is re-taken here, and it is not counted again at its next request.
        if (await $.store.get(`fired:${sessionId}`) === 'paused-no-progress') {
          await $.store.delete(`fired:${sessionId}`)
          await takeStart($, sessionId, 'resumed by the person', true)
          await log($, `resumed session=${sessionId}: a prompt from the person`)
          hidePanel($)
        }
      } catch (err) {
        await log($, `prompt.submit error ${String(err)}`)
      }
    }
    return next(e)
  })

  on('classic.SessionStart', async ($, e, next) => {
    const r = await next(e)
    // A /clear of the person's own leaves no handoff to report; the panel from the last one goes too.
    if (e.source === 'clear' && !pending && shown) hidePanel($)
    if (e.source !== 'clear' || !pending) return r
    const p = pending
    pending = undefined
    try {
      const newSession = await $.session.id()
      seededSession = newSession
      adoptChecked = newSession
      floor = undefined
      unmeasured = 0
      await $.store.set(`fired:${p.oldSession}`, `seeded:${newSession}`)
      const own = await storedLineage($, p.oldSession)
      // A session with no lineage started its chain at depth 1; one seeded before depth existed stays unknown.
      const prior = own ? own.depth : 1
      chain = own?.chain ?? p.oldSession
      await $.store.set(`lineage:${newSession}`, { from: p.oldSession, chain, depth: prior !== undefined ? prior + 1 : undefined })
      if (noProgress) await $.store.set(`noprogress:${chain}`, noProgress)
      startKnown = newSession
      await takeStart($, newSession, 'seeded')
      // The old session is done with: its baseline and floor go, so the shared store does not grow.
      await $.store.delete(`start:${p.oldSession}`)
      await $.store.delete(`floor:${p.oldSession}`)
      handedFrom = { tokens: p.tokens, link: `file://${p.path}` }
      steps($, [{ mark: 'done', text: 'handoff written' }, { mark: 'done', text: 'cleared' }, { mark: 'spin', text: 'starting the fresh session' }])
      // One line on screen: the resume line the handoff skills understand. The model reads the file.
      const text = seedText({ oldSession: p.oldSession, skill: p.skill, path: p.path, marker: p.marker, notes: p.notes })
      await log($, `seeding new=${newSession} from=${p.oldSession} skill=${p.skill} path=${p.path}${p.marker ? ` marker=${p.marker.trim()}` : ''}${p.notes.length ? ` notes=${p.notes.length}` : ''}`)
      $.prompt.submit({ text }).catch((err: unknown) => {
        handedFrom = undefined
        failed($, 'the seed prompt was rejected', `paste this to carry on: Use ${p.skill} to resume from ${p.path}`)
        return log($, `seed rejected ${String(err)}`)
      })
    } catch (err) {
      await log($, `seed error ${String(err)}`)
    }
    return r
  })
}
