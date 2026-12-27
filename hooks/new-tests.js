// Runs the tests that a write added, so that the agent sees them fail without a call of its own, and those that failed
// again after later changes, until they pass (newTests).
import { commandFor, runsTests } from './config.js'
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
async function runOf($, file, names, checkout, newTests) {
  const path = file.slice(checkout.length + 1)
  const command = commandFor(path, newTests)
  if (languageOf(file) === python) return { script: command, args: [file, '-k', names.join(' or ')], folder: checkout }
  const packages = []
  for (const folder of javascript.foldersAbove(path)) {
    const holder = `${checkout}/${folder && `${folder}/`}package.json`
    if (await $.fs.exists(holder)) packages.push({ folder, text: await $.fs.read(holder) })
  }
  const run = javascript.testRunOf(await $.fs.read(file), packages, command)
  if (run === null) return null
  const folder = `${checkout}/${run.folder}`.replace(/\/$/, '')
  return { script: `${OWN_PROGRAMS}\n${run.command}`, args: javascript.argumentsFor(run.runner, file, names), folder }
}

// The new tests that failed when they last ran, as { file, names, agentId, checkout }. They run again after each change
// of the agent that added them until they pass.
let failing = []

const kindOf = (path) => (path.endsWith('.py') ? python : javascript.FILE.test(path) ? javascript : null)
/** Whether a change of one file may matter to a test file: not when both are of a known language, and not the same. */
const concerns = (path, file) => kindOf(path) === null || kindOf(path) === languageOf(file)

/**
 * The tests to run after changes, as { file, names, reruns }: those they added, and those that failed and are still
 * there. `changes` are { path, texts }.
 */
async function dueTests($, changes, agentId, checkout) {
  const added = changes.map(({ path, texts }) => ({ file: path, names: addedTests(path, texts.before, texts.after), reruns: 0 }))
  const due = added.filter(({ names }) => names.length > 0)
  for (const { file, names, reruns, ...owner } of failing) {
    if (owner.agentId !== agentId || owner.checkout !== checkout || !changes.some(({ path }) => concerns(path, file))) continue
    const present = (await $.fs.exists(file)) ? languageOf(file).testsIn(await $.fs.read(file)) : []
    const left = names.filter((name) => present.includes(name))
    const own = due.find((one) => one.file === file)
    if (own) own.names = [...new Set([...left, ...own.names])]
    else if (left.length > 0) due.push({ file, names: left, reruns: reruns + 1 })
  }
  return due.slice(0, MOST_FILES)
}

/** Runs the tests. Returns what the agent and the judge are told, or null when their runner isn't known. */
async function report($, { file, names, reruns }, agentId, checkout, newTests) {
  const listed = `${names.includes(null) ? file : names.join(', ')}${reruns > 0 ? ' again' : ''}`
  const { seconds } = newTests
  failing = failing.filter((one) => one.file !== file || one.agentId !== agentId)
  try {
    const run = await runOf($, file, names, checkout, newTests)
    if (run === null) return null
    const argv = ['bash', '-c', `${RECORDED}\n${run.script} "$@"`, 'tdd-check', ...run.args]
    const { exitCode, stdout, stderr } = await $.process.run(argv, { cwd: run.folder, timeoutMs: seconds * 1000 })
    const hasFailed = exitCode !== 0 && !NOT_STARTED.includes(exitCode)
    if (hasFailed && reruns < MOST_RERUNS) failing.push({ file, names, reruns, agentId, checkout })
    const last = hasFailed && reruns === MOST_RERUNS ? '\nRun it yourself from now on.' : ''
    return `TDD check ran ${listed} (exit ${exitCode}):\n${`${stdout}${stderr}`.trim().slice(-MAX_CHARS)}${last}`
  } catch (error) {
    return `TDD check could not run ${listed} within ${seconds} s (${error?.message ?? error}). Run it yourself.`
  }
}

/** Runs the tests that are due after the changes of a call, and has `tell` pass each result to its agent. */
async function runDue($, { id, agentId }, { checkout, settings }, changes, tell) {
  for (const due of await dueTests($, changes, agentId, checkout)) {
    const text = await report($, due, agentId, checkout, settings.newTests)
    if (text === null) continue
    amendOutput(id, (output) => `${output}\n${text}`)
    await tell(text)
  }
}

/** Runs the tests that are due after a shell command, unless it ran tests itself. `writes` are its { path, texts }. */
export async function testCommand($, { id, agentId, command }, place, writes) {
  if (!place.settings.newTests.run || command === undefined || runsTests(command)) return
  await runDue($, { id, agentId }, place, writes, async (text) => {
    const message = { type: 'user', content: [{ type: 'text', text }] }
    await $.session.append({ ...(agentId && { agentId }), message }).catch(() => {})
  })
}

/** The answer to the write, with the results of the tests that are due after it. */
export async function testWrite($, { tool_use_id: id, agentId, file_path: path }, place, texts, answer) {
  if (!place.settings.newTests.run || answer.deny || answer.isError) return answer
  const context = [...(answer.context ?? [])]
  await runDue($, { id, agentId }, place, [{ path, texts }], (text) => context.push(text))
  return context.length > 0 ? { ...answer, context } : answer
}
