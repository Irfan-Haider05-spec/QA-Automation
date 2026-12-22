/**
 * An API on free hosting (Render, for one) is stopped after a while without requests and takes
 * about a minute to start again; meanwhile requests time out or answer 502/503/504. Before a run
 * decides the target is down, it keeps asking for up to WAKE.limitMs.
 */
import type { HttpResponse } from "./http.js";

export const WAKE = { limitMs: 120_000, pauseMs: 3_000 };

/** A failure that a starting server gives, as opposed to a wrong address or a refused connection */
export const looksAsleep = (r: Pick<HttpResponse, "status" | "networkError">) =>
  r.networkError ? /timeout|abort|ECONNRESET|socket hang up|UND_ERR_SOCKET|other side closed/i.test(r.networkError) : [502, 503, 504].includes(r.status);

export async function pingUntilAwake<T extends Pick<HttpResponse, "status" | "networkError">>(send: () => Promise<T>, log: { info(m: string): void }, now = Date.now): Promise<T> {
  const t0 = now();
  let r = await send();
  if (!looksAsleep(r)) return r;
  log.info("The API isn't answering yet; it may be starting up (free hosting stops idle servers). Waiting up to 2 minutes.");
  while (looksAsleep(r) && now() - t0 < WAKE.limitMs) {
    await new Promise((res) => setTimeout(res, WAKE.pauseMs));
    r = await send();
  }
  if (!looksAsleep(r)) log.info(`The API answered after ${Math.round((now() - t0) / 1000)} s (it was probably starting up)`);
  return r;
}
