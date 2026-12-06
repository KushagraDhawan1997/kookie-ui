# Safety guard

Kushagra's hard rules, enforced by Claude Code hooks instead of written promises. `guard.mjs`
runs before and after every tool call and when a turn ends. It is wired up in
`.claude/settings.json`.

## What it blocks

1. **Main.** Pushing to main or master, force pushes, and merging pull requests (`gh pr merge`,
   the merge API, auto-merge). Pushing your own branch and opening a pull request are fine.
2. **Releases.** Making or pushing tags, `npm`/`pnpm`/`yarn` publish, `changeset publish`,
   version bumps, `release`/`publish`/`deploy` scripts, GitHub releases, `vercel --prod`.
3. **Worktrees.** `git worktree add`, and subagents started in a worktree.
4. **His uncommitted work.** A file with uncommitted changes may only be changed if every one of
   those changes came from this same session. Everything else is treated as his, whether he
   typed it or an earlier session left it. That covers the Edit and Write tools and shell writes
   (`sed -i`, `>`, `tee`, `rm`, `mv`, `cp`). While such files exist, it also blocks the commands
   that throw work away or sweep it into a commit: `reset --hard`, `checkout --`, `restore`,
   `clean`, `stash`, `add -A`, `add .`, `commit -a`, `pull`, `rebase`, `merge`. Before every shell
   command it keeps a copy of each of his changed files in `.git/claude-guard/backup/`, and if a
   command changes one anyway (a formatter, say), the agent is told to stop and report it.
5. **"Done" without proof.** A turn, or a chat message, that says done, fixed, works, live,
   checked, verified and so on is sent back unless a screenshot or other image was looked at
   after the last change. Saying plainly "not checked" always goes through.
6. **Itself.** Agents can't edit, delete or switch off the guard or the Claude settings.

## Turning it off

Kushagra creates an empty file `.claude/safety-unlocked` in the repo, and deletes it after. An
agent is blocked from creating it. Turning it off does not lift rule 5.

## How strong it is

- Rules 1 to 3 read every command before it runs, including chained commands and
  `bash -c "..."`. A program an agent writes and then runs can still push without the guard
  seeing it. Branch protection on GitHub is the real wall for main.
- Rule 4 knows which changes this session made by fingerprinting files after each of its
  edits. If he and an agent edit the same moment, a brand-new file can be credited to the agent.
  Formatters that rewrite many files can't be stopped before they run; they are caught right
  after, with the copy kept.
- Rule 5 matches words. An agent could dodge it with other words, and a screenshot proves the
  agent looked, not that the result is right.
- The hooks only load in sessions started inside this repo. A session started in the folder
  above needs the same settings there.

## Proof

`node .claude/hooks/guard.test.mjs` builds a throwaway repo in a temp folder and runs 54 cases
through the guard. It touches nothing else.
