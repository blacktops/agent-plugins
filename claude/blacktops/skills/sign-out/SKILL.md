---
name: sign-out
description: Sign this machine out of Blacktops: stop every listener on the machine, turn coordination off, end the sign-in (or the key's registration, never the key) on the server, then delete the stored credential; a sign-in Blacktops could not end is kept and reported as still live.
disable-model-invocation: true
shell: bash
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/blacktops.mjs" sign-out --data "${CLAUDE_PLUGIN_DATA}")
---
!`node "${CLAUDE_PLUGIN_ROOT}/scripts/blacktops.mjs" sign-out --data "${CLAUDE_PLUGIN_DATA}"`

The Blacktops plugin ran the command above and its output is shown. Tell the person what it says, in a few plain lines, keeping every code, address and id exactly as written. Do not call any tool for this, and do not run the command again. If no output is shown, say that the command did not run and stop; never run it yourself.