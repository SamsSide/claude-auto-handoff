import { describe, expect, test } from 'claude-code/testing'
import { filterDiff, filterStatus, fingerprint, isHandoffPath } from '../hooks/progress.ts'

const block = (path: string, body = '+x') => `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${body}`

describe('progress', () => {
  test('isHandoffPath is any path with a handoffs segment', () => {
    expect(isHandoffPath('docs/handoffs/main-1.md')).toBe(true)
    expect(isHandoffPath('.claude/handoffs/x.md')).toBe(true)
    expect(isHandoffPath('/abs/proj/handoffs/x.md')).toBe(true)
    expect(isHandoffPath('src/handoffs.ts')).toBe(false)
    expect(isHandoffPath('src/a.ts')).toBe(false)
  })

  test('filterStatus drops handoff files and ignored paths', () => {
    expect(filterStatus(' M src/a.ts\n?? docs/handoffs/main-1.md\n?? .claude/handoffs/x.md\n M cache/y.json', /^cache\//)).toBe(' M src/a.ts')
  })

  test('filterStatus reads the new name of a rename, and quoted paths', () => {
    expect(filterStatus('R  old.md -> docs/handoffs/new.md\nR  a.ts -> b.ts\n?? "docs/handoffs/with space.md"')).toBe('R  a.ts -> b.ts')
  })

  test('filterDiff drops handoff blocks', () => {
    const diff = `${block('src/a.ts')}\n${block('docs/handoffs/main-1.md', '+notes')}`
    expect(filterDiff(diff)).toBe(block('src/a.ts'))
    expect(filterDiff(`${block('docs/handoffs/main-1.md')}\n${block('src/a.ts')}`)).toBe(block('src/a.ts'))
    expect(filterDiff(`${block('cache/x.json')}\n${block('src/a.ts')}`, /^cache\//)).toBe(block('src/a.ts'))
  })

  test('fingerprint changes with HEAD, with diff content, and not with a handoff file', () => {
    const base = fingerprint('abc123', block('src/a.ts'), ' M src/a.ts')
    expect(base.startsWith('abc123:')).toBe(true)
    expect(fingerprint('abc123', block('src/a.ts'), ' M src/a.ts')).toBe(base)
    expect(fingerprint('def456', block('src/a.ts'), ' M src/a.ts')).not.toBe(base)
    expect(fingerprint('abc123', block('src/a.ts', '+y'), ' M src/a.ts')).not.toBe(base)
    expect(fingerprint('abc123', block('src/a.ts'), ' M src/a.ts\n?? src/b.ts')).not.toBe(base)
    expect(fingerprint('abc123', `${block('src/a.ts')}\n${block('docs/handoffs/h.md')}`, ' M src/a.ts\n M docs/handoffs/h.md\n?? .claude/handoffs/new.md')).toBe(base)
  })
})
