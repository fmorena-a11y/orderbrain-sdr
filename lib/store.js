// Datos locales: colegios (archivo del repo), cache del cruce con Pipedrive y registro de contactos.
// Pipedrive es la fuente de verdad. El cruce y los contactos se guardan:
//  - en Redis (Upstash / Vercel Marketplace) si están KV_REST_API_URL y KV_REST_API_TOKEN: sobrevive a reinicios y
//    se comparte entre instancias (necesario en Vercel);
//  - si no, en archivos dentro de DATA_DIR (por defecto data/; en Vercel, /tmp, que se borra cada tanto).
// Las lecturas son síncronas desde memoria; sync() trae lo nuevo de Redis y flush() espera las escrituras pendientes.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createRequire } from "module";
import zlib from "zlib";
import { promisify } from "util";
import { notSchool, norm } from "./scan.js";
import { lc } from "./text.js";

const env = process.env;
const repoData = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data");
const dataDir = env.DATA_DIR || (env.VERCEL ? "/tmp/orderbrain" : repoData);
try { fs.mkdirSync(dataDir, { recursive: true }); } catch {}
const CACHE_FILE = path.join(dataDir, "cache.json");
const TOUCH_FILE = path.join(dataDir, "touches.json");

// require para que Vercel incluya el archivo en la función.
// Los que el radar marcó como no privados quedan en el archivo (para no volver a sumarlos) pero no se muestran.
// Fuera los públicos marcados y lo que no es un colegio aunque haya entrado antes del filtro estricto
// (institutos de idiomas, facultades, academias de belleza o de manejo…). El archivo del radar no se toca.
const isSchool = s => s.private !== "no" && !notSchool(norm(s.name));
// SCHOOLS_FILE: otro archivo de colegios, SOLO en el demo o en las pruebas (medir con una base grande sin tocar la del repo)
const altFile = env.SCHOOLS_FILE && (env.DEMO_MODE === "1" || env.NODE_ENV === "test") ? env.SCHOOLS_FILE : "";
const raw = altFile ? JSON.parse(fs.readFileSync(altFile, "utf8")) : createRequire(import.meta.url)("../data/schools.json");
export const schools = raw.filter(isSchool);
// elementos del mapa que el radar descartó (públicos o no colegios): el buscador no los vuelve a sumar
export const hiddenOsm = new Set(raw.filter(s => s.osm && !isSchool(s)).map(s => s.osm));
export const byId = new Map(schools.map(s => [s.id, s]));
// para Métricas: cuántos trae el archivo del radar y cuántos de esos se muestran (los demás quedan ocultos)
export const FILE_COUNTS = { total: raw.length, shown: schools.length };

// ---------- Redis por REST (sin dependencias)
const R_URL = (env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || "").replace(/\/$/, "");
const R_TOKEN = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || "";
// El modo demo usa otras claves para no mezclar datos de prueba con los reales.
const P = (env.KV_PREFIX || "ob:") + (env.DEMO_MODE === "1" && !env.PIPEDRIVE_API_TOKEN ? "demo:" : "");
export const kvEnabled = !!(R_URL && R_TOKEN);
// timeout: 4 s por defecto; las lecturas grandes (todos los cruces) piden más
// Una conexión reutilizada que el servidor ya había cerrado (ECONNRESET / socket cerrado al mandar) se reintenta una vez
// con otra: el pedido no llegó a Redis, así que no se duplica nada. Un timeout no se reintenta (pudo haber llegado).
const STALE_SOCKET = new Set(["ECONNRESET", "UND_ERR_SOCKET", "EPIPE", "UND_ERR_CLOSED"]);
// Base en pausa (Upstash cortó por el tope del plan o no responde): lo último que pasó, para que la app no pida el perfil
// ni prometa guardar lo que no puede (`storeDown`, en /api/me). Se limpia con el primer pedido que sale bien.
let downAt = 0;
export const storeDown = () => kvEnabled && downAt > 0 && Date.now() - downAt < 10 * 60e3;
export async function kv(cmds, opts) {
  try { const out = await kv1(cmds, opts); downAt = 0; return out; }
  catch (e) { if (/^Redis respondió (4|5)\d\d/.test(e.message) || e.name === "TimeoutError") downAt = Date.now(); throw e; }
}
async function kv1(cmds, { timeout = 4000, uncounted = false } = {}) {
  const body = JSON.stringify(cmds);
  const go = () => fetch(`${R_URL}/pipeline`, { method: "POST", headers: { authorization: `Bearer ${R_TOKEN}`, "content-type": "application/json" }, body, signal: AbortSignal.timeout(timeout) });
  let r;
  try { r = await go(); } catch (e) { if (!STALE_SOCKET.has(e?.cause?.code)) throw e; r = await go(); }
  const raw = await r.text().catch(() => "");
  if (!uncounted) countKv(cmds, body.length, raw.length);
  let j = null; try { j = JSON.parse(raw); } catch {}
  // el motivo que da Upstash (p. ej. un tope del plan), sin nada del pedido: no lleva claves ni datos
  if (!r.ok || !Array.isArray(j)) throw new Error(`Redis respondió ${r.status}${!r.ok ? `: ${String(j?.error || raw).replace(/\s+/g, " ").slice(0, 160)}` : ""}`);
  return j.map(x => { if (x?.error) throw new Error(`Redis: ${x.error}`); return x?.result; });
}
export const key = k => P + k;
// ---------- cuánto se usa Redis (Upstash cobra y corta por ancho de banda: en noviembre y diciembre 2026 llegó al tope del
// plan gratis). Cada instancia suma los bytes que manda y recibe por tipo de clave («match», «c:mx…», «touches»…) y cada
// 10 min los deja en el hash kvuse:<fecha UTC> (40 días). GET /api/admin/kv-usage los muestra. Lo que no se mide no se arregla.
const KVU = new Map();
let kvuAt = Date.now() - 61e3, kvuBusy = false, kvuBytes = 0;
const kvLabel = c => { const k = String(c?.[1] ?? "").startsWith(P) ? String(c[1]).slice(P.length) : String(c?.[1] ?? ""); return (k.split(/[:]/).slice(0, k.startsWith("c:") ? 2 : 1).join(":").replace(/[^a-z0-9:_*-]/gi, "").slice(0, 40)) || "?"; };
function countKv(cmds, outB, inB) {
  // el pedido entero se reparte por la primera clave de cada comando (un pipeline suele ser de un solo tipo)
  const labels = cmds.map(kvLabel), share = 1 / Math.max(1, labels.length);
  for (const l of labels) { const o = KVU.get(l) || { out: 0, in: 0, n: 0 }; o.out += outB * share; o.in += inB * share; o.n += share; KVU.set(l, o); }
  kvuBytes += outB + inB;
  // cada 10 min, o apenas se juntan 200 KB (como mucho una vez por minuto): una instancia que vive poco baja todo al arrancar y
  // en Vercel se congela después de responder; sin esto, ese gasto (el más grande) no quedaba anotado. Va por track(): flush() lo
  // espera antes de responder.
  const since = Date.now() - kvuAt;
  if (since > 10 * 60e3 || (kvuBytes > 200e3 && since > 60e3)) track(flushKvUse());
}
const kvuDay = ms => new Date(ms).toISOString().slice(0, 10);
const kvuRows = arr => { const o = {}; for (let j = 0; j < (arr || []).length; j += 2) { const i = arr[j].lastIndexOf(":"); (o[arr[j].slice(0, i)] ||= { in: 0, out: 0, n: 0 })[arr[j].slice(i + 1)] = Number(arr[j + 1]) || 0; } return o; };
export async function flushKvUse() {
  if (!kvEnabled || kvuBusy || !KVU.size) return;
  kvuBusy = true; kvuAt = Date.now();
  const rows = [...KVU.entries()], bytes = kvuBytes; KVU.clear(); kvuBytes = 0;
  const now = Date.now(), days = [0, 1, 2].map(i => kvuDay(now - i * 864e5)), h = key("kvuse:" + days[0]);
  try {
    const res = await kv1([...rows.flatMap(([l, o]) => [["HINCRBY", h, l + ":in", String(Math.round(o.in))], ["HINCRBY", h, l + ":out", String(Math.round(o.out))], ["HINCRBY", h, l + ":n", String(Math.round(o.n))]]), ["EXPIRE", h, String(40 * 86400)],
      ...days.map(d => ["HGETALL", key("kvuse:" + d)])], { uncounted: true });
    // el acumulado de hoy y los dos días anteriores, en el registro de Vercel (solo tipos de clave y bytes, ningún dato)
    console.log("kvuse " + JSON.stringify(Object.fromEntries(days.map((d, i) => {
      const e = Object.entries(kvuRows(res[res.length - 3 + i])), sum = ([, o]) => o.in + o.out;
      return [d, { total: e.reduce((a, x) => a + sum(x), 0), ...Object.fromEntries(e.sort((a, b) => sum(b) - sum(a)).slice(0, 12).map(x => [x[0], sum(x)])) }];
    }))));
  }
  catch { kvuBytes += bytes; for (const [l, o] of rows) { const c = KVU.get(l) || { out: 0, in: 0, n: 0 }; c.out += o.out; c.in += o.in; c.n += o.n; KVU.set(l, c); } }
  finally { kvuBusy = false; }
}
// por día: { fecha: { etiqueta: { in, out, n } } } (lo de esta instancia que todavía no se guardó va aparte)
export async function kvUsage(days = 14) {
  if (!kvEnabled) return { days: {}, pending: Object.fromEntries(KVU) };
  const ds = Array.from({ length: Math.min(40, Math.max(1, days)) }, (_, i) => new Date(Date.now() - i * 864e5).toISOString().slice(0, 10));
  const res = await kv1(ds.map(d => ["HGETALL", key("kvuse:" + d)]), { uncounted: true });
  const out = {};
  ds.forEach((d, i) => { if (res[i]?.length) out[d] = kvuRows(res[i]); });
  return { days: out, pending: Object.fromEntries([...KVU].map(([l, o]) => [l, { in: Math.round(o.in), out: Math.round(o.out), n: Math.round(o.n) }])) };
}
// Versiones (para gastar poco ancho de banda de Redis): cada escritura de accesos, equipos, archivados, colegios sumados y
// perfiles sube un contador en el hash «ver»; las lecturas periódicas piden SOLO esos contadores (unos bytes) y bajan la
// lista entera nada más que si cambió. Antes cada instancia releía las listas enteras cada 5–60 s aunque nada cambiara.
const VERS = ["access", "teams", "archived", "extra", "profiles"];
let verMem = null, verAt = 0, verP = null;
export const bumpVer = name => ["HINCRBY", key("ver"), name, "1"];
async function versions() {
  if (verMem && Date.now() - verAt < 3e3) return verMem;
  if (!verP) verP = kv([["HMGET", key("ver"), ...VERS]]).then(([arr]) => { verMem = Object.fromEntries(VERS.map((k, i) => [k, String(arr?.[i] ?? "0")])); verAt = Date.now(); return verMem; }).finally(() => { verP = null; });
  return verP;
}
// ¿cambió `name` desde la última vez que se leyó entero? (seen: el valor visto; si Redis falla, hay que leer)
async function changed(name, seen) { try { const v = await versions(); return v[name] !== seen ? v[name] : false; } catch { return "?"; } }
const MAX_TOUCHES = 8000;

