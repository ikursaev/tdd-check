# tdd-check

Test-driven development for Claude Code. Refuses production code that no failing test asked for. Rules and prompt come from [Probity](https://github.com/nizos/probity), which isn't required.

- **Mod** (`hooks/`): judges each write from inside the session, in the background, those of shell commands included.
- **Gate** (`gate/`): hooks of the plugin that refuse writes the mod didn't see, and commits of writes it refused. Needed because Claude Code silently skips a mod that fails to load.

Everything is in the plugin. A project holds only its settings, `tdd.config.json`, if it has any. Without the plugin nothing is checked.

## Compared with Probity
Both use the same TDD rules, and both read the session to see whether a failing test asked for the code. As of Probity 1.10.1:

| | tdd-check | Probity |
|---|---|---|
| Agents | Claude Code | Claude Code, Codex, GitHub Copilot CLI |
| Rules | TDD only | TDD, commands, file contents, file names, your own |
| Runs as | A mod inside the session, with a gate of hooks | A hook that starts a program for each call |
| A write | Runs at once, judged meanwhile. A refused one must be undone (`judgeInBackground: false` judges first) | Judged first. A refused one never runs |
| Files changed by shell commands | Judged like a write | Not judged by the TDD rule. Command patterns can block them |
| New tests | Python, JavaScript, TypeScript: run at once, and again after each change until they pass. The agent and the judge see the results | The agent runs them |
| Passes without the model | Python, JavaScript, TypeScript: imports, comments, deletions. One new test with `fastPath` | Optional fast path for a new test: JavaScript, TypeScript, Python, C#, Ruby, PHP |
| Commits | A git hook, also for commits from scripts: no refused or unjudged writes, and Claude's changed test files have run (pytest, Vitest, Jest, `node --test`) | Optional rule on the agent's commands: another command must have run before |
| Judge | Claude, the model you choose | Your agent's own login, or your own validator |
| Settings | `tdd.config.json`, optional | `probity.config.ts`, required |

Take Probity for other agents or rules beyond TDD. Don't run both on the same files: each write would be judged twice.

## Install
Requires git 2.54+, Node 22+ and bash.

    /plugin marketplace add ikursaev/tdd-check
    /plugin install tdd-check@tdd-check

Then start a new session. To have it on for everyone who works on a project, add it to `enabledPlugins` and `extraKnownMarketplaces` in `.claude/settings.json`.

To update:

    /plugin marketplace update tdd-check
    /plugin update tdd-check@tdd-check

To remove it, uninstall the plugin. Commits are then no longer checked, and each one says so. `git config --remove-section hook.tdd-check` ends that by taking out the commit check's entries (up to 5.1 also `tdd-check`), and `.git/tdd-check/` can be deleted.

**From 4.x**, which kept a copy in the project: remove `.claude/skills/tdd-check`, its four hooks in `.claude/settings.json`, its entry in `.pre-commit-config.yaml` or `.git/hooks/pre-commit`, and `tdd_record` in `conftest.py`, all in one commit. While a project starts the gate of its copy, the plugin's stands aside.

## Checks
| Action | Rule |
|---|---|
| Write or Edit in a checked folder | Needs a failing test. Judged by the model, see [Verdicts](#verdicts). |
| Same, Python, JavaScript or TypeScript: only imports, comments or deletions | Passes without the model. In a file with JSX: only the imports and comments at its top. With `fastPath`, one new test passes too. |
| Any of these that adds a test, see [Test runners](#test-runners) | The new test runs at once; the agent sees the result. Not after a shell command that ran tests itself. If it fails, it runs again after each change until it passes, see [Test runners](#test-runners). |
| Shell command | Runs. The files it changed in checked folders are judged like a write, see [Shell commands](#shell-commands). |
| `git commit` | See [Commits](#commits). |

All git worktrees of the project are covered. Files outside it are not.

Edits in other languages always go to the model.

If the gate fails, the call is blocked. `disableAllHooks` turns off the gate and the mod.

## Verdicts
A write runs at once and is judged meanwhile, usually within 5 seconds. If it is refused, the agent is told and must undo or correct it. The next write of that file is judged from the text before the refusal.

- **Commit:** waits for the verdicts on the writes it holds, up to 60 seconds. Refused while one of them is refused or unjudged. See [Commits](#commits).
- **End of a turn:** waits too, and tells the agent once of its own refused writes.
- **No verdict** (API error, closed app, ended session): the write stays unjudged. The next `git commit` that Claude runs asks the model again, from any session.

With `judgeInBackground: false`, each write waits for its verdict and a refused one never runs.

An edit of a notebook (`NotebookEdit`) is compared before and after, like a shell command. With `judgeInBackground: false` it is refused.

## Shell commands
The mod compares the checked folders before and after each command, so what a command's text says doesn't matter. The agent gets the command's answer once its changes are found and its new tests have run; the model judges them while it goes on. The comparison takes about 0.2 seconds per command with 6,000 checked files, and 0.4 when the command changed one.

- **Judged:** each file with a new text. Not deleted or moved files, texts that come from a commit, a merge or the stash, the agent's own edits meanwhile, and binary files.
- **Many files:** when more than 10 need the model, none is judged. Their commit is refused until the command is undone or done in smaller steps.
- **Which folders:** those of the checkout the command starts in, and of the worktrees it names.
- **Write and commit in one command:** the commit is refused.
- **What goes on after its answer** (`run_in_background`, jobs with `&`, the `Monitor` tool): each `git commit` that Claude runs has judged what is new since, for 15 minutes from the start of the command. That includes what is only in git's index, such as a file staged in part. A file in conflict waits until the conflict is resolved.
- **When the comparison fails:** before the command, the text rules hold. After it, a commit of what changed since is refused, and the next `git commit` that Claude runs compares again.

The text rules refuse a command whose text looks like a write to a checked folder. They hold for commands in the background and in a `Monitor`, commands that start a job (`&`, `setsid`, `nohup`), and with `judgeInBackground: false`. They leave out commands that start with `cd <absolute path outside the project> &&` and name no checkout of it.

Not seen: a script that writes to a worktree its command doesn't name. Changes that another program or the user makes while a command runs, or goes on in the background, are taken for the command's.

## Settings
`tdd.config.json` at the top of the project. A worktree with a file of its own goes by that one, any other by that of the main checkout. Defaults:

```json
{
  "folders": ["src", "tests"],
  "model": "opus",
  "effort": null,
  "maxEvents": 10,
  "fastPath": false,
  "judgeInBackground": true,
  "newTests": {
    "run": true,
    "seconds": 60,
    "commands": []
  },
  "skip": {
    "files": ["**/*.md"],
    "exclude": []
  }
}
```

- `folders`: checked folders, tests included. Plain paths, no patterns.
- `model`: judges the writes. A cheaper one is less careful.
- `effort`: how hard it works on each: `low`, `medium`, `high`, `xhigh` or `max`. With `null` the model takes its own default, whatever the session's effort is.
- `maxEvents`: how many of the session's last prompts and tool calls it reads with a write, from 1 to 100. Raise it when a failing test is often further back; more of them cost more tokens and can distract it.
- `fastPath`: `true` passes a change that adds exactly one test to a test file without the model, in Python, JavaScript and TypeScript. Saves a call, but nobody then checks the test, what else the change holds, or whether the code before it still needed a cleanup.
- `judgeInBackground`: see [Verdicts](#verdicts).
- `newTests`: runs the tests that a write or a shell command adds, and those that failed again after later changes. Each run is stopped after `seconds`. See [Test runners](#test-runners).
  - `commands`: how to run which test files, where the defaults don't fit. The first block with a matching pattern counts. The patterns are those of `skip`, from the top of the checkout.

    ```json
    "commands": [
      { "files": ["**/*.py"], "command": "uv run pytest -q" },
      { "files": ["webapp/tests/component/**"], "command": "yarn vitest run --project browser" }
    ]
    ```

    Files without a block are run with `pytest -q` or, for JavaScript and TypeScript, with the runner that is found.
    - Python: `command <file> -k <names>`, in the checkout.
    - JavaScript and TypeScript: in the folder of the `package.json`. A command that names `vitest`, `jest` or `--test` gets that runner's options for the file and the names, any other only the file.
    - A command that names none of these runners, nor `pytest` for Python, also turns off the rule that its test files must have run before a commit.
- `skip`: files every check ignores, unless they match `exclude`. `*` stops at a slash, `**` doesn't. The text rules look at folders only.

`commitCheck`, `blockShellWrites`, `compareShellWrites` and `shellWrites`, from earlier versions, are ignored. `newTests.command` (Python) and `newTests.jsCommand` still work, for files without a block in `commands`.

An invalid file blocks project writes, commits and guarded shell commands until it is fixed.

Claude Code asks you before Claude changes the file, unless it is invalid. That holds for shell commands whose text looks like a write to it, not for a script that does it.

## Test runners
- **Python:** pytest, in files named `test_*.py` or `*_test.py`.
- **JavaScript and TypeScript:** Vitest, Jest and `node --test`, in files named `*.test.*` or `*.spec.*` or in `__tests__`. The runner is the one the file imports, else the one in the nearest `package.json` that has Vitest or Jest. It runs in the folder of that `package.json`, from the project's `node_modules`. For `node --test`, options before `--test` in a script of `package.json` are kept, such as `--import tsx`.

A new test that failed runs again after each change that the same agent makes in the checkout, with Edit, Write or a shell command, so a write takes as long as the test does. It stops:
- when the test passes. A later change that breaks it goes unnoticed until somebody runs the tests.
- when the test is renamed or gone, or its command can't be started or takes too long.
- after 10 reruns.

Changes in the other language don't count: a Python file for a JavaScript test, or the reverse. After one change, the tests of at most 3 files run. A restart of the session forgets which tests failed.

Tests of other runners, such as Playwright, aren't run and don't hold back a commit. Nor do those that take `test` from a file of the project, or that name no runner where `package.json` has both or none.

## Commits
A git hook checks each commit, those from scripts included. It runs no tests.

- **Verdicts:** no write of Claude's that the commit holds is refused or without a verdict. Applies to everyone who commits in the clone. A refused text counts by its content: also under another name, in another worktree or out of the stash, until it passes. To keep one all the same, commit it with `--no-verify` in your own terminal; once it is in `HEAD`, it is refused no more.
- **Tests:** its [runner](#test-runners) ran each test file in the commit that holds a test, with the content being committed. Whether the tests passed doesn't matter. Applies to the commands of Claude's sessions.

In a merge it checks only files that match neither side. Git runs no hook for the commits of a rebase, nor for those of a cherry-pick or a revert that meets no conflict. After a conflict, `git merge --continue`, `git cherry-pick --continue` and `git revert --continue` count as a `git commit`.

The start of a session registers the hook in the clone's own git settings (`hook.tdd-check` in `.git/config`), beside the project's hooks and for all its worktrees. It also puts the recorders of test runs in the environment of the session's commands: on `PYTHONPATH` for pytest and, if the project has a `package.json`, in `NODE_OPTIONS`. Every `node` of the session then loads a small file, which does nothing unless it runs tests. A command or script that sets `NODE_OPTIONS` must keep its value (`NODE_OPTIONS="$NODE_OPTIONS --experimental-vm-modules" jest`), or its run isn't recorded. No file of the project changes. If the plugin's folder is gone, a commit goes through with a warning; the next session registers the hook again. With a git older than 2.54, the session says so and Claude's commits are refused.

The gate refuses Claude's `--no-verify` and changes to `core.hooksPath` or `hook.*`. It ignores quoted text, but doesn't look into scripts.

## Files written
`.tdd/` in each checkout, ignored by git:
- `passed/`: one marker per passed write, deleted on use.
- `pending/`: writes without a verdict, with the prompt for the model. Deleted once judged.
- `refused/`: refused writes that still stand.
- `ran/`: which content of each test file last ran.
- `running/`: the state before each shell command, deleted once its changes are known. For a command that goes on, the state when its changes were last judged.
- `compare/`: git's fingerprints of the checked folders, renewed daily.
- `written/`: when each file was last judged.
- `usage/`: create it to log each model call's verdict and tokens. Logs may quote your code.

`.git/tdd-check/refused/`, shared by all worktrees: each refused text, by git's hash of it, with the text before it and the reason.

## Develop
`npm ci && npm test` (needs `claude` and `uv`). `npm run rules` regenerates `hooks/rules.js` from Probity (MIT, see `LICENSE`), a release linked in `package.json`.
