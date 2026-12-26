---
name: setup
description: Enforce the TDD check in this project, or update the project's copy of it
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/install.mjs" *)
---

The user wants the TDD check enforced in this project.

1. When the project is a git repository tested with pytest and its `tdd.config.json` doesn't have `commitCheck.gitHook` yet, ask the user whether to add the git hook: a commit then needs a pytest run of each test file in it, with the content being committed, and holds no write that the check refused. It runs no tests and applies to everyone who commits. Without an answer, leave it out.

2. Run this command once, with `--git-hook` at the end when the user wants the hook or `commitCheck.gitHook` is already true:

       node "${CLAUDE_PLUGIN_ROOT}/install.mjs" "${CLAUDE_PROJECT_DIR}" --yes

   It copies the check into `.claude/skills/tdd-check` and adds the gate's four entries to `.claude/settings.json`. If it fails, show its output and stop: don't copy the files or edit the settings yourself.

3. If it prints "Left to do for the git hook", do those steps: add the shown text to each file so that its own content keeps working (one `pytest_plugins` list, one `repos` list).

4. Tell the user, in a few lines:
   - what was copied or created, and which settings changed (the command prints them);
   - to commit those files. Git hooks aren't committed: each clone needs `pre-commit install`, or this setup when the project doesn't use pre-commit;
   - to run `/reload-plugins` or start a new session, because the gate refuses every write to a checked folder until the check is loaded;
   - that `tdd.config.json` at the top of the project changes the checked folders (`src` and `tests`), the test commands (`commitCheck.testCommand` and `newTests.command`, both pytest), the model and the skipped files. Name the project's own test command and folders if they differ, and offer to write the file.
