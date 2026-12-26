// The project's settings, tdd.config.json at its top (README.md). The mod and the gate both read them, so this file
// uses nothing of Node.

export const CONFIG = 'tdd.config.json'

const FOLDERS = ['src', 'tests']
// A plain path below the top. The shell rules look for its last name as a word, so a name starts and ends as one.
const FOLDER = /^\w(?:[\w.-]*\w)?(?:\/\w(?:[\w.-]*\w)?)*$/

const defaults = (folders) => ({
  folders,
  blockShellWrites: true,
  testCommand: 'pytest',
  skip: { files: ['**/*.md'], exclude: folders.map((folder) => `**/${folder}/**`) },
})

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
  demand(unknown === undefined, `${where} has an unknown key "${unknown}" (known: ${keys.join(', ')})`)
}

function parsed(text) {
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new ConfigError(error.message)
  }
}

/** The settings in the file's text, null when there is no file. A key that is left out keeps its default. */
export function parseConfig(text) {
  const given = text === null ? {} : parsed(text)
  onlyKeys(given, Object.keys(defaults(FOLDERS)), CONFIG)
  const { folders = FOLDERS, skip = {} } = given
  demand(isTexts(folders) && folders.length > 0, 'folders must be a list of at least one folder')
  const odd = folders.find((folder) => !FOLDER.test(folder))
  demand(odd === undefined, `folders has "${odd}", which is not a plain path like "src" or "packages/api/src"`)
  const base = defaults(folders)
  onlyKeys(skip, Object.keys(base.skip), 'skip')
  const config = { ...base, ...given, skip: { ...base.skip, ...skip } }
  demand(typeof config.blockShellWrites === 'boolean', 'blockShellWrites must be true or false')
  demand(isText(config.testCommand), 'testCommand must be a text')
  for (const [key, value] of Object.entries(config.skip)) {
    demand(isTexts(value), `skip.${key} must be a list of patterns`)
  }
  return config
}

/** Whether a path, relative to its checkout, lies in a checked folder. Some file systems ignore case. */
export const isChecked = (path, { folders }) =>
  folders.some((folder) => path.toLowerCase().startsWith(`${folder.toLowerCase()}/`))
