#!/usr/bin/env node
// Blacktops SessionEnd hook: marks the session ended and cancels its idle listener. No network call.
import { readInput, isMain } from './lib/hook.mjs';
import { sessionEnd } from './lib/coordination.mjs';

async function main() {
  sessionEnd(await readInput(500));
}

if (isMain(import.meta.url)) main().catch(() => { process.exitCode = 0; });