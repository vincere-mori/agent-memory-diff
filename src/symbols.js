import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

function pythonSymbols(source) {
  const parser = fileURLToPath(new URL("python_symbols.py", import.meta.url));
  const commands = process.platform === "win32"
    ? [["py", "-3"], ["python"], ["python3"], ...["313", "312", "311", "310"].map(v =>
        [path.join(process.env.LOCALAPPDATA || "", "Programs", "Python", "Python" + v, "python.exe")])]
    : [["python3"], ["python"]];
  for (const [cmd, ...args] of commands) {
    const result = spawnSync(cmd, [...args, "-I", "-X", "utf8", parser], {
      input: source, encoding: "utf8", timeout: 10000, windowsHide: true
    });
    if (result.error?.code === "ENOENT") continue;
    if (result.error || result.status !== 0) {
      throw new Error(result.stderr.trim() || "Could not run Python parser");
    }
    return JSON.parse(result.stdout);
  }
  throw new Error("Python 3.9+ is required for .py symbols. You can also use --range START:END.");
}

async function jsSymbols(source, file) {
  const { default: ts } = await import("typescript");
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const rows = [];
  const line = offset => tree.getLineAndCharacterOfPosition(offset).line + 1;
  function walk(node, parents) {
    let label;
    let span = node;
    if (ts.isFunctionLike(node) && node.body) {
      const owner = node.parent;
      if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
          (ts.isVariableDeclaration(owner) || ts.isPropertyAssignment(owner) || ts.isPropertyDeclaration(owner))) {
        span = owner;
        label = owner.name.getText(tree);
      } else if (ts.isConstructorDeclaration(node)) label = "constructor";
      else label = node.name?.getText(tree);
      if (label) rows.push({
        name: [...parents, label].join("."),
        start: line(span.getStart(tree)), end: line(span.end - 1)
      });
    } else if (ts.isClassLike(node)) {
      label = node.name?.getText(tree);
    } else if (ts.isVariableDeclaration(node) && node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
      label = node.name.getText(tree);
    }
    const names = label ? [...parents, label] : parents;
    ts.forEachChild(node, child => walk(child, names));
  }
  walk(tree, []);
  return rows;
}

export async function functionsIn(source, file) {
  if (/\.pyi?$/i.test(file)) return pythonSymbols(source);
  if (/\.[cm]?[jt]sx?$/i.test(file)) return jsSymbols(source, file);
  throw new Error("Unsupported language for symbols. Use --range START:END.");
}

export async function locate(source, file, { symbol, line, range }) {
  if ([symbol, line, range].filter(x => x !== undefined).length !== 1)
    throw new Error("Specify exactly one symbol, --line N or --range START:END");
  const total = source ? source.split("\n").length - Number(source.endsWith("\n")) : 0;
  if (range !== undefined) {
    if (!/^\d+:\d+$/.test(range)) throw new Error("Expected START:END");
    const [start, end] = range.split(":").map(Number);
    if (start < 1 || start > end || end > total) throw new Error("Invalid range for " + total + " lines");
    return { start, end };
  }
  let rows = await functionsIn(source, file);
  if (line !== undefined) {
    const matches = rows.filter(x => x.start <= line && x.end >= line)
      .sort((a, b) => (a.end - a.start) - (b.end - b.start));
    if (!matches.length) throw new Error("No function at line " + line + ". Use --range START:END.");
    if (matches.length === 1 || matches[0].end - matches[0].start < matches[1].end - matches[1].start)
      return matches[0];
    rows = matches;
  } else {
    rows = rows.filter(x => x.name === symbol || x.name.endsWith("." + symbol));
  }
  if (!rows.length) throw new Error("No function named " + JSON.stringify(symbol) + " in " + file);
  if (rows.length > 1) throw new Error("Ambiguous target: " +
    rows.map(x => x.name + " at " + x.start).join(", ") + ". Use a qualified name or --range.");
  return rows[0];
}
