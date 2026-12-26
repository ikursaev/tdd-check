# probity-claude-mod

A Claude Code mod (a plugin whose code runs inside the session) that applies [Probity](https://github.com/nizos/probity)'s TDD check to Claude's writes, with Probity's own prompt. It replaces a separate `claude` process per write. Probity's command hook stays installed as the backstop.

## What it does
For each Write or Edit of a `.py` file under `src/` or `tests/` in a checkout that has a `probity.config.ts`:
1. A write that only deletes lines, changes imports or changes comments passes without a model (`hooks/mechanical.js`). So does one that adds exactly one test.
2. Any other write goes to the model. A violation refuses the write.
3. A pass writes a marker, `<project>/build/tdd-check/<tool_use_id>`, that holds the file's path.

If it can't decide (an API error, no clear verdict, a path it doesn't handle) it leaves no marker and lets the call go on to the command hook.

## What the project must do
The project's Probity hook must run on the same calls, and:
- let a write through only when its marker exists and names the same file, and delete the marker;
- run the whole check when there is no marker.

This is what enforces the check: Claude Code skips a mod that fails to load and carries on, and it has no setting that makes a mod required.

While `<project>/build/probity-usage/` exists, each model call's verdict and token usage goes to a file there.

## Install
1. `npm pack` here, put the tarball in the project's `vendor/`, and add it as a dev dependency (`file:vendor/probity-claude-mod-<version>.tgz`).
2. Link it where Claude Code looks for plugins: `ln -s ../../node_modules/probity-claude-mod .claude/skills/tdd-check`.

Claude Code loads it only in a folder the user has trusted, from the next session on.

`import { isMechanicalEdit } from 'probity-claude-mod/mechanical'` gives a `probity.config.ts` the same no-model check for other agents.

## Develop
`npm ci`, then `npm test` (needs the `claude` command).

`hooks/rules.js` is Probity's rules text, copied by `npm run rules`, because a mod can import only its own files. After a Probity update replace the tarball in `vendor/`, run it again and release a new version. A project can run `node node_modules/probity-claude-mod/make-rules.mjs --check` to see that the copy matches the Probity it has installed.

The rules text is Probity's, under its MIT license (`LICENSE`).
