// The no-progress guard's fingerprint of a working tree. Engine-free: register.tsx runs git.
//
// Progress is measured in git so that work a background agent commits or leaves in the tree
// counts. A handoff file (any path under a handoffs/ folder) and paths matching ignoreFiles never
// count: writing the handoff is not progress.

/** True when any segment of the path is `handoffs`. */
export function isHandoffPath(path: string): boolean {
  return path.split(/[\\/]/).includes('handoffs')
}

const skipped = (path: string, ignore?: RegExp) => isHandoffPath(path) || !!ignore?.test(path)
// git quotes a path with unusual characters: "docs/handoffs/with space.md".
const unquote = (path: string) => path.length > 1 && path.startsWith('"') && path.endsWith('"') ? path.slice(1, -1) : path

/** `git status --porcelain` without handoff files and ignored paths; for a rename, the new name decides. */
export function filterStatus(porcelain: string, ignore?: RegExp): string {
  return porcelain.split('\n').filter(line => {
    if (!line.trim()) return false
    const rest = line.slice(3)
    const arrow = rest.indexOf(' -> ')
    return !skipped(unquote(arrow >= 0 ? rest.slice(arrow + 4) : rest), ignore)
  }).join('\n')
}

/** `git diff` without the blocks of handoff files and ignored paths. */
export function filterDiff(diff: string, ignore?: RegExp): string {
  const blocks = diff.split(/\n(?=diff --git )/)
  return blocks.filter(block => {
    const m = /^diff --git a\/(.+?) b\/(.+)$/m.exec(block.split('\n')[0] ?? '')
    return !m || !(skipped(unquote(m[1]!), ignore) || skipped(unquote(m[2]!), ignore))
  }).join('\n')
}

// FNV-1a, 32 bits: a short, stable fingerprint; collisions only cost one missed "no progress".
function fnv1a32(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

/** HEAD plus a hash of the tree's changes, handoff files and ignored paths left out. */
export function fingerprint(head: string, diff: string, porcelain: string, ignore?: RegExp): string {
  return `${head}:${fnv1a32(`${filterDiff(diff, ignore)}\0${filterStatus(porcelain, ignore)}`)}`
}
