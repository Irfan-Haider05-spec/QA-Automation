/**
 * The Test Designer's queue: takes one part of one job at a time (an AI call or two), adds the
 * cases that hold up as drafts, and puts the job back for its next part, so projects take turns.
 * It needs no open page and survives a restart. When the AI itself can't be used, the job stops
 * with why, and a person can let it go on from the same part.
 */
import type { AppMap } from "@qa/shared";
import { withContext } from "../db/index.js";
import { askAi } from "./ai.js";
import { buildAppMap } from "./app-map.js";
import type { Deps } from "./context.js";
import { ApiError } from "./http.js";
import { addDrafts } from "./test-cases.js";
import { askAbout, DESIGN_RULES, type Designed, type DesignPart } from "./test-designer.js";

const MAX_LEFT_OUT = 200;
/** Trouble with one answer: the next part can still work out. Anything else would stop them all. */
const ONE_PART = new Set(["ai_bad_answer", "ai_too_large"]);

interface Job { project_id: string; created_by: string | null; notes: string | null; parts: DesignPart[]; done: number }

/** Does the next part of the longest-waiting job; false when nothing waits */
export async function designTick(deps: Deps, log: (m: string) => void = () => {}): Promise<boolean> {
  const { db } = deps;
  const [claimed] = await withContext(db, {}, (q) => q<{ id: string; org_id: string; claim: string }>("select * from qa_claim_design_job()"));
  if (!claimed) return false;
  const { id, org_id: orgId, claim } = claimed;
  const mine = "id = $1 and claim = $2 and status = 'running'";
  const beat = setInterval(() => { withContext(db, { orgId }, (q) => q(`update design_jobs set heartbeat_at = now() where ${mine}`, [id, claim])).catch(() => {}); }, 30_000);
  try {
    const { job, map, titles } = await withContext(db, { orgId }, async (q) => {
      const [job] = await q<Job>("select project_id, created_by, notes, parts, done from design_jobs where id = $1", [id]);
      return { job, map: await buildAppMap(q, job.project_id), titles: await titlesOf(q, job.project_id) };
    });
    const part = job.parts[job.done];
    let result: Designed = { specs: [], leftOut: [], rules: [] };
    if (part) {
      const asked = askAbout({ map, part, notes: job.notes, titles: relevant(titles, part, map) });
      if (!asked) result.leftOut.push({ title: part.name, why: "The App map no longer knows it, or what it shows" });
      else try {
        const { value } = await askAi(deps, { orgId, userId: job.created_by, projectId: job.project_id, purpose: "test-designer", system: asked.system, prompt: asked.prompt, schema: asked.schema, maxOutputTokens: DESIGN_RULES.answerTokens[part.kind] });
        result = asked.read(value);
      } catch (e) {
        if (!(e instanceof ApiError) || !ONE_PART.has(e.code)) throw e;
        result.leftOut.push({ title: part.name, why: e.message });
      }
    }
    await withContext(db, { orgId, userId: job.created_by }, async (q) => {
      // Cancelled, or taken over by another server, while the AI was working: its answer no longer counts
      const [still] = await q(`select 1 from design_jobs where ${mine} for update`, [id, claim]);
      if (!still) return;
      await q("select 1 from projects where id = $1 for update", [job.project_id]);
      // Someone may have added the same title meanwhile
      const taken = new Set((await titlesOf(q, job.project_id)).map((t) => t.toLowerCase()));
      const fresh = result.specs.filter((s) => !taken.has(s.title.toLowerCase()));
      if (fresh.length) await addDrafts(q, job.project_id, fresh, { userId: job.created_by, ai: true });
      const last = job.done + 1 >= job.parts.length;
      await q(
        `update design_jobs set done = least(done + 1, jsonb_array_length(parts)), added = added + $3, status = $4, claim = null, heartbeat_at = null, updated_at = now(),
           left_out = case when jsonb_array_length(left_out) < ${MAX_LEFT_OUT} then left_out || $5::jsonb else left_out end, rules = rules || $6::jsonb where ${mine}`,
        [id, claim, fresh.length, last ? "done" : "queued", JSON.stringify(result.leftOut.map((l) => ({ ...l, part: part?.name ?? "" }))), JSON.stringify(result.rules.map((r) => ({ ...r, part: part?.name ?? "" })))]);
    });
  } catch (e) {
    const known = e instanceof ApiError;
    if (!known) log(`job ${id}: ${(e as Error)?.message ?? e}`);
    await withContext(db, { orgId }, (q) => q(`update design_jobs set status = 'stopped', error = $3, claim = null, heartbeat_at = null, updated_at = now() where ${mine}`,
      [id, claim, (known ? e.message : "Something went wrong on the server").slice(0, 500)]));
  } finally { clearInterval(beat); }
  return true;
}

const titlesOf = async (q: Parameters<typeof buildAppMap>[0], projectId: string) => (await q<{ title: string }>("select title from test_cases where project_id = $1 and state <> 'retired' order by number desc", [projectId])).map((r) => r.title);
/** The model has little room: titles that share a word with the part come first */
function relevant(titles: string[], part: DesignPart, map: AppMap): string[] {
  const words = `${part.name} ${part.kind === "api" ? map.api?.routes.filter((r) => part.routes.includes(`${r.method} ${r.path}`)).map((r) => r.path).join(" ") : ""}`.toLowerCase().match(/[a-z]{4,}/g) ?? [];
  const near = (t: string) => words.some((w) => t.toLowerCase().includes(w.replace(/s$/, "")));
  return [...titles.filter(near), ...titles.filter((t) => !near(t))];
}

export function startTestDesigner(deps: Deps, log: (m: string) => void) {
  if (!deps.config.AI_API_URL) return () => {};
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { while (await designTick(deps, log)); } catch (e: any) { log(`error: ${e?.message ?? e}`); } finally { running = false; }
  }, 3000);
  timer.unref();
  return () => clearInterval(timer);
}
