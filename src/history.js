import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { locate } from "./symbols.js";
import { discussions } from "./github.js";

const exec = promisify(execFile);
const testPath = /(^|\/)(__tests__|tests?|specs?)\/|(^|\/)(test_|spec_)|[._-](spec|tests?)[.]/i;
const regression = /\bregress(?:ion|ions|ed|es)?\b|регресси|сломал[аио]?сь|перестал[аои]? работать/iu;
const fix = /\b(?:fix(?:ed|es|ing)?|bugfix|hotfix|workaround|broken|broke|crash(?:es|ed)?)\b|исправ|почин|обход|сломал|падени/iu;
const cap = (s, n) => s.length > n ? s.slice(0, n - 1) + "…" : s;

export function classify(text) {
  if (/^revert\b|this reverts commit|^откат/iu.test(text)) return "revert";
  if (regression.test(text)) return "regression-mention";
  if (fix.test(text)) return "fix-mention";
  return "change";
}

function parseLog(raw) {
  const parts = raw.split("\0");
  const commits = [];
  for (let i = 1; i + 3 < parts.length; i += 4) {
    const [sha, date, body, patch] = parts.slice(i, i + 4);
    const message = body.trim();
    const lines = patch.split("\n").filter(x => /^[+-]/.test(x) && !/^(---|\+\+\+) /.test(x));
    const changes = sign => lines.filter(x => x.startsWith(sign)).map(x => cap(x.slice(1), 180));
    const removed = changes("-");
    const added = changes("+");
    commits.push({
      sha, date, kind: classify(message), message: cap(message, 1600),
      delta: { removed: removed.slice(0, 5), added: added.slice(0, 5),
        truncated: removed.length > 5 || added.length > 5 }
    });
  }
  return commits;
}

