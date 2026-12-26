# probity-claude-mod

Test-driven development for Claude Code: it checks each write Claude makes and refuses production code that no failing test asked for. The rules and the prompt are [Probity](https://github.com/nizos/probity)'s; Probity itself isn't needed.

It has two parts:
- **The mod** (`hooks/`), a plugin whose code runs inside the session, judges each write.
- **The gate** (`gate/`), a command hook, refuses a write the mod did not pass. Claude Code skips a mod that fails to load and carries on, and it has no setting that makes a mod required.

## Install
You need Node 22 or newer and bash.

    node install.mjs <project>

It copies both parts into `<project>/.claude/skills/tdd-check`, shows the two entries the gate needs in `<project>/.claude/settings.json` and asks before it adds them. Run it again to update. Then start a new Claude Code session in the project, or run `/reload-plugins`. Claude Code loads the mod only in a folder you have trusted.

The gate's entries belong in the project's settings, not in the plugin: a plugin that doesn't load would take its own gate along.

Commit the copied folder and the settings. They are plain files, so every git worktree has them too. Don't edit the copy: the installer prints a digest of its files, which a check of yours can pin.

## What it checks
**Writes** (Write and Edit) to files in the checked folders (`src/` and `tests/` unless you name others), at the top of the project or of any of its git worktrees:
1. A Python write that only deletes lines, changes imports or changes comments passes without a model. So does one that adds exactly one test.
2. Any other write goes to the model (Opus), which passes or refuses it. A failed call is tried once more.
3. A write that can't be judged is refused, with the reason.

**Shell commands** (`gate/tdd-rules.mjs`): one that would write into a checked folder is refused, because the mod sees only Write and Edit. The rules read the command's text, so a command that merely quotes such a write is refused too. A command that starts with `cd <absolute folder> &&` out of the project isn't checked.

**Commits** (`gate/commit.mjs`): `git commit` is refused until the tests have run after the last write that needs them.

## Settings
`tdd.config.json` at the top of the project. These are the defaults; a key that is left out keeps its own:

```json
{
  "folders": ["src", "tests"],
  "blockShellWrites": true,
  "testCommand": "pytest",
  "skip": {
    "files": ["**/*.md"],
    "exclude": ["**/src/**", "**/tests/**"]
  }
}
```

- `folders`: the checked folders, as plain paths from the top of the checkout (`packages/api/src`). Patterns aren't allowed, because the shell rules look for each folder's last name (`src`) in the command. Name the test folder too.
- `blockShellWrites`: `false` lets shell commands write into the checked folders. Nothing checks such a write, and it doesn't count as one that needs a test run before a commit. Writes by Write and Edit are still checked.
- `testCommand`: the command that runs the tests, found as words in a shell command.
- `skip`: a write needs no test run before a commit when it matches `files` and none of `exclude`. Without `exclude`, each checked folder is one. Paths are relative to the checkout; `*` stands for any text without a slash, `**` for any folders, hidden ones included. A write outside the project needs no test run. It never switches off the check of a write in a checked folder.

The project's own file counts in all its worktrees. While it is wrong (an unknown key, broken JSON), writes to the project, commits and guarded shell commands are refused with the reason; only the file itself can be written.

Any failure of the gate blocks the call. `disableAllHooks` turns everything off.

## Files it writes
`.tdd/` at the top of the checkout, which ignores itself in git:
- `passed/<call>` is the marker of one passed write. The gate deletes it when it is used, and any older than a day.
- `usage/`, when you create it, gets one file per model call with its verdict and token usage. They can hold quotes of your code.

## Develop
`npm ci`, then `npm test` (needs the `claude` command).

`hooks/rules.js` is Probity's rules text, copied from the tarball in `vendor/` by `npm run rules`, because a mod can import only its own files. It is under Probity's MIT license (`LICENSE`).
