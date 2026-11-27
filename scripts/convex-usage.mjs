// Convex usage vs the Free plan's monthly caps, for dev + prod.
//
//   npm run usage            table + health insights, appends a snapshot
//   npm run usage -- --json  raw snapshot only
//
// Free caps are per TEAM, not per deployment, so dev and prod share one
// allowance; the "team" column is what Convex actually enforces. Each run
// appends to logs/convex-usage.jsonl (gitignored) — diff two snapshots taken
// before/after a competition day to get the real per-event cost.
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";

// Free plan monthly allowance (docs.convex.dev/production/state/limits, 2026-11-26).
// Database storage (0.5 GB) and file storage (1 GB) aren't exposed by the CLI —
// check those on the dashboard's Usage page.
const FREE_CAPS = {
  functionCalls: [1_000_000, "calls"],
  databaseIoGb: [1, "GB"],
  actionComputeConvexGbHours: [20, "GB-h"],
  dataEgressGb: [1, "GB"],
  searchQueryGb: [3000, "Query-GB"],
};
const DEPLOYMENTS = { dev: [], prod: ["--prod"] };

function convex(args) {
  // One command string + shell so `npx` resolves to npx.cmd on Windows.
  // Every arg is a constant from this file — nothing user-supplied is spliced in.
  const r = spawnSync(`npx convex ${args.join(" ")} --json`, { shell: true, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`npx convex ${args.join(" ")} failed:\n${r.stderr}`);
  return JSON.parse(r.stdout);
}

const snapshot = { at: new Date().toISOString(), deployments: {} };
for (const [name, flag] of Object.entries(DEPLOYMENTS)) {
  const usage = convex(["deployment", "usage", ...flag]).metrics;
  const insights = convex(["insights", ...flag]);
  snapshot.deployments[name] = {
    deploymentName: insights.deploymentName,
    usage: Object.fromEntries(Object.entries(usage).map(([k, m]) => [k, m.usage])),
    insights: insights.insights,
  };
}

mkdirSync("logs", { recursive: true });
appendFileSync("logs/convex-usage.jsonl", JSON.stringify(snapshot) + "\n");

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(snapshot, null, 2));
  process.exit(0);
}

const fmt = (n) => (n >= 1000 ? Math.round(n).toLocaleString() : +n.toPrecision(3)).toString();
const rows = Object.entries(FREE_CAPS).map(([metric, [cap, unit]]) => {
  const per = Object.values(snapshot.deployments).map((d) => d.usage[metric] ?? { current_day: 0, current_month: 0 });
  const month = per.reduce((s, u) => s + u.current_month, 0);
  const pct = (month / cap) * 100;
  return {
    metric,
    "dev (month)": fmt(per[0].current_month),
    "prod (month)": fmt(per[1].current_month),
    "team today": fmt(per.reduce((s, u) => s + u.current_day, 0)),
    "team month": `${fmt(month)} / ${fmt(cap)} ${unit}`,
    "% of Free": `${pct.toFixed(1)}%${pct >= 80 ? "  !! near cap" : pct >= 50 ? "  ! half" : ""}`,
  };
});
console.log(`Convex usage — ${snapshot.at}`);
console.table(rows);
for (const [name, d] of Object.entries(snapshot.deployments)) {
  const n = d.insights.length;
  console.log(`${name} (${d.deploymentName}): ${n ? `${n} health insight(s) — run \`npx convex insights --details${name === "prod" ? " --prod" : ""}\`` : "no health insights (72h)"}`);
}
