// What the check knows of JavaScript and TypeScript, for mechanical.js, new-tests.js and the check of commits
// (../gate/commit-check.mjs), so this file uses nothing of Node.

export const FILE = /\.[cm]?[jt]sx?$/
// Also in ../record/tdd_record.cjs.
export const TEST_FILE = /(?:\.(?:test|spec)|(?:^|\/)__tests__\/.*)\.[cm]?[jt]sx?$/

// Comments a tool reads change what a check or a build does, so they count as code.
const DIRECTIVE =
  /^\/[/*][/*\s]*(?:<reference|[@#]__|[@#]\s*source|@ts-|@jsx|@vite|@jest-|@vitest-|@babel|webpack|turbopack|eslint|oxlint|biome-|prettier-|tslint:|deno-|dprint-|istanbul|[cv]8 |node:coverage|global\s|globals\s|exported\s)/
const NEWLINE_IN_STRING = '\u0001'
// An import that takes over one of these names changes what the existing code calls.
export const BUILTINS = new Set(
  ('AbortController AbortSignal Array ArrayBuffer Atomics BigInt Blob Boolean Buffer DataView Date Document Element Error ' +
    'Event EventTarget File FileReader FinalizationRegistry FormData Function Headers Image Infinity Intl Iterator JSON Map ' +
    'Math MutationObserver NaN Node Notification Number Object Option Promise Proxy RangeError Reflect RegExp Request ' +
    'Response Set String Symbol SyntaxError Text TextDecoder TextEncoder TypeError URL URLSearchParams WeakMap WeakRef ' +
    'WeakSet WebSocket Worker XMLHttpRequest alert atob btoa clearImmediate clearInterval clearTimeout confirm console ' +
    'crypto decodeURI decodeURIComponent document encodeURI encodeURIComponent eval exports fetch global globalThis history ' +
    'isFinite isNaN localStorage location module name navigator parseFloat parseInt performance process prompt ' +
    'queueMicrotask require requestAnimationFrame screen self sessionStorage setImmediate setInterval setTimeout ' +
    'structuredClone undefined window').split(' '),
)
// A slash after one of these words starts a regular expression.
const BEFORE_REGEX = /(?:^|[^\w$.])(?:await|case|delete|do|else|in|instanceof|new|of|return|throw|typeof|void|yield)$/

/** The end of the string whose opening quote is at `at`, or -1. */
function stringEnd(text, at) {
  for (let i = at + 1; i < text.length && text[i] !== '\n'; i += 1) {
    if (text[i] === '\\') i += 1
    else if (text[i] === text[at]) return i + 1
  }
  return -1
}

/** The end of the regular expression whose slash is at `at`, or -1. */
function regexEnd(text, at) {
  let isInClass = false
  for (let i = at + 1; i < text.length && text[i] !== '\n'; i += 1) {
    if (text[i] === '\\') i += 1
    else if (text[i] === '[') isInClass = true
    else if (text[i] === ']') isInClass = false
    else if (text[i] === '/' && !isInClass) return i + 1
  }
  return -1
}

/** The end of the part of a template that starts at `at`: after its closing backtick or its next `${`, or -1. */
function templateEnd(text, at) {
  for (let i = at; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1
    else if (text[i] === '`') return i + 1
    else if (text.startsWith('${', i)) return i + 2
  }
  return -1
}

/** The end of what a slash at `at` starts: a division or a regular expression. -1 when it isn't certain which. */
function slashEnd(text, at, codeBefore) {
  const before = codeBefore.slice(-200).trimEnd()
  if (BEFORE_REGEX.test(before) || /[(,=:[!&|?{;*%~^<>]$/.test(before)) return regexEnd(text, at)
  if (/[\w$\]'"`]$/.test(before)) return at + 1
  // As a division, nothing on its line would be read otherwise.
  const line = text.slice(at + 1).split('\n', 1)[0]
  return /['"`/]/.test(line) ? -1 : at + 1
}

/** The code lines of a text without comments and blank lines, or null when it can't be read safely, as with JSX. */
export function codeLines(text) {
  let out = ''
  let depth = 0
  // The depths at which a `${` was opened.
  const open = []
  for (let i = 0; i < text.length; ) {
    const char = text[i]
    let end = i + 1
    let isTemplate = false
    if (text.startsWith('</', i) || text.startsWith('/>', i)) return null
    if (text.startsWith('//', i) || text.startsWith('/*', i)) {
      const isLine = text[i + 1] === '/'
      end = isLine ? text.indexOf('\n', i) : text.indexOf('*/', i + 2) + 2
      if (end === -1) end = text.length
      if (!isLine && end === 1) return null
      const comment = text.slice(i, end)
      // It may be text between tags.
      if (isLine && /<\/|\/>/.test(comment)) return null
      if (DIRECTIVE.test(comment)) out += comment.replaceAll('\n', NEWLINE_IN_STRING)
      else if (!isLine) out += comment.includes('\n') ? '\n' : ' '
      i = end
      continue
    }
    if (i === 0 && text.startsWith('#!')) end = text.split('\n', 1)[0].length
    else if (char === '"' || char === "'") end = stringEnd(text, i)
    else if (char === '/') end = slashEnd(text, i, out)
    else if (char === '`') isTemplate = true
    else if (char === '{') depth += 1
    else if (char === '}') {
      if (open.at(-1) === depth) {
        open.pop()
        isTemplate = true
      }
      depth -= 1
    }
    if (isTemplate) {
      end = templateEnd(text, i + 1)
      if (end !== -1 && text[end - 1] === '{') open.push((depth += 1))
    }
    if (end === -1) return null
    out += end === i + 1 ? char : text.slice(i, end).replaceAll('\n', NEWLINE_IN_STRING)
    i = end
  }
  if (depth !== 0) return null
  return out
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line !== '')
}

/** The first line of an import that goes on, up to a line with IMPORT_END. */
export const IMPORT_START = /^\s*(?:import|const|let|var)\b[^{}]*\{[^{}]*$/
export const IMPORT_END = '}'

/** The names in the braces of an import, as [name, origin] pairs, or null when one of them isn't plain. */
function namesIn(braces, renames, module) {
  const items = braces.split(',').map((item) => item.trim())
  if (items.at(-1) === '') items.pop()
  const names = items.map((item) => {
    const [, name, own] = new RegExp(`^(?:type\\s+)?([\\w$]+)(?:${renames}([\\w$]+))?$`).exec(item) ?? []
    return name === undefined ? null : [own ?? name, `${module}:${name}`]
  })
  return names.includes(null) ? null : names
}

/**
 * The names a plain import or require binds, as [name, origin] pairs, or null when it isn't one. One that binds none
 * is there for its effects.
 */
export function boundNames(statement) {
  const [, whole, braces, , required] = /^\s*(?:const|let|var)\s+(?:([\w$]+)|\{([^{}]*)\})\s*=\s*require\((['"])([^'"]+)\3\);?$/.exec(statement) ?? []
  if (whole !== undefined) return [[whole, `${required}:require`]]
  if (braces !== undefined) return namesIn(braces, '\\s*:\\s*', required)
  const [, clause, , module] = /^\s*import\b\s*(?:type\b\s*)?([^'"]+?)\s*\bfrom\s*(['"])([^'"]+)\2;?$/.exec(statement) ?? []
  const [, own, , all, named] = /^([\w$]+)?(\s*,\s*)?(?:\*\s*as\s+([\w$]+)|\{([^{}]*)\})?$/.exec(clause ?? '-') ?? []
  const others = named === undefined ? [] : namesIn(named, '\\s+as\\s+', module)
  if (others === null) return null
  const names = [...(own ? [[own, `${module}:default`]] : []), ...(all ? [[all, `${module}:*`]] : []), ...others]
  return names.length > 0 ? names : null
}

/** What matches a line that gives the name a value. */
export const definitionOf = (name) => {
  const word = name.replaceAll('$', '\\$')
  return new RegExp(`\\b(?:function\\*?|class|enum|namespace|const|let|var)\\s+${word}(?![\\w$])|(?:^|[\\s,;({])${word}\\s*=(?![=>])`)
}

/** Splits a text into the comments and imports it starts with and the rest. */
export function splitHead(text) {
  const [head] = /^(?:\s|\/\/[^\n]*|\/\*[^]*?\*\/|import\b[^'"();=]*\bfrom\s*(?:'[^'\n]*'|"[^"\n]*")[ \t]*;?(?=\s|$))*/.exec(text)
  return { head, rest: text.slice(head.length) }
}

const TEST =
  /^\s*(?:it|test)(?:\.(?:concurrent|each|expectFailure|failing|fails|for|only|runIf|sequential|skip|skipIf|todo))*\s*(?=[(`<])/
const NAME = /^\(\s*(?:'([^'%$\\]+)'|"([^"%$\\]+)"|`([^`%$\\]+)`)\s*[,)]/

/** The names of the tests in a text, in order. One whose name only its run knows gives null. */
export function testsIn(text) {
  return (codeLines(text) ?? text.split('\n')).flatMap((line) => {
    const [start] = TEST.exec(line) ?? []
    if (start === undefined) return []
    const [, ...names] = NAME.exec(line.slice(start.length)) ?? []
    const name = names.find((part) => part !== undefined)
    return [name === undefined || name.includes(NEWLINE_IN_STRING) ? null : name]
  })
}

const RUNNERS = { vitest: 'vitest', '@jest/globals': 'jest', 'node:test': 'node' }
const COMMANDS = { vitest: 'vitest run', jest: 'jest', node: 'node --test' }
const OTHER_RUNNER = /^(?:@?playwright|cypress|@wdio|mocha|ava|tap|uvu|bun:test)(?:\/|$)/

/** The runner a test file imports: null when it names none, 'other' when it isn't one of RUNNERS. */
function importedRunner(text) {
  const imports = [
    ...text.matchAll(/^\s*import\b([^'";]*?)\bfrom\s*['"]([^'"\n]+)['"]/gm),
    ...text.matchAll(/^\s*(?:const|let|var)\b([^=;]*)=\s*require\(\s*['"]([^'"\n]+)['"]/gm),
  ]
  let runner = null
  for (const [, names, module] of imports) {
    if (Object.hasOwn(RUNNERS, module)) runner = RUNNERS[module]
    // `test` may come from a file that extends the one of an unknown runner.
    else if (OTHER_RUNNER.test(module) || /\b(?:it|test|describe)\b/.test(names)) return 'other'
  }
  return runner
}

/** The parts of a package.json that count here. One that can't be read says nothing. */
function parsed(text) {
  try {
    const { dependencies, devDependencies, scripts } = JSON.parse(text)
    return { dependencies: { ...dependencies, ...devDependencies }, scripts: Object.values(scripts ?? {}).map(String), test: String(scripts?.test) }
  } catch {
    return { dependencies: {}, scripts: [], test: '' }
  }
}

function runnersOf({ dependencies, test }) {
  const runners = ['vitest', 'jest'].filter((name) => Object.hasOwn(dependencies, name))
  return runners.length < 2 ? runners : runners.filter((name) => new RegExp(`\\b${name}\\b`).test(test))
}

const nodeCommand = ({ scripts }) =>
  scripts.map((script) => /(?:^|[\s;&|])((?:node|tsx)\s(?:[^;&|]*?\s)?--test)(?=\s|$)/.exec(script)?.[1]).find((command) => command !== undefined)

/** The runner whose options a command takes, or null. */
export const runnerIn = (command) => /\b(vitest|jest)\b/.exec(command)?.[1] ?? (/\s--test(?=\s|$)/.test(command) ? 'node' : null)

/** The folders that may hold a package.json of the file, nearest first. Both are relative to the checkout. */
export function foldersAbove(path) {
  const parts = path.split('/').slice(0, -1)
  return [...parts.map((_, index) => parts.slice(0, parts.length - index).join('/')), '']
}

/**
 * How to run a test file, as { runner, folder, command }, or null when no known runner runs it. `packages` are the
 * package.json files above it as { folder, text }, nearest first, and `jsCommand` is that of the settings. The runner
 * is null when that command doesn't tell.
 */
export function testRunOf(text, packages, jsCommand) {
  const imported = importedRunner(text)
  if (imported === 'other') return null
  const all = packages.map((one) => ({ folder: one.folder, ...parsed(one.text) }))
  const holder = all.find((one) => (imported === 'node' ? nodeCommand(one) : imported === null ? runnersOf(one).length === 1 : Object.hasOwn(one.dependencies, imported)))
  const runner = imported ?? (holder && runnersOf(holder)[0]) ?? null
  const folder = holder?.folder ?? ''
  if (jsCommand !== null) return { runner: runnerIn(jsCommand), folder, command: jsCommand }
  if (runner === null) return null
  return { runner, folder, command: (runner === 'node' && holder && nodeCommand(holder)) || COMMANDS[runner] }
}

const escaped = (text) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')

/** What follows a runner's command to run these tests of a file: all of the file when one has no plain name. */
export function argumentsFor(runner, file, names) {
  const pattern = names.includes(null) ? null : names.map(escaped).join('|')
  if (runner === 'node') {
    // It takes a file for a pattern, and a backslash in one for nothing special.
    const literal = file.replace(/[()[\]{}*?]/g, '[$&]')
    return [...(pattern === null ? [] : [`--test-name-pattern=${pattern}`]), literal]
  }
  const files = runner === 'jest' ? ['--runTestsByPath', file] : [file]
  return pattern === null || runner === null ? files : [...files, `--testNamePattern=${pattern}`]
}
