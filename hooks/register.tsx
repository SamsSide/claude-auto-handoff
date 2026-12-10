import type { EngineInterface, Register, Timer } from 'claude-code'
import { isSpinning, panelTree } from './panel.tsx'
import type { Line, Panel } from './panel.tsx'
import { BRIEF_DIR, DEFAULTS, GIVE_UP_MARGIN, MAX_REQUESTS, MIN_HEADROOM, SEED_PREFIX, k, linkify, parseConfig } from './config.ts'
import type { Config } from './config.ts'
import { requestText } from './protocol.ts'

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

// A session asked for its handoff. attempts: requests sent so far. delivered: the latest request
// reached the model; a prompt from the person clears it, so the request goes out again.
// problem: why the last sentinel was not usable, for the next request.
type Phase = { state: 'requested'; attempts: number; delivered: boolean; problem?: string }

// Module variables survive /clear; $.state does not. The store mirrors what must survive a hot
// reload: fired:<session> is requested:<attempts> | clearing | seeded:<new> | gave-up |
// paused-no-progress | skipped-<reason>.
const phase = new Map<string, Phase>()
let seededSession: string | undefined
let floor: number | undefined
// The handoff the fresh session came from, until its first request is measured and shown on the panel.
let handedFrom: { tokens: number; link?: string } | undefined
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

// The session's request, from memory or, after a hot reload, from its store marker.
async function phaseOf($: EngineInterface, sessionId: string): Promise<Phase | undefined> {
  const known = phase.get(sessionId)
  if (known) return known
  const fired = await $.store.get(`fired:${sessionId}`)
  const m = typeof fired === 'string' ? /^requested:(\d+)$/.exec(fired) : null
  if (!m) return undefined
  const restored: Phase = { state: 'requested', attempts: Number(m[1]), delivered: false }
  phase.set(sessionId, restored)
  await log($, `request restored session=${sessionId} attempts=${restored.attempts} (mod reloaded)`)
  return restored
}

// Puts the session in `requested`, unless a kill switch, print mode or an earlier outcome says
// no. Returns whether it did. The request itself goes out with deliver().
async function startRequest($: EngineInterface, sessionId: string, tokens: number, threshold: number, via: string): Promise<boolean> {
  if (phase.has(sessionId) || await $.store.get(`fired:${sessionId}`)) return false
  const skip = await paneVar($) ?? (await isPrintMode($) ? 'print-mode' : undefined)
  if (skip) {
    await $.store.set(`fired:${sessionId}`, `skipped-${skip}`)
    await log($, `skip ${skip} session=${sessionId} tokens=${tokens}`)
    return false
  }
  phase.set(sessionId, { state: 'requested', attempts: 0, delivered: false })
  await $.store.set(`fired:${sessionId}`, 'requested:0')
  await log($, `threshold session=${sessionId} tokens=${tokens} threshold=${threshold} via=${via}`)
  showPanel($, { header: { mark: 'spin', text: `auto-handoff · ${k(tokens)} / ${k(threshold)}` }, steps: [{ mark: 'spin', text: 'handoff requested' }] },
    `context ${k(tokens)} is past ${k(threshold)}: handoff requested`)
  return true
}

// The next request's text; counts it and marks it delivered.
async function deliver($: EngineInterface, sessionId: string, p: Phase, tokens: number, threshold: number, via: string): Promise<string> {
  p.attempts++
  p.delivered = true
  await $.store.set(`fired:${sessionId}`, `requested:${p.attempts}`)
  await log($, `request ${p.attempts}/${MAX_REQUESTS} session=${sessionId} tokens=${tokens} via=${via}${p.problem ? ` problem=${p.problem}` : ''}`)
  if (p.attempts > 1) steps($, [{ mark: 'spin', text: `handoff requested (${p.attempts} of ${MAX_REQUESTS})` }])
  return requestText({ tokens, threshold, attempt: p.attempts, problem: p.problem })
}

