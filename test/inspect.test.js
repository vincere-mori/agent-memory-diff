import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join,resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createFixture } from "../examples/fixture.js";
import { analyze } from "../src/history.js";
import { staged, impact, riskMap, recovery } from "../src/inspect.js";
import { discussions } from "../src/github.js";

const query={file:"mobile.ts",symbol:"calculateViewportHeight"};
const oldTest="tests/mobile/keyboard.spec.ts";
function fixture(t) {
  const cwd=createFixture();
  t.after(()=>rmSync(cwd,{recursive:true,force:true,maxRetries:3}));
  const git=(...args)=>execFileSync("git",["-c","user.name=Fixture","-c","user.email=test@example.invalid",
    "-c","commit.gpgsign=false","-c","core.hooksPath=.no-hooks","-c","core.autocrlf=false",...args],{cwd,encoding:"utf8"});
  const cli=(...args)=>spawnSync(process.execPath,[resolve("src/cli.js"),...args],{cwd,encoding:"utf8"});
  return {cwd,git,cli};
}

test("pre-commit reads the index even when the worktree tells the opposite story",async t=>{
  const {cwd,git,cli}=fixture(t);
  const path=join(cwd,query.file);
  const good=readFileSync(path,"utf8");
  writeFileSync(path,good.replace("window.visualViewport?.height ?? ",""));
  assert.equal((await staged(cwd)).checked,0);
  git("add",query.file);
  writeFileSync(path,good);
  const before=git("write-tree");
  const run=cli("check","--staged","--json");
  assert.equal(run.status,2,run.stderr);
  assert.deepEqual(JSON.parse(run.stdout).findings[0].tests,[oldTest]);
  assert.equal(git("write-tree"),before);
  assert.equal(readFileSync(path,"utf8"),good);
  git("add",query.file);
  assert.equal(cli("check","--staged").status,0);
});

test("moves are deduplicated and missing tests require explicit non-overwriting recovery",async t=>{
  const {cwd,git,cli}=fixture(t);
  const source=git("show","HEAD:"+oldTest);
  git("mv",oldTest,"keyboard.test.ts");
  git("commit","-qm","move test");
  const moved=await analyze(cwd,query);
  assert.deepEqual(moved.tests.map(t=>t.file),["keyboard.test.ts"]);
  assert.equal(moved.archived.length,0);
  git("rm","-q","keyboard.test.ts");
  git("commit","-qm","retire test");
  const r=await analyze(cwd,query);
  assert.equal(r.tests.length,0);
  assert.equal(r.archived[0].file,oldTest);
  assert.equal((await recovery(cwd,query,oldTest)).source,source);
  assert.ok(!existsSync(join(cwd,oldTest)));
  await assert.rejects(recovery(cwd,query,"not-a-test.ts",true));
  const args=["recover",query.file,query.symbol,"--test",oldTest,"--restore"];
  const out=cli(...args);
  assert.equal(out.status,0,out.stderr);
  assert.equal(readFileSync(join(cwd,oldTest),"utf8"),source);
  writeFileSync(join(cwd,oldTest),"mine");
  assert.equal(cli(...args).status,1);
  assert.equal(readFileSync(join(cwd,oldTest),"utf8"),"mine");
  assert.equal(git("diff","--cached","--name-only"),"");
});

test("risk and impact show evidence at the selected revision",async t=>{
  const {cwd,git}=fixture(t);
  writeFileSync(join(cwd,"view.ts"),"function size() {\n return calculateViewportHeight();\n}\n");
  git("add","view.ts");git("commit","-qm","add caller");
  const map=await riskMap(cwd,{file:query.file});
  assert.equal(map.functions[0].name,query.symbol);
  assert.equal(map.functions[0].regressions,1);
  assert.deepEqual((await impact(cwd,query)).references,[{file:"view.ts",line:2,inside:"size"}]);
  assert.deepEqual((await impact(cwd,{...query,ref:"HEAD~1"})).references,[]);
  await assert.rejects(riskMap(cwd,{file:"../foo.ts"}));
});

test("GitHub follows page two and flags truncation",async()=>{
  const comments=Array.from({length:100},()=>({body:"unrelated"}));
  const run=async cap=>{
    const warnings=[];
    const rows=await discussions("test/repo",[{sha:"abc",message:"fix #5"}],warnings,query,async path=>{
      if(path.includes("/commits/"))return [];
      if(!path.includes("comments"))return {comments:101};
      return !cap && path.includes("&page=2")?[{body:query.file}]:comments;
    });
    return {rows,warnings};
  };
  assert.equal((await run(false)).rows[0].comments[0].body,query.file);
  assert.match((await run(true)).warnings[0],/page limit/);
});

test("all MCP tools are read-only and return structured evidence",async t=>{
  const {cwd,git}=fixture(t);
  const client=new Client({name:"release",version:"1.0"});
  t.after(()=>client.close());
  await client.connect(new StdioClientTransport({command:process.execPath,args:[resolve("src/cli.js"),"mcp","--repo",cwd]}));
  const {tools}=await client.listTools();
  assert.equal(tools.length,5);
  for (const tool of tools) {
    assert.deepEqual(tool.annotations,{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false});
    const args=tool.name==="check_staged"?{}:tool.name==="risk_map"?{file:query.file}:{...query,ref:"HEAD~1"};
    const r=await client.callTool({name:tool.name,arguments:args});
    assert.ok(!r.isError,r.content[0].text);
    assert.ok(r.structuredContent);
    if(tool.name==="explain_history")assert.equal(r.structuredContent.revision,git("rev-parse","HEAD~1").trim());
  }
  assert.equal(git("status","--porcelain"),"");
});
