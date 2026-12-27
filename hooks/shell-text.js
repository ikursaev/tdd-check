// What a shell command says once the text it only quotes is taken out: messages, patterns and pasted file contents.
//
// It reads the shell's grammar roughly and never fails: from a quote that doesn't close on, the text stays as it is.

const SHELL = /(?:^|\/)(?:ba|z|da|k)?sh$/
// The start of a heredoc, but not of a `<<<`.
const HEREDOC = /^<<-?[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|(\\?)([^\s;&|()<>'"\\]+))/
// A blank or an operator inside quotes loses its meaning, and the words around it must not look like words of their own.
const flat = (text) => text.replace(/[^\w.,:/@%+=-]/g, '_')

/** The end of a double-quoted text that starts at `at`, after its closing quote, or -1. */
function doubleEnd(text, at) {
  for (let i = at + 1; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1
    else if (text.startsWith('$(', i)) {
      i = substitutionEnd(text, i + 2) - 1
      if (i < 0) return -1
    } else if (text[i] === '"') return i + 1
  }
  return -1
}

/** The end of a `$(` whose content starts at `at`, after its closing bracket, or -1. */
function substitutionEnd(text, at) {
  let depth = 1
  for (let i = at; i < text.length; i += 1) {
    const char = text[i]
    if (char === '\\') i += 1
    else if (char === "'" || char === '"') {
      const end = char === "'" ? text.indexOf("'", i + 1) + 1 : doubleEnd(text, i)
      if (end <= 0) return -1
      i = end - 1
    } else if (char === '(') depth += 1
    else if (char === ')') depth -= 1
    if (depth === 0) return i + 1
  }
  return -1
}

/** The commands that a double-quoted text or a heredoc runs: its `$(...)` and backticks. */
function substitutions(text) {
  const found = []
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1
    else if (text.startsWith('$(', i) && text[i + 2] !== '(') {
      const end = substitutionEnd(text, i + 2)
      if (end === -1) return found
      found.push(text.slice(i + 2, end - 1))
      i = end - 1
    } else if (text[i] === '`') {
      const end = text.indexOf('`', i + 1)
      if (end === -1) return found
      found.push(text.slice(i + 1, end))
      i = end
    }
  }
  return found
}

const asCommands = (texts) => texts.map((text) => `\n${shellText(text)}\n`).join('')

/** Whether the words of a command so far make the next one shell code: `bash -c`, `eval`. */
function takesCode(words) {
  if (words.includes('eval')) return true
  const shell = words.findIndex((word) => SHELL.test(word))
  return shell !== -1 && /^-[a-z]*c$/.test(words.at(-1))
}

/** The bodies of the heredocs that `line` opens: those a shell reads stay, others leave only what they run. */
function heredocs(command, at, open, words) {
  let out = ''
  for (const { end, isPlain } of open) {
    const lines = []
    while (at < command.length) {
      const stop = command.indexOf('\n', at) === -1 ? command.length : command.indexOf('\n', at)
      const line = command.slice(at, stop)
      at = stop + 1
      if (line.replace(/^\t+/, '') === end) break
      lines.push(line)
    }
    const body = lines.join('\n')
    out += words.some((word) => SHELL.test(word)) ? asCommands([body]) : asCommands(isPlain ? [] : substitutions(body))
  }
  return { out, at }
}

/** Whether part of the command may go on after it: a job of the shell (`&`), or a program that starts one. */
export function leavesJobs(command) {
  const text = shellText(command)
  return /(?<![&>|<\\])&(?![&>])/.test(text) || /(?<![\w./-])(?:setsid|nohup|disown|coproc|tmux|screen|systemd-run|daemonize|at|batch)(?=\s)/.test(text)
}

/** The command without comments, with quoted text made harmless and pasted text left out. */
export function shellText(command) {
  let out = ''
  let word = ''
  let words = []
  let lineWords = []
  let open = []
  const endWord = () => {
    if (word !== '') {
      words.push(word)
      lineWords.push(word)
    }
    word = ''
  }
  const add = (text) => {
    out += text
    word += text
  }
  for (let i = 0; i < command.length; ) {
    const char = command[i]
    const heredoc = char === '<' && command[i - 1] !== '<' ? HEREDOC.exec(command.slice(i, i + 200)) : null
    if (char === '\\') {
      if (command[i + 1] !== '\n') add(command.slice(i, i + 2))
      i += 2
    } else if (char === "'" || char === '"') {
      const end = char === "'" ? command.indexOf("'", i + 1) + 1 : doubleEnd(command, i)
      if (end <= 0) return out + command.slice(i)
      const text = command.slice(i + 1, end - 1)
      if (word === '' && takesCode(words)) out += asCommands([text])
      else {
        add(flat(text))
        if (char === '"') out += asCommands(substitutions(text)).replace(/\n$/, ' ')
      }
      i = end
    } else if (char === '#' && word === '' && !/\$$/.test(out)) {
      const end = command.indexOf('\n', i)
      i = end === -1 ? command.length : end
    } else if (heredoc !== null) {
      endWord()
      open.push({ end: heredoc[1] ?? heredoc[2] ?? heredoc[4], isPlain: heredoc[4] === undefined || heredoc[3] !== '' })
      out += '<< '
      i += heredoc[0].length
    } else if (/[\s;&|()<>`]/.test(char)) {
      endWord()
      out += char === '\n' ? ';\n' : char // A new line ends a command.
      i += 1
      if (/[;&|()\n`]/.test(char)) words = []
      if (char !== '\n') continue
      const read = heredocs(command, i, open, lineWords)
      out += read.out
      i = read.at
      open = []
      lineWords = []
    } else {
      add(char)
      i += 1
    }
  }
  return out
}
