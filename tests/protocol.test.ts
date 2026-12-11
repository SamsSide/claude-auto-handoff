import { describe, expect, test } from 'claude-code/testing'
import { modeMarker, parseSentinel, requestText, seedText } from '../hooks/protocol.ts'
import { parseConfig } from '../hooks/config.ts'

describe('parseSentinel', () => {
  test('parseSentinel finds the last sentinel line', () => {
    expect(parseSentinel('done.\nAUTO-HANDOFF-READY: session-handoff /p/docs/handoffs/a.md'))
      .toEqual({ skill: 'session-handoff', path: '/p/docs/handoffs/a.md' })
    expect(parseSentinel('AUTO-HANDOFF-READY: a /p/one.md\nthen\n  AUTO-HANDOFF-READY: fs25-session-handoff /p/two.md  \n'))
      .toEqual({ skill: 'fs25-session-handoff', path: '/p/two.md' })
  })

  test('parseSentinel does not take a sentinel quoted mid-line, and says why', () => {
    const r = parseSentinel('end with `AUTO-HANDOFF-READY: session-handoff /p/a.md` please')
    expect(r && 'error' in r ? r.error : '').toContain('a line on its own')
    expect(r && 'error' in r ? r.error : '').toContain('absolute path')
    expect(parseSentinel('no sentinel here')).toBeUndefined()
    expect(parseSentinel('')).toBeUndefined()
  })

  test('parseSentinel reports a relative path', () => {
    const r = parseSentinel('AUTO-HANDOFF-READY: s docs/a.md')
    expect(r && 'error' in r ? r.error : '').toContain('absolute')
    expect(r && 'error' in r ? r.error : '').toContain('a line on its own')
  })

  test('parseSentinel accepts a line wrapped in backticks, bold or a blockquote', () => {
    const want = { skill: 'session-handoff', path: '/p/docs/handoffs/a.md' }
    for (const line of [
      '`AUTO-HANDOFF-READY: session-handoff /p/docs/handoffs/a.md`',
      '**AUTO-HANDOFF-READY:** session-handoff /p/docs/handoffs/a.md',
      '**AUTO-HANDOFF-READY: session-handoff /p/docs/handoffs/a.md**',
      '> AUTO-HANDOFF-READY: session-handoff /p/docs/handoffs/a.md',
      '> `AUTO-HANDOFF-READY: session-handoff /p/docs/handoffs/a.md`',
      'AUTO-HANDOFF-READY: `session-handoff` `/p/docs/handoffs/a.md`',
    ]) expect(parseSentinel(`Written.\n${line}\n`)).toEqual(want)
  })

  test('parseSentinel takes a path with spaces, and any spacing after the skill', () => {
    expect(parseSentinel('AUTO-HANDOFF-READY: fs25-session-handoff /mnt/c/My Mods/.claude/handoffs/a b.md'))
      .toEqual({ skill: 'fs25-session-handoff', path: '/mnt/c/My Mods/.claude/handoffs/a b.md' })
    expect(parseSentinel('AUTO-HANDOFF-READY: session-handoff   /p/a.md'))
      .toEqual({ skill: 'session-handoff', path: '/p/a.md' })
  })

  test('parseSentinel reports a malformed line', () => {
    const r = parseSentinel('AUTO-HANDOFF-READY: session-handoff')
    expect(r && 'error' in r).toBe(true)
    const placeholder = parseSentinel('AUTO-HANDOFF-READY: <skill> <path>')
    expect(placeholder && 'error' in placeholder).toBe(true)
  })
})

describe('modeMarker', () => {
  test('modeMarker reads the Mode line', () => {
    expect(modeMarker('# Handoff\n**Mode:** overnight — build the parser\n')).toBe(' Overnight mode.')
    expect(modeMarker('**Mode:** unattended (relay 2 of 6)')).toBe(' Unattended mode.')
    expect(modeMarker('**Mode:** Overnight')).toBe(' Overnight mode.')
    expect(modeMarker('**Mode:** attended')).toBe('')
    expect(modeMarker('# Handoff\nNo mode here.')).toBe('')
  })
})

