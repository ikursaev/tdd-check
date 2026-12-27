#!/usr/bin/env bash
# PreToolUse hook (Bash, Monitor): tdd-gate.mjs, started only for a call that could break a rule. Every rule needs a checked
# folder's name or one of the words below in the command, so a payload without any passes here, before Node starts. A
# new rule in tdd-rules.mjs that can match without them must add its word. Any failure blocks the call (exit 2).
payload=$(cat) # not $(</dev/stdin), which can't open a socket
[[ -n $payload ]] || exit 2

# A copy of the check from before 5.0 has its own gate (hasOwnGate in project.mjs).
settings=$CLAUDE_PROJECT_DIR/.claude/settings.json
[[ ! -e $settings || $(<"$settings") != *skills/tdd-check/gate/* ]] || exit 0

# The names in the `folders` of every checkout of the project (readConfig in project.mjs), joined by |. Fails when only
# Node can read them.
all_names() {
  local top=$CLAUDE_PROJECT_DIR common line file
  while [[ $top == /* && ! -e $top/.git ]]; do top=${top%/*}; done
  if [[ ! -e $top/.git ]]; then
    folder_names "$CLAUDE_PROJECT_DIR"
    return
  fi
  common=$top/.git
  if [[ -f $common ]]; then
    read -r line <"$common" || return
    common=${line#gitdir: }
    [[ $common == /* ]] || common=$top/$common
    [[ $common =~ ^(.*/[.]git)/worktrees/[^/]+$ ]] || return # a submodule and the like
    common=${BASH_REMATCH[1]}
  fi
  folder_names "${common%/.git}" || return
  for file in "$common"/worktrees/*/gitdir; do
    [[ -e $file ]] && read -r line <"$file" || continue
    [[ $line == /* ]] || line=${file%/gitdir}/$line
    [[ ! -e ${line%/.git}/tdd.config.json ]] || folder_names "${line%/.git}" || return
  done
}

# The names in the `folders` of the checkout $1.
folder_names() {
  local config=$1/tdd.config.json text list names
  if [[ ! -e $config ]]; then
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

only=
# Matching a large payload is slower than starting Node.
if ((${#payload} < 10000)) && names=$(all_names); then
  shopt -s nocasematch
  [[ $payload =~ ${names//$'\n'/|}|patch|apply|commit|hookspath|hook[.]|restore|(^|[^[:alnum:]_])am([^[:alnum:]_]|$) ]] || only=settings
  [[ -z $only || $payload == *tdd.config.json* ]] || exit 0
fi
node "${BASH_SOURCE[0]%/*}/tdd-gate.mjs" $only <<<"$payload" || exit 2
