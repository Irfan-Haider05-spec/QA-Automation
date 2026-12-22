// Writes docs/READINESS.md from the readiness catalog: npx tsx scripts/readiness-doc.ts docs/READINESS.md
import fs from "node:fs";
import { READINESS, READINESS_AREAS, READINESS_CONFIRM_DAYS, READINESS_EVIDENCE_DAYS, CHECKS, readinessSide } from "@qa/shared";
const SIDE = { backend: "Backend", frontend: "Frontend", both: "Any", mobile: "Mobile app" } as const;
const how = (i: any) => i.mode === "scenario" ? "Your test (`readiness:" + i.id + "` tag) or team confirms" : i.mode === "team" ? "Team confirms" :
  "VeriQ: " + i.checks.map((c: string) => c.startsWith("platform:") ? ({ "platform:ci": "CI runs", "platform:staging": "a tested staging environment", "platform:pr-live": "pull requests tested running", "platform:uptime": "the uptime monitor" } as any)[c] : `${CHECKS[c]?.name ?? c} (\`${c}\`)`).join(", ");
let out = `# Production readiness

The **Readiness** tab of a project shows, for a ${READINESS.filter((i) => i.n > 0).length}-item production checklist, what is shown to be in place and by whom. Reports for clients carry the same statuses (never the team's notes or links).

## How an item is known

- **VeriQ checks it.** Verified only when a run in the last ${READINESS_EVIDENCE_DAYS} days actually tested the item (the check ran tests for it; a check that was skipped, or not configured for that item, proves nothing) and found no problem. Each check counts with its latest result, so an old pass of one check cannot hide a newer problem found by another. Runs that couldn't test the code ("Couldn't test") prove nothing. The team can mark such an item *not applicable*, never *in place*.
- **VeriQ's monitor.** Uptime is measured by VeriQ's server, which checks each monitored (verified) environment from outside every minute or as set. It is verified when the last 7 days were at least 80% checked and availability met the environment's target, and is a problem while the environment is down or below its target. Availability counts only checked time.
- **Your test.** Business rules only your own tests can prove. Tag a test case, an API scenario or a DB rule with \`readiness:<id>\`: a passing one verifies the item, a failing one is a problem. Without such a test the team can confirm it.
- **Team confirms.** No outside tool can test it (backups, postmortems, feature flags). The team says what is in place, optionally with an https evidence link; the confirmation is asked again after ${READINESS_CONFIRM_DAYS} days.

Statuses: Verified by VeriQ · Problem found · Accepted risk (the problem's issue is accepted or ignored) · Confirmed by the team · Confirmation expired · Not applicable · Not tested yet · Needs your test or confirmation.

"Shown in place" = (verified + confirmed) ÷ applicable items. VeriQ's own extra checks ("Beyond the checklist") are listed separately and not counted in it.

## Only what applies to the project

Each item is about a kind of project (the "For" column): a **backend** (an API, its database and server-side work), a **frontend** (dashboards and web pages), **any** project (delivery, monitoring, the team's practices) or a **mobile app**. The project's stack (in Settings) decides what is listed and counted: a web frontend gets the frontend and "any" items (${READINESS.filter((i) => i.n > 0 && ["frontend", "both"].includes(readinessSide(i.id))).length} of the checklist); an API stack gets the backend and "any" items (${READINESS.filter((i) => i.n > 0 && ["backend", "both"].includes(readinessSide(i.id))).length}), and the frontend ones too when one of its environments lists dashboards; Django and Laravel get both; "Other" gets everything. An item for another kind of project still shows while a run tested it or the team confirmed it. Hints name only the checks that fit the project.

A project's **fresh start** (Settings) also applies here: evidence from runs before it doesn't count.

`;
for (const [area, label] of Object.entries(READINESS_AREAS)) {
  const items = READINESS.filter((i) => i.area === area);
  if (!items.length) continue;
  out += `## ${label}\n\n| # | Item | id | For | How it's known | Limits today |\n|---|---|---|---|---|---|\n`;
  for (const i of items) out += `| ${i.n || "+"} | ${i.title} | \`${i.id}\` | ${SIDE[readinessSide(i.id)]} | ${how(i)} | ${i.limit ?? ""} |\n`;
  out += "\n";
}
fs.writeFileSync(process.argv[2], out);
