import { describe, expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'
import type { On, SessionMessage } from 'claude-code'
import { extractFacts, userText } from '../hooks/brief.ts'
import { fingerprint } from '../hooks/progress.ts'

type Calls = {
  steps: number; cleared: number; seeded: string[]; written: Record<string, string>; tokens: number; toasts: string[]
  ran: number; store: Record<string, unknown>; sessionId: string; cwd: string
  // What `git` answers in the session's cwd; 'none' is not a repository.
  git: Git | 'none'; gitRuns: string[][]; messages: SessionMessage[]
}
type Git = { head: string; diff: string; status: string }

const BASIC: SessionMessage[] = [
  { role: 'user', text: 'please refactor the parser', toolUses: [] },
  { role: 'assistant', text: 'on it', toolUses: [{ tool_use_id: 'r1', tool: 'Read', input: { file_path: 'src/parser.ts' } }] },
]

const msg = (role: 'user' | 'assistant', text: string, toolUses: SessionMessage['toolUses'] = []): SessionMessage => ({ role, text, toolUses })
const bash = (command: string, text?: string, isError?: true) => ({ tool_use_id: 'b', tool: 'Bash', input: { command }, ...(text === undefined ? {} : { text }), ...(isError ? { isError } : {}) })
const edit = (file_path: string, tool = 'Edit') => ({ tool_use_id: 'e', tool, input: { file_path } })

const TURN = { answer: 'ok', durationMs: 10, isAborted: false, turnId: 't1', reason: 'answer' } as const
const ABORTED = { answer: '', durationMs: 10, isAborted: true, turnId: 't1', reason: 'aborted' } as const
// The test runs under bun, which has timers; the hooks lib (es2023, no DOM) does not declare them.
declare const setTimeout: (fn: (...args: never[]) => void, ms: number) => unknown

// On Windows the engine hands fs hooks "/home/test/x" as "D:\home\test\x";
// the fake file store keys on the POSIX spelling either way.
const posix = (p: string) => p.replace(/^[A-Za-z]:/, '').replace(/\\/g, '/')
const LOG = '/home/test/.claude/state/auto-handoff/auto-handoff.log'

type Opts = {
  tokens: number; files?: Record<string, string>; env?: Record<string, string>; messages?: SessionMessage[]; toolChars?: number
  store?: Record<string, unknown>; stepUsage?: boolean; clearDenied?: boolean; git?: Git | 'none'; surfaces?: readonly ('terminal' | 'desktop' | 'mobile' | 'vscode')[]; sessionId?: string
  // A file's mtime; a file not named here was written just now.
  mtimes?: Record<string, number>
  // A store write of this value fails, as a lock timeout would.
  failSetValue?: unknown
}

// The engine beneath the plugin: everything the mod calls, answered from memory.
function engine(on: On, opts: Opts): Calls {
  const calls: Calls = { steps: 0, cleared: 0, seeded: [], written: {}, tokens: opts.tokens, toasts: [], ran: 0, store: { ...(opts.store ?? {}) }, sessionId: opts.sessionId ?? 'old-session', cwd: '/home/test/proj',
    git: opts.git ?? { head: 'aaa111', diff: '', status: '' }, gitRuns: [], messages: opts.messages ?? BASIC }
  let clears = 0
  mock.env(on, { HOME: '/home/test', ...(opts.env ?? {}) })
  clock = mock.clock(on) // the panel's spinner and collapse timers
  on('session.surfaces', async () => ({ value: opts.surfaces ?? ['terminal'] }))
  on('session.info', async () => ({ value: { platform: 'linux' } as never }))
  on('ui.render', { component: 'AbovePrompt' }, async ($, e) => { // the engine draws nothing in the band
    const { Box } = $.ui.resolve(e)
    return <Box />
  })
  // The mod's store, readable by the test.
  on('store.get', async (_$, e) => ({ value: calls.store[e.key] }))
  on('store.set', async (_$, e) => {
    if (opts.failSetValue !== undefined && e.value === opts.failSetValue) throw new Error('store lock timeout')
    calls.store[e.key] = e.value
    return { value: undefined }
  })
  on('store.delete', async (_$, e) => {
    delete calls.store[e.key]
    return { value: undefined }
  })
  on('turn.complete', async () => ({ text: 'ok' }))
  on('session.usage', async () => ({ value: { startedAt: 0, context: { tokens: calls.tokens, window: 1_000_000 }, rateLimits: [] } }))
  on('session.id', async () => ({ value: calls.sessionId }))
  on('session.cwd', async () => ({ value: calls.cwd }))
  on('fs.stat', async (_$, e) => {
    const path = posix(e.path)
    const text = calls.written[path] ?? opts.files?.[path]
    if (text === undefined) throw new Error(`stat ${e.path} failed: ENOENT`)
    return { value: { kind: 'file', size: text.length, mtimeMs: opts.mtimes?.[path] ?? Date.now(), isLink: false } }
  })
  on('fs.read', async (_$, e) => {
    const path = posix(e.path)
    const text = calls.written[path] ?? opts.files?.[path]
    if (text === undefined) throw new Error(`ENOENT ${e.path}`)
    return { value: text }
  })
  on('session.messages', async () => ({ value: calls.messages }))
  on('fs.write', async (_$, e) => {
    calls.written[posix(e.path)] = e.text
    return { value: undefined }
  })
  on('process.run', async (_$, e) => {
    if (e.argv[0] === 'git') {
      calls.gitRuns.push([...e.argv, `cwd=${e.init?.cwd}`])
      const g = calls.git
      const sub = e.argv.slice(1).find(a => !a.startsWith('-'))
      const out = g === 'none' ? undefined : sub === 'rev-parse' ? `${g.head}\n` : sub === 'diff' ? g.diff : sub === 'status' ? g.status : ''
      return { value: { exitCode: out === undefined ? 128 : 0, stdout: out ?? '', stderr: out === undefined ? 'fatal: not a git repository' : '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    // The log's `sh` append is kept in the file store.
    if (e.argv[0] === 'sh' && e.argv[2]?.includes('>> "$2"')) {
      const path = posix(e.argv[5] ?? '')
      calls.written[path] = `${calls.written[path] ?? ''}${e.argv[4]}\n`
    }
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('ui.toast', async (_$, e) => {
    calls.toasts.push(e.text)
    return { value: undefined }
  })
  on('command.run', async () => {
    if (opts.clearDenied) throw new Error('not now')
    calls.cleared++
    calls.sessionId = `new-session-${++clears}`
    return {}
  })
  on('prompt.submit', async (_$, e) => {
    calls.seeded.push(e.text)
    return { text: e.text }
  })
  on('classic.SessionStart', async () => ({}))
  // The real request. stepUsage: the response reports the request's size, as the real engine does.
  on('turn.step', async function* (_$, e) {
    calls.steps++
    const usage = opts.stepUsage ? { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: calls.tokens - 10, cache_creation_input_tokens: 0 } as never : null
    if (usage) yield { kind: 'text', index: 0, text: 'reading' }
    yield { kind: 'stop', stopReason: 'tool_use', usage }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'tool_use', usage }
  })
  on('tool.call', async () => (calls.ran++, { result: { content: '' }, text: 'x'.repeat(opts.toolChars ?? 0) }))
  return calls
}

const STEP = { turnId: 't1', index: 1, model: 'claude-fable-5-1', messageCount: 10 }

// Runs one model request through the chain and returns the chunks that came out.
async function step($: TestBody extends (...a: infer A) => unknown ? A[0] : never, index = 1) {
  const chunks: { kind: string; text?: string }[] = []
  for await (const c of $.turn.step({ ...STEP, index })) chunks.push(c)
  return chunks
}

let clock: ReturnType<typeof mock.clock>

const mountBand = ($: Parameters<TestBody>[0]) =>
  $.ui.mount({ plugin: 'auto-handoff', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false, isWorking: false, maxRows: 20, bodyColumns: 120 } as never })

// Every string in a drawn tree, in order: Text children, a Markdown's text, a Button's label.
const textOf = (n: unknown): string => typeof n === 'string' ? n
  : Array.isArray(n) ? n.map(textOf).join('')
  : n && typeof n === 'object' ? Object.entries(n).map(([k, v]) => k === 'children' || k === 'text' || k === 'label' || k === 'props' ? textOf(v) : '').join('')
  : ''

// The band above the prompt as drawn, flattened to its text; '' when the mod draws nothing.
async function band($: Parameters<TestBody>[0]): Promise<string> {
  const ui = await mountBand($)
  try {
    return textOf(await ui.drawn())
  } finally {
    await ui.unmount()
  }
}

async function settle(check: () => boolean) {
  for (let i = 0; i < 50 && !check(); i++) await new Promise(r => setTimeout(r, 10))
}

// What the model reads after a tool's result: the mod's request rides here.
const contextOf = (r: { context?: readonly string[] }) => [...(r.context ?? [])]
// The handoff requests the mod submitted as prompts.
const requests = (calls: Calls) => calls.seeded.filter(t => t.startsWith('[auto-handoff] AUTO HANDOFF:'))
const logOf = (calls: Calls) => calls.written[LOG] ?? ''

describe('requesting the handoff', () => {
  test('below the threshold nothing is requested', async ($, on) => {
    const calls = engine(on, { tokens: 250_000 })
    const r = await $.tool.call({ tool: 'Read', file_path: '/a.txt' })
    await $.turn.complete(TURN)
    await settle(() => false)
    expect(contextOf(r)).toEqual([])
    expect(calls.seeded).toEqual([])
    expect(calls.store['fired:old-session']).toBeUndefined()
  })

  test('past the threshold the next tool result carries the request, once', async ($, on) => {
    const calls = engine(on, { tokens: 310_000 })
    const first = await $.tool.call({ tool: 'Read', file_path: '/a.txt' })
    const second = await $.tool.call({ tool: 'Read', file_path: '/b.txt' })
    expect(contextOf(first).length).toBe(1)
    expect(contextOf(first)[0]).toContain('AUTO HANDOFF')
    expect(contextOf(first)[0]).toContain('310k')
    expect(contextOf(second)).toEqual([])
    expect(calls.ran).toBe(2) // nothing denied
    expect(calls.store['fired:old-session']).toBe('requested:1')
    expect(requests(calls)).toEqual([])
  })

  test('tool output that pushes the projection past the threshold triggers the request', async ($, on) => {
    const calls = engine(on, { tokens: 290_000, toolChars: 80_000 }) // ~20k of output
    const r = await $.tool.call({ tool: 'Read', file_path: '/big.txt' })
    expect(contextOf(r)[0]).toContain('AUTO HANDOFF')
    expect(calls.ran).toBe(1)
  })

  test('a turn that ends past the threshold with no tool call submits the request as a prompt', async ($, on) => {
    const calls = engine(on, { tokens: 310_000 })
    await $.turn.complete({ ...TURN, answer: 'ok' })
    await settle(() => calls.seeded.length > 0)
    expect(requests(calls).length).toBe(1)
    expect(calls.seeded[0]?.startsWith('[auto-handoff] AUTO HANDOFF:')).toBe(true)
    expect(calls.store['fired:old-session']).toBe('requested:1')
  })

  test('a request delivered in a tool result is not sent again at the end of that turn unless it went unanswered', async ($, on) => {
    const calls = engine(on, { tokens: 310_000 })
    await $.tool.call({ tool: 'Read', file_path: '/a.txt' })
    await $.turn.complete(TURN) // the turn ended without the sentinel: a re-nudge, request 2
    await settle(() => calls.seeded.length > 0)
    expect(requests(calls).length).toBe(1)
    expect(requests(calls)[0]).toContain('request 2 of 3')
  })

  test('no sentinel at turn end: re-nudge, then give up after 3', async ($, on) => {
    const calls = engine(on, { tokens: 310_000 })
    await $.turn.complete(TURN) // request 1
    await settle(() => requests(calls).length === 1)
    await $.turn.complete(TURN) // request 2
    await settle(() => requests(calls).length === 2)
    await $.turn.complete(TURN) // request 3
    await settle(() => requests(calls).length === 3)
    expect(requests(calls)[1]).toContain('request 2 of 3')
    expect(requests(calls)[2]).toContain('request 3 of 3')
    await $.turn.complete(TURN)
    await settle(() => false)
    expect(requests(calls).length).toBe(3)
    expect(calls.store['fired:old-session']).toBe('gave-up')
    expect(await band($)).toContain('did not write a handoff')
    expect(logOf(calls)).toContain('gave up')
    // Given up for good: a later turn past the line asks nothing.
    await $.tool.call({ tool: 'Read', file_path: '/a.txt' }).then(r => expect(contextOf(r)).toEqual([]))
    await $.turn.complete(TURN)
    await settle(() => false)
    expect(requests(calls).length).toBe(3)
  })

  test('give up once context passes threshold + 150k', async ($, on) => {
    const calls = engine(on, { tokens: 310_000 })
    await $.turn.complete(TURN)
    await settle(() => requests(calls).length === 1)
    calls.tokens = 460_000
    await $.turn.complete(TURN)
    await settle(() => false)
    expect(requests(calls).length).toBe(1)
    expect(calls.store['fired:old-session']).toBe('gave-up')
  })

  test('an interrupted turn neither re-nudges nor counts', async ($, on) => {
    const calls = engine(on, { tokens: 310_000 })
    await $.turn.complete(TURN)
    await settle(() => requests(calls).length === 1)
    await $.turn.complete(ABORTED)
    await settle(() => false)
    expect(requests(calls).length).toBe(1)
    expect(calls.store['fired:old-session']).toBe('requested:1')
  })

  test('a prompt from Sam while requested is answered and the request redelivered', async ($, on) => {
    const calls = engine(on, { tokens: 310_000 })
    const first = await $.tool.call({ tool: 'Read', file_path: '/a.txt' })
    expect(contextOf(first).length).toBe(1)
    const r = await $.prompt.submit({ text: 'what about X?', origin: { kind: 'composer' } } as never)
    expect(r.text).toBe('what about X?')
    const next = await $.tool.call({ tool: 'Read', file_path: '/b.txt' })
    expect(contextOf(next)[0]).toContain('AUTO HANDOFF')
    expect(calls.ran).toBe(2)
  })

  test('a plugin prompt does not count as Sam: the request is not redelivered', async ($, on) => {
    engine(on, { tokens: 310_000 })
    await $.tool.call({ tool: 'Read', file_path: '/a.txt' })
    await $.prompt.submit({ text: 'from a plugin', origin: { kind: 'plugin', name: 'other' } } as never)
    const next = await $.tool.call({ tool: 'Read', file_path: '/b.txt' })
    expect(contextOf(next)).toEqual([])
  })

  test('AUTO_HANDOFF_TOKENS sets the line', async ($, on) => {
    const calls = engine(on, { tokens: 25_000, env: { AUTO_HANDOFF_TOKENS: '20000' } })
    await $.turn.complete(TURN)
    await settle(() => calls.seeded.length > 0)
    expect(requests(calls).length).toBe(1)
  })

  test('the threshold userConfig field sets the line', { options: { threshold: 250_000 } }, async ($, on) => {
    const calls = engine(on, { tokens: 260_000 })
    await $.turn.complete(TURN)
    await settle(() => calls.seeded.length > 0)
    expect(requests(calls).length).toBe(1)
    expect(requests(calls)[0]).toContain('threshold 250k')
  })

  test('AUTO_HANDOFF_TOKENS overrides the threshold field', { options: { threshold: 250_000 } }, async ($, on) => {
    const calls = engine(on, { tokens: 320_000, env: { AUTO_HANDOFF_TOKENS: '350000' } })
    await $.turn.complete(TURN)
    await settle(() => false)
    expect(calls.seeded).toEqual([])
  })

  for (const [name, opts] of [
    ['AUTO_HANDOFF_DISABLE', { env: { AUTO_HANDOFF_DISABLE: '1' } }],
    ['DISABLE_AUTO_COMPACT', { env: { DISABLE_AUTO_COMPACT: '1' } }],
    ['print mode', { surfaces: [] }],
  ] as const) {
    test(`kill switches and print mode: ${name} means nothing requested`, async ($, on) => {
      const calls = engine(on, { tokens: 400_000, ...opts })
      const r = await $.tool.call({ tool: 'Read', file_path: '/a.txt' })
      await $.turn.complete(TURN)
      await settle(() => false)
      expect(contextOf(r)).toEqual([])
      expect(calls.seeded).toEqual([])
      expect(calls.ran).toBe(1)
      expect(logOf(calls)).toContain('skip')
      // Inactive: no git, and nothing in the shared store.
      expect(calls.gitRuns).toEqual([])
      expect(calls.store).toEqual({})
    })
  }

  test('print mode is logged by name', async ($, on) => {
    const calls = engine(on, { tokens: 400_000, surfaces: [] })
    await $.turn.complete(TURN)
    await settle(() => false)
    expect(logOf(calls)).toContain('skip print-mode')
  })

  test('subagent tool calls and turns are ignored', async ($, on) => {
    const calls = engine(on, { tokens: 400_000 })
    const r = await $.tool.call({ tool: 'Read', file_path: '/a.txt', agentId: 'sub-1' } as never)
    await $.turn.complete({ ...TURN, agentId: 'sub-1' })
    await settle(() => false)
    expect(contextOf(r)).toEqual([])
    expect(calls.seeded).toEqual([])
    expect(calls.store['fired:old-session']).toBeUndefined()
  })

  test('the request survives a hot reload: a stored requested marker is picked up again', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, store: { 'fired:old-session': 'requested:2' } })
    await $.turn.complete(TURN)
    await settle(() => calls.seeded.length > 0)
    expect(requests(calls)[0]).toContain('request 3 of 3')
  })

  test('the panel says a handoff was requested', async ($, on) => {
    engine(on, { tokens: 310_000 })
    expect(await band($)).toBe('')
    await $.tool.call({ tool: 'Read', file_path: '/a.txt' })
    const drawn = await band($)
    expect(drawn).toContain('auto-handoff · 310k / 300k')
    expect(drawn).toContain('handoff requested')
  })

  test('parallel tool calls past the threshold start one request', async ($, on) => {
    const calls = engine(on, { tokens: 310_000 })
    const results = await Promise.all([1, 2, 3].map(i => $.tool.call({ tool: 'Read', file_path: `/${i}.txt` })))
    expect(results.filter(r => contextOf(r).length > 0).length).toBe(1)
    expect(calls.store['fired:old-session']).toBe('requested:1')
    expect(logOf(calls).match(/ threshold session=/g)?.length).toBe(1)
    expect(calls.ran).toBe(3)
  })

  test('the session the person started takes its git baseline before any request', async ($, on) => {
    const calls = engine(on, { tokens: 310_000 })
    await $.tool.call({ tool: 'Read', file_path: '/a.txt' })
    const log = logOf(calls)
    expect(log).toContain('start session=old-session')
    expect(log.indexOf('start session=old-session')).toBeLessThan(log.indexOf(' threshold session='))
  })

  test('prompts from the person while requested do not use up requests', async ($, on) => {
    const calls = engine(on, { tokens: 310_000 })
    await $.tool.call({ tool: 'Read', file_path: '/a.txt' }) // request 1
    for (let i = 0; i < 3; i++) {
      await $.prompt.submit({ text: `question ${i}`, origin: { kind: 'composer' } } as never)
      const r = await $.tool.call({ tool: 'Read', file_path: '/b.txt' })
      expect(contextOf(r)[0]).toContain('AUTO HANDOFF') // redelivered, not counted
      await $.turn.complete(TURN) // the person's turn ended: asked again, not counted
      await settle(() => requests(calls).length > i)
    }
    expect(calls.store['fired:old-session']).toBe('requested:1')
    expect(requests(calls).every(t => !t.includes('request 2 of 3'))).toBe(true)
    await $.turn.complete(TURN) // a turn of the mod's own that ended without the sentinel counts
    await settle(() => requests(calls).length > 3)
    expect(calls.store['fired:old-session']).toBe('requested:2')
    expect(requests(calls).at(-1)).toContain('request 2 of 3')
  })

  test('a turn that ended in an API error uses up a request, even after a prompt from the person', async ($, on) => {
    const calls = engine(on, { tokens: 310_000 })
    await $.turn.complete(TURN) // request 1
    await settle(() => requests(calls).length === 1)
    await $.prompt.submit({ text: 'hello?', origin: { kind: 'composer' } } as never)
    await $.turn.complete({ ...TURN, reason: 'error' })
    await settle(() => requests(calls).length === 2)
    expect(calls.store['fired:old-session']).toBe('requested:2')
  })

  test('a /clear from the user without a pending handoff seeds nothing', async ($, on) => {
    const calls = engine(on, { tokens: 1_000 })
    await $.classic.SessionStart({ source: 'clear' })
    expect(calls.seeded.length).toBe(0)
  })
})

const HANDOFF = '/home/test/proj/docs/handoffs/main-x.md'
const SENT = `Written.\nAUTO-HANDOFF-READY: session-handoff ${HANDOFF}`
const handoffFile = (mode = 'attended') => ({ [HANDOFF]: `# Session handoff\n**Mode:** ${mode}\n\n## Next\n1. carry on\n` })
const seedsOf = (calls: Calls) => calls.seeded.filter(t => t.startsWith('[auto-handoff] ↪'))

// Request, the session reports its file, /clear, and the fresh session's SessionStart.
async function handOff($: Parameters<TestBody>[0], calls: Calls, answer = SENT) {
  const cleared = calls.cleared
  const seeds = seedsOf(calls).length
  await $.tool.call({ tool: 'Read', file_path: '/a.txt' }) // the request rides on this result
  await $.turn.complete({ ...TURN, answer })
  await settle(() => calls.cleared > cleared)
  if (calls.cleared === cleared) return
  await $.classic.SessionStart({ source: 'clear' })
  await settle(() => seedsOf(calls).length > seeds)
}

describe('clear and seed', () => {
  test('sentinel with an existing file: clear, then seed the resume line', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, files: handoffFile() })
    await $.tool.call({ tool: 'Read', file_path: '/a.txt' })
    await $.turn.complete({ ...TURN, answer: SENT })
    await settle(() => calls.cleared > 0)
    expect(calls.cleared).toBe(1)
    expect(calls.store['fired:old-session']).toBe('clearing')
    await $.classic.SessionStart({ source: 'clear' })
    await settle(() => seedsOf(calls).length > 0)
    expect(calls.seeded.at(-1)).toBe('[auto-handoff] ↪ Handoff from session old-sess. Use session-handoff to resume from /home/test/proj/docs/handoffs/main-x.md')
    expect(calls.store['fired:old-session']).toBe('seeded:new-session-1')
    expect(calls.store['lineage:new-session-1']).toEqual({ from: 'old-session', chain: 'old-session', depth: 2 })
    expect(requests(calls)).toEqual([]) // the request went out in the tool result only
    expect(logOf(calls)).toContain(`handoff written session=old-session skill=session-handoff path=${HANDOFF}`)
  })

  test('overnight and unattended handoffs carry their marker', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, files: handoffFile('overnight — finish the parser; no pushes') })
    await handOff($, calls)
    expect(seedsOf(calls).at(-1)).toEndWith(`resume from ${HANDOFF} Overnight mode.`)
  })

  test('an unattended handoff carries its marker', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, files: handoffFile('unattended (relay 1 of 6)') })
    await handOff($, calls)
    expect(seedsOf(calls).at(-1)).toEndWith(`resume from ${HANDOFF} Unattended mode.`)
  })

  test('a sentinel naming a missing file re-nudges with the reason', async ($, on) => {
    const calls = engine(on, { tokens: 310_000 })
    await $.tool.call({ tool: 'Read', file_path: '/a.txt' })
    await $.turn.complete({ ...TURN, answer: SENT })
    await settle(() => calls.seeded.length > 0)
    expect(calls.cleared).toBe(0)
    expect(requests(calls).at(-1)).toContain(`handoff file not found: ${HANDOFF}`)
    expect(requests(calls).at(-1)).toContain('request 2 of 3')
    // The next plain miss does not repeat the old reason.
    await $.turn.complete(TURN)
    await settle(() => requests(calls).length > 1)
    expect(requests(calls).at(-1)).toContain('request 3 of 3')
    expect(requests(calls).at(-1)).not.toContain('not found')
  })

  test('an empty handoff file counts as missing', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, files: { [HANDOFF]: '  \n' } })
    await $.tool.call({ tool: 'Read', file_path: '/a.txt' })
    await $.turn.complete({ ...TURN, answer: SENT })
    await settle(() => calls.seeded.length > 0)
    expect(calls.cleared).toBe(0)
    expect(requests(calls).at(-1)).toContain('handoff file not found')
  })

  test('a malformed sentinel re-nudges with what was wrong', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, files: handoffFile() })
    await $.tool.call({ tool: 'Read', file_path: '/a.txt' })
    await $.turn.complete({ ...TURN, answer: 'AUTO-HANDOFF-READY: session-handoff docs/handoffs/main-x.md' })
    await settle(() => calls.seeded.length > 0)
    expect(calls.cleared).toBe(0)
    expect(requests(calls).at(-1)).toContain('path is not absolute')
  })

  test('a sentinel quoted mid-line is not the sentinel', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, files: handoffFile() })
    await $.tool.call({ tool: 'Read', file_path: '/a.txt' })
    await $.turn.complete({ ...TURN, answer: `I will end with \`AUTO-HANDOFF-READY: session-handoff ${HANDOFF}\` once it is written.` })
    await settle(() => calls.seeded.length > 0)
    expect(calls.cleared).toBe(0)
    expect(requests(calls).length).toBe(1)
  })

  test('a sentinel before any request is ignored', async ($, on) => {
    const calls = engine(on, { tokens: 100_000, files: handoffFile() })
    await $.turn.complete({ ...TURN, answer: SENT })
    await settle(() => false)
    expect(calls.cleared).toBe(0)
    expect(calls.seeded).toEqual([])
  })

  test('a rejected /clear leaves the session requested, and the next turn asks again', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, files: handoffFile(), clearDenied: true })
    await $.tool.call({ tool: 'Read', file_path: '/a.txt' })
    await $.turn.complete({ ...TURN, answer: SENT })
    await settle(() => logOf(calls).includes('clear rejected'))
    expect(calls.store['fired:old-session']).toBe('requested:1')
    expect(await band($)).toContain('/clear was rejected')
    await $.turn.complete(TURN)
    await settle(() => requests(calls).length > 0)
    expect(requests(calls)[0]).toContain('request 2 of 3')
    expect(requests(calls)[0]).toContain('/clear was rejected')
  })

  test('a sentinel wrapped in backticks still hands off', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, files: handoffFile() })
    await handOff($, calls, `Written.\n\`AUTO-HANDOFF-READY: session-handoff ${HANDOFF}\``)
    expect(calls.cleared).toBe(1)
    expect(seedsOf(calls).at(-1)).toContain(`resume from ${HANDOFF}`)
  })

  test('a handoff in the fallback folder outside the project is accepted', async ($, on) => {
    const fallback = '/home/test/.claude/state/auto-handoff/handoffs/proj-2026-12-11-0100.md'
    const calls = engine(on, { tokens: 310_000, files: { [fallback]: '# Session handoff\n' } })
    await handOff($, calls, `AUTO-HANDOFF-READY: session-handoff ${fallback}`)
    expect(seedsOf(calls).at(-1)).toEndWith(`resume from ${fallback}`)
  })

  test('a handoff file older than the request is not accepted', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, files: handoffFile(), mtimes: { [HANDOFF]: Date.now() - 3_600_000 } })
    await $.tool.call({ tool: 'Read', file_path: '/a.txt' })
    await $.turn.complete({ ...TURN, answer: SENT })
    await settle(() => calls.seeded.length > 0)
    expect(calls.cleared).toBe(0)
    expect(requests(calls).at(-1)).toContain('handoff file is older than this request')
  })

  test('what the person types during the handoff is carried into the seed', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, files: handoffFile() })
    await $.tool.call({ tool: 'Read', file_path: '/a.txt' }) // request delivered
    await $.prompt.submit({ text: 'also fix the README', origin: { kind: 'composer' } } as never)
    await $.turn.complete({ ...TURN, answer: SENT })
    await settle(() => calls.cleared > 0)
    // Between the sentinel turn and the seed.
    await $.prompt.submit({ text: 'and push when done', origin: { kind: 'bridge' } } as never)
    await $.prompt.submit({ text: 'from a plugin', origin: { kind: 'plugin', name: 'other' } } as never)
    await $.classic.SessionStart({ source: 'clear' })
    await settle(() => seedsOf(calls).length > 0)
    expect(seedsOf(calls).at(-1)).toBe(`[auto-handoff] ↪ Handoff from session old-sess. Use session-handoff to resume from ${HANDOFF}`
      + '\n\nWhile the handoff ran, the user also said: also fix the README\n\nWhile the handoff ran, the user also said: and push when done')
  })

  test('a failed store write while clearing still queues /clear', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, files: handoffFile(), failSetValue: 'clearing' })
    await $.tool.call({ tool: 'Read', file_path: '/a.txt' })
    await $.turn.complete({ ...TURN, answer: SENT })
    await settle(() => calls.cleared > 0)
    expect(calls.cleared).toBe(1)
    await $.classic.SessionStart({ source: 'clear' })
    await settle(() => seedsOf(calls).length > 0)
    expect(seedsOf(calls).length).toBe(1)
  })

  test("the seed prunes the old session's git baseline", async ($, on) => {
    const calls = engine(on, { tokens: 310_000, files: handoffFile() })
    await handOff($, calls)
    expect(calls.store['start:old-session']).toBeUndefined()
    expect(calls.store['start:new-session-1']).toBeDefined()
  })

  test('a hot-reloaded seeded session is not requested again at once', async ($, on) => {
    // The reload wiped the module's memory of the seed; the store still has the lineage.
    const calls = engine(on, {
      tokens: 40_000, stepUsage: true, sessionId: 'new-1', env: { AUTO_HANDOFF_TOKENS: '50000' },
      store: { 'fired:old-session': 'seeded:new-1', 'lineage:new-1': { from: 'old-session', chain: 'old-session', depth: 2 } },
    })
    await step($, 0) // floor 40k: the line moves to 80k
    calls.tokens = 60_000
    const r = await $.tool.call({ tool: 'Read', file_path: '/a.txt' })
    await $.turn.complete(TURN)
    await settle(() => false)
    expect(contextOf(r)).toEqual([])
    expect(calls.seeded).toEqual([])
    calls.tokens = 85_000
    await $.turn.complete(TURN)
    await settle(() => calls.seeded.length > 0)
    expect(requests(calls).length).toBe(1)
  })

  test('a seeded session keeps its floor across a hot reload', async ($, on) => {
    const calls = engine(on, {
      tokens: 60_000, sessionId: 'new-1', env: { AUTO_HANDOFF_TOKENS: '50000' },
      store: { 'lineage:new-1': { from: 'old-session', chain: 'old-session', depth: 2 }, 'floor:new-1': 45_000 },
    })
    await $.turn.complete(TURN) // 60k: under 45k + 40k
    await settle(() => false)
    expect(calls.seeded).toEqual([])
    calls.tokens = 86_000
    await $.turn.complete(TURN)
    await settle(() => calls.seeded.length > 0)
    expect(requests(calls).length).toBe(1)
  })

  test('the seeded session gets 40k headroom above its floor', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, stepUsage: true, files: handoffFile() })
    await handOff($, calls)
    expect(calls.cleared).toBe(1)
    calls.tokens = 290_000
    await step($, 0) // the seed turn's first request: floor 290k, line 330k
    calls.tokens = 320_000
    const r = await $.tool.call({ tool: 'Read', file_path: '/a.txt' })
    await $.turn.complete(TURN)
    await settle(() => false)
    expect(contextOf(r)).toEqual([])
    expect(requests(calls)).toEqual([])
    calls.tokens = 335_000
    await $.turn.complete(TURN)
    await settle(() => requests(calls).length > 0)
    expect(requests(calls).length).toBe(1)
    expect(calls.store['fired:new-session-1']).toBe('requested:1')
  })

  test('a chain of handoffs keeps its lineage', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, stepUsage: true, files: handoffFile() })
    await handOff($, calls)
    calls.tokens = 40_000
    await step($, 0)
    calls.tokens = 310_000
    await handOff($, calls)
    expect(calls.cleared).toBe(2)
    expect(seedsOf(calls).at(-1)).toContain('Handoff from session new-sess')
    expect(calls.store['lineage:new-session-2']).toEqual({ from: 'new-session-1', chain: 'old-session', depth: 3 })
  })

  test('the panel walks requested → written → clearing → handed off, then collapses', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, stepUsage: true, files: handoffFile() })
    expect(await band($)).toBe('')
    await $.tool.call({ tool: 'Read', file_path: '/a.txt' })
    expect(await band($)).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] handoff requested/)
    await $.turn.complete({ ...TURN, answer: SENT })
    await settle(() => calls.cleared > 0)
    const clearing = await band($)
    expect(clearing).toContain('auto-handoff · 310k / 300k')
    expect(clearing).toContain('✓ handoff written')
    expect(clearing).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] clearing/)
    await clock.advance(100)
    expect(await band($)).not.toBe(clearing) // the spinner moved

    await $.classic.SessionStart({ source: 'clear' })
    await settle(() => seedsOf(calls).length > 0)
    expect(await band($)).toContain('✓ cleared')
    expect(await band($)).toContain('starting the fresh session')

    calls.tokens = 40_000
    await step($, 0) // the seed turn's first request
    const done = await band($)
    expect(done).toContain('✓ handed off · 310k → 40k')
    expect(done).toContain(`[open handoff](file://${HANDOFF})`)
    expect(done).not.toContain('Dismiss')
    await clock.advance(10_000)
    expect(await band($)).toBe('')
    expect(calls.toasts).toEqual([])
  })

  test('on the mobile app, which draws no band, the key moments go out as toasts', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, stepUsage: true, files: handoffFile(), surfaces: ['terminal', 'mobile'] })
    await handOff($, calls)
    calls.tokens = 40_000
    await step($, 0)
    await settle(() => calls.toasts.length > 1)
    expect(calls.toasts).toEqual(['context 310k is past 300k: handoff requested', '↪ handed off · 310k → 40k'])
  })

  test("the person's own /clear dismisses the panel and seeds nothing", async ($, on) => {
    const calls = engine(on, { tokens: 310_000 })
    await $.turn.complete(TURN)
    await settle(() => calls.seeded.length > 0)
    for (let i = 0; i < 3; i++) await $.turn.complete(TURN) // gives up: a sticky panel
    await settle(() => calls.store['fired:old-session'] === 'gave-up')
    expect(await band($)).toContain('did not write a handoff')
    await $.classic.SessionStart({ source: 'clear' })
    expect(await band($)).toBe('')
    expect(seedsOf(calls)).toEqual([])
  })
})

