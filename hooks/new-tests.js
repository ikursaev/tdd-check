// Runs the tests that a write added, so that the agent sees them fail without a call of its own, and those that failed
// again after later changes, until they pass (newTests).
import { commandFor, runsPytest } from './config.js'
import { textOf } from './files.js'
import * as javascript from './javascript.js'
import { amendOutput } from './judge.js'
import * as python from './python.js'

const MAX_CHARS = 3000
// After one change. An agent that needs more runs them itself.
const MOST_FILES = 3
// Of a test that goes on failing.
const MOST_RERUNS = 10
// What bash exits with when it can't start the command.
const NOT_STARTED = [126, 127]

/** Whether a shell command runs tests, as far as its text tells. */
const runsTests = (command) =>
  runsPytest(command) || javascript.runnerIn(command) !== null || /\b(?:npm|pnpm|yarn|bun)\b[^;&|\n]*\s(?:t|test)(?![\w./-])/.test(command)

const languageOf = (path) => [python, javascript].find(({ FILE }) => FILE.test(path))

/** The tests in a text before and after a change, by name: none unless the file is a test file of a known language. */
function testsOf(path, before, after) {
  const language = languageOf(path)
  return language?.TEST_FILE.test(path) ? [language.testsIn(before ?? ''), language.testsIn(after)] : [[], []]
}

/** How many tests `after` has more than `before`. */
export function countAdded(path, before, after) {
  const [old, now] = testsOf(path, before, after)
  return now.length - old.length
}

/** The names of the tests in `after` that `before` doesn't have. null stands for those that no new name tells apart. */
function addedTests(path, before, after) {
  const [old, now] = testsOf(path, before, after)
  const names = [...new Set(now)].filter((name) => name !== null && !old.includes(name))
  return languageOf(path) === javascript && now.length - old.length > names.length ? [...names, null] : names
}

// Records the run for the commit check, as in the commands of the session (gate/session-start.mjs).
const RECORDED = `folder=$TDD_CHECK_RECORDER
if [ -d "$folder" ]; then
  export PYTHONPATH="\${PYTHONPATH:+$PYTHONPATH:}$folder"
  [ ! -e "$folder/tdd_record.cjs" ] || export NODE_OPTIONS="\${NODE_OPTIONS:+$NODE_OPTIONS }--require=\\"$folder/tdd_record.cjs\\""
fi`
// Finds the project's own programs, as npm does.
const OWN_PROGRAMS = `own=; at=$PWD
while [ -n "$at" ]; do own=$own$at/node_modules/.bin:; at=\${at%/*}; done
PATH=$own$PATH`

/** The command that runs these tests, as { script, args, folder }, or null when the file's runner isn't known. */
async function runOf($, file, names, checkout, newTests) {
  const path = file.slice(checkout.length + 1)
  const command = commandFor(path, newTests)
  if (languageOf(file) === python) return { script: command, args: [file, '-k', names.join(' or ')], folder: checkout }
  const packages = []
  for (const folder of javascript.foldersAbove(path)) {
    const text = await textOf($, `${checkout}/${folder && `${folder}/`}package.json`)
    if (text !== null) packages.push({ folder, text })
  }
  const run = javascript.testRunOf(await $.fs.read(file), packages, command)
  if (run === null) return null
  const folder = `${checkout}/${run.folder}`.replace(/\/$/, '')
  return { script: `${OWN_PROGRAMS}\n${run.command}`, args: javascript.argumentsFor(run.runner, file, names), folder }
}

// The new tests that failed when they last ran, as { file, names, reruns, agentId, checkout }. They run again after each
// change of the agent that added them until they pass.
let failing = []

/** Whether a change of one file may matter to a test file: not when it is of the other language. */
function concerns(path, file) {
  const language = languageOf(path)
  return language === undefined || language === languageOf(file)
}

/**
 * The tests to run after changes, in the shape of `failing`: those they added, and those that failed and are still there.
 * `changes` are { path, texts }.
 */
async function dueTests($, changes, agentId, checkout) {
  const added = changes.map(({ path, texts }) => ({ file: path, names: addedTests(path, texts.before, texts.after), reruns: 0, agentId, checkout }))
  const due = added.filter(({ names }) => names.length > 0)
  for (const test of failing) {
    const { file } = test
    if (test.agentId !== agentId || test.checkout !== checkout || !changes.some(({ path }) => concerns(path, file))) continue
    const present = languageOf(file).testsIn((await textOf($, file)) ?? '')
    const left = test.names.filter((name) => present.includes(name))
    const own = due.find((one) => one.file === file)
    if (own) own.names = [...new Set([...left, ...own.names])]
    else if (left.length > 0) due.push({ ...test, names: left, reruns: test.reruns + 1 })
  }
  return due.slice(0, MOST_FILES)
}

/** Runs due tests of a file. Returns what the agent and the judge are told, or null when their runner isn't known. */
async function report($, test, newTests) {
  const { file, names, reruns, agentId, checkout } = test
  const listed = `${names.includes(null) ? file : names.join(', ')}${reruns > 0 ? ' again' : ''}`
  const { seconds } = newTests
  failing = failing.filter((one) => one.file !== file || one.agentId !== agentId)
  try {
    const run = await runOf($, file, names, checkout, newTests)
    if (run === null) return null
    const argv = ['bash', '-c', `${RECORDED}\n${run.script} "$@"`, 'tdd-check', ...run.args]
    const { exitCode, stdout, stderr } = await $.process.run(argv, { cwd: run.folder, env: { TDD_CHECK_RECORDER: `${$.plugin.root}/record` }, timeoutMs: seconds * 1000 })
    const hasFailed = exitCode !== 0 && !NOT_STARTED.includes(exitCode)
    if (hasFailed && reruns < MOST_RERUNS) failing.push(test)
    const last = hasFailed && reruns === MOST_RERUNS ? '\nRun it yourself from now on.' : ''
    return `TDD check ran ${listed} (exit ${exitCode}):\n${`${stdout}${stderr}`.trim().slice(-MAX_CHARS)}${last}`
  } catch (error) {
    return `TDD check could not run ${listed} within ${seconds} s (${error?.message ?? error}). Run it yourself.`
  }
}

/** Runs the tests that are due after the changes of a call. Returns what to tell its agent. */
async function runDue($, { id, agentId }, { checkout, settings }, changes) {
  const results = []
  for (const test of await dueTests($, changes, agentId, checkout)) {
    const text = await report($, test, settings.newTests)
    if (text === null) continue
    amendOutput(id, (output) => `${output}\n${text}`)
    results.push(text)
  }
  return results
}

/**
 * Runs the tests that are due after a shell command, unless it ran tests itself. `writes` are its { path, texts }.
 * Returns what to tell its agent.
 */
export async function testCommand($, call, place, writes) {
  if (!place.settings.newTests.run || call.command === undefined || runsTests(call.command)) return []
  return runDue($, call, place, writes)
}

/** The answer to the write, with the results of the tests that are due after it. */
export async function testWrite($, { tool_use_id: id, agentId, file_path: path }, place, texts, answer) {
  if (!place.settings.newTests.run || answer.deny || answer.isError) return answer
  return withContext(answer, await runDue($, { id, agentId }, place, [{ path, texts }]))
}

/** The answer to a call, with more for its agent to read. */
export const withContext = (answer, texts) => (texts.length > 0 ? { ...answer, context: [...(answer.context ?? []), ...texts] } : answer)
