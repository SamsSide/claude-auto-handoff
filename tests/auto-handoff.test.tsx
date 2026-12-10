import { describe, expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'
import type { On, SessionMessage } from 'claude-code'
import { extractFacts, userText } from '../hooks/brief.ts'

type Calls = {
  steps: number; cleared: number; seeded: string[]; written: Record<string, string>; tokens: number; toasts: string[]
  ran: number; store: Record<string, unknown>; sessionId: string
}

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
  store?: Record<string, unknown>; stepUsage?: boolean; surfaces?: readonly ('terminal' | 'desktop' | 'mobile' | 'vscode')[]; sessionId?: string
}

// The engine beneath the plugin: everything the mod calls, answered from memory.
function engine(on: On, opts: Opts): Calls {
  const calls: Calls = { steps: 0, cleared: 0, seeded: [], written: {}, tokens: opts.tokens, toasts: [], ran: 0, store: { ...(opts.store ?? {}) }, sessionId: opts.sessionId ?? 'old-session' }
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
  on('session.cwd', async () => ({ value: '/home/test/proj' }))
  on('fs.read', async (_$, e) => {
    const path = posix(e.path)
    const text = calls.written[path] ?? opts.files?.[path]
    if (text === undefined) throw new Error(`ENOENT ${e.path}`)
    return { value: text }
  })
  on('session.messages', async () => ({ value: opts.messages ?? BASIC }))
  on('fs.write', async (_$, e) => {
    calls.written[posix(e.path)] = e.text
    return { value: undefined }
  })
  on('process.run', async (_$, e) => {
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
      expect(String(calls.store['fired:old-session'])).toStartWith('skipped-')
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

  test('a /clear from the user without a pending handoff seeds nothing', async ($, on) => {
    const calls = engine(on, { tokens: 1_000 })
    await $.classic.SessionStart({ source: 'clear' })
    expect(calls.seeded.length).toBe(0)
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
