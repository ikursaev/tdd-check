// The project's settings, tdd.config.json at its top (README.md). The mod and the gate both read them, so this file
// uses nothing of Node.

export const CONFIG = 'tdd.config.json'

// A plain path below the top. The shell rules look for its last name as a word, so a name starts and ends as one.
const FOLDER = /^\w(?:[\w.-]*\w)?(?:\/\w(?:[\w.-]*\w)?)*$/

const DEFAULTS = {
  folders: ['src', 'tests'],
  model: 'opus',
  judgeInBackground: true,
  newTests: { run: true, command: 'pytest -q', seconds: 60 },
  blockShellWrites: true,
  compareShellWrites: true,
  commitCheck: {
    session: true,
    gitHook: false,
    testCommand: 'pytest',
  },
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

/** The settings in the file's text, null when there is no file. A key that is left out keeps its default. */
export function parseConfig(text) {
  const config = filled(text === null ? {} : parsed(text), DEFAULTS, CONFIG)
  config.commitCheck = filled(config.commitCheck, DEFAULTS.commitCheck, 'commitCheck')
  config.newTests = filled(config.newTests, DEFAULTS.newTests, 'newTests')
  config.skip = filled(config.skip, DEFAULTS.skip, 'skip')
  const { folders, model, judgeInBackground, newTests, blockShellWrites, compareShellWrites, commitCheck, skip } = config
  demand(isTexts(folders) && folders.length > 0, 'folders must be a list of at least one folder')
  const odd = folders.find((folder) => !FOLDER.test(folder))
  demand(odd === undefined, `folders has "${odd}", which is not a plain path like "src" or "packages/api/src"`)
  demand(isText(model), 'model must be a text')
  demand(isText(commitCheck.testCommand), 'commitCheck.testCommand must be a text')
  demand(isText(newTests.command), 'newTests.command must be a text')
  const { seconds } = newTests
  demand(typeof seconds === 'number' && seconds >= 1 && seconds <= 600, 'newTests.seconds must be a number from 1 to 600')
  const switches = {
    judgeInBackground,
    blockShellWrites,
    compareShellWrites,
    'newTests.run': newTests.run,
    'commitCheck.session': commitCheck.session,
    'commitCheck.gitHook': commitCheck.gitHook,
  }
  for (const [key, value] of Object.entries(switches)) demand(typeof value === 'boolean', `${key} must be true or false`)
  for (const [key, value] of Object.entries(skip)) demand(isTexts(value), `skip.${key} must be a list of patterns`)
  return config
}

/** `*` stands for any text without a slash, `**` for any folders. Unlike path.matchesGlob, both match hidden names. */
function matchesPattern(path, pattern) {
  const wild = { '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*' }
  const parts = pattern.split(/(\*\*\/|\*\*|\*)/)
  return new RegExp(`^${parts.map((part) => wild[part] ?? escaped(part)).join('')}$`).test(path)
}

/** The text as a regular expression that matches it. */
export const escaped = (text) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')

/** Whether every check leaves a file alone. Its path is relative to its checkout. */
export function isSkipped(path, { skip }) {
  const matches = (patterns) => patterns.some((pattern) => matchesPattern(path, pattern))
  return matches(skip.files) && !matches(skip.exclude)
}

/** Whether writes to a file are checked: it lies in a checked folder. Some file systems ignore case. */
export const isChecked = (path, settings) =>
  settings.folders.some((folder) => path.toLowerCase().startsWith(`${folder.toLowerCase()}/`)) && !isSkipped(path, settings)

/** Whether pytest takes the file for a test file by its name. */
export const isTestFile = (path) => /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/.test(path)

/** Whether the mod finds what shell commands wrote by comparing the checked folders. It judges only in the background. */
export const comparesShellWrites = (settings) => settings.compareShellWrites && settings.blockShellWrites && settings.judgeInBackground

/** Whether a shell command holds a git commit. */
export const commits = (command) => /\bgit\b[^;&|\n]*\scommit\b/.test(command)
