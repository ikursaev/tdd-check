# tdd-check

Test-driven development for Claude Code: it checks each write Claude makes and refuses production code that no failing test asked for. The rules and the prompt are [Probity](https://github.com/nizos/probity)'s; Probity itself isn't needed.

It has two parts:
- **The mod** (`hooks/`), a plugin whose code runs inside the session, judges each write.
- **The gate** (`gate/`), a command hook, refuses a write the mod did not pass. Claude Code skips a mod that fails to load and carries on, and it has no setting that makes a mod required.

## Install
You need Node 22 or newer and bash. In Claude Code:

    /plugin marketplace add ikursaev/tdd-check
    /plugin install tdd-check@tdd-check
    /reload-plugins

Then, once in each project:

    /tdd-check:setup

The plugin alone checks your writes in every project, but nothing notices when it doesn't load. The setup makes it binding: it copies the mod and the gate into the project's `.claude/skills/tdd-check` and adds the gate's two entries to `.claude/settings.json`. Commit both, and run `/reload-plugins` or start a new session. The check then works for everyone who opens the project, without the plugin too. Claude Code loads the mod only in a folder you have trusted.

To update, run `/plugin marketplace update tdd-check`, `/plugin update tdd-check@tdd-check` and `/reload-plugins`, then the setup again in each project.

Without the plugin, `node install.mjs <project>` in a clone of this repository does the same as the setup and asks before it changes the settings.

When a project has the copy and you have the plugin, Claude Code loads the plugin only. `/plugin` then lists the copy as not loaded, which is harmless.

The gate's entries belong in the project's settings, not in the plugin: a plugin that doesn't load would take its own gate along.

The copy is plain files, so every git worktree has it too. Don't edit the copy: the installer prints a digest of its files, which a check of yours can pin.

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
