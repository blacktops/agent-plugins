#!/usr/bin/env node
// Blacktops PostToolUse hook on channel_inbox: the model pulled or acknowledged. Resets the Stop counter and keeps the
// last item ids (ids only) in the session's state. No network call.
import { readInput, isMain } from './lib/hook.mjs';
import { inboxSeen } from './lib/coordination.mjs';

async function main() {
  inboxSeen(await readInput());
}

if (isMain(import.meta.url)) main().catch(() => { process.exitCode = 0; });