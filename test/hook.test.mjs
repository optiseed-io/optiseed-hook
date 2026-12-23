import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { homedir, tmpdir } from "node:os";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connectMcp, mcpEntry, freeOutside, OUTSIDE_STOP_REASON, safeServer, COMMAND_PROTECTED_REASON, REVOKED_REASON, COMMAND_STOP_REASON, decideStep, isReadOnly, READ_PROTECTED_REASON, readsKeys, globToRegex, inScope, MATCHER, namesProtected, openActions, PROTECTED_REASON, programsOf, REVIEW_REASON, reviewsPullRequest, STOP_REASON, targetOf, readShell, commandReadsKeys, gitAt, MERGE_REASON, mergesWork } from "../optiseed-hook.mjs";

// What the hook decides, offline: edits need an approved action; inside its scope they go ahead without a prompt;
// the hook's own files are never the agent's to change; anything it cannot judge is left to Claude Code's prompts.
const OPEN_HOURS = 24;
const NOW = Date.parse("2026-12-09T12:00:00Z");
const PROJECT = "/work/app";
const HOME = "/home/dev/.optiseed";
const login = { id: "11111111-1111-4111-8111-111111111111", kind: "bug_fix", title: "Fix the login loop", decided_at: "2026-12-09T10:00:00Z", scope: ["src/**"] };
const fresh = { v: 1, agent: "Builder", open: [login], open_hours: OPEN_HOURS, refresh_seconds: 60 };
const none = { ...fresh, open: [] };
const edit = (file, tool = "Edit") => ({ tool_name: tool, cwd: PROJECT, tool_input: tool === "NotebookEdit" ? { notebook_path: file } : { file_path: file } });
const bash = (command) => ({ tool_name: "Bash", cwd: PROJECT, tool_input: { command } });
const reason = (r) => r?.output?.hookSpecificOutput?.permissionDecisionReason;

describe("what the hook decides", () => {
  test("an edit no approved action covers is stopped, and the agent is told to propose it", () => {
    const r = decideStep(edit("src/a.ts"), none, PROJECT, NOW, HOME);
    assert.equal(r.step.decision, "stopped");
    assert.deepEqual(r.output.hookSpecificOutput, { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: STOP_REASON });
    assert.match(STOP_REASON, /propose_action/);
  });
  test("an edit inside an approved action goes ahead without a prompt, on that action", () => {
    const r = decideStep(edit("/work/app/src/a.ts", "Write"), fresh, PROJECT, NOW);
    assert.equal(r.step.decision, "go");
    assert.equal(r.step.action, login.id);
    assert.equal(r.step.target, "src/a.ts");
    assert.equal(r.output.hookSpecificOutput.permissionDecision, "allow");
  });
  test("an approved action stops covering edits after 24 hours", () => {
    assert.equal(openActions(fresh, NOW).length, 1);
    assert.equal(openActions(fresh, Date.parse(login.decided_at) + (OPEN_HOURS + 1) * 3_600_000).length, 0);
  });
  test("an approved action with an end of its own stops then, sooner or later than 24 hours", () => {
    const hours = (n) => Date.parse(login.decided_at) + n * 3_600_000, until = (n) => ({ ...fresh, open: [{ ...login, expires_at: new Date(hours(n)).toISOString() }] });
    assert.equal(openActions(until(4), hours(3)).length, 1);
    assert.equal(openActions(until(4), hours(5)).length, 0);
    assert.equal(openActions(until(72), hours(71)).length, 1);
    assert.equal(openActions(until(72), hours(73)).length, 0);
    assert.equal(openActions({ ...fresh, open: [{ ...login, expires_at: "soon" }] }, hours(25)).length, 0);   // unreadable: the 24 hours
  });
  test("commands are left to Claude Code's own prompts, and only the programs are kept", () => {
    const r = decideStep(bash("API_KEY=secret123 curl -H 'Authorization: Bearer x' https://x && npm test"), fresh, PROJECT, NOW);
    assert.equal(r.output, null);
    assert.equal(r.step.decision, "prompt");
    assert.equal(r.step.target, "curl, npm");
    assert.doesNotMatch(JSON.stringify(r.step), /secret123|Bearer/);
  });
  test("with no local copy yet, or an edit outside the project once an action is approved, it stays out of the way", () => {
    const a = decideStep(edit("src/a.ts"), null, PROJECT, NOW);
    assert.equal(a.output, null); assert.equal(a.step.decision, "prompt");
    const b = decideStep(edit("/etc/hosts"), fresh, PROJECT, NOW);
    assert.equal(b.output, null); assert.equal(b.step.target, "(outside the project)");
    assert.equal(targetOf("Edit", { file_path: "../other/x.ts" }, PROJECT, PROJECT), "(outside the project)");
  });
  test("tools that only read are not its business", () => {
    for (const t of ["Read", "Grep", "Glob", "WebFetch", "mcp__optiseed__propose_action"]) assert.equal(decideStep({ tool_name: t, tool_input: {} }, none, PROJECT, NOW), null);
    for (const t of ["Edit", "Write", "NotebookEdit", "Bash"]) assert.ok(MATCHER.split("|").includes(t));
  });
  test("notebooks are edits too", () => {
    assert.equal(decideStep(edit("nb/x.ipynb", "NotebookEdit"), none, PROJECT, NOW).step.decision, "stopped");
  });
  test("a command's programs: each part's first word, no settings, at most five", () => {
    assert.equal(programsOf("cd src && FOO=1 npx vitest run | tee log; ./scripts/deploy.sh"), "cd, npx, tee, deploy.sh");
    assert.equal(programsOf(""), null);
  });
});

