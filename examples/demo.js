import { rmSync } from "node:fs";
import { createFixture } from "./fixture.js";
import { analyze } from "../src/history.js";
import { formatReport } from "../src/format.js";

for (const key of Object.keys(process.env)) {
  if (/^GIT_/i.test(key)) delete process.env[key];
}
const repo = createFixture();
try {
  const report = await analyze(repo, { file: "mobile.ts", symbol: "calculateViewportHeight" });
  console.log(process.argv.includes("--json") ? JSON.stringify(report, null, 2) : formatReport(report));
} finally {
  rmSync(repo, { recursive: true, force: true });
}
