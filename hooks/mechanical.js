// Which Python edits need no TDD judgment: those that only delete lines, change imports or change
// comments. Probity's rules allow all of them, so the model is not asked. Anything this file can't be
// sure of answers false, and the edit is judged as before. No imports: the mod may load only its own files.

// Comments a tool reads change what a check does, so they count as code.
const DIRECTIVE = /^#(?:!|\s*(?:type:|noqa|pragma|mypy:|ruff:|fmt:|isort:|pylint|pyright|nosec|-\*-|coding[:=]))/i
const NEWLINE_IN_STRING = '\u0001'
// An import that takes over one of these names changes what the existing code calls.
const BUILTINS = new Set(
  ('abs aiter all anext any ascii bin bool bytearray bytes callable chr classmethod compile complex delattr dict dir ' +
    'divmod enumerate eval exec filter float format frozenset getattr globals hasattr hash hex id input int ' +
    'isinstance issubclass iter len list locals map max memoryview min next object oct open ord pow print property ' +
    'range repr reversed round set setattr slice sorted staticmethod str sum super tuple type vars zip').split(' '),
)

/** The end of the string literal whose opening quote is at `at`, or -1 when it isn't certain. */
function stringEnd(text, at, isFormat) {
  const quote = text[at]
  const mark = text.startsWith(quote.repeat(3), at) ? quote.repeat(3) : quote
  let depth = 0
  for (let i = at + mark.length; i < text.length; i += 1) {
    const char = text[i]
    if (char === '\\') i += 1
    else if (text.startsWith(mark, i)) return depth === 0 ? i + mark.length : -1
    else if (char === '\n' && mark.length === 1) return -1
    else if (isFormat && (char === '{' || char === '}')) {
      if (depth === 0 && text[i + 1] === char) i += 1
      else depth += char === '{' ? 1 : -1
    }
  }
  return -1
}

/** The code lines of a Python text without comments and blank lines, or null when it can't be read safely. */
export function codeLines(text) {
  let out = ''
  for (let i = 0; i < text.length; ) {
    const char = text[i]
    if (char === '#') {
      const end = text.indexOf('\n', i)
      const comment = text.slice(i, end === -1 ? text.length : end)
      if (DIRECTIVE.test(comment)) out += comment
      i += comment.length
    } else if (char === '"' || char === "'") {
      const prefix = /(?<![\w])[a-zA-Z]{1,2}$/.exec(out.slice(-3))?.[0] ?? ''
      const end = stringEnd(text, i, /[ft]/i.test(prefix))
      if (end === -1) return null
      out += text.slice(i, end).replaceAll('\n', NEWLINE_IN_STRING)
      i = end
    } else {
      out += char
      i += 1
    }
  }
  return out
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line !== '')
}

/** The names a plain import statement binds, as [name, origin] pairs, or null when it isn't one. */
function boundNames(statement) {
  const from = /^\s*from\s+([.\w]+)\s+import\s+(?:\(([^()]*)\)|([^()]*))$/.exec(statement)
  const plain = /^\s*import\s+([^()]*)$/.exec(statement)
  if (!from && !plain) return null
  const items = (from ? (from[2] ?? from[3]) : plain[1]).split(',').map((item) => item.trim())
  if (items.at(-1) === '') items.pop()
  const names = []
  for (const item of items) {
    const part = /^([.\w]+)(?:\s+as\s+(\w+))?$/.exec(item)
    if (!part || (from && part[1].includes('.'))) return null
    const name = part[2] ?? (from ? part[1] : part[1].split('.')[0])
    names.push([name, from ? `${from[1]}:${part[1]}` : part[2] ? part[1] : name])
  }
  return names.length > 0 ? names : null
}

/** Splits a text into its code without import statements and the origin of each imported name. */
function splitImports(text) {
  const lines = codeLines(text)
  if (lines === null) return null
  const code = []
  const origins = new Map()
  for (let i = 0; i < lines.length; i += 1) {
    let end = i
    let statement = lines[i]
    if (/^\s*from\s.*\([^)]*$/.test(statement)) {
      while (end + 1 < lines.length && !statement.includes(')')) statement += ` ${lines[(end += 1)].trim()}`
    }
    const names = /^\s*(?:from|import)\s/.test(statement) ? boundNames(statement) : null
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

/** Whether a new import could change what the code already there does. */
function rebinds(before, after) {
  for (const [name, origins] of after.origins) {
    const old = before.origins.get(name)
    if (old) {
      if (origins.some((origin) => !old.includes(origin))) return true
    } else if (BUILTINS.has(name)) return true
    else {
      const defines = new RegExp(`(?:\\b(?:def|class)\\s+${name}\\b|(?:^|[\\s,;(])${name}\\s*(?::[^=]*)?=(?!=))`)
      if (after.code.some((line) => defines.test(line))) return true
    }
  }
  return false
}

/** True only when `after` is `before` with lines deleted, imports changed or comments changed. */
export function isMechanicalEdit(path, before, after) {
  if (!path.endsWith('.py')) return false
  const old = splitImports(before)
  const now = splitImports(after)
  return old !== null && now !== null && isSubsequence(now.code, old.code) && !rebinds(old, now)
}
