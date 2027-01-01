export function formatReport(r) {
  const { name, start, end } = r.target;
  const lines = [
    (name ? "Function: " + name : "Range") + "  " + r.file + ":" + start + "-" + end + " @ " + r.revision.slice(0, 8),
    "Changes: " + r.commits.length + (r.hasMore ? "+ (limited)" : "") +
      "   Regression mentions: " + r.regressionMentions + " in shown commits",
    ...r.warnings.map(w => "! " + w),
    "", "History (commit messages, newest first)"
  ];
  for (const c of r.commits) {
    lines.push("", c.date + "  " + c.sha.slice(0, 8) + "  " + c.kind,
      ...c.message.split("\n").filter(Boolean).map(s => "  " + s));
    if (c.delta.removed.length || (c.delta.added.length && (r.hasMore || c !== r.commits.at(-1)))) {
      for (const s of c.delta.removed) lines.push("  - " + s.trim());
      for (const s of c.delta.added) lines.push("  + " + s.trim());
      if (c.delta.truncated) lines.push("    …");
    }
  }
  lines.push("", "Related test candidates (coverage not verified)");
  if (!r.tests.length) lines.push("  None found");
  for (const t of r.tests) {
    const reasons = [];
    if (t.previousFile) reasons.push("moved from " + t.previousFile);
    if (t.mentionsSymbol) reasons.push("mentions symbol");
    if (t.matchesModule) reasons.push("matches module name");
    if (!t.mentionsSymbol && !t.matchesModule) reasons.push("weak link");
    if (t.changedWith.length) reasons.push("changed with " + t.changedWith.map(s => s.slice(0, 8)).join(", "));
    lines.push("  " + t.file + "  [" + reasons.join("; ") + "]");
    for (const name of t.cases) lines.push("    + " + name);
  }
  if (r.archived?.length) {
    lines.push("", "Historical tests (missing here, not runnable)");
    for (const t of r.archived) lines.push("  " + t.file + " @ " + t.sha.slice(0,8) + "  " + t.cases.join(", "));
  }
  if (r.discussions.length) lines.push("", "GitHub references (untrusted excerpts, check relevance)");
  for (const d of r.discussions) {
    lines.push("  " + d.type + " #" + d.number + " " + d.title + "  " + d.url,
      "  " + d.body, ...d.comments.map(c => "    " + c.body + "  " + c.url));
  }
  return lines.join("\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}