export function changedCases(patch) {
  const cases = [];
  for (const line of patch.split("\n")) {
    const match = line.match(/^\+\s*(?:async\s+)?(?:def\s+(test\w*)\s*\(|(?:it|test|describe)(?:\.\w+)?\(\s*["'\x60]([^"'\x60]+)|func\s+(Test\w+)\s*\()/);
    if (match) cases.push(cap(match[1] || match[2] || match[3], 140));
  }
  return [...new Set(cases)].slice(0, 4);
}

async function relatedTests(git, ref, name, commits, sourceFile, warnings) {
  const tests = new Map();
  const moduleName = path.parse(sourceFile).name.toLowerCase();
  const entry = file => {
    if (!tests.has(file)) {
      const base = path.parse(file).name.toLowerCase().replace(/^test_/, "").replace(/[._-](spec|tests?)$/, "");
      tests.set(file, { file, mentionsSymbol: false, matchesModule: base === moduleName, changedWith: [], cases: [] });
    }
    return tests.get(file);
  };
  if (name) {
    const match = await git(["grep", "-I", "-l", "-z", "-F", "-w", "-e", name.split(".").at(-1), ref,
      "--", ":(glob)**/test*/**", ":(glob)**/__tests__/**", ":(glob)**/spec*/**",
      ":(glob)**/*.test.*", ":(glob)**/*.spec.*", ":(glob)**/*_test.*", ":(glob)**/test_*"], true);
    for (const result of match.split("\0").filter(Boolean)) {
      const file = result.slice(ref.length + 1);
      if (testPath.test(file)) entry(file).mentionsSymbol = true;
    }
  }
  for (const commit of commits) {
    const names = await git(["diff-tree", "--no-commit-id", "-r", "-z", "--name-only", "--no-renames",
      "--diff-filter=AM", commit.sha]);
    const files = names.split("\0").filter(file => testPath.test(file));
    if (files.length > 15) {
      commit.bulkTestsSkipped = files.length;
      continue;
    }
    for (const file of files) entry(file).changedWith.push(commit.sha);
  }
  // Historical paths may have been moved or removed since the fix.
  const missing = [...tests.values()].filter(t => !t.mentionsSymbol);
  const archived = [];
  const changes = new Map();
  for (let i = 0; i < missing.length; i += 30) {
    const batch = missing.slice(i, i + 30);
    const present = new Set((await git(["ls-tree", "-rz", "--name-only", ref, "--",
      ...batch.map(t => ":(literal)" + t.file)])).split("\0"));
    for (const t of batch) {
      if (present.has(t.file)) continue;
      tests.delete(t.file);
      const sha = t.changedWith[0];
      if (!changes.has(sha) && changes.size < 8) {
        const raw = await git(["diff", "--no-ext-diff", "--no-textconv", "--name-status", "-z",
          "-M", "-l200", "--diff-filter=R", sha, ref, "--"]);
        const fields = raw.split("\0");
        const moved = new Map();
        for (let j = 0; fields[j]; j += 3) moved.set(fields[j+1], fields[j+2]);
        changes.set(sha, moved);
      }
      const to = changes.get(sha)?.get(t.file);
      if (to && testPath.test(to)) {
        const current = entry(to);
        current.previousFile = t.file;
        current.changedWith = [...new Set([...current.changedWith,...t.changedWith])];
      } else {
        archived.push({ ...t, sha });
      }
    }
  }
  if (archived.length) warnings.push("Historical test paths are missing at this revision. Check for moves before recovering a file.");
  if (archived.length > 20) warnings.push("Only the first 20 historical test paths are shown.");
  const ranked = [...tests.values()].sort((a, b) => Number(b.mentionsSymbol) - Number(a.mentionsSymbol) ||
    Number(b.matchesModule) - Number(a.matchesModule) || b.changedWith.length - a.changedWith.length ||
    a.file.localeCompare(b.file));
  for (const t of [...ranked.slice(0, 8), ...archived.slice(0, 4)]) {
    const sha = t.changedWith[0];
    if (!sha) continue;
    const patch = await git(["show", "--no-ext-diff", "--no-textconv", "--format=", "-U0",
      sha, "--", ":(literal)" + (t.previousFile || t.file)]);
    t.cases = changedCases(patch);
  }
  return { tests: ranked, archived: archived.slice(0,20) };
}

export async function openRepo(repo) {
  async function git(args, grep = false, cwd = root) {
    try {
      const { stdout } = await exec("git", ["--no-pager", "-c", "color.ui=false", ...args], {
        cwd, windowsHide: true, maxBuffer: 12 * 1024 * 1024, timeout: 30000,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" }
      });
      return stdout;
    } catch (error) {
      if (grep && error.code === 1 && !error.stderr) return "";
      throw new Error(error.stderr?.trim() || error.message);
    }
  }
  const root = (await git(["rev-parse", "--show-toplevel"], false, path.resolve(repo))).trimEnd();
  return {git, root};
}

export async function analyze(repo, query, github) {
  const {git, root} = await openRepo(repo);
  const { file: input, ref = "HEAD", limit = 12 } = query;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("Limit must be 1 to 50");
  if (!input || input.includes("\0") || /[\r\n]/.test(input)) throw new Error("Expected a file path");
  const file = path.relative(root, path.resolve(root, input)).split(path.sep).join("/");
  if (!file || file === ".." || file.startsWith("../") || path.isAbsolute(file))
    throw new Error("File must be inside the repository");
  if (typeof ref !== "string" || !ref || /[\r\n\0]/.test(ref) || ref.length>255)
    throw new Error("Expected a short Git revision");
  const revision = (await git(["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"])).trim();
  const source = await git(["cat-file", "blob", revision + ":" + file]);
  if (source.includes("\0")) throw new Error("Binary files are not supported");
  const target = await locate(source, file, query);
  const warnings = [];
  if (ref === "HEAD" && (await git(["status", "--porcelain", "--untracked-files=no", "--", ":(literal)" + file])).trim())
    warnings.push("Uncommitted changes to this file are excluded. All lines refer to HEAD.");
  const shallow = (await git(["rev-parse", "--is-shallow-repository"])).trim() === "true";
  if (shallow)
    warnings.push("Shallow clone: earlier history may be missing.");
  const raw = await git(["log", "--no-ext-diff", "--no-textconv", "--no-notes", "--no-show-signature",
    "--format=%x00%H%x00%as%x00%B%x00", "-n", String(limit + 1),
    "-L", target.start + "," + target.end + ":" + file, revision]);
  const all = parseLog(raw);
  const commits = all.slice(0, limit);
  let shallowBoundary = false;
  if (shallow) {
    const shallowFile = (await git(["rev-parse","--path-format=absolute","--git-path","shallow"])).trimEnd();
    const boundaries = new Set((await readFile(shallowFile, "utf8")).trim().split(/\r?\n/));
    shallowBoundary = commits.some(c => boundaries.has(c.sha));
  }
  const { tests, archived } = await relatedTests(git, revision, target.name, commits, file, warnings);
  const links = github ? await discussions(github, commits, warnings, { ...target, file }) : [];
  if (commits.some(x => x.bulkTestsSkipped))
    warnings.push("Commits touching over 15 tests were skipped for co-change matching.");
  if (tests.length > 20) warnings.push("Only the first 20 test candidates are shown.");
  return {
    file, revision, target, hasMore: all.length > limit,
    regressionMentions: commits.filter(c => c.kind === "regression-mention").length,
    commits, tests: tests.slice(0, 20), archived, shallowBoundary, discussions: links, warnings
  };
}
