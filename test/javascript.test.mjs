// What the check knows of JavaScript and TypeScript: edits that pass without the model, tests, and their runner.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { TEST_FILE, argumentsFor, testRunOf, testsIn } from '../hooks/javascript.js'
import { isMechanicalEdit } from '../hooks/mechanical.js'

const BASE = `import fs from 'node:fs'
import {
  f,
  g,
} from './a'
const { h } = require('./h')

const LIMIT = 3 // the most

/** Doc. */
export function run(x: number) {
  if (x > LIMIT) return f(x) / 2
  const text = \`# \${x /* odd */ + \`// \${h}\`} // not a comment
import z from 'z'\`
  return text.replace(/['"\`/]/g, '') + "// not a comment"
}
`

function edit(old, text) {
  assert.equal(BASE.split(old).length, 2, old)
  return BASE.replace(old, () => text)
}

const PASSES = {
  unchanged: BASE,
  'deleted lines': edit('  if (x > LIMIT) return f(x) / 2\n', ''),
  'added import': edit("import fs from 'node:fs'\n", "import fs from 'node:fs'\nimport os, { type A, b as c } from 'node:os'\nimport * as d from \"d\";\n"),
  'added type import': edit("import fs from 'node:fs'\n", "import fs from 'node:fs'\nimport type { T } from './t'\n"),
  'added name in braces': edit('  g,\n', '  g,\n  i as j,\n'),
  'added require': edit("const { h } = require('./h')\n", "const { h, k: l } = require('./h')\nconst m = require('m');\n"),
  'removed import': edit("import fs from 'node:fs'\n", ''),
  'reworded comments': edit('// the most', '// the largest allowed').replace('/** Doc. */', '/**\n * Other.\n */'),
  'added comment and blank line': edit('const LIMIT', '// why\n\nconst LIMIT'),
}
const NEEDS_JUDGMENT = {
  'changed code': edit('LIMIT = 3', 'LIMIT = 4'),
  'added code': `${BASE}\nrun(1)\n`,
  'part of a line deleted': edit('f(x) / 2', 'f(x)'),
  'text in a string': edit('"// not a comment"', '"// another text"'),
  'text in a template': edit('} // not a comment', '} // another text'),
  'import line in a template': edit("import z from 'z'`", "import y from 'y'`"),
  'text in a regular expression': edit("/['\"`/]/g", "/['\"`/x]/g"),
  'import swapped to another module': edit("from './a'", "from './b'"),
  'alias swapped': edit('  g,\n', '  g as f,\n'),
  'default import swapped to a named one': edit('import fs from', 'import { fs } from'),
  "import takes a global's name": edit("import fs from 'node:fs'\n", "import fs from 'node:fs'\nimport { fetch } from 'undici'\n"),
  "import takes a constant's name": edit("import fs from 'node:fs'\n", "import fs from 'node:fs'\nimport { LIMIT } from './b'\n"),
  'import for its effects': edit("import fs from 'node:fs'\n", "import fs from 'node:fs'\nimport './setup'\n"),
  'require that is called': edit("require('./h')\n", "require('./h')\nconst n = require('n')(1)\n"),
  'export from': edit("import fs from 'node:fs'\n", "import fs from 'node:fs'\nexport { p } from './p'\n"),
  'code after an import': edit("'node:fs'\n", "'node:fs'; run(1)\n"),
  'directive comment': edit('// the most', '// eslint-disable-line'),
  'compiler comment': edit('const LIMIT', '// @ts-ignore\nconst LIMIT'),
  'unterminated string': `${BASE}'`,
  'unterminated template': `${BASE}\``,
  'slash that may start a regular expression': `${BASE}if (x) /'/.test("'") // b\n`,
}
for (const [name, after] of Object.entries(PASSES)) {
  test(`passes without a model: ${name}`, () => assert.equal(isMechanicalEdit('src/a.ts', BASE, after), true))
}
for (const [name, after] of Object.entries(NEEDS_JUDGMENT)) {
  test(`needs judgment: ${name}`, () => assert.equal(isMechanicalEdit('src/a.ts', BASE, after), false))
}

test('every kind of JavaScript file passes, a new one only without code', () => {
  for (const end of ['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts']) {
    assert.equal(isMechanicalEdit(`src/a.${end}`, '', "// note\nimport { f } from './f'\n"), true)
    assert.equal(isMechanicalEdit(`src/a.${end}`, '', 'x = 1\n'), false)
  }
})

