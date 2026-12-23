#!/usr/bin/env node
/**
 * Optiseed hook for Claude Code. Open source (MIT): https://github.com/optiseed-io/optiseed-hook. One file, no
 * dependencies, Node 18 or later.
 *
 * Claude Code runs it before each file edit or command an agent makes (a PreToolUse hook), and after each command. It decides on its own, from
 * a local copy of what Optiseed's server says, and waits on the network (two seconds at
 * most) only when that copy is over a minute old or would stop the work:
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
 *     prompts. After each command the hook compares the project's files with how they stood before it: any that no
 *     approved action covers is named to the agent, which is told to put it back, and is kept on the action. It sees
 *     what git sees, so not ignored files, nor anything outside the project; GitHub's check compares the files again.
 *   - A command that reviews a pull request (`gh pr review`, or a review written through GitHub's API) is always
 *     stopped, at every level: an agent runs under its person's GitHub login, and reviews are for people.
 *   - Work may start before a person has looked at it, and is reviewed before it merges. Until then a command that merges
 *     a pull request (`gh pr merge`, or GitHub's API) or pushes to the main branch is stopped.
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
import { appendFileSync, chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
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
const AFTER = ["PostToolUse", "PostToolUseFailure"];   // after a command that worked, and after one that failed: either can have changed files
const AFTER_MATCHER = "Bash|PowerShell";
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

/** The open actions in the local copy: approved, unsettled, and not past their end (or, from an older server, its window). */
export function openActions(state, now = Date.now()) {
  const list = Array.isArray(state?.open) ? state.open : [];
  const hours = Number(state?.open_hours) || 24;
  return list.filter((o) => {
    if (!o || typeof o.id !== "string") return false;
    const ends = Date.parse(o.expires_at);
    return Number.isFinite(ends) ? ends >= now : Date.parse(o.decided_at) >= now - hours * 3_600_000;
  });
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
  const low = abs.replace(/\\/g, "/").toLowerCase(), dir = home.replace(/\\/g, "/").toLowerCase();   // on a Mac, .Claude is .claude
  return low === dir || low.startsWith(dir.endsWith("/") ? dir : dir + "/") || /(^|\/)(\.optiseed(\/|$)|\.claude\.json$|\.claude\/settings[^/]*\.json$)/.test(low);
}

const decide = (decision, reason) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason } });
export const STOP_REASON = "Optiseed: no open action covers this edit. Propose it first with the optiseed MCP tool propose_action " +
  "(kind, title, expected result, and scope: the files or folders it may change). If it says to wait, wait until get_action shows it approved, then try the edit again.";
