#!/usr/bin/env bash
# PreToolUse hook (Bash): tdd-gate.mjs, started only for a call that could break a rule. Every rule needs a checked
# folder's name or one of the words below in the command, so a payload without any passes here, before Node starts. A
# new rule in tdd-rules.mjs that can match without them must add its word. Any failure blocks the call (exit 2).
payload=$(cat) # not $(</dev/stdin), which can't open a socket
[[ -n $payload ]] || exit 2

# A copy of the check from before 5.0 has its own gate (hasOwnGate in project.mjs).
settings=$CLAUDE_PROJECT_DIR/.claude/settings.json
[[ ! -e $settings || $(<"$settings") != *skills/tdd-check/gate/* ]] || exit 0

# The names in the `folders` of the checkout that the folder $1 is in (readConfig in project.mjs), joined by |. Fails
# when only Node can read them.
folder_names() {
  local top=$1 config text list names
  while [[ $top == /* && ! -e $top/.git ]]; do top=${top%/*}; done
  config=${top:-$1}/tdd.config.json
  if [[ ! -e $config ]]; then
    # A worktree has the settings of the main checkout.
    [[ ! -f $top/.git ]] || return
    echo 'src|tests'
    return
  fi
  text=$(<"$config") || return
  [[ $text != *\\* ]] || return
  if [[ ! $text =~ \"folders\" ]]; then
    echo 'src|tests'
    return
  fi
  [[ $text =~ \"folders\"[[:space:]]*:[[:space:]]*\[([][:alnum:]_./,\"[:space:]-]+)\] ]] || return
  list=${BASH_REMATCH[1]}
  read -r -d '' -a names <<<"${list//[\",\/]/ }"
  ((${#names[@]} > 0)) || return
  local IFS='|'
  echo "${names[*]}"
}

# Matching a large payload is slower than starting Node.
cwd='"cwd": ?"([^"\\]+)"'
if ((${#payload} < 10000)) && [[ $payload =~ $cwd ]] && names=$(folder_names "${BASH_REMATCH[1]}") &&
  own=$(folder_names "$CLAUDE_PROJECT_DIR"); then
  shopt -s nocasematch
  [[ $payload =~ $names|$own|patch|apply|commit|hookspath|hook[.]|restore|(^|[^[:alnum:]_])am([^[:alnum:]_]|$) ]] || exit 0
fi
node "${BASH_SOURCE[0]%/*}/tdd-gate.mjs" <<<"$payload" || exit 2
