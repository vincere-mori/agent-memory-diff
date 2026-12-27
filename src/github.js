import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
async function api(endpoint) {
  const { stdout } = await run("gh", ["api", "--hostname", "github.com", endpoint], {
    windowsHide: true, timeout: 9000, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: "1" }
  });
  return JSON.parse(stdout);
}

const excerpt = text => String(text || "").replace(/\s+/g, " ").trim().slice(0, 400);

export async function discussions(repo, commits, warnings, target, get = api) {
  if (!/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(repo) || /\/\.{1,2}$/.test(repo))
    throw new Error("Expected --github OWNER/REPO");
  const base = "repos/" + repo;
  const queue = new Map();
  function add(number, sha) {
    if (!queue.has(number)) queue.set(number, new Set());
    queue.get(number).add(sha);
  }
  function refs(text, sha) {
    for (const match of text.matchAll(/(?:^|[\s([])#([1-9]\d*)\b/gm)) add(Number(match[1]), sha);
    for (const match of text.matchAll(/https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/(?:pull|issues)\/(\d+)/g)) {
      if (match[1].toLowerCase() === repo.toLowerCase()) add(Number(match[2]), sha);
    }
  }
  for (const c of commits) refs(c.message, c.sha);
  const results = [];
  const symbol = target.name?.split(".").at(-1);
  const relevant = text => Boolean(text && (text.includes(target.file) || (symbol && text.includes(symbol))));
  let failed = false;
  function problem(error) {
    if (!failed) warnings.push("GitHub results incomplete. " + (error.code === "ENOENT"
      ? "Install GitHub CLI (gh)." : "Check gh auth status, repository access, API limits and connectivity."));
    failed = true;
  }
  try {
    for (const c of commits.slice(0, 3)) {
      const prs = await get(base + "/commits/" + c.sha + "/pulls");
      for (const pr of prs) add(pr.number, c.sha);
    }
  } catch (error) {
    problem(error);
  }
  let attempts = 0;
  for (const [number, sources] of queue) {
    if (++attempts > 5) {
      warnings.push("Only the first 5 linked GitHub discussions were inspected.");
      break;
    }
    try {
      const thread = await get(base + "/issues/" + number);
      const item = {
        type: thread.pull_request ? "PR" : "Issue", number, url: thread.html_url,
        title: excerpt(thread.title), body: excerpt(thread.body), comments: []
      };
      results.push(item);
      if (thread.pull_request) {
        for (const sha of sources) refs(thread.body || "", sha);
        const inline = await get(base + "/pulls/" + number + "/comments?per_page=100");
        for (const c of inline) {
          if (c.path !== target.file || (symbol && !relevant(c.diff_hunk) && !relevant(c.body))) continue;
          item.comments.push({ url: c.html_url, body: excerpt(c.body), source: "review" });
        }
      }
      if (thread.comments) {
        const comments = await get(base + "/issues/" + number + "/comments?per_page=100");
        for (const c of comments) {
          if (relevant(c.body)) item.comments.push({ url: c.html_url, body: excerpt(c.body), source: "comment" });
        }
      }
    } catch (error) {
      problem(error);
      if (error.code === "ENOENT" || error.killed) break;
    }
  }
  for (const item of results) {
    item.comments = item.comments.slice(0, 4);
    item.commits = [...queue.get(item.number)];
  }
  return results;
}