export const PROTECTED_REASON = "Optiseed: this file controls the Optiseed hook or Claude Code's settings. Agents do not change it; ask a person.";
export const scopeReason = (target, open) => `Optiseed: ${target} is outside the scope of your open actions (` +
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
  return [String(command ?? "").replace(/\\/g, "/"), withoutQuotes(command)].some(namesIt);
}
/** `.clau""de` and `.cl\aude` are .claude to the shell. */
const withoutQuotes = (command) => String(command ?? "").replace(/\\\n/g, "").replace(/["'\\]/g, "");
function namesIt(c) {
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
  // as written, and as the shell will read each command in it (`gh pr "review"`), leaving out words that are sentences
  const asRead = readShell(command).commands.map((words) => words.map((w) => (/\s/.test(w.text) ? "x" : w.text)).join(" "));
  return [String(command ?? "").replace(/\\/g, "/"), ...asRead].some(reviewsIt);
}
function reviewsIt(c) {
  if (/(^|[\s;&|(/])gh\s+(?:-{1,2}\S+\s+(?:[^-\s]\S*\s+)?)*pr\s+review(\s|$)/i.test(c)) return true;
  if (/(add|submit)PullRequestReview|PullRequestReview(Thread)?Input/i.test(c)) return true;
  if (!/pulls\/[^\s'"]*\/reviews/i.test(c)) return false;
  return /(^|\s)(-X|--method|--request)(\s+|=)?['"]?(POST|PUT|PATCH|DELETE)\b/i.test(c) || /(^|\s)(-f|-F|--field|--raw-field|--input|-d|--data\S*|--json)(\s|=|$)/.test(c);
}
export const REVIEW_REASON = "Optiseed: reviews are for people. You run under your person's GitHub login, so a review or approval from you would " +
  "count as theirs. Do not approve, request changes on or review a pull request; ask a person to review it.";

/**
 * Whether a shell command merges: `gh pr merge` (and with it auto-merge), a merge through GitHub's API (`gh api`, curl,
 * GraphQL), or a `git push` that reaches a main branch. Stopped while any of the agent's open work has not been reviewed
 * by a person. `repo` is what gitAt() read: the branch it is on and the repository's main branch. A push whose branch
 * cannot be told for sure counts. GitHub's own branch rules are what hold a merge back for certain; this is the early stop.
 */
export function mergesWork(command, { cwd = null, projectDir = null, repo = gitAt } = {}) {
  const { commands } = readShell(command, { cwd });
  const asRead = commands.map((words) => words.map((w) => (/\s/.test(w.text) && !/mutation|pulls?\/|merge/i.test(w.text) ? "x" : w.text)).join(" "));
  if ([String(command ?? "").replace(/\\/g, "/"), ...asRead].some(mergesIt)) return true;
  let at = cwd || projectDir || process.cwd(), moved = null;     // moved: the branch an earlier command in the line switched to
  for (const words of commands) {
    const text = words.map((w) => w.text);
    if (text[0] === "cd" && text[1]) { at = resolve(at, text[1]); moved = null; continue; }
    if (/^(ba|z|da|k)?sh$/.test(basename(text[0] ?? "")) && text.slice(1).some((t) => /\s/.test(t) && mergesWork(t, { cwd: at, repo }))) return true;
    const i = words.findIndex((w) => basename(w.text) === "git");
    if (i < 0) continue;
    if (pushesMain(words.slice(i + 1), at, (dir) => (moved ? { ...repo(dir), branch: moved } : repo(dir)))) return true;
    moved = switchesTo(text.slice(i + 1)) ?? moved;
  }
  return false;
}
/** The branch `git checkout` or `git switch` goes to, or null for anything else. */
function switchesTo(args) {
  if (!["checkout", "switch"].includes(args[0])) return null;
  const made = args.findIndex((a) => ["-b", "-B", "-c", "-C", "--create", "--orphan"].includes(a));
  return (made > 0 ? args[made + 1] : args.slice(1).find((a) => !a.startsWith("-"))) ?? null;
}
function mergesIt(c) {
  if (/(^|[\s;&|(/])gh\s+(?:-{1,2}\S+\s+(?:[^-\s]\S*\s+)?)*pr\s+merge(\s|$)/i.test(c)) return true;
  if (/\b(mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch)\b/i.test(c)) return true;
  const writes = /(^|\s)(-X|--method|--request)(\s+|=)?['"]?(POST|PUT|PATCH)\b/i.test(c) || /(^|\s)(-f|-F|--field|--raw-field|--input|-d|--data\S*|--json)(\s|=|$)/.test(c);
  return writes && (/pulls\/[^\s'"/]+\/merge\b/i.test(c) || /repos\/[^\s'"/]+\/[^\s'"/]+\/(merges\b|git\/refs\/heads\/(main|master)\b)/i.test(c));
}
/** Whether `git <words>` pushes to the main branch: named, as the branch it is on, or among all of them. */
function pushesMain(words, at, repo) {
  let i = 0;
  for (; words[i]?.text.startsWith("-"); i++) {
    if (words[i].text === "-C") at = resolve(at, words[++i]?.text ?? "");
    else if (["-c", "--git-dir", "--work-tree", "--namespace"].includes(words[i].text)) i++;
  }
  if (words[i]?.text !== "push") return false;
  const named = [];
  let dry = false;
  for (const w of words.slice(i + 1).filter((x, k, all) => !["-o", "--push-option", "--receive-pack", "--exec", "--repo"].includes(all[k - 1]?.text))) {
    if (["--all", "--branches", "--mirror"].includes(w.text)) return true;
    if (w.text === "--dry-run" || w.text === "-n") dry = true;
    if (!w.text.startsWith("-")) named.push(w);
  }
  if (dry) return false;
  const { branch, main } = repo(at), isMain = (b) => b === "main" || b === "master" || b === main;
  const refs = named.slice(1);                                 // after the remote
  if (!refs.length) return !branch || isMain(branch);          // the branch it is on; unknown counts
  return refs.some((w) => {
    if (w.glob || w.vars) return true;
    const to = w.text.replace(/^\+/, "").split(":").pop().replace(/^refs\/heads\//, "");
    return to === "HEAD" || to === "@" ? !branch || isMain(branch) : to === "" || isMain(to);
  });
}
/** The branch a folder's repository is on, and its main branch as the remote named it, read from .git without running git. */
export function gitAt(dir) {
  const text = (p) => { try { return readFileSync(p, "utf8").trim(); } catch { return ""; } };
  for (let d = resolve(dir); ; d = dirname(d)) {
    const dot = join(d, ".git");
    if (existsSync(dot)) {
      const own = /^gitdir: (.+)$/m.exec(text(dot))?.[1], git = own ? resolve(d, own) : dot;      // a worktree keeps a file here
      const shared = text(join(git, "commondir")), common = shared ? resolve(git, shared) : git;
      return { branch: /^ref: refs\/heads\/(.+)$/.exec(text(join(git, "HEAD")))?.[1] ?? null, main: /^ref: refs\/remotes\/origin\/(.+)$/.exec(text(join(common, "refs", "remotes", "origin", "HEAD")))?.[1] ?? null };
    }
    if (dirname(d) === d) return { branch: null, main: null };
  }
}
export const MERGE_REASON = "Optiseed: a person has not reviewed this work yet, so you do not merge it or push to the main branch. Open a pull request " +
  "from a branch of its own, attach it with report_action, and ask your person to review it.";
const waitsForReview = (open) => open.some((o) => o.unreviewed === true);

/**
 * A shell command as the shell will see it: its simple commands, each a list of words with quotes, backslashes, ~, $HOME
 * and $PWD already resolved, so `"-delete"` is -delete and "/tmp/x" is /tmp/x. `sure` is false when anything in it is
 * not plainly understood (a command inside the command, a heredoc, a redirect to a file, braces, other expansions,
 * quotes that do not close): what is returned is then only a best effort, and nothing is taken to be read-only.
 */
export function readShell(command, { home = homedir(), cwd = null, powershell = false } = {}) {
  const s = String(command ?? ""), commands = [];
  let sure = true, words = [], w = null, target = false, depth = 0, closed = false;
  const word = () => { if (!w) { w = { text: "", glob: false, vars: false, quoted: false, assign: false, brace: false }; if (closed) sure = false; } return w; };
  const endWord = () => {
    if (!w) return;
    if (target === "in") { w.input = true; if (w.vars || /^\/dev\/(tcp|udp)/.test(w.text)) sure = false; words.push(w); }
    else if (target) { if (w.text !== "/dev/null" || w.glob || w.vars) sure = false; } else words.push(w);
    target = false;
    w = null;
  };
  const endCommand = () => { endWord(); if (target) { sure = false; target = false; } if (words.length) commands.push(words); words = []; };
  const variable = (i, quoted) => {              // s[i] is "$"; returns where it ends
    const m = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})/.exec(s.slice(i, i + 80)), name = m?.[1] ?? m?.[2];
    if (name) {
      if (/^[:[]/.test(s.slice(i + m[0].length))) sure = false;                       // zsh: $HOME:h, $x[1]
      if (name === "HOME") word().text += home;
      else if (name === "PWD" && cwd && !/\bcd\b/.test(s)) word().text += cwd;
      else { word().vars = true; w.text += m[0]; }
      return i + m[0].length;
    }
    if (/[?#$!@*0-9]/.test(s[i + 1] ?? "")) { word().vars = true; w.text += s.slice(i, i + 2); return i + 2; }
    if ((quoted ? /[\s"]/ : /\s/).test(s[i + 1] ?? " ")) { word().text += "$"; return i + 1; }          // a plain dollar sign
    sure = false;
    return i + 1;
  };
  for (let i = 0; i < s.length;) {
    const c = s[i], next = s[i + 1];
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) { sure = false; word().text += s.slice(i + 1); break; }
      word().text += s.slice(i + 1, end); w.quoted = true; i = end + 1;
    } else if (c === '"') {
      word().quoted = true; i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === "\\" && !powershell && /[$`"\\\n]/.test(s[i + 1] ?? "")) { if (s[i + 1] !== "\n") w.text += s[i + 1]; i += 2; }
        else if (s[i] === "$") { const to = variable(i, true); if (to === i + 1 && s[i + 1] === "(") w.text += "$"; i = to; }
        else { if (s[i] === "`") sure = false; w.text += s[i++]; }
      }
      if (i >= s.length) sure = false;
      i++;
    } else if (c === "\\" && !powershell) { if (next === undefined) sure = false; else if (next !== "\n") { word().text += next; w.quoted = true; } i += 2; }
    else if (c === " " || c === "\t") { endWord(); i++; }
    else if (c === "\n" || c === ";") { endCommand(); closed = false; i++; }
    else if (c === "$") { const to = variable(i); if (to === i + 1 && next === "(") { endCommand(); depth++; i += 2; } else i = to; }
    else if (c === "`") { sure = false; endCommand(); i++; }
    else if (c === "&" && next === ">") i++;                                          // &> file: as > file
    else if (c === "|" || c === "&") { endCommand(); closed = false; i++; }
    else if (c === "(") { if (w || words.length || target) sure = false; endCommand(); depth++; i++; }
    else if (c === ")") { endCommand(); if (depth-- <= 0) sure = false; closed = true; i++; }
    else if (c === "<" || c === ">") {
      if (w && !w.quoted && /^\d$/.test(w.text)) w = null; else endWord();            // 2> : the number is not a word
      if (c === "<") { if (/[<(>&]/.test(next ?? "")) sure = false; target = "in"; i++; continue; }  // only read: marked `input`, not an argument
      i += next === ">" || next === "|" ? 2 : 1;
      const to = /^&(\d|-)(?=[\s;|&)]|$)/.exec(s.slice(i, i + 3));
      if (to) { i += 2; continue; }                                                  // 2>&1
      if (s[i] === "&") i++;
      if (s[i] === "(") sure = false;
      target = true;
    } else if (c === "#" && !w) {
      const line = s.slice(i).split("\n", 1)[0];
      if (!/^#[\w \t.,:/-]*$/.test(line)) sure = false;                               // a quote in a comment would hide the next line
      i += line.length;
    } else {
      const start = !w;
      if (c < " " || c === "\x7f" || /\s/.test(c)) sure = false;                       // an unusual space: shells differ on it
      if (powershell && /[{\u2018-\u201f]/.test(c)) sure = false;                      // a script block runs; curly quotes are quotes
      if (c === "~" && w && !w.text) sure = false;                                    // zsh: ''~ is still the home folder
      if (start && c === "~") {
        if (!/^~(?=[/\s;|&)<>]|$)/.test(s.slice(i, i + 2))) sure = false;             // ~someone, ~+
        word().text += home; i++; continue;
      }
      if (start && c === "=") sure = false;                                           // zsh: =cmd
      word();
      if (c === "*" || c === "?" || c === "[") w.glob = true;
      if (c === "=" && !w.equals) { w.equals = true; w.assign = !w.quoted && !w.vars && /^[A-Za-z_]\w*$/.test(w.text); }
      if (c === "{") w.brace = true;
      else if (w.brace && (c === "," || (c === "." && next === "."))) sure = false;   // {a,b}, {1..3}: more words than it shows
      w.text += c; i++;
    }
  }
  endCommand();
  if (depth > 0) sure = false;
  for (const list of commands) while (list.length && !list[0].quoted && ["{", "}", "!"].includes(list[0].text)) list.shift();
  return { sure, commands: commands.filter((x) => x.length) };
}

/** The words of one command: its leading settings (`CI=1`), then the program and its arguments, and the files it is fed (`< a`). */
const split = (all) => { const words = all.filter((w) => !w.input); let n = 0; while (n < words.length && words[n].assign) n++; return { settings: words.slice(0, n), words: words.slice(n), inputs: all.filter((w) => w.input) }; };

/**
 * Whether a shell command plainly only reads: every program it runs is on a short list of readers (ls, cat, grep,
 * git status, diff and log, the test runners, and the like) with options known to be harmless, nothing is written by a
 * redirect, and nothing runs another command inside it. Anything it cannot be sure of counts as a change: it errs
 * towards stopping, never towards letting a write through. Before an action is approved, only these commands run.
 */
const READERS = new Set(["ls", "cat", "head", "tail", "wc", "grep", "egrep", "fgrep", "rg", "find", "pwd", "echo", "printf",
  "which", "type", "file", "stat", "du", "df", "tree", "diff", "cmp", "sort", "uniq", "cut", "tr", "jq", "date", "whoami",
  "uname", "cd", "true", "false", "test", "[", "basename", "dirname", "realpath", "nl", "column", "sha256sum", "shasum",
  "md5", "md5sum", "sed", "git", "npm", "pnpm", "yarn", "bun", "npx", "pytest", "python", "python3", "go", "cargo", "node",
  "get-childitem", "get-content", "select-string", "get-location", "gh"]);
const SAFE_ENV = new Set(["CI", "NODE_ENV", "FORCE_COLOR", "NO_COLOR", "TZ", "LANG", "LC_ALL"]);
const GIT_READS = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files", "ls-tree", "blame", "describe",
  "shortlog", "grep", "cat-file", "branch", "remote", "stash", "config", "tag"]);
/** The only programs whose words may hold a variable: they print it or compare it, whatever it turns out to be. */
const PRINTS = new Set(["echo", "printf", "test", "["]);

const set = (s) => new Set(s.split(/\s+/).filter(Boolean));
/**
 * The options each program that runs code may be given: alone, with a value, or with a pattern (a value that is never a
 * path, such as a test's name). Any other option stops the command: some write files, empty a folder or load code.
 */
const JS = {
  alone: set(`--run --watch --watchAll --no-watch --silent --verbose --bail --ci --coverage --no-coverage --cache --no-cache --passWithNoTests --runInBand -i
    --onlyChanged --changed --lastCommit --findRelatedTests --runTestsByPath --detectOpenHandles --forceExit --listTests --list --color --no-color --colors --globals
    --isolate --no-isolate --no-file-parallelism --fileParallelism --headed --quiet --no-inline-config --exit --recursive --parallel --forbid-only --fail-fast
    --noStackTrace --no-error-on-unmatched-pattern --typecheck --hideSkippedTests --logHeapUsage -s`),
  valued: set(`--reporter --reporters --maxWorkers --minWorkers -w --workers --workspace --pool --environment --env --project --dir --root --rootDir --config -c --timeout
    --testTimeout --hookTimeout --retry --retries -j --jobs --shard --max-warnings --ext --format -f --seed --exclude --maxConcurrency --selectProjects`),
  pattern: set("-t --testNamePattern --testPathPattern --testPathPatterns --testPathIgnorePatterns --grep -g --fgrep"),
};
const NODE = {
  alone: set("--test --test-only --test-force-exit --experimental-strip-types --experimental-test-coverage --experimental-test-module-mocks --no-warnings"),
  valued: set("--test-reporter --test-concurrency --test-timeout --test-shard"), pattern: set("--test-name-pattern --test-skip-pattern"),
};
const TSC = { alone: set("--noEmit --pretty --skipLibCheck --strict --listFiles --diagnostics --extendedDiagnostics --showConfig --version -v"), valued: set("-p --project"), pattern: set("") };
const GO = { alone: set("-v -race -short -failfast -cover -json"), valued: set("-count -timeout -tags -p -parallel -cpu -shuffle"), pattern: set("-run -skip") };
const CARGO = {
  alone: set(`-v -vv -q --verbose --quiet --release --workspace --all --all-features --no-default-features --lib --bins --tests --examples --all-targets --doc --no-fail-fast
    --no-run --locked --offline --frozen --nocapture --exact --ignored --include-ignored --show-output`),
  valued: set("--features -F -p --package --test --bin --example --message-format -j --jobs --test-threads"), pattern: set("--skip"),
};
const PYTEST = {
  alone: set("--lf --ff --last-failed --failed-first --co --collect-only --no-header --no-summary --disable-warnings --showlocals --exitfirst --verbose --quiet --strict-markers --no-cov --cov"),
  valued: set("--tb --maxfail -n --durations -r --color --ignore --import-mode"), pattern: set("-k -m --deselect"), together: /^-([vqxsl]+|r[A-Za-z]+|n\d+)$/,
};
/** The arguments that can name a path, when every option is on the program's list; null when one is not. */
function pathsIn(args, list) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("-") || a === "-" || a === "--") { out.push(a); continue; }
    const eq = a.indexOf("="), name = eq < 0 ? a : a.slice(0, eq), pattern = list.pattern.has(name);
    if (pattern || list.valued.has(name)) {
      if (eq < 0 && (args[i + 1] === undefined || args[i + 1].startsWith("-"))) return null;   // the option after it would be read as one
      const value = eq < 0 ? args[++i] : a.slice(eq + 1);
      if (!pattern) out.push(value);
    } else if (!list.alone.has(name) && !list.together?.test(a)) return null;
  }
  return out;
}
/** Whether a long option is one of these, whole, with a value, or shortened as GNU tools and git allow (--outp=x). */
const isLong = (a, names) => /^--\w/.test(a) && names.some((n) => n.startsWith(a.split("=")[0]));
const short = (a, letters) => /^-[^-]/.test(a) && [...letters].some((l) => a.includes(l));

/** A sed script that only prints, deletes from the output or substitutes: never w, W, e or a file of commands. */
const SED_ADDRESS = String.raw`(?:\d+|\$|\/(?:[^\/\\\n]|\\.)*\/I?)`;
const SED_STEP = String.raw`\s*(?:${SED_ADDRESS}(?:\s*,\s*(?:\+?${SED_ADDRESS}))?)?\s*!?\s*(?:[pdqPDNnGghHx=]|s([\/|#,])(?:(?!\1)[^\\\n]|\\.)*\1(?:(?!\1)[^\\\n]|\\.)*\1[gpIi\d]*)\s*`;
function sedReads(args) {
  const scripts = [], rest = [];
  for (let i = 0; i < args.length; i++) {
    if (/^-[nErsuz]+$/.test(args[i]) || ["--quiet", "--silent", "--regexp-extended"].includes(args[i])) continue;
    if (/^-[nErsuz]*e$/.test(args[i])) { scripts.push(args[++i] ?? ""); continue; }
    if (args[i].startsWith("-") && args[i] !== "-") return false;
    rest.push(args[i]);
  }
  if (!scripts.length) scripts.push(rest.shift() ?? "");
  return scripts.every((x) => {
    for (let left = x; ;) {
      const m = new RegExp(`^${SED_STEP}(;|\\n|$)`).exec(left);
      if (!m) return false;
      if (m[0].length >= left.length) return true;
      left = left.slice(m[0].length);
    }
  });
}

/** Whether one command only reads: false, or the arguments that must stay inside the project because it runs code there. */
function readsOnly(name, args) {
  switch (name) {
    case "find": return !args.some((a) => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(a)) && [];
    case "sort": return !args.some((a) => short(a, "o") || isLong(a, ["--output", "--compress-program", "--files0-from"])) && [];
    case "test": case "[": return !args.some((a) => a === "-v" || /\$\(|`/.test(a)) && [];   // bash works out a[$(x)] here
    case "printf": return !args[0]?.startsWith("-v") && !args.slice(1).some((a) => /\$\(|`/.test(a)) && [];   // -v sets a variable, PATH included; zsh works out a[$(x)]
    case "jq": return !args.some((a) => /\b(import|include)\b/.test(a)) && [];        // reads a file the command need not name plainly
    case "tree": return !args.some((a) => short(a, "oR")) && [];
    case "rg": return !args.some((a) => isLong(a, ["--pre", "--hostname-bin"])) && [];
    case "file": return !args.some((a) => short(a, "C") || isLong(a, ["--compile"])) && [];
    case "uniq": return args.filter((a, i) => !a.startsWith("-") && !["-f", "-s", "-w"].includes(args[i - 1])).length < 2 && [];   // a second file is written
    case "sed": return sedReads(args) && [];
    case "cd": return args.length < 2 && [];      // zsh: `cd old new` rewrites the path
    case "git": {
      const at = [];
      let i = 0;
      for (; args[i]?.startsWith("-"); i++) { if (args[i] === "-C") at.push(args[++i] ?? ""); else if (!["--no-pager", "--no-optional-locks"].includes(args[i])) return false; }
      const sub = args[i], more = args.slice(i + 1);
      if (!GIT_READS.has(sub)) return false;
      if (more.some((a) => a !== "--text" && isLong(a, ["--output", "--ext-diff", "--exec", "--open-files-in-pager", "--textconv", "--filters"]))) return false;
      if (sub === "grep" && more.some((a) => short(a, "O"))) return false;            // -O opens the matches in a program
      if (sub === "branch" && !more.every((a) => ["-a", "-r", "-v", "-vv", "--list", "--all", "--remotes", "--show-current"].includes(a))) return false;
      if (sub === "tag" && !more.every((a) => ["-l", "--list"].includes(a))) return false;
      if (sub === "remote" && !more.every((a) => a === "-v")) return false;
      if (sub === "stash" && !["list", "show"].includes(more[0])) return false;
      if (sub === "config" && !["--get", "--list", "-l", "--get-all"].includes(more[0])) return false;
      return at;
    }
    case "npm": case "pnpm": case "yarn": case "bun": {
      const n = args[0] === "test" || args[0] === "t" ? 1 : args[0] === "run" && /^test(:[\w-]+)?$/.test(args[1] ?? "") ? 2 : 0;
      return n > 0 && !args.some((a) => a.includes("{")) && (pathsIn(args.slice(n), JS) ?? false);
    }
    case "npx": {
      const tool = args[0], more = args.slice(1);
      if (more.some((a) => a.includes("{"))) return false;                            // settings written out on the command line
      if (tool === "tsc") return more.includes("--noEmit") && !more.some((a, i) => a.startsWith("@") || (a === "--noEmit" && /^false$/i.test(more[i + 1] ?? ""))) && (pathsIn(more, TSC) ?? false);
      if (tool === "playwright") return more[0] === "test" && (pathsIn(more.slice(1), JS) ?? false);
      return ["vitest", "jest", "mocha", "eslint"].includes(tool) && (pathsIn(more, JS) ?? false);
    }
    case "python": case "python3": return args[0] === "-m" && args[1] === "pytest" && (pathsIn(args.slice(2), PYTEST) ?? false);
    case "pytest": return pathsIn(args, PYTEST) ?? false;
    case "go": return ["test", "vet"].includes(args[0]) && (pathsIn(args.slice(1).map((a) => a.replace(/^--(?=\w)/, "-")), GO) ?? false);
    case "cargo": return ["test", "check"].includes(args[0]) && (pathsIn(args.slice(1), CARGO) ?? false);
    case "node": return args[0] === "--test" && (pathsIn(args, NODE) ?? false);
    case "gh": {
      // GitHub's CLI, reading only: pull requests, issues, runs and the repository, never `gh api` (it can write)
      const reads = { pr: ["list", "view", "status", "diff", "checks"], issue: ["list", "view", "status"], run: ["list", "view", "watch"], repo: ["view"], release: ["list", "view"] };
      return Object.hasOwn(reads, args[0] ?? "") && reads[args[0]].includes(args[1]) && [];
    }
    default: return [];
  }
}

const inFolder = (dir, p) => { const r = relative(dir, p); return r === "" || (r !== ".." && !r.startsWith("../") && !isAbsolute(r)); };
const tilde = (p, home) => (p === "~" ? home : p.startsWith("~/") ? join(home, p.slice(2)) : p);
/** The paths an argument can hold: itself, what follows `=`, `:` or `,` in it, and what is stuck to a short option (-c/tmp/x). */
const pieces = (a) => [...new Set([a, ...a.split(/[=,:\s"'{}]+/)].flatMap((x) => (/^-[A-Za-z]./.test(x) ? [x, x.slice(2)] : [x])).filter(Boolean))];

/**
 * `ctx` ({ cwd, projectDir, powershell }) also keeps it to the project: the command must start inside it, every `cd` must
 * stay inside it, and a program that runs code must not be pointed at a file outside it. A `cd` may fail, or last only
 * inside its brackets, so what follows is judged from every folder it could be in. Without `ctx` only the command is judged.
 */
export function isReadOnly(command, ctx) {
  const projectDir = ctx?.projectDir ? resolve(ctx.projectDir) : null, start = projectDir ? resolve(projectDir, ctx.cwd || projectDir) : null;
  const home = homedir(), p = readShell(command, { home, cwd: start, powershell: ctx?.powershell });
  if (!p.sure || !p.commands.length) return false;
  if (projectDir && !inFolder(projectDir, start)) return false;                       // started outside the project
  const at = new Set(projectDir ? [start] : []);
  const inside = (path) => [...at].every((from) => inFolder(projectDir, resolve(from, tilde(path, home))));
  return p.commands.every((all) => {
    const { settings, words } = split(all);
    if (settings.some((x) => x.vars || !SAFE_ENV.has(x.text.slice(0, x.text.indexOf("="))))) return false;
    const [program, ...rest] = words;
    if (!program || program.vars || program.glob && program.text !== "[" || program.text.includes("/")) return false;   // a program by path, or not known
    const name = program.text.toLowerCase(), args = rest.map((x) => x.text);
    if (!READERS.has(name) || (!PRINTS.has(name) && rest.some((x) => x.vars))) return false;
    const paths = readsOnly(name, args);
    if (!paths) return false;
    if (!projectDir) return true;
    if (name === "cd") {
      const to = args[0] ?? home;
      if (to === "-" || rest[0]?.glob || !inside(to)) return false;
      for (const from of [...at]) at.add(resolve(from, to));
      return at.size <= MOST_FOLDERS;
    }
    return paths.every((a) => !/(^|[=,])(data|file|blob|https?):/i.test(a) && pieces(a).every(inside) && !(/[*?[]/.test(a) && a.includes("..")));
  });
}

/** How many folders a command's `cd`s may lead to before it is no longer followed: the hook has five seconds. */
const MOST_FOLDERS = 64;
/** A longer command is not read at all before approval: no plain read is this long, and reading it could outlast the hook. */
const LONGEST_READ = 10_000;

/** Programs that read the contents of every file under a folder, or copy them where they can be read. */
const SWEEPS = { grep: /^-[^-]*[rR]|recurs/, egrep: /^-[^-]*[rR]|recurs/, fgrep: /^-[^-]*[rR]|recurs/, zgrep: /^-[^-]*[rR]|recurs/, diff: /^-[^-]*r|recurs/, cp: /^-[^-]*[rRa]|recurs|archive/, git: /^--no-i/, rg: null, ag: null, ack: null, ugrep: null, tar: null, zip: null, rsync: null, ditto: null };
const SEARCHES = new Set(["grep", "egrep", "fgrep", "zgrep", "rg", "ag", "ack", "ugrep"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "eval"]);

/** A name against a wildcard (`[ab]` counts as any one character), in steps that cannot run away however many * it holds. */
function matches(glob, name) {
  const parts = glob.match(/\[[^\]]+\]|[^]/g) ?? [];
  let row = new Set([0]);
  for (const part of parts) {
    const next = new Set();
    for (const i of row) {
      if (part === "*") for (let j = i; j <= name.length; j++) next.add(j);
      else if (i < name.length && (part === "?" || part.length > 1 || part === name[i])) next.add(i + 1);
    }
    if (!next.size) return false;
    row = next;
  }
  return row.has(name.length);
}

/** Whether a path, which may hold wildcards, names this file or something in it ("in"), or a folder above it ("above"). */
function reaches(path, key) {
  const a = path.split("/").filter(Boolean), b = key.split("/").filter(Boolean);
  for (let i = 0; i < a.length && i < b.length; i++) {
    if (a[i] === "**") return "in";
    if (b[i].startsWith(".") && !a[i].startsWith(".")) return null;                   // a wildcard does not match a hidden name
    if (!matches(a[i].toLowerCase(), b[i].toLowerCase())) return null;
  }
  return a.length >= b.length ? "in" : "above";
}

/**
 * Whether a shell command reaches the files that hold agent keys without naming them: through a wildcard
 * (`cat ~/.opt*`), or by searching or copying a folder they are in (`grep -r osa_live_ ~`). Like namesProtected it reads
 * the command's text: before approval that is all that can run, after it a script can still get past.
 */
export function commandReadsKeys(command, cwd, projectDir, { home = HOME, userHome = homedir(), powershell = false, nested = 0 } = {}) {
  const start = resolve(projectDir, cwd || projectDir), at = new Set([start]);
  const keys = [home, join(userHome, ".claude.json")];
  for (const all of readShell(command, { home: userHome, cwd: start, powershell }).commands) {
    const parts = split(all), words = parts.words.map((x) => x.text), fed = parts.inputs.map((x) => x.text);
    const name = basename(words[0] ?? "").toLowerCase(), args = words.slice(1);
    if (nested < 3 && (words.some((x) => SHELLS.has(basename(x))) || words.some((x) => x.includes("$(") || x.includes("`")))
      && words.some((x) => /\s/.test(x) && commandReadsKeys(x.replace(/\$\(|`/g, ";"), cwd, projectDir, { home, userHome, powershell, nested: nested + 1 }))) return true;
    if (name === "cd") {
      const next = [...at].map((from) => resolve(from, tilde(args[0] ?? userHome, userHome)));
      if (at.size > MOST_FOLDERS) at.clear();      // too many to follow: only where it would be now
      for (const x of next.slice(-MOST_FOLDERS)) at.add(x);
      continue;
    }
    const sweeps = Object.hasOwn(SWEEPS, name) && (!SWEEPS[name] || args.some((a) => SWEEPS[name].test(a)));
    let skip = SEARCHES.has(name) && !args.some((a) => /^-[^-]*[ef]|^--(r|f)/.test(a) && !/^--recurs/.test(a));   // the first word is what it looks for
    const paths = args.filter((a) => a.startsWith("-") || !skip || (skip = false)).concat(fed).flatMap(pieces);
    for (const from of at) for (const path of sweeps && (name === "git" || SEARCHES.has(name)) ? [...paths, "."] : paths) for (const key of keys) {
      const r = reaches(resolve(from, tilde(path, userHome)), key);
      if (r === "in" || (r === "above" && sweeps)) return true;
    }
  }
  return false;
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
export const REVOKED_REASON = "Optiseed: a person revoked this agent, so it may not change anything here. Stop work and tell the person. " +
  "To carry on in this folder, a person connects another agent, or turns the hook off with: node ~/.optiseed/hook.mjs remove";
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
  const inside = (a, k) => { const r = relative(k.toLowerCase(), a.toLowerCase());   // on a Mac, /users is /Users
    return r === "" || (!r.startsWith("..") && !isAbsolute(r)); };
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
  const stop = (reason) => decide("deny", state?.revoked ? REVOKED_REASON : reason);
  if (command && state && !open.length && String(input?.tool_input?.command ?? "").length > LONGEST_READ) return { step: { tool, target: programsOf(input.tool_input.command), decision: "stopped", at, action: null }, output: stop(COMMAND_STOP_REASON) };
  if (command && namesProtected(input?.tool_input?.command)) return { step: { tool, target: programsOf(input?.tool_input?.command), decision: "stopped", at, action: null }, output: decide("deny", COMMAND_PROTECTED_REASON) };
  if (command && commandReadsKeys(input?.tool_input?.command, input?.cwd, projectDir, { home, powershell: tool === "PowerShell" })) return { step: { tool, target: programsOf(input?.tool_input?.command), decision: "stopped", at, action: null }, output: decide("deny", READ_PROTECTED_REASON) };
  if (command && reviewsPullRequest(input?.tool_input?.command)) return { step: { tool, target: programsOf(input?.tool_input?.command), decision: "stopped", at, action: null }, output: decide("deny", REVIEW_REASON) };
  if (command && waitsForReview(open) && mergesWork(input?.tool_input?.command, { cwd: input?.cwd, projectDir })) return { step: { tool, target: programsOf(input?.tool_input?.command), decision: "stopped", at, action: null }, output: decide("deny", MERGE_REASON) };
  if (command) {
    const programs = programsOf(input?.tool_input?.command);
    if (!state || open.length || isReadOnly(input?.tool_input?.command, { cwd: input?.cwd, projectDir, powershell: tool === "PowerShell" })) return { step: { tool, target: programs, decision: "prompt", at, action: open[0]?.id ?? null }, output: null };
    return { step: { tool, target: programs, decision: "stopped", at, action: null }, output: stop(COMMAND_STOP_REASON) };
  }
  const target = targetOf(tool, input?.tool_input, input?.cwd, projectDir);
  if (isProtected(tool, input?.tool_input, input?.cwd, projectDir, home)) return { step: { tool, target, decision: "stopped", at, action: null }, output: decide("deny", PROTECTED_REASON) };
  if (!state) return { step: { tool, target, decision: "prompt", at, action: null }, output: null };
  if (target === OUTSIDE) {
    if (open.length || freeOutside(tool, input?.tool_input, input?.cwd, projectDir)) return { step: { tool, target, decision: "prompt", at, action: null }, output: null };
    return { step: { tool, target, decision: "stopped", at, action: null }, output: stop(OUTSIDE_STOP_REASON) };
  }
  const covering = target ? open.find((o) => inScope(target, o.scope)) : undefined;
  if (covering) return { step: { tool, target, decision: "go", at, action: covering.id }, output: decide("allow", `Optiseed: inside the ${covering.unreviewed ? "plan" : "approved action"} "${covering.title}"`) };
  if (open.length) return { step: { tool, target, decision: "stopped", at, action: null }, output: decide("deny", scopeReason(target, open)) };
  return { step: { tool, target, decision: "stopped", at, action: null }, output: stop(STOP_REASON) };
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
const missedFile = (id) => join(HOME, `missed-${id}`);   // when the server last could not be reached before a change
const SEND_EVERY = 10_000;
const ageOf = (p) => { try { return Date.now() - statSync(p).mtimeMs; } catch { return Infinity; } };

async function fetchState(setup, ms) {
  const res = await fetch(`${setup.server}/api/hook`, { headers: { Authorization: `Bearer ${setup.key}`, "X-Optiseed-Hook": String(HOOK_VERSION) }, signal: AbortSignal.timeout(ms) });
  // Only Optiseed saying so ends an agent's work: any other refusal or failure leaves the last copy standing.
  const revoked = res.status === 401 && (await res.json().catch(() => null))?.revoked === true;
  if (!res.ok && !revoked) throw new Error(`${res.status}`);
  const state = revoked ? { v: HOOK_VERSION, open: [], refresh_seconds: 60, revoked: true } : await res.json();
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

// ---------------------------------------------------------------------------------------------------------------------
// After a command. A script can write anywhere, so what it will change cannot be told from its words. Git's view of the
// project is noted before the command runs and compared after it: a file no open action covers is named to the agent,
// which is told to put it back, and is kept on the action. Files git ignores, and those outside the project, are not seen.

const git = (cwd, args, timeout) => {
  const env = { ...process.env };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[k];
  const r = spawnSync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], { cwd, env, encoding: "utf8", timeout, maxBuffer: 8_000_000, stdio: ["ignore", "pipe", "ignore"] });
  return r.error || r.status !== 0 ? null : r.stdout;
};
const MOST_HASHED = 300;
/** What a file holds now, as a short mark: two marks differ when the file does. */
function markOf(path, hash) {
  try {
    const s = lstatSync(path);
    if (s.isSymbolicLink()) return `link:${readlinkSync(path)}`;
    if (!s.isFile()) return "folder";
    return hash && s.size <= 1_000_000 ? createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 24) : `${s.size}:${s.mtimeMs}`;
  } catch { return "gone"; }
}
/** The project's unsaved changes, file by file, and the commits its branches are on. Null when git cannot say, quickly. */
export function snapshot(projectDir) {
  const root = git(projectDir, ["rev-parse", "--show-toplevel"], 400)?.replace(/\n$/, "");
  const status = root && git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"], 1200);
  if (typeof status !== "string") return null;
  const files = {};
  status.split("\0").filter(Boolean).forEach((l, i) => { const p = l.slice(3); files[p] = markOf(join(root, p), i < MOST_HASHED); });
  const heads = (git(root, ["for-each-ref", "--format=%(objectname)", "--count=500", "refs/heads"], 400) ?? "").split("\n").filter(Boolean);
  const head = git(root, ["rev-parse", "--verify", "-q", "HEAD"], 400)?.trim() ?? null;
  return { root, files, head, heads: [...new Set([...heads, ...(head ? [head] : [])])] };
}
/** The files a command changed or committed between two snapshots, each with how it stood before: clean, unsaved or new. */
export function changedBetween(before, after) {
  if (!before || !after || before.root !== after.root) return [];
  const out = new Map();
  for (const [p, mark] of Object.entries(after.files)) if (before.files[p] !== mark) out.set(p, p in before.files ? "unsaved" : "clean");
  if (after.head && after.head !== before.head) {
    // Only commits made here: not those pulled, nor those of a branch that was switched to.
    const log = git(after.root, ["log", "--no-merges", "--name-only", "--no-renames", "--format=", "-z", "--max-count=50", after.head, "--not", ...before.heads, "--remotes"], 800) ?? "";
    for (const p of log.split("\0").map((x) => x.replace(/^\n+/, "")).filter(Boolean)) out.set(p, "committed");
  }
  return [...out].map(([path, was]) => ({ path, was }));
}
/** Those no open action's scope covers, by their path in the project (the scope's paths), or OUTSIDE it. */
export function strayedFrom(changed, open, root, projectDir) {
  return changed.map(({ path, was }) => {
    const rel = relative(projectDir, join(root, path));
    return { path, was, target: rel === "" || rel.startsWith("..") || isAbsolute(rel) ? OUTSIDE : rel.split("\\").join("/") };
  }).filter((f) => f.target === OUTSIDE || !open.some((o) => inScope(f.target, o.scope)));
}
const MOST_NAMED = 10;
/** What the agent is told. A file that held unsaved work before the command is never to be restored from git: that work is somebody's. */
export function strayedReason(strayed) {
  const names = (was) => strayed.filter((f) => f.was === was).map((f) => JSON.stringify(f.path.slice(0, 150)));
  const list = (n) => n.slice(0, MOST_NAMED).join(", ") + (n.length > MOST_NAMED ? ` and ${n.length - MOST_NAMED} more` : "");
  const clean = names("clean"), unsaved = names("unsaved"), committed = names("committed");
  return ["Optiseed: files changed while your command ran that no approved action covers. Before anything else, put back what your command did.",
    clean.length ? `Changed or new: ${list(clean)}. Restore each from git, or delete it if your command created it.` : "",
    unsaved.length ? `Already had unsaved changes before your command: ${list(unsaved)}. Do NOT restore these from git: that would lose somebody's work. Undo only what your command changed; if you cannot, stop and tell the person.` : "",
    committed.length ? `Committed: ${list(committed)}. Take them out of your commit without losing unsaved work.` : "",
    "If something else changed them, leave them and tell the person. If the work needs them, propose an action whose scope names them.",
  ].filter(Boolean).join(" ");
}
/** Programs that cannot change the project once isReadOnly has passed the command. Test runners are not among them: a test can write anywhere. */
const PLAIN = new Set("ls cat head tail grep rg egrep fgrep wc pwd echo cd git gh sort uniq cut find file stat which date tree diff printf true test sed jq du".split(" "));
function onlyReads(command) {
  const names = programsOf(command)?.split(", ") ?? [];
  return names.length > 0 && names.length < 5 && names.every((n) => PLAIN.has(n));   // five is where programsOf stops counting
}
/** One command's snapshot, found again after it by its session and its words. */
const beforeFile = (id, input) => join(HOME, `before-${id}-${createHash("sha256").update(`${input.session_id ?? ""}\0${input.tool_input?.command ?? ""}`).digest("hex").slice(0, 16)}.json`);
const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };

function noteBefore(input, id, open, projectDir) {
  try {
    for (const f of readdirSync(HOME)) if (f.startsWith("before-") && ageOf(join(HOME, f)) > 86_400_000) rmSync(join(HOME, f), { force: true });   // a command that never ran
    const seen = snapshot(projectDir);
    if (seen) writePrivate(beforeFile(id, input), JSON.stringify({ ...seen, open: open.map((o) => ({ id: o.id, scope: o.scope })) }));
  } catch { /* the GitHub check still compares the files */ }
}

function afterCommand(input, projectDir, setup, id) {
  if (!COMMAND_TOOLS.has(String(input.tool_name ?? ""))) return;
  const file = beforeFile(id, input), before = readJson(file);
  if (!before) return;
  rmSync(file, { force: true });
  const strayed = strayedFrom(changedBetween(before, snapshot(projectDir)), before.open ?? [], before.root, real(projectDir));
  if (!strayed.length) return;
  const at = new Date().toISOString(), tool = String(input.tool_name), event = input.hook_event_name;
  try { appendFileSync(queueFile(id), strayed.slice(0, 20).map((f) => JSON.stringify({ tool, target: f.target, decision: "strayed", at, action: before.open?.[0]?.id ?? null })).join("\n") + "\n", { mode: 0o600 }); } catch { /* reporting is best effort */ }
  const reason = strayedReason(strayed);
  process.stdout.write(JSON.stringify(event === "PostToolUse" ? { decision: "block", reason } : { hookSpecificOutput: { hookEventName: event, additionalContext: reason } }));
  syncInBackground(setup);
}

async function onToolUse() {
  let input;
  try { input = JSON.parse(readFileSync(0, "utf8")); } catch { return; }
  const projectDir = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
  const setup = setupFor(projectDir);
  if (!setup) return;                                          // not set up for this project: stay out of the way
  const id = idOf(setup.key);
  if (AFTER.includes(input.hook_event_name)) return afterCommand(input, projectDir, setup, id);
  let state = readJson(stateFile(id));
  const every = (Number(state?.refresh_seconds) || 60) * 1000;
  let stale = !state || Date.now() - (state.fetched_at || 0) >= every;
  const tool = String(input.tool_name ?? "");
  const target = EDIT_TOOLS.has(tool) ? targetOf(tool, input.tool_input, input.cwd, projectDir) : null;
  const command = COMMAND_TOOLS.has(tool) ? input.tool_input?.command : null;
  const readOnly = command != null && isReadOnly(command, { cwd: input.cwd, projectDir, powershell: tool === "PowerShell" });
  // Before a change on an old copy, get a new one: a person may have withdrawn the action or paused the agents while the
  // agent sat still. It waits at most two seconds. When the server cannot be reached the old copy stands, its expiry
  // included, and the wait is not repeated until the next refresh is due.
  let asked = false;   // one wait per call: two could outlast the time Claude Code gives a hook
  if (stale && (EDIT_TOOLS.has(tool) || (command != null && !readOnly)) && ageOf(missedFile(id)) >= every) {
    asked = true;
    try { state = await fetchState(setup, 2000); stale = false; }
    catch { try { writeFileSync(missedFile(id), "", { mode: 0o600 }); } catch { /* it only waits again */ } }
  }
  // Before stopping an edit, look once more: the agent may have just been approved.
  const wouldStopEdit = target && !isProtected(tool, input.tool_input, input.cwd, projectDir) && (target === OUTSIDE
    ? state && !openActions(state).length && !freeOutside(tool, input.tool_input, input.cwd, projectDir)
    : !openActions(state).some((o) => inScope(target, o.scope)));
  const wouldStopCommand = command != null && state && !namesProtected(command) && !openActions(state).length && !readOnly;
  const wouldStopMerge = command != null && waitsForReview(openActions(state)) && mergesWork(command, { cwd: input.cwd, projectDir });
  if (!asked && (wouldStopEdit || wouldStopCommand || wouldStopMerge)) {
    state = await fetchState(setup, 2000).catch(() => state);
  }
  const r = decideStep(input, state, projectDir);
  if (!r) return;
  try { mkdirSync(HOME, { recursive: true, mode: 0o700 }); appendFileSync(queueFile(id), JSON.stringify(r.step) + "\n", { mode: 0o600 }); } catch { /* reporting is best effort */ }
  if (r.output) process.stdout.write(JSON.stringify(r.output));
  if (command != null && !(readOnly && onlyReads(command)) && !r.output && openActions(state).length) noteBefore(input, id, openActions(state), projectDir);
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
  try { state = await fetchState({ key, server }, 8000); if (state.revoked) throw new Error("401"); } catch (e) {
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
  for (const [event, matcher] of [["PreToolUse", MATCHER], ...AFTER.map((e) => [e, AFTER_MATCHER])]) {
    settings.hooks[event] = (settings.hooks[event] ?? []).filter((g) => !(g.hooks ?? []).some(isOurs));
    settings.hooks[event].push({ matcher, hooks: [{ type: "command", command: `"${nodePath()}" "${installed}"`, timeout: 5 }] });
  }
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
  if (settings?.hooks) {
    for (const event of ["PreToolUse", ...AFTER]) {
      if (!Array.isArray(settings.hooks[event])) continue;
      settings.hooks[event] = settings.hooks[event].filter((g) => !(g.hooks ?? []).some(isOurs));
      if (!settings.hooks[event].length) delete settings.hooks[event];
    }
    if (!Object.keys(settings.hooks).length) delete settings.hooks;
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
  }
  const mcp = spawnSync("claude", ["mcp", "remove", "-s", "local", "optiseed"], { cwd: projectDir, stdio: "ignore", timeout: 30_000 });
  console.log(had ? `The hook is off for ${projectDir}.` : `The hook was not set up for ${projectDir}.`);
  if (!mcp.error && mcp.status === 0) console.log("Optiseed's MCP tools are disconnected for this folder.");
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(SELF)) {
  const [cmd, a, b] = process.argv.slice(2);
  const run = cmd === "init" ? init(a, b === "--server" ? process.argv[5] : undefined) : cmd === "remove" ? remove() : cmd === "--sync" ? sync() : onToolUse();
  Promise.resolve(run).catch(() => {}).finally(() => { if (cmd !== "init") process.exitCode = 0; });
}
