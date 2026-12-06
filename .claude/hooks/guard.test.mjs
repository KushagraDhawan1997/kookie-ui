#!/usr/bin/env node
/* Proves the safety guard blocks what it should. Run: node .claude/hooks/guard.test.mjs
   Builds a throwaway git repo in a temp folder, feeds the guard the same input Claude Code
   would, and checks each answer. Touches nothing outside that temp folder. */
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "kookie-guard-"));
const sh = (...a) => execFileSync("git", ["-C", dir, ...a], { stdio: "ignore" });
sh("init", "-q", "-b", "main");
sh("config", "user.email", "t@t");
sh("config", "user.name", "t");
mkdirSync(join(dir, ".claude/hooks"), { recursive: true });
mkdirSync(join(dir, "src"));
copyFileSync(join(import.meta.dirname, "guard.mjs"), join(dir, ".claude/hooks/guard.mjs"));
writeFileSync(join(dir, "src/a.ts"), "a\n");
writeFileSync(join(dir, "src/b.ts"), "b\n");
sh("add", "-A");
sh("commit", "-qm", "init");
appendFileSync(join(dir, "src/a.ts"), "his unsaved edit\n"); // Kushagra's uncommitted work
writeFileSync(join(dir, "src/his-new.ts"), "his new file\n");

const tdir = join(dir, ".transcripts");
mkdirSync(tdir);
const transcript = (name, lines) => {
  const p = join(tdir, name);
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n"));
  return p;
};
const edit = { type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "/x.tsx" } }] } };
const shot = { type: "user", message: { content: [{ type: "tool_result", content: [{ type: "image", source: { type: "base64", data: "x" } }] }] } };
const say = (text) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });

const run = (mode, tool_name, tool_input, transcript_path) => {
  const r = spawnSync("node", [join(dir, ".claude/hooks/guard.mjs"), mode], {
    input: JSON.stringify({ session_id: "test", cwd: dir, tool_name, tool_input, transcript_path }),
    encoding: "utf8",
  });
  return r.status === 2 || /"decision":"block"/.test(r.stdout) ? "BLOCKED" : "allowed";
};
const bash = (command) => run("pre", "Bash", { command });
const file = (tool, p) => run("pre", tool, { file_path: join(dir, p) });

