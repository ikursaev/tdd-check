---
name: setup
description: Enforce the TDD check in this project, or update the project's copy of it
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/install.mjs" *)
---

The user wants the TDD check enforced in this project. Run exactly this command, once:

    node "${CLAUDE_PLUGIN_ROOT}/install.mjs" "${CLAUDE_PROJECT_DIR}" --yes

It copies the check into `.claude/skills/tdd-check` and adds the gate's two entries to `.claude/settings.json`. If it fails, show its output and stop: don't copy the files or edit the settings yourself.

Then tell the user, in a few lines:
- what was copied, and which settings entries were added (the command prints them; it prints none when they were there already);
- to commit `.claude/skills/tdd-check` and `.claude/settings.json`;
- to run `/reload-plugins` or start a new session, because the gate refuses every write to a checked folder until the check is loaded;
- that `tdd.config.json` at the top of the project changes the checked folders (`src` and `tests`) and the test command (`pytest`). Name the project's own test command and folders if they differ, and offer to write the file.
