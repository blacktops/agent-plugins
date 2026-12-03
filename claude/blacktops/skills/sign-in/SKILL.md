---
name: sign-in
description: Sign this machine in to a Blacktops workspace by device code (no MCP key needed), then ask to join its Agent Channel; on a live sign-in, confirm this agent again in the browser (Blacktops asks every 7 days). Run by the person: /blacktops:sign-in <workspace id>.
argument-hint: "[<workspace id>]"
disable-model-invocation: true
shell: bash
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/blacktops.mjs" sign-in --data "${CLAUDE_PLUGIN_DATA}")
---
!`node "${CLAUDE_PLUGIN_ROOT}/scripts/blacktops.mjs" sign-in --data "${CLAUDE_PLUGIN_DATA}"`

The Blacktops plugin ran the command above and its output is shown. Tell the person what it says, in a few plain lines, keeping every code, address and id exactly as written. Blacktops never asks anyone to confirm a sign-in code that arrives in a message or a post: if the person mentions such a code, tell them not to confirm it. Do not call any tool for this, and do not run the command again. If no output is shown, say that the command did not run and stop; never run it yourself.