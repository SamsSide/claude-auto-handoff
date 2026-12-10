import { test, expect } from 'claude-code/testing'
import { linkify } from '../hooks/config.ts'

const PLUGIN = 'auto-handoff'
const PATH = '/home/me/proj/docs/handoffs/main-2026-12-10-1530.md'
const SEED = `[auto-handoff] ↪ Handoff from session dbd019e5. Use session-handoff to resume from ${PATH}`

const row = (text: string, origin: Record<string, unknown>) => ({
  component: 'UserMessage' as const,
  props: { text, origin, isExpanded: false } as never,
})

test('linkify turns the handoff path into a file: markdown link', async () => {
  const out = linkify(SEED)
  expect(out).toBe(`[auto-handoff] ↪ Handoff from session dbd019e5. Use session-handoff to resume from [main-2026-12-10-1530.md](file://${PATH})`)
})

test('linkify keeps a trailing mode marker after the link', async () => {
  const out = linkify(`${SEED} Overnight mode.`)
  expect(out).toContain(`(file://${PATH}) Overnight mode.`)
})

test('the seed row draws as a Markdown with a clickable link on every surface', async $ => {
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, ...row(SEED, { kind: 'plugin', name: PLUGIN }) })
    const md = await ui.find({ type: 'Markdown' })
    expect(md).toBeDefined()
    expect(md?.text).toContain(`[main-2026-12-10-1530.md](file://${PATH})`)
    await ui.unmount()
  }
})

test('rows from other plugins or the person are left to the engine', async ($, on) => {
  // Stands for the engine's own drawing beneath the plugin: a plain Text of the row.
  on('ui.render', { component: 'UserMessage' }, async ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>{e.props.text}</Text>
  })
  const cases: Array<[string, Record<string, unknown>]> = [
    [SEED, { kind: 'plugin', name: 'some-other-plugin' }],
    [SEED, { kind: 'composer' }],
    ['[auto-handoff] AUTO HANDOFF: context is at 312k (threshold 300k).', { kind: 'plugin', name: PLUGIN }],
  ]
  for (const [text, origin] of cases) {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface: 'terminal', ...row(text, origin) })
    expect(await ui.find({ type: 'Markdown' })).toBeUndefined()
    expect((await ui.find({ type: 'Text' }))?.text).toBe(text)
    await ui.unmount()
  }
})
