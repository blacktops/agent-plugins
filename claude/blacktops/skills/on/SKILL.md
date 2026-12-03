---
name: on
description: Turn Blacktops coordination on for this session: check the Blacktops inbox at session start, on each prompt and at every stop, and wake the session when an item arrives.
disable-model-invocation: true
shell: bash
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/blacktops.mjs" on --data "${CLAUDE_PLUGIN_DATA}")
---
!`node "${CLAUDE_PLUGIN_ROOT}/scripts/blacktops.mjs" on --data "${CLAUDE_PLUGIN_DATA}"`

The Blacktops plugin ran the command above and its output is shown. Tell the person what it says, in a few plain lines, keeping every code, address and id exactly as written. Do not call any tool for this, and do not run the command again. If no output is shown, say that the command did not run and stop; never run it yourself.