#!/usr/bin/env node
// Merges results files for one checklist into one, item by item.
//
//   node merge-results.mjs <checklist.md> <out.json> <results.json>...
//
// Later files win the status (an app run after the unit tests turns
// "covered" into "pass" or "fail"), but nothing is thrown away: notes and
// evidence from every file are kept, newest first, so a pass in the app
// still names the unit tests behind it. Results whose match finds no item,
// or more than one, are reported and left out, as the page would refuse them.

import { readFileSync, writeFileSync } from "node:fs";

const [source, out, ...inputs] = process.argv.slice(2);
if (!source || !out || inputs.length === 0) {
  console.error("usage: node merge-results.mjs <checklist.md> <out.json> <results.json>...");
  process.exit(2);
}

// The same rule as the page: a "- " or "* " bullet is a test, and a line
// indented under one without a bullet continues it.
const items = [];
for (const line of readFileSync(source, "utf8").split("\n")) {
  const m = line.match(/^\s*[-*]\s+(?:\[[ xX]\]\s+)?(.*)$/);
  if (m) items.push(m[1]);
  else if (/^\s+\S/.test(line) && items.length) items[items.length - 1] += " " + line.trim();
}

const merged = new Map(); // item index -> result
const problems = [];
for (const file of inputs) {
  for (const r of JSON.parse(readFileSync(file, "utf8"))) {
    if (!r.match) continue;
    const hits = items.flatMap((t, i) => (t.toLowerCase().includes(r.match.toLowerCase()) ? [i] : []));
    if (hits.length !== 1) {
      problems.push(`"${r.match}" (${file}) matched ${hits.length} items`);
      continue;
    }
    const prev = merged.get(hits[0]);
    if (!prev) {
      merged.set(hits[0], { ...r, __file: file });
      continue;
    }
    // A second result from the same file for one item (two recordings of one
    // check) keeps the worse status: a fail is never hidden by a pass.
    const rank = { fail: 3, pass: 2, covered: 1, skip: 0 };
    const sameFile = prev.__file === file;
    const status = sameFile ? (rank[r.status] >= rank[prev.status] ? r.status : prev.status) : r.status;
    merged.set(hits[0], {
      ...prev,
      ...r,
      match: prev.match,
      status,
      note: [r.note, prev.note].filter(Boolean).join(" · Earlier: "),
      evidence: [r.evidence, prev.evidence].filter(Boolean).join("\n\n— earlier —\n"),
      gif: r.gif ?? prev.gif,
      video: r.video ?? prev.video,
      __file: file,
    });
  }
}

const results = [...merged.entries()].sort((a, b) => a[0] - b[0]).map(([, r]) => {
  const { __file, ...rest } = r;
  return rest;
});
writeFileSync(out, JSON.stringify(results, null, 2));
const tally = results.reduce((t, r) => ((t[r.status] = (t[r.status] ?? 0) + 1), t), {});
console.log(`${results.length} items: ${Object.entries(tally).map(([k, v]) => `${v} ${k}`).join(", ")}. Wrote ${out}`);
if (problems.length) {
  console.log(`Left out:\n  ${problems.join("\n  ")}`);
  process.exitCode = 1;
}
