#!/usr/bin/env node
/* Check runner. The only way to earn the right to say "done", "fixed", "checked", "live",
   or to report a blocker like "it's private" or "I can't access it".

   Usage:
     node .claude/hooks/check.mjs "what this proves" -- <command> [args...]
   Example:
     node .claude/hooks/check.mjs "repo is public" -- bash -c '[ "$(gh api repos/KushagraDhawan1997/kookie-ui --jq .private)" = false ]'
     node .claude/hooks/check.mjs "dialog renders at the right size" -- node scripts/check-dialog.mjs

   It runs the command, then writes a sealed receipt: what it proves, the command, the content
   of any script it ran (kept with the receipt, so a throwaway check is never lost), the output,
   the exit code, pass or fail, the time and the git commit. The seal is a keyed hash with a key
   agents are blocked from reading, so a receipt written by hand does not verify. The last line
   it prints, "KOOKIE RECEIPT <id> PASS|FAIL", ties the receipt to the session that ran it.

   A check that cannot fail (true, echo, exit 0, sleep...) is refused: it proves nothing. */
import { spawnSync, execFileSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

export const HOME_DIR = process.env.KOOKIE_GUARD_HOME || join(homedir(), ".claude-guard");
export const RECEIPTS = join(HOME_DIR, "receipts");
const KEY = join(HOME_DIR, "key");

export function key() {
  mkdirSync(RECEIPTS, { recursive: true });
  if (!existsSync(KEY)) {
    writeFileSync(KEY, randomBytes(32).toString("hex"), { mode: 0o600 });
    chmodSync(KEY, 0o600);
  }
  return readFileSync(KEY, "utf8").trim();
}
const canon = (o) => JSON.stringify(o, Object.keys(o).sort());
export const seal = (body) => createHmac("sha256", key()).update(canon(body)).digest("hex");
export function verify(id) {
  try {
    const r = JSON.parse(readFileSync(join(RECEIPTS, `${id}.json`), "utf8"));
    const { seal: s, ...body } = r;
    return s === seal(body) && body.id === id ? body : null;
  } catch {
    return null;
  }
}

/* Commands that always pass prove nothing. */
const TRIVIAL = new Set(["true", ":", "echo", "printf", "exit", "sleep", "yes", "test", "[", "pwd", "date", "whoami"]);
function trivial(cmd) {
  const v = basename(cmd[0] ?? "");
  if (!cmd.length || TRIVIAL.has(v)) return true;
  if (["bash", "sh", "zsh"].includes(v)) {
    const i = cmd.findIndex((a) => /^-\w*c$/.test(a));
    const inner = (cmd[i + 1] ?? "").trim();
    if (i < 0) return false;
    if (/\$\(|`/.test(inner)) return false; // it runs something real inside
    return inner.split(/&&|\|\||;|\|/).every((part) => {
      const w = part.trim().split(/\s+/)[0] ?? "";
      return !w || TRIVIAL.has(basename(w));
    });
  }
  if (v === "node" && /^(-e|--eval|-p|--print)$/.test(cmd[1] ?? "") && !/require|import|fetch|readFile|spawn|exec/.test(cmd[2] ?? "")) return true;
  return false;
}

function main() {
  const argv = process.argv.slice(2);
  const sep = argv.indexOf("--");
  const claim = sep > 0 ? argv.slice(0, sep).join(" ").trim() : "";
  const cmd = sep >= 0 ? argv.slice(sep + 1) : [];
  if (!claim || !cmd.length) {
    console.error('Usage: node .claude/hooks/check.mjs "what this proves" -- <command> [args...]');
    process.exit(64);
  }
  if (trivial(cmd)) {
    console.error(`Refused: "${cmd.join(" ")}" cannot fail, so it proves nothing. Run a check that would fail if the claim were false.`);
    process.exit(65);
  }

  // Keep the content of every script file the check runs, so a throwaway check stays with its receipt.
  const scripts = {};
  for (const a of cmd.slice(1)) {
    const p = resolve(a);
    try {
      if (statSync(p).isFile() && statSync(p).size < 512 * 1024) scripts[a] = readFileSync(p, "utf8");
    } catch {}
  }

  const started = new Date().toISOString();
  const r = spawnSync(cmd[0], cmd.slice(1), { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  const exit = r.error ? 127 : r.status ?? 1;
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? String(r.error) : ""}`;

  let commit = null;
  try {
    commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {}

  const id = `${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
  const body = {
    id,
    claim,
    command: cmd,
    cwd: process.cwd(),
    commit,
    scripts,
    scriptsHash: createHash("sha256").update(canon(scripts)).digest("hex"),
    exit,
    pass: exit === 0,
    output: out.length > 20000 ? `${out.slice(0, 4000)}\n…\n${out.slice(-16000)}` : out,
    outputHash: createHash("sha256").update(out).digest("hex"),
    started,
    finished: new Date().toISOString(),
  };
  writeFileSync(join(RECEIPTS, `${id}.json`), JSON.stringify({ ...body, seal: seal(body) }, null, 2));
  console.log(`\nKOOKIE RECEIPT ${id} ${body.pass ? "PASS" : "FAIL"} (${claim})`);
  process.exit(exit);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) main();
