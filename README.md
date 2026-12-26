# tdd-check

Test-driven development for Claude Code. Refuses production code that no failing test asked for. Rules and prompt come from [Probity](https://github.com/nizos/probity), which isn't required.

- **Mod** (`hooks/`): judges each write from inside the session, in the background.
- **Gate** (`gate/`): project hooks that refuse writes the mod didn't see, and commits of writes it refused. Needed because Claude Code silently skips a mod that fails to load.

## Install
Requires Node 22+ and bash.

    /plugin marketplace add ikursaev/tdd-check
    /plugin install tdd-check@tdd-check
    /reload-plugins

Once per project, to enforce the check:

    /tdd-check:setup

This copies the mod and the gate to `.claude/skills/tdd-check` and adds four hooks to `.claude/settings.json`. Commit both and reload. Collaborators don't need the plugin, but must trust the folder. Don't edit the copy.

Without the plugin: `node install.mjs <project> [--git-hook]`.

To update:

    /plugin marketplace update tdd-check
    /plugin update tdd-check@tdd-check
    /reload-plugins
    /tdd-check:setup

If a project has the copy and you have the plugin, only the plugin loads. `/plugin` lists the copy as not loaded.

## Checks
| Action | Rule |
|---|---|
| Write or Edit in a checked folder | Needs a failing test. Judged by the model, see [Verdicts](#verdicts). |
| Same, Python: only imports, comments or deletions, or one new test | Passes without the model. |
| Write or Edit that adds a Python test | The new test runs at once; the agent sees the result. |
| Shell command | Refused if its text looks like a write to a checked folder. |
| `git commit` | See [Commits](#commits). |

All git worktrees of the project are covered. Files outside it are not, nor are commands that start with `cd <absolute path outside> &&`.

If the gate fails, the call is blocked. `disableAllHooks` turns everything off.

## Verdicts
A write runs at once and is judged meanwhile, usually within 5 seconds. If it is refused, the agent is told and must undo or correct it. The next write of that file is judged from the text before the refusal.

- **Commit:** waits for the verdicts, up to 60 seconds. Refused while a write in that checkout is refused or unjudged. If the command doesn't show where it commits, only the session's own writes count.
- **End of a turn:** waits too, and tells the agent once of its own refused writes.
- **No verdict** (API error, closed app, ended session): the write stays unjudged. The next commit asks the model again, from any session.

With `judgeInBackground: false`, each write waits for its verdict and a refused one never runs.

## Settings
`tdd.config.json` at the top of the project. Defaults:

```json
{
  "folders": ["src", "tests"],
  "model": "opus",
  "judgeInBackground": true,
  "newTests": {
    "run": true,
    "command": "pytest -q",
    "seconds": 60
  },
  "blockShellWrites": true,
  "commitCheck": {
    "session": true,
    "gitHook": false,
    "testCommand": "pytest"
  },
  "skip": {
    "files": ["**/*.md"],
    "exclude": []
  }
}
```

- `folders`: checked folders, tests included. Plain paths, no patterns.
- `model`: judges the writes. A cheaper one is less careful.
- `judgeInBackground`: see [Verdicts](#verdicts).
- `newTests`: runs the tests a write adds: `command <file> -k <names>`, in the checkout, stopped after `seconds`.
- `blockShellWrites`: `false` allows shell writes to checked folders, unchecked.
- `commitCheck`: see [Commits](#commits).
- `skip`: files every check ignores, unless they match `exclude`. `*` stops at a slash, `**` doesn't. Shell commands are judged by folder only.

An invalid file blocks project writes, commits and guarded shell commands until it is fixed.

## Commits
Two rules, each `true` or `false` in `commitCheck`:

| | `session` | `gitHook` |
|---|---|---|
| Commit needs | Any run of `testCommand` after Claude's last write | A pytest run of each test file in it that holds a test, with the content being committed |
| Without test files | Same | Nothing |
| Applies to | Claude | Everyone who commits |
| Set up by | Nothing | `/tdd-check:setup`, once per clone |

Neither looks at whether the tests passed. `gitHook` runs no tests; in a merge it only wants test files that match neither side. `git commit --no-verify` skips it; Claude can't use that option.

## Files written
`.tdd/` in each checkout, ignored by git:
- `passed/`: one marker per passed write, deleted on use.
- `pending/`: writes without a verdict, with the prompt for the model. Deleted once judged.
- `refused/`: refused writes that still stand.
- `ran/`: which content of each test file pytest last ran, with `gitHook`.
- `usage/`: create it to log each model call's verdict and tokens. Logs may quote your code.

## Develop
`npm ci && npm test` (needs `claude` and `uv`). `npm run rules` regenerates `hooks/rules.js` from Probity (MIT, see `LICENSE`), a release linked in `package.json`.
