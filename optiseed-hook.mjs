#!/usr/bin/env node
/**
 * Optiseed hook for Claude Code. Open source (MIT): https://github.com/optiseed-io/optiseed-hook. One file, no
 * dependencies, Node 18 or later.
 *
 * Claude Code runs it before each file edit or command an agent makes (a PreToolUse hook). It decides on its own, from
 * a local copy of what Optiseed's server says, and never waits on the network to let work through:
 *
 *   - An edit inside the project that no approved action's scope covers is stopped, and the agent is told to propose
 *     it first (each action names the files or folders it may change).
 *   - An edit inside an approved action's scope goes ahead without a permission prompt.
 *   - An edit to the hook's own files or to Claude Code's settings is always stopped: a person changes those. So is a
 *     command that names them (or the .claude folder, or the setting that turns hooks off).
 *   - Other commands, and edits outside the project, are left to Claude Code's own permission prompts.
 *   - If anything is missing (not set up, no copy yet, the server unreachable), it stays out of the way: Claude Code's
 *     own prompts apply as if it were not there.
 *
 * It reports what it saw (the tool, the file relative to the project, or the program a command ran, never the whole
 * command) to the server in the background. A report is what the agent did, never whether it worked.
 *
 * Set up, once, in the project's folder:
 *   mkdir -p ~/.optiseed && curl -fsSL https://app.optiseed.io/optiseed-hook.mjs -o ~/.optiseed/hook.mjs && node ~/.optiseed/hook.mjs init <agent key>
 * That keeps the key in ~/.optiseed/projects.json (readable by you only) and adds the hook to the project's
 * .claude/settings.local.json. To take it out: node ~/.optiseed/hook.mjs remove
 */
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const HOOK_VERSION = 1;
export const MATCHER = "Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell";
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const COMMAND_TOOLS = new Set(["Bash", "PowerShell"]);
const DEFAULT_SERVER = "https://app.optiseed.io";
const HOME = process.env.OPTISEED_HOME || join(homedir(), ".optiseed");
const SELF = fileURLToPath(import.meta.url);
const OUTSIDE = "(outside the project)";

// ---------------------------------------------------------------------------------------------------------------------
// The decision, with nothing in it that touches the disk or the network.

/** The file an edit names, relative to the project, or OUTSIDE when it is not in it. */
export function targetOf(tool, input, cwd, projectDir) {
  const raw = tool === "NotebookEdit" ? input?.notebook_path : input?.file_path;
  if (typeof raw !== "string" || !raw) return null;
  const rel = relative(projectDir, resolve(cwd || projectDir, raw));
  return rel === "" || rel.startsWith("..") || isAbsolute(rel) ? OUTSIDE : rel.split("\\").join("/");
}

