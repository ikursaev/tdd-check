#!/usr/bin/env bash
# PreToolUse hook (Bash, Monitor): tdd-gate.mjs, started only for a call that could break a rule. Where the mod compares
# all that the command may write, as its record of the call says (../hooks/compare.js), only the rules for commits and
# for tdd.config.json hold, and each needs one of the words below. Any failure blocks the call (exit 2).
payload=$(cat) # not $(</dev/stdin), which can't open a socket
[[ -n $payload ]] || exit 2

# A copy of the check from before 5.0 has its own gate (hasOwnGate in project.mjs).
settings=$CLAUDE_PROJECT_DIR/.claude/settings.json
[[ ! -e $settings || $(<"$settings") != *skills/tdd-check/gate/* ]] || exit 0

# Whether the record of the call, in the checkout that the command starts in, says so.
is_covered() {
  local top id record
  [[ $payload =~ \"cwd\":\"([^\"\\]+)\" ]] && top=${BASH_REMATCH[1]} || return
  [[ $payload =~ \"tool_use_id\":\"([A-Za-z0-9_-]+)\" ]] && id=${BASH_REMATCH[1]} || return
  while [[ $top == /* && ! -e $top/.git ]]; do top=${top%/*}; done
  record=$top/.tdd/running/$id.json
  [[ -e $record && $(<"$record") == *'"covers":true'* ]]
}

# Matching a large payload is slower than starting Node.
if ((${#payload} < 10000)) && is_covered; then
  shopt -s nocasematch
  [[ $payload =~ commit|--continue|hookspath|hook[.]|tdd[.]config[.]json ]] || exit 0
fi
node "${BASH_SOURCE[0]%/*}/tdd-gate.mjs" <<<"$payload" || exit 2
