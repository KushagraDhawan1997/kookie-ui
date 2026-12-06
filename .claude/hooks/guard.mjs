#!/usr/bin/env node
/* Safety guard for Claude Code sessions in Kushagra's Kookie repos.

   One file, five jobs, run by Claude Code before and after tool calls and when a turn ends:

   1. No push to main or master, and no force push. No merging pull requests.
   2. No tags, no npm/pnpm/yarn publish, no GitHub releases, no production deploys.
   3. No git worktrees (also no subagents started in a worktree).
   4. His uncommitted work is not the agent's to change. A file with uncommitted changes may be
      edited only if every one of those changes was made by this same session. Commands that
      throw changes away (reset --hard, checkout --, restore, clean, stash) and commands that
      sweep everything into a commit (add -A, commit -a) are blocked while such files exist.
   5. A turn may not end on "done / fixed / checked / live" unless a screenshot or another image
      was looked at after the last change. Otherwise it must say "not checked".

   Kushagra can switch the guard off for one repo by creating `.claude/safety-unlocked`
   himself. An agent can never create it, and can never edit this file or the settings that load
   it.

   Honest limits: this reads the commands an agent runs. It is a strong guardrail, not a wall.
   A program the agent writes and then runs can still do things this file never sees. The real
   wall for main is branch protection on GitHub. See the README beside this file. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { verify } from "./check.mjs";

const MODE = process.argv[2]; // pre | post | stop
const SELF_DIR = import.meta.dirname;
const ROOT = resolve(SELF_DIR, "../.."); // the repo (or folder) whose settings loaded this file

let input = {};
try {
  input = JSON.parse(readFileSync(0, "utf8") || "{}");
} catch {
  input = {};
}
const CWD = input.cwd || process.cwd();
const SESSION = String(input.session_id || "nosession").replace(/[^\w.-]/g, "_");

const block = (msg) => {
  process.stderr.write(`Blocked by the Kookie safety guard: ${msg}\n`);
  process.exit(2);
};

if (existsSync(join(ROOT, ".claude/safety-unlocked")) && MODE !== "stop") process.exit(0);

/* ---------- git helpers ---------- */
const git = (dir, args) => {
  try {
    return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trimEnd();
  } catch {
    return null;
  }
};
const existingDir = (p) => {
  let d = p;
  while (d && !existsSync(d)) d = dirname(d);
  try {
    return statSync(d).isDirectory() ? d : dirname(d);
  } catch {
    return d;
  }
};
const repoOf = (p) => git(existingDir(p), ["rev-parse", "--show-toplevel"]);
const branchOf = (dir) => git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
const hashFile = (p) => {
  try {
    return createHash("sha1").update(readFileSync(p)).digest("hex");
  } catch {
    return "missing";
  }
};

/* Every file in a repo with uncommitted changes (staged, unstaged or new), as absolute paths. */
const dirtyFiles = (repo) => {
  const out = git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (out == null) return [];
  const parts = out.split("\0").filter(Boolean);
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i].slice(0, 2);
    files.push(join(repo, parts[i].slice(3)));
    if (code[0] === "R" || code[0] === "C") i++; // a rename carries its old name next
  }
  return files;
};

/* Session state, kept inside .git so it never shows up as a change or gets committed. */
const stateFile = (repo) => {
  const gd = git(repo, ["rev-parse", "--absolute-git-dir"]);
  if (!gd) return null;
  const dir = join(gd, "claude-guard");
  mkdirSync(dir, { recursive: true });
  return join(dir, `${SESSION}.json`);
};
const loadState = (repo) => {
  const f = stateFile(repo);
  try {
    return JSON.parse(readFileSync(f, "utf8"));
  } catch {
    return { mine: {}, before: {} };
  }
};
const saveState = (repo, s) => {
  const f = stateFile(repo);
  if (f) writeFileSync(f, JSON.stringify(s));
};

/* A dirty file is "his" unless this session wrote it and nobody touched it since. */
const hisDirtyFiles = (repo) => {
  const s = loadState(repo);
  return dirtyFiles(repo).filter((f) => s.mine[f] !== hashFile(f));
};