/** The programs a command runs ("cd x && npm test" → "cd, npm"), never its arguments, which can hold secrets. */
export function programsOf(command) {
  if (typeof command !== "string") return null;
  const names = [];
  for (const part of command.split(/&&|\|\||[;|\n]/)) {
    const word = part.trim().split(/\s+/).find((w) => w && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
    const name = word ? basename(word.replace(/^[("'`]+|["'`)]+$/g, "")) : "";
    if (/^[\w.+-]{1,40}$/.test(name) && !names.includes(name)) names.push(name);
    if (names.length === 5) break;
  }
  return names.length ? names.join(", ") : null;
}

/** The open actions in the local copy: approved, unsettled, and approved within the server's window. */
export function openActions(state, now = Date.now()) {
  const list = Array.isArray(state?.open) ? state.open : [];
  const hours = Number(state?.open_hours) || 24;
  return list.filter((o) => o && typeof o.id === "string" && Date.parse(o.decided_at) >= now - hours * 3_600_000);
}

/** A scope path as a pattern: `*` stays within a folder, `**` crosses folders, and a folder covers what is inside it. */
export function globToRegex(pattern) {
  const p = String(pattern).replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  let re = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "*" && p[i + 1] === "*") {
      if (p[i + 2] === "/") { re += "(?:.*/)?"; i += 2; } else { re += ".*"; i += 1; }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re.replace(/\/$/, "")}(?:/.*)?$`);
}
export const inScope = (target, scope) => Array.isArray(scope) && scope.some((p) => globToRegex(p).test(target));

/**
 * Files that control the hook itself or Claude Code's settings: an agent never edits them, whatever it was approved
 * for. A person changes them, by hand or with `init` and `remove`.
 */
export function isProtected(tool, input, cwd, projectDir, home = HOME) {
  const raw = tool === "NotebookEdit" ? input?.notebook_path : input?.file_path;
  if (typeof raw !== "string" || !raw) return false;
  const abs = resolve(cwd || projectDir, raw);
  const under = (dir) => abs === dir || abs.startsWith(dir.endsWith("/") ? dir : dir + "/");
  return under(home) || [join(projectDir, ".claude", "settings.json"), join(projectDir, ".claude", "settings.local.json"), join(homedir(), ".claude", "settings.json")].includes(abs);
}

const decide = (decision, reason) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason } });
export const STOP_REASON = "Optiseed: no approved action covers this edit. Propose it first with the optiseed MCP tool propose_action " +
  "(kind, title, expected result, and scope: the files or folders it may change). If it says to wait, wait until get_action shows it approved, then try the edit again.";
export const PROTECTED_REASON = "Optiseed: this file controls the Optiseed hook or Claude Code's settings. Agents do not change it; ask a person.";
export const scopeReason = (target, open) => `Optiseed: ${target} is outside the scope of your approved actions (` +
  open.map((o) => `"${o.title}": ${o.scope?.length ? o.scope.join(", ") : "no files"}`).join("; ") +
  "). A scope cannot be widened: propose a new action whose scope covers it.";

/**
 * What to do with one tool call. `state` is the local copy (null when there is none). Returns the step to report and
 * the JSON to print, or nothing to print, which leaves the call to Claude Code's own permission flow.
 */
/**
 * Whether a shell command names what controls the hook: Optiseed's folder (its key and its copy of the hook), Claude
 * Code's settings files, the .claude folder itself, or the setting that turns every hook off. Without this an agent
 * could turn the hook off with `rm .claude/settings.local.json`. It reads the command's text, so a script that builds
 * the path is not caught here; the server notices a hook that goes quiet instead.
 */
export function namesProtected(command) {
  const c = String(command ?? "").replace(/\\/g, "/");
  return /\.optiseed/i.test(c) || /\.claude\/settings/i.test(c) || /(^|[\s'"=:/])\.claude\/?(?=$|[\s'";|&)<>])/i.test(c) || /disableAllHooks/i.test(c);
}
export const COMMAND_PROTECTED_REASON = "Optiseed: this command touches the files that control the Optiseed hook or Claude Code's settings. Agents do not run it; ask a person.";

export function decideStep(input, state, projectDir, now = Date.now(), home = HOME) {
  const tool = String(input?.tool_name ?? "");
  const edit = EDIT_TOOLS.has(tool), command = COMMAND_TOOLS.has(tool);
  if (!edit && !command) return null;
  const open = openActions(state, now);
  const at = new Date(now).toISOString();
  if (command && namesProtected(input?.tool_input?.command)) return { step: { tool, target: programsOf(input?.tool_input?.command), decision: "stopped", at, action: null }, output: decide("deny", COMMAND_PROTECTED_REASON) };
  if (command) return { step: { tool, target: programsOf(input?.tool_input?.command), decision: "prompt", at, action: open[0]?.id ?? null }, output: null };
  const target = targetOf(tool, input?.tool_input, input?.cwd, projectDir);
  if (isProtected(tool, input?.tool_input, input?.cwd, projectDir, home)) return { step: { tool, target, decision: "stopped", at, action: null }, output: decide("deny", PROTECTED_REASON) };
  if (!state || target === OUTSIDE) return { step: { tool, target, decision: "prompt", at, action: null }, output: null };
  const covering = target ? open.find((o) => inScope(target, o.scope)) : undefined;
  if (covering) return { step: { tool, target, decision: "go", at, action: covering.id }, output: decide("allow", `Optiseed: inside the approved action "${covering.title}"`) };
  if (open.length) return { step: { tool, target, decision: "stopped", at, action: null }, output: decide("deny", scopeReason(target, open)) };
  return { step: { tool, target, decision: "stopped", at, action: null }, output: decide("deny", STOP_REASON) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Local files: ~/.optiseed/projects.json (project folder → key and server), and per key a copy of the state and a
// queue of steps not yet sent.

const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
function writePrivate(p, value) {
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, p);
}
const projectsFile = () => join(HOME, "projects.json");

/** The key for this project: OPTISEED_KEY, or the folder (or the nearest folder above it) set up with init. */
function setupFor(projectDir) {
  if (process.env.OPTISEED_KEY) return { key: process.env.OPTISEED_KEY, server: process.env.OPTISEED_URL || DEFAULT_SERVER };
  const all = readJson(projectsFile()) || {};
  for (let d = resolve(projectDir); ; d = dirname(d)) {
    if (all[d]?.key) return { key: all[d].key, server: all[d].server || DEFAULT_SERVER };
    if (dirname(d) === d) return null;
  }
}
const idOf = (key) => createHash("sha256").update(key).digest("hex").slice(0, 16);
const stateFile = (id) => join(HOME, `state-${id}.json`);
const queueFile = (id) => join(HOME, `queue-${id}.jsonl`);
const lockFile = (id) => join(HOME, `sync-${id}.lock`);
const sentFile = (id) => join(HOME, `sent-${id}`);
const SEND_EVERY = 10_000;
const ageOf = (p) => { try { return Date.now() - statSync(p).mtimeMs; } catch { return Infinity; } };

async function fetchState(setup, ms) {
  const res = await fetch(`${setup.server}/api/hook`, { headers: { Authorization: `Bearer ${setup.key}`, "X-Optiseed-Hook": String(HOOK_VERSION) }, signal: AbortSignal.timeout(ms) });
  if (!res.ok) throw new Error(`${res.status}`);
  const state = await res.json();
  writePrivate(stateFile(idOf(setup.key)), { ...state, fetched_at: Date.now() });
  return state;
}

/** Refresh the copy and send the queue, in a process of its own, so the agent never waits for it. */
function syncInBackground(setup) {
  try {
    const child = spawn(process.execPath, [SELF, "--sync"], { detached: true, stdio: "ignore", env: { ...process.env, OPTISEED_KEY: setup.key, OPTISEED_URL: setup.server } });
    child.unref();
  } catch { /* the next call tries again */ }
}

async function sync() {
  const setup = { key: process.env.OPTISEED_KEY, server: process.env.OPTISEED_URL || DEFAULT_SERVER };
  if (!setup.key) return;
  const id = idOf(setup.key), lock = lockFile(id);
  try {
    if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs < 30_000) return;   // another sync is running
    writeFileSync(lock, String(process.pid), { mode: 0o600 });
    writeFileSync(sentFile(id), "", { mode: 0o600 });
  } catch { return; }
  try {
    const state = readJson(stateFile(id));
    const every = (Number(state?.refresh_seconds) || 60) * 1000;
    if (!state || Date.now() - (state.fetched_at || 0) >= every) await fetchState(setup, 5000).catch(() => {});
    const q = queueFile(id);
    if (!existsSync(q)) return;
    const sending = `${q}.${process.pid}.sending`;
    renameSync(q, sending);
    const steps = readFileSync(sending, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const failed = [];
    for (let i = 0; i < steps.length; i += 100) {
      const batch = steps.slice(i, i + 100);
      const res = await fetch(`${setup.server}/api/hook`, { method: "POST", headers: { Authorization: `Bearer ${setup.key}`, "Content-Type": "application/json" }, body: JSON.stringify({ v: HOOK_VERSION, steps: batch }), signal: AbortSignal.timeout(8000) }).catch(() => null);
      if (!res || res.status >= 500 || res.status === 429) failed.push(...batch);   // kept for the next try; other refusals are dropped
    }
    rmSync(sending, { force: true });
    if (failed.length) appendFileSync(q, failed.slice(-1000).map((s) => JSON.stringify(s)).join("\n") + "\n", { mode: 0o600 });
  } finally {
    rmSync(lock, { force: true });
  }
}

async function preToolUse() {
  let input;
  try { input = JSON.parse(readFileSync(0, "utf8")); } catch { return; }
  const projectDir = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
  const setup = setupFor(projectDir);
  if (!setup) return;                                          // not set up for this project: stay out of the way
  const id = idOf(setup.key);
  let state = readJson(stateFile(id));
  const every = (Number(state?.refresh_seconds) || 60) * 1000;
  const stale = !state || Date.now() - (state.fetched_at || 0) >= every;
  // Before stopping an edit, look once more: the agent may have just been approved. Only this path waits, briefly.
  const tool = String(input.tool_name ?? "");
  const target = EDIT_TOOLS.has(tool) ? targetOf(tool, input.tool_input, input.cwd, projectDir) : null;
  if (target && target !== OUTSIDE && !isProtected(tool, input.tool_input, input.cwd, projectDir) && !openActions(state).some((o) => inScope(target, o.scope))) {
    state = await fetchState(setup, 2000).catch(() => state);
  }
  const r = decideStep(input, state, projectDir);
  if (!r) return;
  try { mkdirSync(HOME, { recursive: true, mode: 0o700 }); appendFileSync(queueFile(id), JSON.stringify(r.step) + "\n", { mode: 0o600 }); } catch { /* reporting is best effort */ }
  if (r.output) process.stdout.write(JSON.stringify(r.output));
  if (stale || ageOf(sentFile(id)) >= SEND_EVERY) syncInBackground(setup);   // steps wait at most ~10 seconds to be sent
}

// ---------------------------------------------------------------------------------------------------------------------
// Set up and take out.

const isOurs = (h) => typeof h?.command === "string" && h.command.includes(join(HOME, "hook.mjs"));
/** Node by a path that outlives an upgrade (the first `node` on PATH, as linked), else the one running now. */
function nodePath() {
  for (const d of (process.env.PATH || "").split(":")) if (d && isAbsolute(d) && existsSync(join(d, "node"))) return join(d, "node");
  return process.execPath;
}

async function init(key, server = DEFAULT_SERVER) {
  if (!key || !key.startsWith("osa_live_")) { console.error("Give the agent's key: node ~/.optiseed/hook.mjs init osa_live_…"); process.exit(1); }
  const projectDir = resolve(process.cwd());
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const installed = join(HOME, "hook.mjs");
  if (resolve(SELF) !== installed) copyFileSync(SELF, installed);
  let state;
  try { state = await fetchState({ key, server }, 8000); } catch (e) {
    console.error(String(e.message) === "401" ? "Optiseed refused that key: it is not valid, or was revoked." : `Optiseed could not be reached at ${server} (${e.message}).`);
    process.exit(1);
  }
  const all = readJson(projectsFile()) || {};
  all[projectDir] = { key, server };
  writePrivate(projectsFile(), all);
  chmodSync(projectsFile(), 0o600);
  const settingsPath = join(projectDir, ".claude", "settings.local.json");
  const settings = readJson(settingsPath) || {};
  settings.hooks ??= {};
  settings.hooks.PreToolUse = (settings.hooks.PreToolUse ?? []).filter((g) => !(g.hooks ?? []).some(isOurs));
  settings.hooks.PreToolUse.push({ matcher: MATCHER, hooks: [{ type: "command", command: `"${nodePath()}" "${installed}"`, timeout: 5 }] });
  mkdirSync(dirname(settingsPath), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
  console.log(`Connected as ${state.agent}. The hook is on for ${projectDir} (in .claude/settings.local.json).`);
  console.log("Start a new Claude Code session here for it to take effect. Edits now need an approved Optiseed action.");
}

function remove() {
  const projectDir = resolve(process.cwd());
  const all = readJson(projectsFile()) || {};
  const had = !!all[projectDir];
  delete all[projectDir];
  if (existsSync(projectsFile())) writePrivate(projectsFile(), all);
  const settingsPath = join(projectDir, ".claude", "settings.local.json");
  const settings = readJson(settingsPath);
  if (settings?.hooks?.PreToolUse) {
    settings.hooks.PreToolUse = settings.hooks.PreToolUse.filter((g) => !(g.hooks ?? []).some(isOurs));
    if (!settings.hooks.PreToolUse.length) delete settings.hooks.PreToolUse;
    if (!Object.keys(settings.hooks).length) delete settings.hooks;
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
  }
  console.log(had ? `The hook is off for ${projectDir}.` : `The hook was not set up for ${projectDir}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(SELF)) {
  const [cmd, a, b] = process.argv.slice(2);
  const run = cmd === "init" ? init(a, b === "--server" ? process.argv[5] : undefined) : cmd === "remove" ? remove() : cmd === "--sync" ? sync() : preToolUse();
  Promise.resolve(run).catch(() => {}).finally(() => { if (cmd !== "init") process.exitCode = 0; });
}
