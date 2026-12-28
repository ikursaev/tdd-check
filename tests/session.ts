// A session around the mod: files in memory, a model that answers as told, and writes that land in the files.
import type { HookFor, On } from 'claude-code'

export type ModelReply = Awaited<ReturnType<HookFor<'model.complete'>>>
type Files = Record<string, string>
type Session = {
  files: Files
  prompts: string[]
  models: unknown[]
  efforts: unknown[]
  told: { agentId?: string; text: string }[]
  commands: string[][]
  folders: (string | undefined)[]
  recorders: (string | undefined)[]
  messages: unknown[]
  ran: number
  now: number
  test: () => { exitCode: number; stdout: string; stderr: string }
}

export const FILE = '/repo/src/a.py'
export const OLD = 'import os\n\nLIMIT = 3\n'
const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
export const answer = (text: string): ModelReply => ({ value: { isAnswered: true, text, usage } })
export const PASS = answer('{"kind":"pass","reason":""}')
export const refuse = (reason: string) => answer(JSON.stringify({ kind: 'violation', reason }))
export const API_ERROR: ModelReply = { value: { isAnswered: false, reason: 'api-error', status: 429, error: 'rate_limit', usage } }

function stubFiles(on: On, files: Files) {
  on('session.root', () => ({ value: '/repo/docs' }))
  on('fs.exists', ($, e) => ({ value: e.path in files || Object.keys(files).some((path) => path.startsWith(`${e.path}/`)) }))
  on('fs.read', ($, e) => ({ value: files[e.path] }))
  on('fs.write', ($, e) => {
    files[e.path] = String(e.text)
    return { value: undefined }
  })
  on('fs.remove', ($, e) => {
    delete files[e.path]
    return { value: undefined }
  })
  on('fs.rename', ($, e) => {
    files[e.to] = files[e.from]
    delete files[e.from]
    return { value: undefined }
  })
  on('fs.list', ($, e) => {
    const names = Object.keys(files).filter((path) => path.startsWith(`${e.path}/`)).map((path) => path.slice(e.path!.length + 1))
    return { value: names.map((name) => ({ name, kind: 'file' as const, size: 1, mtimeMs: 0, isLink: false })) }
  })
}

function stubSession(on: On, seen: Session, reply: (attempt: number) => ModelReply | Promise<ModelReply>) {
  on('session.id', () => ({ value: 's1' }))
  on('session.messages', ($, e) => ({ value: seen.messages.slice(-(e.last ?? seen.messages.length)) as never }))
  on('session.waitUntil', () => ({ value: undefined }))
  on('session.append', ($, e, next) => {
    const [block] = e.message.content as { text: string }[]
    seen.told.push({ ...(e.agentId && { agentId: e.agentId }), text: block.text })
    return next(e)
  })
  on('clock.now', () => ({ value: seen.now }))
  on('model.complete', ($, e) => {
    seen.prompts.push(typeof e.prompt === 'string' ? e.prompt : (e.prompt as { text: string }[]).map(({ text }) => text).join(''))
    seen.models.push(e.model)
    seen.efforts.push('effort' in e ? e.effort : 'none')
    return reply(seen.prompts.length)
  })
  on('process.run', ($, e) => {
    const argv = [...e.argv]
    // As Claude Code does, for the input too.
    if (/\.claude\/settings/.test(`${argv.join(' ')} ${e.init?.stdin}`)) return { deny: 'a Claude Code settings file is not for plugins' }
    if (argv[0] === 'git') return { value: { exitCode: 0, stdout: 'worktree /repo\nHEAD x\n\nworktree /wt/a\n', stderr: '' } }
    seen.commands.push(argv)
    seen.folders.push(e.init?.cwd)
    seen.recorders.push(e.init?.env?.TDD_CHECK_RECORDER)
    return { value: seen.test() }
  })
}

/** Runs the tools: a write lands in the files unless its content says DENIED. */
function stubTools(on: On, seen: Session) {
  on('tool.call', ($, e) => {
    seen.ran += 1
    if (e.tool === 'Write') {
      if (e.content.includes('DENIED')) return { deny: 'no' }
      seen.files[e.file_path] = e.content
    }
    if (e.tool === 'Edit') seen.files[e.file_path] = seen.files[e.file_path].replace(e.old_string, () => e.new_string)
    return { result: 'ok' } as never
  })
}

export function session(on: On, reply: (attempt: number) => ModelReply | Promise<ModelReply>, config?: object | string) {
  const seen: Session = {
    files: {
      ...(config !== undefined && { '/repo/tdd.config.json': typeof config === 'string' ? config : JSON.stringify(config) }),
      [FILE]: OLD,
      '/repo/src/page.js': OLD,
      '/repo/.git/HEAD': '',
      '/wt/a/.git': 'gitdir: /repo/.git/worktrees/a\n',
      '/repo/build/b/.git': 'gitdir: ../../.git/worktrees/b\n',
      '/other/.git/HEAD': '',
      '/module/.git': 'gitdir: /repo/.git/modules/m\n',
    },
    prompts: [],
    models: [],
    efforts: [],
    told: [],
    commands: [],
    folders: [],
    recorders: [],
    messages: [],
    ran: 0,
    now: 1_000_000,
    test: () => ({ exitCode: 1, stdout: '1 failed', stderr: '' }),
  }
  stubFiles(on, seen.files)
  stubSession(on, seen, reply)
  stubTools(on, seen)
  return seen
}

export const edit = (old_string: string, new_string: string, file_path = FILE) => ({
  tool: 'Edit' as const,
  file_path,
  old_string,
  new_string,
})
export const write = (file_path: string, content: string) => ({ tool: 'Write' as const, file_path, content })

/** The files below one folder of a checkout's .tdd, by their name there. */
export const records = (seen: Session, folder: string, checkout = '/repo') => {
  const start = `${checkout}/.tdd/${folder}/`
  return Object.fromEntries(Object.entries(seen.files).filter(([path]) => path.startsWith(start)).map(([path, text]) => [path.slice(start.length), text]))
}
