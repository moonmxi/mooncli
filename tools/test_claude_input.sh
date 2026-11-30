#!/usr/bin/env bash
# Run the actual interactive client in an isolated WSL home. Ctrl+G exports its unsent draft.
set -euo pipefail
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
export HOME="$root/home" CLAUDE_CONFIG_DIR="$root/home/.claude"
mkdir -p "$CLAUDE_CONFIG_DIR" "$root/work"
cd "$root/work"
export ANTHROPIC_BASE_URL=http://127.0.0.1:9 ANTHROPIC_AUTH_TOKEN=fixture
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1
export CLAUDE_INPUT_RESULT="$1/claude-draft"
export EDITOR="$root/editor" VISUAL="$root/editor" TERM=xterm-256color
cat > "$EDITOR" <<'EDITOR'
#!/bin/sh
cp -- "$1" "$CLAUDE_INPUT_RESULT"
EDITOR
chmod 700 "$EDITOR"
printf '{"hasCompletedOnboarding":true,"theme":"dark","projects":{"%s":{"hasTrustDialogAccepted":true}}}\n' "$PWD" > "$CLAUDE_CONFIG_DIR/.claude.json"
cp "$CLAUDE_CONFIG_DIR/.claude.json" "$HOME/.claude.json"
script -qefc '/tmp/mooncli-test-cli/claude --model sonnet' "$1/claude-screen"
