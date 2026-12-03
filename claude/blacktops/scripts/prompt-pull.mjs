#!/usr/bin/env node
// Blacktops UserPromptSubmit hook: a person started a turn. When coordination is on in this session: cancel the idle
// listener (the turn is live), reset the Stop counter and peek once at the Blacktops inbox; when items wait, one line
// tells the model to pull them with channel_inbox. Never item text. Off: returns at once, no network call.
import { readInput, isMain } from './lib/hook.mjs';
import { promptPull } from './lib/coordination.mjs';

async function main() {
  const input = await readInput();
  const out = await promptPull(input);
  if (out) process.stdout.write(JSON.stringify(out));
}

if (isMain(import.meta.url)) main().catch(() => { process.exitCode = 0; });