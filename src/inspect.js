import { openRepo, analyze } from "./history.js";
import { functionsIn } from "./symbols.js";
import { lstat, open, mkdir } from "node:fs/promises";
import path from "node:path";

function checkedPath(root, input) {
  if (!input || /[\r\n\0]/.test(input)) throw new Error("Expected a repository file");
  const file = path.relative(root, path.resolve(root, input)).split(path.sep).join("/");
  if (!file || file === ".." || file.startsWith("../") || path.isAbsolute(file)) throw new Error("File outside repository");
  return file;
}

const normalize = lines => lines.map(line => line.trim()).filter(Boolean).join("\n");
const isGuard = /^(if\b|unless\b|assert\b|throw\b|raise\b|guard\b|require\()/;
const excluded = /(^|\/)(tests?|__tests__|specs?|vendor|node_modules|dist|build|coverage)\/|(^|\/)(test_|spec_)|[._-](test|spec)s?\.|\.(lock|map|svg|md|mdx|txt)$|lock\.json$/i;

export async function staged(repo) {
  const {git} = await openRepo(repo);
  const findings = [], warnings = new Set();
  const diff = ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color", "-M", "-l200"];
  if ((await git(["ls-files","-u","-z"])).length) throw new Error("Resolve merge conflicts before checking staged changes.");
  const fields = (await git([...diff, "--name-status", "-z", "--diff-filter=MRD", "--"])).split("\0");
  let files = 0, checked = 0;
  for (let i=0; fields[i];) {
    const status = fields[i++], original = fields[i++];
    const file = status.startsWith("R") ? fields[i++] : original;
    if (excluded.test(original) || excluded.test(file) || status === "R100") continue;
    if (files === 30 || checked >= 24) {warnings.add("Review budget reached."); break;}
    files++;
    const paths = [...new Set([original,file])].map(p => ":(literal)" + p);
    const patch = await git([...diff, "-U0", "--", ...paths]);
    if (/^Binary files |^(?:old|new|deleted file) mode (?:120000|160000)/m.test(patch)) {
      warnings.add("A binary file, link or submodule was skipped."); continue;
    }
    for (const part of patch.split(/^@@ /m).slice(1)) {
      const m = /^-(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(part);
      if (!m) continue;
      const lines = part.split("\n").slice(1);
      const before = lines.filter(l=>l.startsWith("-")).map(l=>l.slice(1));
      const after = lines.filter(l=>l.startsWith("+")).map(l=>l.slice(1));
      const removed = normalize(before), added = normalize(after);
      if (removed === added) continue;
      if (before.length>5 || after.length>5 || checked>=24 || !Number(m[1])) {
        warnings.add("Some changes exceeded the range or size limits."); continue;
      }
      if (!before.length) {
        const text = await git(["cat-file","blob","HEAD:"+original]);
        if (Number(m[1]) >= text.replace(/\n$/,"").split("\n").length) {
          warnings.add("An insertion at a file boundary could not be traced."); continue;
        }
      }
      const end = Number(m[1]) + (before.length ? before.length - 1 : 1);
      const r = await analyze(repo,{file:original,range:m[1]+":"+end,limit:12});
      checked++;
      if (r.shallowBoundary || r.hasMore) warnings.add("Earlier history may be missing.");
      for (const c of r.commits) {
        if (c.kind === "change") continue;
        if (c.delta.truncated || [...c.delta.removed,...c.delta.added].some(l=>l.endsWith("…"))) {
          warnings.add("Some earlier patches were too large."); continue;
        }
        if (normalize(c.delta.added)!==removed || normalize(c.delta.removed)!==added) continue;
        if (!added && !isGuard.test(removed)) continue;
        if (!added && !(await git(["rev-list","--parents","-n","1",c.sha])).trim().includes(" ")) continue;
        findings.push({file,line:added ? Number(m[2]) : Number(m[1]),sha:c.sha,
          reason:added ? "restored code" : "removed guard",title:c.message.split("\n")[0],
          tests:r.tests.filter(t=>t.changedWith.includes(c.sha)).map(t=>t.file),
          historical:r.archived.filter(t=>t.changedWith.includes(c.sha)).map(t=>t.file)});
        break;
      }
    }
  }
  return { files, checked, findings, warnings:[...warnings], limited:warnings.size>0 };
}

export async function riskMap(repo, { file:input, ref="HEAD", limit=12 }) {
  const {root,git}=await openRepo(repo);
  const file=checkedPath(root,input);
  const revision=(await git(["rev-parse","--verify","--end-of-options",ref+"^{commit}"])).trim();
  if (!Number.isInteger(limit) || limit<1 || limit>50) throw new Error("Limit must be 1 to 50");
  const rows=await functionsIn(await git(["cat-file","blob",revision+":"+file]),file);
  const functions=[], warnings=new Set();
  if(rows.length>30) warnings.add("Only the first 30 functions were inspected.");
  for (const target of rows.slice(0,30)) {
    const r=await analyze(root,{file,ref:revision,range:target.start+":"+target.end,limit});
    const fixes=r.commits.filter(c=>c.kind==="fix-mention").length;
    const regressions=r.regressionMentions;
    functions.push({...target,fixes,regressions,changes:r.commits.length,limited:r.hasMore||r.shallowBoundary});
    if (r.shallowBoundary) warnings.add("Shallow history.");
  }
  functions.sort((a,b)=>b.regressions-a.regressions || b.fixes-a.fixes || b.changes-a.changes || a.start-b.start);
  return {file,revision,functions,warnings:[...warnings]};
}

export async function impact(repo, query) {
  const {git}=await openRepo(repo);
  const {file,target,revision,tests,warnings}=await analyze(repo,query);
  const name=target.name?.split(".").at(-1);
  if (!name) throw new Error("Select a named symbol or a line inside a function.");
  const hits=await git(["grep","-n","-I","-z","-F","-w","-e",name,revision,"--",
    "*.ts","*.tsx","*.js","*.jsx","*.py","*.mjs","*.cjs","*.mts","*.cts"],true);
  const references=[], sources=new Map();
  for(const match of hits.matchAll(/([^\0]+)\0(\d+)\0([^\n]*)\n/g)) {
    const p=match[1].slice(revision.length+1), line=Number(match[2]);
    if(excluded.test(p) || (p===file && line>=target.start && line<=target.end)) continue;
    if (references.length>=40 || (!sources.has(p) && sources.size>=15)) {
      warnings.push("Reference limit reached."); break;
    }
    if(!sources.has(p)) {
      const source=await git(["cat-file","blob",revision+":"+p]);
      sources.set(p,await functionsIn(source,p).catch(()=>[]));
    }
    const caller=sources.get(p).filter(t=>t.start<=line && t.end>=line).sort((a,b)=>(a.end-a.start)-(b.end-b.start))[0];
    references.push({file:p,line,inside:caller?.name || null});
  }
  return {file,revision,target,references,tests:tests.map(t=>t.file),warnings};
}

export async function recovery(repo, query, test, restore=false) {
  const {root,git}=await openRepo(repo);
  const r=await analyze(repo,query);
  const result={revision:r.revision,archived:r.archived,warnings:r.warnings};
  if (!test && !restore) return result;
  const candidate=r.archived.find(t=>t.file===test);
  if (!candidate) throw new Error("Choose an exact historical test path with --test.");
  const {file,sha}=candidate;
  const mode=await git(["ls-tree",sha,"--",":(literal)"+file]);
  if(!/^100(644|755) blob/.test(mode)) throw new Error("Only regular test files can be recovered.");
  const source=await git(["cat-file","blob",sha+":"+file]);
  if(source.length > 128000) throw new Error("Historical test is too large to preview safely.");
  if(source.includes("\0") || source.includes("\ufffd")) throw new Error("Expected a UTF-8 text test.");
  if (!restore) return {...result,file,sha,source};
  if (query.ref && query.ref!=="HEAD") throw new Error("Restore only at HEAD.");
  if (checkedPath(root,file)!==file || file.split("/").some(p=>!p || /^\.git$/i.test(p) || /[:\\]/.test(p)))
    throw new Error("Unsafe test path.");
  if ((await git(["ls-files","-z","--",":(literal)"+file])).length) throw new Error("Test already in index.");
  let dir=root;
  for(const part of file.split("/").slice(0,-1)) {
    dir=path.join(dir,part);
    try { await mkdir(dir); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    const stat=await lstat(dir);
    if(!stat.isDirectory()||stat.isSymbolicLink()) throw new Error("Refusing non-directory or link.");
  }
  const out=await open(path.join(root,file),"wx",0o600);
  try { await out.writeFile(source); } finally { await out.close(); }
  return {...result,restored:file,sha};
}

export function describe(result) {
  const out=result.warnings.map(w=>"! "+w);
  if(result.findings) {
    out.push("Staged changes checked: "+result.checked+" ranges in "+result.files+" files. Possible regressions: "+result.findings.length);
    for(const f of result.findings) out.push(f.file+":"+f.line+"  "+f.reason+"  "+f.sha.slice(0,8)+"  "+f.title,
      ...f.tests.map(t=>"  Test: "+t),...f.historical.map(t=>"  Historical: "+t));
  } else if(result.references) {
    out.push("Possible references (name matches, not a call graph)",...result.references.map(t=>t.file+":"+t.line+"  "+(t.inside||"module scope")),...result.tests.map(t=>"Test: "+t));
  } else if (result.functions) {
    out.push("Regression / fix mentions / changes   Function",...result.functions.map(f=>[f.regressions,f.fixes,f.changes+(f.limited?"+":""),f.name+" @ "+f.start].join("  ")));
  } else if (result.restored) out.push("Recovered without staging: "+result.restored);
  else if ("source" in result) out.push(result.source);
  else out.push(result.archived.length?"Missing historical tests":"No missing historical tests found.",
    ...result.archived.map(t=>t.file+" @ "+t.sha.slice(0,8)+"  "+t.cases.join(", ")));
  return out.join("\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,"");
}