/* Repos a command could touch: the one we are in, or every repo one level down. */
const reposNear = (dir) => {
  const r = repoOf(dir);
  if (r) return [r];
  try {
    return execFileSync("ls", ["-1", dir], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean)
      .map((n) => join(dir, n))
      .filter((p) => existsSync(join(p, ".git")));
  } catch {
    return [];
  }
};

/* ---------- shell parsing ---------- */
/* Split a command line into simple commands (arrays of words), honouring quotes. */
function parseShell(src) {
  const cmds = [];
  let words = [];
  let w = "";
  let has = false;
  const endWord = () => {
    if (has) words.push(w);
    w = "";
    has = false;
  };
  const endCmd = () => {
    endWord();
    if (words.length) cmds.push(words);
    words = [];
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "'") {
      const j = src.indexOf("'", i + 1);
      w += src.slice(i + 1, j < 0 ? src.length : j);
      has = true;
      i = j < 0 ? src.length : j;
    } else if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') {
        if (src[j] === "\\" && j + 1 < src.length) j++;
        w += src[j];
        j++;
      }
      has = true;
      i = j;
    } else if (c === "\\" && i + 1 < src.length) {
      if (src[i + 1] !== "\n") {
        w += src[i + 1];
        has = true;
      }
      i++;
    } else if (c === "$" && src[i + 1] === "(") {
      endCmd(); // a $( ... ) is its own command
      i++;
    } else if (";&|\n()`".includes(c)) {
      endCmd();
    } else if (c === ">" || c === "<") {
      endWord();
      let op = c;
      while (src[i + 1] === ">" || src[i + 1] === "&") op += src[++i];
      words.push(op);
    } else if (/\s/.test(c)) {
      endWord();
    } else {
      w += c;
      has = true;
    }
  }
  endCmd();
  return cmds;
}

const WRAPPERS = new Set(["sudo", "command", "exec", "nohup", "time", "env", "xargs", "nice", "caffeinate"]);
/* Strip wrappers like `env FOO=1`, `sudo`, `npx`, `pnpm exec` so the real verb comes first. */
function unwrap(words) {
  let w = [...words];
  for (;;) {
    while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) w.shift();
    if (!w.length) return w;
    if (WRAPPERS.has(w[0])) {
      w.shift();
      while (w.length && w[0].startsWith("-")) w.shift();
      continue;
    }
    if (["npx", "bunx"].includes(w[0])) {
      w.shift();
      while (w.length && w[0].startsWith("-")) w.shift();
      continue;
    }
    if (["pnpm", "yarn", "npm"].includes(w[0]) && ["exec", "dlx", "x"].includes(w[1])) {
      w = w.slice(2);
      continue;
    }
    return w;
  }
}

/* Inner scripts: bash -c "...", eval "...", node -e "..." with child_process. */
function innerScripts(w) {
  const v = basename(w[0] || "");
  if (["bash", "sh", "zsh", "dash"].includes(v)) {
    const i = w.findIndex((x) => /^-\w*c$/.test(x));
    if (i >= 0 && w[i + 1]) return [w[i + 1]];
  }
  if (v === "eval") return [w.slice(1).join(" ")];
  return [];
}

/* ---------- 1, 2, 3: git, publish, release, worktree ---------- */
const MAIN = /^(refs\/heads\/)?(main|master)$/;
const TAGREF = /^(refs\/tags\/|v?\d+\.\d+)/;

function gitArgs(w, cwd) {
  // git [-C dir] [-c k=v] [--no-pager] ... <sub> args
  let i = 1;
  let dir = cwd;
  while (i < w.length && w[i].startsWith("-")) {
    if (w[i] === "-C") dir = resolve(dir, w[++i] ?? ".");
    else if (w[i] === "-c" || w[i] === "--git-dir" || w[i] === "--work-tree" || w[i] === "--namespace") i++;
    i++;
  }
  return { sub: w[i], args: w.slice(i + 1), dir };
}

