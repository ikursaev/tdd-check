// Which edits need no TDD judgment: those that only delete lines, change imports or change comments. Probity's rules allow
// all of them, so the model is not asked. Anything this file can't be sure of answers false, and the edit is judged as
// before.
import * as javascript from './javascript.js'
import * as python from './python.js'

/** Splits a text into its code without import statements and the origin of each imported name. */
function splitImports(text, { codeLines, boundNames, IMPORT_START, IMPORT_END }) {
  const lines = codeLines(text)
  if (lines === null) return null
  const code = []
  const origins = new Map()
  for (let i = 0; i < lines.length; i += 1) {
    let end = i
    let statement = lines[i]
    if (IMPORT_START.test(statement)) {
      while (end + 1 < lines.length && !statement.includes(IMPORT_END)) statement += ` ${lines[(end += 1)].trim()}`
    }
    const names = boundNames(statement)
    if (names === null) {
      code.push(lines[i])
      continue
    }
    for (const [name, origin] of names) origins.set(name, [...(origins.get(name) ?? []), origin])
    i = end
  }
  return { code, origins }
}

const isSubsequence = (part, whole) => {
  let at = 0
  for (const line of whole) if (line === part[at]) at += 1
  return at === part.length
}

const uses = (code, name) => new RegExp(`(?<![\\w$])${name.replaceAll('$', '\\$')}(?![\\w$])`).test(code)

/** Whether a new import could change what the code already there does: it gives another meaning to a name used in it. */
function rebinds(before, after, rest) {
  const code = `${after.code.join('\n')}\n${rest}`
  return [...after.origins].some(([name, origins]) => {
    const old = before.origins.get(name)
    return old ? origins.some((origin) => !old.includes(origin)) : uses(code, name)
  })
}

/** As isMechanicalEdit, or null when one of the texts can't be read safely. `rest` is code that follows on both. */
function isMechanical(before, after, language, rest = '') {
  const old = splitImports(before, language)
  const now = splitImports(after, language)
  if (old === null || now === null) return null
  return isSubsequence(now.code, old.code) && !rebinds(old, now, rest)
}

/** True only when `after` is `before` with lines deleted, imports changed or comments changed. */
export function isMechanicalEdit(path, before, after) {
  if (python.FILE.test(path)) return isMechanical(before, after, python) ?? false
  if (!javascript.FILE.test(path)) return false
  const answer = isMechanical(before, after, javascript)
  if (answer !== null) return answer
  // With JSX the whole can't be read, but its imports can.
  const [old, now] = [before, after].map(javascript.splitHead)
  return old.rest === now.rest && (isMechanical(old.head, now.head, javascript, now.rest) ?? false)
}
