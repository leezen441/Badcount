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
import { fileURLToPath, pathToFileURL } from "node:url";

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
    blockIfOffline: () => false, // these fake phones are online (offline case has its own tests)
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
      optionalFunction("swapTeamsInMatch"),        // v3.31.2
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
// Audit Log checks (ตรวจความผิดปกติของก๊วน) + ยอดตอนติ๊กจ่าย + เตือนตอนปิด Court
// ---------------------------------------------------------------------------
const hasAudit = !process.argv[2] || /^function auditSession\s*\(/m.test(SRC);
if (hasAudit) {
  const auditCtx = (extra = {}) => {
    const ctx = { console, JSON, Math, Array, Object, String, Number, Set, Map, Date, isNaN, parseInt, parseFloat,
      currentSession: null, shuttleStock: null, ...extra };
    vm.createContext(ctx);
    vm.runInContext([
      extractLine(/^const fmt = .*$/m, "fmt"),
      extractLine(/^const AUDIT_MANY_SHUTTLES = .*$/m, "AUDIT_MANY_SHUTTLES"),
      extractLine(/^const AUDIT_PAID_TOLERANCE = .*$/m, "AUDIT_PAID_TOLERANCE"),
      extractLine(/^let __calcTotalsCache = .*$/m, "__calcTotalsCache"),
      ...["listShuttleNumbers", "parseShuttleCount", "formatShuttleNumbers", "sessionShuttlesUsed", "stockRemaining",
          "__makeTotalsKey", "calcTotals", "hasManualFee", "auditSession", "runAudit", "closeCourtWarning",
          "billFor", "paidFields"].map(extractFunction),
    ].join("\n\n"), ctx);
    return (code, vars = {}) => { Object.assign(ctx, vars); return clone(vm.runInContext(code, ctx)); };
  };
  const aMembers = (n) => Array.from({ length: n }, (_, i) => ({ id: `p${i + 1}`, name: `P${i + 1}`, isPaid: false, shuttlesUsed: 0 }));
  const aGame = (id, players, nums, extra = {}) => ({ id, players, shuttleNumbers: nums, exemptPlayers: [], ...extra });
  const ALL4 = ["p1", "p2", "p3", "p4"];
  const aTeam = (over = {}) => ({ id: "T", date: "2026-12-20", status: "open", courtFee: 100, courtFeeType: "perPerson",
    shuttlePrice: 10, members: aMembers(4), matches: [], ...over });
  const audit = (s, stock = null) => auditCtx()("runAudit(s)", { s, shuttleStock: stock });
  const warns = (a) => a.issues.filter((i) => i.level === "warn");
  const hasText = (list, re) => list.some((i) => re.test(i.text));

  await test("Audit: ก๊วนปกติ (ทุกเกมมีลูก 2-4 คน กด Done แล้ว) → ไม่มีเรื่องเตือน", async () => {
    const a = audit(aTeam({ matches: [aGame("a", ALL4, "1", { finished: true }), aGame("b", ALL4, "2", { finished: true })] }));
    eq(warns(a).length, 0, "warnings");
    eq(Object.keys(a.matchIssues).length, 0, "per-game chips");
    eq(a.issues.length, 0, "no notes either");
  });

  await test("Audit: เกมมีผู้เล่นแต่ไม่ได้ใส่ลูก → เตือน (ทั้งโหมดเบอร์ลูกและโหมดนับจำนวน)", async () => {
    const a = audit(aTeam({ matches: [aGame("a", ALL4, "1"), aGame("b", ALL4, "")] }));
    const w = warns(a).filter((i) => /ไม่ได้ใส่ลูก/.test(i.text));
    eq(w.length, 1, "one game without shuttles");
    eq(w[0].game, 2, "game number is 1-based");
    eq(w[0].close, true, "worth stopping the close");
    eq(a.matchIssues[1].length, 1, "chip on that game");
    assert(!a.matchIssues[0], "game 1 is fine");
    const simple = audit(aTeam({ simpleShuttleCount: true, matches: [aGame("a", ALL4, "0")] }));
    assert(hasText(warns(simple), /ไม่ได้ใส่ลูก/), "count mode: 0 shuttles");
  });

  await test("Audit: เกมที่กำลังเล่นอยู่ (ยังไม่ Done) ยังไม่ใส่ลูกได้ ไม่ฟ้องว่าลืมใส่", async () => {
    const live = aTeam({ matches: [aGame("a", ALL4, "1", { finished: true }), aGame("b", ALL4, "")] });
    assert(!hasText(audit(live).issues, /ไม่ได้ใส่ลูก/), "in-progress game");
    const legacy = aTeam({ matches: [aGame("a", ALL4, "1"), aGame("b", ALL4, "")] });
    assert(hasText(audit(legacy).issues, /ไม่ได้ใส่ลูก/), "nobody ever pressed Done → can't tell, so check");
    const closed = aTeam({ status: "closed", matches: [aGame("a", ALL4, "1", { finished: true }), aGame("b", ALL4, "")] });
    assert(hasText(audit(closed).issues, /ไม่ได้ใส่ลูก/), "closed team → every game should have shuttles");
  });

  await test("Audit: เกมเดียวใช้ลูก 5 ลูกขึ้นไป → เตือน (4 ลูกยังปกติ)", async () => {
    const a = audit(aTeam({ matches: [aGame("a", ALL4, "1-4"), aGame("b", ALL4, "5-9")] }));
    const w = warns(a).filter((i) => /ลูก/.test(i.text) && i.game);
    eq(w.length, 1, "only the 5-shuttle game");
    eq(w[0].game, 2, "which game");
    assert(/5 ลูก/.test(w[0].text), "says how many");
  });

  await test("Audit: ผู้เล่นไม่ใช่ 2 หรือ 4 คน → เตือน (0 คน = ไม่ถูกคิดเงิน)", async () => {
    const a = audit(aTeam({ matches: [aGame("a", ["p1", "p2"], "1"), aGame("b", ALL4, "2"),
      aGame("c", ["p1", "p2", "p3"], "3"), aGame("d", [], "4")] }));
    const w = warns(a).filter((i) => i.game);
    eq(w.map((i) => i.game).join(), "3,4", "only 3 players and 0 players");
    assert(/3 คน/.test(w[0].text), "3 players text");
    assert(/ไม่มีผู้เล่น/.test(w[1].text), "no players text");
  });

  await test("Audit: คนเดียวอยู่หลายเกมที่ยังไม่จบ → แจ้ง (ไม่นับตอนปิด Court เพราะอาจจัดคิวล่วงหน้า)", async () => {
    const base = { finished: true };
    const a = audit(aTeam({ matches: [aGame("a", ALL4, "1", base), aGame("b", ALL4, "2"), aGame("c", ["p1", "p5", "p6", "p7"], "3")],
      members: aMembers(7) }));
    const w = a.issues.filter((i) => /หลายเกม/.test(i.text));
    eq(w.length, 1, "only p1 is in two live games");
    assert(/P1/.test(w[0].text) && /2/.test(w[0].text) && /3/.test(w[0].text), "names the player and games");
    eq(w[0].close, false, "not a reason to stop closing");
    const none = audit(aTeam({ matches: [aGame("a", ALL4, "1"), aGame("b", ALL4, "2")] }));
    assert(!hasText(none.issues, /หลายเกม/), "no Done pressed at all → old data, skip");
    const closed = audit(aTeam({ status: "closed", matches: [aGame("a", ALL4, "1", base), aGame("b", ALL4, "2"), aGame("c", ALL4, "3")] }));
    assert(!hasText(closed.issues, /หลายเกม/), "closed team");
    const done = audit(aTeam({ matches: [aGame("a", ALL4, "1", base), aGame("b", ALL4, "2", base)] }));
    assert(!hasText(done.issues, /หลายเกม/), "finished games never overlap");
  });

  await test("Audit: ติ๊กจ่ายแล้วแต่ยังอยู่ในเกมที่ยังไม่จบ → เตือนตอนปิด Court", async () => {
    const members = aMembers(4); members[0].isPaid = true;
    const a = audit(aTeam({ members, matches: [aGame("a", ALL4, "1", { finished: true }), aGame("b", ALL4, "2")] }));
    const w = warns(a).filter((i) => /จ่ายแล้ว/.test(i.text) && /ยังไม่จบ/.test(i.text));
    eq(w.length, 1, "one paid player in a live game");
    assert(/P1/.test(w[0].text) && /2/.test(w[0].text), "who and which game");
    eq(w[0].close, true, "stops the close");
  });

  await test("Audit: ปิด Court ทั้งที่ยังมีเกมไม่ได้กด Done → นับเกมค้าง (เฉพาะทีมที่ใช้ Done และยังเปิดอยู่)", async () => {
    const live = aTeam({ matches: [aGame("a", ALL4, "1", { finished: true }), aGame("b", ALL4, "2"), aGame("c", ALL4, "3")] });
    const w = warns(audit(live)).filter((i) => /ไม่ได้กด Done/.test(i.text));
    eq(w.length, 1, "one summary line");
    assert(/2 เกม/.test(w[0].text) && /2, 3/.test(w[0].text), "count and which games");
    eq(w[0].close, true, "stops the close");
    assert(!hasText(audit(aTeam({ matches: [aGame("a", ALL4, "1"), aGame("b", ALL4, "2")] })).issues, /ไม่ได้กด Done/), "Done never used → skip");
    assert(!hasText(audit({ ...live, status: "closed" }).issues, /ไม่ได้กด Done/), "closed team");
  });

  await test("Audit: ติ๊กจ่ายไว้แล้วยอดเปลี่ยนทีหลัง → บอกว่าต้องเก็บเพิ่ม/จ่ายเกินเท่าไหร่ (ต่ำกว่า 0.5 บาทไม่ฟ้อง)", async () => {
    const mk = (paid, cost, isPaid = true) => { const m = aMembers(4); m[0].isPaid = isPaid; if (cost !== undefined) m[0].paidCost = paid; return aTeam({ members: m, matches: [aGame("a", ALL4, "1-3", { finished: true })] }); };
    // everyone's bill = 100 + 3 shuttles × 10 = 130
    const more = warns(audit(mk(100, 1))).filter((i) => /P1/.test(i.text) && /จ่ายไป/.test(i.text));
    eq(more.length, 1, "paid 100 but owes 130");
    assert(/100\.00/.test(more[0].text) && /130\.00/.test(more[0].text) && /เก็บเพิ่ม 30\.00/.test(more[0].text), more[0].text);
    eq(more[0].close, true, "stops the close");
    assert(/จ่ายเกิน 30\.00/.test(warns(audit(mk(160, 1)))[0].text), "overpaid");
    eq(warns(audit(mk(130.3, 1))).length, 0, "30 satang is noise");
    eq(warns(audit(mk(100, 1, false))).length, 0, "not paid → nothing to compare");
    eq(warns(audit(mk(undefined, undefined))).length, 0, "paid before we recorded amounts → skip");
  });

  await test("Audit: คนที่ตั้งราคาเอง (manualFee) → แจ้งทั้งราคาที่ตั้งและราคาถ้าคำนวณปกติ และไม่ทำให้ยอดของก๊วนเพี้ยน", async () => {
    const m = aMembers(4); m[0].manualFee = 50;
    const s = aTeam({ members: m, matches: [aGame("a", ALL4, "1-3", { finished: true })] });
    const run = auditCtx();
    const a = run("runAudit(s)", { s });
    const n = a.issues.filter((i) => /ตั้งราคาเอง/.test(i.text));
    eq(n.length, 1, "one manual price");
    assert(/P1/.test(n[0].text) && /50\.00/.test(n[0].text) && /130\.00/.test(n[0].text), n[0].text);
    eq(n[0].level, "info", "just a note");
    eq(n[0].close, false, "never stops the close");
    eq(run("calcTotals(s).perMember[0]", { s }), 50, "totals cache not poisoned by the audit's what-if");
    eq(run("calcTotals(s).perMember[1]", { s }), 130, "others unchanged");
  });

  await test("Audit: เบอร์ลูกข้าม (เช่น 1,2,4) → แจ้งเบอร์ที่หาย (โหมดเบอร์ลูกเท่านั้น, เริ่มที่เบอร์อื่นไม่ฟ้อง)", async () => {
    const gaps = audit(aTeam({ matches: [aGame("a", ALL4, "1-2"), aGame("b", ALL4, "4"), aGame("c", ALL4, "7-8")] }));
    const g = gaps.issues.filter((i) => /ข้ามเบอร์/.test(i.text));
    eq(g.length, 1, "one note");
    assert(/3, 5-6/.test(g[0].text), g[0].text);
    eq(g[0].level, "info", "just a note");
    assert(!hasText(audit(aTeam({ matches: [aGame("a", ALL4, "1-2"), aGame("b", ALL4, "3-4")] })).issues, /ข้ามเบอร์/), "contiguous");
    assert(!hasText(audit(aTeam({ matches: [aGame("a", ALL4, "3-4"), aGame("b", ALL4, "5")] })).issues, /ข้ามเบอร์/), "starting at 3 is fine");
    assert(!hasText(audit(aTeam({ simpleShuttleCount: true, matches: [aGame("a", ALL4, "2"), aGame("b", ALL4, "9")] })).issues, /ข้ามเบอร์/), "count mode has no numbers");
  });

  await test("Audit: สมาชิกที่ไม่ได้ลงเล่นสักเกม → แจ้งชื่อ (ยังโดนค่าสนาม) แต่ไม่แจ้งถ้ายังไม่มีเกม", async () => {
    const a = audit(aTeam({ members: aMembers(6), matches: [aGame("a", ALL4, "1", { finished: true })] }));
    const n = a.issues.filter((i) => /ไม่ได้ลงเล่น/.test(i.text));
    eq(n.length, 1, "one note");
    assert(/P5/.test(n[0].text) && /P6/.test(n[0].text) && !/P1/.test(n[0].text), n[0].text);
    eq(n[0].close, false, "never stops the close");
    assert(!hasText(audit(aTeam({ members: aMembers(6) })).issues, /ไม่ได้ลงเล่น/), "no games yet");
  });

  await test("Audit: คนเล่นแต่ไม่เสียค่าลูกเลย (ยกเว้นทุกเกม/ยกเว้นทั้งหมด) → แจ้ง", async () => {
    const a = audit(aTeam({ matches: [aGame("a", ALL4, "1-2", { exemptPlayers: ["p1"], finished: true }), aGame("b", ALL4, "3", { exemptPlayers: ["p1"], finished: true })] }));
    const n = a.issues.filter((i) => /ไม่ต้องจ่ายค่าลูก/.test(i.text));
    eq(n.length, 1, "one note");
    assert(/P1/.test(n[0].text) && !/P2/.test(n[0].text), n[0].text);
    const m = aMembers(4); m[1].excludeAllShuttles = true;
    const b = audit(aTeam({ members: m, matches: [aGame("a", ALL4, "1", { finished: true })] }));
    assert(/P2/.test(b.issues.find((i) => /ไม่ต้องจ่ายค่าลูก/.test(i.text))?.text || ""), "excludeAllShuttles");
    assert(!hasText(audit(aTeam({ matches: [aGame("a", ALL4, "1", { finished: true })] })).issues, /ไม่ต้องจ่ายค่าลูก/), "everyone pays → no note");
  });

  await test("Audit: สรุปท้ายตาราง — จำนวนเกม/ลูก ตรงกับที่ใช้คิดเงิน และสต็อกหักตรงกับสูตรสต็อกจริง", async () => {
    const m = aMembers(4); m[3].shuttlesUsed = 2;
    const s = aTeam({ members: m, matches: [aGame("a", ALL4, "1-3", { finished: true }), aGame("b", ALL4, "4", { finished: true }), aGame("x", [], "9")] });
    const run = auditCtx();
    const a = run("runAudit(s)", { s, shuttleStock: null });
    eq(a.summary.games, 2, "games with players");
    eq(a.summary.matchShuttles, 4, "shuttles in games");
    eq(a.summary.manualShuttles, 2, "personal shuttles");
    eq(a.summary.totalShuttles, run("calcTotals(s).totalShuttles", { s }), "same total the bill uses");
    eq(a.summary.totalShuttles, 6, "4 + 2");
    eq(a.summary.shuttleCost, run("calcTotals(s).totalShuttleCost", { s }), "same shuttle money the bill uses");
    eq(a.summary.stockUsed, null, "no stock set up");
    const stock = { count: 100, fromDate: "2026-12-13", baseline: { T: 2 }, warnTubes: 2 };
    const b = run("runAudit(s)", { s, shuttleStock: stock });
    eq(b.summary.stockUsed, 4, "6 used − 2 already counted when stock was last updated");
    eq(b.summary.stockUsed, 100 - run("stockRemaining(stock, [s])", { stock, s }), "same as the real stock formula");
    const old = run("runAudit(s)", { s: { ...s, date: "2026-12-01" }, shuttleStock: stock });
    eq(old.summary.stockUsed, 0, "team older than the stock window never counts");
    eq(old.summary.stockUsed, 100 - run("stockRemaining(stock, [s])", { stock, s: { ...s, date: "2026-12-01" } }), "same as the real formula (old team)");
  });

  await test("Audit: ไม่แก้ข้อมูลที่ตรวจ และไม่พังกับข้อมูลเก่า/ขาด (a1-b2, ไม่มี members/matches)", async () => {
    const s = aTeam({ members: aMembers(4).map((m, i) => i === 0 ? { ...m, manualFee: 40, isPaid: true, paidCost: 10 } : m),
      matches: [aGame("a", ALL4, "1-3", { finished: true }), aGame("b", ALL4, "")] });
    const before = JSON.stringify(s);
    audit(s);
    eq(JSON.stringify(s), before, "input untouched");
    const legacy = { id: "L", date: "2026-01-01", members: aMembers(4), matches: [{ id: "o", a1: "p1", a2: "p2", b1: "p3", b2: "p4", shuttleNumbers: "1" }] };
    eq(warns(audit(legacy)).length, 0, "old a1..b2 games");
    for (const odd of [{}, { members: null, matches: null }, { members: [], matches: [] }]) audit(odd);
  });

  await test("เตือนตอนปิด Court: ไม่มีเรื่อง = ปิดเงียบๆ, มีเรื่อง = ข้อความรวมเรื่องที่ควรเช็ก (ไม่ใส่ข้อมูลเฉยๆ)", async () => {
    const run = auditCtx();
    const clean = aTeam({ matches: [aGame("a", ALL4, "1", { finished: true })] });
    eq(run("closeCourtWarning(s)", { s: clean }), null, "clean team closes silently");
    const m = aMembers(4); m[0].manualFee = 50;
    eq(run("closeCourtWarning(s)", { s: { ...clean, members: m } }), null, "notes alone never interrupt");
    const bad = aTeam({ matches: [aGame("a", ALL4, "1", { finished: true }), aGame("b", ALL4, ""), aGame("c", ALL4, "1-6")] });
    const msg = run("closeCourtWarning(s)", { s: bad });
    assert(/2 เรื่อง/.test(msg), "counts the problems: " + msg);
    assert(/เกมที่ 2/.test(msg) && /เกมที่ 3/.test(msg), "names the games");
    assert(/ปิด Court ต่อไหม/.test(msg), "asks");
    const many = aTeam({ matches: Array.from({ length: 12 }, (_, i) => aGame("g" + i, ALL4, "")) });
    const longMsg = run("closeCourtWarning(s)", { s: many });
    assert(/อีก 4 เรื่อง/.test(longMsg) && longMsg.split("\n").filter((l) => l.startsWith("•")).length === 8, "long lists are cut at 8");
  });

  await test("ปุ่มปิด Court: ยกเลิกคำเตือน = ไม่ปิด · ยืนยัน = ปิด · ตัวตรวจพัง = ยังปิดได้ · เปิดใหม่ไม่ถามอะไร", async () => {
    const from = SRC.indexOf('$("btnCloseSession").addEventListener("click", () => {');
    assert(from >= 0, "close handler not found");
    const code = SRC.slice(from, SRC.indexOf("\n});\n", from) + 4);
    const make = (status, warning) => {
      const saved = []; const asked = []; let click;
      const ctx = { $: () => ({ addEventListener: (_t, fn) => { click = fn; } }), console: { log() {}, warn() {}, error() {} },
        currentSession: { status },
        closeCourtWarning: () => { if (warning === "throw") throw new Error("boom"); return warning; },
        confirm: (m) => { asked.push(m); return ctx.answer; }, answer: true,
        saveSession: (p) => saved.push(p), toast: () => {} };
      vm.runInContext(code, vm.createContext(ctx));
      return { ctx, saved, asked, press: () => click() };
    };
    let t = make("open", "มีเรื่อง"); t.ctx.answer = false; t.press();
    eq(t.saved.length, 0, "cancelled → stays open"); eq(t.asked.length, 1, "asked once");
    t = make("open", "มีเรื่อง"); t.press();
    eq(JSON.stringify(t.saved), '[{"status":"closed"}]', "confirmed → closes");
    t = make("open", null); t.press();
    eq(t.asked.length, 0, "nothing to say → no question"); eq(t.saved.length, 1, "closes");
    t = make("open", "throw"); t.press();
    eq(JSON.stringify(t.saved), '[{"status":"closed"}]', "a bug in the checker must never block closing");
    t = make("closed", "มีเรื่อง"); t.press();
    eq(t.asked.length, 0, "reopening asks nothing"); eq(JSON.stringify(t.saved), '[{"status":"open"}]', "reopens");
  });

  await test("ติ๊กจ่าย: เก็บยอดตอนจ่าย (paidCost) ปัด 2 ตำแหน่ง · เลิกจ่ายล้างเป็น null · ไม่มี undefined ส่งเข้า Firestore", async () => {
    const run = auditCtx();
    const s = aTeam({ courtFee: 100, courtFeeType: "total", members: aMembers(3), matches: [aGame("a", ["p1", "p2"], "1-3")] });
    const paid = run("paidFields(true, 'p1')", { currentSession: s });
    eq(paid.isPaid, true, "isPaid"); eq(paid.paidCost, 63.33, "100/3 + 3 × 10 rounded to satang");
    eq(run("paidFields(true, 'p1', 99.999)", { currentSession: s }).paidCost, 100, "pre-computed bill wins and is rounded");
    const un = run("paidFields(false, 'p1')", { currentSession: s });
    eq(un.isPaid, false, "unpaid"); eq(un.paidCost, null, "cleared");
    const ghost = run("paidFields(true, 'nobody')", { currentSession: s });
    eq(ghost.paidCost, null, "unknown member → null, never undefined");
    assert(Object.keys(ghost).includes("paidCost"), "key present");
  });

  await test("Audit: ไม่ใช้ไวยากรณ์ใหม่เกินที่แอปใช้อยู่ (||= &&= ??= พัง iPhone iOS 13 ทั้งแอป)", async () => {
    assert(!/\|\|=|&&=|\?\?=/.test(SRC.replace(/\/\/.*$/gm, "")), "logical assignment operators need iOS 14+");
  });

  await test("ติ๊กจ่าย: เก็บยอดพังเมื่อไหร่ ต้องไม่ทำให้การบันทึกการจ่ายเงินล้ม (ได้ paidCost = null แล้วจ่ายต่อได้)", async () => {
    const run = auditCtx();
    const broken = { members: [{ id: "p1", name: "P1" }], matches: 5, courtFee: 100 };   // matches is not a list → calcTotals throws
    let r;
    try { r = run("paidFields(true, 'p1')", { currentSession: broken }); } catch (e) { throw new Error("paidFields threw: " + e.message); }
    eq(r.isPaid, true, "still marks as paid"); eq(r.paidCost, null, "amount unknown");
    eq(run("billFor('p1')", { currentSession: broken }), null, "billFor swallows the error");
  });

  await test("ติ๊กจ่ายทุกทางผ่าน paidFields (ติ๊กรายคน / จ่ายทั้งหมด / สลิป / สแกนกล้อง) ไม่มีจุดไหนตั้ง isPaid เองจนลืมเก็บยอด", async () => {
    const literal = SRC.match(/\bisPaid:\s*(?:true|false|paid)\b/g) || [];
    eq(literal.length, 2, "only paidFields itself writes isPaid: true/false");
    eq((SRC.match(/\bpaidFields\(/g) || []).length, 5, "1 definition + toggle, mark-all, slip upload, camera scan");
  });

  await test("จ่ายทั้งหมด: เก็บยอดของแต่ละคน ณ ตอนกดยืนยัน · คนที่จ่ายไปก่อนแล้วไม่ถูกเขียนทับ", async () => {
    const srv = makeServer();
    const members = aMembers(4); members[0].isPaid = true; members[0].paidCost = 111;
    const sess = aTeam({ members, matches: [aGame("a", ALL4, "1-3", { finished: true })] });
    srv.docs.set("sessions/T", clone(sess));
    const phone = makePhone(srv, "T", sess);
    const from = SRC.indexOf('$("btnMarkAllPaid").addEventListener("click", () => {');
    assert(from >= 0, "mark-all handler not found");
    const code = SRC.slice(from, SRC.indexOf("\n});\n", from) + 4);
    let click;
    Object.assign(phone.ctx, { $: () => ({ disabled: false, addEventListener: (_t, fn) => { click = fn; } }), confirm: () => true, shuttleStock: null });
    phone.run([extractLine(/^const fmt = .*$/m, "fmt"), extractLine(/^let __calcTotalsCache = .*$/m, "__calcTotalsCache"),
      ...["listShuttleNumbers", "parseShuttleCount", "__makeTotalsKey", "calcTotals", "billFor", "paidFields"].map(extractFunction), code].join("\n\n"));
    click();
    await new Promise((r) => setTimeout(r, 80));
    const got = serverSession(srv, "T").members;
    eq(got.filter((m) => m.isPaid).length, 4, "everyone paid");
    eq(got[0].paidCost, 111, "already-paid member keeps the amount recorded when they paid");
    eq(got[1].paidCost, 130, "others get today's bill (100 + 3 × 10)");
    assert(got.every((m) => m.paidCost === null || typeof m.paidCost === "number"), "no undefined/NaN");
  });

  if (!process.argv[2]) {
    await test("Audit Log: หน้าต่างมีที่แสดงผลตรวจ (auditLogFindings) และสรุปท้ายตาราง (auditLogSummary)", async () => {
      const html = fs.readFileSync(path.join(appDir, "index.html"), "utf8");
      const modal = html.slice(html.indexOf('id="auditLogModal"'), html.indexOf('id="pauseMembersModal"'));
      assert(modal.includes('id="auditLogFindings"'), "findings box");
      assert(modal.includes('id="auditLogSummary"'), "summary box");
      assert(modal.indexOf('id="auditLogFindings"') < modal.indexOf("<table") && modal.indexOf("</table>") < modal.indexOf('id="auditLogSummary"'), "findings above the table, summary below it");
    });
  }
}

// ---------------------------------------------------------------------------
// 5c) Offline bar (v3.30.0, Badcount only — kdy skips until it gets the feature)
// ---------------------------------------------------------------------------
const hasOffline = !process.argv[2] || /^function updateOfflineBar\s*\(/m.test(SRC);
if (hasOffline) {
  const offlineCtx = (onLine, bar) => {
    const ctx = { navigator: { onLine }, document: { getElementById: (id) => (id === "offlineBar" ? bar : null) } };
    vm.createContext(ctx);
    vm.runInContext([extractLine(/^const \$ = .*$/m, "$ helper"), extractFunction("updateOfflineBar"), "updateOfflineBar();"].join("\n"), ctx);
  };
  const fakeBar = (hidden) => {
    const set = new Set(hidden ? ["hidden"] : []);
    return { set, classList: { toggle: (c, on) => { if (on === undefined) on = !set.has(c); on ? set.add(c) : set.delete(c); return on; },
      add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c) } };
  };
  await test("แถบออฟไลน์: ไม่มีเน็ต → โชว์แถบ", async () => {
    const bar = fakeBar(true); offlineCtx(false, bar);
    assert(!bar.set.has("hidden"), "bar should be visible when offline");
  });
  await test("แถบออฟไลน์: มีเน็ต → ซ่อนแถบ", async () => {
    const bar = fakeBar(false); offlineCtx(true, bar);
    assert(bar.set.has("hidden"), "bar should be hidden when online");
  });
  await test("แถบออฟไลน์: เบราว์เซอร์ไม่บอกสถานะ (onLine undefined) → ไม่โชว์ (กันโชว์ผิด)", async () => {
    const bar = fakeBar(true); offlineCtx(undefined, bar);
    assert(bar.set.has("hidden"), "unknown state must not show the bar");
  });
  await test("แถบออฟไลน์: ไม่มี element ก็ไม่พัง", async () => {
    offlineCtx(false, null);
  });
  await test("แถบออฟไลน์: event online/offline และตอนเปิดแอปเรียก updateOfflineBar()", async () => {
    const on = /window\.addEventListener\("online",\s*\(\)\s*=>\s*\{([\s\S]*?)\n\}\);/.exec(SRC);
    const off = /window\.addEventListener\("offline",\s*\(\)\s*=>\s*\{([\s\S]*?)\n\}\);/.exec(SRC);
    assert(on && /updateOfflineBar\(\)/.test(on[1]), "online listener must call updateOfflineBar()");
    assert(off && /updateOfflineBar\(\)/.test(off[1]), "offline listener must call updateOfflineBar()");
    assert(/forceResyncFirestore\("network กลับมา online"\)/.test(on[1]), "online listener must still resync");
    assert(/^updateOfflineBar\(\);$/m.test(SRC), "startup call updateOfflineBar(); at top level");
  });
  if (!process.argv[2]) {
    await test("index.html: #offlineBar อยู่ใน header, ซ่อนไว้ก่อน, role=status", async () => {
      const html = fs.readFileSync(path.join(appDir, "index.html"), "utf8");
      const header = /<header[\s\S]*?<\/header>/.exec(html)?.[0] || "";
      const tag = /<div id="offlineBar"[^>]*>/.exec(header)?.[0];
      assert(tag, "#offlineBar must be inside <header>");
      assert(/class="[^"]*\bhidden\b/.test(tag), "hidden by default");
      assert(/role="status"/.test(tag), "role=status for screen readers");
    });
  }
}

// ---------------------------------------------------------------------------
// 5d) Offline save warning (v3.30.0): offline phone → warn at once, change nothing
// ---------------------------------------------------------------------------
const hasOfflineSave = !process.argv[2] || /^function blockIfOffline\s*\(/m.test(SRC);
if (hasOfflineSave) {
  const offSaveCtx = (onLine) => {
    const toastEl = { textContent: "", style: {}, _t: null };
    const log = { toasts: [], tx: 0, renders: 0 };
    const ctx = {
      console: { error() {}, log() {}, warn() {} }, Date, Math, JSON,
      navigator: { onLine },
      document: { getElementById: (id) => (id === "toast" ? toastEl : null) },
      setTimeout: () => 0, clearTimeout: () => {},
      currentSessionId: "S1",
      currentSession: { matches: [{ id: "m1", shuttleNumbers: "1" }], members: [] },
      renderSession: () => { log.renders++; },
      doc: () => ({ id: "S1" }), db: {},
      txUpdateList: async (ref, field, mutate) => { log.tx++; return { before: [{ id: "m1" }], written: mutate([{ id: "m1", shuttleNumbers: "1" }]) }; },
      forceResyncFirestore: () => {},
      log, toastEl,
    };
    vm.createContext(ctx);
    vm.runInContext([
      extractLine(/^const \$ = .*$/m, "$ helper"),
      extractLine(/^let toastHoldUntil = .*$/m, "toastHoldUntil"),
      extractLine(/^const OFFLINE_SAVE_MSG = .*$/m, "OFFLINE_SAVE_MSG"),
      extractFunction("toast"), extractFunction("blockIfOffline"), extractFunction("saveListField"),
    ].join("\n"), ctx);
    const origToast = ctx.toast;
    ctx.toast = (m, ms) => { log.toasts.push(m); return origToast(m, ms); };
    vm.runInContext("toast = globalThis.toast;", ctx);
    return ctx;
  };
  await test("บันทึกตอนออฟไลน์: เตือนทันที ไม่เปลี่ยนจอ ไม่ส่ง transaction", async () => {
    const c = offSaveCtx(false);
    const ok = await vm.runInContext(`saveListField("matches", arr => arr.map(m => ({ ...m, shuttleNumbers: "1-2" })))`, c);
    eq(ok, false, "returns false");
    eq(c.log.tx, 0, "no transaction while offline");
    eq(c.log.renders, 0, "no optimistic re-render");
    eq(c.currentSession.matches[0].shuttleNumbers, "1", "local data untouched");
    assert(/No internet/.test(c.toastEl.textContent), `offline warning shown (got "${c.toastEl.textContent}")`);
  });
  await test("บันทึกตอนออนไลน์: ทำงานเหมือนเดิม", async () => {
    const c = offSaveCtx(true);
    const ok = await vm.runInContext(`saveListField("matches", arr => arr.map(m => ({ ...m, shuttleNumbers: "1-2" })))`, c);
    eq(ok, true, "returns true");
    eq(c.log.tx, 1, "transaction sent");
    eq(c.currentSession.matches[0].shuttleNumbers, "1-2", "saved value shown");
  });
  await test("onLine ไม่รู้ค่า (undefined) → ไม่บล็อก (กันบล็อกผิด)", async () => {
    const c = offSaveCtx(undefined);
    eq(vm.runInContext("blockIfOffline()", c), false, "unknown state must not block");
  });
  await test("ข้อความ 'เรียบร้อย' ที่ตามมาทันที ไม่ทับคำเตือนออฟไลน์", async () => {
    const c = offSaveCtx(false);
    vm.runInContext(`saveListField("matches", a => a); toast("ลดจำนวนลูกเกมที่ 1 เรียบร้อย 🏸");`, c);
    assert(/No internet/.test(c.toastEl.textContent), `warning must stay (got "${c.toastEl.textContent}")`);
  });
  await test("เน็ตกลับมาแล้ว toast ปกติขึ้นได้ทันที (ไม่ค้างกั้น)", async () => {
    const c = offSaveCtx(false);
    vm.runInContext(`blockIfOffline();`, c);
    c.navigator.onLine = true;
    vm.runInContext(`toast("🌐 เชื่อมต่ออินเทอร์เน็ตได้แล้ว")`, c);
    assert(/เชื่อมต่อ/.test(c.toastEl.textContent), "online toast must show");
  });
  await test("toast ปกติ (ไม่ได้บล็อก) ไม่ถูกกั้นแม้ออฟไลน์", async () => {
    const c = offSaveCtx(false);
    vm.runInContext(`toast("hello")`, c);
    eq(c.toastEl.textContent, "hello", "plain toast works");
  });
  await test("จ่ายเงิน: อัปสลิป + สแกนกล้อง เช็คออฟไลน์ก่อนเริ่ม", async () => {
    const slip = /\$\("paymentSlipInput"\)\?\.addEventListener\("change", async \(e\) => \{([\s\S]*?)\n\}\);/.exec(SRC)?.[1] || "";
    const iBlock = slip.indexOf("blockIfOffline()"), iUp = slip.indexOf('$("paymentUploading").classList.remove("hidden")');
    assert(iBlock > 0 && iBlock < iUp, "slip upload must check blockIfOffline() before showing 'uploading'");
    const cam = extractFunction("saveCameraScanResult");
    const iCam = cam.indexOf("blockIfOffline()"), iTx = cam.indexOf("txUpdateList(");
    assert(iCam > 0 && iCam < iTx, "camera scan save must check blockIfOffline() before txUpdateList");
  });
}

// ---------------------------------------------------------------------------
// 5e) Bill breakdown (v3.31.0): tap a price → see where the amount comes from
// ---------------------------------------------------------------------------
const hasBill = !process.argv[2] || /^function billBreakdown\s*\(/m.test(SRC);
if (hasBill) {
  const billCtx = () => {
    const ctx = { console, JSON, Math, Array, Object, String, Number, Set, Map, isNaN, parseInt, parseFloat, currentSession: null };
    vm.createContext(ctx);
    vm.runInContext([
      extractLine(/^const fmt = .*$/m, "fmt"),
      extractLine(/^let __calcTotalsCache = .*$/m, "__calcTotalsCache"),
      ...["escapeHtml", "listShuttleNumbers", "parseShuttleCount", "formatShuttleNumbers", "__makeTotalsKey", "calcTotals",
          "billBreakdown", "billDetailHtml", "calcSessionTotals"].map(extractFunction),
    ].join("\n\n"), ctx);
    return (code, vars = {}) => { Object.assign(ctx, vars); return vm.runInContext(code, ctx); };
  };
  let _billRun; const run = (...a) => (_billRun ||= billCtx())(...a); // lazy: a missing function fails the test, not the whole run
  let seedN = 7;
  // use the HIGH bits — the low bits of this generator repeat every few calls (it never made a paid game with a free player)
  const rnd = (n) => { seedN = (seedN * 1103515245 + 12345) % 2147483648; return Math.floor((seedN / 2147483648) * n); };
  const randomTeam = () => {
    const N = 2 + rnd(7);
    const members = Array.from({ length: N }, (_, i) => {
      const m = { id: `p${i}`, name: `P${i}`, isPaid: false, shuttlesUsed: rnd(3) };
      const r = rnd(10);
      if (r === 0) m.excludeAllShuttles = true;
      else if (r === 1) m.shuttlesExcluded = 1 + rnd(3);
      else if (r === 2) m.manualFee = 50 + rnd(100);
      else if (r === 3) m.manualFee = "";
      return m;
    });
    const simple = rnd(3) === 0;
    let num = 1;
    const matches = Array.from({ length: rnd(8) }, (_, i) => {
      const k = [0, 2, 3, 4, 4, 4][rnd(6)];
      const ids = [...members].sort(() => rnd(3) - 1).slice(0, k).map((m) => m.id);
      const cnt = rnd(4);
      const nums = simple ? String(cnt) : Array.from({ length: cnt }, () => num++).join(",");
      const ex = ids.filter(() => rnd(4) === 0);
      const g = { id: `g${i}`, shuttleNumbers: nums, exemptPlayers: ex };
      if (rnd(5) === 0 && ids.length === 4) Object.assign(g, { a1: ids[0], a2: ids[1], b1: ids[2], b2: ids[3] });
      else g.players = ids;
      return g;
    });
    return { simpleShuttleCount: simple, courtFee: [0, 80, 100, 450][rnd(4)], courtFeeType: rnd(2) ? "total" : "perPerson",
      shuttlePrice: [0, 10, 25][rnd(3)], otherCost: [0, 0, 30][rnd(3)], otherCostType: rnd(2) ? "total" : "perPerson", members, matches };
  };
  await test("ที่มายอด: ยอดรวมตรงกับยอดในรายชื่อทุกคน (สุ่ม 600 ทีม: ยกเว้นบางเกม/ทุกเกม, เว้น N ลูก, ตั้งราคาเอง, โหมดนับลูก, ค่าสนามแบบหาร)", async () => {
    for (let t = 0; t < 600; t++) {
      const s = randomTeam();
      const per = run("calcTotals(s).perMember", { s });
      s.members.forEach((m, i) => {
        const b = run("billBreakdown(s, id)", { s, id: m.id });
        assert(Math.abs(b.total - per[i]) < 1e-9, `team ${t} ${m.id}: breakdown ${b.total} vs list ${per[i]}`);
        if (!b.manual) {
          const parts = b.court + b.other + b.shuttleCost;
          assert(Math.abs(parts - b.total) < 1e-9, `team ${t} ${m.id}: parts ${parts} vs total ${b.total}`);
        }
      });
    }
  });
  await test("ที่มายอด: แสดงเฉพาะเกมที่คนนั้นเล่น เลขเกมตรงกับการ์ด และบอกเกมที่ฟรีค่าลูก", async () => {
    const s = { courtFee: 100, courtFeeType: "perPerson", shuttlePrice: 10, members: [{ id: "a", name: "Ann", shuttlesUsed: 1 }, { id: "b", name: "Bob" }, { id: "c", name: "Cat" }, { id: "d", name: "Dan" }],
      matches: [{ id: "g1", players: ["b", "c"], shuttleNumbers: "1" }, { id: "g2", players: ["a", "b", "c", "d"], shuttleNumbers: "2-3", exemptPlayers: [] },
        { id: "g3", players: ["a", "b", "c", "d"], shuttleNumbers: "4", exemptPlayers: ["a"] }] };
    const b = run("billBreakdown(s, 'a')", { s });
    eq(b.games.map((g) => `${g.no}:${g.shuttles}:${g.exempt ? 1 : 0}`).join(), "2:2:1,3:0:1".replace("2:2:1", "2:2:0"), "games of Ann");
    eq(b.personal, 1, "personal shuttles");
    eq(b.total, 100 + 3 * 10, "total");
    const bob = run("billBreakdown(s, 'b')", { s });
    const g3 = bob.games.find((g) => g.no === 3);
    eq(g3.shuttles, 1, "Bob pays his normal 1 shuttle in game 3 (Ann's free shuttle is not shared out)");
    eq(run("billBreakdown(s, 'zzz')", { s }), null, "unknown member → null");
  });
  await test("ที่มายอด: หน้าต่างแสดงชื่อ (กัน HTML), เกม, ยอดรวม และราคาตั้งเอง", async () => {
    const s = { courtFee: 300, courtFeeType: "total", shuttlePrice: 10, members: [{ id: "a", name: "<b>Ann</b>" }, { id: "b", name: "Bob", manualFee: 99 }, { id: "c", name: "Cat" }],
      matches: [{ id: "g1", players: ["a", "c"], shuttleNumbers: "1-2" }] };
    const html = run("billDetailHtml(billBreakdown(s, 'a'))", { s });
    assert(!html.includes("<b>Ann</b>") && html.includes("&lt;b&gt;Ann&lt;/b&gt;"), "name escaped");
    assert(html.includes("เกมที่ 1"), "game listed");
    assert(html.includes("120.00"), `total 100 + 20 shown (${html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 300)})`);
    assert(/หาร 3 คน/.test(html), "court split shown");
    const man = run("billDetailHtml(billBreakdown(s, 'b'))", { s });
    assert(man.includes("99.00") && /ตั้งราคาเอง/.test(man), "manual fee explained");
  });
  // ---- v3.31.1: free shuttle in one game = only that person pays less, the others pay as normal ----
  const exTeam = (exempt) => ({ courtFee: 100, courtFeeType: "perPerson", shuttlePrice: 10,
    members: ["a", "b", "c", "d"].map((id) => ({ id, name: id.toUpperCase() })),
    matches: [{ id: "g1", players: ["a", "b", "c", "d"], shuttleNumbers: "1-2", exemptPlayers: exempt }] });
  await test("ฟรีค่าลูกรายเกม: ลดเฉพาะคนนั้น คนอื่นจ่ายปกติ (ไม่หารเพิ่ม)", async () => {
    const per = run("calcTotals(s).perMember", { s: exTeam(["a"]) });
    eq(per.join(), "100,120,120,120", "A free, B/C/D pay their normal 2 shuttles");
    eq(run("calcTotals(s).totalShuttles", { s: exTeam(["a"]) }), 2, "shuttles used still 2 (stock)");
  });
  await test("ฟรีค่าลูกรายเกม: ตั้งฟรีทุกคนในเกม → ทุกคนไม่เสียค่าลูกเกมนั้น", async () => {
    eq(run("calcTotals(s).perMember", { s: exTeam(["a", "b", "c", "d"]) }).join(), "100,100,100,100", "all free");
  });
  await test("ข้อมูลสุ่มครอบคลุม: มีเกมที่ใช้ลูกจริงและมีคนฟรีค่าลูก (กันเทสสุ่มไม่โดนกรณีนี้)", async () => {
    let hit = 0;
    for (let t = 0; t < 600; t++) {
      const s = randomTeam();
      if (s.shuttlePrice > 0 && s.matches.some((g) => (g.exemptPlayers || []).length > 0 && (g.exemptPlayers.length < (g.players || [g.a1]).length) && run("parseShuttleCount(n, s)", { n: g.shuttleNumbers, s }) > 0)) hit++;
    }
    assert(hit >= 50, `only ${hit}/600 random teams have a paid game with a free player`);
  });
  await test("ฟรีค่าลูกรายเกม: calcSessionTotals (ประวัติ/สถิติ/จ่ายเงิน) คิดตรงกับ calcTotals ทุกคน (สุ่ม 600 ทีม)", async () => {
    for (let t = 0; t < 600; t++) {
      const s = randomTeam();
      const a = run("calcTotals(s).perMember", { s }), b = run("calcSessionTotals(s).perMember", { s });
      a.forEach((x, i) => assert(Math.abs(x - b[i]) < 1e-9, `team ${t} member ${i}: calcTotals ${x} vs calcSessionTotals ${b[i]}`));
    }
  });
  const totalsApi = path.join(appDir, "api", "_totals.js");
  if (fs.existsSync(totalsApi)) {
    await test("ฟรีค่าลูกรายเกม: api/_totals.js (บอท LINE ทวงเงิน) คิดตรงกับเว็บทุกคน (สุ่ม 600 ทีม)", async () => {
      const api = await import(pathToFileURL(totalsApi).href + `?t=${Date.now()}`);
      for (let t = 0; t < 600; t++) {
        const s = randomTeam();
        const a = run("calcSessionTotals(s).perMember", { s }), b = api.calcSessionTotals(JSON.parse(JSON.stringify(s))).perMember;
        a.forEach((x, i) => assert(Math.abs(x - b[i]) < 1e-9, `team ${t} member ${i}: web ${x} vs LINE bot ${b[i]}`));
      }
    });
  }

  if (!process.argv[2]) {
    await test("ที่มายอด: ยอดในรายชื่อเป็นปุ่ม bill-detail และเปิดหน้าต่างโดยไม่บันทึกอะไร", async () => {
      const rm = extractFunction("renderMembers");
      assert(/data-act="bill-detail"/.test(rm), "price must be a bill-detail button");
      const iAct = rm.indexOf('act === "bill-detail"'), iSave = rm.indexOf("saveMembers(");
      assert(iAct > 0 && iAct < iSave, "bill-detail handled before any save");
      assert(/act === "bill-detail"\)\s*\{\s*openBillDetail\(idx\);\s*return;\s*\}/.test(rm), "opens and returns");
      const html = fs.readFileSync(path.join(appDir, "index.html"), "utf8");
      assert(/<div id="billDetailModal" class="hidden fixed inset-0/.test(html), "#billDetailModal (hidden, fixed) in index.html");
    });
  }
}

// ---------------------------------------------------------------------------
// 5f) Swap red/blue within one game (v3.31.2) — swapping across games was removed on request
// ---------------------------------------------------------------------------
const hasSwap = !process.argv[2] || /^function swapTeamsInMatch\s*\(/m.test(SRC);
if (hasSwap) {
  const G = () => [
    { id: "g1", players: ["a", "b", "c", "d"], shuttleNumbers: "1", exemptPlayers: ["b"] },
    { id: "g2", players: ["e", "f", "g", "h"], shuttleNumbers: "2", exemptPlayers: [] },
    { id: "g3", players: ["i", "j", "k", "l"], shuttleNumbers: "3" },
  ];
  if (!process.argv[2]) {
    await test("สลับข้ามเกม: เอาออกแล้ว (แตะชื่อเกมอื่น = ย้ายไฮไลต์ ไม่บันทึกอะไร)", async () => {
      assert(!/function swapPlayersInMatches\s*\(/.test(SRC), "swapPlayersInMatches must be gone");
      const rm = extractFunction("renderMatches");
      assert(!/swapPlayersInMatches/.test(rm), "renderMatches must not swap across games");
      eq((rm.match(/saveMatches\(arr => swap/g) || []).length, 1, "only one swap save (team swap)");
    });
  }
  // ---- v3.31.4: swap red/blue inside the ✏️ edit-game window (draft only, saved with Save) ----
  const hasDraftSwap = !process.argv[2] || /^function swapDraftSlots\s*\(/m.test(SRC);
  if (hasDraftSwap) {
    let _dsCtx;
    const ds = (p, i, j) => {
      if (!_dsCtx) { _dsCtx = { Array }; vm.createContext(_dsCtx); vm.runInContext(extractFunction("swapDraftSlots"), _dsCtx); }
      return vm.runInContext("swapDraftSlots(p, i, j)", Object.assign(_dsCtx, { p, i, j }));
    };
    await test("หน้าแก้เกม: สลับช่องทีมแดง↔ฟ้า ได้ (ร่าง ยังไม่บันทึก)", async () => {
      const p = ["a", "b", "c", "d"]; const snap = p.join();
      eq(ds(p, 0, 3).join(), "d,b,c,a", "slot 0 ↔ 3");
      eq(ds(p, 2, 1).join(), "a,c,b,d", "slot 2 ↔ 1");
      eq(p.join(), snap, "input not mutated");
    });
    await test("หน้าแก้เกม: ทีมเดียวกัน / ช่องว่าง / เลขช่องผิด → ไม่สลับ", async () => {
      const p = ["a", "b", "c", null];
      eq(ds(p, 0, 1), p, "same team (red)");
      eq(ds(p, 2, 3), p, "same team (blue)");
      eq(ds(p, 0, 3), p, "empty slot");
      eq(ds(p, 0, 7), p, "bad slot");
    });
    await test("หน้าแก้เกม: ชื่อในช่องทีมแตะได้ + เปิดหน้าต่างใหม่ล้างตัวที่เลือกไว้", async () => {
      const rd = extractFunction("renderMatchDraft");
      eq((rd.match(/data-draft-swap="\$\{slotIdx\}"/g) || []).length, 2, "both team boxes have tappable names");
      // a real finger lands on the pill around the name, not the small text → the whole pill must listen
      eq((rd.match(/<div data-draft-swap="\$\{slotIdx\}" class="inline-flex[^"]*cursor-pointer/g) || []).length, 2, "the whole name pill is the tap target (red + blue)");
      assert(/data-draft-swap\]"\)\.forEach\(el => \{\s*el\.addEventListener\("click", \(e\) => \{\s*if \(e\.target\.closest\("button"\)\) return;/.test(rd), "tapping ✕ on the pill still only removes the player");
      assert(/matchDraftPlayers = swapDraftSlots\(matchDraftPlayers,/.test(rd), "tap uses swapDraftSlots on the draft");
      assert(!/saveMatches|txUpdateList/.test(rd.slice(rd.indexOf("data-draft-swap]"))), "no save on tap — only Save button saves");
      const resets = (SRC.match(/matchDraftPlayers = (\[\]|\[\.\.\.\(match\.players)[^\n]*\n\s*matchDraftExempts = [^\n]*\n\s*draftSwapSlot = null;/g) || []).length;
      eq(resets, 2, "new game and edit game both clear the picked slot");
    });
  }

  // ---- v3.31.3: version number in a corner of Club Settings ----
  if (!process.argv[2]) {
    await test("เลขเวอร์ชัน: มุมล่างขวาของ Club Settings แสดงเวอร์ชันที่เครื่องนี้รันอยู่", async () => {
      const html = fs.readFileSync(path.join(appDir, "index.html"), "utf8");
      const modal = html.slice(html.indexOf('id="clubSettingsModal"'), html.indexOf('id="quickGuideModal"'));
      assert(/id="appVersionLabel"[^>]*text-right/.test(modal), "label sits inside Club Settings, right-aligned");
      assert(/\$\("appVersionLabel"\)[\s\S]{0,80}RUNNING_VERSION/.test(SRC), "label filled from RUNNING_VERSION (the app.js ?v= actually running)");
      assert(SRC.indexOf('$("appVersionLabel")') > SRC.indexOf("const RUNNING_VERSION"), "set after RUNNING_VERSION is defined");
    });
  }

  // ---- v3.31.2: swap two players between the red and blue team of the SAME game ----
  let _stCtx;
  const st = (arr, ...a) => {
    if (!_stCtx) { _stCtx = { JSON, Array, Object }; vm.createContext(_stCtx); vm.runInContext(extractFunction("swapTeamsInMatch"), _stCtx); }
    return vm.runInContext("swapTeamsInMatch(arr, a1, a2, a3)", Object.assign(_stCtx, { arr, a1: a[0], a2: a[1], a3: a[2] }));
  };
  await test("สลับทีม: แดง↔ฟ้า ในเกมเดียวกัน สลับตำแหน่ง 2 คน เกมอื่น/ลูก/ฟรีค่าลูกไม่เปลี่ยน", async () => {
    const before = G(); const snap = JSON.stringify(before);
    const out = st(before, "g1", "b", "c");
    eq(out[0].players.join(), "a,c,b,d", "game 1 teams");
    eq(out[0].exemptPlayers.join(), "b", "exemption unchanged");
    eq(out[0].shuttleNumbers, "1", "shuttles unchanged");
    eq(JSON.stringify(out.slice(1)), JSON.stringify(before.slice(1)), "other games untouched");
    eq(JSON.stringify(before), snap, "input not mutated");
  });
  await test("สลับทีม: ทีมเดียวกัน / เกมไม่ใช่ 4 คน / คนไม่อยู่แล้ว → ไม่สลับ (คืนรายการเดิม)", async () => {
    const g = G();
    eq(st(g, "g1", "a", "b"), g, "same team (red)");
    eq(st(g, "g1", "c", "d"), g, "same team (blue)");
    eq(st(g, "g1", "a", "zz"), g, "player gone");
    eq(st(g, "gX", "a", "c"), g, "game gone");
    const three = [{ id: "t", players: ["a", "b", "c"] }];
    eq(st(three, "t", "a", "c"), three, "3-player game has no teams");
  });
  await test("สลับทีม: เกมแบบเก่า (a1,a2,b1,b2) สลับได้", async () => {
    const out = st([{ id: "o", a1: "a", a2: "b", b1: "c", b2: "d" }], "o", "a", "d");
    eq(out[0].players.join(), "d,b,c,a", "old-format teams");
  });
  await test("สลับทีม: มือถือข้อมูลค้าง (เห็น 4 เกม) สลับทีม → server ยังมีครบ 11 เกม", async () => {
    const srv = makeServer(); const full = seed(srv, "S", 11, 8);
    const phone = makePhone(srv, "S", { ...full, matches: full.matches.slice(0, 4) });
    await phone.run(`saveMatches(arr => swapTeamsInMatch(arr, "g2", "p1", "p4"))`);
    const ms = serverSession(srv, "S").matches;
    eq(ms.length, 11, "games on server");
    eq(ms[1].players.join(), "p4,p2,p3,p1", "game 2 teams swapped");
    eq(ms[0].players, undefined, "game 1 untouched (still old format)");
  });
  if (!process.argv[2]) {
    await test("สลับทีม: แตะชื่อต่างทีมในเกมเดียวกัน → ถามแล้วบันทึกผ่าน saveMatches", async () => {
      const rm = extractFunction("renderMatches");
      assert(/saveMatches\(arr => swapTeamsInMatch\(arr,/.test(rm), "team swap saved via saveMatches(transaction)");
      const iTeam = rm.indexOf("swapTeamsInMatch(arr,");
      assert(/confirm\(/.test(rm.slice(rm.indexOf("data-swap-pid]"), iTeam)), "asks before swapping teams");
    });
  }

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