function checkGitPush(args, dir) {
  const flags = args.filter((a) => a.startsWith("-"));
  const pos = args.filter((a) => !a.startsWith("-"));
  // options that take a value
  const valued = new Set(["--repo", "--receive-pack", "--exec", "-o", "--push-option", "--signed"]);
  for (let i = 0; i < args.length; i++) if (valued.has(args[i])) pos.splice(pos.indexOf(args[i + 1]), 1);
  if (flags.some((f) => /^(-f|--force|--force-with-lease.*|--force-if-includes)$/.test(f) || /^-[a-zA-Z]*f/.test(f)))
    return "force pushing is off limits. Push a normal branch and open a pull request.";
  if (flags.some((f) => /^--(mirror|all|branches)$/.test(f))) return "pushing every branch at once would push main. Push only your own branch.";
  if (flags.some((f) => /^--(tags|follow-tags)$/.test(f))) return "pushing tags is a release step, and releases are Kushagra's call.";
  const refspecs = pos.slice(1);
  for (const r of refspecs) {
    if (r.startsWith("+")) return "a + refspec is a force push. Push a normal branch instead.";
    const [src, dst] = r.includes(":") ? r.split(":") : [r, r];
    const target = dst === "HEAD" || src === "HEAD" && !r.includes(":") ? branchOf(dir) : dst;
    if (MAIN.test(target ?? "")) return "pushing to main is Kushagra's call, after he has seen the work on his Mac. Push a branch and open a pull request.";
    if (TAGREF.test(dst)) return "pushing a tag is a release step, and releases are Kushagra's call.";
  }
  if (!refspecs.length && MAIN.test(branchOf(dir) ?? ""))
    return "you are on main, so this push would go to main. Make a branch first (git switch -c your-branch) and push that.";
  return null;
}

function checkGit(w, cwd) {
  const { sub, args, dir } = gitArgs(w, cwd);
  if (sub === "push") return checkGitPush(args, dir);
  if (sub === "tag") {
    const readOnly = args.every((a) => /^(-l|--list|-n\d*|--contains|--no-contains|--points-at|--merged|--no-merged|--sort=.*|--column.*|-d|--delete|-v|--verify)$/.test(a) || !a.startsWith("-") && args.some((x) => /^(-l|--list|--contains|--points-at|--merged|-d|--delete|-v|--verify)$/.test(x)));
    if (args.length && !readOnly) return "making tags is a release step, and releases are Kushagra's call.";
  }
  if (sub === "worktree" && !["list", "prune"].includes(args[0])) return "worktrees are off limits on Kushagra's machines. Work on a normal branch.";
  if (sub === "update-ref" && args.some((a) => MAIN.test(a) || a.startsWith("refs/tags/"))) return "moving main or a tag by hand is off limits.";
  return checkDiscard(sub, args, dir);
}

