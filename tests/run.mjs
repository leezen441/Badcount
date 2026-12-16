// BadCount safety tests — run before every push:
//   node tests/run.mjs                       (tests ./app.js)
//   node tests/run.mjs ../Badcount-kdy/app.js (tests another copy)
//
// No dependencies, no network, nothing is written to Firestore.
// The real functions are cut out of app.js and run against a fake in-memory Firestore,
// so if someone edits app.js and breaks the "no data loss" logic, a test here goes red.
//
// What is protected (history):
//   - 2026-11-15 games vanished 11 → 4: a phone with stale data saved the whole matches array.
//     Fix: every match/member change goes through a transaction (txUpdateList) that edits by id.
//   - 2026-11-16 iPhone kept the old price after switching shuttle mode: calcTotals memo key
//     was missing simpleShuttleCount.
//   - 2026-12-16 last whole-array members writes (slip cleanup / 1 MB fix / 30-day purge) removed.

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appPath = path.resolve(process.argv[2] || path.join(here, "..", "app.js"));
const appDir = path.dirname(appPath);
const SRC = fs.readFileSync(appPath, "utf8").replace(/\r\n/g, "\n");

let passed = 0, failed = 0;
const results = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
    results.push(`  ✅ ${name}`);
  } catch (err) {
    failed++;
    results.push(`  ❌ ${name}\n       → ${err.message}`);
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function eq(a, b, msg) { if (a !== b) throw new Error(`${msg} (got ${JSON.stringify(a)}, expected ${JSON.stringify(b)})`); }

// ---------------------------------------------------------------------------
// JS source scanner: find the matching bracket while skipping strings,
// template literals, comments and regex literals.
// ---------------------------------------------------------------------------
function matchBracket(src, openIdx) {
  const open = src[openIdx];
  const close = { "{": "}", "(": ")", "[": "]" }[open];
  const stack = [close];
  let i = openIdx + 1;
  let prevSignificant = open;
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (c === "/" && n === "/") { i = src.indexOf("\n", i); if (i < 0) break; continue; }
    if (c === "/" && n === "*") { i = src.indexOf("*/", i + 2) + 2; continue; }
    if (c === "'" || c === '"') {
      i++;
      while (i < src.length && src[i] !== c) { if (src[i] === "\\") i++; i++; }
      i++; prevSignificant = c; continue;
    }
    if (c === "`") { i = skipTemplate(src, i + 1); prevSignificant = "`"; continue; }
    if (c === "/" && /[(,=:[!&|?{};+\-*%<>~^]|^$/.test(prevSignificant)) {
      // regex literal
      i++;
      let inClass = false;
      while (i < src.length) {
        if (src[i] === "\\") { i += 2; continue; }
        if (src[i] === "[") inClass = true;
        else if (src[i] === "]") inClass = false;
        else if (src[i] === "/" && !inClass) break;
        i++;
      }
      i++; prevSignificant = "a"; continue;
    }
    if (c === "{" || c === "(" || c === "[") stack.push({ "{": "}", "(": ")", "[": "]" }[c]);
    else if (c === "}" || c === ")" || c === "]") {
      if (stack.pop() !== c) throw new Error(`bracket mismatch at ${i}`);
      if (stack.length === 0) return i;
    }
    if (!/\s/.test(c)) prevSignificant = c;
    i++;
  }
  throw new Error("unterminated bracket");
}
function skipTemplate(src, i) {
  while (i < src.length) {
    if (src[i] === "\\") { i += 2; continue; }
    if (src[i] === "`") return i + 1;
    if (src[i] === "$" && src[i + 1] === "{") { i = matchBracket(src, i + 1) + 1; continue; }
    i++;
  }
  throw new Error("unterminated template");
}

// Cut a top-level function declaration out of app.js by name.
function extractFunction(name) {
  const re = new RegExp(`^(async\\s+)?function\\s+${name.replace(/\$/g, "\\$")}\\s*\\(`, "m");
  const m = re.exec(SRC);
  if (!m) throw new Error(`function ${name}() not found in app.js — was it renamed or removed?`);
  const bodyOpen = SRC.indexOf("{", matchBracket(SRC, m.index + m[0].length - 1));
  return SRC.slice(m.index, matchBracket(SRC, bodyOpen) + 1);
}
function optionalFunction(name) {
  try { return extractFunction(name); } catch { return ""; }
}
function extractLine(re, what) {
  const m = re.exec(SRC);
  if (!m) throw new Error(`${what} not found in app.js`);
  return m[0];
}

// All calls like `name(...)` → their full text.
function findCalls(name) {
  const out = [];
  const re = new RegExp(`(?<![\\w.$])${name.replace(/\./g, "\\.")}\\s*\\(`, "g");
  let m;
  while ((m = re.exec(SRC))) {
    const lineStart = SRC.lastIndexOf("\n", m.index) + 1;
    const line = SRC.slice(lineStart, m.index);
    if (/^\s*(\/\/|\*)/.test(line) || /(async\s+)?function\s*$/.test(line)) continue; // comment / declaration
    const open = m.index + m[0].length - 1;
    const end = matchBracket(SRC, open);
    out.push({ text: SRC.slice(m.index, end + 1), line: SRC.slice(0, m.index).split("\n").length });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Fake Firestore (shared "server") + one vm context per phone
// ---------------------------------------------------------------------------
const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));

function makeServer() {
  return { docs: new Map(), versions: new Map(), clock: 1_700_000_000_000, writes: [] };
}

function makePhone(server, sessionId, localSession) {
  const calls = { toast: [], resync: [], render: 0 };
  const FakeDate = class extends Date {
    constructor(...a) { super(...(a.length ? a : [server.clock])); }
    static now() { return server.clock; }
  };
  const ctx = {
    console: { log() {}, warn() {}, error() {} }, // app's own console noise is hidden
    JSON, Math, Set, Map, Array, Object, String, Number, Error, Promise, isNaN, parseInt, parseFloat,
    Date: FakeDate,
    db: {},
    doc: (_db, coll, id) => ({ path: `${coll}/${id}`, id }),
    serverTimestamp: () => ({ __ts: server.clock }),
    runTransaction: async (_db, fn) => {
      // like the real SDK: up to 5 attempts, random back-off between retries
      for (let attempt = 0; attempt < 5; attempt++) {
        if (attempt > 0) await new Promise((r) => setTimeout(r, Math.random() * 10 * 2 ** attempt));
        const reads = new Map();
        const writes = [];
        const tx = {
          get: async (ref) => {
            reads.set(ref.path, server.versions.get(ref.path) || 0);
            const data = server.docs.get(ref.path);
            await null; // let other phones interleave between read and commit
            return { exists: () => data !== undefined, data: () => clone(data), id: ref.id };
          },
          set: (ref, data) => { writes.push(["set", ref, clone(data)]); return tx; },
          update: (ref, data) => { writes.push(["update", ref, clone(data)]); return tx; },
        };
        const out = await fn(tx);
        await null;
        const conflict = [...reads].some(([p, v]) => (server.versions.get(p) || 0) !== v);
        if (conflict) continue; // Firestore retries the whole function
        for (const [kind, ref, data] of writes) {
          const cur = server.docs.get(ref.path);
          if (kind === "update" && cur === undefined) throw new Error("update on missing doc");
          server.docs.set(ref.path, kind === "set" ? data : { ...cur, ...data });
          server.versions.set(ref.path, (server.versions.get(ref.path) || 0) + 1);
          server.writes.push({ kind, path: ref.path, data });
        }
        return out;
      }
      throw new Error("transaction failed after retries");
    },
    toast: (msg) => calls.toast.push(String(msg)),
    renderSession: () => { calls.render++; },
    forceResyncFirestore: (reason) => calls.resync.push(reason),
    currentSessionId: sessionId,
    currentSession: clone(localSession),
  };
  vm.createContext(ctx);
  vm.runInContext(
    [
      extractLine(/^const BACKUP_SLOTS = .*$/m, "BACKUP_SLOTS"),
      extractLine(/^const BACKUP_EVERY_MS = .*$/m, "BACKUP_EVERY_MS"),
      extractLine(/^const backupRef = .*$/m, "backupRef"),
      extractFunction("txUpdateList"),
      extractFunction("saveListField"),
      extractFunction("saveMatches"),
      extractFunction("saveMembers"),
      extractFunction("addMemberOnce"),
      optionalFunction("stripVerifiedSlipImages"), // its own test fails if missing
    ].join("\n\n"),
    ctx,
    { filename: "app.js (extracted)" }
  );
  return { ctx, calls, run: (code) => vm.runInContext(code, ctx) };
}

// test data
const mkMatch = (i) => ({ id: `g${i}`, a1: "p1", a2: "p2", b1: "p3", b2: "p4", shuttleNumbers: String(i), done: false });
const mkMember = (i) => ({ id: `p${i}`, name: `Player ${i}`, isPaid: false, shuttlesUsed: 0 });
function seed(server, sessionId, nMatches, nMembers) {
  const s = {
    matches: Array.from({ length: nMatches }, (_, i) => mkMatch(i + 1)),
    members: Array.from({ length: nMembers }, (_, i) => mkMember(i + 1)),
    courtFee: 100, shuttlePrice: 30,
  };
  server.docs.set(`sessions/${sessionId}`, clone(s));
  return s;
}
const serverSession = (server, id) => server.docs.get(`sessions/${id}`);
const backups = (server) => [...server.docs.keys()].filter((k) => k.startsWith("settings/bk_")).sort();

// ---------------------------------------------------------------------------
// 1) Games / members are never lost
// ---------------------------------------------------------------------------
await test("มือถือข้อมูลค้าง (เห็น 4 เกม) เพิ่มเกม → server ยังมีครบ 11 + 1", async () => {
  const srv = makeServer(); const full = seed(srv, "S", 11, 8);
  const stale = { ...full, matches: full.matches.slice(0, 4) };
  const phone = makePhone(srv, "S", stale);
  phone.ctx.newMatch = mkMatch(99);
  const ok = await phone.run(`saveMatches(arr => [...arr, newMatch])`);
  eq(ok, true, "saveMatches should succeed");
  eq(serverSession(srv, "S").matches.length, 12, "games on server");
  eq(phone.ctx.currentSession.matches.length, 12, "phone should now show the server list");
  assert(phone.calls.resync.length > 0, "stale phone should trigger a resync");
});

await test("มือถือข้อมูลค้างลบ 1 เกม → ลบแค่เกมนั้น เกมอื่นอยู่ครบ", async () => {
  const srv = makeServer(); const full = seed(srv, "S", 11, 8);
  const phone = makePhone(srv, "S", { ...full, matches: full.matches.slice(0, 4) });
  await phone.run(`saveMatches(arr => arr.filter(m => m.id !== "g2"))`);
  const ids = serverSession(srv, "S").matches.map((m) => m.id);
  eq(ids.length, 10, "games on server");
  assert(!ids.includes("g2") && ids.includes("g11"), "only g2 should be gone");
});

await test("มือถือข้อมูลค้างกด Done เกมหนึ่ง → เปลี่ยนแค่เกมนั้น", async () => {
  const srv = makeServer(); const full = seed(srv, "S", 11, 8);
  const phone = makePhone(srv, "S", { ...full, matches: full.matches.slice(0, 4) });
  await phone.run(`saveMatches(arr => arr.map(m => m.id === "g3" ? { ...m, done: true } : m))`);
  const ms = serverSession(srv, "S").matches;
  eq(ms.length, 11, "games on server");
  eq(ms.filter((m) => m.done).map((m) => m.id).join(), "g3", "done games");
});

await test("มือถือข้อมูลค้างกดจ่ายเงินให้ 1 คน → สมาชิกที่อีกเครื่องเพิ่มไว้ไม่หาย", async () => {
  const srv = makeServer(); const full = seed(srv, "S", 3, 10);
  const phone = makePhone(srv, "S", { ...full, members: full.members.slice(0, 5) });
  await phone.run(`saveMembers(arr => arr.map(m => m.id === "p2" ? { ...m, isPaid: true } : m))`);
  const mem = serverSession(srv, "S").members;
  eq(mem.length, 10, "members on server");
  eq(mem.filter((m) => m.isPaid).map((m) => m.id).join(), "p2", "paid members");
});

await test("6 เครื่องกดพร้อมกัน (เพิ่มเกม + กดจ่าย + เพิ่มชื่อ) → ทุกอย่างถูกบันทึกครบ", async () => {
  const srv = makeServer(); const full = seed(srv, "S", 11, 12);
  const phones = Array.from({ length: 6 }, (_, k) =>
    makePhone(srv, "S", { ...full, matches: full.matches.slice(0, 2 + k), members: full.members.slice(0, 3 + k) }));
  // each person taps one button after another; the 6 phones tap at the same time
  await Promise.all(phones.map(async (ph, k) => {
    ph.ctx.k = k + 1;
    for (const code of [
      `saveMatches(arr => [...arr, { id: "new" + k + "a", shuttleNumbers: "" }])`,
      `saveMembers(arr => arr.map(m => m.id === "p" + k ? { ...m, isPaid: true } : m))`,
      `saveMatches(arr => [...arr, { id: "new" + k + "b", shuttleNumbers: "" }])`,
      `saveMembers(arr => addMemberOnce(arr, { id: "guest" + k, name: "Guest " + k }))`,
    ]) eq(await ph.run(code), true, `phone ${k + 1}: ${code.slice(0, 40)}`);
  }));
  const s = serverSession(srv, "S");
  eq(s.matches.length, 11 + 12, "games on server");
  eq(s.members.length, 12 + 6, "members on server");
  eq(s.members.filter((m) => m.isPaid).length, 6, "paid members");
});

await test("ด่านกันหาย: บันทึกที่จะลบหลายเกมพร้อมกัน → ไม่ยอมบันทึก", async () => {
  const srv = makeServer(); seed(srv, "S", 11, 8);
  const phone = makePhone(srv, "S", serverSession(srv, "S"));
  const ok = await phone.run(`saveMatches(arr => arr.slice(0, 5))`);
  eq(ok, false, "save should be refused");
  eq(serverSession(srv, "S").matches.length, 11, "games on server");
  assert(phone.calls.toast.some((t) => t.includes("⛔")), "user should see the ⛔ warning");
});

await test("addMemberOnce: ไม่เพิ่มชื่อซ้ำ (ชื่อเดียวกัน/ id เดียวกัน)", async () => {
  const srv = makeServer(); seed(srv, "S", 0, 3);
  const phone = makePhone(srv, "S", serverSession(srv, "S"));
  await phone.run(`saveMembers(arr => addMemberOnce(arr, { id: "x", name: "player 1" }))`);
  await phone.run(`saveMembers(arr => addMemberOnce(arr, { id: "p2", name: "Someone" }))`);
  eq(serverSession(srv, "S").members.length, 3, "members on server");
});

// ---------------------------------------------------------------------------
// 2) Server backups (Restore)
// ---------------------------------------------------------------------------
await test("สำรองข้อมูล: ไม่เกิน 1 ชุดต่อ 5 นาที, เก็บข้อมูลก่อนแก้, วนครบ 30 ช่อง", async () => {
  const srv = makeServer(); seed(srv, "S", 11, 8);
  const phone = makePhone(srv, "S", serverSession(srv, "S"));
  const every = vm.runInContext("BACKUP_EVERY_MS", phone.ctx);
  const slots = vm.runInContext("BACKUP_SLOTS", phone.ctx);
  eq(every, 5 * 60 * 1000, "BACKUP_EVERY_MS");
  eq(slots, 30, "BACKUP_SLOTS");

  await phone.run(`saveMatches(arr => [...arr, { id: "n1" }])`);
  eq(backups(srv).length, 1, "first save makes a backup");
  const b0 = srv.docs.get("settings/bk_S_0");
  eq(b0.matches.length, 11, "backup holds the data from BEFORE the change");
  eq(b0.members.length, 8, "backup holds members too");

  srv.clock += 60_000;
  await phone.run(`saveMatches(arr => [...arr, { id: "n2" }])`);
  eq(backups(srv).length, 1, "no 2nd backup within 5 minutes");

  for (let i = 0; i < 35; i++) {
    srv.clock += every;
    await phone.run(`saveMatches(arr => arr.map(m => m.id === "g1" ? { ...m, shuttleNumbers: String(${i}) } : m))`);
  }
  eq(backups(srv).length, 30, "ring keeps 30 slots");
  const newest = Math.max(...backups(srv).map((k) => srv.docs.get(k).at));
  eq(newest, srv.clock, "newest backup is the latest save");
});

await test("ล้างสลิป 30 วัน (backup:false) → ไม่ทำสำเนาที่มีรูปสลิป", async () => {
  const srv = makeServer(); seed(srv, "S", 1, 2);
  const phone = makePhone(srv, "S", serverSession(srv, "S"));
  phone.ctx.ref = { path: "sessions/S", id: "S" };
  await phone.run(`txUpdateList(ref, "members", arr => arr, { backup: false })`);
  eq(backups(srv).length, 0, "backups created");
});

await test("Restore: ย้อนทั้งเกมและสมาชิกกลับไปตามเวลา + เก็บสำเนา 'ก่อนกู้คืน' ไว้กู้กลับได้", async () => {
  const srv = makeServer(); seed(srv, "S", 11, 8);
  const phone = makePhone(srv, "S", serverSession(srv, "S"));
  await phone.run(`saveMatches(arr => [...arr, { id: "n1" }])`);          // backup slot 0 = 11 games / 8 members
  const snapshot = clone(srv.docs.get("settings/bk_S_0"));
  srv.clock += 60_000;
  await phone.run(`saveMembers(arr => arr.map(m => m.id === "p1" ? { ...m, isPaid: true } : m))`);
  await phone.run(`saveMembers(arr => addMemberOnce(arr, { id: "late", name: "Late" }))`);
  await phone.run(`saveMatches(arr => arr.filter(m => m.id !== "g1"))`);

  vm.runInContext(extractFunction("restoreBackup"), phone.ctx);
  Object.assign(phone.ctx, {
    confirm: () => true,
    fmtBackupTime: (at) => String(at),
    $: () => ({ classList: { add() {}, remove() {} } }),
  });
  phone.ctx.b = snapshot;
  await phone.run(`restoreBackup(b)`);

  const s = serverSession(srv, "S");
  eq(s.matches.map((m) => m.id).join(), snapshot.matches.map((m) => m.id).join(), "games = backup");
  eq(s.members.map((m) => m.id).join(), snapshot.members.map((m) => m.id).join(), "members = backup");
  eq(s.members.filter((m) => m.isPaid).length, 0, "paid status went back too");
  const before = backups(srv).map((k) => srv.docs.get(k)).find((x) => x.reason);
  assert(before, "a 'before restore' copy must be saved");
  eq(before.matches.length, 11, "'before restore' copy: games");
  eq(before.members.length, 9, "'before restore' copy: members");
});

// ---------------------------------------------------------------------------
// 3) Slip-image cleanup helper
// ---------------------------------------------------------------------------
await test("ลดขนาด: ลบรูปเฉพาะคนที่จ่ายแล้ว + verify QR แล้ว (เก็บข้อมูล QR)", async () => {
  const srv = makeServer(); seed(srv, "S", 0, 0);
  srv.docs.get("sessions/S").members = [
    { id: "a", isPaid: true, slipQR: "qr", slipImage: "img" },
    { id: "b", isPaid: true, slipImage: "img" },
    { id: "c", isPaid: false, slipQR: "qr", slipImage: "img" },
  ];
  const phone = makePhone(srv, "S", { members: [] }); // stale: sees nobody
  extractFunction("stripVerifiedSlipImages");
  const ok = await phone.run(`saveMembers(stripVerifiedSlipImages)`);
  eq(ok, true, "save");
  const m = serverSession(srv, "S").members;
  eq(m.length, 3, "members on server");
  eq(m[0].slipImage, undefined, "a: image removed");
  eq(m[0].slipQR, "qr", "a: QR kept");
  eq(m[1].slipImage, "img", "b: no QR → image kept");
  eq(m[2].slipImage, "img", "c: not paid → image kept");
});

// ---------------------------------------------------------------------------
// 4) Static checks: nobody writes the whole matches/members array any more
// ---------------------------------------------------------------------------
await test("ไม่มี updateDoc() ที่เขียน matches/members ทั้งก้อน", async () => {
  const bad = findCalls("updateDoc").filter((c) => /\b(matches|members)\b/.test(c.text));
  assert(bad.length === 0, `use saveMatches()/saveMembers() instead — app.js line ${bad.map((b) => b.line).join(", ")}`);
});

await test("ไม่มี saveSession() ที่ส่ง matches/members", async () => {
  const bad = findCalls("saveSession").filter((c) => /\b(matches|members)\s*[:,}]/.test(c.text));
  assert(bad.length === 0, `use saveMatches()/saveMembers() instead — app.js line ${bad.map((b) => b.line).join(", ")}`);
});

await test("ไม่มี setDoc() ทับ session ที่มีเกม/สมาชิกอยู่แล้ว", async () => {
  // setDoc on a session is only allowed for brand-new sessions (members: [], matches: [])
  const bad = findCalls("setDoc").filter((c) => /"sessions"/.test(c.text) && !/newSession/.test(c.text));
  assert(bad.length === 0, `app.js line ${bad.map((b) => b.line).join(", ")}`);
});

await test("ฟังก์ชันกันข้อมูลหาย/ค้างยังอยู่ครบ", async () => {
  for (const fn of ["txUpdateList", "saveListField", "saveMatches", "saveMembers", "addMemberOnce",
    "openBackupsModal", "restoreBackup", "deleteSessionBackups", "checkForUpdate", "checkSessionStale",
    "forceResyncFirestore", "stripVerifiedSlipImages"]) extractFunction(fn);
});

// ---------------------------------------------------------------------------
// 5) calcTotals cache never shows an old price
// ---------------------------------------------------------------------------
await test("calcTotals cache: แก้ข้อมูลช่องไหนก็ตาม ราคาต้องเปลี่ยนตาม (สุ่ม 3,000 รอบ)", async () => {
  const ctx = { console, JSON, Math, Array, Object, String, Number, isNaN, parseInt, currentSession: null };
  vm.createContext(ctx);
  vm.runInContext([
    extractLine(/^let __calcTotalsCache = .*$/m, "__calcTotalsCache"),
    extractFunction("parseShuttleCount"),
    extractFunction("__makeTotalsKey"),
    extractFunction("calcTotals"),
  ].join("\n\n"), ctx);

  let seedN = 12345;
  const rnd = () => ((seedN = (seedN * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const randomSession = () => {
    const members = Array.from({ length: 2 + Math.floor(rnd() * 6) }, (_, i) => ({
      id: `p${i}`, name: `P${i}`,
      shuttlesUsed: Math.floor(rnd() * 3), isPaid: rnd() < 0.5,
      excludeAllShuttles: rnd() < 0.1, shuttlesExcluded: Math.floor(rnd() * 2),
      manualFee: rnd() < 0.1 ? 50 : "",
    }));
    const ids = members.map((m) => m.id);
    const matches = Array.from({ length: Math.floor(rnd() * 6) }, (_, i) => ({
      id: `g${i}`, players: [pick(ids), pick(ids), pick(ids), pick(ids)],
      shuttleNumbers: pick(["1", "2", "3,4", "5-7", "", "2 3"]), exemptPlayers: rnd() < 0.2 ? [pick(ids)] : [],
    }));
    return {
      members, matches, simpleShuttleCount: rnd() < 0.5,
      courtFee: pick([0, 80, 100, 500]), courtFeeType: pick(["perPerson", "total"]),
      shuttlePrice: pick([0, 25, 30]), otherCost: pick([0, 10]), otherCostType: pick(["perPerson", "total"]),
    };
  };
  // every input calcTotals reads — if a new one is added to calcTotals, add a mutation here too
  const mutations = [
    (s) => { s.simpleShuttleCount = !s.simpleShuttleCount; },
    (s) => { s.courtFee = (+s.courtFee || 0) + 10; },
    (s) => { s.courtFeeType = s.courtFeeType === "total" ? "perPerson" : "total"; },
    (s) => { s.shuttlePrice = (+s.shuttlePrice || 0) + 5; },
    (s) => { s.otherCost = (+s.otherCost || 0) + 7; },
    (s) => { s.otherCostType = s.otherCostType === "total" ? "perPerson" : "total"; },
    (s) => { s.members.push({ id: `x${s.members.length}`, shuttlesUsed: 1 }); },
    (s) => { s.members.pop(); },
    (s) => { const m = pick(s.members); if (m) m.shuttlesUsed = (m.shuttlesUsed || 0) + 1; },
    (s) => { const m = pick(s.members); if (m) m.excludeAllShuttles = !m.excludeAllShuttles; },
    (s) => { const m = pick(s.members); if (m) m.shuttlesExcluded = (m.shuttlesExcluded || 0) + 1; },
    (s) => { const m = pick(s.members); if (m) m.manualFee = m.manualFee === "" ? 99 : ""; },
    (s) => { const g = pick(s.matches); if (g) g.shuttleNumbers = pick(["1", "3", "8,9", "1-4", ""]); },
    (s) => { const g = pick(s.matches); if (g && s.members[0]) g.exemptPlayers = g.exemptPlayers?.length ? [] : [g.players[0]]; },
    (s) => { const g = pick(s.matches); if (g && s.members.length) g.players[0] = pick(s.members).id; },
    (s) => { s.matches.push({ id: `n${s.matches.length}`, players: s.members.slice(0, 4).map((m) => m.id), shuttleNumbers: "2" }); },
    (s) => { s.matches.shift(); },
  ];
  const calcCached = (s) => { ctx.s = clone(s); return JSON.stringify(vm.runInContext("calcTotals(s)", ctx)); };
  const calcFresh = (s) => { vm.runInContext("__calcTotalsCache = { key: null, result: null }", ctx); return calcCached(s); };

  let s = randomSession();
  calcCached(s);
  for (let i = 0; i < 3000; i++) {
    if (i % 50 === 0) s = randomSession();
    const mi = Math.floor(rnd() * mutations.length);
    mutations[mi](s);
    const cached = calcCached(s);
    const fresh = calcFresh(s);
    if (cached !== fresh) throw new Error(`stale price after mutation #${mi}: ${mutations[mi].toString().slice(0, 90)}`);
  }
});

// ---------------------------------------------------------------------------
// Shuttle Stock (สต็อกลูกแบด) — คงเหลือคิดสดจากเกมจริง
// (สำเนาอื่นที่ส่ง path เข้ามาและยังไม่มีฟีเจอร์นี้ จะข้ามส่วนนี้ — ตัวหลักต้องมีเสมอ)
// ---------------------------------------------------------------------------
const hasStock = !process.argv[2] || /^function stockRemaining\s*\(/m.test(SRC);
if (hasStock) {
  const stockCtx = () => {
    const ctx = { console, JSON, Math, Array, Object, String, Number, Date, isNaN, parseInt, currentSession: null };
    vm.createContext(ctx);
    vm.runInContext([
      extractLine(/^const SHUTTLES_PER_TUBE = .*$/m, "SHUTTLES_PER_TUBE"),
      extractLine(/^const STOCK_LOOKBACK_DAYS = .*$/m, "STOCK_LOOKBACK_DAYS"),
      extractLine(/^const STOCK_MAX_TUBES = .*$/m, "STOCK_MAX_TUBES"),
      ...["parseShuttleCount", "sessionShuttlesUsed", "stockFromDate", "stockRemaining",
          "rebaseStock", "stockInfo", "stockDigitsHtml", "stockTubesSvg", "stockCardHtml", "stockRowHtml"]
        .filter(n => new RegExp(`^function ${n}\\s*\\(`, "m").test(SRC)).map(extractFunction),
    ].join("\n\n"), ctx);
    return (code, vars = {}) => { Object.assign(ctx, clone(vars)); return clone(vm.runInContext(code, ctx)); };
  };
  const game = (id, nums) => ({ id, players: ["a", "b", "c", "d"], shuttleNumbers: nums });
  const team = (id, date, nums, extra = 0) => ({
    id, date, matches: nums.map((n, i) => game(`${id}g${i}`, n)), members: [{ id: "a", shuttlesUsed: extra }],
  });

  await test("สต็อก: ลูกที่ใช้ = เบอร์ในเกม + ลูกเบิกรายคน (ทีมเก่าโหมดนับจำนวนก็ถูก)", async () => {
    const run = stockCtx();
    eq(run("sessionShuttlesUsed(s)", { s: team("T", "2026-12-20", ["1-3", "5"], 2) }), 6, "numbers + extras");
    const noPlayers = { matches: [{ id: "x", players: [], shuttleNumbers: "1-4" }], members: [] };
    eq(run("sessionShuttlesUsed(s)", { s: noPlayers }), 0, "game without players is not billed, not deducted");
    eq(run("sessionShuttlesUsed(s)", { s: { ...team("T", "2026-12-20", ["3"]), simpleShuttleCount: true } }), 3, "count mode");
  });

  await test("สต็อก: กด Update ครั้งแรก ลูกที่ใช้ไปก่อนหน้าไม่ถูกหักซ้ำ หลังจากนั้นหักตามเกม", async () => {
    const run = stockCtx();
    const before = [team("old", "2026-12-01", ["1-9"]), team("now", "2026-12-20", ["1-5"])];
    const stock = run("rebaseStock(null, sessions, 120, '2026-12-20')", { sessions: before });
    eq(run("stockRemaining(stock, sessions)", { stock, sessions: before }), 120, "right after Update");
    const after = [before[0], team("now", "2026-12-20", ["1-5", "6-7"]), team("next", "2026-12-27", ["1-4"])];
    eq(run("stockRemaining(stock, sessions)", { stock, sessions: after }), 114, "120 - 2 new - 4 next week");
    const deleted = [before[0], team("now", "2026-12-20", ["1-5"]), after[2]];
    eq(run("stockRemaining(stock, sessions)", { stock, sessions: deleted }), 116, "deleting a game gives shuttles back");
    const older = [team("old", "2026-12-01", ["1-30"]), before[1]];
    eq(run("stockRemaining(stock, sessions)", { stock, sessions: older }), 120, "teams older than the window never count");
  });

  await test("สต็อก: Update บวก/ลบจากยอดปัจจุบัน ไม่ต่ำกว่า 0 และจำค่าเตือนไว้", async () => {
    const run = stockCtx();
    const s1 = [team("T", "2026-12-20", [])];
    const first = { ...run("rebaseStock(null, sessions, 40, '2026-12-20')", { sessions: s1 }), warnTubes: 3 };
    const s2 = [team("T", "2026-12-20", ["1-10"])];
    const added = run("rebaseStock(prev, sessions, 60, '2026-12-21')", { prev: first, sessions: s2 });
    eq(run("stockRemaining(stock, sessions)", { stock: added, sessions: s2 }), 90, "40 - 10 + 60");
    eq(added.warnTubes, 3, "warnTubes kept");
    const removed = run("rebaseStock(prev, sessions, -500, '2026-12-22')", { prev: added, sessions: s2 });
    eq(run("stockRemaining(stock, sessions)", { stock: removed, sessions: s2 }), 0, "never negative");
  });

  await test("สต็อก: แปลงเป็นหลอด+ลูก และเตือนเมื่อเหลือ ≤ ที่ตั้ง (0 = ปิดเตือน)", async () => {
    const run = stockCtx();
    const info = run("stockInfo(40, 2)");
    eq(`${info.total}/${info.tubes}/${info.pcs}/${info.low}`, "40/3/4/false", "40 shuttles");
    eq(run("stockInfo(36, 3)").low, true, "exactly at threshold");
    eq(run("stockInfo(37, 3)").low, false, "one above");
    eq(run("stockInfo(0, 0)").low, false, "0 turns warning off");
  });

  await test("สต็อก: มีเฉพาะ admin ที่เห็นปุ่ม Update และตั้งค่าเตือน", async () => {
    const run = stockCtx();
    const admin = run("stockCardHtml(stockInfo(40, 2), true)");
    const helper = run("stockCardHtml(stockInfo(40, 2), false)");
    assert(admin.includes('data-stock-act="update"'), "admin can update");
    assert(!helper.includes("data-stock-act"), "helper must be view only");
  });

  const tubesIn = (html) => [...html.matchAll(/data-tube="(\d+)"/g)].map(m => Number(m[1])).join(",");
  const drawn = (html) => (html.match(/class="bc-stock-band"/g) || []).length;

  await test("สต็อก: การ์ด/แถวแสดงตัวเลขเต็มคำ + หลอดตามจำนวนจริง", async () => {
    const run = stockCtx();
    for (const fn of ["stockCardHtml(stockInfo(40, 2), true)", "stockRowHtml(stockInfo(40, 2))"]) {
      const html = run(fn);
      assert(/class="bc-stock-num[^"]*">40<\/span>/.test(html), "plain number, no flip panels: " + fn);
      eq(tubesIn(html), "12,12,12,4", "3 full tubes + 4 loose: " + fn);
      eq(drawn(html), 40, "one drawn shuttle per shuttle in stock: " + fn);
    }
    eq(tubesIn(run("stockRowHtml(stockInfo(24, 1))")), "12,12", "no empty tube when nothing is loose");
    eq(tubesIn(run("stockRowHtml(stockInfo(0, 2))")), "0", "empty stock shows one empty tube");
    assert(/class="bc-stock-num[^"]*">40<\/span>\s*<span class="bc-stock-caption"><span class="bc-stock-unit">shuttles<\/span>3 tubes \+ 4 pcs<\/span>/.test(run("stockCardHtml(stockInfo(40, 2), true)")), "two-line caption beside the number");
    assert(run("stockCardHtml(stockInfo(18, 2), true)").includes("1 tube + 6 pcs"), "singular caption");
  });

  await test("สต็อก: หลอดเยอะมาก การ์ดและแถววาดไม่เกิน 4 ช่อง + บอกจำนวนที่เหลือ", async () => {
    const run = stockCtx();
    const card = run("stockCardHtml(stockInfo(200, 2), true)");
    eq(tubesIn(card), "12,12,8", "card: 2 full + the loose one, +N takes the 4th slot");
    assert(card.includes(">+14<"), "card hidden tube count");
    assert(/class="bc-stock-num bc-stock-num-long">200<\/span>/.test(card), "number stays exact, smaller for 3 digits");
    const row = run("stockRowHtml(stockInfo(200, 2))");
    eq(tubesIn(row), "12,12,8", "row uses the same 4 slots");
    assert(row.includes(">+14<"), "row hidden tube count");
  });

  await test("สต็อก: admin กดที่ตัวเลขเพื่อ Update (ไม่มีปุ่ม Update แยก) การ์ดไม่มีเฟืองแล้ว", async () => {
    const run = stockCtx();
    const admin = run("stockCardHtml(stockInfo(40, 2), true)");
    assert(/<button[^>]*data-stock-act="update"[^>]*>\s*<span class="bc-stock-num/.test(admin), "number is the update button");
    assert(!/>\s*Update\s*</.test(admin), "no separate Update button");
    assert(!admin.includes('data-stock-act="warn"'), "gear moved into the Update window");
    assert(/class="bc-stock [^"]*\bpr-10\b/.test(admin), "tubes keep their old place, 40px in from the right edge");
    const helper = run("stockCardHtml(stockInfo(40, 2), false)");
    assert(!helper.includes("<button"), "helper has nothing to press");
    assert(/>\s*Update\s*</.test(run("stockCardHtml(null, true)")), "never set up yet: keep the Update button");
  });

  await test("สต็อก: ใกล้หมดแล้วการ์ดและแถวเปลี่ยนเป็นสีเตือน", async () => {
    const run = stockCtx();
    for (const fn of ["stockCardHtml(stockInfo(18, 2), false)", "stockRowHtml(stockInfo(18, 2))"]) {
      const low = run(fn);
      assert(low.includes("bc-stock-low") && low.includes("Low stock"), "low: " + fn);
    }
    assert(!run("stockCardHtml(stockInfo(40, 2), false) + stockRowHtml(stockInfo(40, 2))").includes("bc-stock-low"), "normal");
  });

  await test("สต็อก: admin 2 เครื่องกด Update พร้อมกัน → ได้ครบทั้งสองยอด", async () => {
    const srv = makeServer();
    const sessions = [team("T", "2026-12-20", ["1-2"])];
    const makeAdmin = () => {
      const phone = makePhone(srv, "T", sessions[0]);
      Object.assign(phone.ctx, {
        STOCK_DOC: { path: "settings/shuttleStock", id: "shuttleStock" }, SESSIONS: {},
        query: () => ({}), where: () => ({}), todayISO: () => "2026-12-20",
        getDocsFromServer: async () => ({ docs: sessions.map((x) => ({ id: x.id, data: () => clone(x) })) }),
      });
      phone.run([
        extractLine(/^const STOCK_LOOKBACK_DAYS = .*$/m, "STOCK_LOOKBACK_DAYS").replace("const", "var"),
        ...["parseShuttleCount", "sessionShuttlesUsed", "stockFromDate", "stockRemaining",
            "rebaseStock", "saveShuttleStock"].map(extractFunction),
      ].join("\n\n"));
      return phone;
    };
    await Promise.all([makeAdmin().run("saveShuttleStock(60)"), makeAdmin().run("saveShuttleStock(12)")]);
    eq(srv.docs.get("settings/shuttleStock").count, 72, "both updates applied");
  });

  await test("ทีมใหม่ใช้ระบบเบอร์ลูก ไม่คัดลอกโหมดนับจำนวนจากทีมก่อน", async () => {
    assert(!/simpleShuttleCount:\s*!!/.test(SRC), "a new team still copies simpleShuttleCount");
  });
}
if (hasStock) {
  await test("สต็อก: แถวหน้าจัดเกมเป็นบรรทัดเดียว — เลขนำ ชื่อ+จำนวนหลอดตาม", async () => {
    const ctx = vm.createContext({ Math, Array, String });
    vm.runInContext([extractLine(/^const SHUTTLES_PER_TUBE = .*$/m, "SHUTTLES_PER_TUBE"), extractLine(/^const STOCK_MAX_TUBES = .*$/m, "STOCK_MAX_TUBES"),
      ...["stockInfo", "stockDigitsHtml", "stockTubesSvg", "stockRowHtml"].map(extractFunction)].join("\n\n"), ctx);
    const row = vm.runInContext("stockRowHtml(stockInfo(40, 2))", ctx);
    assert(/<span class="bc-stock-num bc-stock-num-sm">40<\/span>\s*<div class="shrink-0">\s*<div class="bc-stock-title">Stock<\/div>\s*<div class="bc-stock-caption">shuttles · 3 tubes \+ 4 pcs<\/div>/.test(row), "number, then title over tube count");
    const low = vm.runInContext("stockRowHtml(stockInfo(18, 2))", ctx);
    assert(low.includes(">Low stock</div>") && low.includes("shuttles · 1 tube + 6 pcs"), "low + singular");
  });

  await test("สต็อก: กดเฟืองในหน้าต่าง Update → เปิดซ้อนด้านบน (ห้ามปิดหน้า Update ไม่งั้นระบบ Back ปิดทั้งคู่) และเลขที่พิมพ์ไว้ไม่หาย", async () => {
    const from = SRC.indexOf('document.addEventListener("click", e => {\n  const act = e.target.closest("[data-stock-act]")');
    assert(from >= 0, "stock click handler not found");
    const code = SRC.slice(from, SRC.indexOf("\n});\n", from) + 4);
    const els = {};
    const el = (id) => els[id] ||= { value: "", hidden: true, classList: {
      add: () => { els[id].hidden = true; }, remove: () => { els[id].hidden = false; }, toggle: (_c, on) => { els[id].hidden = on; } } };
    let click;
    vm.runInContext(code, vm.createContext({
      document: { addEventListener: (_t, fn) => { click = fn; } }, $: el, isAuthed: () => true,
      shuttleStock: { warnTubes: 3 }, renderStockPreview: () => {}, stockNumber: () => 0 }));
    const press = (act) => click({ target: { closest: (sel) => sel === "[data-stock-act]" ? { dataset: { stockAct: act } } : null } });
    press("update");
    el("fldStockTubes").value = 4;
    press("warn");
    eq(els.stockWarnModal.hidden, false, "warning window opens");
    eq(els.stockUpdateModal.hidden, false, "update window stays underneath");
    eq(els.fldStockTubes.value, 4, "typed tubes are kept");
    eq(els.fldStockWarn.value, 3, "current warning level is loaded");
  });
}

if (hasStock && !process.argv[2]) {
  await test("สต็อก: เฟืองตั้งค่าเตือนอยู่ในหน้าต่าง Update stock", async () => {
    const html = fs.readFileSync(path.join(path.dirname(path.resolve(import.meta.dirname, "../app.js")), "index.html"), "utf8");
    const modal = html.slice(html.indexOf('id="stockUpdateModal"'), html.indexOf('id="stockWarnModal"'));
    assert(/<button[^>]*id="btnStockWarnOpen"[^>]*data-stock-act="warn"/.test(modal), "gear button inside the update window");
  });
}


// ---------------------------------------------------------------------------
// 6) Version / cache bump (only when index.html & sw.js sit next to app.js)
// ---------------------------------------------------------------------------
const indexPath = path.join(appDir, "index.html");
const swPath = path.join(appDir, "sw.js");
if (fs.existsSync(indexPath) && fs.existsSync(swPath)) {
  await test("เลขเวอร์ชัน: app.js?v= และ premium.css?v= ใน index.html ตรงกัน", async () => {
    const html = fs.readFileSync(indexPath, "utf8");
    const js = /app\.js\?v=([\w.]+)/.exec(html)?.[1];
    const css = /premium\.css\?v=([\w.]+)/.exec(html)?.[1];
    assert(js, "app.js?v= not found in index.html");
    eq(css, js, "premium.css?v= vs app.js?v=");
  });
  await test("sw.js มี CACHE_NAME (อย่าลืมเพิ่มเลขทุกครั้งที่แก้)", async () => {
    assert(/const CACHE_NAME = "badcount-v\d+"/.test(fs.readFileSync(swPath, "utf8")), "CACHE_NAME not found");
  });
}

// ---------------------------------------------------------------------------
console.log(`\nBadCount tests — ${path.relative(process.cwd(), appPath) || appPath}\n`);
console.log(results.join("\n"));
console.log(`\n${failed === 0 ? "✅" : "❌"} ${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
