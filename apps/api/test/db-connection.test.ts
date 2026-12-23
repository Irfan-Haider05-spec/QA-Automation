/**
 * PostgreSQL restarts, and hosts such as Supabase close idle connections. That may fail the request
 * that was using the connection, but never stop the API. Needs a real PostgreSQL (TEST_PG_ADMIN_URL).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db/index.js";
import { signup, startApi } from "./helpers.js";

test("the API survives losing its database connections, idle or in use", { skip: !process.env.TEST_PG_ADMIN_URL && "needs TEST_PG_ADMIN_URL" }, async () => {
  const api = await startApi(), admin = await openDb(process.env.TEST_PG_ADMIN_URL!);
  try {
    const o = await signup(api, "db");
    const [{ name }] = await api.db.raw("select current_database() as name");
    const cut = () => admin.raw("select pg_terminate_backend(pid) from pg_stat_activity where datname = $1", [name]);
    const works = async () => (await api.call("GET", `/orgs/${o.orgId}/projects`, { token: o.token })).status;
    assert.equal(await works(), 200);
    await cut(); // idle ones
    await new Promise((d) => setTimeout(d, 200));
    assert.equal(await works(), 200);
    // One in a transaction, waiting between two statements
    await assert.rejects(api.db.tx(async (q) => {
      await q("select 1");
      await cut();
      await new Promise((d) => setTimeout(d, 200));
      await q("select 1");
    }));
    assert.equal(await works(), 200);
  } finally { await admin.close(); await api.close(); }
});
