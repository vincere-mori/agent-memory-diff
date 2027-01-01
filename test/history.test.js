import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createFixture } from "../examples/fixture.js";
import { analyze } from "../src/history.js";
import { locate } from "../src/symbols.js";
import { discussions } from "../src/github.js";
import pkg from "../package.json" with { type: "json" };

const file = "mobile.ts";
const symbol = "calculateViewportHeight";
let repo;
before(() => { repo = createFixture(); });
after(() => { if (repo) rmSync(repo, { recursive: true, force: true }); });

test("only returns changes to the selected function and separates tests", async () => {
  const r = await analyze(repo, { file, symbol });
  assert.equal(r.commits.length, 3);
  assert.equal(r.regressionMentions, 1);
  assert.equal(r.commits[0].date, "2026-04-02");
  assert.match(r.commits[0].message, /On iOS/);
  assert.equal(r.commits[0].delta.removed[0].trim(), "return window.innerHeight;");
  assert.match(r.commits[0].delta.added[0], /visualViewport/);
  assert.equal(r.commits[1].date, "2026-03-14");
  assert.deepEqual(r.tests, [{ file: "tests/mobile/keyboard.spec.ts",
    mentionsSymbol: true, matchesModule: false, changedWith: [r.commits[0].sha],
    cases: ["uses the visible viewport when typing"] }]);
  assert.deepEqual(r.discussions, []);
});

test("handles arrows, line targets, revision, limits and raw ranges", async () => {
  const other = await analyze(repo, { file, line: 5 });
  assert.equal(other.target.name, "unrelated");
  assert.equal(other.commits.length, 2);
  const old = await analyze(repo, { file, range: "1:3", ref: "HEAD~1", limit: 1 });
  assert.equal(old.hasMore, true);
  assert.equal(old.commits[0].date, "2026-03-14");
  assert.equal(old.tests.length, 0);
});

test("rejects invalid queries without reading other files", async () => {
  for (const args of [{ file: "../x", line: 2 }, { file, symbol, line: 2 },
    { file, symbol: "missing" }, { file, range: "1:6" }, { file, range: "0:1" },
    { file, line: 4 }, { file, line: 2, limit: 500 }])
    await assert.rejects(analyze(repo, args));
});

test("ambiguous JS methods require a class or line number", async () => {
  const s = "class A { f() {} }\nclass B { f() {} }";
  await assert.rejects(locate(s, "x.js", { symbol: "f" }), /Ambiguous/);
  assert.equal((await locate(s, "x.js", { symbol: "B.f" })).start, 2);
});

test("Python parser includes decorators and selects nested definitions", async () => {
  const s = "class A:\n    @staticmethod\n    async def f():\n        def inner():\n            pass\n        return inner";
  assert.deepEqual(await locate(s, "a.py", { symbol: "A.f" }), { name: "A.f", start: 2, end: 6 });
  assert.equal((await locate(s, "a.py", { line: 5 })).name, "A.f.inner");
});

test("GitHub follows PR and issue links and ignores unrelated review comments", async () => {
  const data = {
    "commits/abc/pulls": [{ number: 42 }],
    "issues/42": { title: "mobile", pull_request: {}, body: "Fixes #21. Other/repo#17" },
    "pulls/42/comments?per_page=100": [
      { path: file, body: "Keep keyboard visible", diff_hunk: symbol },
      { path: "elsewhere", body: "ignored", diff_hunk: symbol }
    ],
    "issues/21": { title: "iOS keyboard", comments: 2 },
    "issues/21/comments?per_page=100": [{ body: "thanks" }, { body: file + " is affected" }]
  };
  const warnings = [];
  const result = await discussions("demo/app", [{ sha: "abc", message: "fix (#42)" }], warnings,
    { file, name: symbol }, async key => data[key.slice("repos/demo/app/".length)]);
  assert.deepEqual(warnings, []);
  assert.deepEqual(result.map(x => x.number), [42, 21]);
  assert.deepEqual(result.map(x => x.comments.map(c => c.body)),
    [["Keep keyboard visible"], ["mobile.ts is affected"]]);
  assert.deepEqual(result[1].commits, ["abc"]);
});

