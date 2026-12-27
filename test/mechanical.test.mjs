import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isMechanicalEdit } from '../hooks/mechanical.js'

const BASE = `import os
from a import (
    f,
    g,
)

LIMIT = 3  # the most


def run(x):
    """Doc."""
    if x > LIMIT:
        return f(x)
    return "# not a comment"
`

function edit(old, text) {
  assert.equal(BASE.split(old).length, 2)
  return BASE.replace(old, () => text)
}

const PASSES = {
  unchanged: BASE,
  'deleted lines': edit('    if x > LIMIT:\n        return f(x)\n', ''),
  'added import': edit('import os\n', 'import os\nimport sys\n'),
  "import of a builtin's name that no code uses": edit('import os\n', 'import os\nfrom b import len\n'),
  'added name in parentheses': edit('    g,\n', '    g,\n    h as i,\n'),
  'import inside a function': edit('    """Doc."""\n', '    """Doc."""\n    from b import c\n'),
  'removed import': edit('import os\n', ''),
  'reworded comment': edit('# the most', '# the largest allowed'),
  'added comment and blank line': edit('LIMIT = 3', '# why\n\nLIMIT = 3'),
}
const NEEDS_JUDGMENT = {
  'changed code': edit('LIMIT = 3', 'LIMIT = 4'),
  'added code': `${BASE}\n\nrun(1)\n`,
  'part of a line deleted': edit('return f(x)', 'return x'),
  'line moved': `${edit('LIMIT = 3  # the most\n', '')}LIMIT = 3\n`,
  'text in a string': edit('# not a comment', '# another text'),
  docstring: edit('Doc.', 'Other.'),
  'import swapped to another module': edit('from a import (', 'from b import ('),
  'alias swapped': edit('    g,\n', '    g as f,\n'),
  "import takes a function's name": edit('import os\n', 'import os\nfrom b import run\n'),
  "import takes a constant's name": edit('import os\n', 'import os\nfrom b import LIMIT\n'),
  'star import': edit('import os\n', 'import os\nfrom b import *\n'),
  'code after an import': edit('import os\n', 'import os; os.abort()\n'),
  'import line inside a string': edit('"""Doc."""', '"""Doc.\nimport os2\n"""'),
  'directive comment': edit('# the most', '# type: ignore'),
  'unterminated string': `${BASE}'`,
  'quote reused inside an f-string': `${BASE}y = f"{d["#"]}"\n`,
}

for (const [name, after] of Object.entries(PASSES)) {
  test(`passes without a model: ${name}`, () => assert.equal(isMechanicalEdit('src/a.py', BASE, after), true))
}
for (const [name, after] of Object.entries(NEEDS_JUDGMENT)) {
  test(`needs judgment: ${name}`, () => assert.equal(isMechanicalEdit('src/a.py', BASE, after), false))
}

test('an import of a name that the code already uses needs judgment', () => {
  const python = 'def f(x):\n    raise ValueError(x)\n'
  assert.equal(isMechanicalEdit('src/a.py', python, `from b import ValueError\n${python}`), false)
  const typescript = 'export const f = () => new Uint8Array(3)\n'
  assert.equal(isMechanicalEdit('src/a.ts', typescript, `import { Uint8Array } from './b'\n${typescript}`), false)
})

test('removing a comment that tools read needs judgment', () => {
  assert.equal(isMechanicalEdit('src/a.py', 'x = f()  # type: ignore\n', 'x = f()\n'), false)
})

test('a new file passes only without code', () => {
  assert.equal(isMechanicalEdit('src/a.py', '', '# note\nfrom a import f\n'), true)
  assert.equal(isMechanicalEdit('src/a.py', '', 'x = 1\n'), false)
})

test('only Python, JavaScript and TypeScript files pass', () => {
  assert.equal(isMechanicalEdit('src/a.css', 'a\nb\n', 'a\n'), false)
})
