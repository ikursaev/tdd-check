// Node preload (NODE_OPTIONS=--require): notes which test files ran, and on which content, like tdd_record.py does for
// pytest. It knows Vitest, Jest and Node's own test runner. Every node process of a session loads it, whatever its
// version, so it does next to nothing in one that runs no tests. Recording never fails or changes a run.
'use strict'

// As TEST_FILE in ../hooks/javascript.js, which a CommonJS file can't load.
const TEST_FILE = /(?:\.(?:test|spec)|(?:^|\/)__tests__\/.*)\.[cm]?[jt]sx?$/
// A run inside a git hook sees the hook's files, not the session's. One inside a test is not the session's either.
const NESTED = ['PRE_COMMIT', 'GIT_INDEX_FILE', 'PYTEST_CURRENT_TEST', 'TDD_CHECK_NESTED']

const start = Date.now()
const ran = new Set()

/** The git checkout that holds the file, or null. */
function checkoutOf(path) {
  const { existsSync } = require('fs')
  const { dirname, join } = require('path')
  for (let folder = dirname(path); ; folder = dirname(folder)) {
    if (existsSync(join(folder, '.git'))) return folder
    if (dirname(folder) === folder) return null
  }
}

function write(path, text) {
  const fs = require('fs')
  fs.mkdirSync(require('path').dirname(path), { recursive: true })
  const partial = `${path}.${process.pid}.part`
  fs.writeFileSync(partial, text)
  fs.renameSync(partial, path)
}

function record(root, names) {
  const { join } = require('path')
  const input = names.map((name) => `${name}\n`).join('')
  const options = { cwd: root, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }
  const blobs = require('child_process').execFileSync('git', ['hash-object', '--stdin-paths'], options).split('\n')
  if (!require('fs').existsSync(join(root, '.tdd/.gitignore'))) write(join(root, '.tdd/.gitignore'), '*\n')
  names.forEach((name, index) => write(join(root, '.tdd/ran', name), `${blobs[index]}\n`))
}

function recordAll() {
  const { realpathSync, statSync } = require('fs')
  const { relative } = require('path')
  const checkouts = new Map()
  for (const name of ran) {
    const path = realpathSync(name)
    const root = checkoutOf(path)
    // What a file held when the run read it is unknown once it has changed.
    if (root === null || statSync(path).mtimeMs >= start) continue
    checkouts.set(root, [...(checkouts.get(root) || []), relative(root, path)])
  }
  for (const [root, names] of checkouts) record(root, names)
}

/** Records at the end of this process what `ran` holds by then. */
function watch() {
  process.env.TDD_CHECK_NESTED = '1'
  process.on('exit', () => {
    try {
      recordAll()
    } catch {
      // The commit check asks for another run.
    }
  })
}

/** Jest's results name the test files. */
function watchJest() {
  const Module = require('module')
  const load = Module._load
  Module._load = function (request, ...rest) {
    const loaded = load.call(this, request, ...rest)
    if (request !== '@jest/core') return loaded
    const runCLI = async (...args) => {
      const outcome = await loaded.runCLI(...args)
      for (const { testFilePath } of outcome.results.testResults) ran.add(testFilePath)
      return outcome
    }
    return Object.create(loaded, { runCLI: { value: runCLI, enumerable: true } })
  }
}

/** Vitest reads a test file, in its main process, only to run it. */
function watchVitest() {
  const { promises } = require('fs')
  const { readFile } = promises
  promises.readFile = function (path, ...rest) {
    if (typeof path === 'string' && TEST_FILE.test(path)) ran.add(path)
    return readFile.call(this, path, ...rest)
  }
  require('module').syncBuiltinESMExports()
}

function setUp() {
  const main = process.argv[1]
  if (!main || !require('worker_threads').isMainThread || NESTED.some((name) => name in process.env)) return
  const [, runner] = /(?:^|\/)(jest|vitest)(?:\.m?js)?$/.exec(main) || []
  if (runner === 'jest') watchJest()
  else if (runner === 'vitest' && process.argv[2] !== 'list') watchVitest()
  // Node's runner starts a process for each file.
  else if (TEST_FILE.test(main) && !process.execArgv.some((option) => ['--test', '--check', '-c'].includes(option))) ran.add(main)
  else return
  watch()
}

try {
  setUp()
} catch {
  // As above.
}
