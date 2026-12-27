// The project's settings, tdd.config.json at its top (README.md). The mod and the gate both read them, so this file
// uses nothing of Node.

export const CONFIG = 'tdd.config.json'

// A plain path below the top. The shell rules look for its last name as a word, so a name starts and ends as one.
const FOLDER = /^\w(?:[\w.-]*\w)?(?:\/\w(?:[\w.-]*\w)?)*$/

// Settings of earlier versions, which a worktree from then still needs. They change nothing any more.
const GONE = ['commitCheck', 'blockShellWrites', 'compareShellWrites', 'shellWrites']

const DEFAULTS = {
  folders: ['src', 'tests'],
  model: 'opus',
  effort: null,
  maxEvents: 10,
  fastPath: false,
  judgeInBackground: true,
  // `command` and `jsCommand`, from earlier versions, are for the Python and the other files that `commands` leaves out.
  newTests: { run: true, seconds: 60, commands: [], command: 'pytest -q', jsCommand: null },
  skip: { files: ['**/*.md'], exclude: [] },
}

/** What is wrong with the file, for the agent. */
export class ConfigError extends Error {
  constructor(problem) {
    super(`${CONFIG} can't be used: ${problem}. Correct it with the Edit or Write tool.`)
  }
}

function demand(holds, problem) {
  if (!holds) throw new ConfigError(problem)
}

const isText = (value) => typeof value === 'string' && value.trim() !== ''
const isTexts = (value) => Array.isArray(value) && value.every(isText)

/** Refuses a key it doesn't know, so that a misspelt one never goes unnoticed. */
function onlyKeys(value, keys, where) {
  demand(typeof value === 'object' && value !== null && !Array.isArray(value), `${where} must be an object`)
  const unknown = Object.keys(value).find((key) => !keys.includes(key))
  demand(unknown === undefined, `${where} has an unknown key "${unknown}" (known: ${keys.join(', ')}). If a newer version added it, ask the user to run /reload-plugins`)
}

function parsed(text) {
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new ConfigError(error.message)
  }
}

/** The given object over its defaults, after refusing a key that has none. */
function filled(given, base, where) {
  onlyKeys(given, Object.keys(base), where)
  return { ...base, ...given }
}

/**
 * The settings in the file's text, null when there is no file. A key that is left out keeps its default. In
 * `newTests.commands`, the blocks for the files that no block of the project matches come last.
 */
export function parseConfig(text) {
  const given = text === null ? {} : parsed(text)
  for (const key of GONE) delete given?.[key]
  const config = filled(given, DEFAULTS, CONFIG)
  config.newTests = filled(config.newTests, DEFAULTS.newTests, 'newTests')
  config.skip = filled(config.skip, DEFAULTS.skip, 'skip')
  const { folders, model, effort, maxEvents, fastPath, judgeInBackground, newTests, skip } = config
  const isCount = Number.isInteger(maxEvents) && maxEvents >= 1 && maxEvents <= 100
  demand(isCount, 'maxEvents must be a whole number from 1 to 100')
  // The levels that Claude Code's model calls take.
  const efforts = ['low', 'medium', 'high', 'xhigh', 'max']
  demand(effort === null || efforts.includes(effort), `effort must be ${efforts.join(', ')}, or null for the model's own`)
  demand(isTexts(folders) && folders.length > 0, 'folders must be a list of at least one folder')
  const odd = folders.find((folder) => !FOLDER.test(folder))
  demand(odd === undefined, `folders has "${odd}", which is not a plain path like "src" or "packages/api/src"`)
  demand(isText(model), 'model must be a text')
  const { run, seconds, commands, command, jsCommand } = newTests
  demand(isText(command), 'newTests.command must be a text')
  demand(jsCommand === null || isText(jsCommand), 'newTests.jsCommand must be a text, or null to have it found')
  demand(Array.isArray(commands), 'newTests.commands must be a list')
  for (const [index, block] of commands.entries()) {
    const where = `newTests.commands[${index}]`
    onlyKeys(block, ['files', 'command'], where)
    demand(isTexts(block.files) && block.files.length > 0, `${where}.files must be a list of at least one pattern`)
    demand(isText(block.command), `${where}.command must be a text`)
  }
  demand(typeof seconds === 'number' && seconds >= 1 && seconds <= 600, 'newTests.seconds must be a number from 1 to 600')
  const switches = {
    fastPath,
    judgeInBackground,
    'newTests.run': run,
  }
  for (const [key, value] of Object.entries(switches)) demand(typeof value === 'boolean', `${key} must be true or false`)
  for (const [key, value] of Object.entries(skip)) demand(isTexts(value), `skip.${key} must be a list of patterns`)
  const others = [{ files: ['**/*.py'], command }, { files: ['**'], command: jsCommand }]
  return { ...config, newTests: { run, seconds, commands: [...commands, ...others] } }
}

/** `*` stands for any text without a slash, `**` for any folders. Unlike path.matchesGlob, both match hidden names. */
function matchesPattern(path, pattern) {
  const wild = { '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*' }
  const parts = pattern.split(/(\*\*\/|\*\*|\*)/)
  return new RegExp(`^${parts.map((part) => wild[part] ?? escaped(part)).join('')}$`).test(path)
}

/** The text as a regular expression that matches it. */
const escaped = (text) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')

const matchesOne = (path, patterns) => patterns.some((pattern) => matchesPattern(path, pattern))

/** Whether every check leaves a file alone. Its path is relative to its checkout. */
export const isSkipped = (path, { skip }) => matchesOne(path, skip.files) && !matchesOne(path, skip.exclude)

/** The command the settings give a test file, or null to have it found. Its path is relative to its checkout. */
export const commandFor = (path, { commands }) => commands.find(({ files }) => matchesOne(path, files)).command

/** Whether writes to a file are checked: it lies in a checked folder. Some file systems ignore case. */
export const isChecked = (path, settings) =>
  settings.folders.some((folder) => path.toLowerCase().startsWith(`${folder.toLowerCase()}/`)) && !isSkipped(path, settings)

/** Whether a command runs pytest, the only runner of Python tests this check knows. */
export const runsPytest = (command) => command.includes('pytest')

/** Whether a shell command runs tests, as far as its text tells. */
export const runsTests = (command) =>
  runsPytest(command) || /\b(?:vitest|jest)\b|\s--test(?=\s|$)|\b(?:npm|pnpm|yarn|bun)\b[^;&|\n]*\s(?:t|test)(?![\w./-])/.test(command)

/** Whether a shell command holds a git commit. */
export const commits = (command) => /\bgit\b[^;&|\n]*\scommit\b/.test(command)