describe('seedText', () => {
  test('seedText carries what the person said during the handoff', () => {
    expect(seedText({ oldSession: 'abcdef1234', skill: 'session-handoff', path: '/p/a.md', marker: ' Overnight mode.', notes: ['also fix the README', 'and push'] }))
      .toBe('[auto-handoff] ↪ Handoff from session abcdef12. Use session-handoff to resume from /p/a.md Overnight mode.\n\nWhile the handoff ran, the user also said: also fix the README\n\nWhile the handoff ran, the user also said: and push')
  })

  test('seedText is the resume line with the marker', () => {
    expect(seedText({ oldSession: 'abcdef1234', skill: 'fs25-session-handoff', path: '/r/.claude/handoffs/x.md', marker: ' Overnight mode.' }))
      .toBe('[auto-handoff] ↪ Handoff from session abcdef12. Use fs25-session-handoff to resume from /r/.claude/handoffs/x.md Overnight mode.')
    expect(seedText({ oldSession: 'old-session', skill: 'session-handoff', path: '/p/a.md', marker: '' }))
      .toBe('[auto-handoff] ↪ Handoff from session old-sess. Use session-handoff to resume from /p/a.md')
  })
})

describe('requestText', () => {
  test('requestText carries the protocol', () => {
    const t = requestText({ tokens: 312_000, threshold: 300_000, attempt: 1 })
    expect(t.startsWith('[auto-handoff] AUTO HANDOFF:')).toBe(true)
    for (const part of ['AUTO HANDOFF', '312k', '300k', 'handoff.py detect', 'AUTO-HANDOFF-READY:', 'background agents', 'session-handoff', 'AskUserQuestion']) expect(t).toContain(part)
    expect(t).not.toContain('request 1 of 3')
  })

  test('requestText shows the sentinel as plain text, last, and forbids starting a successor', () => {
    const t = requestText({ tokens: 312_000, threshold: 300_000, attempt: 1 })
    expect(t).not.toContain('`AUTO-HANDOFF-READY')
    expect(t).toEndWith('AUTO-HANDOFF-READY: <skill name> <absolute path of the handoff file>')
    expect(t).toContain('Do not start a successor yourself')
    expect(t).toContain('claude -p')
    expect(t).toContain('the mod starts the next session')
    expect(requestText({ tokens: 312_000, threshold: 300_000, attempt: 2, problem: 'x' })).toEndWith('<absolute path of the handoff file>')
  })

  test('requestText names the fallback folder for a refused or forbidden write', () => {
    const t = requestText({ tokens: 312_000, threshold: 300_000, attempt: 1 })
    expect(t).toContain('~/.claude/state/auto-handoff/handoffs/<project>-<YYYY-MM-DD-HHMM>.md')
    expect(t).toContain('expand ~ to the absolute path in the sentinel')
  })

  test('a repeat request says which one it is and what was wrong', () => {
    const t = requestText({ tokens: 312_000, threshold: 300_000, attempt: 2, problem: 'file not found' })
    expect(t).toContain('request 2 of 3')
    expect(t).toContain('file not found')
    expect(requestText({ tokens: 312_000, threshold: 300_000, attempt: 3 })).toContain('request 3 of 3')
  })
})

describe('parseConfig', () => {
  test('parseConfig defaults the threshold to 300k and has no cap', () => {
    expect(parseConfig({}).threshold).toBe(300_000)
    expect(parseConfig({ threshold: -5 }).threshold).toBe(300_000)
    expect(parseConfig({ threshold: 250_000 }).threshold).toBe(250_000)
    const c = parseConfig({ maxConsecutiveHandoffs: 3 }) as Record<string, unknown>
    expect('maxUnattended' in c).toBe(false)
    expect('maxConsecutiveHandoffs' in c).toBe(false)
  })

  test('a bad ignoreFiles pattern is dropped', () => {
    expect(parseConfig({ ignoreFiles: '(' }).ignoreFiles).toBeUndefined()
    expect(parseConfig({ ignoreFiles: '^cache/' }).ignoreFiles?.test('cache/x')).toBe(true)
  })
})
