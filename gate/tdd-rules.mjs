// The TDD rules about shell commands, for tdd-gate.mjs.
// Never loosen a pattern: a false positive costs a detour, a gap reopens a way around TDD.

// Written for the folders src and tests; forbiddenCommands() puts the project's own in their place.
const RULES = [
  // A `>` right before `=` is never a write into src/ or tests/: in a shell `>=3` redirects into a file
  // named `=3`, so a version specifier (`--with 'mutmut>=3' ... tests/test_x.py`) was refused for nothing.
  // `>|` (noclobber override) is a redirect too, and the `|` right after the `>` used to stop the
  // `[^;&|]*` span, so `echo x >| src/a.py` passed (2026-11-20). Likewise `>&word` writes the file `word`
  // unless the word is a digit or `-` (`2>&1`), and the `&` stopped the span; `>>=x` appends to a file `=x`.
  {
    match: /(?:>>?(?:\||&(?![\d-]))?(?![=>|])|\btee\b|\bsed\s+-i|\bperl\s+-[a-zA-Z]*i\b|\b(?:cp|(?<!\bgit\s+)mv|touch)\b)[^;&|]*\b(?:src|tests)\//,
    reason:
      'Change files under src/ and tests/ with the Edit/Write tools so TDD enforcement can check them.',
  },
  {
    match: /\b(?:python3?(?:\.\d+)?|node|perl|ruby)\b[^\n]*(?:<<|\s-[ce]\s)[\s\S]*?\b(?:src|tests)\//,
    reason:
      'Change files under src/ and tests/ with the Edit/Write tools so TDD enforcement can check them; an interpreter heredoc or -c/-e that names src/ or tests/ is refused. Read them with Read or Grep, and put analysis scripts under build/.',
  },
  // The two rules above need src/ or tests/ after the writer; a `cd` into those trees first let
  // `cd .../src/x && python3 - <<EOF ... open('y.py','w')` and `cd src && cat > y.py` through.
  {
    match:
      /\b(?:cd|pushd)\s+["']?(?:[^\s;&|"']*\/)?(?:src|tests)(?=[/\s"';&|]|$)[\s\S]*?\b(?:python3?(?:\.\d+)?|node|perl|ruby)\b[^\n]*(?:<<|\s-[ce]\s)/,
    reason:
      'Change files under src/ and tests/ with the Edit/Write tools so TDD enforcement can check them; an interpreter heredoc or -c/-e after a cd into src or tests is refused. Run analysis scripts from build/.',
  },
  {
    match:
      /\b(?:cd|pushd)\s+["']?(?:[^\s;&|"']*\/)?(?:src|tests)(?=[/\s"';&|]|$)[\s\S]*?(?:(?<![\d&])>>?(?!\s*(?:&\d|\/dev\/null))|\btee\b|\bsed\s+(?:-[a-zA-Z]*i|--in-place)|\b(?:cp|mv|touch)\b)/,
    reason:
      'Change files under src/ and tests/ with the Edit/Write tools so TDD enforcement can check them; a redirection, tee, sed -i, cp, mv or touch after a cd into src or tests is refused.',
  },
  {
    match:
      /^(?=[\s\S]*\b(?:sed\b[^;&|\n]*\s(?:-[a-zA-Z]*i|--in-place)|perl\b[^;&|\n]*\s-[a-zA-Z]*i\b))(?=[\s\S]*\b(?:src|tests)\b)/,
    reason:
      'Change files under src/ and tests/ with the Edit/Write tools so TDD enforcement can check them; a command with sed -i or perl -i that names src or tests anywhere (loop variables, find, xargs) is refused. An in-place edit of a build/ file goes in its own command.',
  },
  // A patch names its target files inside the patch, not on the command line, so the rules above
  // never see src/ or tests/: on 2026-10-23 a reviewer put test files into a worktree with
  // `git apply`. Copying a file from another commit (`git checkout <ref> -- tests/...`,
  // `git checkout <ref> tests/...`, `git restore --source`) writes unchecked content the same way.
  // A plain revert (`git checkout -- <path>`, `git checkout <path>`) stays allowed.
  {
    match:
      /\bgit\s+(?:apply|am)\b|\bpatch\s+(?:-[a-zA-Z-]|<)|\bgit\s+checkout\s+(?!--(?:\s|$))[^\s;&|]+\s+--\s[^;&|\n]*\b(?:src|tests)\b|\bgit\s+checkout(?:\s+-[^-\s]\S*)*\s+(?!-)[^\s;&|]+\s+(?!--(?:\s|$))[^;&|\n]*(?<![\w.-])(?:src|tests)(?=[/\s"']|$)|\bgit\s+restore\b[^;&|\n]*(?:--source|\s-s\s)/,
    reason:
      'Change files under src/ and tests/ with the Edit/Write tools so TDD enforcement can check them; git apply, git am, patch, and copying files from another commit (git checkout <ref> [--] <path> or git restore --source) are refused. Merge or cherry-pick a commit instead, or write the change with Edit/Write.',
  },
  // Tools that write a file without a shell redirect: a session audit (2026-11-19) found install, dd,
  // rsync, tar -x, ln, curl and wget passing every rule above. Each is matched only where a command
  // starts (after ; & | ( a newline or a backtick, past env assignments and sudo/env/xargs/timeout
  // prefixes), so `grep install src/...` and a worktree named `rv-dd-x` are not refused; any mention
  // of src or tests in the same command then refuses it. tar is refused only when it extracts.
  {
    match:
      /(?:^|[;&|(\n`])\s*(?:(?:\w+=\S*|sudo|env|exec|nice|nohup|xargs(?:\s+-\S+)*|timeout\s+\S+)\s+)*(?:install|dd|rsync|ln|curl|wget|tar(?=[^;&|\n]*\s-[a-zA-Z]*x|[^;&|\n]*\s--(?:extract|get)\b|\s+[a-zA-Z]*x[a-zA-Z]*\s))\s[^;&|\n]*(?<![\w.-])(?:src|tests)(?=[/\s"']|$)/,
    reason:
      'Change files under src/ and tests/ with the Edit/Write tools so TDD enforcement can check them; install, dd, rsync, tar -x, ln, curl and wget naming src or tests are refused.',
  },
]

/**
 * A command that looks like a write to tdd.config.json. The user is asked before it runs, so here a false positive
 * costs a question.
 */
export const WRITES_SETTINGS =
  /(?:>\|?\s*(?:"[^"\n]*|'[^'\n]*|[^\s;&|<>]*)|(?:\b(?:tee|cp|mv|rm|touch|ln|dd|truncate|curl)\b|\b(?:sed|perl)\b[^;&|\n]*\s-[a-z-]*i|\bgit\s[^;&|\n]*\b(?:checkout|restore)\b)[^;&|\n]*|\b(?:python3?|node)\b[^\n]*(?:<<|\s-[ce]\s)[\s\S]*)tdd\.config\.json/i

/**
 * The rules for the project's settings. Of `packages/api/src` they look for
 * `src`, because a command can reach the folder by a relative path.
 */
export function forbiddenCommands({ folders }) {
  const names = [...new Set(folders.map((folder) => folder.split('/').at(-1).replaceAll('.', '\\.')))].join('|')
  const listed = (end, word) => folders.map((folder) => folder + end).join(` ${word} `)
  return RULES.map(({ match, reason }) => ({
    match: new RegExp(match.source.replaceAll('(?:src|tests)', () => `(?:${names})`), match.flags),
    reason: reason
      .replaceAll('src/ and tests/', () => listed('/', 'and'))
      .replaceAll('src/ or tests/', () => listed('/', 'or'))
      .replaceAll('src or tests', () => listed('', 'or')),
  }))
}
