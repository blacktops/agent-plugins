---
name: status
description: Show where this machine and session stand with Blacktops: signed in, asked to join, waiting for approval, approved, suspended; coordination on or off; the idle wake listener.
disable-model-invocation: true
shell: bash
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/blacktops.mjs" status --data "${CLAUDE_PLUGIN_DATA}")
---
!`node "${CLAUDE_PLUGIN_ROOT}/scripts/blacktops.mjs" status --data "${CLAUDE_PLUGIN_DATA}"`

The Blacktops plugin ran the command above and its output is shown. Tell the person what it says, in a few plain lines, keeping every code, address and id exactly as written. Do not call any tool for this, and do not run the command again. If no output is shown, say that the command did not run and stop; never run it yourself.