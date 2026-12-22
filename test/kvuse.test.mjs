// Medición del uso de Redis (lib/store.js): una instancia que arranca, baja mucho y responde deja anotado lo que gastó.
import test from "node:test";
import assert from "node:assert/strict";
import { fakeUpstash } from "./fake-upstash.mjs";
const R = await fakeUpstash();
process.env.KV_REST_API_URL = R.url; process.env.KV_REST_API_TOKEN = "x"; process.env.NODE_ENV = "test";
const store = await import("../lib/store.js");

test("lo que baja una instancia nueva queda anotado antes de responder, y sale en el registro", async () => {
  R.run(["SET", store.key("c:grande:1"), JSON.stringify("x".repeat(400e3))]);
  const lines = [], log = console.log; console.log = (...a) => lines.push(a.join(" "));
  try { assert.equal((await store.cacheGet("grande:1")).length, 400e3); await store.flush(); } finally { console.log = log; }
  const u = await store.kvUsage(1), day = new Date().toISOString().slice(0, 10);
  assert.ok(u.days[day]["c:grande"].in > 400e3, JSON.stringify(u));
  const l = lines.find(x => x.startsWith("kvuse ")); assert.ok(l);
  assert.ok(JSON.parse(l.slice(6))[day].total > 400e3);
});
test("si Redis falla al anotar, no se pierde", async () => {
  await store.cacheGet("chica:1"); R.down(true);
  await store.flushKvUse(); R.down(false);
  assert.ok((await store.kvUsage(1)).pending["c:chica"]);
  R.close();
});