const load = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const timers = {};
const persistFile = (f, data) => { clearTimeout(timers[f]); timers[f] = setTimeout(() => fs.writeFile(f, JSON.stringify(data), () => {}), 400); };

// Escrituras pendientes a Redis: el servidor las espera antes de responder (en Vercel la función se congela después).
const pending = new Set();
function track(p) { const q = p.catch(e => console.warn("No se pudo guardar en Redis:", e.message)).finally(() => pending.delete(q)); pending.add(q); return q; }
export const flush = () => Promise.all([...pending]);
// Versión de lo que muestra la lista de colegios (cruces, contactos, archivados, colegios sumados): sube con CADA cambio en
// memoria, también con los que sync() trae de otras instancias. Con ella sales.schoolList no rearma la lista (≈5 MB) si
// nada cambió. Quien agregue otra forma de cambiar esos datos tiene que subirla.
let rev = 0;
export const storeRev = () => rev;

// ---------- cruce colegio ↔ organización
let cache = kvEnabled ? {} : load(CACHE_FILE, {});
// alias: colegios del buscador que después trajo el radar con otro id (mismo elemento del mapa).
// El id viejo apunta al nuevo y se conservan su cruce y sus contactos.
const aliasOf = new Map(), aliasesFor = new Map();
// Cada cruce se guarda compacto (packMatch): sin los campos que tienen su valor de siempre (null, false, "", []) y, el caso más
// común —«No figura en Pipe» de la sincronización, sin candidatas ni nada más—, como «N|<v>|<s|a>|<fecha>» (≈30 bytes en vez de
// ≈170). Con 63.000 colegios, una instancia nueva bajaba todos los cruces enteros (decenas de MB) y eso agotó el plan de Upstash.
// unpackMatch devuelve el registro con todos sus campos (también lee los guardados antes, en JSON completo).
const MATCH_DEFAULTS = { orgId: null, orgName: null, confirmed: false, auto: false, candidates: [], ownerId: null, ownerName: "", openDealId: null, openDealOwnerId: null, openDealOwner: "", lostReason: "", lostAt: null, leadId: null, phase: null, dealCount: 0 };
const isDefault = (k, v) => k in MATCH_DEFAULTS && (Array.isArray(v) ? v.length === 0 : v === MATCH_DEFAULTS[k]);
const NEW_DETAIL = c => (c?.length ? "Sin coincidencia clara en Pipe" : "No figura en Pipe");
export function packMatch(rec) {
  const keys = Object.keys(rec).filter(k => !isDefault(k, rec[k]) && rec[k] !== undefined);
  const plainNew = rec.status === "new" && rec.detail === NEW_DETAIL(rec.candidates) && keys.every(k => ["status", "detail", "via", "v", "checkedAt"].includes(k));
  if (plainNew && rec.checkedAt && !Number.isNaN(Date.parse(rec.checkedAt))) return `N|${rec.v ?? ""}|${rec.via === "sync" ? "s" : "a"}|${Date.parse(rec.checkedAt).toString(36)}`;
  const o = {};
  for (const k of keys) if (!(k === "detail" && rec.status === "new" && rec.detail === NEW_DETAIL(rec.candidates))) o[k] = rec[k];
  // candidatas como [id, nombre, dueño, puntaje] (sin los nombres de los campos, que se repetían en cada una)
  if (Array.isArray(o.candidates) && o.candidates.every(c => c && Object.keys(c).every(k => ["id", "name", "ownerId", "score"].includes(k)))) { o.cl = o.candidates.map(c => [c.id, c.name, c.ownerId ?? null, c.score]); delete o.candidates; }
  return JSON.stringify(o);
}
export function unpackMatch(raw) {
  if (!raw) return null;
  if (raw.startsWith("N|")) {
    const [, v, via, at] = raw.split("|");
    return { status: "new", detail: NEW_DETAIL([]), ...structuredClone(MATCH_DEFAULTS), ...(via === "s" ? { via: "sync" } : {}), ...(v ? { v: Number(v) } : {}), checkedAt: new Date(parseInt(at, 36)).toISOString() };
  }
  const o = JSON.parse(raw);
  if (Array.isArray(o.cl)) { o.candidates = o.cl.map(([id, name, ownerId, score]) => ({ id, name, ownerId, score })); delete o.cl; }
  const rec = { ...structuredClone(MATCH_DEFAULTS), ...o };
  if (rec.status === "new" && rec.detail == null) rec.detail = NEW_DETAIL(rec.candidates);
  return rec;
}
export const getMatch = id => cache[id] || (aliasesFor.get(id) || []).map(a => cache[a]).find(Boolean) || null;
// Cada escritura también anota el id en match:at (ZSET por hora): las otras instancias leen solo lo cambiado (sync).
// Lo que escribe la app nunca lleva via:"sync" (aunque copie un cruce que vino de la sincronización masiva): así la
// masiva respeta lo que guardó una ficha hace menos de 1 hora (lib/sync.js, decideMatch).
export function setMatch(id, rec) {
  const { created, via, ...clean } = rec;
  cache[id] = { ...clean, v: MATCH_V, checkedAt: new Date().toISOString() }; rev++;
  if (kvEnabled) { const ms = Date.now(); ownAt.set(id, ms); track(kv([["HSET", key("match"), id, packMatch(cache[id])], ["ZADD", key("match:at"), String(ms), id]])); }
  else persistFile(CACHE_FILE, cache);
  return created ? { ...cache[id], created } : cache[id];
}
// Muchos cruces juntos (sincronización masiva, que sí marca via:"sync"): un HSET por tanda de hasta ~300 KB
// (Upstash corta en 1 MB por pedido). Se espera la escritura para que quien llama sepa hasta dónde se guardó.
export async function setMatches(entries) {
  const at = new Date().toISOString(), out = [];
  for (const [id, rec] of entries) { const { created, ...clean } = rec; cache[id] = { ...clean, v: MATCH_V, checkedAt: at }; rev++; out.push([id, packMatch(cache[id])]); }
  if (!kvEnabled) { if (out.length) persistFile(CACHE_FILE, cache); return out.length; }
  const ms = String(Date.now());
  for (const [id] of out) ownAt.set(id, Number(ms));
  for (let i = 0; i < out.length;) {
    const args = [], ids = []; let bytes = 0;
    while (i < out.length && (bytes < 300e3 || !args.length)) { args.push(out[i][0], out[i][1]); ids.push(ms, out[i][0]); bytes += out[i][0].length + out[i][1].length; i++; }
    await kv([["HSET", key("match"), ...args], ["ZADD", key("match:at"), ...ids]]);
  }
  return out.length;
}
// lo que escribió ESTA instancia (id → hora en match:at): sync() no lo vuelve a bajar (antes la sincronización masiva releía
// cada cruce que acababa de escribir). Se borra solo cuando otra instancia lo cambia (otra hora).
const ownAt = new Map();
// el más nuevo gana (otra instancia pudo escribir después)
function mergeMatch(id, raw) {
  if (!raw) return null;
  try { const rec = unpackMatch(raw), cur = cache[id]; if (!cur || String(rec.checkedAt) > String(cur.checkedAt)) { cache[id] = rec; rev++; } return rec; } catch { return null; }
}
async function readMatches(ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500), [vals] = await kv([["HMGET", key("match"), ...chunk]], { timeout: 10e3 });
    chunk.forEach((id, j) => { const rec = mergeMatch(id, vals?.[j]); if (rec) out.set(id, rec); });
  }
  return out;
}
// Lo que hay en Redis ahora para estos colegios (y queda en memoria). La sincronización masiva lo mira justo antes de
// escribir cada tanda, para no pisar lo que guardó otra instancia mientras tanto.
export async function latestMatches(ids) {
  if (!kvEnabled || !ids.length) return new Map(ids.filter(id => cache[id]).map(id => [id, cache[id]]));
  return readMatches(ids);
}
export const allMatches = () => cache;
// Antes de escribir (crear organización, vincular), trae de Redis el cruce de ese colegio por si otra instancia lo cambió.
export async function refreshMatch(id) {
  if (!kvEnabled) return getMatch(id);
  try {
    const [raw] = await kv([["HGET", key("match"), id]]);
    if (raw) { const rec = unpackMatch(raw); const cur = cache[id]; if (!cur || String(rec.checkedAt) >= String(cur.checkedAt)) { cache[id] = rec; rev++; } }
  } catch (e) { console.warn("No se pudo leer Redis:", e.message); }
  return getMatch(id);
}
// Candado corto entre instancias (por ejemplo, para no crear dos veces la misma organización).
export async function withLock(name, fn, { busy = "Otra persona está guardando este colegio, probá de nuevo en unos segundos." } = {}) {
  if (!kvEnabled) return fn();
  const k = key("lock:" + name);
  for (let i = 0; i < 8; i++) {
    let ok = false;
    try { ok = (await kv([["SET", k, "1", "NX", "EX", "30"]]))[0] === "OK"; } catch { return fn(); }
    if (ok) { try { return await fn(); } finally { await kv([["DEL", k]]).catch(() => {}); } }
    await new Promise(r => setTimeout(r, 750));
  }
  throw Object.assign(new Error(busy), { status: 409 });
}
export const STALE_MS = 7 * 864e5;
// MATCH_V: sube cuando cambian las reglas de estado (v2: «Perdido» solo con propuesta, «Contactado sin avance»);
// los cruces guardados con otra versión se vuelven a calcular.
const MATCH_V = 6; // v3: dueño de la organización; v5: prospectos sin organización («Prospecto en Pipe») y lo dudoso (pdx);
// v6: abreviaturas («Hnos.» = hermanos) y número de escuela no exigido: un «Nunca contactado» de antes se vuelve a cruzar
// entero al abrirlo (redoNew), el resto sigue valiendo
export const MATCH_VERSION = MATCH_V;
// v4 sigue valiendo: sus estados de organizaciones no cambiaron, y a un «Nunca contactado» de v4 (sin pdx) la ficha, Hoy y
// las sesiones le buscan los prospectos (needsLeadCheck). Así una versión nueva no deja todo el mapa «Sin revisar».
const MIN_V = 4;
export const isFresh = rec => rec?.checkedAt && rec.v >= MIN_V && rec.v <= MATCH_V && Date.now() - new Date(rec.checkedAt) < STALE_MS;
// las fichas virtuales (pd-org-…, pd-lead-…) no cuentan: la agenda las abre como fichas de Pipedrive
export const orgToSchool = () => new Map(Object.entries(cache).filter(([id, m]) => m.orgId && !id.startsWith("pd-")).map(([id, m]) => [m.orgId, id]));

