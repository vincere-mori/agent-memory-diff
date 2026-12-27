import { rmSync } from "node:fs";
import { createFixture } from "./fixture.js";
import { analyze } from "../src/history.js";
import { formatReport } from "../src/format.js";

const repo = createFixture();
try {
  console.log(formatReport(await analyze(repo, { file: "mobile.ts", symbol: "calculateViewportHeight" })));
} finally {
  rmSync(repo, { recursive: true, force: true });
}
