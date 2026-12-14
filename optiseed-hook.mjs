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
 *     command that names them (or the .claude folder, or the setting that turns hooks off), and a read or search that
 *     reaches the files holding agent keys (~/.optiseed and ~/.claude.json): with another agent's key an agent could
 *     act under that agent's record. Every other read is left alone and not reported.
 *   - A command that could change files is stopped until an action is approved: before that, only plainly read-only
 *     commands (ls, cat, grep, git status, diff and log, gh pr view and list, running the tests, and the like) run, and only on the project:
 *     a test runner pointed at a file outside it, or a `cd` out of it, could run code the agent wrote elsewhere. Claude
 *     Code's own approval, even in auto mode, is not Optiseed's.
 *   - An edit outside the project is stopped too until an action is approved (a file such as ~/.gitconfig or ~/.npmrc
 *     can make a read-only command run a program), except in the system's temporary folder and Claude Code's own notes
 *     (~/.claude/projects, ~/.claude/plans), where nothing runs by itself.
 *   - Once an action is approved, commands, and edits outside the project, are left to Claude Code's own permission
 *     prompts; what a command changed is checked against the scope when the work reaches GitHub.
 *   - A command that reviews a pull request (`gh pr review`, or a review written through GitHub's API) is always
 *     stopped, at every level: an agent runs under its person's GitHub login, and reviews are for people.
 *   - If anything is missing (not set up, no copy yet, the server unreachable), it stays out of the way: Claude Code's
 *     own prompts apply as if it were not there.
 *
 * It reports what it saw (the tool, the file relative to the project, or the program a command ran, never the whole
 * command) to the server in the background. A report is what the agent did, never whether it worked.
 *
 * Set up, once, in the project's folder:
 *   mkdir -p ~/.optiseed && curl -fsSL https://app.optiseed.io/optiseed-hook.mjs -o ~/.optiseed/hook.mjs && node ~/.optiseed/hook.mjs init <agent key>
 * That keeps the key in ~/.optiseed/projects.json (readable by you only), adds the hook to the project's
 * .claude/settings.local.json, and connects Optiseed's MCP tools for the project with `claude mcp` (the key is passed
 * on stdin, never on the command line). To take both out: node ~/.optiseed/hook.mjs remove
 * To upgrade, in a folder already set up (the key is not needed again):
 *   curl -fsSL https://app.optiseed.io/optiseed-hook.mjs -o ~/.optiseed/hook.mjs && node ~/.optiseed/hook.mjs init
 */
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const HOOK_VERSION = 1;
export const MATCHER = "Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell|Read|Glob|Grep";
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const COMMAND_TOOLS = new Set(["Bash", "PowerShell"]);
const READ_TOOLS = new Set(["Read", "Glob", "Grep"]);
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
  return under(home) || [join(projectDir, ".claude", "settings.json"), join(projectDir, ".claude", "settings.local.json"), join(homedir(), ".claude", "settings.json"), join(homedir(), ".claude", "settings.local.json"), join(homedir(), ".claude.json")].includes(abs);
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
  return /\.optiseed/i.test(c) || /\.claude\.json/i.test(c) || /\.claude\/settings/i.test(c) || /(^|[\s'"=:/])\.claude\/?(?=$|[\s'";|&)<>])/i.test(c) || /disableAllHooks/i.test(c);
}
export const COMMAND_PROTECTED_REASON = "Optiseed: this command touches the files that control the Optiseed hook or Claude Code's settings. Agents do not run it; ask a person.";

/**
 * Whether a shell command reviews a pull request: `gh pr review` (approve, request changes or comment), a write to a
 * pull request's reviews through GitHub's API (`gh api`, curl), or the GraphQL mutations that add or submit a review.
 * An agent runs under its person's GitHub login, so a review by an agent would count as that person's: outcomes come
 * from people, never from the agent. Stopped at every level, before and after approval. Reading reviews still works.
 */
export function reviewsPullRequest(command) {
  const c = String(command ?? "").replace(/\\/g, "/");
  if (/(^|[\s;&|(/])gh\s+(?:-{1,2}\S+\s+(?:[^-\s]\S*\s+)?)*pr\s+review(\s|$)/i.test(c)) return true;
  if (/(add|submit)PullRequestReview|PullRequestReview(Thread)?Input/i.test(c)) return true;
  if (!/pulls\/[^\s'"]*\/reviews/i.test(c)) return false;
  return /(^|\s)(-X|--method|--request)(\s+|=)?['"]?(POST|PUT|PATCH|DELETE)\b/i.test(c) || /(^|\s)(-f|-F|--field|--raw-field|--input|-d|--data\S*|--json)(\s|=|$)/.test(c);
}
export const REVIEW_REASON = "Optiseed: reviews are for people. You run under your person's GitHub login, so a review or approval from you would " +
  "count as theirs. Do not approve, request changes on or review a pull request; ask a person to review it.";

/**
 * Whether a shell command plainly only reads: every program it runs is on a short list of readers (ls, cat, grep,
 * git status, diff and log, the test runners, and the like), nothing is written by a redirect, and nothing runs another
 * command inside it. Anything it cannot be sure of counts as a change: it errs towards stopping, never towards letting
 * a write through. Before an action is approved, only these commands run.
 */
const READERS = new Set(["ls", "cat", "head", "tail", "wc", "grep", "egrep", "fgrep", "rg", "find", "pwd", "echo", "printf",
  "which", "type", "file", "stat", "du", "df", "tree", "diff", "cmp", "sort", "uniq", "cut", "tr", "jq", "date", "whoami",
  "uname", "cd", "true", "false", "test", "[", "basename", "dirname", "realpath", "nl", "column", "sha256sum", "shasum",
  "md5", "md5sum", "sed", "git", "npm", "pnpm", "yarn", "bun", "npx", "pytest", "python", "python3", "go", "cargo", "node",
  "get-childitem", "get-content", "select-string", "get-location", "gh"]);
const SAFE_ENV = new Set(["CI", "NODE_ENV", "FORCE_COLOR", "NO_COLOR", "TZ", "LANG", "LC_ALL"]);
const GIT_READS = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files", "ls-tree", "blame", "describe",
  "shortlog", "grep", "cat-file", "branch", "remote", "stash", "config", "tag"]);
const WRITE_FLAGS = /(^|\s)(-u|--update\S*|--fix\S*|--write|--output\S*|-o)(?=\s|$)/;

/** The command with what is inside quotes emptied out, or null when its quotes do not close. */
function unquote(command) {
  let out = "", q = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (q) { if (ch === "\\" && q === '"') i++; else if (ch === q) { q = null; out += ch; } continue; }
    if (ch === "\\") { out += "x"; i++; continue; }
    if (ch === "'" || ch === '"') q = ch;
    out += ch;
  }
  return q ? null : out;
}

function readsOnly(words, raw) {
  const [name, ...args] = words;
  const rest = args.join(" ");
  if (!READERS.has(name.toLowerCase())) return false;
  switch (name.toLowerCase()) {
    case "find": return !/(^|\s)-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)(\s|$)/.test(rest);
    case "sort": return !/(^|\s)(-o|--output|--compress-program)/.test(rest);
    case "tree": return !/(^|\s)-o/.test(rest);
    case "rg": return !/(^|\s)--pre(=|\s|$)/.test(rest);
    case "sed": return !/(^|\s)(-[a-zA-Z]*i|--in-place)/.test(rest) && !/[\s;'"}0-9$/]([wWe])(\s|$|['";}])/.test(raw);
    case "git": {
      let i = 0;
      while (i < args.length && args[i].startsWith("-")) { if (args[i] === "-c" || /^--(git-dir|work-tree|exec-path|config-env)/.test(args[i])) return false; i += args[i] === "-C" ? 2 : 1; }
      const sub = args[i], more = args.slice(i + 1);
      if (!GIT_READS.has(sub) || /--output|--ext-diff|--exec|--open-files-in-pager|--textconv/.test(rest)) return false;
      if (sub === "grep" && more.some((a) => /^-[a-zA-Z]*O/.test(a))) return false;   // -O opens the matches in a program
      if (sub === "branch") return more.every((a) => ["-a", "-r", "-v", "-vv", "--list", "--all", "--remotes", "--show-current"].includes(a));
      if (sub === "tag") return more.every((a) => ["-l", "--list"].includes(a));
      if (sub === "remote") return more.every((a) => a === "-v");
      if (sub === "stash") return ["list", "show"].includes(more[0]);
      if (sub === "config") return ["--get", "--list", "-l", "--get-all"].includes(more[0]);
      return true;
    }
    case "npm": case "pnpm": case "yarn": case "bun": {
      const ok = args[0] === "test" || args[0] === "t" || (args[0] === "run" && /^test(:[\w-]+)?$/.test(args[1] ?? ""));
      return ok && !WRITE_FLAGS.test(rest);
    }
    case "npx": {
      const tool = args[0], tail = args.slice(1).join(" ");
      if (WRITE_FLAGS.test(tail)) return false;
      if (tool === "vitest" || tool === "jest" || tool === "mocha") return true;
      if (tool === "tsc") return /(^|\s)--noEmit(\s|$)/.test(tail);
      if (tool === "eslint") return true;
      if (tool === "playwright") return args[1] === "test";
      return false;
    }
    case "python": case "python3": return args[0] === "-m" && args[1] === "pytest" && !WRITE_FLAGS.test(rest);
    case "go": return ["test", "vet"].includes(args[0]);
    case "cargo": return ["test", "check"].includes(args[0]);
    case "node": return args[0] === "--test";
    case "pytest": return !WRITE_FLAGS.test(rest);
    case "gh": {
      // GitHub's CLI, reading only: pull requests, issues, runs and the repository, never `gh api` (it can write)
      const reads = { pr: ["list", "view", "status", "diff", "checks"], issue: ["list", "view", "status"], run: ["list", "view", "watch"], repo: ["view"], release: ["list", "view"] };
      return (reads[args[0]] ?? []).includes(args[1]);
    }
    default: return true;
  }
}

/**
 * Whether a path a command names stays inside the project. Only checked for the programs that run code (the test runners
 * and git, whose settings can name a program) and for `cd`: anything else on the list only reads, wherever it points.
 */
const RUNS_CODE = new Set(["git", "npm", "pnpm", "yarn", "bun", "npx", "pytest", "python", "python3", "go", "cargo", "node"]);
const looksLikePath = (a) => a.includes("/") || a.startsWith("~") || a.startsWith("..") || a === ".";
function staysInside(words, at, projectDir) {
  const inside = (p) => { const r = relative(projectDir, resolve(at, p.startsWith("~") ? join(homedir(), p.slice(1)) : p)); return r === "" || (r !== ".." && !r.startsWith("../") && !isAbsolute(r)); };
  for (const w of words.slice(1)) {
    const value = w.startsWith("-") && w.includes("=") ? w.slice(w.indexOf("=") + 1) : w;
    if (looksLikePath(value) && !inside(value)) return false;
  }
  return true;
}

/**
 * `ctx` ({ cwd, projectDir }) also keeps it to the project: the command must start inside it, every `cd` must stay inside
 * it, and a program that runs code must not be pointed at a file outside it. Without `ctx` only the command is judged.
 */
export function isReadOnly(command, ctx) {
  const raw = String(command ?? "");
  if (!raw.trim() || /`|\$\(/.test(raw)) return false;               // a command inside the command
  let c = unquote(raw);
  if (c === null) return false;
  c = c.replace(/&>\s*\/dev\/null|\d?>>?\s*\/dev\/null|\d?>&\d/g, " ");    // throwing output away writes nothing
  if (/>|<<|<\(/.test(c)) return false;                                  // a redirect writes a file
  const parts = c.split(/&&|\|\||[;|&\n]/).map((x) => x.trim()).filter(Boolean);
  if (!parts.length) return false;
  const projectDir = ctx?.projectDir ? resolve(ctx.projectDir) : null;
  let at = projectDir ? resolve(projectDir, ctx.cwd || projectDir) : null;
  if (projectDir && !staysInside(["cd", at], projectDir, projectDir)) return false;    // started outside the project
  return parts.every((part) => {
    const words = part.replace(/^[({!\s]+|[)}\s]+$/g, "").split(/\s+/).filter(Boolean);
    while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) { if (!SAFE_ENV.has(words[0].split("=")[0])) return false; words.shift(); }
    if (!words.length) return false;
    if (words[0].includes("/") || /['"]/.test(words[0])) return false;   // a program by path, or a quoted name
    if (!readsOnly(words, raw)) return false;
    if (!projectDir) return true;
    const name = words[0].toLowerCase();
    if (name === "cd") {
      const to = words[1] ?? "~";
      if (to === "-" || !staysInside(["cd", to], at, projectDir)) return false;
      at = resolve(at, to.startsWith("~") ? join(homedir(), to.slice(1)) : to);
      return true;
    }
    return !RUNS_CODE.has(name) || staysInside(words, at, projectDir);
  });
}
/** Outside the project, before approval, an agent may still write where nothing runs by itself. */
export function freeOutside(tool, input, cwd, projectDir, userHome = homedir(), temp = tmpdir()) {
  const raw = tool === "NotebookEdit" ? input?.notebook_path : input?.file_path;
  if (typeof raw !== "string" || !raw) return false;
  const abs = resolve(cwd || projectDir, raw);
  const inside = (dir) => { const r = relative(dir, abs); return r !== "" && r !== ".." && !r.startsWith("../") && !isAbsolute(r); };
  return [temp, "/tmp", "/private/tmp", join(userHome, ".claude", "projects"), join(userHome, ".claude", "plans")].some(inside);
}
export const OUTSIDE_STOP_REASON = "Optiseed: this edit is outside the project, and no action is approved yet. Before approval an agent writes only " +
  "in the project's approved scope, the system's temporary folder, or Claude Code's own notes. Propose the work first with the optiseed MCP tool propose_action.";
export const COMMAND_STOP_REASON = "Optiseed: this command could change files, and no approved action covers it. Before an action is approved, " +
  "only read-only commands run (ls, cat, grep, git status, diff and log, the tests). To change anything, propose it first with the optiseed MCP " +
  "tool propose_action; once get_action shows it approved, run the command again.";

/**
 * Whether a read or search reaches the files that hold agent keys: ~/.optiseed (the hook's keys) and ~/.claude.json
 * (where `claude mcp add` keeps each project's key). Read names one file; Glob only lists names, so it is stopped only
 * when it looks inside them; Grep reads contents, so it is also stopped when it searches a folder that holds them
 * (the home folder, or above it).
 */
export function readsKeys(tool, input, cwd, projectDir, home = HOME, userHome = homedir()) {
  const fields = [input?.file_path, input?.path, input?.pattern, input?.glob].filter((x) => typeof x === "string");
  if (fields.some((f) => /\.optiseed|\.claude\.json/i.test(f.replace(/\\/g, "/")))) return true;
  const expand = (p) => (p === "~" ? userHome : p.startsWith("~/") ? join(userHome, p.slice(2)) : p);
  const keys = [home, join(userHome, ".claude.json")];
  const inside = (a, k) => { const r = relative(k, a); return r === "" || (!r.startsWith("..") && !isAbsolute(r)); };
  const raw = tool === "Read" ? input?.file_path : input?.path;
  const abs = resolve(cwd || projectDir, expand(typeof raw === "string" && raw ? raw : "."));
  if (keys.some((k) => inside(abs, k))) return true;
  return tool === "Grep" && keys.some((k) => inside(k, abs));
}
export const READ_PROTECTED_REASON = "Optiseed: this reaches the files that hold agent keys (~/.optiseed, ~/.claude.json). Agents do not read them; ask a person.";

export function decideStep(input, state, projectDir, now = Date.now(), home = HOME) {
  const tool = String(input?.tool_name ?? "");
  const edit = EDIT_TOOLS.has(tool), command = COMMAND_TOOLS.has(tool);
  if (READ_TOOLS.has(tool)) {
    if (!readsKeys(tool, input?.tool_input, input?.cwd, projectDir, home)) return null;
    return { step: { tool, target: OUTSIDE, decision: "stopped", at: new Date(now).toISOString(), action: null }, output: decide("deny", READ_PROTECTED_REASON) };
  }
  if (!edit && !command) return null;
  const open = openActions(state, now);
  const at = new Date(now).toISOString();
  if (command && namesProtected(input?.tool_input?.command)) return { step: { tool, target: programsOf(input?.tool_input?.command), decision: "stopped", at, action: null }, output: decide("deny", COMMAND_PROTECTED_REASON) };
  if (command && reviewsPullRequest(input?.tool_input?.command)) return { step: { tool, target: programsOf(input?.tool_input?.command), decision: "stopped", at, action: null }, output: decide("deny", REVIEW_REASON) };
  if (command) {
    const programs = programsOf(input?.tool_input?.command);
    if (!state || open.length || isReadOnly(input?.tool_input?.command, { cwd: input?.cwd, projectDir })) return { step: { tool, target: programs, decision: "prompt", at, action: open[0]?.id ?? null }, output: null };
    return { step: { tool, target: programs, decision: "stopped", at, action: null }, output: decide("deny", COMMAND_STOP_REASON) };
  }
  const target = targetOf(tool, input?.tool_input, input?.cwd, projectDir);
  if (isProtected(tool, input?.tool_input, input?.cwd, projectDir, home)) return { step: { tool, target, decision: "stopped", at, action: null }, output: decide("deny", PROTECTED_REASON) };
  if (!state) return { step: { tool, target, decision: "prompt", at, action: null }, output: null };
  if (target === OUTSIDE) {
    if (open.length || freeOutside(tool, input?.tool_input, input?.cwd, projectDir)) return { step: { tool, target, decision: "prompt", at, action: null }, output: null };
    return { step: { tool, target, decision: "stopped", at, action: null }, output: decide("deny", OUTSIDE_STOP_REASON) };
  }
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

/** A server the key may be sent to: https, or plain http only on this machine (for running Optiseed locally). */
export function safeServer(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname));
  } catch { return false; }
}

/** The key for this project: OPTISEED_KEY, or the folder (or the nearest folder above it) set up with init. */
function setupFor(projectDir) {
  const checked = (setup) => (safeServer(setup.server) ? setup : null);   // never send the key in the clear
  if (process.env.OPTISEED_KEY) return checked({ key: process.env.OPTISEED_KEY, server: process.env.OPTISEED_URL || DEFAULT_SERVER });
  const all = readJson(projectsFile()) || {};
  for (let d = resolve(projectDir); ; d = dirname(d)) {
    if (all[d]?.key) return checked({ key: all[d].key, server: all[d].server || DEFAULT_SERVER });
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
  if (!setup.key || !safeServer(setup.server)) return;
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
  const command = COMMAND_TOOLS.has(tool) ? input.tool_input?.command : null;
  const wouldStopEdit = target && !isProtected(tool, input.tool_input, input.cwd, projectDir) && (target === OUTSIDE
    ? state && !openActions(state).length && !freeOutside(tool, input.tool_input, input.cwd, projectDir)
    : !openActions(state).some((o) => inScope(target, o.scope)));
  const wouldStopCommand = command != null && state && !namesProtected(command) && !openActions(state).length && !isReadOnly(command, { cwd: input.cwd, projectDir });
  if (wouldStopEdit || wouldStopCommand) {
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

/** The MCP server entry for this agent: Optiseed's tools over HTTP, with the agent's key as a bearer token. */
export const mcpEntry = (key, server = DEFAULT_SERVER) => ({ type: "http", url: `${server.replace(/\/+$/, "")}/api/mcp`, headers: { Authorization: `Bearer ${key}` } });

/**
 * Connect Optiseed's MCP tools for this project, replacing any earlier "optiseed" entry (an old or revoked key would
 * leave the agent unable to propose). Uses Claude Code's own command, in local scope, with the key on stdin. Returns
 * whether it worked; when `claude` is not installed, or refuses, the person adds the server by hand.
 */
export function connectMcp(key, server, projectDir, bin = "claude") {
  const run = (args, input) => spawnSync(bin, args, { cwd: projectDir, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 30_000 });
  const rm = run(["mcp", "remove", "-s", "local", "optiseed"]);
  if (rm.error) return false;
  const add = run(["mcp", "add-json", "-s", "local", "optiseed", "-"], JSON.stringify(mcpEntry(key, server)));
  return !add.error && add.status === 0;
}

async function init(given, server) {
  const projectDir = resolve(process.cwd());
  const saved = (readJson(projectsFile()) || {})[projectDir];
  const key = given || saved?.key;                 // no key: upgrade this folder with the key it was set up with
  server ||= given ? DEFAULT_SERVER : saved?.server || DEFAULT_SERVER;
  if (!key || !key.startsWith("osa_live_")) { console.error("Give the agent's key: node ~/.optiseed/hook.mjs init osa_live_…"); process.exit(1); }
  if (!safeServer(server)) { console.error(`The server must be an https address (or http on localhost), so the key is never sent in the clear: ${server}`); process.exit(1); }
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
  const mcp = connectMcp(key, server, projectDir);
  console.log(`Connected as ${state.agent}. The hook is on for ${projectDir} (in .claude/settings.local.json).`);
  console.log(mcp ? "Optiseed's MCP tools are connected for this folder." :
    `Optiseed's MCP tools were not connected: Claude Code's \`claude\` command was not found, or refused. Add an MCP server over HTTP at ${mcpEntry("", server).url} with the header Authorization: Bearer <this agent's key>.`);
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
  const mcp = spawnSync("claude", ["mcp", "remove", "-s", "local", "optiseed"], { cwd: projectDir, stdio: "ignore", timeout: 30_000 });
  console.log(had ? `The hook is off for ${projectDir}.` : `The hook was not set up for ${projectDir}.`);
  if (!mcp.error && mcp.status === 0) console.log("Optiseed's MCP tools are disconnected for this folder.");
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(SELF)) {
  const [cmd, a, b] = process.argv.slice(2);
  const run = cmd === "init" ? init(a, b === "--server" ? process.argv[5] : undefined) : cmd === "remove" ? remove() : cmd === "--sync" ? sync() : preToolUse();
  Promise.resolve(run).catch(() => {}).finally(() => { if (cmd !== "init") process.exitCode = 0; });
}