// ---------- contactos registrados desde la app (para cadencia, metas y ranking)
let touches = kvEnabled ? [] : load(TOUCH_FILE, []);
const touchIdx = new Map();
const seen = new Set();
const tkey = t => `${t.at}|${t.by}|${t.schoolId}`;
function index(t) { if (!touchIdx.has(t.schoolId)) touchIdx.set(t.schoolId, []); touchIdx.get(t.schoolId).push(t); seen.add(tkey(t)); }
function reindex() { touchIdx.clear(); seen.clear(); touches.sort((a, b) => a.at.localeCompare(b.at)); touches.forEach(index); rev++; }
reindex();
export function addTouch(t) {
  const rec = { ...t, text: String(t.text || "").slice(0, 200), at: new Date().toISOString() };
  touches.push(rec); index(rec); rev++;
  if (touches.length > 50000) { touches = touches.slice(-50000); reindex(); }
  if (kvEnabled) {
    const k = key("touches");
    track(kv([["ZADD", k, String(Date.parse(rec.at)), JSON.stringify(rec)], ["ZREMRANGEBYRANK", k, "0", String(-MAX_TOUCHES - 1)]]));
  } else persistFile(TOUCH_FILE, touches);
  return rec;
}
export const touchesFor = id => {
  const own = touchIdx.get(id) || [], extra = (aliasesFor.get(id) || []).flatMap(a => touchIdx.get(a) || []);
  return extra.length ? [...own, ...extra].sort((a, b) => a.at.localeCompare(b.at)) : own;
};
export const touchesSince = ms => touches.filter(t => new Date(t.at).getTime() >= ms);
// Métricas: los contactos que guarda Redis (los últimos MAX_TOUCHES; esta instancia puede tener más en memoria, otra no) y si
// el período quedó cortado por ese tope (el más viejo que queda es de después del comienzo). Sin Redis, el archivo no tiene tope.
export function touchWindow(fromMs) {
  const list = kvEnabled ? touches.slice(-MAX_TOUCHES) : touches, cap = kvEnabled ? MAX_TOUCHES : 50000;
  return { list, max: cap, cut: list.length >= cap && Date.parse(list[0]?.at) > fromMs };
}

