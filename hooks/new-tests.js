// Runs the tests that a write added, so that the agent sees them fail without a call of its own (newTests).
import { runsTests } from './config.js'
import * as javascript from './javascript.js'
import { amendOutput } from './judge.js'
import * as python from './python.js'

const MAX_CHARS = 3000
// Of one shell command. An agent that writes more runs them itself.
const MOST_FILES = 3

const languageOf = (path) => [python, javascript].find(({ TEST_FILE }) => TEST_FILE.test(path))

/** How many tests `after` has more than `before`, in a test file of a known language. */
export function countAdded(path, before, after) {
  const { testsIn } = languageOf(path) ?? { testsIn: () => [] }
  return testsIn(after).length - testsIn(before ?? '').length
}

/** The names of the tests in `after` that `before` doesn't have. null stands for those that no new name tells apart. */
export function addedTests(path, before, after) {
  const { testsIn } = languageOf(path) ?? { testsIn: () => [] }
  const old = testsIn(before ?? '')
  const names = [...new Set(testsIn(after))].filter((name) => name !== null && !old.includes(name))
  return languageOf(path) === javascript && countAdded(path, before, after) > names.length ? [...names, null] : names
}

// The start of the session leaves the recorders' folder there, for the commit check (gate/session-start.mjs).
const RECORDED = `if folder=$(git config tdd-check.recorder); then
  export PYTHONPATH="\${PYTHONPATH:+$PYTHONPATH:}$folder"
  [ ! -e "$folder/tdd_record.cjs" ] || export NODE_OPTIONS="\${NODE_OPTIONS:+$NODE_OPTIONS }--require=\\"$folder/tdd_record.cjs\\""
fi`
// Finds the project's own programs, as npm does.
const OWN_PROGRAMS = `own=; at=$PWD
while [ -n "$at" ]; do own=$own$at/node_modules/.bin:; at=\${at%/*}; done
PATH=$own$PATH`

/** The command that runs these tests, as { script, args, folder }, or null when the file's runner isn't known. */
async function runOf($, file, names, checkout, { command, jsCommand }) {
  if (languageOf(file) === python) return { script: command, args: [file, '-k', names.join(' or ')], folder: checkout }
  const packages = []
  for (const folder of javascript.foldersAbove(file.slice(checkout.length + 1))) {
    const path = `${checkout}/${folder && `${folder}/`}package.json`
    if (await $.fs.exists(path)) packages.push({ folder, text: await $.fs.read(path) })
  }
  const run = javascript.testRunOf(await $.fs.read(file), packages, jsCommand)
  if (run === null) return null
  const folder = `${checkout}/${run.folder}`.replace(/\/$/, '')
  return { script: `${OWN_PROGRAMS}\n${run.command}`, args: javascript.argumentsFor(run.runner, file, names), folder }
}

/** Runs the tests. Returns what the agent and the judge are told, or null when their runner isn't known. */
async function report($, file, names, checkout, newTests) {
  const listed = names.includes(null) ? file : names.join(', ')
  const { seconds } = newTests
  try {
    const run = await runOf($, file, names, checkout, newTests)
    if (run === null) return null
    const argv = ['bash', '-c', `${RECORDED}\n${run.script} "$@"`, 'tdd-check', ...run.args]
    const { exitCode, stdout, stderr } = await $.process.run(argv, { cwd: run.folder, timeoutMs: seconds * 1000 })
    return `TDD check ran ${listed} (exit ${exitCode}):\n${`${stdout}${stderr}`.trim().slice(-MAX_CHARS)}`
  } catch (error) {
    return `TDD check could not run ${listed} within ${seconds} s (${error?.message ?? error}). Run it yourself.`
  }
}

/**
 * Runs the tests that a shell command added, unless it ran tests itself, and tells its agent. `writes` are its changes
 * as { path, texts }.
 */
export async function runAddedTests($, { id, agentId, command }, { checkout, settings }, writes) {
  const { newTests } = settings
  if (!newTests.run || command === undefined || runsTests(command)) return
  const added = writes.map(({ path, texts }) => [path, addedTests(path, texts.before, texts.after)]).filter(([, names]) => names.length > 0)
  for (const [path, names] of added.slice(0, MOST_FILES)) {
    const text = await report($, path, names, checkout, newTests)
    if (text === null) continue
    amendOutput(id, (output) => `${output}\n${text}`)
    const message = { type: 'user', content: [{ type: 'text', text }] }
    await $.session.append({ ...(agentId && { agentId }), message }).catch(() => {})
  }
}

/** The answer to the write, with the result of the tests it added beside it. */
export async function withNewTests($, e, { checkout, settings }, { before, after }, answer) {
  const names = settings.newTests.run && !answer.deny && !answer.isError ? addedTests(e.file_path, before, after) : []
  if (names.length === 0) return answer
  const text = await report($, e.file_path, names, checkout, settings.newTests)
  if (text === null) return answer
  amendOutput(e.tool_use_id, (output) => `${output}\n${text}`)
  return { ...answer, context: [...(answer.context ?? []), text] }
}
