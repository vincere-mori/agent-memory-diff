import { discussions } from "../src/github.js";
import { execFileSync } from "node:child_process";

const [repo, sha, file] = process.argv.slice(2);
if (!/^[\w-]+\/[\w.-]+$/.test(repo) || !/^[a-f0-9]{40}$/.test(sha) || !file) {
  throw new Error("Expected OWNER/REPO COMMIT_SHA FILE");
}
const warnings = [];
const message = execFileSync("gh", ["api", "--hostname", "github.com",
  "repos/" + repo + "/commits/" + sha, "--jq", ".commit.message"], { encoding: "utf8" });
const items = await discussions(repo, [{ sha, message }], warnings, { file });
console.log(items.map(({ type, number, url }) => ({ type, number, url })));
if (warnings.length || !items.length) {
  console.error(warnings.length ? warnings : "No PR found for this commit.");
  process.exitCode = 1;
}
