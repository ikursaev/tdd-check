#!/usr/bin/env bash
# PreToolUse hook (Bash): tdd-gate.mjs, started only for a call that could break a rule. Every rule needs one of these
# words in the command, so a payload without any passes here, before Node starts. A new rule
# in tdd-rules.mjs that can match without them must add its word. Any failure blocks the call (exit 2).
payload=$(cat) # not $(</dev/stdin), which can't open a socket
[[ -n $payload ]] || exit 2
# Matching a large payload is slower than starting Node.
if ((${#payload} < 10000)); then
  shopt -s nocasematch
  [[ $payload =~ src|tests|patch|apply|commit|restore|(^|[^[:alnum:]_])am([^[:alnum:]_]|$) ]] || exit 0
fi
node "${BASH_SOURCE[0]%/*}/tdd-gate.mjs" <<<"$payload" || exit 2