describe("an action opens only the files it named", () => {
  const two = { ...fresh, open: [{ ...login, scope: ["src/auth/**"] }, { ...login, id: "22222222-2222-4222-8222-222222222222", title: "Bump zod", scope: ["package.json", "package-lock.json"] }] };
  test("an edit inside a scope goes ahead on the action that named it", () => {
    assert.equal(decideStep(edit("src/auth/session.ts"), two, PROJECT, NOW, HOME).step.action, login.id);
    assert.equal(decideStep(edit("package.json", "Write"), two, PROJECT, NOW, HOME).step.action, "22222222-2222-4222-8222-222222222222");
  });
  test("an edit outside every scope is stopped, and the agent is told what its scopes are", () => {
    const r = decideStep(edit("src/billing/charge.ts"), two, PROJECT, NOW, HOME);
    assert.equal(r.step.decision, "stopped");
    assert.match(reason(r), /outside the scope.*src\/auth\/\*\*.*propose a new action/);
  });
  test("an action with no files, or from before scopes, opens nothing", () => {
    assert.equal(decideStep(edit("src/a.ts"), { ...fresh, open: [{ ...login, scope: [] }] }, PROJECT, NOW, HOME).step.decision, "stopped");
    assert.equal(decideStep(edit("src/a.ts"), { ...fresh, open: [{ ...login, scope: null }] }, PROJECT, NOW, HOME).step.decision, "stopped");
  });
  test("the hook's own files and Claude Code's settings are never the agent's to change", () => {
    const wide = { ...fresh, open: [{ ...login, scope: ["**"] }] };
    for (const f of [".claude/settings.local.json", ".claude/settings.json", `${HOME}/hook.mjs`, `${HOME}/projects.json`]) {
      const r = decideStep(edit(f), wide, PROJECT, NOW, HOME);
      assert.equal(r.output.hookSpecificOutput.permissionDecision, "deny", f);
      assert.equal(reason(r), PROTECTED_REASON, f);
    }
    assert.equal(decideStep(edit(".claude/commands/x.md"), wide, PROJECT, NOW, HOME).step.decision, "go");
  });
  test("patterns: * stays in a folder, ** crosses folders, a folder covers what is inside it", () => {
    for (const [p, t] of [["src/auth/**", "src/auth/a/b.ts"], ["src/auth", "src/auth/x.ts"], ["src/*.ts", "src/a.ts"], ["**/*.md", "a.md"], ["src/**/x.ts", "src/x.ts"]]) assert.ok(globToRegex(p).test(t), `${p} ~ ${t}`);
    for (const [p, t] of [["src/auth/**", "src/authx/a.ts"], ["src/*.ts", "src/a/b.ts"], ["package.json", "package.json.bak"], ["src/**/x.ts", "src/ax.ts"]]) assert.ok(!globToRegex(p).test(t), `${p} !~ ${t}`);
    assert.equal(inScope("a.ts", null), false);
  });
});

describe("the hook cannot be turned off from the shell", () => {
  test("commands that name the hook's files or Claude Code's settings are refused", () => {
    for (const c of ["rm .claude/settings.local.json", "rm -rf .claude", "mv ~/.claude/settings.json /tmp/x", "cat ~/.optiseed/projects.json", "echo '{}' > .claude\\settings.json", "claude config set disableAllHooks true", "cd x && rm -r ./.claude"]) assert.equal(namesProtected(c), true, c);
    for (const c of ["npm test", "git status", "ls src/claude", "grep -r claude docs", "cat .claudeignore-not"]) assert.equal(namesProtected(c), false, c);
  });
  test("such a command is stopped with the reason, whatever the state", () => {
    const d = decideStep({ tool_name: "Bash", tool_input: { command: "rm .claude/settings.local.json" }, cwd: "/p" }, null, "/p");
    assert.equal(d.step.decision, "stopped");
    assert.equal(reason(d), COMMAND_PROTECTED_REASON);
    assert.equal(decideStep({ tool_name: "Bash", tool_input: { command: "npm test" }, cwd: "/p" }, null, "/p").output, null);
  });
});

describe("an agent never reviews a pull request", () => {
  test("reviews and approvals are recognised, however they are sent", () => {
    for (const c of ["gh pr review 12 --approve", "gh pr review --request-changes -b no", "gh -R acme/app pr review 3 --comment -b ok", "cd app && gh pr review 7 -a",
      "/opt/homebrew/bin/gh pr review 1 --approve", "gh api repos/acme/app/pulls/12/reviews -f event=APPROVE", "gh api -X POST repos/acme/app/pulls/12/reviews",
      "gh api --method PUT repos/acme/app/pulls/12/reviews/9/events -f event=APPROVE", "curl -XPOST https://api.github.com/repos/acme/app/pulls/12/reviews -d '{\"event\":\"APPROVE\"}'",
      "gh api graphql -f query='mutation { addPullRequestReview(input: {pullRequestId: \"x\", event: APPROVE}) { clientMutationId } }'"]) assert.equal(reviewsPullRequest(c), true, c);
    for (const c of ["gh pr view 12", "gh pr list", "gh pr checks 12", "gh api repos/acme/app/pulls/12/reviews", "gh pr create --title x --body y", "git log --grep review", "npm run review"])
      assert.equal(reviewsPullRequest(c), false, c);
  });
  test("such a command is stopped at every level, before and after approval", () => {
    for (const state of [null, none, fresh]) {
      const d = decideStep(bash("gh pr review 12 --approve"), state, PROJECT, NOW, HOME);
      assert.equal(d.step.decision, "stopped");
      assert.equal(reason(d), REVIEW_REASON);
    }
    assert.equal(decideStep(bash("gh pr view 12"), fresh, PROJECT, NOW, HOME).output, null);
  });
});