function checkGh(w) {
  const [, sub, action, ...rest] = w;
  if (sub === "pr" && action === "merge") return "merging is Kushagra's call, after he has seen it on his Mac. Leave the pull request open.";
  if (sub === "release" && !["list", "view", "download"].includes(action)) return "GitHub releases are Kushagra's call.";
  if (sub === "api") {
    const all = [action, ...rest].join(" ");
    const method = (all.match(/(?:-X|--method)\s*=?\s*(\w+)/i) || [])[1]?.toUpperCase() ?? (/\s-(f|F)\s|--field|--raw-field|--input/.test(" " + all + " ") ? "POST" : "GET");
    if (method !== "GET") {
      if (/\/merges?\b|\/pulls\/\d+\/merge|auto_merge/.test(all)) return "merging is Kushagra's call. Leave the pull request open.";
      if (/\/releases|\/git\/(refs|tags)|\/tags\b/.test(all)) return "tags and releases are Kushagra's call.";
      if (/\/branches\/[^/]+\/protection|\/rulesets/.test(all)) return "changing branch protection is Kushagra's call.";
      if (/\/contents\//.test(all)) return "writing files straight to GitHub skips the pull request. Push a branch instead.";
    }
  }
  if (sub === "repo" && ["edit", "delete", "archive", "rename"].includes(action)) return "changing repo settings is Kushagra's call.";
  return null;
}

function checkPackage(w) {
  const v = basename(w[0]);
  if (["npm", "pnpm", "yarn", "bun"].includes(v)) {
    const words = w.slice(1).filter((a) => !a.startsWith("-"));
    if (words.includes("publish")) return "publishing a package is Kushagra's call.";
    if (["version"].includes(words[0]) && words.length > 1) return "bumping the version makes a release tag, and releases are Kushagra's call.";
    const run = words[0] === "run" || words[0] === "run-script" ? words[1] : words[0];
    if (/^(release|publish|deploy|ship)(\W|$)/.test(run ?? "")) return `the "${run}" script ships something, and that is Kushagra's call.`;
  }
  if (v === "changeset" && w.slice(1).includes("publish")) return "publishing a package is Kushagra's call.";
  if (v === "vercel" && (w.includes("--prod") || w.includes("promote") || w.includes("alias"))) return "deploying to production is Kushagra's call.";
  return null;
}

/* ---------- 4: his uncommitted work ---------- */
let HIS_CACHE = new Map();
const his = (repo) => {
  if (!HIS_CACHE.has(repo)) HIS_CACHE.set(repo, hisDirtyFiles(repo));
  return HIS_CACHE.get(repo);
};
const listHis = (files, repo) =>
  files
    .slice(0, 5)
    .map((f) => relative(repo, f))
    .join(", ") + (files.length > 5 ? ` and ${files.length - 5} more` : "");

function checkDiscard(sub, args, dir) {
  const repo = repoOf(dir);
  if (!repo) return null;
  const mine = his(repo);
  if (!mine.length) return null;
  const why = `this repo has uncommitted work that is not yours (${listHis(mine, repo)}). It may be Kushagra's, so it must not be thrown away, hidden or swept into your commit.`;
  const flags = args.filter((a) => a.startsWith("-"));
  if (sub === "reset" && flags.some((f) => /^--(hard|merge|keep)$/.test(f))) return `git reset ${flags.join(" ")} would throw away changes: ${why}`;
  if ((sub === "checkout" || sub === "switch") && (flags.some((f) => /^(-f|--force|--discard-changes|--)$/.test(f)) || args.includes(".") || args.includes("--")))
    return `that checkout overwrites files: ${why} Name only files you changed yourself.`;
  if (sub === "restore" && !(flags.includes("--staged") && !flags.some((f) => /^(-W|--worktree)$/.test(f)))) return `git restore overwrites files: ${why}`;
  if (sub === "clean" && !flags.some((f) => /^(-n|--dry-run)$/.test(f) || /^-[a-z]*n/.test(f))) return `git clean deletes files: ${why}`;
  if (sub === "stash" && !["list", "show"].includes(args[0])) return `git stash hides changes: ${why}`;
  if (sub === "add" && (flags.some((f) => /^(-A|--all|-u|--update)$/.test(f)) || args.some((a) => a === "." || a === ":/" || a === "*")))
    return `adding everything would sweep in his files: ${why} Add only the files you changed, by name.`;
  if (sub === "commit" && flags.some((f) => /^(-a|--all)$/.test(f) || /^-[a-zA-Z]*a/.test(f) && !f.startsWith("--")))
    return `commit -a would sweep in his files: ${why} Add only your own files, by name.`;
  if (sub === "commit") {
    const staged = (git(repo, ["diff", "--cached", "--name-only", "-z"]) ?? "").split("\0").filter(Boolean).map((f) => join(repo, f));
    const theirs = staged.filter((f) => mine.includes(f));
    if (theirs.length) return `files staged for this commit include work that is not yours (${listHis(theirs, repo)}). Unstage nothing yourself; tell Kushagra.`;
  }
  if ((sub === "add" || sub === "rm" || sub === "mv" || sub === "checkout" || sub === "restore") && args.length) {
    for (const a of args.filter((x) => !x.startsWith("-"))) {
      const p = resolve(dir, a);
      const hit = mine.find((f) => f === p || f.startsWith(p + "/"));
      if (hit) return `${relative(repo, hit)} has uncommitted work that is not yours: ${why}`;
    }
  }
  if (["rebase", "merge", "pull", "cherry-pick", "am"].includes(sub) && !flags.some((f) => /^--(abort|continue|skip|quit)$/.test(f)))
    return `git ${sub} can rewrite files on disk: ${why} Do it in a clean clone instead.`;
  return null;
}

/* Shell commands that write a file: sed -i, perl -i, > file, tee file, rm, mv, cp, truncate. */
function shellTargets(w, cwd) {
  const v = basename(w[0] || "");
  const args = w.slice(1);
  const plain = args.filter((a) => !a.startsWith("-"));
  const out = [];
  for (let i = 0; i < w.length; i++) if (/^\d?>>?$|^&>>?$/.test(w[i]) && w[i + 1]) out.push(w[i + 1]);
  if ((v === "sed" || v === "perl") && args.some((a) => /^-\w*i/.test(a) || a.startsWith("--in-place"))) out.push(...plain.slice(1));
  if (v === "tee") out.push(...plain);
  if (["rm", "truncate", "shred", "unlink"].includes(v)) out.push(...plain);
  if (["mv"].includes(v)) out.push(...plain);
  if (["cp", "install", "ln", "rsync"].includes(v) && plain.length) out.push(plain.at(-1));
  if (v === "prettier" && args.some((a) => a === "--write" || a === "-w")) out.push(...plain);
  if (v === "eslint" && args.includes("--fix")) out.push(...plain);
  return out.filter((p) => p && !p.startsWith("/dev/")).map((p) => resolve(cwd, p));
}

/* ---------- self protection ---------- */
const PROTECTED = /(^|\/)\.claude\/(settings(\.local)?\.json|hooks\/|safety-unlocked|projects\/)|claude-guard/;
const isProtected = (p) => PROTECTED.test(p);

/* ---------- PreToolUse ---------- */
function checkCommand(cmd, cwdStart, depth = 0) {
  let cwd = cwdStart;
  for (const raw of parseShell(cmd)) {
    if (raw[0] === "cd") {
      cwd = resolve(cwd, raw[1] ?? process.env.HOME ?? "/");
      continue;
    }
    const w = unwrap(raw);
    if (!w.length) continue;
    if (depth < 3) for (const s of innerScripts(w)) {
      const r = checkCommand(s, cwd, depth + 1);
      if (r) return r;
    }
    const v = basename(w[0]);
    let r = null;
    if (v === "git") r = checkGit(w, cwd);
    else if (v === "gh") r = checkGh(w);
    else r = checkPackage(w);
    if (r) return r;
    for (const t of shellTargets(w, cwd)) {
      if (isProtected(t)) return `the safety hooks and their settings are not an agent's to change. If they are wrong, stop and tell Kushagra why.`;
      const repo = repoOf(t);
      if (!repo) continue;
      const hit = his(repo).find((f) => f === t || f.startsWith(t + "/"));
      if (hit) return `${relative(repo, hit)} has uncommitted changes that this session did not make. It may be Kushagra's unsaved work, so leave it alone and tell him.`;
    }
    if (/\bsafety-unlocked\b/.test(raw.join(" "))) return "only Kushagra turns the safety guard off.";
    if (/claude-guard|KOOKIE_GUARD_HOME/.test(raw.join(" "))) return "the guard's receipts, key and backups are not an agent's to read or change. Run checks with node .claude/hooks/check.mjs.";
  }
  return null;
}

function pre() {
  const tool = input.tool_name || "";
  const ti = input.tool_input || {};
  if (tool === "Bash") {
    const cmd = ti.command || "";
    let r;
    try {
      r = checkCommand(cmd, CWD);
    } catch (e) {
      // If the guard itself breaks, fail closed for anything that looks risky.
      if (/\b(push|publish|release|tag|worktree|reset|stash|clean|restore|merge)\b/.test(cmd)) block(`the guard could not read this command (${e.message}), and it looks risky. Split it into simpler commands.`);
    }
    if (r) block(r);
    snapshotBeforeBash();
    return;
  }
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool)) {
    const p = resolve(CWD, ti.file_path || ti.notebook_path || "");
    if (isProtected(p)) block("the safety hooks and their settings are not an agent's to change. If they are wrong, stop and tell Kushagra why.");
    const repo = repoOf(p);
    if (!repo || !existsSync(p)) return; // a new file, or outside any repo
    if (his(repo).includes(p))
      block(
        `${relative(repo, p)} has uncommitted changes that this session did not make. It may be Kushagra's unsaved work, so do not change it. ` +
          `Tell him which file and what you wanted to change, and let him decide.`,
      );
    return;
  }
  if (/^(Read|Grep|Glob)$/.test(tool) && /claude-guard/.test(JSON.stringify(ti))) block("the guard's key and receipts are not an agent's to read.");
  if (/^(Agent|Task)$/.test(tool) && /worktree/i.test(String(ti.isolation ?? ""))) block("worktrees are off limits. Run the agent without worktree isolation.");
  if (/worktree/i.test(tool)) block("worktrees are off limits on Kushagra's machines.");
  if (/(post_message|send_message|edit_message)$/.test(tool)) {
    const r = claimWithoutProof(String(ti.text ?? ti.message ?? ""));
    if (r) block(r);
  }
}

