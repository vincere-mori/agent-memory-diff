#!/usr/bin/env node
import { constants, copyFileSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { analyze } from "./history.js";
import { formatReport } from "./format.js";

const help = `agent-memory-diff FILE [SYMBOL] [options]
agent-memory-diff mcp --repo PATH [--github OWNER/REPO]
agent-memory-diff install-skill codex|claude-code|cursor|copilot [--repo PATH]

Examples:
  agent-memory-diff src/mobile.ts calculateViewportHeight
  agent-memory-diff src/app.py --line 32 --json
  agent-memory-diff src/lib.rs --range 10:30 --ref HEAD~1

FILE is relative to the repository root. Use Class.method for duplicate names.
  --repo PATH         Project directory (default: current directory)
  --line N            Find the enclosing JS/TS/Python function
  --range START:END   Inclusive lines, any text file
  --ref REV           Committed revision (default: HEAD)
  --limit N           Latest 1-50 changes (default: 12)
  --github OWNER/REPO Fetch linked GitHub discussions using gh
  --json              Print machine-readable output
  --help              Show this help`;

function installSkill(repo, agent) {
  const roots = { codex: ".agents", "claude-code": ".claude", cursor: ".cursor", copilot: ".github" };
  if (!Object.hasOwn(roots, agent)) throw new Error("Choose codex, claude-code, cursor or copilot");

  let dir = repo;
  for (const part of [roots[agent], "skills", "agent-memory-diff"]) {
    dir = join(dir, part);
    const existing = lstatSync(dir, { throwIfNoEntry: false });
    if (!existing) mkdirSync(dir);
    else if (!existing.isDirectory()) throw new Error("Expected a directory at " + dir);
  }
  const dest = join(dir, "SKILL.md");
  const source = new URL("../skills/agent-memory-diff/SKILL.md", import.meta.url);
  copyFileSync(source, dest, constants.COPYFILE_EXCL);
  console.log("Installed " + dest);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: "string", default: "." }, ref: { type: "string" },
      line: { type: "string" }, range: { type: "string" }, limit: { type: "string" },
      github: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" }
    }
  });
  const [file, symbol] = positionals;
  if (values.help || !file) return console.log(help);
  if (positionals.length > 2) throw new Error("Too many arguments. See --help.");
  if (file === "install-skill") return installSkill(values.repo, symbol);
  if (file === "mcp" && !symbol) {
    const { serve } = await import("./mcp.js");
    return serve(values.repo, values.github);
  }
  const report = await analyze(values.repo, {
    file, symbol, ref: values.ref, range: values.range,
    line: values.line === undefined ? undefined : Number(values.line),
    limit: values.limit === undefined ? undefined : Number(values.limit)
  }, values.github);
  console.log(values.json ? JSON.stringify(report, null, 2) : formatReport(report));
}

main().catch(error => {
  console.error("agent-memory-diff: " + error.message);
  process.exitCode = 1;
});
