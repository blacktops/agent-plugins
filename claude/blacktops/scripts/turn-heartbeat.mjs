#!/usr/bin/env node
// Blacktops PostToolUse hook (every tool): the heartbeat during a turn. When coordination is on and the
// last heartbeat of this session is 4 minutes old or more, one peek at the Blacktops inbox, which marks this agent as seen
// on Central, so an advisory claim it holds while it works does not lapse after 15 quiet minutes. The throttle is checked
// in the session's state before any network call. It prints nothing and always exits 0: it can never wake anyone.
// It runs after EVERY tool, so with coordination off (or the heartbeat throttled) it returns after one
// small file read, before it loads the coordination code (which pulls in the network and sign-in modules).
import { readInput, isMain, sessionIdOf } from './lib/hook.mjs';
import { dataDir, readSession } from './lib/store.mjs';

const HEARTBEAT_MS = 4 * 60 * 1000; // the same as lib/coordination.mjs HEARTBEAT_MS

/** Whether there is nothing to do for this input: no session, coordination off, or the heartbeat not yet due. */
export function quickExit(input, env = process.env, nowMs = Date.now()) {
  const sid = sessionIdOf(input);
  const dir = dataDir(null, env);
  if (!sid || !dir) return true;
  const s = readSession(dir, sid);
  if (!s?.on || s.ended) return true;
  const last = Date.parse(s.heartbeatAt);
  return Number.isFinite(last) && nowMs - last < HEARTBEAT_MS && nowMs >= last;
}

async function main() {
  try {
    const input = await readInput(1000);
    if (quickExit(input)) return;
    const { turnHeartbeat } = await import('./lib/coordination.mjs');
    await turnHeartbeat(input);
  } catch { /* never in the way of a tool */ }
  finally { process.exitCode = 0; }
}

if (isMain(import.meta.url)) main().catch(() => { process.exitCode = 0; });
