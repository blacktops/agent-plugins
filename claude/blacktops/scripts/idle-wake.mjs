#!/usr/bin/env node
// Blacktops idle wake: an asyncRewake hook armed at every Stop (and at SessionStart in interactive sessions). It only
// waits on Central (channel_inbox `wait`, about 50 seconds a call, in a loop) and exits 2 with one line when an item
// should wake the session, which Claude Code turns into a new turn. It ends itself, exit 0 and silent, when
// coordination is turned off, the session ends, a newer listener starts, a person types, the credential or the
// approval is refused. In an interactive session, at the end of its window (7000 s) with nothing new it
// exits 2 with one line that asks for nothing, so the turn's Stop arms a fresh listener (BLACKTOPS_REARM=off: it just
// ends); a wake the model did not pull is repeated after 5, 15, 30, then 60 minutes. Under `claude -p` it runs only at
// Stop, only when the person set BLACKTOPS_HEADLESS_WAKE_SECONDS, and never re-arms. Usage: node idle-wake.mjs <Stop|SessionStart>
import { readInput, isMain } from './lib/hook.mjs';
import { idleWake } from './lib/coordination.mjs';

async function main() {
  const event = process.argv[2] === 'SessionStart' ? 'SessionStart' : 'Stop';
  const input = await readInput();
  const r = await idleWake(event, input);
  if (r.code === 2 && r.stderr) process.stderr.write(r.stderr);
  process.exitCode = r.code;
}

if (isMain(import.meta.url)) main().catch(() => { process.exitCode = 0; });