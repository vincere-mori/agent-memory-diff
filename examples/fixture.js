import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function createFixture() {
  const repo = mkdtempSync(join(tmpdir(), "agent-memory-diff-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Example",
    "-c", "user.email=example@example.invalid", "-c", "commit.gpgsign=false",
    "-c", "core.autocrlf=false", "-c", "core.hooksPath=.no-hooks", ...args],
    { cwd: repo, windowsHide: true, stdio: "pipe" });
  git("init", "-q");
  const file = "mobile.ts";
  const write = (height, other = "1") => writeFileSync(join(repo, file), [
    "export function calculateViewportHeight() {", "  return " + height + ";", "}", "",
    "export const unrelated = () => " + other + ";", ""
  ].join("\n"));
  function commit(message, date) {
    git("add", ".");
    git("commit", "-qm", message, "--date", date + "T12:00:00Z");
  }
  write("document.documentElement.clientHeight");
  commit("add mobile layout", "2026-03-01");
  write("window.innerHeight");
  commit("simplify viewport calculation", "2026-03-14");
  write("window.innerHeight", "2");
  commit("unrelated regression in another function", "2026-03-21");
  write("window.visualViewport?.height ?? window.innerHeight", "2");
  mkdirSync(join(repo, "tests/mobile"), { recursive: true });
  writeFileSync(join(repo, "tests/mobile/keyboard.spec.ts"), [
    "import { calculateViewportHeight } from '../../mobile';",
    "import { test, expect, vi } from 'vitest';",
    "test('uses the visible viewport when typing', () => {",
    "  vi.stubGlobal('window', { innerHeight: 840, visualViewport: { height: 500 } });",
    "  expect(calculateViewportHeight()).toBe(500);",
    "  vi.unstubAllGlobals();",
    "});"
  ].join("\n"));
  commit("fix Safari keyboard regression (#42)\n\nOn iOS, window.innerHeight includes the area behind the keyboard. Use visualViewport to keep the composer visible.", "2026-04-02");
  return repo;
}