test("GitHub failures are explicit and preserve local evidence", async () => {
  const warnings = [];
  await discussions("demo/app", [{ sha: "abc", message: "fix" }], warnings, {}, async () => { throw Error(); });
  assert.match(warnings[0], /incomplete/);
});

test("CLI emits JSON and uses committed lines if the checkout changed", () => {
  appendFileSync(join(repo, file), "// uncommitted\n");
  const raw = execFileSync(process.execPath, ["src/cli.js", "--repo", repo, file, symbol, "--json"]);
  const r = JSON.parse(raw);
  assert.match(r.warnings[0], /Uncommitted/);
  assert.equal(r.commits.length, 3);
});

test("CLI accepts editor locations and rejects conflicting targets", () => {
  const cli = (...args) => execFileSync(process.execPath,
    ["src/cli.js", "--repo", repo, ...args], { encoding: "utf8", stdio: "pipe" });
  assert.equal(cli("--version").trim(), pkg.version);
  for (const location of [file + ":2", file + ":2:13"]) {
    const report = JSON.parse(cli(location, "--limit", "1", "--json"));
    assert.equal(report.target.name, symbol);
    assert.equal(report.commits.length, 1);
  }
  assert.throws(() => cli(file + ":2", "--line", "1"), /FILE:LINE/);
  assert.throws(() => cli(file + ":2", symbol), /FILE:LINE/);
});

test("CLI demo works outside a checkout and ignores inherited Git paths", () => {
  const output = execFileSync(process.execPath, [resolve("src/cli.js"), "demo", "--json"], {
    cwd: join(repo, ".."),
    env: { ...process.env, GIT_DIR: join(repo, "missing", ".git"), GIT_WORK_TREE: join(repo, "missing") }
  });
  const report = JSON.parse(output);
  assert.equal(report.target.name, symbol);
  assert.equal(report.regressionMentions, 1);
  assert.equal(report.tests[0].file, "tests/mobile/keyboard.spec.ts");
});

test("project skills install without overwriting local instructions", () => {
  const install = agent => execFileSync(process.execPath,
    ["src/cli.js", "install-skill", agent, "--repo", repo], { stdio: "pipe" });
  const original = readFileSync("skills/agent-memory-diff/SKILL.md", "utf8");
  for (const [agent, folder] of [["codex", ".agents"], ["claude-code", ".claude"],
    ["cursor", ".cursor"], ["copilot", ".github"]]) {
    install(agent);
    const dest = join(repo, folder, "skills", "agent-memory-diff", "SKILL.md");
    assert.equal(readFileSync(dest, "utf8"), original);
    appendFileSync(dest, "custom");
    assert.throws(() => install(agent), /EEXIST/);
    assert.equal(readFileSync(dest, "utf8"), original + "custom");
  }
  assert.throws(() => install("../other"), /Choose/);
});

test("MCP client can discover and query a read-only tool", async () => {
  const client = new Client({ name: "smoke", version: "1.0" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [resolve("src/cli.js"), "mcp", "--repo", repo]
    }));
    const { tools } = await client.listTools();
    assert.equal(tools[0].name, "explain_history");
    assert.deepEqual(tools[0].annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    });
    const query = { name: "explain_history", arguments: { file, symbol } };
    const answer = await client.callTool(query);
    assert.match(answer.content[0].text, /Safari keyboard regression/);
    assert.doesNotMatch(answer.content[0].text, /unrelated regression/);
    assert.deepEqual(await client.callTool(query), answer);
    const bad = await client.callTool({ name: "explain_history", arguments: { file: "../x", symbol } });
    assert.equal(bad.isError, true);
  } finally {
    await client.close();
  }
});

test("GitHub mode declares network access and keeps history queries read-only", async () => {
  const client = new Client({ name: "smoke", version: "1.0" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [resolve("src/cli.js"), "mcp", "--repo", repo, "--github", "example/project"]
    }));
    const { tools } = await client.listTools();
    assert.deepEqual(tools[0].annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    });
  } finally {
    await client.close();
  }
});