// One seeded session's life: its seed turn sets the floor, it grows past the line, and it is asked.
// Returns whether it was asked.
async function seededRound($: Parameters<TestBody>[0], calls: Calls, during?: () => void): Promise<boolean> {
  calls.tokens = 40_000
  await step($, 0)
  during?.()
  calls.tokens = 310_000
  const before = calls.store[`fired:${calls.sessionId}`]
  const r = await $.tool.call({ tool: 'Read', file_path: '/a.txt' })
  expect(before).toBeUndefined()
  return contextOf(r).length > 0
}

// The asked session reports its handoff; /clear and the fresh session's SessionStart follow.
async function reportAndSeed($: Parameters<TestBody>[0], calls: Calls) {
  const cleared = calls.cleared
  await $.turn.complete({ ...TURN, answer: SENT })
  await settle(() => calls.cleared > cleared)
  await $.classic.SessionStart({ source: 'clear' })
  await settle(() => seedsOf(calls).length >= calls.cleared)
}

const startOf = (calls: Calls, session: string) => calls.store[`start:${session}`] as { cwd: string; fp: string; byUser?: true }

describe('no-progress guard', () => {
  test('the start of each session is recorded from git in its cwd', async ($, on) => {
    const calls = engine(on, { tokens: 100_000, git: { head: 'aaa111', diff: '', status: '' } })
    await $.turn.complete(TURN)
    await settle(() => false)
    expect(startOf(calls, 'old-session').fp).toStartWith('aaa111:')
    expect(startOf(calls, 'old-session').cwd).toBe('/home/test/proj')
    expect(calls.gitRuns.map(a => a.slice(0, 3).join(' '))).toEqual(['git --no-optional-locks rev-parse', 'git --no-optional-locks diff', 'git --no-optional-locks status'])
    for (const flag of ['--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/']) expect(calls.gitRuns[1]).toContain(flag)
    expect(calls.gitRuns.every(a => a.at(-1) === 'cwd=/home/test/proj')).toBe(true)
    await $.turn.complete(TURN)
    expect(calls.gitRuns.length).toBe(3) // once per session
  })

  test('two seeded sessions with no progress pause the chain', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, stepUsage: true, files: handoffFile() })
    await handOff($, calls) // the first session: not checked
    expect(startOf(calls, 'new-session-1').fp).toStartWith('aaa111:')
    expect(await seededRound($, calls)).toBe(true) // first seeded session, no progress: still asked
    await reportAndSeed($, calls)
    expect(await seededRound($, calls)).toBe(false) // second in a row: paused
    await $.turn.complete(TURN)
    await settle(() => false)
    expect(requests(calls)).toEqual([])
    expect(calls.store['fired:new-session-2']).toBe('paused-no-progress')
    expect(await band($)).toContain('made no progress')
    expect(logOf(calls)).toContain('paused')
  })

  test("a subagent's commit counts as progress", async ($, on) => {
    const calls = engine(on, { tokens: 310_000, stepUsage: true, files: handoffFile() })
    await handOff($, calls)
    // No main-thread edits; HEAD moved (a background agent committed).
    expect(await seededRound($, calls, () => { calls.git = { head: 'bbb222', diff: '', status: '' } })).toBe(true)
    await reportAndSeed($, calls)
    // The counter was reset, so one more session without progress is still asked.
    expect(await seededRound($, calls)).toBe(true)
  })

  test('a working-tree change counts as progress; a new handoff file does not', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, stepUsage: true, files: handoffFile() })
    await handOff($, calls)
    expect(await seededRound($, calls, () => { calls.git = { head: 'aaa111', diff: '', status: '?? docs/handoffs/main-2.md' } })).toBe(true)
    await reportAndSeed($, calls)
    // Only a handoff file changed in the first seeded session, so this is the second without progress.
    expect(await seededRound($, calls)).toBe(false)
  })

  test('a typed prompt resets the guard', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, stepUsage: true, files: handoffFile() })
    await handOff($, calls)
    expect(await seededRound($, calls)).toBe(true) // one handoff with no progress
    await reportAndSeed($, calls)
    await $.prompt.submit({ text: 'keep going', origin: { kind: 'composer' } } as never)
    expect(await seededRound($, calls)).toBe(true) // still asked, not paused
  })

  test('a prompt from Sam lifts a pause', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, stepUsage: true, files: handoffFile() })
    await handOff($, calls)
    await seededRound($, calls)
    await reportAndSeed($, calls)
    expect(await seededRound($, calls)).toBe(false)
    await $.prompt.submit({ text: 'carry on', origin: { kind: 'bridge' } } as never)
    expect(await band($)).toBe('')
    expect(calls.store['fired:new-session-2']).toBeUndefined()
    const r = await $.tool.call({ tool: 'Read', file_path: '/b.txt' })
    expect(contextOf(r)[0]).toContain('AUTO HANDOFF')
  })

  test('parallel tool calls in a seeded session count the guard once', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, stepUsage: true, files: handoffFile() })
    await handOff($, calls)
    calls.tokens = 40_000
    await step($, 0)
    calls.tokens = 310_000
    const results = await Promise.all([1, 2].map(i => $.tool.call({ tool: 'Read', file_path: `/${i}.txt` })))
    expect(results.filter(r => contextOf(r).length > 0).length).toBe(1)
    expect(calls.store['fired:new-session-1']).toBe('requested:1')
    expect(calls.store['noprogress:old-session']).toBe(1)
    expect(await band($)).not.toContain('paused')
  })

  test('after the person lifts a pause, the resumed session is not counted again', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, stepUsage: true, files: handoffFile() })
    await handOff($, calls)
    await seededRound($, calls) // seeded 1: no progress (1)
    await reportAndSeed($, calls)
    expect(await seededRound($, calls)).toBe(false) // seeded 2: no progress (2): paused
    expect(calls.store['noprogress:old-session']).toBe(2)
    calls.git = { head: 'aaa111', diff: '', status: ' M src/late.ts' } // worked on after the pause
    await $.prompt.submit({ text: 'carry on', origin: { kind: 'composer' } } as never)
    expect(calls.store['noprogress:old-session']).toBe(0)
    expect(startOf(calls, 'new-session-2')).toMatchObject({ cwd: '/home/test/proj', byUser: true })
    const r = await $.tool.call({ tool: 'Read', file_path: '/b.txt' }) // the request goes out
    expect(contextOf(r)[0]).toContain('AUTO HANDOFF')
    expect(calls.store['noprogress:old-session']).toBe(0)
    await reportAndSeed($, calls)
    expect(await seededRound($, calls)).toBe(true) // seeded 3: no progress (1): hands off
    expect(calls.store['noprogress:old-session']).toBe(1)
    await reportAndSeed($, calls)
    expect(await seededRound($, calls)).toBe(false) // seeded 4: no progress (2): paused
  })

  test('the no-progress count survives a hot reload', async ($, on) => {
    const calls = engine(on, {
      tokens: 310_000, sessionId: 'new-2',
      store: {
        'lineage:new-2': { from: 'new-1', chain: 'old-session', depth: 3 }, 'floor:new-2': 40_000,
        'noprogress:old-session': 1, 'start:new-2': { cwd: '/home/test/proj', fp: fingerprint('aaa111', '', '') },
      },
    })
    const r = await $.tool.call({ tool: 'Read', file_path: '/a.txt' })
    expect(contextOf(r)).toEqual([])
    expect(calls.store['fired:new-2']).toBe('paused-no-progress')
  })

  test('a session that moved to another folder is judged by its own edits, not by comparing two trees', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, stepUsage: true, files: handoffFile() })
    await handOff($, calls)
    // The resume entered a worktree: a different HEAD and status, but no work done.
    const moved = () => { calls.cwd = '/home/test/proj/.worktrees/feat'; calls.git = { head: 'ccc333', diff: '', status: '' } }
    expect(await seededRound($, calls, moved)).toBe(true) // seeded 1: no edits (1)
    expect(logOf(calls)).toContain('cwd moved')
    calls.cwd = '/home/test/proj'
    calls.git = { head: 'aaa111', diff: '', status: '' }
    await reportAndSeed($, calls)
    expect(await seededRound($, calls, moved)).toBe(false) // seeded 2: no edits (2): paused
  })

  test('outside git, an edit to a handoff file is not progress', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, stepUsage: true, files: handoffFile(), git: 'none' })
    await handOff($, calls)
    calls.messages = [msg('assistant', 'noting', [edit('/home/test/proj/docs/handoffs/old.md')])]
    expect(await seededRound($, calls)).toBe(true) // (1)
    await reportAndSeed($, calls)
    expect(await seededRound($, calls)).toBe(false) // (2): paused
  })

  test('outside git, main-thread edits count', async ($, on) => {
    const calls = engine(on, { tokens: 310_000, stepUsage: true, files: handoffFile(), git: 'none' })
    await handOff($, calls)
    expect(startOf(calls, 'new-session-1').fp).toBe('none')
    expect(await seededRound($, calls)).toBe(true) // seeded 1: no edits (1)
    await reportAndSeed($, calls)
    expect(await seededRound($, calls, () => { calls.messages = [msg('assistant', 'fixing', [edit('/home/test/proj/src/a.ts')])] })).toBe(true) // seeded 2: an edit (reset)
    calls.messages = BASIC
    await reportAndSeed($, calls)
    expect(await seededRound($, calls)).toBe(true) // seeded 3: no edits (1)
    await reportAndSeed($, calls)
    expect(await seededRound($, calls)).toBe(false) // seeded 4: no edits (2): paused
  })

  test('ignoreFiles changes never count as progress', { options: { ignoreFiles: '^cache/' } }, async ($, on) => {
    const calls = engine(on, { tokens: 310_000, stepUsage: true, files: handoffFile() })
    await handOff($, calls)
    expect(await seededRound($, calls, () => { calls.git = { head: 'aaa111', diff: '', status: ' M cache/feed.json' } })).toBe(true)
    await reportAndSeed($, calls)
    expect(await seededRound($, calls)).toBe(false)
  })
})

