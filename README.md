# Optiseed hook for Claude Code

A [Claude Code hook](https://docs.claude.com/en/docs/claude-code/hooks) for [Optiseed](https://optiseed.io): an agent's
edits wait for an approved plan, and stay inside the files that plan named.

Optiseed gives AI agents earned autonomy. An agent proposes what it will do, with a locked expected result and the
files it may change, and earns the right to act without review, one kind of work at a time, from outcomes recorded by
GitHub or a person. This hook is the part that runs on your machine. It is one file, has no dependencies, and is open
source so you can read exactly what runs next to your code.

## Install

You need Node 18 or later and an Optiseed agent key (add an agent in Optiseed to get one). In your project's folder:

```bash
mkdir -p ~/.optiseed && curl -fsSL https://app.optiseed.io/optiseed-hook.mjs -o ~/.optiseed/hook.mjs && node ~/.optiseed/hook.mjs init <agent key>
```

`init` keeps the key in `~/.optiseed/projects.json` (readable by you only), adds the hook to the project's
`.claude/settings.local.json`, and connects Optiseed's MCP tools for the project with `claude mcp add-json` (the key
goes on stdin, never on the command line). Run it in your own terminal, not inside a Claude Code session, which refuses
that last step. Running it again replaces the earlier setup rather than adding a second one.

To upgrade, in a folder already set up (the key is not needed again):

```bash
curl -fsSL https://app.optiseed.io/optiseed-hook.mjs -o ~/.optiseed/hook.mjs && node ~/.optiseed/hook.mjs init
```

To take both out:

```bash
node ~/.optiseed/hook.mjs remove
```

## What it decides

Claude Code runs the hook before each file edit (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`), each command
(`Bash`, `PowerShell`) and each read or search (`Read`, `Glob`, `Grep`). It decides on its own, from a local copy of the agent's open actions, and waits on the
network (two seconds at most) only when that copy is over a minute old or would stop the work.

| What the agent tries | What happens |
|---|---|
| An edit inside the scope of an approved, open action | Goes ahead, without a permission prompt |
| An edit in the project that no approved action covers | Stopped; the agent is told to propose it first, or which scopes it has |
| An edit to the hook's own files or to Claude Code's settings | Always stopped: a person changes those |
| A command that names those files, the `.claude` folder, or `disableAllHooks` | Stopped |
| A command that reviews a pull request: `gh pr review`, or a review written through GitHub's API (`gh api`, `curl`) | Always stopped, at every level: the agent runs under its person's GitHub login, so its approval would count as theirs. Reviews are for people. Reading reviews still works |
| A command that merges a pull request (`gh pr merge`, or a merge through GitHub's API) or pushes to the main branch, while the agent has work a person has not reviewed | Stopped. Work can start before a person has looked at it; it does not go in before. The main branch is `main`, `master`, or what `origin` calls it, and a push whose branch the hook cannot be sure of counts |
| A read, search or command that reaches the files holding agent keys (`~/.optiseed`, `~/.claude.json`), by name, through a wildcard, or by searching or copying a folder they are in (`grep -r … ~`) | Stopped: with another agent's key, an agent could act under that agent's record |
| A command that could change files, while no action is approved | Stopped. Before approval only plainly read-only commands run: `ls`, `cat`, `grep`, `git status`, `diff` and `log`, `gh pr view` and `list`, the test runners, and the like, with options known to be harmless, no redirect to a file and no command inside a command. The command is judged as the shell will read it, with quotes, backslashes, `~` and `$HOME` resolved; anything the hook cannot be sure of, or longer than 10,000 characters, is stopped. Test runners and `git` run only on the project: pointed at a file outside it, or after a `cd` out of it, they are stopped too. Claude Code's own approval, auto mode included, is not Optiseed's |
| An edit outside the project, while no action is approved | Stopped (a file such as `~/.gitconfig` or `~/.npmrc` can make a read-only command run a program), except in the system's temporary folder and Claude Code's own notes (`~/.claude/projects`, `~/.claude/plans`) |
| A command that changed a file in the project no approved action covers | It has run, so it cannot be stopped: right after it, the agent is told which files, and to put them back, and it is kept on the action. A file that already had unsaved work is never to be restored from git; the agent is told so |
| Any other command once an action is approved, an edit outside the project once one is, or any other read | Left to Claude Code's own permission prompts; reads are not reported |
| Anything, when the hook is not set up, has no copy yet, or cannot reach the server | Left to Claude Code's own permission prompts, as if the hook were not there |

Scopes are paths relative to the repository: `*` stays within a folder, `**` crosses folders, and a folder covers
what is inside it (`src/auth/**`, `package.json`). An approved action covers edits until it expires (24 hours, unless
the person who approved it chose 4 hours, 3 days or 7 days), while its pull request is open, and until its outcome is
recorded or a person withdraws it. A withdrawal
stops new edits within a minute, however long the agent sat still: before a change, a copy older than that is refreshed
first (for at most two seconds; if the server cannot be reached, the last copy stands until the action expires).
Revoking the agent stops its changes the same way.

Work starts in one of two ways: a person approves the plan, or, for ordinary code work in a repository where GitHub
requires the Optiseed check, it starts at once and a person reviews the pull request. Either way the plan is then open,
and *approved* in the table above means both.

Before stopping an edit or a merge, the hook also asks the server once more (for at most two seconds) in case an action was approved
moments ago.

## What it sends

In the background, to the Optiseed server, with the agent's key:

- **Each step it saw:** the tool, the file relative to the project (or the names of the programs a command ran, never
  the command itself, its arguments or its output), what it decided, when, and which action it was on.
- **A request for the agent's open actions,** about once a minute while the agent works. Each call also tells Optiseed
  the hook is still running, so a hook that was turned off shows as *quiet*.

A report is what the agent did, never whether it worked: outcomes come only from GitHub or a person.

## What it does not cover

- **Other tools.** It is a Claude Code hook. Codex, Grok Build and cloud agents are measured by Optiseed after the fact,
  not stopped before.
- **A determined agent with a shell.** The command checks read the command's text. Before approval only plain reads run, so
  that is enough; once an action is approved, a script that builds a path can get past the key-files check, the
  protected-files check, the review check or the merge check. What a command changed is compared with the action's
  scope only after it ran, and only as git sees it: not ignored files, files outside the project, or what a command left
  running in the background changes later. A person editing at the same moment can be mistaken for the command.
  The merge check does not see tools other than the shell. What holds a merge back for certain is making the Optiseed
  check required in GitHub's branch rules, for admins too. Two things catch the rest afterwards: Optiseed shows a hook
  that goes quiet, and its check on GitHub compares what a pull request changed with its action's scope.
- **Your own permission settings.** It never approves a command; it only stops what it must and passes edits that an
  approved plan covers.

## Settings

| Variable | Use |
|---|---|
| `OPTISEED_KEY` | Use this agent key instead of `~/.optiseed/projects.json` |
| `OPTISEED_URL` | Another Optiseed server (default `https://app.optiseed.io`). It must be `https`, or `http` on `localhost`: the key is never sent in the clear |
| `OPTISEED_HOME` | Another folder for the hook's files (default `~/.optiseed`) |

## Develop

```bash
npm test
```

The tests use Node's own test runner; there is nothing to install.

## Licence

[MIT](LICENSE). Found a way past the hook? See [SECURITY.md](SECURITY.md).