// ---------- sincronización con Redis
// Cruces: la primera vez (y cada 6 h, por las dudas) se leen todos (la foto comprimida y lo cambiado después, o si no hay
// foto, el hash de a tandas con HSCAN); en el medio, solo los ids
// que cambiaron desde la última lectura (ZSET match:at, con 2 min de margen por los relojes) y esos registros (HMGET).
// Así una instancia no baja varios MB por minuto cuando la sincronización masiva ya cruzó toda la base.
let lastTouchSync = 0, lastMatchSync = 0, lastMatchFull = 0, matchSince = 0, lastScore = -1, inflight = null;
const MATCH_FULL_MS = 6 * 3600e3; // la lectura entera, por las dudas, cada 6 h (antes 30 min): lo que cambia ya llega por match:at
async function loadAllMatches() {
  let cursor = "0";
  do {
    const [[next, arr]] = await kv([["HSCAN", key("match"), cursor, "COUNT", "1000"]], { timeout: 10e3 });
    for (let i = 0; i < (arr || []).length; i += 2) mergeMatch(arr[i], arr[i + 1]);
    cursor = String(next);
  } while (cursor !== "0");
}
// Foto comprimida de todos los cruces (match:snap): una instancia nueva baja la foto (≈1/8 de lo que pesa leer el hash
// entero) y después solo los ids que cambiaron desde que se sacó (match:at, que guarda todos los ids y nunca se recorta;
// los cruces no se borran nunca). Antes cada instancia nueva leía el hash entero (≈25–30 MB con toda la base), y en
// Vercel arrancan varias por día: era casi todo el tope de Upstash. La foto la rehace, cada SNAP_MS, la instancia que
// toma el candado, con lo que ya tiene en memoria. Va en partes de ≈600 KB (Upstash corta en 1 MB por pedido); cada foto
// tiene su gen y sus partes vencen solas en 3 días, así una lectura a medias de la anterior no se rompe.
const SNAP_MS = 6 * 3600e3, SNAP_PART = 600e3, SNAP_TTL = 3 * 86400;
const brotli = promisify(zlib.brotliCompress), unbrotli = promisify(zlib.brotliDecompress);
let snapGen = null;
async function snapMeta() {
  const [raw] = await kv([["GET", key("match:snap")]]);
  try { const m = JSON.parse(raw); return m?.gen && m.n > 0 && m.at > 0 ? m : null; } catch { return null; }
}
async function loadSnapshot(m) {
  const parts = [];
  for (let i = 0; i < m.n; i++) {
    const [p] = await kv([["GET", key(`match:snap:${m.gen}:${i}`)]], { timeout: 10e3 });
    if (typeof p !== "string") throw new Error(`falta la parte ${i + 1} de ${m.n}`);
    parts.push(p);
  }
  const all = JSON.parse((await unbrotli(Buffer.from(parts.join(""), "base64"))).toString("utf8"));
  for (const id in all) mergeMatch(id, all[id]);
}
// los cambiados desde `since` (con 2 min de margen por los relojes)
async function readChangedSince(since) {
  const [ids] = await kv([["ZRANGEBYSCORE", key("match:at"), String(Math.max(0, since - 120e3)), "+inf"]]);
  await readMatches(ids || []);
}
// at: desde cuándo lo que hay en memoria está completo (el comienzo de la lectura que lo completó)
async function writeSnapshot(at) {
  const lock = key("match:snap:lock"), [ok] = await kv([["SET", lock, "1", "NX", "EX", "300"]]);
  if (ok !== "OK") return false;
  try {
    const packed = {}; for (const id in cache) packed[id] = packMatch(cache[id]);
    const b64 = (await brotli(Buffer.from(JSON.stringify(packed)), { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })).toString("base64");
    const gen = Date.now().toString(36), n = Math.max(1, Math.ceil(b64.length / SNAP_PART));
    for (let i = 0; i < n; i++) await kv([["SET", key(`match:snap:${gen}:${i}`), b64.slice(i * SNAP_PART, (i + 1) * SNAP_PART), "EX", String(SNAP_TTL)]], { timeout: 10e3 });
    await kv([["SET", key("match:snap"), JSON.stringify({ gen, at, n, count: Object.keys(cache).length })]]);
    snapGen = gen;
    return true;
  } finally { await kv([["DEL", lock]]).catch(() => {}); }
}
// La lectura entera (la primera vez, y cada MATCH_FULL_MS por las dudas): con la foto si hay; si no (o se rompió), el hash.
// Si la foto falta o tiene más de SNAP_MS, se rehace.
async function loadFull(t0) {
  let m = null, ok = false;
  try { m = await snapMeta(); } catch (e) { console.warn("No se pudo leer la foto de los cruces:", e.message); }
  if (m && m.gen === snapGen) { ok = true; await readChangedSince(matchSince || m.at); } // esa foto ya está en memoria
  else {
    if (m) { try { await loadSnapshot(m); snapGen = m.gen; ok = true; } catch (e) { console.warn("No se pudo leer la foto de los cruces:", e.message); } }
    if (ok) await readChangedSince(m.at); else await loadAllMatches();
  }
  if (!ok || t0 - m.at > SNAP_MS) await writeSnapshot(t0).catch(e => console.warn("No se pudo guardar la foto de los cruces:", e.message));
}
export function sync({ force = false } = {}) {
  if (!kvEnabled) return Promise.resolve();
  const now = Date.now();
  const wantT = force || now - lastTouchSync > 10e3, wantM = force || now - lastMatchSync > 60e3;
  if (!wantT && !wantM) return Promise.resolve();
  if (inflight) return inflight;
  inflight = (async () => {
    const cmds = [], t0 = Date.now(), fullM = wantM && (!lastMatchFull || t0 - lastMatchFull > MATCH_FULL_MS);
    if (wantT) cmds.push(lastScore < 0 ? ["ZRANGE", key("touches"), "0", "-1", "WITHSCORES"] : ["ZRANGEBYSCORE", key("touches"), String(Math.max(0, lastScore - 120e3)), "+inf", "WITHSCORES"]);
    if (wantM && !fullM) cmds.push(["ZRANGEBYSCORE", key("match:at"), String(Math.max(0, matchSince - 120e3)), "+inf", "WITHSCORES"]);
    const res = cmds.length ? await kv(cmds) : [];
    if (wantT) {
      const arr = res.shift() || [];
      let added = 0;
      for (let i = 0; i < arr.length; i += 2) {
        let t; try { t = JSON.parse(arr[i]); } catch { continue; }
        lastScore = Math.max(lastScore, Number(arr[i + 1]));
        if (!seen.has(tkey(t))) { touches.push(t); added++; }
      }
      if (lastScore < 0) lastScore = 0;
      if (added) reindex();
      lastTouchSync = Date.now();
    }
    if (wantM) {
      if (fullM) { await loadFull(t0); lastMatchFull = t0; }
      else {
        const arr = res.shift() || [], ids = [];
        for (let i = 0; i < arr.length; i += 2) { const id = arr[i], at = Number(arr[i + 1]); if (ownAt.get(id) === at) continue; ownAt.delete(id); ids.push(id); }
        await readMatches(ids);
      }
      matchSince = t0; lastMatchSync = Date.now();
    }
  })().catch(e => {
    console.warn("No se pudo leer Redis:", e.message);
    // si Redis falla, no volver a esperarlo en cada pedido hasta el próximo intervalo
    if (wantT) lastTouchSync = Date.now(); if (wantM) lastMatchSync = Date.now();
  }).finally(() => { inflight = null; });
  return inflight;
}

// ---------- estudios de prospección (lib/study.js)
// Se leen de Redis (los que se hicieron desde la app), de data/studies/<id>.json (los que hizo el radar)
// o de memoria. Se guardan en Redis si está configurado; si no, en DATA_DIR/studies.
const studyMem = new Map();
const safeId = id => String(id).replace(/[^a-z0-9-]/gi, "").slice(0, 120);
export async function getStudy(id) {
  if (studyMem.has(id)) return studyMem.get(id);
  if (kvEnabled) { try { const [v] = await kv([["HGET", key("study"), id]]); if (v) { const s = JSON.parse(v); studyMem.set(id, s); return s; } } catch (e) { console.warn("No se pudo leer el estudio:", e.message); } }
  for (const dir of [path.join(repoData, "studies"), path.join(dataDir, "studies")]) {
    try { const s = JSON.parse(fs.readFileSync(path.join(dir, safeId(id) + ".json"), "utf8")); studyMem.set(id, s); return s; } catch {}
  }
  return null;
}
export async function setStudy(id, study) {
  studyMem.set(id, study);
  if (kvEnabled) return track(kv([["HSET", key("study"), id, JSON.stringify(study)]]));
  try { const dir = path.join(dataDir, "studies"); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, safeId(id) + ".json"), JSON.stringify(study)); } catch {}
}

