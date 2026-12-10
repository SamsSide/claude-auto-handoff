import { describe, expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'
import type { On, SessionMessage } from 'claude-code'
import { extractFacts, userText } from '../hooks/brief.ts'

type Calls = { compacts: number; steps: number; cleared: number; seeded: string[]; written: Record<string, string>; completes: number; tokens: number; prompts: string[]; toasts: string[]; ran: number; sh: number }

const BASIC: SessionMessage[] = [
  { role: 'user', text: 'please refactor the parser', toolUses: [] },
  { role: 'assistant', text: 'on it', toolUses: [{ tool_use_id: 'r1', tool: 'Read', input: { file_path: 'src/parser.ts' } }] },
]

const msg = (role: 'user' | 'assistant', text: string, toolUses: SessionMessage['toolUses'] = []): SessionMessage => ({ role, text, toolUses })
const bash = (command: string, text?: string, isError?: true) => ({ tool_use_id: 'b', tool: 'Bash', input: { command }, ...(text === undefined ? {} : { text }), ...(isError ? { isError } : {}) })
const edit = (file_path: string, tool = 'Edit') => ({ tool_use_id: 'e', tool, input: { file_path } })

const TURN = { answer: 'ok', durationMs: 10, isAborted: false, turnId: 't1', reason: 'answer' } as const
const USAGE = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
// The test runs under bun, which has timers; the hooks lib (es2023, no DOM) does not declare them.
declare const setTimeout: (fn: (...args: never[]) => void, ms: number) => unknown

// On Windows the engine hands fs hooks "/home/test/x" as "D:\home\test\x";
// the fake file store keys on the POSIX spelling either way.
const posix = (p: string) => p.replace(/^[A-Za-z]:/, '').replace(/\\/g, '/')
// The mod's log lands in the fake file store too (sh append or fs.write); assertions about the files a handoff writes skip it.
const files = (written: Record<string, string>) => Object.keys(written).filter(p => !p.endsWith('/auto-handoff.log'))

// The engine beneath the plugin: everything the mod calls, answered from memory.
function engine(on: On, opts: { tokens: number; files?: Record<string, string>; env?: Record<string, string>; brief?: string | null; messages?: SessionMessage[]; toolChars?: number; streamToolChars?: number; store?: Record<string, unknown>; stepUsage?: boolean; surfaces?: ('terminal' | 'desktop' | 'mobile' | 'vscode')[]; noSh?: boolean; platform?: 'macos' | 'windows' | 'linux' }): Calls {
  const calls: Calls = { compacts: 0, steps: 0, cleared: 0, seeded: [], written: {}, completes: 0, tokens: opts.tokens, prompts: [], toasts: [], ran: 0, sh: 0 }
  let sessionId = 'old-session'
  let clears = 0
  mock.env(on, { HOME: '/home/test', ...(opts.env ?? {}) })
  clock = mock.clock(on) // the panel's spinner and collapse timers
  on('session.surfaces', async () => ({ value: opts.surfaces ?? ['terminal'] }))
  on('session.info', async () => ({ value: { platform: opts.platform ?? 'linux' } as never }))
  on('ui.render', { component: 'AbovePrompt' }, async ($, e) => { // the engine draws nothing in the band
    const { Box } = $.ui.resolve(e)
    return <Box />
  })
  mock.store(on, opts.store) // the test's $ has no store noun: what the mod finds in its store is seeded here
  on('turn.complete', async () => ({ text: 'ok' }))
  on('session.usage', async () => ({ value: { startedAt: 0, context: { tokens: calls.tokens, window: 200_000 }, rateLimits: [] } }))
  on('session.id', async () => ({ value: sessionId }))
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
  on('fs.list', async (_$, e) => {
    const dir = posix(e.path)
    return {
      value: Object.keys(calls.written).filter(p => p.startsWith(`${dir}/`) && !p.slice(dir.length + 1).includes('/'))
        .map(p => ({ name: p.slice(dir.length + 1), kind: 'file' as const, size: 0, mtimeMs: 0, isLink: false })),
    }
  })
  on('process.run', async (_$, e) => {
    // No `sh`, as on Windows: every sh call refused. The log's `sh` append is kept in the file store.
    if (e.argv[0] === 'sh') calls.sh++
    if (opts.noSh && e.argv[0] === 'sh') throw new Error('ENOENT sh')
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
    sessionId = `new-session-${++clears}`
    return {}
  })
  on('prompt.submit', async (_$, e) => {
    calls.seeded.push(e.text)
    return { text: e.text }
  })
  on('classic.SessionStart', async () => ({}))
  on('session.compact', async (_$, e) => {
    calls.compacts++
    return { messages: e.messages }
  })
  // The real request: reached only when the mod lets the step through.
  on('turn.step', async function* (_$, e) {
    calls.steps++
    // stepUsage: the response reports the request's size, as the real engine does.
    const usage = opts.streamToolChars ? { input_tokens: 0, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } as never
      : opts.stepUsage ? { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: calls.tokens - 10, cache_creation_input_tokens: 0 } as never
      : null
    if (usage) yield { kind: 'text', index: 0, text: 'reading' }
    yield { kind: 'stop', stopReason: 'tool_use', usage }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'tool_use', usage }
  })
  on('tool.call', async (_$, e) => (calls.ran++, { result: { content: '' }, text: 'x'.repeat(('file_path' in e && e.file_path === '/streamed.txt' ? opts.streamToolChars : opts.toolChars) ?? 0) }))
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

describe('auto-handoff', () => {
  test('below the threshold nothing happens', async ($, on) => {
    const calls = engine(on, { tokens: 100_000 })
    await $.turn.complete(TURN)
    await settle(() => false)
    expect(calls.completes).toBe(0)
    expect(calls.cleared).toBe(0)
  })

  for (const name of ['AUTO_HANDOFF_DISABLE', 'DISABLE_AUTO_COMPACT']) {
    test(`kill switch: ${name} set means no brief and no clear`, async ($, on) => {
      const calls = engine(on, { tokens: 190_000, env: { [name]: '1' } })
      await $.turn.complete(TURN)
      await settle(() => false)
      expect(calls.completes).toBe(0)
      expect(calls.cleared).toBe(0)
    })
  }

  test('subagent turns are ignored', async ($, on) => {
    const calls = engine(on, { tokens: 190_000 })
    await $.turn.complete({ ...TURN, agentId: 'sub-1' })
    await settle(() => false)
    expect(calls.completes).toBe(0)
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