// At a turn's end with no usable sentinel: ask again as a prompt, or give up.
async function nudge($: EngineInterface, sessionId: string, p: Phase, tokens: number | undefined, threshold: number, problem?: string) {
  if (problem) p.problem = problem
  if (p.attempts >= MAX_REQUESTS || (p.attempts > 0 && tokens !== undefined && tokens >= threshold + GIVE_UP_MARGIN)) {
    phase.delete(sessionId)
    await $.store.set(`fired:${sessionId}`, 'gave-up')
    await log($, `gave up session=${sessionId} after ${p.attempts} requests tokens=${tokens}${p.problem ? ` last problem=${p.problem}` : ''}`)
    failed($, 'the session did not write a handoff', 'the context-check hook takes over from here')
    return
  }
  const text = await deliver($, sessionId, p, tokens ?? 0, threshold, 'prompt')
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
    try {
      if (e.agentId) return r // subagent turns fire turn.complete too
      const tokens = (await $.session.usage()).context.tokens
      const sessionId = await $.session.id()
      if (sessionId === seededSession && floor === undefined && tokens !== undefined) {
        // Fallback only: turn.step sets the floor from the seed turn's first response. Reached
        // when that response carried no usage.
        floor = tokens
        await log($, `floor set at turn end session=${sessionId} tokens=${tokens} (first response carried no usage)`)
        showHandedOff($, tokens)
        await warnTightThreshold($, sessionId)
        return r
      }
      const threshold = await thresholdFor($, sessionId)
      const p = await phaseOf($, sessionId)
      if (p) {
        // An interrupt is the person stepping in: not a failed attempt. The request waits.
        if (e.reason === 'aborted') return r
        await nudge($, sessionId, p, tokens, threshold)
        return r
      }
      if (tokens === undefined || tokens < threshold) return r
      if (await startRequest($, sessionId, tokens, threshold, 'turn.complete')) await nudge($, sessionId, phase.get(sessionId)!, tokens, threshold)
    } catch (err) {
      await log($, `turn.complete error ${String(err)}`)
    }
    return r
  })

  // Every tool runs. Its output lands in the next request, so it counts toward the projection;
  // past the threshold the result carries the request in its context, which the model reads
  // after the result and the person never sees.
  on('tool.call', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId) return r
    if (typeof r.text === 'string') unmeasured += Math.ceil(r.text.length / CHARS_PER_TOKEN)
    if (r.deny !== undefined) return r
    try {
      const sessionId = await $.session.id()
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
      const text = await deliver($, sessionId, p, projected, threshold, `tool.call ${e.tool}`)
      return { ...r, context: [...(r.context ?? []), text] }
    } catch (err) {
      await log($, `tool.call error ${String(err)}`)
    }
    return r
  })

  // Bookkeeping only: what each response measured, and a seeded session's floor.
  on('turn.step', async function* ($, e, next) {
    const before = unmeasured
    const seeding = !e.agentId && seededSession !== undefined && floor === undefined
    const r = yield* next(e)
    // The response measured everything up to its request; its own output is new, and so is
    // any tool output that landed while it streamed (core runs tools before the stream ends).
    if (!e.agentId && r.usage) unmeasured = unmeasured - before + r.usage.output_tokens
    // The seed turn's first request is the fresh session's true starting size. Measuring at
    // the end of that turn instead let a busy first turn (47k to 129k of reads) set the floor at 129k.
    if (seeding && r.usage) {
      floor = r.usage.input_tokens + r.usage.cache_read_input_tokens + r.usage.cache_creation_input_tokens
      await log($, `floor session=${seededSession} tokens=${floor} (seed turn's first request)`)
      showHandedOff($, floor)
      await warnTightThreshold($, seededSession!)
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
  // goes out again at the next tool result or turn end.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin && USER_ORIGINS.has(e.origin.kind)) {
      try {
        const p = phase.get(await $.session.id())
        if (p) p.delivered = false
      } catch (err) {
        await log($, `prompt.submit error ${String(err)}`)
      }
    }
    return next(e)
  })

  on('classic.SessionStart', async ($, e, next) => {
    const r = await next(e)
    // A /clear of the person's own leaves no handoff to report; the panel from the last one goes too.
    if (e.source === 'clear' && shown) hidePanel($)
    return r
  })
}