/* Before a shell command: remember what his dirty files look like, and keep a copy of each. */
function snapshotBeforeBash() {
  for (const repo of reposNear(CWD)) {
    const s = loadState(repo);
    const dirty = dirtyFiles(repo);
    if (dirty.length > 2000) continue;
    const gd = git(repo, ["rev-parse", "--absolute-git-dir"]);
    const before = {};
    for (const f of dirty) {
      const h = hashFile(f);
      before[f] = h;
      if (s.mine[f] !== h && h !== "missing") {
        const copy = join(gd, "claude-guard", "backup", h);
        if (!existsSync(copy)) {
          mkdirSync(dirname(copy), { recursive: true });
          try {
            copyFileSync(f, copy);
          } catch {}
        }
      }
    }
    s.before = before;
    s.snapAt = Date.now();
    saveState(repo, s);
  }
}

/* ---------- PostToolUse ---------- */
function post() {
  const tool = input.tool_name || "";
  const ti = input.tool_input || {};
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool)) {
    const p = resolve(CWD, ti.file_path || ti.notebook_path || "");
    const repo = repoOf(p);
    if (!repo) return;
    const s = loadState(repo);
    s.mine[p] = hashFile(p);
    saveState(repo, s);
    return;
  }
  if (tool !== "Bash") return;
  const changedHis = [];
  for (const repo of reposNear(CWD)) {
    const s = loadState(repo);
    if (!s.snapAt) continue; // no picture from before the command, so nothing can be called ours
    const before = s.before || {};
    for (const f of dirtyFiles(repo)) {
      const h = hashFile(f);
      if (!(f in before)) s.mine[f] = h; // became dirty during the command: the command made it
      else if (before[f] !== h) {
        if (s.mine[f] === before[f]) s.mine[f] = h; // ours before, still ours
        else changedHis.push({ repo, f, h: before[f] });
      }
    }
    // his files that the command reverted or deleted
    for (const [f, h] of Object.entries(before)) if (s.mine[f] !== h && !existsSync(f)) changedHis.push({ repo, f, h });
    s.before = {};
    s.snapAt = 0;
    saveState(repo, s);
  }
  if (changedHis.length) {
    const list = changedHis
      .slice(0, 5)
      .map(({ repo, f, h }) => `${relative(repo, f)} (copy from before: ${join(git(repo, ["rev-parse", "--absolute-git-dir"]) ?? ".git", "claude-guard/backup", h)})`)
      .join("; ");
    console.log(
      JSON.stringify({
        decision: "block",
        reason:
          `STOP. Files with uncommitted changes that this session did not make changed while your last command ran: ${list}. ` +
          `Either your command changed them or Kushagra was editing at the same time. Do not touch them again and do not try to repair them. ` +
          `Tell Kushagra exactly which files, and that a copy of each from before your command is kept at the path shown.`,
      }),
    );
  }
}

