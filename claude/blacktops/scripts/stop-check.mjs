#!/usr/bin/env node
// Blacktops Stop hook, the check at every stop (ralph-loop style). When coordination is on in this session: one peek
// at the Blacktops inbox; when an item should wake the model, block the stop with one line telling it to pull with
// channel_inbox, at most 6 times in a row (Claude Code ends a turn after 8). The count resets when the model pulls
// (PostToolUse on channel_inbox) or a person types. Every error path lets the session stop.
import { readInput, isMain } from './lib/hook.mjs';
import { stopCheck } from './lib/coordination.mjs';

async function main() {
  const input = await readInput();
  const out = await stopCheck(input);
  if (out) process.stdout.write(JSON.stringify(out));
}

if (isMain(import.meta.url)) main().catch(() => { process.exitCode = 0; });