describe("work nobody has reviewed is not merged by the agent", () => {
  const on = (branch, main = "main") => ({ repo: () => ({ branch, main }) });
  const early = { ...fresh, open: [{ ...login, unreviewed: true }] };
  test("merges are recognised, however they are sent", () => {
    for (const c of ["gh pr merge 12", "gh pr merge --squash --admin", "gh -R acme/app pr merge 3 --auto", "npm test && gh pr \"merge\" 7", "gh api -X PUT repos/acme/app/pulls/12/merge",
      "gh api repos/acme/app/merges -f base=main -f head=fix", "curl -X PUT https://api.github.com/repos/acme/app/pulls/12/merge", "gh api -X PATCH repos/acme/app/git/refs/heads/main -f sha=abc",
      "gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: \"x\"}) { clientMutationId } }'", "bash -c 'gh pr merge 12'"]) assert.equal(mergesWork(c, on("fix")), true, c);
    for (const c of ["gh pr create --fill", "gh pr view 12", "gh api repos/acme/app/pulls/12/merge", "git merge main", "git log --merges", "npm run merge"]) assert.equal(mergesWork(c, on("fix")), false, c);
  });
  test("a push counts when it reaches the main branch, or might", () => {
    for (const c of ["git push origin main", "git push origin HEAD:main", "git push origin +fix:refs/heads/master", "git push --all", "git push --mirror origin", "git push origin \"$B\"", "git -C . push origin main",
      "git checkout main && git push", "git switch main; git push origin HEAD", "bash -c 'git push origin main'"]) assert.equal(mergesWork(c, on("fix")), true, c);
    for (const c of ["git push", "git push -u origin fix", "git push origin HEAD", "git push origin main:fix", "git push --dry-run origin main", "git fetch origin main", "git commit -m 'push to main'"]) assert.equal(mergesWork(c, on("fix")), false, c);
    for (const c of ["git push", "git push origin", "git push origin HEAD"]) for (const b of ["main", null]) assert.equal(mergesWork(c, on(b)), true, `${c} on ${b}`);
    assert.equal(mergesWork("git checkout -b fix && git push -u origin HEAD", on("main")), false);
    assert.equal(mergesWork("git push origin trunk", on("fix", "trunk")), true);
    assert.equal(mergesWork("git push origin trunk", on("fix")), false);
  });
  test("stopped only while the agent has work nobody reviewed", () => {
    for (const c of ["gh pr merge 12", "git push origin main"]) {
      const d = decideStep(bash(c), early, PROJECT, NOW, HOME);
      assert.equal(d.step.decision, "stopped");
      assert.equal(reason(d), MERGE_REASON);
      assert.equal(decideStep(bash(c), fresh, PROJECT, NOW, HOME).output, null);
      assert.equal(reason(decideStep(bash(c), none, PROJECT, NOW, HOME)), COMMAND_STOP_REASON);
    }
    assert.equal(reason(decideStep(bash("gh pr merge 12"), { ...early, open: [login, { ...login, id: "x", unreviewed: true }] }, PROJECT, NOW, HOME)), MERGE_REASON);
    assert.equal(decideStep(bash("git push -u origin fix"), early, PROJECT, NOW, HOME).output, null);
  });
  test("its edits still go ahead inside the plan, and only there", () => {
    const d = decideStep(edit("src/a.ts"), early, PROJECT, NOW, HOME);
    assert.equal(d.step.decision, "go");
    assert.match(reason(d), /inside the plan "Fix the login loop"/);
    assert.equal(decideStep(edit("docs/a.md"), early, PROJECT, NOW, HOME).step.decision, "stopped");
  });
  test("the branch is read from the repository, a worktree's too", () => {
    const dir = mkdtempSync(join(tmpdir(), "optiseed-git-")), put = (p, t) => { mkdirSync(join(dir, p, ".."), { recursive: true }); writeFileSync(join(dir, p), t); };
    put("app/.git/HEAD", "ref: refs/heads/feat/x\n"); put("app/.git/refs/remotes/origin/HEAD", "ref: refs/remotes/origin/trunk\n"); put("app/src/a.ts", "");
    put("app/.git/worktrees/w/HEAD", "ref: refs/heads/w\n"); put("app/.git/worktrees/w/commondir", "../..\n"); put("w/.git", `gitdir: ${join(dir, "app/.git/worktrees/w")}\n`);
    put("loose/.git/HEAD", `${"a".repeat(40)}\n`);
    assert.deepEqual(gitAt(join(dir, "app/src")), { branch: "feat/x", main: "trunk" });
    assert.deepEqual(gitAt(join(dir, "w")), { branch: "w", main: "trunk" });
    assert.deepEqual(gitAt(join(dir, "loose")), { branch: null, main: null });
  });
});