describe('extractFacts', () => {
  test('heredoc commit messages count when git output is not in yet', async () => {
    const f = extractFacts([msg('assistant', '', [bash("git add x && git commit -F - <<'EOF'\nfix(mods): loop guard\n\nWHY: chained six times\nEOF")])])
    expect(f.commits).toEqual(['fix(mods): loop guard'])
  })

  test('git output wins, and a commit that did not land is dropped', async () => {
    const f = extractFacts([msg('assistant', '', [
      bash('git commit -m "first"', '[main abc1234] first real subject\n 1 file changed'),
      bash('git commit -m "second"', 'nothing to commit, working tree clean'),
      bash('git commit -m "third"', 'hook rejected', true),
    ])])
    expect(f.commits).toEqual(['first real subject (abc1234)'])
  })

  test('files matching ignoreFiles are excluded; real edits are kept', async () => {
    const ignore = /(?:-state\.json|\/cache\/.*\.json)$/
    const f = extractFacts([msg('assistant', '', [
      edit('/a/data/favorites-state.json', 'Write'),
      edit('/a/data/cache/feed.json', 'Write'),
      edit('/a/notes/meeting.md'),
      edit('/a/src/brief.ts', 'Write'),
    ])], ignore)
    expect(f.filesModified).toEqual(['/a/notes/meeting.md', '/a/src/brief.ts'])
  })

  test('harness signals are never the user\'s words', async () => {
    expect(userText(msg('user', 'Port all five gaps into the mod'))).toBe('Port all five gaps into the mod')
    expect(userText(msg('user', 'Stop hook feedback: reply promises a check-back'))).toBeUndefined()
    expect(userText(msg('user', '[auto-handoff] AUTO HANDOFF: context is at 312k'))).toBeUndefined()
    expect(userText(msg('user', ''))).toBeUndefined()
    expect(userText(msg('assistant', 'hi'))).toBeUndefined()
  })

})
