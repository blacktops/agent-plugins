#!/usr/bin/env node
// Blacktops SessionStart check. Runs after the standing instructions (a plain `cat`, see hooks/hooks.json).
//
// - Configured: one line of context for Claude (which tools and skill are Blacktops'), and, when coordination is on in
//   this session, one peek at the Blacktops inbox (a count, never item text). Exit 0.
// - Not configured, or Node too old: what to do on stderr and exit 1. Claude Code shows that to the person as a
//   SessionStart hook error and the session goes on; nothing here blocks a session.
// - Any unexpected error: exit 0 silently, so the plugin never gets in the way of a session.
// No credential is ever printed: only whether one is set and where it came from.
import { readConfig, checkNode, describeHost, MIN_NODE_MAJOR } from './lib/config.mjs';
import { readInput, isMain } from './lib/hook.mjs';
import { sessionStart } from './lib/coordination.mjs';
import * as store from './lib/store.mjs';

export const SETUP_HINT =
  'Set the address with `claude plugin configure blacktops@blacktops` (or the environment variable BLACKTOPS_MCP_URL), ' +
  'then sign in with /bt sign-in (you choose the workspace in your browser), or give an MCP key (the plugin option, or BLACKTOPS_MCP_KEY).';

/** Returns { code, stdout, stderr } for the given environment, Node version and stored secrets. Pure, for tests. */
export function evaluate(env, nodeVersion, secrets = {}) {
  const node = checkNode(nodeVersion);
  if (!node.ok) {
    return {
      code: 1,
      stdout: '',
      stderr: `Blacktops plugin: its hooks need Node.js ${MIN_NODE_MAJOR} or later, and this machine runs ` +
        `${nodeVersion || 'an unknown version'}. Install a current Node.js from https://nodejs.org and restart Claude Code. ` +
        'The Blacktops MCP tools still work without it.\n',
    };
  }
  const cfg = readConfig(env, secrets);
  if (cfg.problems.length) {
    return {
      code: 1,
      stdout: '',
      stderr: `Blacktops plugin is not ready: ${cfg.problems.join('; ')}. ${SETUP_HINT}\n`,
    };
  }
  const warn = cfg.warnings.length ? `Blacktops plugin: ${cfg.warnings.join('; ')}.\n` : '';
  return {
    code: 0,
    stdout:
      `Blacktops: this session is connected to a Blacktops workspace (${describeHost(cfg.url)}) through the MCP server ` +
      '"blacktops"; its tools appear as mcp__plugin_blacktops_blacktops__<tool>. To work a Blacktops card, use the ' +
      'blacktops:card-routine skill.\n',
    stderr: warn,
  };
}

async function main() {
  const input = await readInput();
  const dir = store.dataDir(null, process.env);
  const secrets = store.readSecrets(dir);
  // The commands (run through the Bash tool) never see the plugin option; keep the address where they can read it.
  try { store.writeAddress(dir, readConfig(process.env, secrets).url); } catch { /* best effort */ }
  const r = evaluate(process.env, process.version, secrets);
  if (r.code !== 0) {
    process.stderr.write(r.stderr);
    process.exitCode = r.code;
    return;
  }
  if (r.stderr) process.stderr.write(r.stderr);
  let extra = { lines: [], systemMessage: null };
  try { extra = await sessionStart(input); } catch { /* never in the way of a session */ }
  const out = { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: [r.stdout.trim(), ...extra.lines].join('\n') } };
  // A warning (for example: the sign-in is for another address, so the key is used) is shown to the person, once a session.
  const shown = [r.stderr.trim(), extra.systemMessage].filter(Boolean).join(' ');
  if (shown) out.systemMessage = shown;
  // Exit once the answer is written: a call that ran out of its time budget must not keep the hook alive.
  process.stdout.write(JSON.stringify(out), () => process.exit(0));
}

if (isMain(import.meta.url)) main().catch(() => { process.exitCode = 0; });
