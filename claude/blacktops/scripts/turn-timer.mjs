#!/usr/bin/env node
// Blacktops turn timer: an async (not asyncRewake) UserPromptSubmit hook. While the turn runs, one peek
// every 4 minutes (shared with the PostToolUse heartbeat), so a long turn without tool calls still keeps this agent seen
// on Central. It ends at the turn's Stop, SessionEnd, sign-out, coordination off, a changed credential, Claude Code gone,
// or after 8 hours. It never prints and always exits 0, so it can wake nobody.
import { readInput, isMain } from './lib/hook.mjs';
import { turnTimer } from './lib/coordination.mjs';

async function main() {
  try { await turnTimer(await readInput()); } catch { /* never in the way of a turn */ }
  process.exitCode = 0;
}

if (isMain(import.meta.url)) main().catch(() => { process.exitCode = 0; });
