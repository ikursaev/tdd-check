// Which changes the model judges.
import { TEST_FILE as JAVASCRIPT_TEST } from './javascript.js'
import { isMechanicalEdit } from './mechanical.js'
import { countAdded } from './new-tests.js'
import { codeLines } from './python.js'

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
export const needsModel = ({ fastPath }, path, before, after) =>
  !isMechanicalEdit(path, before ?? '', after) && !(fastPath && addsOneTest(path, before ?? '', after))
