/**
 * Times in the API's answers carry their time zone. Every string value of the list answers (read
 * only) that looks like a date and time is classified:
 *
 *  - with a zone (ISO 8601 with Z or an offset, or RFC 2822 with GMT): fine;
 *  - a date alone (2026-12-14): fine;
 *  - a date and time without a zone (2026-12-14 10:00:00): the reader can't know which zone it
 *    is in, so the same moment shows differently per server or browser;
 *  - formatted for display (14/12/2026 3:00 PM, Dec 14, 2026): the server chose a format and
 *    usually a zone for the reader, and 03/04 is March or April depending on who reads it.
 */
import type { RunContext } from "../core/context.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin } from "../core/types.js";
import { readGets } from "./api-reads.js";

const WITH_ZONE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?\s?(Z|[+-]\d{2}:?\d{2}|UTC|GMT)$/i;
const RFC2822 = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}(:\d{2})? (GMT|UTC|[+-]\d{4})$/;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const NAIVE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?$/;
const MONTHS = "(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\\.?";
const DISPLAY = [
  /^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}(,?\s+\d{1,2}:\d{2}(:\d{2})?\s*([AP]\.?M\.?)?)?$/i,
  new RegExp(`^${MONTHS}\\s+\\d{1,2},?\\s+\\d{4}(,?\\s+(at\\s+)?\\d{1,2}:\\d{2}(:\\d{2})?\\s*([AP]M)?)?$`, "i"),
  new RegExp(`^\\d{1,2}\\s+${MONTHS},?\\s+\\d{4}(,?\\s+\\d{1,2}:\\d{2}(:\\d{2})?\\s*([AP]M)?)?$`, "i"),
  /^\d{1,2}:\d{2}\s*[AP]M$/i,
];

export type TimeKind = "zoned" | "date" | "naive" | "display" | null;
export function timeKind(v: string): TimeKind {
  const s = v.trim();
  if (s.length < 5 || s.length > 40) return null;
  if (WITH_ZONE.test(s) || RFC2822.test(s)) return "zoned";
  if (DATE_ONLY.test(s)) return "date";
  if (NAIVE.test(s)) return "naive";
  if (DISPLAY.some((re) => re.test(s))) return "display";
  return null;
}

/** Each string value with its field path (array positions shown as []) */
export function stringsOf(v: unknown, path = "", out: Array<[string, string]> = [], depth = 0): Array<[string, string]> {
  if (out.length > 5000 || depth > 12) return out;
  if (typeof v === "string") out.push([path || "(answer)", v]);
  else if (Array.isArray(v)) for (const x of v.slice(0, 50)) stringsOf(x, `${path}[]`, out, depth + 1);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) stringsOf(x, path ? `${path}.${k}` : k, out, depth + 1);
  return out;
}

export const timeFormatPlugin: QaPlugin = {
  name: "time-format",
  layer: "api",
  description: "Times in API answers carry their time zone (ISO 8601 with Z or an offset), not a local or display format",
  needs: ["baseUrl"],
  async run(ctx: RunContext) {
    const reads = await readGets(ctx);
    if (!reads.length) throw new SkipError("No GET route answered (routes without parameters, with an account that may use them)");
    const findings: Finding[] = [], cases: CaseResult[] = [];
    const naive: Array<{ route: string; field: string; sample: string }> = [], display: typeof naive = [];
    let zoned = 0;
    for (const r of reads) {
      const kinds = new Map<string, { kind: TimeKind; sample: string }>();
      for (const [field, value] of stringsOf(r.res.json)) {
        const k = timeKind(value);
        if (!k || kinds.has(field)) continue;
        kinds.set(field, { kind: k, sample: value });
      }
      const times = [...kinds].filter(([, x]) => x.kind !== "date");
      if (!times.length) continue;
      const bad = times.filter(([, x]) => x.kind === "naive" || x.kind === "display");
      zoned += times.length - bad.length;
      for (const [field, x] of bad) (x.kind === "naive" ? naive : display).push({ route: r.key, field, sample: x.sample });
      cases.push({ name: `${r.key}: ${times.length} time field(s)${bad.length ? `, ${bad.length} without a zone` : ""}`, status: bad.length ? "failed" : "passed" });
    }
    if (!cases.length) throw new SkipError(`No date and time values in the ${reads.length} answer(s) read`);
    const list = (xs: typeof naive) => xs.slice(0, 10).map((x) => `${x.route}  ${x.field} = "${x.sample}"`).join("\n") + (xs.length > 10 ? `\n…and ${xs.length - 10} more` : "");
    if (naive.length) findings.push({
      plugin: "time-format", severity: "medium", category: "quality", target: `${new Set(naive.map((x) => x.route)).size} route(s)`,
      title: `${naive.length} time field(s) have no time zone`,
      detail: `These answers give a date and time without Z or an offset, so each reader guesses the zone: the same moment shows hours apart for users, servers and reports in different zones (and around daylight saving).\n${list(naive)}`,
      remediation: "Store times in UTC (timestamptz in PostgreSQL, Date objects with the Z suffix in JSON) and send ISO 8601 with Z, e.g. 2026-12-14T05:00:00.000Z. Convert to local time only on the screen.",
    });
    if (display.length) findings.push({
      plugin: "time-format", severity: "low", category: "quality", target: `${new Set(display.map((x) => x.route)).size} route(s)`,
      title: `${display.length} time field(s) are formatted for display`,
      detail: `The server sends times already formatted, which fixes one zone and one style for every reader; 03/04/2026 is 3 April or 4 March depending on who reads it.\n${list(display)}`,
      remediation: "Send ISO 8601 with Z and let each app format it for its user's language and zone.",
    });
    return { findings, cases, stats: { "time fields with a zone": zoned, "without a zone": naive.length, "display formatted": display.length } };
  },
};
