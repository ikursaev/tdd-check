# tdd-check

Test-driven development for Claude Code. Refuses production code that no failing test asked for. Rules and prompt come from [Probity](https://github.com/nizos/probity), which isn't required.

- **Mod** (`hooks/`): judges each write from inside the session.
- **Gate** (`gate/`): a project hook that refuses writes the mod didn't pass. Needed because Claude Code silently skips a mod that fails to load.

## Install
Requires Node 22+ and bash.

    /plugin marketplace add ikursaev/tdd-check
    /plugin install tdd-check@tdd-check
    /reload-plugins

Once per project, to enforce the check:

    /tdd-check:setup

This copies the mod and the gate to `.claude/skills/tdd-check` and adds two hooks to `.claude/settings.json`. Commit both and reload. Collaborators don't need the plugin, but must trust the folder. Don't edit the copy.

Without the plugin: `node install.mjs <project>`.

To update:

    /plugin marketplace update tdd-check
    /plugin update tdd-check@tdd-check
    /reload-plugins
    /tdd-check:setup

If a project has the copy and you have the plugin, only the plugin loads. `/plugin` lists the copy as not loaded.

## Checks
| Action | Rule |
|---|---|
| Write or Edit in a checked folder | Needs a failing test. Judged by the model; refused if it can't be judged. |
| Same, Python: only imports, comments or deletions, or one new test | Passes without the model. |
| Shell command | Refused if its text looks like a write to a checked folder. |
| `git commit` | Refused until the tests have run after the last write that needs them. |

All git worktrees of the project are covered. Files outside it are not, nor are commands that start with `cd <absolute path outside> &&`.

If the gate fails, the call is blocked. `disableAllHooks` turns everything off.

## Settings
`tdd.config.json` at the top of the project. Defaults:

```json
{
  "folders": ["src", "tests"],
  "model": "opus",
  "blockShellWrites": true,
  "testCommand": "pytest",
  "skip": {
    "files": ["**/*.md"],
    "exclude": []
  }
}
```

- `folders`: checked folders, tests included. Plain paths, no patterns.
- `model`: judges the writes. A cheaper one is less careful.
- `blockShellWrites`: `false` allows shell writes to checked folders, unchecked.
- `testCommand`: what counts as a test run before a commit.
- `skip`: files the write and commit checks ignore, unless they match `exclude`. `*` stops at a slash, `**` doesn't. Shell commands are judged by folder only.

An invalid file blocks project writes, commits and guarded shell commands until it is fixed.

## Files written
`.tdd/` in each checkout, ignored by git:
- `passed/`: one marker per passed write, deleted on use.
- `usage/`: create it to log each model call's verdict and tokens. Logs may quote your code.

## Develop
`npm ci && npm test` (needs `claude`). `npm run rules` regenerates `hooks/rules.js` from the Probity tarball in `vendor/` (MIT, see `LICENSE`).
