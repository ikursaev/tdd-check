// The rules for a command that holds a `git commit`. Git runs commit-check.mjs, which checks the commit itself: here
// that hook must only be there and not be skipped.
import { commits } from '../hooks/config.js'
import { shellText } from '../hooks/shell-text.js'
import { register } from './git-hook.mjs'
import { isInGit, realPath } from './project.mjs'

// Also `git -C <folder> commit`. Reading the settings of hooks is no way around them, changing them is.
const SKIPS_HOOKS =
  /\bgit\b[^;&|\n]*\bcommit\b[^;&|\n]*\s(?:--no-verify|-[a-zA-Z]*n[a-zA-Z]*)(?=\s|$)|(?:core\.hookspath|\bgit\b[^;&|\n]*\shook\.[\w-]+\.\w+)(?:=|[ \t]+[^\s;&|<>)\d])|--(?:unset(?:-all)?|remove-section|rename-section)[ \t]+(?:core\.hookspath|hook\.)/i

/** Why a command must wait, or null when it commits nothing or may commit. */
export function commitRefusal(command, project) {
  const text = shellText(command)
  if (SKIPS_HOOKS.test(text)) {
    return 'Commit without --no-verify, -n or a change to the settings of git hooks: one of them checks the commit.'
  }
  if (!commits(text) || !isInGit(realPath(project))) return null
  const problem = register(project)
  return problem === null ? null : `${problem} Stop and ask the user to update git.`
}
