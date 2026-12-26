// The optional part of install.mjs (--git-hook): the commit check as a git hook, for projects tested with pytest.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const CHECK = '.claude/skills/tdd-check/gate/commit-check.mjs'
const CONFTEST = `# Notes which test files ran, for the commit check of tdd-check.
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent / ".claude/skills/tdd-check/record"))
pytest_plugins = ["tdd_record"]
`
// A checkout of an older commit has no copy of the check.
const HOOK = `#!/bin/sh
check="$(git rev-parse --show-toplevel)/${CHECK}"
[ ! -f "$check" ] || exec node "$check"
`
const PRE_COMMIT = `  - repo: local
    hooks:
      - id: tdd-check
        name: the tests in the commit have run
        entry: node ${CHECK}
        language: system
        always_run: true
        pass_filenames: false
`

/** Creates the file, or says what to add to one that is there. Returns null when nothing is left to do. */
function provide(path, name, text, isThere, options) {
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text, options)
    console.log(`Created ${path}.`)
    return null
  }
  return readFileSync(path, 'utf8').includes(isThere) ? null : `Add to ${path}, which has its own content:\n\n${name}`
}

function switchSettings(path) {
  const settings = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
  if (settings.commitCheck?.gitHook === true) return
  settings.commitCheck = { ...settings.commitCheck, gitHook: true }
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`)
  console.log(`Set commitCheck.gitHook to true in ${path}.`)
}

/** Whether a conftest.py of the project already loads the recorder. */
const loadsRecorder = (project) =>
  spawnSync('git', ['-C', project, 'grep', '-q', '--untracked', 'tdd_record', '--', 'conftest.py', '*/conftest.py']).status === 0

/** What remains to be done by hand so that a git commit in the project runs the check. */
export function addGitHook(project) {
  const hook = execFileSync('git', ['-C', project, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks/pre-commit'], {
    encoding: 'utf8',
  }).trim()
  const preCommit = join(project, '.pre-commit-config.yaml')
  const left = loadsRecorder(project) ? [] : [provide(join(project, 'conftest.py'), CONFTEST, CONFTEST, 'tdd_record')]
  if (existsSync(preCommit)) {
    left.push(provide(preCommit, PRE_COMMIT, '', 'commit-check.mjs'))
    if (!existsSync(hook)) left.push(`Run \`pre-commit install\` in ${project}.`)
  } else {
    left.push(provide(hook, HOOK, HOOK, 'commit-check.mjs', { mode: 0o755 }))
  }
  switchSettings(join(project, 'tdd.config.json'))
  return left.filter((step) => step !== null)
}
