#!/usr/bin/env node
import { constants, copyFileSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };
import { analyze } from "./history.js";
import { formatReport } from "./format.js";

const help = `AgentMemory Diff - check a function's Git history before editing.

agent-memory-diff demo [--json]
agent-memory-diff FILE [SYMBOL] [options]
agent-memory-diff check --staged [--json]
agent-memory-diff recover FILE SYMBOL [--test PATH [--restore]]
agent-memory-diff risk FILE [--ref REV]
agent-memory-diff impact FILE SYMBOL [--ref REV]
agent-memory-diff mcp --repo PATH [--github OWNER/REPO]
agent-memory-diff install-skill codex|claude-code|cursor|copilot [--repo PATH]

Examples:
  agent-memory-diff src/mobile.ts calculateViewportHeight
  agent-memory-diff src/app.py:32 --json
  agent-memory-diff src/lib.rs --range 10:30 --ref HEAD~1

FILE is relative to the repository root. Use Class.method for duplicate names.
  --repo PATH         Project directory (default: current directory)
  --line N            Find the enclosing JS/TS/Python function
  --range START:END   Inclusive lines, any text file
  --ref REV           Committed revision (default: HEAD)
  --limit N           Latest 1-50 changes (default: 12)
  --github OWNER/REPO Fetch linked GitHub discussions using gh
  --json              Print machine-readable output
  -v, --version       Print the installed version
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
      staged: { type: "boolean" }, restore: { type: "boolean" }, test: { type: "string" },
      repo: { type: "string", default: "." }, ref: { type: "string" },
      line: { type: "string" }, range: { type: "string" }, limit: { type: "string" },
      github: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" }
    }
  });
  let [file, symbol] = positionals;
  if (values.version) return console.log(pkg.version);
  if (values.help || !file) return console.log(help);
  const command = ["check","impact","recover","risk"].includes(file) ? file : null;
  if (command) {
    const { staged, riskMap, impact, recovery, describe } = await import("./inspect.js");
    const {repo, ref, line, range, json} = values;
    const allowed = ["repo","json",...(command==="check" ? ["staged"] : ["ref","limit"]),
      ...(["impact","recover"].includes(command) ? ["line","range"] : []),...(command==="recover" ? ["test","restore"] : [])];
    if (Object.keys(values).some(k=>!allowed.includes(k)) || positionals.length > (command==="check" ? 1 : command==="risk" ? 2 : 3))
      throw new Error("Unexpected option or argument for " + command);
    if(command==="check" && !values.staged) throw new Error("Use check --staged");
    const query={file:positionals[1], symbol:positionals[2], ref, range,
      line:line===undefined ? undefined : Number(line),limit:values.limit===undefined ? undefined : Number(values.limit)};
    const report = command==="check" ? await staged(repo)
      : command==="risk" ? await riskMap(repo,query)
      : command==="impact" ? await impact(repo,query)
      : await recovery(repo,query,values.test,values.restore);
    console.log(json ? JSON.stringify(report,null,2) : describe(report));
    if (report.findings?.length) process.exitCode=2;
    else if (report.limited) process.exitCode=3;
    return;
  }
  if (values.staged || values.restore || values.test !== undefined) throw new Error("Use check or recover. See --help.");
  if (positionals.length > 2) throw new Error("Too many arguments. See --help.");
  if (file === "demo" && !symbol && !values.line && !values.range) {
    if (Object.keys(values).some(key => !["repo", "json"].includes(key)))
      throw new Error("The demo runs locally. Use demo or demo --json.");
    return import("../examples/demo.js");
  }
  if (file === "install-skill") return installSkill(values.repo, symbol);
  if (file === "mcp" && !symbol) {
    const { serve } = await import("./mcp.js");
    return serve(values.repo, values.github);
  }
  const location = /^(.+?):(\d+)(?::\d+)?$/.exec(file);
  if (location) {
    if (symbol || values.line !== undefined || values.range !== undefined)
      throw new Error("Use FILE:LINE on its own, without a symbol, --line or --range.");
    file = location[1];
    values.line = location[2];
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