// ---------- colegios sumados desde el buscador de la app (fuera de la corrida del radar)
// Se agregan a `schools` en memoria y se guardan en Redis (o en DATA_DIR/extra-schools.json).
const EXTRA_FILE = path.join(dataDir, "extra-schools.json");
// si el radar ya lo sumó al archivo (mismo elemento del mapa), gana el del archivo
const osmRec = new Map(schools.filter(s => s.osm).map(s => [s.osm, s]));
function pushSchool(s) {
  if (byId.has(s.id) || !isSchool(s)) return false;
  const same = s.osm && osmRec.get(s.osm);
  if (same) {
    if (same.id !== s.id && !aliasOf.has(s.id)) {
      aliasOf.set(s.id, same.id); byId.set(s.id, same); rev++;
      if (!aliasesFor.has(same.id)) aliasesFor.set(same.id, []); aliasesFor.get(same.id).push(s.id);
    }
    return false;
  }
  schools.push(s); byId.set(s.id, s); if (s.osm) osmRec.set(s.osm, s); rev++; return true;
}
export const canonicalId = id => aliasOf.get(id) || id;
if (!kvEnabled) { try { for (const s of JSON.parse(fs.readFileSync(EXTRA_FILE, "utf8"))) pushSchool(s); } catch {} }
const extras = new Map();
export function addSchools(list) {
  const added = [];
  for (const s of list) if (pushSchool(s)) { added.push(s); extras.set(s.id, s); }
  if (!added.length) return added;
  if (kvEnabled) track(kv([["HSET", key("schools:extra"), ...added.flatMap(s => [s.id, JSON.stringify(s)])], bumpVer("extra")]));
  else persistFile(EXTRA_FILE, [...extras.values()]);
  return added;
}
// Lo que el buscador descartó al verificar (no es colegio, público, cerrado): se suma a hiddenOsm para no volver a
// proponerlo ni gastar otra vez en verificarlo. Se guardan los últimos MAX_DROPPED en Redis (o en DATA_DIR/dropped-osm.json).
const DROP_FILE = path.join(dataDir, "dropped-osm.json"), MAX_DROPPED = 5000;
let dropped = kvEnabled ? [] : load(DROP_FILE, []);
dropped.forEach(o => hiddenOsm.add(o));
export function dropOsm(ids) {
  const add = [...new Set(ids.filter(Boolean).map(String))].filter(o => !hiddenOsm.has(o));
  if (!add.length) return;
  add.forEach(o => hiddenOsm.add(o));
  if (kvEnabled) { const k = key("schools:dropped"), now = String(Date.now()); track(kv([["ZADD", k, ...add.flatMap(o => [now, o])], ["ZREMRANGEBYRANK", k, "0", String(-MAX_DROPPED - 1)], bumpVer("extra")])); }
  else { dropped = [...dropped, ...add].slice(-MAX_DROPPED); persistFile(DROP_FILE, dropped); }
}
// Trae los que sumaron (o descartaron) otras instancias (se llama junto con sync()).
let lastExtraSync = 0, extraVer = null;
export async function syncExtras() {
  if (!kvEnabled || Date.now() - lastExtraSync < 60e3) return;
  lastExtraSync = Date.now();
  try {
    const v = await changed("extra", extraVer); if (v === false) return;
    const [arr, drop] = await kv([["HGETALL", key("schools:extra")], ["ZRANGE", key("schools:dropped"), "0", "-1"]]);
    for (let i = 0; i < (arr || []).length; i += 2) { try { pushSchool(JSON.parse(arr[i + 1])); } catch {} }
    for (const o of drop || []) hiddenOsm.add(o);
    if (v !== "?") extraVer = v; // recién cuando se leyó bien
  }
  catch (e) { console.warn("No se pudieron leer los colegios sumados:", e.message); }
}
// Copia en memoria de esta instancia, delante de Redis, para lo grande que se lee seguido (Métricas, Tratos, Hoy del líder y
// del account: listas de cientos de KB a varios MB que antes cada pedido volvía a bajar de Redis). Solo para claves cuyo
// valor no hace falta ver cambiado desde otra instancia antes de que venza (lecturas de Pipedrive con su tiempo, o con la
// versión en la clave). Como mucho LOCAL_MAX entradas.
const LOCAL = new Map(), LOCAL_MAX = 40;
// cada lectura recibe su copia (structuredClone): quien la ordena o la cambia no toca la guardada (antes cada pedido la
// parseaba de Redis y era suya)
export function localGet(k) { const o = LOCAL.get(k); if (!o) return null; if (o.exp <= Date.now()) { LOCAL.delete(k); return null; } return structuredClone(o.v); }
export function localSet(k, v, ms) { LOCAL.delete(k); LOCAL.set(k, { v: structuredClone(v), exp: Date.now() + ms }); while (LOCAL.size > LOCAL_MAX) LOCAL.delete(LOCAL.keys().next().value); return v; }
// Cache simple con vencimiento (listas de ciudades por país o región).
const memCache = new Map();
export async function cacheGet(k) {
  if (kvEnabled) { try { const [v] = await kv([["GET", key("c:" + k)]]); return v ? JSON.parse(v) : null; } catch { return null; } }
  const o = memCache.get(k); return o && o.exp > Date.now() ? o.v : null;
}
// varias claves en un solo pedido a Redis (las versiones del Historial)
export async function cacheGetMany(ks) {
  if (kvEnabled) { try { const r = await kv(ks.map(k => ["GET", key("c:" + k)])); return ks.map((_, i) => (r?.[i] ? JSON.parse(r[i]) : null)); } catch { return ks.map(() => null); } }
  return ks.map(k => { const o = memCache.get(k); return o && o.exp > Date.now() ? o.v : null; });
}
export async function cacheSet(k, v, ttlSec) {
  if (kvEnabled) return track(kv([["SET", key("c:" + k), JSON.stringify(v), "EX", String(ttlSec)]]));
  memCache.set(k, { v, exp: Date.now() + ttlSec * 1000 });
}

// ---------- perfil de cada persona del equipo (nombre completo y rol)
// Se guarda por email en Redis (o en DATA_DIR/profiles.json). Lo pide la app la primera vez que alguien entra.
export const ROLES = { sdr: "SDR", ae: "Account Executive", lider: "Líder" };
const PROFILE_FILE = path.join(dataDir, "profiles.json");
let profiles = kvEnabled ? {} : load(PROFILE_FILE, {}), profilesVer = null, profilesAt = 0;
export async function getProfiles() {
  if (kvEnabled && Date.now() - profilesAt > 5e3) {
    profilesAt = Date.now();
    try {
      const v = await changed("profiles", profilesVer);
      if (v !== false) { const [arr] = await kv([["HGETALL", key("profiles")]]); const o = {}; for (let i = 0; i < (arr || []).length; i += 2) { try { o[arr[i]] = JSON.parse(arr[i + 1]); } catch {} } profiles = o; if (v !== "?") profilesVer = v; }
    } catch {}
  }
  return profiles;
}
export async function getProfile(email) {
  email = String(email || "").toLowerCase();
  if (kvEnabled) { try { const [v] = await kv([["HGET", key("profiles"), email]]); if (v) profiles[email] = JSON.parse(v); } catch {} }
  return profiles[email] || null;
}
export async function setProfile(email, p) {
  email = String(email || "").toLowerCase();
  profiles[email] = { name: p.name, role: p.role, at: new Date().toISOString() };
  if (kvEnabled) await kv([["HSET", key("profiles"), email, JSON.stringify(profiles[email])], bumpVer("profiles")]);
  else persistFile(PROFILE_FILE, profiles);
  return profiles[email];
}

