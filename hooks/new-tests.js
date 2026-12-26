// Runs the tests that a write added, so that the agent sees them fail without a call of its own (newTests).
import { isTestFile } from './config.js'
import { amendOutput } from './judge.js'
import { codeLines } from './mechanical.js'

const MAX_CHARS = 3000
// Of one shell command. An agent that writes more runs them itself.
const MOST_FILES = 3

function testNames(text) {
  const names = (codeLines(text) ?? []).map((line) => /^\s*(?:async\s+)?def (test_\w+)/.exec(line)?.[1])
  return new Set(names.filter((name) => name !== undefined))
}

/** The names of the tests in `after` that `before` doesn't have. */
export function addedTests(path, before, after) {
  if (!isTestFile(path)) return []
  const old = testNames(before ?? '')
  return [...testNames(after)].filter((name) => !old.has(name))
}

// The start of the session leaves the recorder's folder there, for the commit check (gate/session-start.mjs).
const RECORDED = 'folder=$(git config tdd-check.recorder) && export PYTHONPATH="${PYTHONPATH:+$PYTHONPATH:}$folder"'

async function report($, file, names, checkout, { command, seconds }) {
  const argv = ['bash', '-c', `${RECORDED}\n${command} "$@"`, 'tdd-check', file, '-k', names.join(' or ')]
  try {
    const { exitCode, stdout, stderr } = await $.process.run(argv, { cwd: checkout, timeoutMs: seconds * 1000 })
    return `ran ${names.join(', ')} (exit ${exitCode}):\n${`${stdout}${stderr}`.trim().slice(-MAX_CHARS)}`
  } catch (error) {
    return `could not run ${names.join(', ')} within ${seconds} s (${error?.message ?? error}). Run it yourself.`
  }
}

/**
 * Runs the tests that a shell command added, unless it ran tests itself, and tells its agent. `writes` are its changes
 * as { path, texts }.
 */
export async function runAddedTests($, { id, agentId, command }, { checkout, settings }, writes) {
  const { newTests, commitCheck } = settings
  if (!newTests.run || command === undefined || command.includes(commitCheck.testCommand)) return
  const added = writes.map(({ path, texts }) => [path, addedTests(path, texts.before, texts.after)]).filter(([, names]) => names.length > 0)
  for (const [path, names] of added.slice(0, MOST_FILES)) {
    const text = `TDD check ${await report($, path, names, checkout, newTests)}`
    amendOutput(id, (output) => `${output}\n${text}`)
    const message = { type: 'user', content: [{ type: 'text', text }] }
    await $.session.append({ ...(agentId && { agentId }), message }).catch(() => {})
  }
}

/** The answer to the write, with the result of the tests it added beside it. */
export async function withNewTests($, e, { checkout, settings }, { before, after }, answer) {
  const names = settings.newTests.run && !answer.deny && !answer.isError ? addedTests(e.file_path, before, after) : []
  if (names.length === 0) return answer
  const text = `TDD check ${await report($, e.file_path, names, checkout, settings.newTests)}`
  amendOutput(e.tool_use_id, (output) => `${output}\n${text}`)
  return { ...answer, context: [...(answer.context ?? []), text] }
}
