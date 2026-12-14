#!/usr/bin/env node
// Blacktops PostToolUse hook on action_request_create and app_build (which prepares a build): keeps the id of the request this session just
// prepared (the id and a time only) in the session's state, so `open-request` opens exactly that request. No network call.
import { readInput, isMain } from './lib/hook.mjs';
import { requestMade } from './lib/coordination.mjs';

async function main() {
  requestMade(await readInput());
}

if (isMain(import.meta.url)) main().catch(() => { process.exitCode = 0; });
