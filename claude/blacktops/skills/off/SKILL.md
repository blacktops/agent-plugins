---
name: off
description: Turn Blacktops coordination off for this session: no hook makes a network call and nothing wakes it. The MCP tools still work.
disable-model-invocation: true
shell: bash
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/blacktops.mjs" off --data "${CLAUDE_PLUGIN_DATA}")
---
!`node "${CLAUDE_PLUGIN_ROOT}/scripts/blacktops.mjs" off --data "${CLAUDE_PLUGIN_DATA}"`

The Blacktops plugin ran the command above and its output is shown. Tell the person what it says, in a few plain lines, keeping every code, address and id exactly as written. Do not call any tool for this, and do not run the command again. If no output is shown, say that the command did not run and stop; never run it yourself.