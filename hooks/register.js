// The TDD check of Claude's writes to the checked folders, inside Claude Code (README.md).
//
// Every such write gets a marker named after the call before it runs. The project's gate, a command hook that runs
// after this, refuses a write without a marker, so a mod that didn't load or failed never lets one pass. The model
// judges a write before it runs, or in the background while the agent goes on (background.js).
import { adoptOrphans, runAndJudge } from './background.js'
import { checkoutOf, settingsOf } from './checkout.js'
import { compareLeft, compared, noteWrite, runCompared } from './compare.js'
import { ConfigError, commits } from './config.js'
import { askModel, promptFor } from './judge.js'
import { TEST_FILE as JAVASCRIPT_TEST } from './javascript.js'
import { isMechanicalEdit } from './mechanical.js'
import { countAdded, withNewTests } from './new-tests.js'
import { codeLines } from './python.js'

const AGAIN = 'Send the same call again; if that fails too, stop and report it.'
const UNMATCHED =
  'old_string must match exactly one place in the file. Read the file again and copy the text; use Write for a new file.'
const denied = (reason) => ({ deny: `TDD check: ${reason}` })
const failed = (why) => denied(`this write could not be judged: ${why}. ${AGAIN}`)

const toLF = (text) => text.replaceAll('\r\n', '\n')

/** The file's text after the call, or null when its old_string doesn't name one place in the file. */
function textAfter(e, before) {
  if (e.tool === 'Write') return e.content
  if (before === null || !e.old_string) return null
  const parts = toLF(before).split(toLF(e.old_string))
  if (parts.length < 2 || (parts.length > 2 && !e.replace_all)) return null
  return parts.join(toLF(e.new_string))
}

function addsOneTest(path, before, after) {
  // `test(` can be any function in other files.
  if (JAVASCRIPT_TEST.test(path)) return countAdded(path, before, after) === 1
  if (!path.endsWith('.py')) return false
  const count = (lines) => lines.filter((line) => /^\s*def test_/.test(line)).length
  const old = codeLines(before)
  const now = codeLines(after)
  return old !== null && now !== null && count(now) - count(old) === 1
}

/** Whether the model judges a change. With `fastPath`, one that adds a single test passes without it. */
const needsModel = ({ fastPath }) => (path) => (before, after) =>
  !isMechanicalEdit(path, before ?? '', after) && !(fastPath && addsOneTest(path, before ?? '', after))

/** The folder ignores itself, so the project's own .gitignore needs no entry. */
async function leaveMarker($, e, checkout) {
  const ignore = `${checkout}/.tdd/.gitignore`
  if (!(await $.fs.exists(ignore))) await $.fs.write(ignore, '*\n')
  await $.fs.write(`${checkout}/.tdd/passed/${e.tool_use_id}`, `${e.file_path}\n`)
}

/** Judges the write, then runs it when it passes. */
async function judgeAndRun($, e, { checkout, settings }, { before, after }, run) {
  if (needsModel(settings)(e.file_path)(before, after)) {
    const call = { id: e.tool_use_id, file: e.file_path, agent: e.agentId, checkout }
    const { kind, reason } = await askModel($, call, { ...settings, prompt: await promptFor($, e, settings, before, after) })
    if (kind !== 'pass') return kind === 'unjudged' ? failed(reason) : denied(reason)
  }
  return run()
}

async function checkWrite($, e, next, place) {
  const before = (await $.fs.exists(e.file_path)) ? await $.fs.read(e.file_path) : null
  const after = textAfter(e, before)
  if (after === null) return denied(UNMATCHED)
  const texts = { before, after }
  let hasRun = false
  const run = async () => {
    await leaveMarker($, e, place.checkout)
    hasRun = true
    if (place.settings.judgeInBackground) await noteWrite($, place.checkout, e.file_path.slice(place.checkout.length + 1))
    return withNewTests($, e, place, texts, await next(e))
  }
  try {
    if (!place.settings.judgeInBackground) return await judgeAndRun($, e, place, texts, run)
    return await runAndJudge($, e, place, texts, needsModel(place.settings)(e.file_path), run)
  } catch (error) {
    if (hasRun) throw error
    return failed(error?.message ?? error)
  }
}

async function onWrite($, e, next) {
  let place
  try {
    place = await checkoutOf($, e.file_path)
  } catch (error) {
    if (error instanceof ConfigError) return denied(error.message)
    throw error
  }
  if (place === null) return next(e)
  await compared()
  return checkWrite($, e, next, place)
}

/** Before a commit. The gate and the git hook wait for the verdicts and refuse the commit without them. */
async function judgeLeft($, settings) {
  if (settings.judgeInBackground) await compareLeft($, settings, needsModel(settings))
  if (settings.judgeInBackground) await adoptOrphans($)
}

async function onCommand($, e, next) {
  await compared()
  // Whatever goes wrong here, the gate decides.
  const settings = await settingsOf($).catch(() => null)
  if (settings !== null && commits(e.command)) await judgeLeft($, settings).catch(() => {})
  if (settings === null || !settings.judgeInBackground || e.run_in_background) return next(e)
  return runCompared($, e, settings, needsModel(settings), async () => next(e))
}

export function register(on) {
  on('tool.call', { tool: ['Write', 'Edit'] }, onWrite)
  on('tool.call', { tool: 'Bash' }, onCommand)
}