test('with JSX, only changes to the imports at the top pass', () => {
  const page = `// Page\nimport React from 'react'\n\nexport const Page = () => (\n  <p title="a">\n    Don't // go\n  </p>\n)\n`
  const passes = (after) => isMechanicalEdit('src/page.tsx', page, after)
  assert.equal(passes(page.replace("'react'\n", "'react'\nimport {\n  A,\n} from './a'\n")), true)
  assert.equal(passes(page.replace('// Page', '// The page')), true)
  assert.equal(passes(page.replace("'react'\n", "'react'\nimport { fetch } from './a'\n")), false)
  assert.equal(passes(page.replace("'react'\n", "'react'\nrun()\n")), false)
  assert.equal(passes(page.replace('// go', '// stay')), false)
  assert.equal(passes(page.replace('// go', '')), false)
  assert.equal(isMechanicalEdit('src/a.jsx', 'const a = <p>a // b</p>\n', 'const a = <p>a // c</p>\n'), false)
})

test('the tests in a file, by name where it is plain', () => {
  const text = `describe('a', () => {
  it('one', () => {})
  test.only("it's two", async () => {})
  // it('no', () => {})
  const text = \`
  it('no', () => {})\`
  it.each([1])('three %i', () => {})
  test(\`four \${x}\`, () => {})
  it(
    'five', () => {})
  test.beforeEach(() => {})
  test.describe('b', () => {})
  fit(x)
})
`
  assert.deepEqual(testsIn(text), ['one', "it's two", null, null, null])
  assert.deepEqual(testsIn("it('six', () => render(<p>Don't</p>))\n"), ['six'])
})

test('which files are test files, for the mod and for the recorder', () => {
  const names = { 'src/a.test.ts': true, 'src/a.spec.jsx': true, 'a.test.mjs': true, 'src/__tests__/a.js': true, 'src/test.ts': false, 'src/latest.js': false, 'src/a.test.py': false, 'src/a.test.ts.snap': false }
  for (const [name, is] of Object.entries(names)) assert.equal(TEST_FILE.test(name), is, name)
  assert.equal(readFileSync(new URL('../record/tdd_record.cjs', import.meta.url), 'utf8').includes(`const TEST_FILE = ${TEST_FILE}\n`), true)
})

const pack = (folder, content) => ({ folder, text: JSON.stringify(content) })
const VITEST = pack('', { devDependencies: { vitest: '^5' } })
const JEST = pack('packages/a', { devDependencies: { jest: '^30' } })
const GLOBALS = "it('a', () => {})\n"
const shown = (run) => run && [run.runner, run.folder, run.command]

test('the runner is the one the file imports, else that of the nearest package', () => {
  const runs = [
    [GLOBALS, [JEST, VITEST], ['jest', 'packages/a', 'jest']],
    [GLOBALS, [{ folder: 'b', text: '{' }, VITEST], ['vitest', '', 'vitest run']],
    [GLOBALS, [pack('', {})], null],
    [GLOBALS, [pack('', { scripts: { test: 'jest' }, devDependencies: { jest: '1', vitest: '1' } })], ['jest', '', 'jest']],
    [GLOBALS, [pack('', { devDependencies: { jest: '1', vitest: '1' } })], null],
    ["import { expect, it } from 'vitest'\n", [JEST, VITEST], ['vitest', '', 'vitest run']],
    ["import { it } from '@jest/globals'\n", [VITEST], ['jest', '', 'jest']],
    ["import { test } from 'node:test'\n", [VITEST], ['node', '', 'node --test']],
    ["const test = require('node:test')\n", [pack('b', { scripts: { test: 'tsc && node --import tsx --test "test/*.ts"' } })], ['node', 'b', 'node --import tsx --test']],
  ]
  for (const [text, packages, run] of runs) assert.deepEqual(shown(testRunOf(text, packages, null)), run, text)
})

test('tests of a runner it does not know are left alone', () => {
  for (const text of ["import { test, expect } from '@playwright/test'\n", "import { test } from './fixtures'\n", "import test from 'ava'\n", "import { page } from '@playwright/test'\n"]) {
    assert.equal(testRunOf(text + GLOBALS, [VITEST], null), null, text)
    assert.equal(testRunOf(text + GLOBALS, [VITEST], 'vitest run'), null, text)
  }
})

test('the options of each runner, for a file name that holds characters of patterns', () => {
  const file = '/p/(b)/[id].test.js'
  assert.deepEqual(argumentsFor('vitest', file, ['a.b', 'c']), [file, '--testNamePattern=a\\.b|c'])
  assert.deepEqual(argumentsFor('jest', file, ['a', null]), ['--runTestsByPath', file])
  assert.deepEqual(argumentsFor('node', file, ['a']), ['--test-name-pattern=a', '/p/[(]b[)]/[[]id[]].test.js'])
  assert.deepEqual(argumentsFor(null, file, ['a']), [file])
})

test('newTests.jsCommand takes the place of the found command', () => {
  assert.deepEqual(shown(testRunOf(GLOBALS, [JEST], 'yarn jest -c x')), ['jest', 'packages/a', 'yarn jest -c x'])
  assert.deepEqual(shown(testRunOf(GLOBALS, [], 'npm test --')), [null, '', 'npm test --'])
})