// ---------- accesos del equipo asignados desde la app (lib/access.js): { level, title, by, byName, at } por email.
// Hash propio sin vencimiento en Redis (access) o DATA_DIR/access.json. isLeader lo consulta seguido: se relee de Redis
// cada 5 s como mucho (fresh: ya), y lo que cambia esta instancia queda en memoria al instante.
const ACCESS_FILE = path.join(dataDir, "access.json");
let accessMem = kvEnabled ? {} : load(ACCESS_FILE, {}), accessAt = 0, accessVer = null;
// Si Redis no responde: con fresh (antes de un cambio) da error 503 y no se sigue (no se cambia nada sobre una lectura vieja o
// vacía); si no, lo último que se leyó (en una instancia nueva, nada: nadie tiene acceso asignado, se cierra).
const READ_FAIL = what => Object.assign(new Error(`No pude leer ${what}. Probá de nuevo en unos segundos.`), { status: 503 });
export async function getAccessMap({ fresh = false } = {}) {
  if (kvEnabled && (fresh || Date.now() - accessAt > 5e3)) {
    try {
      const v = fresh ? await versions().then(x => x.access, () => "?") : await changed("access", accessVer);
      if (v !== false) {
        const [arr] = await kv([["HGETALL", key("access")]]); const o = {};
        for (let i = 0; i < (arr || []).length; i += 2) { try { o[arr[i]] = JSON.parse(arr[i + 1]); } catch {} }
        accessMem = o; accessVer = v === "?" ? null : v;
      }
      accessAt = Date.now();
    } catch (e) {
      console.warn("No se pudieron leer los accesos del equipo:", e.message);
      if (fresh) throw READ_FAIL("los accesos del equipo");
      accessAt = Date.now() - 3e3; // no reintentar en cada pedido: de nuevo en 2 s
    }
  }
  return accessMem;
}
export async function setAccess(email, rec) {
  email = String(email || "").trim().toLowerCase();
  accessMem[email] = rec;
  if (kvEnabled) await kv([["HSET", key("access"), email, JSON.stringify(rec)], bumpVer("access")]);
  else persistFile(ACCESS_FILE, accessMem);
  return rec;
}

// ---------- equipos (lib/teams.js): { teams: [{ id, name, leaders, members, at, by }] }. Un solo valor (los cambios tocan
// varios equipos a la vez: se escriben juntos, con withLock("teams") en server.js). Clave propia sin vencimiento en Redis
// (teams) o DATA_DIR/teams.json. Se relee de Redis cada 5 s como mucho (fresh: ya). Sin equipos: { teams: [] }.
// Si Redis no responde (o el valor está roto): con fresh (dentro de un cambio) error 503, para no guardar arriba de una
// lectura vacía y borrar todos los equipos; si no, lo último que se leyó bien. Si esta instancia nunca los leyó bien,
// { teams: [], unknown: true }: lib/teams.js se cierra (un líder de equipo no pasa a ver todo como si no hubiera equipos).
const TEAMS_FILE = path.join(dataDir, "teams.json");
let teamsMem = kvEnabled ? { teams: [] } : load(TEAMS_FILE, { teams: [] }), teamsAt = 0, teamsOk = !kvEnabled, teamsVer = null;
export async function getTeams({ fresh = false } = {}) {
  if (kvEnabled && (fresh || Date.now() - teamsAt > 5e3)) {
    try {
      const ver = fresh || !teamsOk ? await versions().then(x => x.teams, () => "?") : await changed("teams", teamsVer);
      if (ver !== false) {
        const [v] = await kv([["GET", key("teams")]]), T = v ? JSON.parse(v) : { teams: [] };
        if (!T || typeof T !== "object" || !Array.isArray(T.teams)) throw new Error("el valor guardado no es una lista de equipos");
        teamsMem = T; teamsOk = true; teamsVer = ver === "?" ? null : ver;
      }
      teamsAt = Date.now();
    } catch (e) {
      console.warn("No se pudieron leer los equipos:", e.message);
      if (fresh) throw READ_FAIL("los equipos");
      teamsAt = Date.now() - 3e3; // no reintentar en cada pedido: de nuevo en 2 s
    }
  }
  return teamsOk ? teamsMem : { teams: [], unknown: true };
}
export async function saveTeams(T) {
  if (T?.unknown) throw READ_FAIL("los equipos"); // nunca se guarda una lectura fallida
  teamsMem = T; teamsAt = Date.now(); teamsOk = true;
  if (kvEnabled) await kv([["SET", key("teams"), JSON.stringify(T)], bumpVer("teams")]);
  else persistFile(TEAMS_FILE, teamsMem);
  return T;
}

// ---------- colegios archivados desde la app (lib/archive.js): { by, byName, at, reason, text, leadIds, orgId }
// Clave propia sin vencimiento en Redis (o DATA_DIR/archived.json). Las lecturas son de memoria; syncArchived trae lo de
// otras instancias y refreshArchived relee uno antes de escribir.
const ARCH_FILE = path.join(dataDir, "archived.json");
let archived = kvEnabled ? {} : load(ARCH_FILE, {}), lastArchSync = 0, archSig = "", archVer = null;
export const allArchived = () => archived;
export const getArchived = id => archived[id] || (aliasesFor.get(id) || []).map(a => archived[a]).find(Boolean) || null;
export async function setArchived(id, rec) {
  if (rec) archived[id] = rec; else delete archived[id];
  rev++;
  if (kvEnabled) await kv([rec ? ["HSET", key("archived"), id, JSON.stringify(rec)] : ["HDEL", key("archived"), id], bumpVer("archived")]);
  else persistFile(ARCH_FILE, archived);
  return rec;
}
export async function refreshArchived(id) {
  if (kvEnabled) { const [v] = await kv([["HGET", key("archived"), id]]); if (v) { try { archived[id] = JSON.parse(v); } catch {} } else delete archived[id]; rev++; }
  return getArchived(id);
}
export async function syncArchived() {
  if (!kvEnabled || Date.now() - lastArchSync < 15e3) return;
  lastArchSync = Date.now();
  const v = await changed("archived", archVer); if (v === false) return;
  try { const [arr] = await kv([["HGETALL", key("archived")]]); const o = {}; for (let i = 0; i < (arr || []).length; i += 2) { try { o[arr[i]] = JSON.parse(arr[i + 1]); } catch {} } archived = o; if (v !== "?") archVer = v; const sig = JSON.stringify(arr || []); if (sig !== archSig) { archSig = sig; rev++; } }
  catch (e) { console.warn("No se pudieron leer los archivados:", e.message); }
}

// ---------- token de World Dominion cargado desde Equipo por un líder (lib/brain.js)
// Clave propia en Redis, sin vencimiento y fuera de la cache. Sin Redis, en DATA_DIR/brain-token.json (solo para el
// dueño del proceso; está en .gitignore). Lleva { token, by, at }: el token no sale del servidor.
// getBrainToken tira error si Redis falla (quien lo llama sigue con el que tenía).
const BRAIN_FILE = path.join(dataDir, "brain-token.json");
export async function getBrainToken() {
  if (kvEnabled) {
    const [v] = await kv([["GET", key("brain:token")]]); if (!v) return null;
    try { return JSON.parse(v); } catch { throw new Error("el valor guardado no es JSON"); } // el error de JSON.parse citaría el token
  }
  return load(BRAIN_FILE, null);
}
export async function setBrainToken(rec) {
  if (kvEnabled) { await kv([["SET", key("brain:token"), JSON.stringify(rec)]]); return; }
  fs.writeFileSync(BRAIN_FILE, JSON.stringify(rec), { mode: 0o600 });
}

// ---------- fichas de Pipedrive que no son colegios de la base (prospectos y organizaciones de la agenda)
// Viven solo en byId (no aparecen en listas ni en el mapa) y se pueden rearmar en cualquier instancia.
export function addVirtual(s) { byId.set(s.id, s); return s; }