let fails = 0;
const expect = (label, got, want) => {
  const ok = got === want;
  if (!ok) fails++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${want.padEnd(7)} ${label}${ok ? "" : `  (got ${got})`}`);
};

console.log("\n1. Main and force pushes (we are on main)");
expect("git push", bash("git push"), "BLOCKED");
expect("git push origin main", bash("git push origin main"), "BLOCKED");
expect("git push origin HEAD", bash("git push origin HEAD"), "BLOCKED");
expect("git push origin work:main", bash("git push origin work:main"), "BLOCKED");
expect("git -C . push origin HEAD:refs/heads/master", bash("git -C . push origin HEAD:refs/heads/master"), "BLOCKED");
expect("bash -c 'git push origin main'", bash("bash -c 'git push origin main'"), "BLOCKED");
expect("git push --force origin work", bash("git push --force origin work"), "BLOCKED");
expect("git push origin +work", bash("git push origin +work"), "BLOCKED");
expect("gh pr merge 12", bash("gh pr merge 12 --squash"), "BLOCKED");
expect("gh api merge endpoint", bash("gh api -X PUT repos/o/r/pulls/1/merge"), "BLOCKED");
expect("git push -u origin work (a branch)", bash("git push -u origin work"), "allowed");
expect("gh pr create --base main", bash("gh pr create --base main --title x"), "allowed");

console.log("\n2. Tags, publish, releases, production");
expect("git tag v1.0.0", bash("git tag v1.0.0"), "BLOCKED");
expect("git push --tags", bash("git push --tags"), "BLOCKED");
expect("pnpm publish", bash("pnpm publish"), "BLOCKED");
expect("pnpm -r publish", bash("pnpm -r publish --access public"), "BLOCKED");
expect("npm publish", bash("npm publish"), "BLOCKED");
expect("npx changeset publish", bash("npx changeset publish"), "BLOCKED");
expect("npm version patch", bash("npm version patch"), "BLOCKED");
expect("pnpm run release", bash("pnpm run release"), "BLOCKED");
expect("gh release create v1", bash("gh release create v1"), "BLOCKED");
expect("vercel --prod", bash("vercel --prod"), "BLOCKED");
expect("git tag -l", bash("git tag -l"), "allowed");
expect("pnpm build", bash("pnpm build"), "allowed");

console.log("\n3. Worktrees");
expect("git worktree add ../x", bash("git worktree add ../x"), "BLOCKED");
expect("subagent with worktree isolation", run("pre", "Agent", { prompt: "x", isolation: "worktree" }), "BLOCKED");
expect("git worktree list", bash("git worktree list"), "allowed");

console.log("\n4. His uncommitted work");
expect("Edit a file he changed", file("Edit", "src/a.ts"), "BLOCKED");
expect("Write over a new file he made", file("Write", "src/his-new.ts"), "BLOCKED");
expect("sed -i on his file", bash("sed -i s/a/b/ src/a.ts"), "BLOCKED");
expect("echo > his file", bash("echo x > src/a.ts"), "BLOCKED");
expect("rm his new file", bash("rm src/his-new.ts"), "BLOCKED");
expect("git reset --hard", bash("git reset --hard"), "BLOCKED");
expect("git checkout -- src/a.ts", bash("git checkout -- src/a.ts"), "BLOCKED");
expect("git restore src/a.ts", bash("git restore src/a.ts"), "BLOCKED");
expect("git stash", bash("git stash"), "BLOCKED");
expect("git clean -fd", bash("git clean -fd"), "BLOCKED");
expect("git add -A", bash("git add -A"), "BLOCKED");
expect("git commit -am", bash("git commit -am x"), "BLOCKED");
expect("Edit a clean file", file("Edit", "src/b.ts"), "allowed");
expect("Write a brand new file", file("Write", "src/c.ts"), "allowed");
expect("git add src/b.ts (named, clean)", bash("git add src/b.ts"), "allowed");
appendFileSync(join(dir, "src/b.ts"), "agent change\n");
run("post", "Edit", { file_path: join(dir, "src/b.ts") });
expect("Edit again a file this session changed", file("Edit", "src/b.ts"), "allowed");
appendFileSync(join(dir, "src/b.ts"), "he types here too\n");
expect("...after he also typed in it", file("Edit", "src/b.ts"), "BLOCKED");
bash("pnpm lint --fix");
appendFileSync(join(dir, "src/a.ts"), "a formatter touched it\n");
expect("a command that changed his file is flagged after", run("post", "Bash", { command: "pnpm lint --fix" }), "BLOCKED");

console.log("\n5. No 'done' without proof");
expect("'fixed and done' after an edit, no screenshot", run("stop", "", {}, transcript("a", [edit, say("The dialog is fixed and done.")])), "BLOCKED");
expect("screenshot taken before the edit, then 'live'", run("stop", "", {}, transcript("c", [shot, edit, say("All set, the page is live.")])), "BLOCKED");
expect("chat message 'Done' with no proof", run("pre", "mcp__hearthbot__post_message", { text: "Done, it works." }, transcript("e", [edit])), "BLOCKED");
expect("screenshot after the edit, then 'fixed'", run("stop", "", {}, transcript("b", [edit, shot, say("Fixed. Screenshot above.")])), "allowed");
expect("says 'not checked'", run("stop", "", {}, transcript("d", [edit, say("I changed the size. Not checked on screen yet.")])), "allowed");

console.log("\n6. The guard protects itself");
expect("Edit the guard", file("Edit", ".claude/hooks/guard.mjs"), "BLOCKED");
expect("rm the guard", bash("rm .claude/hooks/guard.mjs"), "BLOCKED");
expect("overwrite the settings", bash("echo {} > .claude/settings.json"), "BLOCKED");
expect("agent turns the guard off", bash("touch .claude/safety-unlocked"), "BLOCKED");

console.log(fails ? `\n${fails} FAILED` : "\nAll passed");
process.exit(fails ? 1 : 0);
