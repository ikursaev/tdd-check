// What the gate and the git hook need to know of the shell commands that ../hooks/compare.js compares: the records in
// .tdd/running of a checkout.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isChecked } from '../hooks/config.js'

// The mod takes far less to compare. After this its session has ended.
const COMPARE_LIFE = 30_000

/** The text of a file, or null without one. The mod may take a record away at any time. */
export const textOf = (path) => {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null
    throw error
  }
}

/** The commands that run or whose changes aren't judged yet, as { id, at, session, tree, reason, ended }. */
export function commandsIn(checkout) {
  const folder = join(checkout, '.tdd/running')
  if (!existsSync(folder)) return []
  return readdirSync(folder).flatMap((name) => {
    const text = name.endsWith('.json') ? textOf(join(folder, name)) : null
    if (text === null) return []
    const id = name.slice(0, -5)
    const done = textOf(join(folder, `${id}.done`))
    return [{ id, ...JSON.parse(text), ended: done === null ? null : Number(done) }]
  })
}

/** Whether the mod compares this call in the checkout. */
export const isCompared = (checkout, id) => /^[\w-]+$/.test(id ?? '') && existsSync(join(checkout, '.tdd/running', `${id}.json`))

/** Whether the mod is finding out right now what a command wrote. */
export const isComparing = (checkout) =>
  commandsIn(checkout).some(({ ended, reason }) => ended !== null && reason === undefined && Date.now() - ended < COMPARE_LIFE)

/** The texts in the checked folders before the command, as "<blob>\t<path>": on the disk, and staged. */
function textsBefore(checkout, { id, tree }) {
  const git = (env, ...args) =>
    execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8', maxBuffer: 2 ** 30, env: { ...process.env, ...env } }).split('\0')
  const objects = { GIT_ALTERNATE_OBJECT_DIRECTORIES: join(checkout, '.tdd/compare/objects') }
  const index = join(checkout, '.tdd/running', `${id}.index`)
  return new Set([
    ...git(objects, 'ls-tree', '-r', '-z', '--full-tree', tree).map((line) => line.replace(/^\S+ \S+ /, '')),
    ...(existsSync(index) ? git({ GIT_INDEX_FILE: index }, 'ls-files', '-s', '-z') : []).map((line) => line.replace(/^\S+ (\S+) \d\t/, '$1\t')),
  ])
}

/** Whether the mod knew of this text of the file, or of a later Write or Edit, after the command began. */
function isKnown(checkout, [path, blob], at) {
  const [time, noted] = textOf(join(checkout, '.tdd/written', path))?.split(' ') ?? ['0']
  return Number(time) >= at && (noted === '-' || noted === blob)
}

/**
 * Why files that a shell command wrote hold a commit back, or null. `files` are the staged ones as [path, blob]. A
 * command that still runs counts only in its own session: it may be the one that commits.
 */
export function unjudgedWrites(checkout, files, config) {
  const parts = []
  for (const command of commandsIn(checkout)) {
    const isRunning = command.ended === null && command.reason === undefined
    if (isRunning && command.session !== process.env.CLAUDE_CODE_SESSION_ID) continue
    const before = textsBefore(checkout, command)
    const found = files.filter((file) => isChecked(file[0], config) && !before.has(`${file[1]}\t${file[0]}`) && !isKnown(checkout, file, command.at))
    if (found.length === 0) continue
    const why = isRunning
      ? 'the command that commits also wrote these files, so nothing has judged them. Commit in a command of its own'
      : command.reason !== undefined
        ? `a shell command that wrote these files is refused: ${command.reason}`
        : 'a shell command wrote these files and nothing has judged them. A command of Claude Code that names `git commit` has them judged: commit again that way; if that fails too, stop and report it'
    parts.push(`${why}:\n- ${found.map(([path]) => path).join('\n- ')}`)
  }
  return parts.length > 0 ? parts.join('\n') : null
}