// ---------- sesiones de trabajo de cada persona (lib/sessions.js)
// En Redis, por email: cada sesión entera en su propia clave (sess:<email>:<id>, con los colegios y los pasos); un índice
// sessidx:<email> (id → resumen: nombre, origen, fechas y números), que es lo único que lee la lista de Hoy; y
// sessrefs:<email> (id → colegios, solo de las abiertas), para anotar un contacto hecho fuera de la sesión sin leer cada
// sesión. Así un contacto o un cambio de posición lee y escribe solo su sesión. Cada escritura renueva el vencimiento
// (SESS_TTL_S): si alguien deja de entrar, lo suyo se borra solo. Sin Redis, en DATA_DIR/sessions.json.
// Se leen siempre de Redis porque se retoman desde otro dispositivo; las escrituras se esperan (quien llama avisa si falla).
// 45 días: una abierta pasa a terminada a los 30 sin movimiento y una terminada queda 14 días
export const SESS_TTL_S = 45 * 86400;
const SESS_FILE = path.join(dataDir, "sessions.json");
let sessFile = kvEnabled ? {} : load(SESS_FILE, {});
const em = e => String(e || "").toLowerCase();
const sKey = (e, id) => key(`sess:${em(e)}:${id}`), sIdx = e => key("sessidx:" + em(e)), sRefs = e => key("sessrefs:" + em(e));
const sFile = e => { const f = sessFile[em(e)]; return f?.idx && f.full && f.refs ? f : (sessFile[em(e)] = { idx: {}, full: {}, refs: {} }); };
const parseJson = v => { try { return JSON.parse(v); } catch { return null; } };
const pairs = arr => { const out = []; for (let i = 0; i < (arr || []).length; i += 2) out.push([arr[i], arr[i + 1]]); return out; };
// los resúmenes de todas las sesiones de una persona
export async function readSessionIndex(email) {
  if (kvEnabled) return pairs((await kv([["HGETALL", sIdx(email)]]))[0]).map(([, v]) => parseJson(v)).filter(v => v?.id);
  return Object.values(sFile(email).idx).map(v => structuredClone(v));
}
// una sesión entera (null si no está)
export async function readSession(email, id) {
  if (kvEnabled) { const [v] = await kv([["GET", sKey(email, id)]]); return v ? parseJson(v) : null; }
  const s = sFile(email).full[id];
  return s ? structuredClone(s) : null;
}
// [[id, [colegios]]] de las sesiones abiertas
export async function readSessionRefs(email) {
  if (kvEnabled) return pairs((await kv([["HGETALL", sRefs(email)]]))[0]).map(([id, v]) => [id, String(v || "").split("\n").filter(Boolean)]);
  return Object.entries(sFile(email).refs).map(([id, r]) => [id, [...r]]);
}
// summary: lo que va al índice. refs: los colegios (al abrirse) o null (al terminarse); sin refs, quedan como estaban.
export async function writeSession(email, s, summary, refs) {
  if (kvEnabled) {
    const ttl = String(SESS_TTL_S);
    const cmds = [["SET", sKey(email, s.id), JSON.stringify(s), "EX", ttl], ["HSET", sIdx(email), s.id, JSON.stringify(summary)], ["EXPIRE", sIdx(email), ttl]];
    if (refs) cmds.push(["HSET", sRefs(email), s.id, refs.join("\n")]);
    else if (refs === null) cmds.push(["HDEL", sRefs(email), s.id]);
    cmds.push(["EXPIRE", sRefs(email), ttl]);
    await kv(cmds);
    return;
  }
  const f = sFile(email);
  f.full[s.id] = structuredClone(s); f.idx[s.id] = structuredClone(summary);
  if (refs) f.refs[s.id] = [...refs]; else if (refs === null) delete f.refs[s.id];
  persistFile(SESS_FILE, sessFile);
}
export async function removeSessions(email, ids) {
  if (!ids.length) return;
  if (kvEnabled) { await kv([["DEL", ...ids.map(id => sKey(email, id))], ["HDEL", sIdx(email), ...ids], ["HDEL", sRefs(email), ...ids]]); return; }
  const f = sFile(email);
  for (const id of ids) { delete f.full[id]; delete f.idx[id]; delete f.refs[id]; }
  persistFile(SESS_FILE, sessFile);
}
// ---------- Gmail de cada persona (lib/gmail.js): { enc, email, scope, at, demo? } por email de la sesión.
// enc es el refresh token cifrado (AES-256-GCM): nunca se guarda en claro ni vuelve al navegador. Hash propio en Redis
// (sin vencimiento) o DATA_DIR/gmail.json (solo para el dueño del proceso, como el token de World Dominion).
const GMAIL_FILE = path.join(dataDir, "gmail.json");
let gmailMem = kvEnabled ? {} : load(GMAIL_FILE, {});
const saveFile600 = (f, data) => { try { fs.writeFileSync(f, JSON.stringify(data), { mode: 0o600 }); } catch (e) { console.warn("No se pudo guardar", path.basename(f), e.code || ""); } };
export async function getGmail(email) {
  email = lc(email); if (!email) return null;
  if (kvEnabled) { const [v] = await kv([["HGET", key("gmail"), email]]); if (!v) { delete gmailMem[email]; return null; } try { return (gmailMem[email] = JSON.parse(v)); } catch { return null; } }
  return gmailMem[email] || null;
}
export async function setGmail(email, rec) {
  email = lc(email); gmailMem[email] = rec;
  if (kvEnabled) await kv([["HSET", key("gmail"), email, JSON.stringify(rec)]]);
  else saveFile600(GMAIL_FILE, gmailMem);
}
export async function delGmail(email) {
  email = lc(email); delete gmailMem[email];
  if (kvEnabled) await kv([["HDEL", key("gmail"), email]]);
  else saveFile600(GMAIL_FILE, gmailMem);
}
// ---------- Pipedrive de cada persona para mandar mails desde su casilla (lib/pdtoken.js): por email de la sesión,
// { enc, pdUserId, name, company, at, demo? }; enc = su token API personal de Pipedrive, cifrado (AES-256-GCM). Igual que
// Gmail: un hash propio en Redis sin vencimiento (pdauth) o DATA_DIR/pdauth.json solo para el dueño del proceso. Nunca
// va al navegador.
const PDAUTH_FILE = path.join(dataDir, "pdauth.json");
let pdAuthMem = kvEnabled ? {} : load(PDAUTH_FILE, {});
export async function getPdAuth(email) {
  email = lc(email); if (!email) return null;
  if (kvEnabled) { const [v] = await kv([["HGET", key("pdauth"), email]]); if (!v) { delete pdAuthMem[email]; return null; } try { return (pdAuthMem[email] = JSON.parse(v)); } catch { return null; } }
  return pdAuthMem[email] || null;
}
export async function setPdAuth(email, rec) {
  email = lc(email); pdAuthMem[email] = rec;
  if (kvEnabled) await kv([["HSET", key("pdauth"), email, JSON.stringify(rec)]]);
  else saveFile600(PDAUTH_FILE, pdAuthMem);
}
export async function delPdAuth(email) {
  email = lc(email); delete pdAuthMem[email];
  if (kvEnabled) await kv([["HDEL", key("pdauth"), email]]);
  else saveFile600(PDAUTH_FILE, pdAuthMem);
}
// preferencias de mail por persona: { signature, mode, phone, title } — signature: la firma que pegó (ya saneada); mode: la
// que eligió en «Tu firma» (armada | pegada | gmail, lib/signature.js); phone y title: los datos de la armada
const PREFS_FILE = path.join(dataDir, "mail-prefs.json");
let prefsMem = kvEnabled ? {} : load(PREFS_FILE, {});
export async function getMailPrefs(email) {
  email = lc(email); if (!email) return null;
  if (kvEnabled) { try { const [v] = await kv([["HGET", key("mailprefs"), email]]); prefsMem[email] = v ? JSON.parse(v) : null; } catch {} }
  return prefsMem[email] || null;
}
export async function setMailPrefs(email, p) {
  email = lc(email); prefsMem[email] = { ...p, at: new Date().toISOString() };
  if (kvEnabled) await kv([["HSET", key("mailprefs"), email, JSON.stringify(prefsMem[email])]]);
  else persistFile(PREFS_FILE, prefsMem);
  return prefsMem[email];
}
// mails enviados desde la ficha (para Historial, con el cuerpo): un hash por colegio en Redis (mail:<colegio>, campo = id
// del mensaje de Gmail) o DATA_DIR/mails.json. Se guardan los últimos MAX_MAILS por colegio.
const MAILS_FILE = path.join(dataDir, "mails.json"), MAX_MAILS = 40;
let mailsMem = kvEnabled ? {} : load(MAILS_FILE, {});
export async function addMail(schoolId, rec) {
  if (kvEnabled) await mailsFor(schoolId, { own: true });
  const list = (mailsMem[schoolId] ||= []); list.push(rec);
  const gone = list.length > MAX_MAILS ? list.splice(0, list.length - MAX_MAILS) : [];
  if (kvEnabled) await kv([["HSET", key("mail:" + schoolId), rec.id, JSON.stringify(rec)], ...(gone.length ? [["HDEL", key("mail:" + schoolId), ...gone.map(m => m.id)]] : [])]);
  else persistFile(MAILS_FILE, mailsMem);
  return rec;
}
export async function patchMail(schoolId, id, patch) {
  const list = await mailsFor(schoolId, { own: true }), cur = list.find(m => m.id === id); if (!cur) return null;
  Object.assign(cur, patch);
  if (kvEnabled) await kv([["HSET", key("mail:" + schoolId), id, JSON.stringify(cur)]]);
  else persistFile(MAILS_FILE, mailsMem);
  return cur;
}
// los del colegio (y de sus alias), del más viejo al más nuevo
export async function mailsFor(schoolId, { own = false } = {}) {
  const ids = own ? [schoolId] : [schoolId, ...(aliasesFor.get(schoolId) || [])];
  if (kvEnabled) {
    try {
      const res = await kv(ids.map(i => ["HGETALL", key("mail:" + i)]));
      ids.forEach((i, j) => { const arr = res[j] || [], l = []; for (let k = 0; k < arr.length; k += 2) { try { l.push(JSON.parse(arr[k + 1])); } catch {} } mailsMem[i] = l.sort((a, b) => String(a.at).localeCompare(String(b.at))).slice(-MAX_MAILS); });
    } catch (e) { console.warn("No se pudieron leer los mails:", e.message); }
  }
  return ids.flatMap(i => mailsMem[i] || []).sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

// Una sola vez por clave (por ejemplo, el mismo envío reintentado por la red): true la primera vez, false las siguientes.
const onceMem = new Map();
export async function once(k, ttlSec = 900) {
  if (kvEnabled) { try { return (await kv([["SET", key("once:" + k), "1", "NX", "EX", String(ttlSec)]]))[0] === "OK"; } catch {} }
  const now = Date.now(); for (const [x, exp] of onceMem) if (exp < now) onceMem.delete(x);
  if (onceMem.has(k)) return false;
  onceMem.set(k, now + ttlSec * 1000); return true;
}
export async function release(k) { onceMem.delete(k); if (kvEnabled) await kv([["DEL", key("once:" + k)]]).catch(() => {}); }
// Contador con vencimiento (por ejemplo, mails enviados por persona en la última hora): suma 1 y devuelve el total.
const bumpMem = new Map();
export async function bump(k, ttlSec = 3600) {
  if (kvEnabled) { try { const r = await kv([["SET", key("n:" + k), "0", "NX", "EX", String(ttlSec)], ["INCR", key("n:" + k)]]); return Number(r[1]) || 1; } catch {} }
  const now = Date.now(), cur = bumpMem.get(k), n = cur && cur.until > now ? cur.n + 1 : 1;
  bumpMem.set(k, { n, until: cur && cur.until > now ? cur.until : now + ttlSec * 1000 });
  return n;
}

// ---------- por persona, guardado por email (lib/accounts.js): «accounts» (quién da las demos de cada SDR, por país) y
// «calendars» (el calendario para demos de cada account: la dirección secreta va cifrada en enc y nunca vuelve al navegador;
// su horario para demos). Un hash por nombre en Redis (sin vencimiento) o DATA_DIR/<nombre>.json (solo para el dueño del proceso).
const personMem = {};
export function personStore(name) {
  const file = path.join(dataDir, `${name}.json`), mem = (personMem[name] ||= kvEnabled ? {} : load(file, {}));
  return {
    async get(email) {
      email = lc(email); if (!email) return null;
      if (kvEnabled) { const [v] = await kv([["HGET", key(name), email]]); if (!v) { delete mem[email]; return null; } try { return (mem[email] = JSON.parse(v)); } catch { return null; } }
      return mem[email] || null;
    },
    async set(email, rec) {
      email = lc(email); mem[email] = rec;
      if (kvEnabled) await kv([["HSET", key(name), email, JSON.stringify(rec)]]); else saveFile600(file, mem);
      return rec;
    },
    async del(email) {
      email = lc(email); delete mem[email];
      if (kvEnabled) await kv([["HDEL", key(name), email]]); else saveFile600(file, mem);
    },
    async all() {
      if (kvEnabled) { try { const [arr] = await kv([["HGETALL", key(name)]]); const o = {}; for (const [k, v] of pairs(arr)) { try { o[k] = JSON.parse(v); } catch {} } Object.keys(mem).forEach(k => delete mem[k]); Object.assign(mem, o); } catch {} }
      return { ...mem };
    },
  };
}

// ---------- bases cargadas (Cargar base, lib/bases.js): cada base entera en base:<id> (vence a los BASE_TTL_S sin escrituras),
// el índice de todas (bases: id → resumen con dueño y vencimiento, que se limpia al leer) y, por persona, qué colegio de qué
// base es (baserefs:<email>: id de ficha → "baseId:n", para mostrar los contactos de la planilla en la ficha y poner el evento
// en el título del prospecto). Sin Redis, en DATA_DIR/bases.json. Nada de esto va a los logs.
const BASE_TTL_S = 60 * 86400;
const BASES_FILE = path.join(dataDir, "bases.json");
let basesFile = kvEnabled ? null : load(BASES_FILE, null);
const bf = () => (basesFile && basesFile.full && basesFile.idx && basesFile.refs ? basesFile : (basesFile = { full: {}, idx: {}, refs: {} }));
const saveBases = () => saveFile600(BASES_FILE, basesFile);
export async function readBase(id) {
  if (kvEnabled) { const [v] = await kv([["GET", key("base:" + id)]]); return v ? parseJson(v) : null; }
  const b = bf().full[id]; if (!b) return null;
  if (bf().idx[id]?.exp && Date.parse(bf().idx[id].exp) < Date.now()) return null;
  return structuredClone(b);
}
export async function writeBase(b, summary) {
  const exp = new Date(Date.now() + BASE_TTL_S * 1000).toISOString(), sum = { ...summary, exp };
  if (kvEnabled) { await kv([["SET", key("base:" + b.id), JSON.stringify(b), "EX", String(BASE_TTL_S)], ["HSET", key("bases"), b.id, JSON.stringify(sum)]]); return sum; }
  bf().full[b.id] = structuredClone(b); bf().idx[b.id] = sum; saveBases();
  return sum;
}
// los resúmenes vigentes (los vencidos se borran del índice)
export async function readBaseIndex() {
  let list;
  if (kvEnabled) list = pairs((await kv([["HGETALL", key("bases")]]))[0]).map(([, v]) => parseJson(v)).filter(v => v?.id);
  else list = Object.values(bf().idx).map(v => structuredClone(v));
  const now = Date.now(), gone = list.filter(v => v.exp && Date.parse(v.exp) < now).map(v => v.id);
  if (gone.length) await removeBases(gone).catch(() => {});
  return list.filter(v => !gone.includes(v.id));
}
export async function removeBases(ids) {
  if (!ids.length) return;
  if (kvEnabled) { await kv([["DEL", ...ids.map(id => key("base:" + id))], ["HDEL", key("bases"), ...ids]]); return; }
  for (const id of ids) { delete bf().full[id]; delete bf().idx[id]; }
  saveBases();
}
export async function getBaseRefs(email, ids) {
  ids = [...new Set(ids.filter(Boolean))]; if (!ids.length) return {};
  if (kvEnabled) { const [vals] = await kv([["HMGET", key("baserefs:" + em(email)), ...ids]]); return Object.fromEntries(ids.map((id, i) => [id, vals?.[i] || null]).filter(([, v]) => v)); }
  const r = bf().refs[em(email)] || {};
  return Object.fromEntries(ids.filter(id => r[id]).map(id => [id, r[id]]));
}
export async function addBaseRefs(email, map) {
  const e = Object.entries(map).filter(([k, v]) => k && v); if (!e.length) return;
  if (kvEnabled) { await kv([["HSET", key("baserefs:" + em(email)), ...e.flat()], ["EXPIRE", key("baserefs:" + em(email)), String(BASE_TTL_S)]]); return; }
  const r = (bf().refs[em(email)] ||= {}); for (const [k, v] of e) r[k] = v;
  const ks = Object.keys(r); if (ks.length > 6000) for (const k of ks.slice(0, ks.length - 6000)) delete r[k];
  saveBases();
}