describe("a command cannot change files before an action is approved", () => {
  const reads = ["ls -la", "cat notes.md", 'grep -rn "a > b" src', "git status", "git diff HEAD~1", "git log --oneline | head -5",
    "npm test", "npx vitest run", "npx tsc --noEmit", "cd src && ls", 'find . -name "*.ts"', "sed -n 1,20p a.ts", "echo hi 2>/dev/null", "CI=1 npm test"];
  const writes = ["printf goodbye > notes.md", "echo x >> a", "rm a", "mv a b", "sed -i s/a/b/ f", "find . -delete", "npm install",
    "git commit -m x", "git checkout -- .", "tee a", "cat <<EOF", "ls $(rm x)", "ls `rm x`", "./cat a", 'python3 -c "open(1)"',
    "git -c core.pager=sh log", "npx vitest -u", "sort -o out in", "git branch new", "xargs rm", 'sed -n "1w out" f', "node script.js",
    "PAGER=x git log", "npx eslint --fix .", "cat 'unclosed"];
  test("plainly read-only commands are told apart from everything else", () => {
    for (const c of reads) assert.equal(isReadOnly(c), true, c);
    for (const c of writes) assert.equal(isReadOnly(c), false, c);
  });
  test("with no approved action, a command that could write is stopped and the agent is told to propose", () => {
    const r = decideStep(bash("printf 'goodbye\\n' > notes.md"), none, PROJECT, NOW);
    assert.equal(r.step.decision, "stopped");
    assert.equal(r.step.target, "printf");
    assert.equal(r.output.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(reason(r), COMMAND_STOP_REASON);
    assert.match(COMMAND_STOP_REASON, /propose_action/);
  });
  test("with no approved action, read-only commands are left to Claude Code", () => {
    const r = decideStep(bash("git diff && npm test"), none, PROJECT, NOW);
    assert.equal(r.output, null);
    assert.equal(r.step.decision, "prompt");
  });
  test("once an action is approved, commands are left to Claude Code; with no copy yet the hook stays out of the way", () => {
    assert.equal(decideStep(bash("npm install"), fresh, PROJECT, NOW).output, null);
    assert.equal(decideStep(bash("npm install"), null, PROJECT, NOW).output, null);
  });
});

describe("an agent cannot read the files that hold agent keys", () => {
  const U = homedir();
  const read = (tool, tool_input) => ({ tool_name: tool, cwd: PROJECT, tool_input });
  test("reads and searches that reach ~/.optiseed or ~/.claude.json are stopped", () => {
    for (const [t, i] of [["Read", { file_path: `${HOME}/projects.json` }], ["Read", { file_path: "~/.claude.json" }], ["Read", { file_path: `${U}/.claude.json` }],
      ["Grep", { pattern: "osa_live_", path: U }], ["Grep", { pattern: "osa_live_", path: "/" }], ["Glob", { pattern: "*", path: HOME }], ["Glob", { pattern: ".optiseed/*", path: U }]]) {
      const r = decideStep(read(t, i), fresh, PROJECT, NOW, HOME);
      assert.equal(r.step.decision, "stopped", `${t} ${JSON.stringify(i)}`);
      assert.equal(reason(r), READ_PROTECTED_REASON);
    }
  });
  test("every other read is left alone and not reported, approved or not", () => {
    for (const [t, i] of [["Read", { file_path: "src/a.ts" }], ["Grep", { pattern: "login", path: "src" }], ["Grep", { pattern: "login" }], ["Glob", { pattern: "**/*.ts" }], ["Glob", { pattern: "*", path: U }]]) {
      assert.equal(decideStep(read(t, i), none, PROJECT, NOW, HOME), null, `${t} ${JSON.stringify(i)}`);
      assert.equal(readsKeys(t, i, PROJECT, PROJECT, HOME), false);
    }
  });
  test("a command or an edit that names ~/.claude.json is stopped too", () => {
    assert.equal(decideStep(bash("cat ~/.claude.json"), fresh, PROJECT, NOW).output.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(decideStep(edit(`${U}/.claude.json`, "Write"), fresh, PROJECT, NOW).output.hookSpecificOutput.permissionDecision, "deny");
  });
});

describe("set up connects Optiseed's MCP tools too", () => {
  test("the entry is Optiseed's MCP over HTTP with the agent's key", () => {
    assert.deepEqual(mcpEntry("osa_live_x", "https://app.optiseed.io/"), { type: "http", url: "https://app.optiseed.io/api/mcp", headers: { Authorization: "Bearer osa_live_x" } });
  });
  test("it replaces any earlier entry, in local scope, with the key on stdin and never on the command line", () => {
    const dir = mkdtempSync(join(tmpdir(), "optiseed-mcp-"));
    const log = join(dir, "log"), bin = join(dir, "claude");
    writeFileSync(bin, `#!/bin/sh\necho "ARGS $*" >> "${log}"\n[ "$3" = "add-json" ] || [ "$2" = "add-json" ] && { echo "IN $(cat)" >> "${log}"; }\nexit 0\n`);
    chmodSync(bin, 0o755);
    assert.equal(connectMcp("osa_live_secret", "https://app.optiseed.io", dir, bin), true);
    const lines = readFileSync(log, "utf8").trim().split("\n");
    assert.deepEqual(lines.slice(0, 2), ["ARGS mcp remove -s local optiseed", "ARGS mcp add-json -s local optiseed -"]);
    assert.ok(!lines.filter((l) => l.startsWith("ARGS")).some((l) => l.includes("osa_live_secret")));
    assert.deepEqual(JSON.parse(lines[2].slice(3)), mcpEntry("osa_live_secret", "https://app.optiseed.io"));
  });
  test("without Claude Code's command it says so instead of failing", () => {
    assert.equal(connectMcp("osa_live_x", "https://app.optiseed.io", tmpdir(), "/nonexistent/claude"), false);
  });
});

describe("before approval, nothing outside the project can be made to run", () => {
  const H = homedir();
  test("an edit outside the project is stopped, except in the temporary folder and Claude Code's notes", () => {
    for (const f of [join(H, ".gitconfig"), join(H, ".npmrc"), join(H, ".zshrc"), "/etc/hosts", "../other/x.js"]) {
      const r = decideStep(edit(f), none, PROJECT, NOW, HOME);
      assert.equal(r.step.decision, "stopped", f);
      assert.equal(reason(r), OUTSIDE_STOP_REASON);
    }
    for (const f of [join(tmpdir(), "scratch.md"), "/tmp/x.md", join(H, ".claude", "projects", "p", "memory", "a.md"), join(H, ".claude", "plans", "plan.md")]) {
      assert.equal(decideStep(edit(f), none, PROJECT, NOW, HOME).output, null, f);
      assert.equal(freeOutside("Write", { file_path: f }, PROJECT, PROJECT), true, f);
    }
    assert.equal(decideStep(edit(join(H, ".claude", "settings.local.json")), fresh, PROJECT, NOW, HOME).step.decision, "stopped");
  });
  test("a test runner or git pointed outside the project, or a cd out of it, is not read-only", () => {
    const ctx = { cwd: PROJECT, projectDir: PROJECT };
    for (const c of ["npm test", "npx vitest run src", "node --test test/a.test.mjs", "go test ./...", "cd src && npm test", "git log origin/main", "git diff HEAD~1", "python3 -m pytest tests"])
      assert.equal(isReadOnly(c, ctx), true, c);
    for (const c of ["node --test /tmp/x.mjs", "cd /tmp && npm test", "npx vitest --config=/tmp/v.js", "git -C /tmp/r log", "cd .. && git log",
      "cd && ls", "cd - && ls", "python3 -m pytest ../other", "npm --prefix ../evil test", "pytest ~/x_test.py"])
      assert.equal(isReadOnly(c, ctx), false, c);
    assert.equal(isReadOnly("npm test", { cwd: "/tmp", projectDir: PROJECT }), false);
    assert.equal(isReadOnly("cat /etc/hosts", ctx), true);   // reading elsewhere runs nothing
    assert.equal(decideStep(bash("node --test /tmp/x.mjs"), none, PROJECT, NOW).step.decision, "stopped");
  });
  test("GitHub's CLI may read pull requests, issues and runs, and nothing more", () => {
    for (const c of ["gh pr list", "gh pr view 1 --json state", "gh pr checks 1", "gh pr diff 1", "gh issue view 3", "gh run list -R a/b", "gh repo view"])
      assert.equal(isReadOnly(c, { cwd: PROJECT, projectDir: PROJECT }), true, c);
    for (const c of ["gh pr create", "gh pr merge 1", "gh pr checkout 1", "gh api repos/a/b", "gh issue close 3", "gh run rerun 1", "gh auth token", "gh"])
      assert.equal(isReadOnly(c), false, c);
  });
  test("options that make a reader run a program are not read-only", () => {
    for (const c of ["rg --pre ./x foo", "rg --pre=./x foo", "sort --compress-program=gzip a", "git grep -O foo", "git grep --open-files-in-pager foo",
      "git --git-dir=/tmp/x/.git log", "git --work-tree=/tmp log", "git log --textconv"])
      assert.equal(isReadOnly(c), false, c);
  });
});

describe("the key is never sent in the clear", () => {
  test("https, or http on this machine only", () => {
    for (const u of ["https://app.optiseed.io", "http://localhost:3000", "http://127.0.0.1:3001"]) assert.equal(safeServer(u), true, u);
    for (const u of ["http://app.optiseed.io", "http://evil.example", "ftp://x", "not a url", ""]) assert.equal(safeServer(u), false, u);
  });
});

describe("a command is judged as the shell will read it", () => {
  const ctx = { cwd: PROJECT, projectDir: PROJECT };
  const words = (c) => readShell(c, { home: "/h" }).commands.map((list) => list.map((w) => w.text));
  test("quotes, backslashes, ~ and $HOME are resolved; what is not plain is not sure", () => {
    assert.deepEqual(words(`find "-delete" -de\\lete '-x y' ~/a "$HOME/b" "~"`), [["find", "-delete", "-delete", "-x y", "/h/a", "/h/b", "~"]]);
    assert.deepEqual(words("a 'x;y' && b | c; d 2>&1 >/dev/null # e"), [["a", "x;y"], ["b"], ["c"], ["d"]]);
    for (const c of ["ls $(x)", "ls `x`", 'ls "$(x)"', "ls > a", "ls >& a", "cat <<E", "ls {a,b}", "ls 'a", "ls ${x:-y}", "f() { x; }", "ls *(e:x:)", "ls ''~", 'ls $"a"', "ls <(x)", "ls a"])
      assert.equal(readShell(c).sure, false, c);
  });
  test("quoting an option, a path or a folder does not hide it", () => {
    for (const c of ['find src "-delete"', "find src -de\\lete", 'sort a "-o" b', 'sed "-i" s/a/b/ f', 'node --test "/tmp/x.mjs"', "node --test $TMPDIR/x.mjs", "node --test {/tmp/x.mjs,}",
      'cd "/tmp/x" && npm test', "go test -exec touch ./...", "npx vitest -c/tmp/v.js", "npm test -- --globalSetup=/tmp/x.js", "node --test --test-reporter=data:text/javascript,1",
      "sort --files0-from=/tmp/list", "<test touch x", "git <status checkout .", "sed <1p 'w out'", "printf '%d' 'path[$(touch x)]'", "printf -v PATH /tmp/x && ls", "[ 'a[$(touch x)]' -eq 0 ]", "sort --outp=x a", "uniq a b", "npx tsc --noEmit false"])
      assert.equal(isReadOnly(c, ctx), false, c);
    for (const c of ["echo “ \"; touch x; \"”", "ls | sort { Remove-Item x }"]) assert.equal(isReadOnly(c, { ...ctx, powershell: true }), false, c);
  });
  test("ordinary reading, searching and testing still runs", () => {
    for (const c of ["git diff main...HEAD --stat", "git show HEAD:src/a.ts", `grep -n "it's" README.md`, "npx vitest run src/a.test.ts -t 'adds a user'", "npx tsc --noEmit -p tsconfig.json", "pytest -q tests/test_a.py::test_b",
      "go test ./... -run TestX -v", 'node --test "test/**/*.test.mjs"', "find . -name '*.md' -not -path './node_modules/*'", 'echo "---" && cat a.md', "cat a 2>/dev/null || echo none", "git ls-files | grep -E '\\.(ts|js)$'",
      "npx eslint . --ext .ts,.tsx --max-warnings 0", "sort a | uniq -c | sort -rn", "tr -d '\\n' < a", `cd ${PROJECT} && git status`, `git -C ${PROJECT} log -3`]) {
      assert.equal(isReadOnly(c, ctx), true, c);
      assert.equal(decideStep(bash(c), none, PROJECT, NOW).output, null, c);
    }
  });
  test("the key files are kept from a wildcard, a search of the folder above them, and another way of writing their name", () => {
    for (const c of ["grep -rh osa_live_ ~", "grep -R osa_live_ $HOME", "rg --hidden osa_live_ ~", "cat ~/.opt*/projects.json", "cat ~/.*/projects.json", "tail ~/.claude.jso?", "cat < ~/.opt*/projects.json", "diff -r ~ /tmp/x", "git grep --no-index osa_live_ ~",
      "git diff --no-index /tmp/x ~", "cd ~ && grep -r osa_live_ .", "cp -R ~ /tmp/x", `bash -c "grep -r osa_live_ ~"`, 'cat ~/.opti""seed/projects.json', "cat ~/.OPTISEED/projects.json"])
      for (const state of [none, fresh]) assert.equal(decideStep(bash(c), state, PROJECT, NOW).step.decision, "stopped", c);
    for (const c of ["ls ~", "grep -rn login src", "grep -r login .", "rg login", "cat ~/notes.md", "find . -name a", "cp -R src /tmp/x"]) assert.equal(commandReadsKeys(c, PROJECT, PROJECT), false, c);
    assert.equal(readsKeys("Grep", { pattern: "osa_live_", path: homedir().toUpperCase() }, PROJECT, PROJECT), true);
  });
  test("on a Mac .Claude is .claude, so its settings are protected however they are written", () => {
    const wide = { ...fresh, open: [{ ...login, scope: ["**"] }] };
    for (const f of [".Claude/settings.local.json", ".CLAUDE/Settings.json", "packages/a/.claude/settings.json"]) assert.equal(reason(decideStep(edit(f), wide, PROJECT, NOW, HOME)), PROTECTED_REASON, f);
  });
  test("quoting a word does not hide a review", () => {
    for (const c of ['gh pr "review" 5 --approve', "gh 'pr' review 5 -a", "gh pr re\\view 5 --approve"]) assert.equal(reason(decideStep(bash(c), fresh, PROJECT, NOW)), REVIEW_REASON, c);
    assert.equal(reviewsPullRequest('gh pr create --title "Add pr review notes" --body "gh pr list"'), false);
  });
  test("a command written to be slow to read is still judged well inside the hook's five seconds", () => {
    for (const c of [Array.from({ length: 40 }, (_, i) => `cd d${i}`).join(" && ") + " && npm test", "cat ~/." + "*".repeat(60) + "x/y", "cat " + "'a' ".repeat(20000), "npm test " + "a=b:".repeat(50000), "ls " + "gh -a ".repeat(30000), "ls " + "pulls/".repeat(30000)]) {
      const from = performance.now();
      decideStep(bash(c), none, PROJECT, NOW);
      assert.ok(performance.now() - from < 1500, c.slice(0, 30));
    }
    assert.equal(decideStep(bash("cat " + "a ".repeat(6000)), none, PROJECT, NOW).step.decision, "stopped");
    assert.equal(decideStep(bash("cat " + "a ".repeat(6000)), fresh, PROJECT, NOW).output, null);
  });
});

// The hook as Claude Code runs it: a process of its own, a copy on disk and a server, so what an old copy allows is
// tested for real. HOOK_FILE points these at another version of the hook.
const HOOK = process.env.HOOK_FILE || fileURLToPath(new URL("../optiseed-hook.mjs", import.meta.url));
describe("an old copy of the approvals", () => {
  const KEY = "test-key", ID = createHash("sha256").update(KEY).digest("hex").slice(0, 16);
  const open = [{ ...login, decided_at: new Date(Date.now() - 3_600_000).toISOString(), expires_at: new Date(Date.now() + 3_600_000).toISOString() }];
  const copy = (o = {}) => ({ v: 1, agent: "Builder", open_hours: 24, refresh_seconds: 60, open, ...o });
  /** One call. `age`: how old the copy is, in seconds (null: there is none). `says`: the server's answer (null: it never answers). */
  async function call(input, { age, says, status = 200, home = mkdtempSync(join(tmpdir(), "hook-")), had = copy() }) {
    let asked = 0;
    const server = createServer((req, res) => {
      if (req.method !== "GET") return void res.end("{}");
      asked++;
      if (says) { res.statusCode = status; res.end(JSON.stringify(says)); }
    });
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    if (age !== null) writeFileSync(join(home, `state-${ID}.json`), JSON.stringify({ ...had, fetched_at: Date.now() - age * 1000 }));
    writeFileSync(join(home, `sent-${ID}`), ""); writeFileSync(join(home, `sync-${ID}.lock`), "");   // no background sync: only this call is measured
    const from = performance.now();
    const out = await new Promise((ok) => {
      const p = spawn(process.execPath, [HOOK], { env: { ...process.env, OPTISEED_HOME: home, OPTISEED_KEY: KEY, OPTISEED_URL: `http://127.0.0.1:${server.address().port}`, CLAUDE_PROJECT_DIR: PROJECT } });
      let text = ""; p.stdout.on("data", (d) => { text += d; }); p.on("close", () => ok(text)); p.stdin.end(JSON.stringify(input));
    });
    const ms = performance.now() - from;
    server.closeAllConnections(); server.close();
    const said = out ? JSON.parse(out).hookSpecificOutput : null;
    return { did: said?.permissionDecision ?? "prompt", why: said?.permissionDecisionReason, asked, ms, home };
  }
  const withdrawn = copy({ open: [] });

  test("after a quiet spell, the first edit on a withdrawn action is stopped", async () => {
    for (const age of [61, 600, 86_400]) { const r = await call(edit("src/a.ts"), { age, says: withdrawn }); assert.deepEqual([r.did, r.asked], ["deny", 1], `${age} s old`); }
  });
  test("so is the first command that could change something; one that only reads does not wait", async () => {
    assert.deepEqual((({ did, asked }) => [did, asked])(await call(bash("npm run build"), { age: 600, says: withdrawn })), ["deny", 1]);
    assert.deepEqual((({ did, asked }) => [did, asked])(await call(bash("git status"), { age: 600, says: withdrawn })), ["prompt", 0]);
  });
  test("an edit still approved goes ahead, asking once when the copy is old and not at all when it is fresh", async () => {
    assert.deepEqual((({ did, asked }) => [did, asked])(await call(edit("src/a.ts"), { age: 600, says: copy() })), ["allow", 1]);
    assert.deepEqual((({ did, asked }) => [did, asked])(await call(edit("src/a.ts"), { age: 5, says: withdrawn })), ["allow", 0]);
  });
  test("an edit approved a moment ago goes ahead on a fresh copy that does not know it yet", async () => {
    assert.deepEqual((({ did, asked }) => [did, asked])(await call(edit("src/a.ts"), { age: 5, says: copy(), had: withdrawn })), ["allow", 1]);
  });
  test("with no copy at all, a withdrawn action is still stopped", async () => {
    assert.equal((await call(edit("src/a.ts"), { age: null, says: withdrawn })).did, "deny");
  });
  test("when the server does not answer, the last copy stands, after one short wait and not again at once", async () => {
    const first = await call(edit("src/a.ts"), { age: 600, says: null });
    assert.deepEqual([first.did, first.asked], ["allow", 1]); assert.ok(first.ms < 4000, `${first.ms} ms`);
    const next = await call(edit("src/a.ts"), { age: 600, says: null, home: first.home });
    assert.deepEqual([next.did, next.asked], ["allow", 0]);
    const over = await call(edit("src/a.ts"), { age: 600, says: null, had: copy({ open: [{ ...open[0], expires_at: new Date(Date.now() - 1000).toISOString() }] }) });
    assert.deepEqual([over.did, over.asked], ["deny", 1]); assert.ok(over.ms < 4000, `${over.ms} ms`);   // one wait, not two
  });
  test("a revoked agent is stopped, told why, and stays stopped when the server cannot be reached", async () => {
    const no = { error: "revoked", revoked: true };
    const r = await call(edit("src/a.ts"), { age: 600, says: no, status: 401 });
    assert.deepEqual([r.did, r.why, r.asked], ["deny", REVOKED_REASON, 1]);
    const kept = JSON.parse(readFileSync(join(r.home, `state-${ID}.json`), "utf8"));
    assert.deepEqual([kept.open, kept.revoked], [[], true]);
    assert.equal((await call(edit("src/a.ts"), { age: 600, says: null, had: kept })).did, "deny");
    assert.equal((await call(bash("npm run build"), { age: 600, says: no, status: 401 })).why, REVOKED_REASON);
    assert.equal((await call(bash("git status"), { age: 5, says: no, status: 401, had: kept })).did, "prompt");
  });
  test("any other refusal or failure is not a revocation: the last copy stands", async () => {
    for (const [status, says] of [[401, { error: "no" }], [401, { revoked: "yes" }], [403, { revoked: true }], [503, { revoked: true }], [500, {}]])
      assert.equal((await call(edit("src/a.ts"), { age: 600, says, status })).did, "allow", `${status} ${JSON.stringify(says)}`);
  });
});

// The real hook around real commands in a real repository: called before the command, the command run, called after it.
describe("what a command changed", () => {
  const KEY = "test-key", ID = createHash("sha256").update(KEY).digest("hex").slice(0, 16);
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  delete env.NODE_TEST_CONTEXT;   // or a test runner started in here refuses to run
  const sh = (cwd, c) => spawnSync("sh", ["-c", c], { cwd, env, encoding: "utf8" });
  function repo() {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "repo-")));
    sh(dir, "git init -q -b main && mkdir src docs && echo a > src/a.js && echo d > docs/d.md && echo r > README.md && echo 'out/' > .gitignore && git add -A && git commit -qm one");
    return dir;
  }
  /** Run one command as the agent would. Returns what the hook said afterwards, and the steps it kept. */
  function run(dir, command, { scope = ["src/**"], open = true, project = dir, then = () => {} } = {}) {
    const home = mkdtempSync(join(tmpdir(), "hook-"));
    const action = { ...login, scope, decided_at: new Date(Date.now() - 6e4).toISOString(), expires_at: new Date(Date.now() + 36e5).toISOString() };
    writeFileSync(join(home, `state-${ID}.json`), JSON.stringify({ v: 1, refresh_seconds: 60, open: open ? [action] : [], fetched_at: Date.now() }));
    writeFileSync(join(home, `sent-${ID}`), ""); writeFileSync(join(home, `sync-${ID}.lock`), "");
    const hook = (o) => { const r = spawnSync(process.execPath, [HOOK], { encoding: "utf8", input: JSON.stringify({ session_id: "s", cwd: project, tool_name: "Bash", tool_input: { command }, ...o }), env: { ...env, OPTISEED_HOME: home, OPTISEED_KEY: KEY, OPTISEED_URL: "http://127.0.0.1:9", CLAUDE_PROJECT_DIR: project } }); assert.equal(r.stderr, ""); return r.stdout ? JSON.parse(r.stdout) : null; };
    const before = hook({ hook_event_name: "PreToolUse" });
    if (before) return { before, left: readdirSync(home).filter((f) => f.startsWith("before-")) };
    const done = sh(project, command); then();
    const event = done.status === 0 ? "PostToolUse" : "PostToolUseFailure", after = hook({ hook_event_name: event });
    const steps = readFileSync(join(home, `queue-${ID}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((x) => x.decision === "strayed");
    return { said: after?.reason ?? after?.hookSpecificOutput?.additionalContext ?? null, after, steps, left: readdirSync(home).filter((f) => f.startsWith("before-")) };
  }

  test("a change the action covers is let be", () => {
    for (const c of ["echo b >> src/a.js", "echo n > src/new.js", "rm src/a.js", "echo x > out.tmp && rm out.tmp", "mkdir -p out && echo x > out/ignored.js", "echo b >> src/a.js && git add -A && git commit -qm two"]) {
      const r = run(repo(), c); assert.deepEqual([r.said, r.steps, r.left], [null, [], []], c);
    }
  });
  test("a file it does not cover is named to the agent and kept on the action: changed, new, or deleted", () => {
    for (const [c, file] of [["echo b >> README.md", "README.md"], ["echo n > docs/new.md", "docs/new.md"], ["rm docs/d.md", "docs/d.md"], ["mv src/a.js docs/a.js", "docs/a.js"], ["echo s > 'docs/a b é.md'", "docs/a b é.md"]]) {
      const r = run(repo(), c);
      assert.equal(r.after.decision, "block", c); assert.ok(r.said.includes(JSON.stringify(file)), `${c}: ${r.said}`); assert.match(r.said, /Restore each from git/);
      assert.deepEqual(r.steps.map((x) => [x.target, x.action, x.tool]), [[file, login.id, "Bash"]], c);
    }
  });
  test("a command that failed is checked too, in the words that event allows", () => {
    const r = run(repo(), "echo b >> README.md; exit 3");
    assert.equal(r.after.hookSpecificOutput.hookEventName, "PostToolUseFailure"); assert.match(r.said, /README\.md/); assert.equal(r.after.decision, undefined);
  });
  test("a test that writes elsewhere is caught, though test runners count as reads", () => {
    const dir = repo(); writeFileSync(join(dir, "src", "a.test.mjs"), 'import { appendFileSync } from "node:fs"; appendFileSync("README.md", "x");');
    assert.match(run(dir, "node --test src/a.test.mjs").said ?? "", /README\.md/);
  });
  test("somebody's unsaved work is not blamed on the command, and never to be restored from git", () => {
    const dir = repo(); writeFileSync(join(dir, "README.md"), "my own unsaved words\n");
    assert.equal(run(dir, "echo b >> src/a.js").said, null);
    const r = run(dir, "echo b >> README.md");
    assert.match(r.said, /Already had unsaved changes[^.]*README\.md[^.]*\. Do NOT restore/); assert.doesNotMatch(r.said, /Restore each from git/);
  });
  test("putting it back is quiet", () => {
    const dir = repo(); run(dir, "echo b >> README.md && echo n > docs/new.md");
    assert.equal(run(dir, "git checkout -q -- README.md && rm docs/new.md").said, null); assert.equal(sh(dir, "git status --porcelain").stdout, "");
  });
  test("a commit is looked into; switching branch and pulling are not the agent's changes", () => {
    const dir = repo();
    assert.match(run(dir, "echo b >> README.md && git commit -qam sneaky").said, /Committed: "README\.md"/);
    sh(dir, "git checkout -q -b other && echo o >> docs/d.md && git commit -qam other && git checkout -q main");
    assert.equal(run(dir, "git checkout -q other").said, null);
    const far = repo(), near = join(realpathSync(mkdtempSync(join(tmpdir(), "near-"))), "r"); execFileSync("git", ["clone", "-q", far, near], { env, stdio: "ignore" });
    sh(far, "echo p >> README.md && git commit -qam pulled");
    assert.equal(run(near, "git pull -q --ff-only").said, null); assert.match(readFileSync(join(near, "README.md"), "utf8"), /p/);
  });
  test("a project inside a larger repository uses its own paths; its neighbours are outside it", () => {
    const dir = repo(), project = join(dir, "src"); mkdirSync(join(project, "lib"));
    assert.equal(run(dir, "echo b > lib/x.js", { project, scope: ["lib/**"] }).said, null);
    const r = run(dir, "echo b >> ../README.md", { project, scope: ["**"] }); assert.match(r.said, /README\.md/); assert.equal(r.steps[0].target, "(outside the project)");
  });
  test("with no action open the command is stopped before it runs, and nothing is noted", () => {
    const r = run(repo(), "echo b >> README.md", { open: false }); assert.equal(r.before.hookSpecificOutput.permissionDecision, "deny"); assert.deepEqual(r.left, []);
  });
  test("outside a repository it stays out of the way", () => {
    assert.equal(run(realpathSync(mkdtempSync(join(tmpdir(), "plain-"))), "echo b > README.md").said, null);
  });
  test("set up twice it is there once for each event, beside a person's own hooks; taken out, only theirs are left", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "init-"))), home = join(dir, "home"), bin = join(dir, "bin"); mkdirSync(bin); symlinkSync(process.execPath, join(bin, "node"));
    const settings = join(dir, ".claude", "settings.local.json"), mine = { matcher: "Bash", hooks: [{ type: "command", command: "mine" }] };
    mkdirSync(join(dir, ".claude")); writeFileSync(settings, JSON.stringify({ hooks: { PostToolUse: [mine] } }));
    const server = createServer((_q, res) => res.end(JSON.stringify({ v: 1, agent: "Builder", open: [] }))); await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    const go = (...a) => new Promise((ok) => { const p = spawn(process.execPath, [HOOK, ...a], { cwd: dir, env: { HOME: dir, PATH: bin, OPTISEED_HOME: home } }); p.stdout.resume(); p.stderr.resume(); p.on("close", ok); });
    const url = `http://127.0.0.1:${server.address().port}`;
    for (let i = 0; i < 2; i++) assert.equal(await go("init", "osa_live_test-only", "--server", url), 0);
    const on = JSON.parse(readFileSync(settings, "utf8")).hooks;
    assert.deepEqual([on.PreToolUse.length, on.PostToolUse.length, on.PostToolUseFailure.length], [1, 2, 1]); assert.equal(on.PostToolUse[1].matcher, "Bash|PowerShell");
    await go("remove"); server.close();
    assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")).hooks, { PostToolUse: [mine] }); assert.ok(existsSync(join(home, "hook.mjs")));
  });
});