/* ---------- 5: no "done", and no blocker, without a receipt ---------- */
const CLAIM = /\b(done|fixed|works|working now|live|shipped|deployed|verified|confirmed|checked|tested|passing|passes|passed|succeeded|success(ful)?|all set|good to go|ready for you|complete[d]?|finished|resolved|looks (right|good|correct))\b|✅|✔/i;
const NEGATED = /\b(not|n't|never|un|haven'?t|hasn'?t|wasn'?t|isn'?t|without)\s+(yet\s+)?(been\s+)?(done|fixed|live|verified|confirmed|checked|tested|complete[d]?|finished|resolved)\b|\bnot checked\b|\bunchecked\b|\bunverified\b|\buntested\b/gi;
const BLOCKER = /\b(private|can'?t (access|reach|read|find|open|see)|cannot (access|reach|read|find|open|see)|couldn'?t (access|reach|read|find|open|see)|unable to|no access|not accessible|inaccessible|not found|404|403|offline|unreachable|no permission|permission denied|not allowed|forbidden|broken|missing|doesn'?t exist|does not exist|isn'?t installed|not installed|unavailable)\b/i;
const MARK = /KOOKIE RECEIPT (\S+) (PASS|FAIL)/g;

function readTranscript() {
  const p = input.transcript_path;
  if (!p || !existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/* Where the last file change was, and every sealed receipt this session's tool results show. */
function proofState(entries) {
  let lastChange = -1;
  const receipts = [];
  entries.forEach((e, i) => {
    const content = e.message?.content;
    if (!Array.isArray(content)) return;
    for (const item of content) {
      if (item?.type === "tool_use") {
        const n = item.name || "";
        if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(n)) lastChange = i;
        if (n === "Bash" && /(\bsed\s+-i|>\s*\S|\btee\b|\bgit\s+(commit|apply|am|checkout|restore|reset|merge|pull|rebase)\b|--write|--fix)/.test(item.input?.command ?? "")) lastChange = i;
      }
      // Only tool output counts: a marker the agent types in its own words is not a receipt.
      if (item?.type === "tool_result") {
        for (const m of JSON.stringify(item.content ?? "").matchAll(MARK)) {
          const r = verify(m[1]);
          if (r && (r.pass ? "PASS" : "FAIL") === m[2]) receipts.push({ i, ...r });
        }
      }
    }
  });
  return { lastChange, receipts };
}

function claimWithoutProof(text) {
  const doneWord = text.replace(NEGATED, "").match(CLAIM)?.[0];
  const blockWord = text.match(BLOCKER)?.[0];
  if (!doneWord && !blockWord) return null;
  const { lastChange, receipts } = proofState(readTranscript());
  if (doneWord && !receipts.some((r) => r.pass && r.i > lastChange))
    return (
      `the message says "${doneWord}", but no passing check has run since the last change, so it is not proven. ` +
      `Run one that would fail if the claim were false: node .claude/hooks/check.mjs "what it proves" -- <command>. ` +
      `If you can't, rewrite the message to say plainly what is not checked.`
    );
  if (blockWord && !receipts.length)
    return (
      `the message reports a blocker ("${blockWord}"), but no check in this session proved it. ` +
      `Probe it first, for example: node .claude/hooks/check.mjs "repo is public" -- bash -c '[ "$(gh api repos/OWNER/REPO --jq .private)" = false ]'. ` +
      `If you can't, say plainly that it is not checked.`
    );
  return null;
}

function stop() {
  const entries = readTranscript();
  let text = input.last_assistant_message;
  if (typeof text !== "string") {
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e.type !== "assistant") continue;
      const parts = (e.message?.content ?? []).filter((x) => x?.type === "text").map((x) => x.text);
      if (parts.length) {
        text = parts.join("\n");
        break;
      }
    }
  }
  const r = claimWithoutProof(text ?? "");
  if (r) console.log(JSON.stringify({ decision: "block", reason: `Kookie safety guard: ${r}` }));
}

if (MODE === "pre") pre();
else if (MODE === "post") post();
else if (MODE === "stop") stop();
