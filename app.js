// ============================================================
// BadCount — Badminton Session Tracker
// ============================================================

import {
  initializeApp
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import {
  initializeFirestore, getFirestore, persistentLocalCache, persistentMultipleTabManager,
  collection, addDoc, doc, getDoc, setDoc, updateDoc,
  deleteDoc, onSnapshot, query, orderBy, limit, getDocs, serverTimestamp,
  arrayUnion, runTransaction, deleteField, getDocFromServer,
  where, getDocsFromServer
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";

import { firebaseConfig } from "./firebase-config.js";

// ---------- Init Firebase ----------
const app = initializeApp(firebaseConfig);
let db;
try {
  db = initializeFirestore(app, {
    experimentalAutoDetectLongPolling: true,
    localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() })
  });
} catch (err) {
  console.warn("[Firestore] Persistent cache unavailable, fallback to default:", err);
  db = getFirestore(app);
}
const SESSIONS = collection(db, "sessions");

// ============================================================
// 💰 PromptPay Dynamic QR — EMVCo Standard (Thailand)
// ============================================================
// สร้าง payload สำหรับ QR Code ที่ lock ยอดเงิน
// Usage: generatePromptPayPayload("0812345678", { amount: 150, type: "phone" })

function generatePromptPayPayload(promptpayId, opts = {}) {
  const { amount, type = "auto" } = opts;
  if (!promptpayId) return null;

  const cleanId = String(promptpayId).replace(/\D/g, "");
  if (!cleanId) return null;

  // Detect type or use explicit
  let merchantTag, merchantValue;
  const isPhone = type === "phone" || (type === "auto" && cleanId.length === 10);
  const isId    = type === "id"    || (type === "auto" && cleanId.length === 13);

  if (isPhone) {
    merchantTag = "01";
    // Phone: drop leading 0, prefix "0066" (country code 66 + 00 padding)
    const phoneDigits = cleanId.startsWith("0") ? cleanId.substring(1) : cleanId;
    merchantValue = "0066" + phoneDigits;
    if (merchantValue.length !== 13) return null;
  } else if (isId) {
    merchantTag = "02";
    merchantValue = cleanId;
    if (merchantValue.length !== 13) return null;
  } else {
    return null;
  }

  const tlv = (tag, value) => tag + String(value.length).padStart(2, "0") + value;
  const merchantAccount = tlv("00", "A000000677010111") + tlv(merchantTag, merchantValue);

  // Field order ต้องเป็น canonical PromptPay: 29 → 58 (country) → 53 (currency) → 54 (amount) → 63
  // Bangkok Bank parser เข้มงวดและอ่านได้เฉพาะลำดับนี้ (ออมสิน/แบงก์อื่นใจดีกว่า อ่านได้ทุกลำดับ)
  const parts = [
    tlv("00", "01"),
    tlv("01", amount > 0 ? "12" : "11"),
    tlv("29", merchantAccount),
    tlv("58", "TH"),
    tlv("53", "764"),
  ];
  if (amount && amount > 0) parts.push(tlv("54", Number(amount).toFixed(2)));

  const crc16 = (data) => {
    let crc = 0xFFFF;
    for (let i = 0; i < data.length; i++) {
      crc ^= data.charCodeAt(i) << 8;
      for (let j = 0; j < 8; j++) {
        crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
        crc &= 0xFFFF;
      }
    }
    return crc.toString(16).toUpperCase().padStart(4, "0");
  };

  const payloadBeforeCrc = parts.join("") + "6304";
  return payloadBeforeCrc + crc16(payloadBeforeCrc);
}

// Render PromptPay QR into a container (DIV) — returns Promise<dataURL>
// ใช้ davidshimjs/qrcodejs API: new QRCode(element, { text, width, height, correctLevel })
async function renderPromptPayQR(container, promptpayId, amount, type = "auto") {
  const payload = generatePromptPayPayload(promptpayId, { amount, type });
  if (!payload) {
    console.error("[PromptPay] Invalid ID — must be 10-digit phone or 13-digit ID");
    return null;
  }
  if (typeof QRCode === "undefined") {
    throw new Error("qrcode.js not loaded");
  }
  if (!container) {
    throw new Error("container is required");
  }
  // ล้างของเดิม
  container.innerHTML = "";

  // วาด QR ลงใน element ชั่วคราว (detached) ก่อน แล้วค่อย composite พร้อมขอบขาว
  const temp = document.createElement("div");
  // eslint-disable-next-line no-new
  new QRCode(temp, {
    text: payload,
    width: 256,
    height: 256,
    colorDark: "#000000",
    colorLight: "#ffffff",
    correctLevel: QRCode.CorrectLevel.M
  });
  // davidshimjs วาด <canvas> + <img> — รอ tick ให้ render เสร็จ (เพิ่มเวลาขึ้นสำหรับ mobile WebViews/LINE)
  await new Promise(r => setTimeout(r, 100));
  const srcCanvas = temp.querySelector("canvas");
  const srcImg = temp.querySelector("img");

  // ⚠️ Quiet Zone: qrcodejs (davidshimjs) วาด QR ชิดขอบ ไม่มีขอบขาวรอบนอก
  // สแกนเนอร์ Bangkok Bank mBanking ต้องการ quiet zone (ขอบขาว ≥4 module) ถึงจะหา finder pattern เจอ
  // → วาดทับลงบน canvas สีขาวที่ใหญ่กว่า เพื่อรับประกันว่ามีขอบขาวเสมอ (แบงก์อื่นใจดีกว่าเลยอ่านได้แม้ไม่มีขอบ)
  const QR_SIZE = 256;
  const MARGIN = 40; // quiet zone
  const out = document.createElement("canvas");
  out.width = QR_SIZE + MARGIN * 2;
  out.height = QR_SIZE + MARGIN * 2;
  const octx = out.getContext("2d");
  octx.fillStyle = "#ffffff";
  octx.fillRect(0, 0, out.width, out.height);
  try {
    if (srcCanvas) {
      octx.drawImage(srcCanvas, MARGIN, MARGIN, QR_SIZE, QR_SIZE);
    } else if (srcImg && srcImg.src) {
      const im = new Image();
      await new Promise((res) => { im.onload = res; im.onerror = res; im.src = srcImg.src; });
      octx.drawImage(im, MARGIN, MARGIN, QR_SIZE, QR_SIZE);
    }
  } catch (_) {}

  // โชว์ canvas ที่มีขอบขาวแล้ว
  out.style.display = "block";
  out.style.margin = "0 auto";
  out.style.width = "256px";
  out.style.height = "256px";
  out.style.background = "#ffffff";
  container.appendChild(out);

  // dataURL — มีขอบขาวในตัว ใช้ได้ทั้งโชว์และดาวน์โหลด
  try { return out.toDataURL("image/png"); } catch (_) {}
  return srcImg && srcImg.src ? srcImg.src : null;
}

// 🔧 Expose to window สำหรับทดสอบใน Console
window.generatePromptPayPayload = generatePromptPayPayload;
window.renderPromptPayQR = renderPromptPayQR;

// ============================================================
// 🧪 Test PromptPay Modal — ทดสอบ generator ก่อนใช้จริง
// ============================================================
function setupTestPromptPayModal() {
  const btnOpen = document.getElementById("btnTestPromptPay");
  const modal = document.getElementById("testPromptPayModal");
  const btnClose = document.getElementById("btnCloseTestModal");
  const btnGen = document.getElementById("btnGenerateTestQR");
  const btnDownload = document.getElementById("btnDownloadTestQR");
  if (!btnOpen || !modal || !btnGen) return;

  // ย้าย modal ออกมาที่ body (พ้น stacking context z-10 ของ <main>) เพื่อให้ซ้อนทับ #clubSettingsModal (z-50) ได้จริง
  if (modal.parentElement !== document.body) document.body.appendChild(modal);

  btnOpen.addEventListener("click", () => {
    const csId = (document.getElementById("csPromptpayId")?.value || "").trim();
    const csType = document.getElementById("csPromptpayType")?.value;
    if (csId && document.getElementById("testPpId")) document.getElementById("testPpId").value = csId;
    if (csType && document.getElementById("testPpType")) document.getElementById("testPpType").value = csType;
    modal.classList.remove("hidden");
  });
  btnClose?.addEventListener("click", () => modal.classList.add("hidden"));
  modal.addEventListener("click", (e) => {
    if (e.target.id === "testPromptPayModal") modal.classList.add("hidden");
  });

  btnGen.addEventListener("click", async () => {
    const id = document.getElementById("testPpId").value.trim();
    const type = document.getElementById("testPpType").value;
    const amount = parseFloat(document.getElementById("testPpAmount").value) || 1;

    if (!id) {
      toast("⚠️ กรุณาใส่เบอร์/เลขบัตร PromptPay");
      return;
    }

    const canvas = document.getElementById("testQRCanvas");
    const payloadDisplay = document.getElementById("testPayload");
    const display = document.getElementById("testQRDisplay");

    try {
      const dataUrl = await renderPromptPayQR(canvas, id, amount, type);
      if (!dataUrl) {
        toast("⚠️ สร้าง QR ไม่สำเร็จ — ตรวจสอบ format (เบอร์ 10 หลัก / บัตร 13 หลัก)");
        display.classList.add("hidden");
        return;
      }
      const payload = generatePromptPayPayload(id, { amount, type });
      payloadDisplay.textContent = payload;
      display.classList.remove("hidden");
      toast(`✅ สร้าง QR สำหรับ ${amount} ฿ สำเร็จ — ลองสแกนได้`);
    } catch (err) {
      console.error(err);
      toast("เกิดข้อผิดพลาด: " + err.message);
    }
  });

  btnDownload?.addEventListener("click", () => {
    const container = document.getElementById("testQRCanvas");
    if (!container) return;
    const cv = container.querySelector("canvas");
    const img = container.querySelector("img");
    let dataUrl = null;
    if (cv) { try { dataUrl = cv.toDataURL("image/png"); } catch (_) {} }
    if (!dataUrl && img && img.src) dataUrl = img.src;
    if (!dataUrl) {
      toast("⚠️ ยังไม่มี QR ให้บันทึก");
      return;
    }
    const a = document.createElement("a");
    a.href = dataUrl;
    a.download = `promptpay-test-${Date.now()}.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    toast("💾 บันทึก QR แล้ว");
  });
}

// เรียกตอน DOM พร้อม
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", setupTestPromptPayModal);
} else {
  setupTestPromptPayModal();
}

// ============================================================
// 📁 Receipts Subcollection (sessions/{id}/receipts/{memberId})
// ============================================================
// แยกออกจาก main session document — กันชน 1MB limit
// Auto-delete หลัง 30 วัน ตอนโหลด

const RECEIPT_TTL_MS = 30 * 24 * 60 * 60 * 1000;  // 30 วัน

async function saveReceipt(sessionId, memberId, imageDataUrl) {
  if (!sessionId || !memberId || !imageDataUrl) return false;
  try {
    const ref = doc(db, "sessions", sessionId, "receipts", memberId);
    await setDoc(ref, {
      imageBase64: imageDataUrl,
      uploadedAt: Date.now(),
      autoDeleteAt: Date.now() + RECEIPT_TTL_MS
    });
    return true;
  } catch (err) {
    console.error("[Receipt] save failed:", err);
    return false;
  }
}

async function getReceipt(sessionId, memberId) {
  if (!sessionId || !memberId) return null;
  try {
    const ref = doc(db, "sessions", sessionId, "receipts", memberId);
    const snap = await getDoc(ref);
    if (!snap.exists()) return null;
    const data = snap.data();
    // Auto-delete ถ้าเก่ากว่า 30 วัน
    if (data.autoDeleteAt && data.autoDeleteAt < Date.now()) {
      deleteDoc(ref).catch(() => {});
      return null;
    }
    return data;
  } catch (err) {
    console.warn("[Receipt] read failed:", err);
    return null;
  }
}

async function deleteReceipt(sessionId, memberId) {
  if (!sessionId || !memberId) return;
  try {
    await deleteDoc(doc(db, "sessions", sessionId, "receipts", memberId));
  } catch (err) {
    console.warn("[Receipt] delete failed:", err);
  }
}

// ลบ receipts ทั้งหมดของ session (best-effort) — เรียกก่อนลบ session
async function deleteAllReceiptsForSession(sessionId) {
  if (!sessionId) return;
  try {
    const snap = await getDocs(collection(db, "sessions", sessionId, "receipts"));
    await Promise.all(snap.docs.map(d => deleteDoc(d.ref).catch(() => {})));
  } catch (err) {
    console.warn("[Receipt] bulk delete failed:", err);
  }
}

// ---------- สำเนาสำรองเกม/สมาชิก (กู้คืนได้) ----------
// เก็บใน settings/bk_<sessionId>_<0..29> (rules ให้ client เขียนได้แค่ sessions/* กับ settings/*)
// วนใช้ 30 ช่องต่อทีม, เก็บอย่างมาก 1 ชุดต่อ 5 นาที (ดู txUpdateList)
const BACKUP_SLOTS = 30;
const BACKUP_EVERY_MS = 5 * 60 * 1000;
const backupRef = (sessionId, slot) => doc(db, "settings", `bk_${sessionId}_${slot}`);

async function deleteSessionBackups(sessionId) {
  if (!sessionId) return;
  await Promise.all(Array.from({ length: BACKUP_SLOTS }, (_, i) => deleteDoc(backupRef(sessionId, i)).catch(() => {})));
}

// ---------- App State ----------
let currentSessionId = null;
let currentSession = null;
let unsubscribeSession = null;
let unsubscribeList = null;
let debounceTimer = null;

// ---------- Global Defaults (shared in cloud, ex: bankQR) ----------
const GLOBAL_DEFAULTS_DOC = doc(db, "settings", "defaults");
let globalDefaults = {};
let globalDefaultsLoaded = false;
let globalDefaultsPromise = null;

async function loadGlobalDefaults() {
  if (globalDefaultsPromise) return globalDefaultsPromise;
  globalDefaultsPromise = (async () => {
    try {
      const snap = await getDoc(GLOBAL_DEFAULTS_DOC);
      globalDefaults = snap.exists() ? snap.data() : {};
    } catch (err) {
      console.warn("[Defaults] Failed to load:", err);
      globalDefaults = {};
    }
    globalDefaultsLoaded = true;
    return globalDefaults;
  })();
  return globalDefaultsPromise;
}

async function saveGlobalDefaults(patch) {
  // Optimistic local update
  Object.assign(globalDefaults, patch);
  try {
    await setDoc(GLOBAL_DEFAULTS_DOC, patch, { merge: true });
  } catch (err) {
    console.warn("[Defaults] Failed to save:", err);
    toast("บันทึก default ขึ้น cloud ไม่ได้ (ดูใน console)");
  }
}

// Start loading defaults at app boot — non-blocking
loadGlobalDefaults();

// ---------- Admin PromptPay Settings (Dynamic QR) ----------
// เก็บใน settings/defaults (globalDefaults) → แก้ผ่าน UI ได้
// Fields: adminPromptpayId (string), adminPromptpayType ("phone" | "id")

function getAdminPromptPayConfig() {
  const id = (globalDefaults.adminPromptpayId || "").trim();
  const type = globalDefaults.adminPromptpayType === "id" ? "id" : "phone";
  return { id, type };
}

async function setupAdminPromptpaySettings() {
  const idInput = document.getElementById("fldAdminPromptpayId");
  const typeSelect = document.getElementById("fldAdminPromptpayType");
  const btnSave = document.getElementById("btnSaveAdminPromptpay");
  const statusEl = document.getElementById("adminPromptpayStatus");
  if (!idInput || !typeSelect || !btnSave) return;

  // โหลดค่าเดิมจาก cloud
  await loadGlobalDefaults();
  const cfg = getAdminPromptPayConfig();
  if (cfg.id) {
    idInput.value = cfg.id;
    typeSelect.value = cfg.type;
    if (statusEl) statusEl.textContent = "✓ ตั้งค่าแล้ว";
  } else {
    if (statusEl) statusEl.textContent = "ยังไม่ได้ตั้งค่า";
  }

  btnSave.addEventListener("click", async () => {
    const rawId = idInput.value.trim();
    const cleanId = rawId.replace(/\D/g, "");
    const type = typeSelect.value === "id" ? "id" : "phone";

    if (!cleanId) {
      toast("⚠️ กรุณาใส่เบอร์/เลขบัตรพร้อมเพย์");
      return;
    }
    if (type === "phone" && cleanId.length !== 10) {
      toast("⚠️ เบอร์โทรต้อง 10 หลัก");
      return;
    }
    if (type === "id" && cleanId.length !== 13) {
      toast("⚠️ เลขบัตรประชาชนต้อง 13 หลัก");
      return;
    }

    // ทดสอบ generate payload เพื่อ verify
    const payload = generatePromptPayPayload(cleanId, { amount: 1, type });
    if (!payload) {
      toast("⚠️ format ไม่ถูกต้อง");
      return;
    }

    btnSave.disabled = true;
    btnSave.textContent = "กำลังบันทึก...";
    try {
      await saveGlobalDefaults({
        adminPromptpayId: cleanId,
        adminPromptpayType: type
      });
      if (statusEl) statusEl.textContent = "✓ บันทึกแล้ว";
      toast("💾 บันทึก PromptPay สำหรับรับเงินแล้ว");
    } catch (err) {
      console.error(err);
      toast("เกิดข้อผิดพลาด: " + err.message);
    } finally {
      btnSave.disabled = false;
      btnSave.textContent = "บันทึก";
    }
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", setupAdminPromptpaySettings);
} else {
  setupAdminPromptpaySettings();
}

// ---------- Authentication ----------
// SHA-256 ของรหัส "XXXX" — ไม่เก็บรหัสตรงๆ ในซอร์ส
const PASSCODE_HASH = "1f82ca11405f1594f1b6fde356b019b74e3bbd210576162f84b46223522daf7d";
const AUTH_KEY = "bcAuthExp";
const AUTH_DURATION_MS = 30 * 24 * 60 * 60 * 1000; // 30 วัน
 
async function hashString(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
}
 
function isAuthed() {
  const exp = parseInt(localStorage.getItem(AUTH_KEY) || "0", 10);
  return exp > Date.now();
}
 
function setAuthed() {
  localStorage.setItem(AUTH_KEY, String(Date.now() + AUTH_DURATION_MS));
}
 
// ---------- Manager Link Authentication ----------
// รหัสคงที่สำหรับ manager (ผู้ช่วยจัดการกลุ่มรายวัน)
const MANAGER_PASSCODE = "SHH123";
const MANAGER_AUTH_KEY = "bcManagerAuth";

function isManagerAuthed() {
  return localStorage.getItem(MANAGER_AUTH_KEY) === "1";
}

function setManagerAuthed() {
  localStorage.setItem(MANAGER_AUTH_KEY, "1");
}

// ---------- Known Members (จดจำชื่อที่เคยใช้) ----------
const KNOWN_MEMBERS_KEY = "knownMembers";
const KNOWN_MEMBERS_MAX = 30;

function getKnownMembers() {
  try {
    const stored = JSON.parse(localStorage.getItem(KNOWN_MEMBERS_KEY) || "[]");
    return Array.isArray(stored) ? stored.filter(n => typeof n === "string") : [];
  } catch { return []; }
}

function addKnownMember(name) {
  const trimmed = (name || "").trim();
  if (!trimmed) return;
  const list = getKnownMembers();
  // ลบของเดิม (case-insensitive) แล้วเอามาไว้ต้น = เรียงตามใช้ล่าสุด
  const filtered = list.filter(n => n.toLowerCase() !== trimmed.toLowerCase());
  filtered.unshift(trimmed);
  if (filtered.length > KNOWN_MEMBERS_MAX) filtered.length = KNOWN_MEMBERS_MAX;
  localStorage.setItem(KNOWN_MEMBERS_KEY, JSON.stringify(filtered));
}

function removeKnownMember(name) {
  const trimmed = (name || "").trim().toLowerCase();
  if (!trimmed) return;
  const filtered = getKnownMembers().filter(n => n.toLowerCase() !== trimmed);
  localStorage.setItem(KNOWN_MEMBERS_KEY, JSON.stringify(filtered));
}

// ---------- Utility ----------
const $ = (id) => document.getElementById(id);
const fmt = (n) => (Number(n) || 0).toLocaleString("th-TH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const todayISO = () => new Date().toISOString().slice(0, 10);
const uid = () => Math.random().toString(36).slice(2, 10);

// ---------- Dark Mode Init (Forced Dark Mode) ----------
function initTheme() {
  document.documentElement.classList.add('dark');
}
initTheme();

// คืนค่าเป็น array ของเบอร์ลูกแบด (อาจมีซ้ำได้) เพื่อให้ตรวจสอบเบอร์ซ้ำได้
function listShuttleNumbers(str, sessionObj = null) {
  const s = sessionObj || currentSession;
  if (!str || s?.simpleShuttleCount) return [];
  const nums = [];
  const parts = String(str).trim().split(/[\s,\/\\|]+/);
  parts.forEach(p => {
    if (!p) return;
    if (p.includes('-')) {
      const [s, e] = p.split('-');
      const start = parseInt(s, 10);
      const end = parseInt(e, 10);
      if (!isNaN(start) && !isNaN(end) && end >= start && end - start < 50) {
        for (let i = start; i <= end; i++) nums.push(i);
      }
    } else {
      const n = parseInt(p, 10);
      if (!isNaN(n)) nums.push(n);
    }
  });
  return nums;
}

function parseShuttleCount(str, sessionObj = null) {
  if (!str) return 0;
  const s = sessionObj || currentSession;
  if (s?.simpleShuttleCount) {
    const val = parseInt(str, 10);
    return isNaN(val) ? 0 : val;
  }
  let count = 0;
  const parts = String(str).trim().split(/[\s,\/\\|]+/);
  parts.forEach(p => {
    if (!p) return;
    if (p.includes('-')) {
      const [s, e] = p.split('-');
      const start = parseInt(s, 10);
      const end = parseInt(e, 10);
      if (!isNaN(start) && !isNaN(end) && end >= start && end - start < 50) count += (end - start + 1);
      else if (p) count += 1;
    } else if (p) count += 1;
  });
  return count;
}

// v3.30.0: กดบันทึกตอนออฟไลน์ → เตือนทันที (blockIfOffline) แล้วกั้น toast อื่นไว้สั้นๆ
// เพราะบางปุ่มขึ้น "…เรียบร้อย" ทันทีโดยไม่รอผลบันทึก — ไม่ให้ทับคำเตือน (กั้นเฉพาะตอนยังออฟไลน์)
let toastHoldUntil = 0;
const OFFLINE_SAVE_MSG = "📡 No internet — try again when online";
function toast(msg, ms = 2200) {
  if (Date.now() < toastHoldUntil && navigator.onLine === false) return;
  const el = $("toast");
  el.textContent = msg;
  el.style.opacity = "1";
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.style.opacity = "0"; }, ms);
}

// true = เครื่องนี้ออฟไลน์ (เบราว์เซอร์บอกชัดว่า onLine === false) → เตือนแล้ว ให้ผู้เรียกหยุด
function blockIfOffline() {
  if (navigator.onLine !== false) return false;
  toastHoldUntil = 0;
  toast(OFFLINE_SAVE_MSG, 3000);
  toastHoldUntil = Date.now() + 3000;
  return true;
}

// ============================================================
// 🔔 New-Member Notification (Toast + Tab Title Flash + Sound)
// ============================================================
const ORIGINAL_TITLE = document.title;
let pendingNotifCount = 0;
let titleFlashInterval = null;
let mySubmittedJoinIds = new Set();   // กัน notify ตัวเองตอนเพิ่งลงชื่อ

function notifyNewMember(name, options = {}) {
  // 1️⃣ Toast (เสมอ)
  toast(`🎉 ${name} เพิ่งเข้าร่วม!`, 3500);

  // 2️⃣ Tab title flash + count (เฉพาะตอน tab ไม่ active)
  if (document.hidden) {
    pendingNotifCount++;
    flashTabTitle();
  }

  // 3️⃣ Ping sound (ไม่บังคับ เผื่อ browser block)
  playPing();

  // 4️⃣ Native OS notification (เฉพาะ admin/manager — ไม่แสดงในหน้า join)
  if (options.nativeNotify) {
    showBrowserNotification(
      "🏸 BadCount — มีคนเข้าร่วมทีม",
      `${name} เพิ่งกดลงชื่อเข้าร่วม`
    );
  }
}

function flashTabTitle() {
  if (titleFlashInterval) clearInterval(titleFlashInterval);
  let toggle = false;
  const showAlert = () => { document.title = `(${pendingNotifCount}) 🎉 มีคนเข้าร่วม!`; };
  const showNormal = () => { document.title = `(${pendingNotifCount}) ${ORIGINAL_TITLE}`; };
  showAlert();
  titleFlashInterval = setInterval(() => {
    if (toggle) showAlert(); else showNormal();
    toggle = !toggle;
  }, 1200);
}

function resetTabTitle() {
  pendingNotifCount = 0;
  if (titleFlashInterval) {
    clearInterval(titleFlashInterval);
    titleFlashInterval = null;
  }
  document.title = ORIGINAL_TITLE;
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) resetTabTitle();
});
window.addEventListener("focus", resetTabTitle);

// ---------- Native Browser Notification (Chrome/Safari/Firefox) ----------
// แสดง notification ของ OS — ใช้ได้แม้ tab ไม่ active
// iOS Safari ต้อง install เป็น PWA ก่อนถึงจะใช้ได้

let notificationPermissionRequested = false;

async function ensureNotificationPermission() {
  if (!("Notification" in window)) return false;
  if (Notification.permission === "granted") return true;
  if (Notification.permission === "denied") return false;
  if (notificationPermissionRequested) return false;

  notificationPermissionRequested = true;
  try {
    const result = await Notification.requestPermission();
    if (result === "granted") {
      toast("🔔 เปิดการแจ้งเตือนแล้ว — จะเตือนเมื่อมีคนเข้าร่วมทีม", 3500);
    }
    return result === "granted";
  } catch (e) {
    return false;
  }
}

async function showBrowserNotification(title, body) {
  if (!("Notification" in window)) return;
  if (Notification.permission !== "granted") return;
  
  const options = {
    body,
    tag: "badcount-newmember",
    requireInteraction: false,
    silent: false
  };

  try {
    if ("serviceWorker" in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg && reg.showNotification) {
        await reg.showNotification(title, options);
        return; // Success via SW
      }
    }
    
    // Fallback to traditional Notification API
    const notif = new Notification(title, options);
    notif.onclick = () => {
      window.focus();
      notif.close();
    };
    setTimeout(() => notif.close(), 6000);
  } catch (e) {
    console.warn("[Notification] failed:", e);
  }
}

function playPing() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.connect(g);
    g.connect(ctx.destination);
    o.type = "sine";
    o.frequency.setValueAtTime(880, ctx.currentTime);   // A5
    o.frequency.exponentialRampToValueAtTime(1320, ctx.currentTime + 0.08); // up to E6
    g.gain.setValueAtTime(0.12, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
    o.start();
    o.stop(ctx.currentTime + 0.4);
  } catch (e) {
    // Silent — บาง browser block จนกว่า user จะ interact
  }
}

// Diff helper: ใช้เปรียบเทียบรายชื่อก่อน-หลัง หาคนที่เพิ่งเพิ่ม
function findNewMembers(prev, current, skipIds) {
  if (!Array.isArray(prev) || !Array.isArray(current)) return [];
  return current.filter(cm => {
    if (skipIds && skipIds.has(cm.id)) return false;
    return !prev.some(pm => pm.id === cm.id);
  });
}

// Mark ว่าตัวเองเพิ่งเพิ่มสมาชิกคนนี้ (กัน notify ซ้ำซ้อน)
// auto cleanup 5 วินาทีหลังเพิ่ม
function trackOwnSubmit(memberId) {
  if (!memberId) return;
  mySubmittedJoinIds.add(memberId);
  setTimeout(() => mySubmittedJoinIds.delete(memberId), 5000);
}

function showView(name, opts = {}) {
  document.querySelectorAll(".view").forEach(v => v.classList.remove("active"));
  $("view-" + name).classList.add("active");
  window.scrollTo({ top: 0, behavior: "instant" });

  // ซ่อน nav เมื่ออยู่หน้า join, login, manager-login
  // หน้า session แบบ manager-mode: ไม่ซ่อน nav ถ้าเป็น manager ที่ login แล้ว
  const logo = $("logoLink");
  const nav = $("mainNav");
  let shouldLockNav = name === "login" || name === "manager-login";
  if (name === "join") {
    // หน้า join ถ้าเป็น Admin/Manager ไม่ต้องซ่อนเมนูด้านล่าง
    shouldLockNav = !(isAuthed() || isManagerAuthed());
  }
  if (name === "session" && opts.lockNav) {
    if (isManagerAuthed() || isAuthed()) {
      shouldLockNav = false; // Admin/Manager ได้สิทธิ์เห็นเมนู Home/Back
    } else {
      shouldLockNav = true;
    }
  }

  if (shouldLockNav) {
    if (nav) nav.classList.add("hidden");
    if (logo) {
      logo.removeAttribute("href");
      logo.classList.add("pointer-events-none", "cursor-default");
    }
  } else {
    if (nav) nav.classList.remove("hidden");
    if (logo) {
      // ให้กด logo แล้วไปหน้า home หรือ m-home ขึ้นอยู่กับสิทธิ์
      logo.setAttribute("href", isAuthed() ? "#/" : (isManagerAuthed() ? "#/m-home" : "#/"));
      logo.classList.remove("pointer-events-none", "cursor-default");
    }
  }

  // ไอคอน BadCount มุมซ้ายบน: กดเปลี่ยนธีมได้เฉพาะ Admin เท่านั้น
  const brandThemeBtn = $("btnBrandTheme");
  if (brandThemeBtn) {
    const admin = isAuthed();
    brandThemeBtn.classList.toggle("is-admin-theme-btn", admin);
    if (admin) brandThemeBtn.setAttribute("title", "เปลี่ยนธีม (Admin)");
    else brandThemeBtn.removeAttribute("title");
  }

  // Move install banner to the active view if appropriate
  const banner = $("installBanner");
  if (banner) {
    if (name === "home" || name === "manager-home" || name === "manager-login") {
      $("view-" + name).prepend(banner);
    }
  }
}

// ---------- Router (hash-based for GitHub Pages) ----------
function route() {
  const hash = location.hash || "#/";
  const parts = hash.replace(/^#\/?/, "").split("/");

  // Clean up previous listeners
  if (unsubscribeSession) { unsubscribeSession(); unsubscribeSession = null; }
  if (joinUnsubscribe) { joinUnsubscribe(); joinUnsubscribe = null; }
  
  // Clean up list listener unless we are going to a list view
  if (parts[0] !== "" && parts[0] !== "m-home" && parts[0] !== "history" && parts[0] !== "personal-stats" && parts[0] !== "admin-summary" && parts[0] !== "rankings" && parts[0] !== "ranking") {
    if (unsubscribeList) { unsubscribeList(); unsubscribeList = null; }
  }

  const authed = isAuthed();

  if (["", "m-home", "session", "m"].includes(parts[0])) {
    watchShuttleStock();
    renderShuttleStock();
  }

  // #/m/{id} = Temporary Manager link — ต้องใส่ PIN 4 หลักก่อน (ยกเว้น admin authed)
  // #/session/{id} = admin view — แสดง nav ถ้า authed, ล็อกถ้าไม่ authed
  if ((parts[0] === "session" || parts[0] === "m") && parts[1]) {
    console.log("[Router] Session/Manager route matched:", parts[0], parts[1]);
    currentSessionId = parts[1];
    const isManagerLink = parts[0] === "m";

    // Manager link: ถ้ายังไม่ผ่าน Temp Manager PIN และไม่ใช่ admin/manager → แสดงหน้าใส่ PIN
    if (isManagerLink && !authed && !isManagerAuthed() && !hasValidTempManagerPin(parts[1])) {
      console.log("[Router] Showing Manager PIN view");
      showView("manager-pin");
      return;
    }

    console.log("[Router] Showing Session view");
    showView("session", { lockNav: isManagerLink || !authed });
    subscribeSession(currentSessionId);
    return;
  }

  // หน้า join เปิดได้ทุกคน (ล็อก nav อยู่แล้ว)
  if (parts[0] === "join" && parts[1]) {
    currentSessionId = parts[1];
    showView("join");
    setupJoinView(currentSessionId);
    return;
  }

  // หน้า Manager Home
  if (parts[0] === "m-home") {
    if (!authed && !isManagerAuthed()) {
      showView("login");
      return;
    }
    showView("manager-home");
    renderManagerHome();
    return;
  }

  // หน้าอื่นๆ (home, history, stats, summary) ต้อง login (Admin) ก่อน
  if (!authed) {
    // ถ้าไม่มีสิทธิ์ admin แต่มีสิทธิ์ manager ให้ไปหน้า manager home แทน
    if (isManagerAuthed() && (parts[0] === "" || parts[0] === "history")) {
      location.hash = "#/m-home";
      return;
    }
    // manager สามารถเข้า summary & stats ได้
    if (isManagerAuthed() && (parts[0] === "admin-summary" || parts[0] === "personal-stats" || parts[0] === "rankings" || parts[0] === "ranking")) {
      // allow
    } else {
      showView("login");
      return;
    }
  }

  if (parts[0] === "history") {
    showView("history");
    loadHistory();
  } else if (parts[0] === "personal-stats") {
    showView("personal-stats");
    populatePlayerDatalist();
  } else if (parts[0] === "rankings") {
    showView("rankings");
    loadRankingsList();
  } else if (parts[0] === "ranking") {
    showView("ranking");
    openRankingEditor(parts[1] && parts[1] !== "new" ? parts[1] : null);
  } else if (parts[0] === "admin-summary") {
    showView("admin-summary");
    renderAdminSummaryNav();
    loadAdminSummaryData();
  } else {
    showView("home");
    loadRecentSessions();
  }
}

// Render Manager Home (Load directly from Firebase)
function renderManagerHome() {
  loadManagerRecentSessions();
}

async function loadManagerRecentSessions() {
  const container = $("managerSessionsList");
  if (!container) return;
  
  if (unsubscribeList) { unsubscribeList(); unsubscribeList = null; }
  
  container.innerHTML = `<p class="text-slate-400 text-center py-6 text-sm">กำลังโหลด...</p>`;
  try {
    const q = query(SESSIONS, orderBy("createdAt", "desc"), limit(2));
    unsubscribeList = onSnapshot(q, (snap) => {
      renderSessionList(container, snap, false, true); // isManager = true
    }, (err) => {
      console.error(err);
      container.innerHTML = `<p class="text-red-500 text-center py-6 text-sm">โหลดผิดพลาด: ${err.message}</p>`;
    });
  } catch (err) {
    console.error(err);
  }
}

// Manager Logout
$("btnManagerLogout")?.addEventListener("click", () => {
  localStorage.removeItem(MANAGER_AUTH_KEY);
  localStorage.removeItem(AUTH_KEY); // In case they were admin too
  location.hash = "#/";
  route();
});

// Manager / Admin Nav Buttons
$("btnGotoAdminSummary")?.addEventListener("click", () => {
  location.hash = "#/admin-summary";
});
$("btnGotoPersonalStats")?.addEventListener("click", () => {
  location.hash = "#/personal-stats";
});
$("btnGotoPersonalStatsHome")?.addEventListener("click", () => {
  location.hash = "#/personal-stats";
});

// Admin Logout
$("btnAdminLogout")?.addEventListener("click", () => {
  localStorage.removeItem(AUTH_KEY);
  location.hash = "#/";
  route();
});

let appHashHistory = [location.hash || "#/"];
window.addEventListener("hashchange", () => {
  if (appHashHistory[appHashHistory.length - 1] !== location.hash) {
    appHashHistory.push(location.hash || "#/");
  }
  route();
});

// ============================================================
// REALTIME SYNC RESILIENCE
// ============================================================
// แก้ปัญหา onSnapshot ของ Firestore หยุดรับ update เวลาที่:
//   1. มือถือ freeze tab ที่อยู่ background นาน (เพื่อประหยัด battery)
//   2. Network drop ชั่วครู่แล้วกลับมา (เช่น cellular handoff)
//   3. เครื่องเข้า sleep แล้วตื่นมา
// → เมื่อเหตุการณ์เหล่านี้เกิด ระบบจะ force re-subscribe โดยอัตโนมัติ

let lastVisibleAt = Date.now();
const RESYNC_HIDDEN_THRESHOLD_MS = 10 * 1000; // 10 วินาที

function forceResyncFirestore(reason = "") {
  const hash = location.hash || "#/";
  const parts = hash.replace(/^#\/?/, "").split("/");

  console.log(`[Sync] Force resync${reason ? " — " + reason : ""}`);

  if ((parts[0] === "session" || parts[0] === "m") && parts[1]) {
    if (unsubscribeSession) { unsubscribeSession(); unsubscribeSession = null; }
    subscribeSession(parts[1]);
  } else if (parts[0] === "join" && parts[1]) {
    if (joinUnsubscribe) { joinUnsubscribe(); joinUnsubscribe = null; }
    setupJoinView(parts[1]);
  } else if (parts[0] === "" || parts[0] === undefined || parts[0] === "history") {
    // home / history — re-route จะ refresh list
    route();
  }
}

// เมื่อ tab กลับมา visible หลังจากซ่อนไปนาน → re-subscribe
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    const hiddenDuration = Date.now() - lastVisibleAt;
    if (hiddenDuration > RESYNC_HIDDEN_THRESHOLD_MS) {
      forceResyncFirestore(`tab กลับมาหลังหายไป ${Math.round(hiddenDuration / 1000)}s`);
    }
  }
  lastVisibleAt = Date.now();
});

// เมื่อ network กลับมา online → re-subscribe ทันที
window.addEventListener("online", () => {
  updateOfflineBar();
  forceResyncFirestore("network กลับมา online");
  toast("🌐 เชื่อมต่ออินเทอร์เน็ตได้แล้ว — กำลังโหลดข้อมูลใหม่");
});

// iPhone (Safari / แอปบนหน้าจอ) ชอบทำ listener หลุดเงียบๆ โดยไม่มี event ให้รู้เลย
// (ล็อกจอแป๊บเดียวไม่ถึง 10 วิ, สลับ Wi-Fi ↔ 4G ในสนาม, กลับมาจาก back-forward cache) → ข้อมูลค้างโดยไม่รู้ตัว
// → ทุก 30 วิตอนเปิดหน้าทีมอยู่ ถาม server ว่าแก้ล่าสุดเมื่อไหร่ ถ้าใหม่กว่าที่ listener ส่งมา = หลุด → ต่อใหม่
let lastSnapshotUpdatedAt = 0;   // updatedAt (ms) ล่าสุดที่ listener ของหน้าทีมส่งมา — ตั้งใน subscribeSession
const STALE_CHECK_MS = 30 * 1000;

async function checkSessionStale(reason) {
  if (document.hidden || !currentSessionId || !unsubscribeSession || !navigator.onLine) return;
  const sessionId = currentSessionId;
  try {
    const snap = await getDocFromServer(doc(db, "sessions", sessionId));
    const serverAt = snap.exists() ? (snap.data().updatedAt?.toMillis?.() || 0) : 0;
    if (!serverAt || serverAt <= lastSnapshotUpdatedAt) return;
    // เผื่อ listener กำลังจะส่งมาพอดี — รอ 3 วิแล้วดูซ้ำก่อนสรุปว่าหลุด
    await new Promise(r => setTimeout(r, 3000));
    if (currentSessionId === sessionId && serverAt > lastSnapshotUpdatedAt) {
      forceResyncFirestore(`ข้อมูลค้าง — ${reason}`);
    }
  } catch { /* เน็ตไม่ดี — รอบหน้าค่อยเช็คใหม่ */ }
}

setInterval(() => checkSessionStale("ตรวจทุก 30 วิ"), STALE_CHECK_MS);
window.addEventListener("focus", () => checkSessionStale("กลับมาที่แอป"));
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") checkSessionStale("เปิดจอกลับมา");
});
// iOS คืนหน้าเดิมจาก back-forward cache โดยไม่ยิง visibilitychange → ต่อ listener ใหม่เลย
window.addEventListener("pageshow", (e) => {
  if (e.persisted) forceResyncFirestore("กลับมาจาก back-forward cache");
});

// แจ้งเตือนเมื่อ offline
window.addEventListener("offline", () => {
  updateOfflineBar();
  toast("⚠️ ไม่มีอินเทอร์เน็ต — ข้อมูลอาจไม่อัปเดต", 4000);
});

// แถบออฟไลน์ใต้หัวเว็บ (v3.30.0) — โชว์ค้างไว้ตลอดที่ไม่มีเน็ต (toast หายใน 4 วิ)
// แสดงผลอย่างเดียว ไม่แตะข้อมูล; โชว์เฉพาะเมื่อเบราว์เซอร์บอกชัดว่า offline (onLine === false)
// หมายเหตุ: Wi-Fi ที่ต่อได้แต่ไม่มีเน็ตจริง เบราว์เซอร์ยังบอก online → แถบไม่ขึ้น (ข้อจำกัดของเบราว์เซอร์)
function updateOfflineBar() {
  const bar = $("offlineBar");
  if (!bar) return;
  bar.classList.toggle("hidden", navigator.onLine !== false);
}
updateOfflineBar();

// ปุ่ม 🔄 manual refresh ในหัวเว็บ — ให้ user กดเองได้เมื่อสงสัยว่าข้อมูล stale
$("btnRefresh")?.addEventListener("click", () => {
  const btn = $("btnRefresh");
  // หมุน icon ระหว่าง refresh
  btn.style.transition = "transform 0.6s";
  btn.style.transform = "rotate(360deg)";
  setTimeout(() => {
    btn.style.transition = "";
    btn.style.transform = "";
  }, 600);

  forceResyncFirestore("manual refresh");
  toast("🔄 โหลดข้อมูลใหม่แล้ว");
});

// ---------- Back Navigation ----------
const navBackBtn = $("navBack");
if (navBackBtn) {
  navBackBtn.addEventListener("click", (e) => {
    e.preventDefault();
    // ถ้ามี popup/modal เปิดอยู่ → ปิด popup ก่อน ไม่ย้อนหน้าด้านหลัง
    if (typeof window.__bcCloseTopModal === "function" && window.__bcCloseTopModal()) {
      return;
    }
    if (appHashHistory.length > 1) {
      appHashHistory.pop(); // remove current
      const prev = appHashHistory.pop(); // get previous
      location.hash = prev || "#/";
    } else {
      location.hash = "#/";
    }
  });
}
// ---------- Login submit ----------
$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("fldPasscode").value;
  const hashed = await hashString(input);
  if (hashed === PASSCODE_HASH) {
    setAuthed();
    $("fldPasscode").value = "";
    $("loginError").classList.add("hidden");
    // ถ้า hash เป็น "#/" อยู่แล้ว set ซ้ำไม่ trigger hashchange ต้อง re-route เอง
    if (location.hash === "" || location.hash === "#/" || location.hash === "#") {
      route();
    } else {
      location.hash = "#/";
    }
  } else if (input === MANAGER_PASSCODE) {
    setManagerAuthed();
    $("fldPasscode").value = "";
    $("loginError").classList.add("hidden");
    location.hash = "#/m-home";
  } else {
    $("loginError").classList.remove("hidden");
    $("fldPasscode").value = "";
    $("fldPasscode").focus();
  }
});

// ---------- Manager login submit ----------
$("managerLoginForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $("fldManagerPasscode").value;
  if (input === MANAGER_PASSCODE) {
    setManagerAuthed();
    $("fldManagerPasscode").value = "";
    $("managerLoginError").classList.add("hidden");
    // re-route ไป session ที่ผู้ใช้เปิดอยู่ (currentSessionId ถูก set ไว้แล้วใน router)
    route();
  } else {
    $("managerLoginError").classList.remove("hidden");
    $("fldManagerPasscode").value = "";
    $("fldManagerPasscode").focus();
  }
});

// ============================================================
// HOME VIEW
// ============================================================
async function loadRecentSessions() {
  const container = $("recentSessions");
  if (!container) return;
  
  if (unsubscribeList) { unsubscribeList(); unsubscribeList = null; }

  container.innerHTML = `<p class="text-slate-400 text-center py-6 text-sm">กำลังโหลด...</p>`;
  try {
    const q = query(SESSIONS, orderBy("createdAt", "desc"), limit(5));
    unsubscribeList = onSnapshot(q, (snap) => {
      renderSessionList(container, snap, true);
    }, (err) => {
      console.error(err);
      container.innerHTML = `<p class="text-red-500 text-center py-6 text-sm">โหลดไม่ได้: ${err.message}<br/><span class="text-xs">ตรวจสอบ Firebase config และ Security Rules</span></p>`;
    });
  } catch (err) {
    console.error(err);
  }
}

// ---------- Session slug (วันที่ DDMMYY เป็น Firestore doc ID) ----------
// แปลง ISO date "2026-05-17" → "170526"
function dateToSlug(dateISO) {
  if (!dateISO) return "";
  const parts = dateISO.split("-"); // YYYY-MM-DD
  if (parts.length !== 3) return "";
  const [yyyy, mm, dd] = parts;
  return `${dd}${mm}${yyyy.slice(2)}`;
}

// หา slug ที่ว่างอยู่ — ถ้าซ้ำให้ลอง -2, -3, ฯลฯ
async function findAvailableSessionSlug(baseSlug) {
  let candidate = baseSlug;
  let n = 1;
  // จำกัด loop ไว้ที่ 50 รอบ (โอกาสเกิดน้อยมาก แต่กันไม่ให้ infinite)
  while (n <= 50) {
    const ref = doc(db, "sessions", candidate);
    const snap = await getDoc(ref);
    if (!snap.exists()) return candidate;
    n++;
    candidate = `${baseSlug}-${n}`;
  }
  // Fallback: ถ้าชนกัน 50 ครั้ง ใส่ timestamp ท้าย (กันชนแน่ๆ)
  return `${baseSlug}-${Date.now()}`;
}

$("btnCreateSession").addEventListener("click", async () => {
  try {
    // Ensure global defaults are loaded before reading (มี QR ที่แชร์กันทั้งระบบ)
    if (!globalDefaultsLoaded) await loadGlobalDefaults();

    // ใช้ค่าเริ่มต้นจาก Cloud (Club Settings) ก่อน, fallback ไป localStorage ถ้ายังไม่ได้ตั้งบน Cloud
    const defaultBankQR = globalDefaults.bankQR || localStorage.getItem("defaultBankQR") || null;
    const defaultLocation = (globalDefaults.defaultLocation !== undefined && globalDefaults.defaultLocation !== "")
                              ? globalDefaults.defaultLocation
                              : (localStorage.getItem("defaultLocation") !== null
                                  ? localStorage.getItem("defaultLocation")
                                  : "Sunday Hey-Ha / PuunPlus Sport Club");
    const defaultMapUrl = globalDefaults.defaultMapUrl || localStorage.getItem("defaultMapUrl") || "";
    const defaultMapName = globalDefaults.defaultMapName || localStorage.getItem("defaultMapName") || "";
    const defaultCourtFee = (globalDefaults.defaultCourtFee !== undefined && globalDefaults.defaultCourtFee !== "")
                              ? Number(globalDefaults.defaultCourtFee) || 0
                              : (parseFloat(localStorage.getItem("defaultCourtFee")) || 0);
    const defaultCourtFeeType = globalDefaults.defaultCourtFeeType || localStorage.getItem("defaultCourtFeeType") || "perPerson";
    const defaultShuttlePrice = (globalDefaults.defaultShuttlePrice !== undefined && globalDefaults.defaultShuttlePrice !== "")
                              ? Number(globalDefaults.defaultShuttlePrice) || 0
                              : (parseFloat(localStorage.getItem("defaultShuttlePrice")) || 0);
    const defaultOtherCost = (globalDefaults.defaultOtherCost !== undefined && globalDefaults.defaultOtherCost !== "")
                              ? Number(globalDefaults.defaultOtherCost) || 0
                              : (parseFloat(localStorage.getItem("defaultOtherCost")) || 0);
    const defaultOtherCostType = globalDefaults.defaultOtherCostType || localStorage.getItem("defaultOtherCostType") || "perPerson";
    
    const newSession = {
      date: todayISO(),
      location: defaultLocation,
      mapUrl: defaultMapUrl,
      mapName: defaultMapName,
      courtFee: defaultCourtFee,
      courtFeeType: defaultCourtFeeType,
      shuttlePrice: defaultShuttlePrice,
      otherCost: defaultOtherCost,
      otherCostType: defaultOtherCostType,
      members: [],
      matches: [],
      courts: [],
      bankQR: defaultBankQR || null,
      status: "open",
      registrationClosed: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    };
    // ใช้ DDMMYY เป็น doc ID — ถ้าซ้ำในวันเดียวกัน append -2, -3
    const baseSlug = dateToSlug(newSession.date);
    const slug = await findAvailableSessionSlug(baseSlug);
    await setDoc(doc(db, "sessions", slug), newSession);
    location.hash = `#/session/${slug}`;
  } catch (err) {
    alert("สร้างทีมไม่สำเร็จ: " + err.message);
  }
});

// ส่งแจ้งทีมเข้ากลุ่ม LINE (กดเองจากหน้าทีม) — ต้องเพิ่มบอทเข้ากลุ่มก่อน
// (บน instance ที่ไม่มีปุ่มนี้ในหน้า HTML handler จะไม่ผูกอะไร — inert)
$("btnLineNotify")?.addEventListener("click", async () => {
  if (!currentSessionId) return;
  if (!confirm("ส่งข้อมูลทีมนี้เข้ากลุ่ม LINE เลยไหม?")) return;
  const btn = $("btnLineNotify");
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="text-sm">⏳</span><span>กำลังส่ง...</span>';
  try {
    const r = await fetch("/api/line-notify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: currentSessionId })
    });
    const data = await r.json().catch(() => ({}));
    if (data && data.skipped) {
      toast("⚠️ บอทยังไม่เริ่มทำงาน — พิมพ์ startbadcount ในกลุ่ม/แชต LINE ก่อน", 3500);
    } else if (data && data.ok) {
      toast("ส่งเข้า LINE แล้ว ✓");
    } else {
      toast("ส่งไม่สำเร็จ ลองใหม่อีกครั้ง");
    }
  } catch (e) {
    toast("ส่งไม่สำเร็จ — ตรวจการเชื่อมต่อ");
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
  }
});

// ---------- "สร้างกลุ่มรอบถัดไป" — Clone จากทีมล่าสุดตามวันตีประจำใน Club Settings ----------
const THAI_DAY_SHORT = ["อา.", "จ.", "อ.", "พ.", "พฤ.", "ศ.", "ส."];

function formatLocalISO(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function getConfiguredRecurringDays() {
  if (Array.isArray(globalDefaults?.recurringDays)) {
    return globalDefaults.recurringDays.map(Number).filter(n => n >= 0 && n <= 6);
  }
  return [0]; // ค่าเริ่มต้น = วันอาทิตย์ (เข้ากับของเดิม 100%)
}

function computeUpcomingRecurringDates(daysArr, existingDatesSet, lastDateISO, count) {
  const results = [];
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  if (!daysArr || daysArr.length === 0) {
    // ไม่ได้ติ๊กวันไหนเลย → +7 วันจากทีมล่าสุด (หรือวันนี้ +7) และข้ามวันที่มีอยู่แล้ว
    let base = lastDateISO ? new Date(lastDateISO + "T00:00:00") : new Date(today);
    if (isNaN(base.getTime())) base = new Date(today);
    for (let step = 1; step <= 20 && results.length < count; step++) {
      const cand = new Date(base);
      cand.setDate(base.getDate() + step * 7);
      const iso = formatLocalISO(cand);
      if (!existingDatesSet.has(iso)) results.push(iso);
    }
    return results;
  }

  const daySet = new Set(daysArr);
  for (let offset = 0; offset <= 60 && results.length < count; offset++) {
    const cand = new Date(today);
    cand.setDate(today.getDate() + offset);
    if (!daySet.has(cand.getDay())) continue;
    const iso = formatLocalISO(cand);
    if (!existingDatesSet.has(iso)) results.push(iso);
  }
  return results;
}

async function cloneSessionToDate(last, targetISO) {
  const newSession = {
    date: targetISO,
    location: last.location || globalDefaults.defaultLocation || "",
    mapUrl: last.mapUrl || globalDefaults.defaultMapUrl || localStorage.getItem("defaultMapUrl") || "",
    mapName: last.mapName || globalDefaults.defaultMapName || localStorage.getItem("defaultMapName") || "",
    courtFee: last.courtFee || 0,
    courtFeeType: last.courtFeeType || "perPerson",
    shuttlePrice: last.shuttlePrice || 0,
    otherCost: last.otherCost || 0,
    otherCostType: last.otherCostType || "perPerson",
    courts: (last.courts || []).map(c => ({
      id: uid(),
      number: c.number || "",
      startTime: c.startTime || "",
      endTime: c.endTime || ""
    })),
    bankQR: last.bankQR || null,
    simpleShuttleCount: false,
    members: [],
    matches: [],
    status: "open",
    registrationClosed: false,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  };
  const baseSlug = dateToSlug(targetISO);
  const slug = await findAvailableSessionSlug(baseSlug);
  await setDoc(doc(db, "sessions", slug), newSession);
  return slug;
}

let __recurringPickerCtx = null;
const closeRecurringPicker = () => $("recurringPickerModal")?.classList.add("hidden");
$("btnCloseRecurringPicker")?.addEventListener("click", closeRecurringPicker);
$("btnCancelRecurringPicker")?.addEventListener("click", closeRecurringPicker);
$("recurringPickerModal")?.addEventListener("click", e => {
  if (e.target.id === "recurringPickerModal") closeRecurringPicker();
});

$("btnCreateAllUpcomingWeek")?.addEventListener("click", async () => {
  if (!__recurringPickerCtx) return;
  const { last, dates } = __recurringPickerCtx;
  if (!dates.length) return;
  const btn = $("btnCreateAllUpcomingWeek");
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = "⏳ กำลังสร้างทั้งหมด...";
  try {
    let firstSlug = null;
    for (const iso of dates) {
      const slug = await cloneSessionToDate(last, iso);
      if (!firstSlug) firstSlug = slug;
    }
    closeRecurringPicker();
    toast(`สร้างล่วงหน้าครบ ${dates.length} รอบแล้ว 🎉`, 3200);
    if (firstSlug) location.hash = `#/session/${firstSlug}`;
  } catch (err) {
    alert("สร้างทีมไม่สำเร็จ: " + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
});

$("btnCreateRecurring").addEventListener("click", async () => {
  const btn = $("btnCreateRecurring");
  const originalHtml = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `<span>⏳</span> <span>กำลังตรวจสอบ...</span>`;

  try {
    if (!globalDefaultsLoaded) await loadGlobalDefaults();

    // ดึงทีมล่าสุด 30 อัน เพื่อใช้ทั้งเป็นต้นแบบและกันสร้างซ้ำวันเดิม
    const q = query(SESSIONS, orderBy("createdAt", "desc"), limit(30));
    const snap = await getDocs(q);

    if (snap.empty) {
      toast("ยังไม่มีทีมเก่าให้ copy — กด + Open Court สร้างทีมแรกได้เลย", 3500);
      return;
    }

    const last = snap.docs[0].data();
    const existingDates = new Set();
    snap.docs.forEach(d => {
      const dt = d.data()?.date;
      if (dt) existingDates.add(dt);
    });

    const recDays = getConfiguredRecurringDays();

    // กรณีตั้งไว้ 0 หรือ 1 วัน → สร้างรอบถัดไปทันทีใน 1 คลิกเหมือนเดิม
    if (recDays.length <= 1) {
      const [nextISO] = computeUpcomingRecurringDates(recDays, existingDates, last.date, 1);
      if (!nextISO) {
        toast("ไม่พบวันถัดไปที่ว่าง กรุณาตรวจสอบตั้งค่าวันตีประจำ");
        return;
      }
      const slug = await cloneSessionToDate(last, nextISO);
      toast(`สร้างทีม ${formatDate(nextISO)} แล้ว 🎉`, 3000);
      location.hash = `#/session/${slug}`;
      return;
    }

    // กรณีตั้งไว้หลายวัน (เช่น จ/พ/ศ/อา) → เปิด Popup ให้จิ้มเลือกวัน หรือสร้างล่วงหน้าทั้งสัปดาห์
    const count = Math.min(Math.max(recDays.length, 3), 5);
    const dates = computeUpcomingRecurringDates(recDays, existingDates, last.date, count);
    if (dates.length === 0) {
      toast("สร้างครบทุกวันล่วงหน้าไปแล้ว");
      return;
    }

    __recurringPickerCtx = { last, dates };
    const listEl = $("recurringPickerList");
    if (listEl) {
      listEl.innerHTML = dates.map(iso => {
        const dObj = new Date(iso + "T00:00:00");
        const dayLbl = THAI_DAY_SHORT[dObj.getDay()] || "";
        return `
          <button type="button" data-pick-rec-date="${iso}"
            class="w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-900/60 hover:bg-emerald-50 dark:hover:bg-emerald-900/30 border border-slate-200 dark:border-slate-700 text-left transition-colors active:scale-95">
            <span class="font-bold text-sm text-slate-800 dark:text-slate-100">${dayLbl} ${formatDate(iso)}</span>
            <span class="text-xs font-bold text-emerald-600 dark:text-emerald-400">+ สร้าง →</span>
          </button>
        `;
      }).join("");

      listEl.querySelectorAll("button[data-pick-rec-date]").forEach(itemBtn => {
        itemBtn.addEventListener("click", async () => {
          const iso = itemBtn.dataset.pickRecDate;
          itemBtn.disabled = true;
          itemBtn.innerHTML = `<span class="text-xs text-slate-400">⏳ กำลังสร้าง...</span>`;
          try {
            const slug = await cloneSessionToDate(last, iso);
            closeRecurringPicker();
            toast(`สร้างทีม ${formatDate(iso)} แล้ว 🎉`, 3000);
            location.hash = `#/session/${slug}`;
          } catch (err) {
            alert("สร้างทีมไม่สำเร็จ: " + err.message);
            closeRecurringPicker();
          }
        });
      });
    }
    const allBtn = $("btnCreateAllUpcomingWeek");
    if (allBtn) allBtn.textContent = `⚡ สร้างล่วงหน้าทั้งหมด (${dates.length} รอบ)`;
    $("recurringPickerModal")?.classList.remove("hidden");
  } catch (err) {
    alert("สร้างทีมไม่สำเร็จ: " + err.message);
  } finally {
    btn.disabled = false;
    btn.innerHTML = originalHtml;
  }
});

// ============================================================
// SESSION VIEW
// ============================================================
// Track sessions ที่ user เพิ่งกดลบเอง — จะได้ไม่โชว์ toast ซ้ำ
let recentlyDeletedSessionId = null;

// Track รายชื่อสมาชิกก่อนหน้า เพื่อตรวจจับ "คนเข้าร่วมใหม่"
let previousSessionMembers = null;

function subscribeSession(id) {
  // Reset เมื่อสลับ session
  previousSessionMembers = null;
  lastSnapshotUpdatedAt = 0;

  // ขอ permission แจ้งเตือน (admin/manager เท่านั้น) — ถามครั้งเดียวต่อ page load
  ensureNotificationPermission();

  const ref = doc(db, "sessions", id);
  unsubscribeSession = onSnapshot(ref, (snap) => {
    if (!snap.exists()) {
      // ❌ ห้าม replace innerHTML ของ view-session (จะทำให้ DOM elements หายและพังเวลาเข้าทีมอื่น)
      // ✅ Redirect กลับหน้า Home แทน — DOM ของ view-session ยังอยู่พร้อมใช้
      if (recentlyDeletedSessionId !== id) {
        toast("ไม่พบทีมนี้ อาจถูกลบไปแล้ว");
      }
      // Cleanup listener ก่อน redirect
      if (unsubscribeSession) { unsubscribeSession(); unsubscribeSession = null; }
      if (location.hash !== "#/") location.hash = "#/";
      return;
    }
    const newSession = { id: snap.id, ...snap.data() };
    // จดเวลาแก้ล่าสุดที่ listener ส่งมา ให้ checkSessionStale เทียบกับ server (ระหว่างรอบันทึก = null → ข้าม)
    const snapAt = newSession.updatedAt?.toMillis?.();
    if (snapAt) lastSnapshotUpdatedAt = snapAt;

    // 🔔 ตรวจคนที่เพิ่งเข้าร่วม (เปรียบเทียบกับ snapshot ก่อนหน้า)
    // admin/manager → ใช้ native OS notification ด้วย (option { nativeNotify: true })
    const currentMembers = newSession.members || [];
    if (previousSessionMembers !== null) {
      const newcomers = findNewMembers(previousSessionMembers, currentMembers, mySubmittedJoinIds);
      newcomers.forEach(m => notifyNewMember(m.name || "ใครบางคน", { nativeNotify: true }));
    }
    previousSessionMembers = currentMembers.map(m => ({ id: m.id }));

    currentSession = newSession;
    renderSession();
  }, (err) => {
    console.error(err);
    toast("โหลดข้อมูลทีมไม่ได้: " + err.message);
  });
}

const legacyCountSessions = new Set();

function renderSession() {
  if (!currentSession) return;
  const s = currentSession;

  // Update fields only if not currently focused (avoid stomping user input)
  const setIfNotFocused = (el, val) => {
    if (el && document.activeElement !== el) el.value = val ?? "";
  };
  const nameDisplay = $("sessionNameDisplay");
  if (nameDisplay) {
    const loc = (s.location || "").trim();
    if (loc) {
      nameDisplay.textContent = loc;
      nameDisplay.className = "text-slate-800 dark:text-slate-100";
    } else {
      nameDisplay.textContent = "ชื่อสถานที่ / สนาม";
      nameDisplay.className = "text-slate-400";
    }
  }
  setIfNotFocused($("fldDate"), s.date);
  const mapLabel = $("mapDisplayLabel");
  if (mapLabel) {
    const mName = (s.mapName || "").trim();
    const mUrl = (s.mapUrl || "").trim();
    if (mName) {
      mapLabel.textContent = mName;
      mapLabel.className = "text-slate-700 dark:text-slate-200 font-medium";
    } else if (mUrl) {
      mapLabel.textContent = mUrl;
      mapLabel.className = "text-sky-600 dark:text-sky-400";
    } else {
      mapLabel.textContent = "แตะเพื่อใส่ลิงก์ Google Maps (ไม่บังคับ)";
      mapLabel.className = "text-slate-400";
    }
  }
  setIfNotFocused($("fldCourtFee"), s.courtFee || "");
  setIfNotFocused($("fldCourtFeeType"), s.courtFeeType || "perPerson");
  setIfNotFocused($("fldShuttlePrice"), s.shuttlePrice || "");
  setIfNotFocused($("fldOtherCostType"), s.otherCostType || "perPerson");
  setIfNotFocused($("fldOtherCost"), s.otherCost || "");
  
  const chkSimpleShuttleCount = $("fldSimpleShuttleCount");
  if (chkSimpleShuttleCount) {
    chkSimpleShuttleCount.checked = !!s.simpleShuttleCount;
  }
  // โหมดนับจำนวนเลิกใช้แล้ว — โชว์ตัวเลือกเฉพาะทีมเก่าที่เปิดโหมดนี้ไว้
  if (s.simpleShuttleCount) legacyCountSessions.add(currentSessionId);
  $("legacyCountBox")?.classList.toggle("hidden", !legacyCountSessions.has(currentSessionId));
  renderShuttleStock();

  // Status badge
  const badge = $("sessionStatusBadge");
  const btnClose = $("btnCloseSession");

  if (s.status === "closed") {
    badge.textContent = "ปิดแล้ว";
    badge.className = "text-xs font-semibold px-2 py-1 rounded-full bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200 whitespace-nowrap";
    btnClose.innerHTML = "🔓 เปิด Court อีกครั้ง";
    // เปลี่ยนเป็นปุ่มสีเขียวอ่อนเมื่อทีมปิดแล้ว
    btnClose.className = "flex-1 bg-emerald-100 hover:bg-emerald-200 text-emerald-800 dark:bg-emerald-950/30 dark:hover:bg-emerald-900/50 dark:text-emerald-300 py-3 rounded-lg font-medium transition-colors border border-emerald-200 dark:border-emerald-800/50";
  } else {
    badge.textContent = "เปิดอยู่";
    badge.className = "text-xs font-semibold px-2 py-1 rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300 whitespace-nowrap";
    btnClose.innerHTML = "✅ ปิด Court";
    // กลับเป็นปุ่มสีเทาปกติเมื่อทีมยังเปิดอยู่
    btnClose.className = "flex-1 bg-slate-100 hover:bg-slate-200 text-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 py-3 rounded-lg font-medium transition-colors border border-slate-200 dark:border-slate-700";
  }

  // ✨ NEW: Update Invite button + Toggle Registration button based on state
  updateInviteButtonState();

  // 🛡️ Update Temp Manager PIN display
  updateTempPinDisplay();

  renderMembers();
  renderMemberSuggestions();
  renderMatches();
  renderSummary();
  renderCourts();
  updatePaymentReminder();
  updateCleanupButton();
  
  // Hide or show the delete session button based on whether we are in manager mode
  const btnDelete = $("btnDeleteSession");
  if (btnDelete) {
    if (isInManagerLinkView() || isManagerAuthed()) {
      btnDelete.classList.add("hidden");
    } else {
      btnDelete.classList.remove("hidden");
    }
  }
  
  // If matchmaking modal is open, re-render it in real-time to reflect any updates
  if ($("matchModal") && !$("matchModal").classList.contains("hidden")) {
    renderMatchDraft();
  }
}

// 🎨 Update สีปุ่ม Invite + Label ปุ่ม ปิดรับ/เปิดรับ ตามสถานะ
function updateInviteButtonState() {
  const s = currentSession;
  if (!s) return;
  const inviteBtn = $("btnShareJoin");
  const toggleBtn = $("btnToggleRegistration");
  const toggleIcon = $("btnToggleRegistrationIcon");
  const toggleLabel = $("btnToggleRegistrationLabel");
  if (!inviteBtn || !toggleBtn) return;

  const courtClosed = s.status === "closed";
  const regClosed = !!s.registrationClosed || courtClosed;  // court closed = reg auto closed

  // ===== Invite Button Color =====
  if (courtClosed) {
    // ⚪ เทา + กดไม่ได้ (ปิด Court แล้ว ไม่ต้อง invite อีก)
    inviteBtn.disabled = true;
    inviteBtn.className = "bg-slate-100 dark:bg-slate-800 text-slate-400 dark:text-slate-600 py-2.5 rounded-lg font-medium border border-slate-200 dark:border-slate-700 flex flex-col items-center justify-center gap-1 cursor-not-allowed opacity-60";
  } else if (regClosed) {
    // 🟡 เหลือง
    inviteBtn.disabled = false;
    inviteBtn.className = "bg-amber-50 dark:bg-amber-900/20 hover:bg-amber-100 dark:hover:bg-amber-900/30 text-amber-800 dark:text-amber-400 py-2.5 rounded-lg font-medium border border-amber-300 dark:border-amber-700 flex flex-col items-center justify-center gap-1 transition-colors";
  } else {
    // 🟢 เขียว (default)
    inviteBtn.disabled = false;
    inviteBtn.className = "bg-emerald-50 dark:bg-emerald-900/20 hover:bg-emerald-100 dark:hover:bg-emerald-900/30 text-emerald-700 dark:text-emerald-400 py-2.5 rounded-lg font-medium border border-emerald-200 dark:border-emerald-800/50 flex flex-col items-center justify-center gap-1 transition-colors";
  }

  // ===== Toggle Registration Button =====
  if (courtClosed) {
    // Disabled (court closed → can't toggle)
    toggleBtn.disabled = true;
    toggleIcon.textContent = "🔒";
    toggleLabel.textContent = "ปิดรับ";
    toggleBtn.className = "bg-slate-100 dark:bg-slate-800 text-slate-400 dark:text-slate-600 py-1.5 px-2 rounded-md text-[11px] font-semibold border border-slate-200 dark:border-slate-700 flex items-center justify-center gap-1 cursor-not-allowed opacity-60";
  } else if (regClosed) {
    // Registration closed (active state — yellow)
    toggleBtn.disabled = false;
    toggleIcon.textContent = "🔒";
    toggleLabel.textContent = "ปิดรับ";
    toggleBtn.className = "bg-amber-100 dark:bg-amber-900/30 hover:bg-amber-200 text-amber-800 dark:text-amber-300 py-1.5 px-2 rounded-md text-[11px] font-semibold border border-amber-300 dark:border-amber-700 flex items-center justify-center gap-1 transition-colors";
  } else {
    // Open (default — show "เปิดรับ")
    toggleBtn.disabled = false;
    toggleIcon.textContent = "✅";
    toggleLabel.textContent = "เปิดรับ";
    toggleBtn.className = "bg-white dark:bg-slate-800 hover:bg-slate-50 text-slate-600 dark:text-slate-400 py-1.5 px-2 rounded-md text-[11px] font-semibold border border-slate-200 dark:border-slate-700 flex items-center justify-center gap-1 transition-colors";
  }
}

// Toggle Registration handler
$("btnToggleRegistration")?.addEventListener("click", () => {
  if (!currentSession || currentSession.status === "closed") return;
  const newValue = !currentSession.registrationClosed;
  saveSession({ registrationClosed: newValue });
  toast(newValue ? "🔒 ปิดรับสมาชิกแล้ว" : "✅ เปิดรับสมาชิกอีกครั้ง");
});

// ---------- Courts ----------
function renderCourts() {
  const list = $("courtsList");
  const suggestions = $("courtSuggestions");
  if (!list) return;

  if (list.contains(document.activeElement)) return;

  const courts = currentSession.courts || [];
  $("courtCount").textContent = courts.length;

  // 🤖 Auto-Fill All Courts: แสดงปุ่มเมื่อมีตั้งแต่ 2 สนามขึ้นไป
  const autoFillBtn = $("btnAutoFillCourts");
  if (autoFillBtn) {
    autoFillBtn.classList.toggle("hidden", courts.length < 2);
  }

  // --- 2. แก้ไขตรงนี้: ดึงข้อมูลจาก Cloud (globalDefaults) ---
  if (suggestions) {
    if (courts.length === 0) {
      // ดึงจากตัวแปร globalDefaults ที่โหลดมาจาก Firebase ตอนเปิดแอป
      const lastCourts = globalDefaults.lastUsedCourts || []; 
      const validCourts = lastCourts.filter(c => c.number || c.startTime || c.endTime);
      
      if (validCourts.length > 0) {
        const courtDesc = validCourts.map(c => c.number ? `สนาม ${c.number}` : "เวลา " + (c.startTime || '')).join(", ");
        suggestions.innerHTML = `
          <button id="btnSuggestCourts" class="px-3 py-1.5 text-xs bg-emerald-50 dark:bg-emerald-900/30 hover:bg-emerald-100 dark:hover:bg-emerald-800/50 text-emerald-700 border border-emerald-200 dark:border-emerald-800/50 rounded-full font-medium transition-transform active:scale-95 shadow-sm">
            + ดึงสนามล่าสุด (${escapeHtml(courtDesc)})
          </button>
        `;
        
        $("btnSuggestCourts").addEventListener("click", () => {
          const newCourts = validCourts.map(c => ({ ...c, id: uid() }));
          saveSession({ courts: newCourts });
        });
      } else {
        suggestions.innerHTML = "";
      }
    } else {
      suggestions.innerHTML = "";
    }
  }
  // -------------------------------------------------------

  if (courts.length === 0) {
    list.innerHTML = `<p class="text-slate-400 text-center py-3 text-xs">ยังไม่ได้ระบุสนาม กดเพิ่มได้</p>`;
    return;
  }

  list.innerHTML = courts.map(c => `
    <div class="flex items-center gap-1 sm:gap-2 bg-slate-50 dark:bg-slate-900/50 px-1.5 py-2 sm:p-2 rounded-lg">
      <span class="text-[11px] sm:text-xs font-bold text-slate-500 dark:text-slate-400 shrink-0">สนาม</span>
      <input type="text" data-court-id="${c.id}" data-field="number" placeholder="?" maxlength="6"
        value="${escapeHtml(c.number || '')}"
        class="w-10 sm:w-14 text-center px-1 py-1 border border-slate-200 dark:border-slate-700 rounded font-bold text-sm shrink-0 focus:outline-none focus:border-emerald-500 bg-white dark:bg-slate-900" />
      <span class="hidden sm:inline text-slate-400 text-sm shrink-0">🕐</span>
      <input type="time" data-court-id="${c.id}" data-field="startTime"
        value="${c.startTime || ''}"
        style="color-scheme: light;"
        class="court-time-input text-[11px] sm:text-xs px-1 py-1 border border-slate-200 dark:border-slate-700 rounded min-w-0 flex-1 focus:outline-none focus:border-emerald-500 bg-white dark:bg-slate-900" />
      <span class="text-slate-400 shrink-0 text-xs">–</span>
      <input type="time" data-court-id="${c.id}" data-field="endTime"
        value="${c.endTime || ''}"
        style="color-scheme: light;"
        class="court-time-input text-[11px] sm:text-xs px-1 py-1 border border-slate-200 dark:border-slate-700 rounded min-w-0 flex-1 focus:outline-none focus:border-emerald-500 bg-white dark:bg-slate-900" />
      <button data-del-court="${c.id}" class="text-slate-300 hover:text-red-500 px-0.5 sm:px-1 shrink-0 text-lg leading-none">×</button>
    </div>
  `).join("");
}

// Add court
$("btnAddCourt").addEventListener("click", () => {
  if (!currentSession) return;
  const newId = uid();
  const newCourts = [...(currentSession.courts || []), { id: newId, number: "", startTime: "", endTime: "" }];
  saveSession({ courts: newCourts });
  // Focus หลัง render เพื่อพิมพ์ต่อได้เลย
  setTimeout(() => {
    const input = document.querySelector(`input[data-court-id="${newId}"][data-field="number"]`);
    if (input) input.focus();
  }, 80);
});

// Event delegation: input changes
$("courtsList").addEventListener("input", (e) => {
  const input = e.target;
  if (!input.matches("input[data-court-id]")) return;
  const id = input.dataset.courtId;
  const field = input.dataset.field;
  const val = input.value;
  const newCourts = (currentSession.courts || []).map(c => c.id === id ? { ...c, [field]: val } : c);
  saveSession({ courts: newCourts });
});

// Event delegation: delete button
$("courtsList").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-del-court]");
  if (!btn) return;
  const id = btn.dataset.delCourt;
  const newCourts = (currentSession.courts || []).filter(c => c.id !== id);
  // --- เพิ่มบรรทัดนี้: เตะโฟกัสออกจากปุ่มลบ เพื่อให้ UI ยอมวาดหน้าจอใหม่ ---
  if (document.activeElement) document.activeElement.blur();
  // -----------------------------------------------------------
  saveSession({ courts: newCourts });
});

function renderMemberSuggestions() {
  const container = $("memberSuggestions");
  if (!container || !currentSession) return;

  const known = getKnownMembers();
  const currentNames = new Set((currentSession.members || []).map(m => (m.name || "").toLowerCase()));
  const suggestions = known.filter(n => !currentNames.has(n.toLowerCase())).slice(0, 12);

  if (suggestions.length === 0) {
    container.innerHTML = "";
    return;
  }

  container.innerHTML = `
    <div class="text-[11px] text-slate-400 mb-1.5">เพิ่มเร็ว (จากที่เคยใช้) — แตะค้างเพื่อลบจากประวัติ</div>
    <div class="flex flex-wrap gap-1.5">
      ${suggestions.map(name => `
        <button data-quick-add="${escapeHtml(name)}" class="px-2.5 py-1 text-xs bg-emerald-50 dark:bg-emerald-900/30 hover:bg-emerald-100 dark:hover:bg-emerald-800/50 text-emerald-700 border border-emerald-200 dark:border-emerald-800/50 rounded-full transition-transform active:scale-95 font-medium">
          + ${escapeHtml(name)}
        </button>
      `).join("")}
    </div>
  `;

  container.querySelectorAll("button[data-quick-add]").forEach(btn => {
    const name = btn.dataset.quickAdd;

    // คลิก = เพิ่มลงทีม
    btn.addEventListener("click", () => {
      if ((currentSession.members || []).some(m => (m.name || "").toLowerCase() === name.toLowerCase())) {
        toast(`มีชื่อ "${name}" ในทีมแล้ว`);
        return;
      }
      const newId = uid();
      trackOwnSubmit(newId);
      addKnownMember(name); // bump ขึ้นต้นใหม่
      const newMember = { id: newId, name, shuttlesUsed: 0 };
      saveMembers(arr => addMemberOnce(arr, newMember));
    });

    // แตะค้าง / คลิกขวา = ลบจากประวัติ
    let holdTimer = null;
    const startHold = () => {
      holdTimer = setTimeout(() => {
        holdTimer = null;
        if (confirm(`ลบ "${name}" ออกจากรายการที่เคยใช้?`)) {
          removeKnownMember(name);
          renderMemberSuggestions();
        }
      }, 600);
    };
    const cancelHold = () => { if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; } };
    btn.addEventListener("touchstart", startHold, { passive: true });
    btn.addEventListener("touchend", cancelHold);
    btn.addEventListener("touchmove", cancelHold);
    btn.addEventListener("mousedown", startHold);
    btn.addEventListener("mouseup", cancelHold);
    btn.addEventListener("mouseleave", cancelHold);
    btn.addEventListener("contextmenu", e => {
      e.preventDefault();
      cancelHold();
      if (confirm(`ลบ "${name}" ออกจากรายการที่เคยใช้?`)) {
        removeKnownMember(name);
        renderMemberSuggestions();
      }
    });
  });
}

// ---------- Payment Reminder ----------
function updatePaymentReminder() {
  const card = $("paymentReminderCard");
  if (!card || !currentSession) return;

  const s = currentSession;
  const isClosed = s.status === "closed";
  const members = s.members || [];
  if (members.length === 0) {
    card.classList.add("hidden");
    updateSubRowPaymentButtons(0);
    return;
  }

  const totals = calcTotals();
  let unpaidCount = 0;
  let unpaidTotal = 0;
  members.forEach((m, idx) => {
    if (!m.isPaid) {
      unpaidCount++;
      unpaidTotal += totals.perMember[idx];
    }
  });

  // จุดที่สอง: ส่วนนี้จะแสดงก็ต่อเมื่อกดปิด court แล้วเท่านั้น และยังมีคนค้างชำระ
  if (isClosed && unpaidCount > 0) {
    card.classList.remove("hidden");
    $("unpaidCount").textContent = unpaidCount;
    $("unpaidTotal").textContent = fmt(unpaidTotal);
  } else {
    card.classList.add("hidden");
  }

  updateSubRowPaymentButtons(unpaidCount);
}

// ปรับสถานะปุ่ม "ทวง" + "Mark all" ใน sub-row ตามจำนวนคนค้างจ่าย
function updateSubRowPaymentButtons(unpaidCount) {
  const btnRemind = $("btnRemindUnpaid");
  const btnMarkAll = $("btnMarkAllPaid");
  const remindLabel = $("btnRemindUnpaidLabel");
  if (!btnRemind || !btnMarkAll) return;

  const s = currentSession;
  const isClosed = s && s.status === "closed";
  const hasUnpaid = unpaidCount > 0;

  // ----- ปุ่ม "ทวง" -----
  const remindBase = "col-start-3 py-1.5 px-2 rounded-md text-[11px] font-semibold border flex items-center justify-center gap-1 transition-all";
  if (hasUnpaid) {
    if (isClosed) {
      // สีแดงเมื่อปิดคอร์ดแล้วยังมีคนค้างชำระ
      btnRemind.className = `${remindBase} bg-rose-500 hover:bg-rose-600 active:bg-rose-700 text-white border-rose-600 cursor-pointer shadow-sm`;
    } else {
      // สีเหลืองเวลาปกติ
      btnRemind.className = `${remindBase} bg-amber-50 dark:bg-amber-900/30 hover:bg-amber-100 dark:hover:bg-amber-800/40 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800/50 cursor-pointer`;
    }
    btnRemind.disabled = false;
    if (remindLabel) remindLabel.textContent = `ทวง (${unpaidCount})`;
  } else {
    btnRemind.className = `${remindBase} bg-slate-50 dark:bg-slate-900/30 text-slate-300 dark:text-slate-600 border-slate-100 dark:border-slate-800 opacity-60 cursor-not-allowed`;
    btnRemind.disabled = true;
    if (remindLabel) remindLabel.textContent = "ทวง";
  }

  // ----- ปุ่ม "Mark all" -----
  const markBase = "col-start-4 py-1.5 px-2 rounded-md text-[11px] font-semibold border flex items-center justify-center gap-1 transition-all";
  if (hasUnpaid) {
    btnMarkAll.className = `${markBase} bg-emerald-50 dark:bg-emerald-900/20 hover:bg-emerald-100 dark:hover:bg-emerald-900/30 text-emerald-700 dark:text-emerald-400 border-emerald-200 dark:border-emerald-800/50 cursor-pointer`;
    btnMarkAll.disabled = false;
  } else {
    btnMarkAll.className = `${markBase} bg-slate-50 dark:bg-slate-900/30 text-slate-300 dark:text-slate-600 border-slate-100 dark:border-slate-800 opacity-60 cursor-not-allowed`;
    btnMarkAll.disabled = true;
  }
}

// ---------- "ทวง" sub-row button ----------
// ไม่ส่งผ่านบอท LINE แล้ว (ประหยัดโควตา) → แชร์/คัดลอกข้อความทวงแทน ให้ผู้ใช้วางในแชตเอง
$("btnRemindUnpaid").addEventListener("click", () => {
  if ($("btnRemindUnpaid").disabled || !currentSessionId) return;
  $("btnCopyDueList")?.click();
});

// ส่งทวงเข้า LINE ผ่านบอท (server คำนวณยอด) — เก็บไว้ ยังไม่ได้ผูกกับปุ่มไหน
// ใช้ใหม่: เปลี่ยน listener ข้างบนให้เรียก remindUnpaidViaLine() แทน
let remindInFlight = false;
async function remindUnpaidViaLine() {
  if (remindInFlight || !currentSessionId) return;
  remindInFlight = true;
  try {
    const r = await fetch("/api/line-notify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: currentSessionId, type: "due" })
    });
    const data = await r.json().catch(() => ({}));
    if (data && data.skipped === "all paid") toast("ทุกคนจ่ายครบแล้ว 🎉");
    else if (data && data.skipped) toast("⚠️ บอทยังไม่เริ่มทำงาน — พิมพ์ startbadcount ก่อน", 3500);
    else if (data && data.ok) toast("📣 ส่งทวงเข้า LINE แล้ว ✓");
    else toast("ส่งไม่สำเร็จ ลองใหม่อีกครั้ง");
  } catch (e) {
    toast("ส่งไม่สำเร็จ — ตรวจการเชื่อมต่อ");
  } finally {
    remindInFlight = false;
  }
}

// ---------- "Mark all paid" sub-row button — confirm แล้วทำเครื่องหมายจ่ายแล้วให้ทุกคน (พร้อมเก็บยอด) ----------
$("btnMarkAllPaid").addEventListener("click", () => {
  if ($("btnMarkAllPaid").disabled) return;
  if (!currentSession) return;
  const members = currentSession.members || [];
  const unpaidNames = members.filter(m => !m.isPaid).map(m => m.name);
  if (unpaidNames.length === 0) return;

  const msg = `ยืนยันว่าทุกคนจ่ายเงินครบแล้ว?\n\nจะทำเครื่องหมาย ${unpaidNames.length} คนเป็น "จ่ายแล้ว":\n${unpaidNames.map(n => `• ${n}`).join("\n")}`;
  if (!confirm(msg)) return;

  // เฉพาะคนที่เห็นอยู่บนจอตอนกดยืนยัน (คนที่เพิ่ง join ระหว่างนั้นไม่ถูกติ๊กไปด้วย)
  const seen = new Set(members.map(m => m.id));
  // ยอดของแต่ละคน ณ ตอนที่เห็นบนจอ (เก็บเป็น paidCost) · คนที่จ่ายไปก่อนแล้วไม่ถูกเขียนทับ
  const bills = {};
  members.forEach(m => { if (!m.isPaid) bills[m.id] = billFor(m.id); });
  saveMembers(arr => arr.map(m => (seen.has(m.id) && !m.isPaid) ? { ...m, ...paidFields(true, m.id, bills[m.id]) } : m));
  toast(`✓ ทำเครื่องหมายจ่ายแล้ว ${unpaidNames.length} คน`);
});

// สร้างข้อความ "ปิด Court — รายชื่อค้างชำระ + ยอดเงิน" (คืน null ถ้าทุกคนจ่ายครบ)
function buildDueListText() {
  if (!currentSession || !currentSessionId) return null;
  const s = currentSession;
  const members = s.members || [];
  const totals = calcTotals();

  const unpaid = [];
  members.forEach((m, idx) => {
    if (!m.isPaid) unpaid.push({ name: m.name, amount: totals.perMember[idx] });
  });
  if (unpaid.length === 0) return null;

  const joinUrl = location.origin + location.pathname + `?openExternalBrowser=1#/join/${currentSessionId}`;
  const dateText = s.date ? formatDate(s.date) : "วันนี้";
  const courtInfo = formatCourtsForShare(s.courts);

  let text = `🔴 ปิด Court — ต้องชำระเงิน\n━━━━━━━━━━━━━━━\n\n`;
  text += `🏸 ตีแบดวันที่ ${dateText}\n`;
  if (courtInfo) text += `${courtInfo}\n`;
  text += `\nรายชื่อที่ยังค้างชำระ (${unpaid.length} คน):\n`;
  unpaid.forEach((u, idx) => {
    text += `${idx + 1}. ${u.name} : ${fmt(u.amount)} ฿\n`;
  });
  text += `\n💰 คลิกลิงก์เพื่อชำระเงิน :\n${joinUrl}`;
  return text;
}

$("btnCopyDueList").addEventListener("click", async () => {
  const text = buildDueListText();
  if (!text) {
    toast("ทุกคนจ่ายครบแล้ว 🎉");
    return;
  }

  const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);

  if (isMobile && navigator.share) {
    try {
      await navigator.share({ text });
      toast("แชร์ข้อความทวงเงินสำเร็จ ✓");
    } catch (err) {
      if (err.name !== "AbortError") toast("แชร์ไม่สำเร็จ");
    }
  } else {
    navigator.clipboard.writeText(text).then(() => {
      toast("📋 คัดลอกข้อความทวงเงินแล้ว (สามารถนำไปวางในไลน์ได้เลย)");
    }).catch(() => {
      toast("ไม่สามารถคัดลอกได้");
    });
  }
});

function renderMembers() {
  const list = $("membersList");
  const members = currentSession.members || [];
  // แสดงเป็น "ยังไม่จ่าย/ทั้งหมด" — เช่น 8/11
  // - ยังไม่มีสมาชิก หรือยังไม่มีใครจ่าย → ตัวเลขเดียว
  // - มีคนจ่ายบางส่วน → "unpaid/total"
  // - ทุกคนจ่ายครบ → แสดงตัวเลขเต็ม + " All Paid" ข้าง parens
  const unpaidCount = members.filter(m => !m.isPaid).length;
  const anyPaid = members.some(m => m.isPaid);
  let memberCountText;
  let statusText = "";
  if (members.length === 0) {
    memberCountText = "0";
  } else if (unpaidCount === 0) {
    memberCountText = String(members.length);
    statusText = "All Paid ✓";
  } else if (anyPaid) {
    memberCountText = `${unpaidCount}/${members.length}`;
  } else {
    memberCountText = String(members.length);
  }
  $("memberCount").textContent = memberCountText;
  const memberStatusEl = $("memberStatus");
  if (memberStatusEl) memberStatusEl.textContent = statusText;

  if (members.length === 0) {
    list.innerHTML = `<p class="text-slate-400 text-center py-6 text-sm">ยังไม่มีสมาชิก เพิ่มคนแรกได้เลย</p>`;
    return;
  }

  const totals = calcTotals();
  const matches = currentSession.matches || [];
  
  // Pre-calculate stats
  const pStats = {};
  members.forEach(m => { pStats[m.id] = { games: 0, lastPartners: null }; });
  
  matches.forEach(match => {
    const pIds = match.players || [match.a1, match.a2, match.b1, match.b2].filter(Boolean);
    pIds.forEach(id => {
      if (pStats[id]) {
        pStats[id].games++;
        pStats[id].lastPartners = pIds.filter(pid => pid !== id);
      }
    });
  });

  list.innerHTML = members.map((m, idx) => {
    const matchShuttles = totals.matchShuttlesMap ? totals.matchShuttlesMap[m.id] || 0 : 0;
    const displayShuttles = (m.shuttlesUsed || 0) + matchShuttles;
    const isPaid = !!m.isPaid;
    const isPaused = !!m.isPaused;
    const hasLeft = !!m.hasLeft;
    const priceColor = isPaid ? "text-emerald-500" : "text-rose-500";
    
    const leadingButton = isPaused ? `
      <button data-act="toggle-pause-row" data-idx="${idx}" class="w-6 h-6 shrink-0 flex items-center justify-center text-base hover:scale-110 active:scale-95 transition-transform" title="ยกเลิกการพักคิว (กลับเข้าคิวจัดเกม)">
        ⏸️
      </button>
    ` : `
      <button data-act="toggle-paid" data-idx="${idx}" class="w-6 h-6 shrink-0 rounded-md border flex items-center justify-center transition-colors ${isPaid ? 'bg-emerald-500 border-emerald-500 text-white' : 'bg-white border-slate-300 dark:border-slate-600 text-transparent hover:border-emerald-400'}" title="ทำเครื่องหมายว่าจ่ายแล้ว">
        <svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4" viewBox="0 0 20 20" fill="currentColor">
          <path fill-rule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clip-rule="evenodd" />
        </svg>
      </button>
    `;

    return `
    <div class="py-2.5 sm:py-3 flex items-center gap-1 sm:gap-3 border-b border-slate-100 dark:border-slate-800 last:border-0">
      ${leadingButton}
      
      <div class="flex-1 min-w-0 flex items-center justify-between gap-2 sm:gap-3 rounded-xl transition-all ${isPaused ? 'bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/40 px-2 py-1.5' : ''}">
        <div class="flex-1 min-w-0 flex items-center justify-between gap-1 sm:gap-2">
          <div class="min-w-0 flex-1 flex flex-col gap-0.5 sm:gap-1">
            <div class="flex items-center gap-1.5 min-w-0">
              <button data-act="edit-player" data-idx="${idx}" class="font-bold truncate text-left hover:text-emerald-600 transition-colors ${isPaid ? 'text-slate-400 dark:text-slate-500 line-through' : (hasLeft ? 'text-slate-500 dark:text-slate-400' : 'text-slate-800 dark:text-slate-100')}" title="${pStats[m.id].games > 0 ? `ตี ${pStats[m.id].games} เกม • ล่าสุด: ${pStats[m.id].lastPartners.map(pid => members.find(x => x.id === pid)?.name || '?').join(', ')}` : 'ยังไม่ได้ลงสนาม'} - คลิกเพื่อตั้งค่าระดับมือ/Buddy">
                ${escapeHtml(m.name)}
              </button>
              ${m.skill ? `<span class="text-[9px] px-1.5 py-0.5 bg-indigo-100 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-400 font-extrabold rounded shrink-0">${m.skill}</span>` : ''}
            </div>
            
            <div class="flex flex-wrap items-center gap-1">
              ${pStats[m.id].games > 0
                ? `<span class="text-[10px] sm:text-[11px] text-slate-400 font-semibold">${pStats[m.id].games} เกม</span>`
                : `<span class="text-[10px] sm:text-[11px] text-slate-300 font-semibold">ยังไม่เล่น</span>`
              }
              ${hasLeft ? `<span class="text-[9px] px-1.5 py-0.5 bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300 font-extrabold rounded shrink-0" title="เลิกเล่นแล้ว / กลับก่อน (ยังคำนวณค่าใช้จ่ายตามปกติ)">🏠 กลับก่อน</span>` : ''}
              ${(() => {
                const buddy = m.buddyId 
                  ? members.find(x => x.id === m.buddyId) 
                  : members.find(x => x.buddyId === m.id);
                if (buddy) {
                  return `<span class="text-[9px] px-1.5 py-0.5 bg-emerald-100 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400 font-extrabold rounded shrink-0">🤝 ${escapeHtml(buddy.name)}</span>`;
                }
                return "";
              })()}
              ${m.excludeAllShuttles ? `<span class="text-[9px] px-1.5 py-0.5 bg-sky-100 dark:bg-sky-950/40 text-sky-700 dark:text-sky-400 font-extrabold rounded shrink-0">ฟรีค่าลูก</span>` : ''}
              ${(!m.excludeAllShuttles && m.shuttlesExcluded > 0) ? `<span class="text-[9px] px-1.5 py-0.5 bg-sky-50 dark:bg-sky-950/20 text-sky-600 dark:text-sky-400 font-extrabold rounded shrink-0">เว้น ${m.shuttlesExcluded} ลูก</span>` : ''}
              ${(m.manualFee !== undefined && m.manualFee !== null && m.manualFee !== "" && !isNaN(m.manualFee)) ? `<span class="text-[9px] px-1.5 py-0.5 bg-amber-100 dark:bg-amber-950/30 text-amber-700 dark:text-amber-400 font-extrabold rounded shrink-0" title="กำหนดราคาคงที่เองโดยผู้ดูแล: ${m.manualFee} ฿">✍️ ${m.manualFee} ฿</span>` : ''}
            </div>
          </div>
          
          <div class="flex items-center justify-end gap-1.5 sm:gap-2 shrink-0">
            <div class="flex items-center gap-0.5">
              ${(m.slipImage || m.slipQR || m.hasReceipt) ? `
                <button data-act="view-slip" data-idx="${idx}" class="text-emerald-500 hover:text-emerald-600 hover:scale-110 active:scale-95 transition-transform p-0.5" title="ดูสลิป">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" class="w-5 h-5 sm:w-6 sm:h-6">
                    <path d="M6 3h12a1 1 0 0 1 1 1v16l-2.2-1.3-2.3 1.3-2.3-1.3-2.3 1.3L7.2 18.7 5 20V4a1 1 0 0 1 1-1Z"/>
                    <path d="M9 8h6M9 11.5h6M9 15h3.5"/>
                  </svg>
                </button>
              ` : ''}
              ${(m.slipQR && findDuplicateSlipOwner(m.slipQR, m.id)) ? `<span class="text-[9px] px-1 py-0.5 rounded bg-rose-100 dark:bg-rose-950/60 text-rose-600 dark:text-rose-400 font-extrabold shrink-0" title="สลิป QR ซ้ำกับสมาชิกคนอื่นในทีมนี้">⚠️ซ้ำ</span>` : ''}
              ${!isPaid ? `
                <button data-act="show-dyn-qr" data-idx="${idx}" class="text-amber-500 hover:text-amber-600 hover:scale-110 active:scale-95 transition-transform p-0.5" title="สแกน QR / จ่ายเงิน">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" class="w-5 h-5 sm:w-6 sm:h-6">
                    <rect x="3.5" y="3.5" width="6.5" height="6.5" rx="1.5"/>
                    <rect x="3.5" y="14" width="6.5" height="6.5" rx="1.5"/>
                    <rect x="14" y="3.5" width="6.5" height="6.5" rx="1.5"/>
                    <path fill="currentColor" stroke="none" d="M14 14h2.5v2.5H14zM18 18h2.5v2.5H18zM18 14h2.5v2.5H18zM14 18h2.5v2.5H14z"/>
                  </svg>
                </button>
              ` : ''}
            </div>
            <button type="button" data-act="bill-detail" data-idx="${idx}" class="font-extrabold text-xs sm:text-base ${priceColor} whitespace-nowrap text-right min-w-[52px] sm:min-w-[72px] underline decoration-dotted underline-offset-4" title="ดูที่มาของยอด">${fmt(totals.perMember[idx])} ฿</button>
          </div>
        </div>

        <div class="flex items-center gap-0.5 sm:gap-1 bg-slate-100 dark:bg-slate-800 rounded-lg p-0.5 sm:p-1 shrink-0 ${isPaused ? 'opacity-90' : ''}">
          <button data-act="dec" data-idx="${idx}" class="w-6 h-6 sm:w-8 sm:h-8 rounded bg-white dark:bg-slate-800 hover:bg-slate-200 flex items-center justify-center font-bold text-slate-600 dark:text-slate-400 text-xs sm:text-base">−</button>
          <div class="w-6 sm:w-10 text-center font-semibold text-xs sm:text-sm" title="ลูกในเกม: ${matchShuttles}, ลูกเบิกเอง: ${m.shuttlesUsed || 0}">${displayShuttles}</div>
          <button data-act="inc" data-idx="${idx}" class="w-6 h-6 sm:w-8 sm:h-8 rounded bg-white dark:bg-slate-800 hover:bg-slate-200 flex items-center justify-center font-bold text-slate-600 dark:text-slate-400 text-xs sm:text-base">+</button>
        </div>
      </div>
      
      <button data-act="del" data-idx="${idx}" class="text-slate-300 hover:text-red-500 pl-1 pr-2 text-xl shrink-0 leading-none">×</button>
    </div>
    `
  }).join("");

  // Wire up +/- and delete
  list.querySelectorAll("button[data-act]").forEach(btn => {
    btn.addEventListener("click", () => {
      const act = btn.dataset.act;
      const idx = parseInt(btn.dataset.idx, 10);

      // view-slip = action ที่ไม่ได้ modify data → เปิด modal แล้ว return
      if (act === "view-slip") {
        const m = (currentSession.members || [])[idx];
        if (m && (m.slipImage || m.slipQR || m.hasReceipt)) {
          openSlipViewer(m.id, m.name, m.slipImage, m.slipQR, m.slipQRAmount);
        }
        return;
      }

      // show-dyn-qr = แสดง Dynamic QR (PromptPay ล็อกยอด) สำหรับสมาชิกคนนั้น
      if (act === "show-dyn-qr") {
        openPaymentModal(idx);
        return;
      }

      // bill-detail = แตะยอด → ดูที่มาของยอด (อ่านอย่างเดียว)
      if (act === "bill-detail") { openBillDetail(idx); return; }

      // edit-player = แสดงตั้งค่าผู้เล่น
      if (act === "edit-player") {
        openPlayerSettingsModal(idx, true);
        return;
      }

      // toggle-pause-row = ยกเลิกสถานะ pause
      if (act === "toggle-pause-row") {
        const target = (currentSession.members || [])[idx];
        if (!target) return;
        saveMembers(arr => arr.map(m => m.id === target.id ? { ...m, isPaused: false } : m));
        toast(`พาคุณ ${target.name} กลับเข้าคิวเรียบร้อย 🏸`);
        return;
      }

      // อ้างสมาชิกด้วย id (ลำดับในเครื่องอาจไม่ตรงกับ server ถ้าข้อมูลค้าง)
      const target = (currentSession.members || [])[idx];
      if (!target) return;
      const id = target.id;
      const patchOne = (fn) => saveMembers(arr => arr.map(m => m.id === id ? { ...m, ...fn(m) } : m));

      if (act === "inc") {
        if (!confirm(`ยืนยันการเพิ่มจำนวนลูกเบิกส่วนตัวของ "${target.name}" อีก 1 ลูก?`)) return;
        patchOne(m => ({ shuttlesUsed: (m.shuttlesUsed || 0) + 1 }));
      }
      else if (act === "dec") {
        if ((target.shuttlesUsed || 0) === 0) {
          toast("จำนวนลูกเบิกส่วนตัวเป็น 0 อยู่แล้ว ไม่สามารถลดลงอีกได้");
          return;
        }
        if (!confirm(`ยืนยันการลดจำนวนลูกเบิกส่วนตัวของ "${target.name}" ลง 1 ลูก?`)) return;
        patchOne(m => ({ shuttlesUsed: Math.max(0, (m.shuttlesUsed || 0) - 1) }));
      }
      else if (act === "toggle-paid") {
        // ตั้งค่าตามที่เห็นบนจอ (ไม่ใช่สลับ) — กดพร้อมกัน 2 เครื่องจะได้ไม่หักล้างกัน
        const paid = !target.isPaid;
        patchOne(() => paidFields(paid, id));
      }
      else if (act === "del") {
        if (!confirm(`ลบ "${target.name}" ออกจากทีม?`)) return;
        saveMembers(arr => arr.filter(m => m.id !== id));
        // ลบ receipt subcollection doc (best-effort)
        if (id && currentSessionId) deleteReceipt(currentSessionId, id);
      }
    });
  });

  // 🔤 Auto-fit ชื่อสมาชิก: ชื่อที่พอดีอยู่แล้วใช้ขนาด default, ชื่อที่ล้นบรรทัดค่อยย่อ font อัตโนมัติ (ไม่กระทบ layout)
  requestAnimationFrame(() => fitMemberNameFonts(list));
}

function fitMemberNameFonts(container) {
  const root = container || $("membersList");
  if (!root) return;
  const buttons = root.querySelectorAll('button[data-act="edit-player"]');
  if (!buttons.length) return;
  buttons.forEach(btn => {
    btn.style.removeProperty("font-size");
    const avail = btn.clientWidth;
    if (!avail || btn.scrollWidth <= avail) return;
    const basePx = parseFloat(getComputedStyle(btn).fontSize) || 15;
    let px = Math.max(8.5, Math.floor((basePx * ((avail - 1) / btn.scrollWidth)) * 10) / 10);
    btn.style.setProperty("font-size", `${px}px`, "important");
    for (let step = 0; step < 16 && btn.scrollWidth > btn.clientWidth && px > 8.5; step++) {
      px = Math.max(8.5, Math.round((px - 0.5) * 10) / 10);
      btn.style.setProperty("font-size", `${px}px`, "important");
    }
  });
}

if (document.fonts && document.fonts.ready) {
  document.fonts.ready.then(() => requestAnimationFrame(() => fitMemberNameFonts()));
}

let __fitNamesResizeTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(__fitNamesResizeTimer);
  __fitNamesResizeTimer = setTimeout(() => fitMemberNameFonts(), 150);
});

// 🚀 Memoize cache — เก็บผล calcTotals ถ้าข้อมูลไม่เปลี่ยน
let __calcTotalsCache = { key: null, result: null };

function __makeTotalsKey(s) {
  if (!s) return "";
  // สร้าง fingerprint แบบเร็ว (ไม่ใช้ JSON.stringify เพราะช้า)
  const mems = s.members || [];
  const mKey = mems.map(m => `${m.id}|${m.shuttlesUsed || 0}|${m.isPaid ? 1 : 0}|${m.excludeAllShuttles ? 1 : 0}|${m.shuttlesExcluded || 0}|${m.manualFee || ""}`).join(";");
  const matchKey = (s.matches || []).map(m => {
    const pIds = m.players || [m.a1, m.a2, m.b1, m.b2].filter(Boolean);
    return `${m.id}:${m.shuttleNumbers || ""}:${(m.exemptPlayers || []).join("-")}:${pIds.join("-")}`;
  }).join(",");
  // simpleShuttleCount ต้องอยู่ใน key — โหมดนับลูกเปลี่ยนวิธีอ่าน shuttleNumbers (เดิมไม่มี → สลับโหมดแล้วราคาค้าง, 2026-11-16)
  return `${s.simpleShuttleCount ? 1 : 0}|${s.courtFee}|${s.courtFeeType}|${s.shuttlePrice}|${s.otherCost}|${s.otherCostType}|${mKey}|${matchKey}`;
}

function calcTotals(sessionObj) {
  const s = sessionObj || currentSession;
  if (!s) return { totalShuttles: 0, totalShuttleCost: 0, totalCourtCost: 0, totalOtherCost: 0, totalAll: 0, perMember: [], matchShuttlesMap: {} };

  // 🚀 Memoize: ถ้าข้อมูลไม่เปลี่ยน → คืน cache ทันที (ไม่คำนวณซ้ำ)
  const key = __makeTotalsKey(s);
  if (key === __calcTotalsCache.key && __calcTotalsCache.result) {
    return __calcTotalsCache.result;
  }

  const members = s.members || [];
  const matches = s.matches || [];
  const N = members.length;
  const courtFee = +s.courtFee || 0;
  const courtFeeType = s.courtFeeType || "perPerson";
  const shuttlePrice = +s.shuttlePrice || 0;
  const otherCost = +s.otherCost || 0;
  const otherCostType = s.otherCostType || "perPerson";

  const manualShuttles = members.reduce((sum, m) => sum + (m.shuttlesUsed || 0), 0);
  
  let matchShuttlesTotal = 0;
  const matchShuttlesMap = {};
  
  matches.forEach(match => {
    const pIds = match.players || [match.a1, match.a2, match.b1, match.b2].filter(Boolean);
    if (pIds.length === 0) return;
    
    const count = parseShuttleCount(match.shuttleNumbers, s);
    matchShuttlesTotal += count;

    // ฟรีค่าลูกในเกมนี้ (v3.31.1): ลดเฉพาะคนที่ได้สิทธิ์ (ไม่เสียค่าลูกเกมนี้) — คนอื่นจ่ายเท่าเดิม ไม่หารส่วนนั้นเพิ่ม
    const exemptPlayers = match.exemptPlayers || [];
    pIds.forEach(id => {
      if (!exemptPlayers.includes(id)) {
        matchShuttlesMap[id] = (matchShuttlesMap[id] || 0) + count;
      }
    });
  });

  const totalShuttles = manualShuttles + matchShuttlesTotal;

  const totalCourtCost = courtFeeType === "total" ? courtFee : courtFee * N;
  const courtPer = N > 0 ? (courtFeeType === "total" ? courtFee / N : courtFee) : 0;
  
  const totalOtherCost = otherCostType === "total" ? otherCost : otherCost * N;
  const otherPer = N > 0 ? (otherCostType === "total" ? otherCost / N : otherCost) : 0;

  let totalShuttleCost = 0;
  const perMember = members.map(m => {
    // ✍️ Manual Override: ถ้ากำหนดราคาเองโดยผู้ดูแลระบบ ให้ใช้ราคานั้นโดยไม่สนการคำนวณใดๆ
    if (m.manualFee !== undefined && m.manualFee !== null && m.manualFee !== "" && !isNaN(m.manualFee)) {
      return +m.manualFee;
    }

    const individualShuttles = (m.shuttlesUsed || 0) + (matchShuttlesMap[m.id] || 0);
    
    // คำนวณจำนวนลูกที่จะคิดเงิน โดยลบส่วนที่ยกเว้นออก
    let payableShuttles = individualShuttles;
    if (m.excludeAllShuttles) {
      payableShuttles = 0;
    } else if (m.shuttlesExcluded && m.shuttlesExcluded > 0) {
      payableShuttles = Math.max(0, individualShuttles - m.shuttlesExcluded);
    }
    
    totalShuttleCost += payableShuttles * shuttlePrice;
    return courtPer + otherPer + (payableShuttles * shuttlePrice);
  });
  
  // ยอดรวมทั้งหมดของเซสชัน = ผลรวมยอดของสมาชิกทุกคน
  const totalAll = perMember.reduce((sum, cost) => sum + cost, 0);

  const result = { totalShuttles, totalShuttleCost, totalCourtCost, totalOtherCost, totalAll, perMember, matchShuttlesMap };
  __calcTotalsCache = { key, result };
  return result;
}

// ============================================================
// BILL BREAKDOWN — แตะยอดในรายชื่อ → ดูว่ายอดมาจากไหน (v3.31.0, อ่านอย่างเดียว ไม่แก้ข้อมูล)
// คิดแบบเดียวกับ calcTotals ทุกขั้น — tests สุ่ม 600 ทีมเทียบยอดกับ calcTotals ทุกคน
// ============================================================
function billBreakdown(s, memberId) {
  const members = s?.members || [];
  const m = members.find(x => x.id === memberId);
  if (!m) return null;
  const N = members.length;
  const courtFee = +s.courtFee || 0;
  const courtFeeType = s.courtFeeType || "perPerson";
  const otherCost = +s.otherCost || 0;
  const otherCostType = s.otherCostType || "perPerson";
  const shuttlePrice = +s.shuttlePrice || 0;
  const court = N > 0 ? (courtFeeType === "total" ? courtFee / N : courtFee) : 0;
  const other = N > 0 ? (otherCostType === "total" ? otherCost / N : otherCost) : 0;

  const games = [];
  let matchShuttles = 0;
  (s.matches || []).forEach((match, i) => {
    const pIds = match.players || [match.a1, match.a2, match.b1, match.b2].filter(Boolean);
    const times = pIds.filter(id => id === m.id).length;
    if (times === 0) return;
    const count = parseShuttleCount(match.shuttleNumbers, s);
    const isExempt = (match.exemptPlayers || []).includes(m.id);   // ฟรีค่าลูกเกมนี้ = ไม่เสียค่าลูกเกมนี้ (คนอื่นจ่ายปกติ)
    const per = isExempt ? 0 : count;
    for (let k = 0; k < times; k++) matchShuttles = matchShuttles + per;
    games.push({ no: i + 1, count, shuttles: per * times, exempt: isExempt });
  });

  const personal = m.shuttlesUsed || 0;
  const individual = personal + matchShuttles;
  let payable = individual;
  if (m.excludeAllShuttles) payable = 0;
  else if (m.shuttlesExcluded && m.shuttlesExcluded > 0) payable = Math.max(0, individual - m.shuttlesExcluded);
  const shuttleCost = payable * shuttlePrice;
  const manual = m.manualFee !== undefined && m.manualFee !== null && m.manualFee !== "" && !isNaN(m.manualFee);
  return {
    name: m.name || "?", manual, manualFee: manual ? +m.manualFee : null,
    total: manual ? +m.manualFee : court + other + shuttleCost,
    court, courtSplit: courtFeeType === "total" ? N : null,
    other, otherSplit: otherCostType === "total" ? N : null,
    shuttlePrice, games, personal, individual, payable,
    excluded: individual - payable, excludeAll: !!m.excludeAllShuttles, shuttleCost,
  };
}

function billDetailHtml(b) {
  if (!b) return "";
  const n = (x) => String(Math.round(x * 100) / 100);   // จำนวนลูก (ลูกเบิกเอง/เว้นค่าลูกอาจเป็นเศษได้)
  const baht = (x) => `${fmt(x)} ฿`;
  const row = (label, value, cls = "") =>
    `<div class="flex justify-between items-baseline gap-3 py-1.5 border-b border-slate-100 dark:border-slate-700/60 ${cls}"><span class="min-w-0">${label}</span><span class="font-bold tabular-nums whitespace-nowrap">${value}</span></div>`;
  const totalRow = `<div class="flex justify-between items-baseline gap-3 pt-3 mt-1 text-base font-extrabold text-slate-800 dark:text-slate-100"><span>รวมที่ต้องจ่าย</span><span class="tabular-nums whitespace-nowrap">${baht(b.total)}</span></div>`;
  let html = `<div class="text-base font-extrabold text-slate-800 dark:text-slate-100 mb-2 truncate">${escapeHtml(b.name)}</div>`;
  if (b.manual) {
    return html + `<div class="text-xs text-amber-600 dark:text-amber-400 py-2">✍️ แอดมินตั้งราคาเอง ${baht(b.manualFee)} — ไม่ได้คิดจากค่าสนาม/ค่าลูก</div>` + totalRow;
  }
  html += row(`🏟️ ค่าสนาม${b.courtSplit ? ` <span class="text-xs text-slate-400">(หาร ${b.courtSplit} คน)</span>` : ""}`, baht(b.court));
  if (b.other) html += row(`🧾 ค่าใช้จ่ายอื่นๆ${b.otherSplit ? ` <span class="text-xs text-slate-400">(หาร ${b.otherSplit} คน)</span>` : ""}`, baht(b.other));
  html += `<div class="pt-3 pb-1 text-xs font-bold text-slate-400">🏸 ค่าลูก (ลูกละ ${baht(b.shuttlePrice)})</div>`;
  if (b.games.length === 0 && !b.personal) html += `<div class="py-1.5 text-xs text-slate-400">ยังไม่ได้ลงเล่นเกมไหน</div>`;
  b.games.forEach(g => {
    html += g.exempt
      ? row(`เกมที่ ${g.no} <span class="text-xs text-sky-500">· ฟรีค่าลูก</span>`, "0 ลูก")
      : row(`เกมที่ ${g.no}`, `${n(g.shuttles)} ลูก · ${baht(g.shuttles * b.shuttlePrice)}`);
  });
  if (b.personal) html += row("ลูกเบิกเอง", `${n(b.personal)} ลูก · ${baht(b.personal * b.shuttlePrice)}`);
  if (b.excluded > 0) {
    html += row(b.excludeAll ? `<span class="text-sky-500">ฟรีค่าลูกทั้งหมด</span>` : `<span class="text-sky-500">เว้นค่าลูก</span>`,
      `−${n(b.excluded)} ลูก · −${baht(b.excluded * b.shuttlePrice)}`);
  }
  return html + totalRow;
}

function openBillDetail(idx) {
  const m = (currentSession?.members || [])[idx];
  if (!m) return;
  $("billDetailBody").innerHTML = billDetailHtml(billBreakdown(currentSession, m.id));
  $("billDetailModal").classList.remove("hidden");
}
$("btnCloseBillDetail")?.addEventListener("click", () => $("billDetailModal").classList.add("hidden"));
$("billDetailModal")?.addEventListener("click", e => { if (e.target.id === "billDetailModal") $("billDetailModal").classList.add("hidden"); });

function renderSummary() {
  const t = calcTotals();
  const s = currentSession;
  $("sumCourt").textContent = fmt(t.totalCourtCost) + " ฿";
  $("sumShuttle").textContent = fmt(t.totalShuttleCost) + " ฿";
  $("sumShuttleQty").textContent = t.totalShuttles;
  $("sumOther").textContent = fmt(t.totalOtherCost) + " ฿";
  $("sumTotal").textContent = fmt(t.totalAll) + " ฿";
}

// ============================================================
// AUDIT — ตรวจความผิดปกติของ "ก๊วนเดียว" (แสดงใน Audit Log + เตือนตอนกดปิด Court)
// อ่านอย่างเดียว ไม่แก้ข้อมูลใดๆ · level "warn" = น่าจะผิด, "info" = ข้อมูลให้ดูเฉยๆ
// close:true = เรื่องที่เด้งถามตอนกดปิด Court (เลือกเฉพาะที่มั่นใจว่าผิด กันเตือนพร่ำเพรื่อ)
// "เกมยังไม่จบ" นับเฉพาะก๊วนที่ยังเปิดอยู่และเคยกด Done อย่างน้อย 1 เกม
//   → ก๊วนเก่า/ก๊วนที่ไม่ได้ใช้ปุ่ม Done จะไม่โดนฟ้องมั่ว
// ============================================================
const AUDIT_MANY_SHUTTLES = 5;      // เกมเดียวใช้ลูกตั้งแต่กี่ลูกถึงน่าสงสัย (มักพิมพ์ผิด)
const AUDIT_PAID_TOLERANCE = 0.5;   // ยอดต่างกี่บาทถึงถือว่า "เปลี่ยนหลังจ่าย"

// ตั้งราคาเอง (ข้ามการคำนวณปกติ) — เงื่อนไขเดียวกับที่ calcTotals ใช้
function hasManualFee(m) {
  return m.manualFee !== undefined && m.manualFee !== null && m.manualFee !== "" && !isNaN(m.manualFee);
}

// s = ก๊วน, totals = calcTotals(s), plainPerMember = ยอดรายคนถ้าไม่มี manualFee (หรือ null), stock = เอกสารสต็อก (หรือ null)
function auditSession(s, totals, plainPerMember = null, stock = null) {
  const members = s?.members || [];
  const matches = s?.matches || [];
  const nameOf = (m) => m?.name || "?";
  const memberName = {};
  members.forEach((m) => { memberName[m.id] = nameOf(m); });
  const playersOf = (m) => m.players || [m.a1, m.a2, m.b1, m.b2].filter(Boolean);
  const usesDone = s?.status !== "closed" && matches.some((m) => m.finished);
  const isLive = (m) => usesDone && !m.finished && playersOf(m).length > 0;

  const issues = [];
  const matchIssues = {};   // index เกม (0-based) → issues ที่แสดงเป็นป้ายในแถวนั้น
  const add = (level, text, close, game) => {
    const issue = { level, text, close, game: game || null };
    issues.push(issue);
    if (game) { if (!matchIssues[game - 1]) matchIssues[game - 1] = []; matchIssues[game - 1].push(issue); }
  };

  // ---- ต่อเกม ----
  const playedWithShuttles = new Set();
  const played = new Set();
  const liveGames = {};   // playerId → เลขเกมที่ยังไม่จบที่คนนี้อยู่
  const liveList = [];
  matches.forEach((m, i) => {
    const game = i + 1;
    const pIds = playersOf(m);
    if (pIds.length === 0) { add("warn", "ไม่มีผู้เล่น (เกมนี้ไม่ถูกคิดเงิน)", true, game); return; }
    const count = parseShuttleCount(m.shuttleNumbers, s);
    pIds.forEach((id) => { played.add(id); if (count > 0) playedWithShuttles.add(id); });
    if (pIds.length !== 2 && pIds.length !== 4) add("warn", `ผู้เล่น ${pIds.length} คน (ปกติ 2 หรือ 4)`, true, game);
    if (count === 0 && !isLive(m)) add("warn", "ไม่ได้ใส่ลูก (เกมนี้ไม่ถูกคิดค่าลูก)", true, game);
    if (count >= AUDIT_MANY_SHUTTLES) add("warn", `ใช้ลูก ${count} ลูกในเกมเดียว (ตรวจว่าพิมพ์ผิดไหม)`, true, game);
    if (isLive(m)) {
      liveList.push(game);
      new Set(pIds).forEach((id) => { if (!liveGames[id]) liveGames[id] = []; liveGames[id].push(game); });
    }
  });

  // ---- เกมที่ยังไม่ได้กด Done ----
  if (liveList.length) add("warn", `ยังมี ${liveList.length} เกมที่ไม่ได้กด Done (เกมที่ ${liveList.join(", ")})`, true);
  Object.entries(liveGames).forEach(([id, list]) => {
    if (list.length > 1) add("warn", `${memberName[id] || "?"} อยู่ในหลายเกมที่ยังไม่จบ (เกมที่ ${list.join(", ")}) — ถ้าตั้งใจจัดคิวล่วงหน้า ข้ามได้`, false);
  });
  members.forEach((m) => {
    const list = m.isPaid ? liveGames[m.id] : null;
    if (list && list.length) add("warn", `${nameOf(m)} ติ๊กจ่ายแล้ว แต่ยังอยู่ในเกมที่ ${list.join(", ")} ที่ยังไม่จบ`, true);
  });

  // ---- ติ๊กจ่ายไว้แล้ว แต่ยอดเปลี่ยนทีหลัง (ต้องมี paidCost ที่เก็บตอนติ๊ก — ก๊วนเก่าที่ไม่มีจะข้าม) ----
  members.forEach((m, idx) => {
    if (!m.isPaid || typeof m.paidCost !== "number" || !Number.isFinite(m.paidCost)) return;
    const cost = totals?.perMember?.[idx];
    if (typeof cost !== "number" || !Number.isFinite(cost)) return;
    const diff = cost - m.paidCost;
    if (Math.abs(diff) < AUDIT_PAID_TOLERANCE) return;
    add("warn", `${nameOf(m)} จ่ายไป ${fmt(m.paidCost)} ฿ แต่ยอดตอนนี้ ${fmt(cost)} ฿ → ${diff > 0 ? "ต้องเก็บเพิ่ม" : "จ่ายเกิน"} ${fmt(Math.abs(diff))} ฿`, true);
  });

  // ---- ข้อมูลให้ดูเฉยๆ (ไม่เด้งตอนปิด Court) ----
  members.forEach((m, idx) => {
    if (!hasManualFee(m)) return;
    const plain = plainPerMember?.[idx];
    add("info", `${nameOf(m)} ตั้งราคาเอง ${fmt(m.manualFee)} ฿` + (typeof plain === "number" ? ` (ถ้าคำนวณปกติ = ${fmt(plain)} ฿)` : "") + " — แก้เกมแล้วยอดคนนี้ไม่ขยับ", false);
  });

  if (!s?.simpleShuttleCount) {
    const used = new Set();
    matches.forEach((m) => listShuttleNumbers(m.shuttleNumbers || "", s).forEach((n) => used.add(n)));
    if (used.size >= 2) {
      const nums = [...used];
      const lo = Math.min(...nums), hi = Math.max(...nums);
      const missing = [];
      for (let n = lo + 1; n < hi && missing.length < 60; n++) if (!used.has(n)) missing.push(n);
      if (missing.length) add("info", `ข้ามเบอร์ลูก ${formatShuttleNumbers(missing)} (ลูกหายจากบันทึก หรือเกมที่ใช้เบอร์นี้ถูกลบไป?)`, false);
    }
  }

  if (matches.some((m) => playersOf(m).length > 0)) {
    const idle = members.filter((m) => !played.has(m.id)).map(nameOf);
    if (idle.length) add("info", `ไม่ได้ลงเล่นสักเกม (แต่ยังถูกคิดค่าสนามตามปกติ): ${idle.join(", ")}`, false);
  }

  const matchMap = totals?.matchShuttlesMap || {};
  const noShuttleFee = members.filter((m) => {
    if (hasManualFee(m) || !playedWithShuttles.has(m.id)) return false;
    const individual = (m.shuttlesUsed || 0) + (matchMap[m.id] || 0);
    const payable = m.excludeAllShuttles ? 0 : (m.shuttlesExcluded > 0 ? Math.max(0, individual - m.shuttlesExcluded) : individual);
    return payable === 0;
  }).map(nameOf);
  if (noShuttleFee.length) add("info", `${noShuttleFee.join(", ")} เล่นแต่ไม่ต้องจ่ายค่าลูกเลย (ถูกยกเว้น)`, false);

  // ---- สรุป (ตัวเลขชุดเดียวกับที่ใช้คิดเงิน/หักสต็อก) ----
  const matchShuttles = matches.reduce((sum, m) => sum + (playersOf(m).length ? parseShuttleCount(m.shuttleNumbers, s) : 0), 0);
  const manualShuttles = members.reduce((sum, m) => sum + (m.shuttlesUsed || 0), 0);
  const stockOld = !!stock && (s?.date || "") < stock.fromDate;
  const stockUsed = !stock ? null : (stockOld ? 0 : Math.max(0, sessionShuttlesUsed(s) - (stock.baseline?.[s?.id] || 0)));
  const summary = {
    games: matches.filter((m) => playersOf(m).length > 0).length,
    matchShuttles,
    manualShuttles,
    totalShuttles: totals?.totalShuttles ?? matchShuttles + manualShuttles,
    shuttleCost: totals?.totalShuttleCost ?? 0,
    unfinished: liveList.length,
    stockUsed,
    stockOld,
    stockFrom: stock?.fromDate ?? null,
  };
  return { issues, matchIssues, summary };
}

function runAudit(s) {
  const totals = calcTotals(s);
  const members = s?.members || [];
  // "ถ้าไม่ตั้งราคาเอง จะเป็นเท่าไหร่" — คำนวณบนสำเนา (ไม่แตะข้อมูลจริง; cache ของ calcTotals อิงข้อมูลจึงไม่เพี้ยน)
  const plain = members.some(hasManualFee)
    ? calcTotals({ ...s, members: members.map((m) => ({ ...m, manualFee: undefined })) }).perMember
    : null;
  return auditSession(s, totals, plain, shuttleStock);
}

// ข้อความถามตอนกดปิด Court (null = ไม่มีเรื่องน่าสงสัย ปิดได้เลย) — เฉพาะเรื่องที่มั่นใจว่าผิด (close:true)
function closeCourtWarning(s) {
  const list = runAudit(s).issues.filter((i) => i.level === "warn" && i.close);
  if (list.length === 0) return null;
  const MAX = 8;
  const lines = list.slice(0, MAX).map((i) => `• ${i.game ? `เกมที่ ${i.game}: ` : ""}${i.text}`);
  const more = list.length > MAX ? `\n…และอีก ${list.length - MAX} เรื่อง (ดูใน 🔍 Audit Log)` : "";
  return `ตรวจพบ ${list.length} เรื่องที่ควรเช็กก่อนปิด Court:\n\n${lines.join("\n")}${more}\n\nปิด Court ต่อไหม?\n(กด ยกเลิก เพื่อกลับไปแก้ก่อน · ดูละเอียดที่ 🔍 Audit Log)`;
}

// ยอดที่ต้องจ่ายของสมาชิกคนนี้ "ตอนนี้" ปัดเป็นสตางค์ (null = หาไม่เจอ/คำนวณไม่ได้)
// เป็นแค่ข้อมูลประกอบ → พังเมื่อไหร่ต้องไม่ทำให้การบันทึกการจ่ายเงินล้ม จึงกลืน error แล้วคืน null
function billFor(memberId) {
  try {
    const idx = (currentSession?.members || []).findIndex((m) => m.id === memberId);
    if (idx < 0) return null;
    const cost = calcTotals().perMember[idx];
    return Number.isFinite(cost) ? Math.round(cost * 100) / 100 : null;
  } catch (e) {
    console.warn("[billFor] cannot compute", e);
    return null;
  }
}

// ฟิลด์ที่ต้องเขียนตอนติ๊ก/เลิกติ๊กจ่าย — ติ๊กแล้วเก็บยอด ณ ตอนนั้น (paidCost) ให้ Audit Log เทียบว่ายอดเปลี่ยนหลังจ่ายไหม
// ใช้ null แทน undefined เสมอ (Firestore ไม่รับ undefined) · ทุกทางที่ตั้งสถานะจ่ายต้องผ่านฟังก์ชันนี้
function paidFields(paid, memberId, bill) {
  if (!paid) return { isPaid: false, paidCost: null };
  const cost = bill === undefined ? billFor(memberId) : bill;
  return { isPaid: true, paidCost: Number.isFinite(cost) ? Math.round(cost * 100) / 100 : null };
}

function auditNoteHtml(i) {
  const warn = i.level === "warn";
  const cls = warn
    ? "bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-900/25 dark:text-amber-200 dark:border-amber-700/40"
    : "bg-slate-50 text-slate-600 border-slate-200 dark:bg-slate-900/40 dark:text-slate-300 dark:border-slate-700/40";
  return `<div class="flex gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] leading-relaxed ${cls}"><span class="shrink-0">${warn ? "⚠️" : "ℹ️"}</span><span>${escapeHtml(i.text)}</span></div>`;
}

function renderAuditFindings(audit) {
  const box = $("auditLogFindings");
  const sum = $("auditLogSummary");
  if (box) box.innerHTML = "";
  if (sum) sum.innerHTML = "";
  if (!audit) return;
  const warnCount = audit.issues.filter((i) => i.level === "warn").length;
  const sessionLevel = audit.issues.filter((i) => !i.game).sort((a, b) => (a.level === "warn" ? 0 : 1) - (b.level === "warn" ? 0 : 1));
  const sm = audit.summary;
  if (box) {
    const head = warnCount > 0
      ? `<div class="text-xs font-bold text-amber-600 dark:text-amber-300">⚠️ พบ ${warnCount} เรื่องที่ควรเช็ก (เรื่องของแต่ละเกมดูป้ายในตาราง)</div>`
      : (sm.games > 0 ? `<div class="text-xs font-bold text-emerald-600 dark:text-emerald-400">✅ ตรวจแล้ว ไม่พบเรื่องผิดปกติ</div>` : "");
    box.innerHTML = head + sessionLevel.map(auditNoteHtml).join("");
  }
  if (sum && (sm.games > 0 || sm.manualShuttles > 0)) {
    const stockLine = sm.stockUsed === null ? ""
      : (sm.stockOld
        ? `<div>📦 สต็อก: ก๊วนนี้เก่ากว่าช่วงที่นับสต็อก (ก่อน ${escapeHtml(sm.stockFrom || "")}) — ไม่ถูกหัก</div>`
        : `<div>📦 สต็อก: หักจากก๊วนนี้ ${sm.stockUsed} ลูก${sm.stockUsed < sm.totalShuttles ? ` (อีก ${sm.totalShuttles - sm.stockUsed} ลูกนับไว้แล้วตอนกด Update สต็อกครั้งล่าสุด)` : ""}</div>`);
    sum.innerHTML = `<div class="mt-3 rounded-xl border border-slate-200 dark:border-slate-700/50 bg-slate-50 dark:bg-slate-900/40 p-3 text-xs text-slate-600 dark:text-slate-300 space-y-1">
      <div class="font-bold text-slate-700 dark:text-slate-100">📊 สรุป</div>
      <div>🎮 ${sm.games} เกม · ลูกในเกม ${sm.matchShuttles} ลูก${sm.manualShuttles ? ` · ลูกเบิกรายคน ${sm.manualShuttles} ลูก` : ""}</div>
      <div>🏸 รวมที่ใช้คิดเงิน ${sm.totalShuttles} ลูก (ค่าลูกรวม ${fmt(sm.shuttleCost)} ฿)</div>
      ${stockLine}
    </div>`;
  }
}

function renderAuditLog() {
  const s = currentSession;
  const tbody = $("auditLogTableBody");
  if (!s || !tbody) return;

  const headerEl = $("lblAuditLogShuttleHeader");
  if (headerEl) {
    headerEl.textContent = s.simpleShuttleCount ? "🏸 จำนวนลูก" : "🏷️ เบอร์ลูก";
  }

  // ผลตรวจ — ถ้าตัวตรวจพังให้แสดงตารางเดิมต่อไป ห้ามทำให้หน้าต่างว่าง
  let audit = null;
  try { audit = runAudit(s); } catch (e) { console.warn("[Audit] check failed", e); }
  try { renderAuditFindings(audit); } catch (e) { console.warn("[Audit] render failed", e); }

  const matches = s.matches || [];
  if (matches.length === 0) {
    tbody.innerHTML = `<tr><td colspan="4" class="text-slate-400 text-center py-6 text-xs">ยังไม่มีประวัติการใช้ลูกในเกม</td></tr>`;
    return;
  }

  const membersMap = {};
  (s.members || []).forEach(m => membersMap[m.id] = m.name);

  tbody.innerHTML = matches.map((m, idx) => {
    // 1. Shuttles Used (🏷️ ลูกเบอร์ที่ใช้ หรือ จำนวนลูก)
    const shuttlesVal = m.shuttleNumbers
      ? (s.simpleShuttleCount ? `${escapeHtml(m.shuttleNumbers)} ลูก` : escapeHtml(m.shuttleNumbers).trim())
      : "—";
    
    // 2. Players (👥 ผู้เล่นในสนาม)
    const pIds = m.players || [m.a1, m.a2, m.b1, m.b2].filter(Boolean);
    const playerNames = pIds.map(pid => escapeHtml(membersMap[pid] || "?")).join(", ");
    
    // 3. Responsible Players (💰 ผู้รับผิดชอบ/บวกลูก)
    const exempts = m.exemptPlayers || [];
    let responsibleStr = "";
    
    if (exempts.length === 0 || exempts.length === pIds.length) {
      responsibleStr = `<span class="text-slate-400 font-semibold">ปกติ</span>`;
    } else {
      const nonExempts = pIds.filter(pid => !exempts.includes(pid));
      if (nonExempts.length > 0) {
        responsibleStr = `<span class="text-rose-500 font-extrabold">${nonExempts.map(pid => escapeHtml(membersMap[pid] || "?")).join(", ")}</span>`;
      } else {
        responsibleStr = `<span class="text-slate-400 font-semibold">ปกติ</span>`;
      }
    }

    // 4. ป้ายเตือนของเกมนี้ (จากตัวตรวจ)
    // ป้ายเตือนอยู่แถวเต็มความกว้างใต้เกมนั้น (ใส่ในคอลัมน์ผู้เล่นที่แคบแล้วแถวสูงอ่านยาก)
    const flags = audit?.matchIssues?.[idx] || [];
    const flagBg = flags.length ? "bg-amber-50/70 dark:bg-amber-900/10" : "";
    const flagRow = flags.length
      ? `<tr class="border-b border-slate-100 dark:border-slate-800/40 ${flagBg}"><td></td><td colspan="3" class="pb-2.5 pr-1"><div class="flex flex-wrap gap-1">${flags.map(i => `<span class="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200 text-[10px] font-bold leading-snug">⚠️ ${escapeHtml(i.text)}</span>`).join("")}</div></td></tr>`
      : "";

    return `
      <tr class="${flags.length ? "" : "border-b border-slate-100 dark:border-slate-800/40"} text-xs text-slate-700 dark:text-slate-300 ${flagBg}">
        <td class="py-2.5 pr-2 font-bold text-center text-slate-500">${idx + 1}</td>
        <td class="py-2.5 px-2 text-center font-black text-slate-900 dark:text-slate-100">${shuttlesVal}</td>
        <td class="py-2.5 px-2 font-medium leading-relaxed">${playerNames}</td>
        <td class="py-2.5 pl-2 font-semibold leading-relaxed">${responsibleStr}</td>
      </tr>${flagRow}
    `;
  }).join("");
}

// สลับคน 2 คนระหว่าง 2 เกม (v3.31.0) — pure function ใช้กับ saveMatches (แก้บนรายการล่าสุดจาก server)
// คนที่เข้ามาแทนอยู่ตำแหน่งเดิม (ทีมเดิม) · ลูก/สนาม/Done อยู่กับเกม · สิทธิ์ฟรีค่าลูกติดตัวคน
// ข้อมูลบน server ไม่ตรงกับที่เห็นแล้ว (คนย้าย/เกมถูกลบ/คนอยู่ในเกมนั้นอยู่แล้ว) → คืนรายการเดิม ไม่สลับ
function swapPlayersInMatches(arr, matchIdA, pidA, matchIdB, pidB) {
  if (matchIdA === matchIdB || pidA === pidB) return arr;
  const iA = arr.findIndex(m => m && m.id === matchIdA);
  const iB = arr.findIndex(m => m && m.id === matchIdB);
  if (iA < 0 || iB < 0) return arr;
  const playersOf = (m) => m.players || [m.a1, m.a2, m.b1, m.b2].filter(Boolean);
  const pa = playersOf(arr[iA]), pb = playersOf(arr[iB]);
  if (!pa.includes(pidA) || !pb.includes(pidB) || pa.includes(pidB) || pb.includes(pidA)) return arr;
  const exA = arr[iA].exemptPlayers || [], exB = arr[iB].exemptPlayers || [];
  const moveEx = (ex, out, inn, fromEx) => {
    const r = ex.filter(id => id !== out);
    if (fromEx.includes(inn)) r.push(inn);
    return r;
  };
  const next = [...arr];
  next[iA] = { ...arr[iA], players: pa.map(id => id === pidA ? pidB : id), exemptPlayers: moveEx(exA, pidA, pidB, exB) };
  next[iB] = { ...arr[iB], players: pb.map(id => id === pidB ? pidA : id), exemptPlayers: moveEx(exB, pidB, pidA, exA) };
  return next;
}
// สลับทีมในเกมเดียวกัน (v3.31.2): เกม 4 คน ตำแหน่ง 0-1 = ทีมแดง, 2-3 = ทีมฟ้า → สลับ 2 คนที่อยู่คนละทีม
// ลูก/สนาม/Done/ฟรีค่าลูก ไม่เปลี่ยน (ยังเล่นเกมเดิม) · ข้อมูลบน server ไม่ตรงแล้ว / ทีมเดียวกัน → คืนรายการเดิม
function swapTeamsInMatch(arr, matchId, pidA, pidB) {
  const i = arr.findIndex(m => m && m.id === matchId);
  if (i < 0) return arr;
  const m = arr[i];
  const p = m.players || [m.a1, m.a2, m.b1, m.b2].filter(Boolean);
  const ia = p.indexOf(pidA), ib = p.indexOf(pidB);
  if (p.length !== 4 || ia < 0 || ib < 0 || (ia < 2) === (ib < 2)) return arr;
  const players = [...p];
  players[ia] = pidB;
  players[ib] = pidA;
  const next = [...arr];
  next[i] = { ...m, players };
  return next;
}
let swapPick = null;   // { matchId, pid } — ชื่อที่แตะเลือกไว้รอสลับ (เฉพาะเครื่องนี้)

function renderMatches() {
  const list = $("matchesList");
  const matches = currentSession.matches || [];
  $("matchCount").textContent = matches.length;
  if (swapPick) {   // เกม/คนที่เลือกไว้หายไปแล้ว (อีกเครื่องแก้ หรือเปลี่ยนทีม) → ยกเลิกการเลือก
    const pm = matches.find(x => x.id === swapPick.matchId);
    if (!pm || !(pm.players || [pm.a1, pm.a2, pm.b1, pm.b2].filter(Boolean)).includes(swapPick.pid)) swapPick = null;
  }

  if (matches.length === 0) {
    list.innerHTML = `<p class="text-slate-400 text-center py-4 text-sm">ยังไม่มีเกม กดจัดเกมด้านล่าง</p>`;
    return;
  }

  const membersMap = {};
  (currentSession.members || []).forEach(m => membersMap[m.id] = m.name);
  const courtsMap = {};
  (currentSession.courts || []).forEach(c => courtsMap[c.id] = c);
  const courtList = (currentSession.courts || []).filter(c => c.number);

  list.innerHTML = matches.map((m, idx) => {
    const finished = !!m.finished;
    // ช่องเลือกสนามบนการ์ด — ข้างปุ่ม Done, สูงเท่ากันแต่แคบกว่า, เปลี่ยนแล้วบันทึกทันที
    const courtSelect = courtList.length > 0
      ? `<select data-match-court="${m.id}" class="shrink-0 appearance-none text-center px-1 rounded-lg text-[11px] font-extrabold tracking-wide cursor-pointer focus:outline-none" style="width: 3.4rem; background: rgba(148, 163, 184, 0.18); border: 1.5px solid rgba(148, 163, 184, 0.35); color: #cbd5e1;" title="เลือกสนามของเกมนี้ (แตะเพื่อเปลี่ยน)">
           <option value="" ${!m.courtId || !courtsMap[m.courtId] ? "selected" : ""}>🏟️ —</option>
           ${courtList.map(c => `<option value="${escapeHtml(c.id)}" ${m.courtId === c.id ? "selected" : ""}>🏟️ ${escapeHtml(c.number)}</option>`).join("")}
         </select>`
      : "";
    // เกมที่ "จบแล้ว" → ใช้คลาส bc-match-done ให้สีการ์ดและปุ่ม Done ชัดเจนเข้ากับทุกธีม
    const rowBgClass = finished
      ? "bc-match-done"
      : "bg-slate-50 dark:bg-slate-900/50 border-slate-100 dark:border-slate-800";
    const rowStyle = "";
    const titleClass = finished
      ? "text-slate-300 dark:text-slate-400 line-through"
      : "text-slate-700 dark:text-slate-300";
    const playersClass = finished
      ? "text-emerald-700/80 dark:text-emerald-300/85"
      : "text-emerald-700 dark:text-emerald-400";

    // ปุ่ม "Done" — ใช้คลาส bc-done-btn เพื่อให้ฟอนต์สีขาวคมชัดและสอดคล้องกับธีม
    const doneButton = finished
      ? `<button data-match-finish="${m.id}" class="bc-done-btn is-done shrink-0 px-3 py-1 rounded-lg text-[11px] font-extrabold tracking-wide transition-transform active:scale-95" title="เกมนี้จบแล้ว — กดเพื่อยกเลิก">✓ Done</button>`
      : `<button data-match-finish="${m.id}" class="bc-done-btn is-pending shrink-0 px-3 py-1 rounded-lg text-[11px] font-extrabold tracking-wide transition-transform active:scale-95" title="กดเมื่อเกมนี้จบแล้ว">Done</button>`;

    return `
    <div class="${rowBgClass} p-3 rounded-xl border flex items-start justify-between gap-3 transition-colors" style="${rowStyle}">
      <div class="flex-1 text-sm min-w-0 flex items-center gap-2">
        <div class="flex-1 min-w-0">
          <div class="flex items-center gap-2 min-w-0 mb-1">
            <button data-match-del="${m.id}" class="text-slate-300 dark:text-slate-600 hover:text-red-500 px-1 text-lg leading-none shrink-0" title="ลบเกมนี้">&times;</button>
            <div class="font-bold ${titleClass}">เกมที่ ${idx + 1}</div>
          </div>
        <div class="${playersClass} font-medium text-xs leading-relaxed pl-1 flex items-center flex-wrap gap-1">
          ${(() => {
            const pIds = m.players || [m.a1, m.a2, m.b1, m.b2].filter(Boolean);
            const exempts = m.exemptPlayers || [];
            
            const formatName = (pid) => {
              const name = escapeHtml(membersMap[pid] || '?');
              const inner = exempts.includes(pid)
                ? `<span class="line-through text-slate-400 dark:text-slate-500 font-normal" title="ฟรีค่าลูกในเกมนี้">${name} 🏸</span>`
                : name;
              // แตะชื่อ → เลือกไว้ แล้วแตะชื่อในเกมอื่นเพื่อสลับกัน (v3.31.0)
              const picked = swapPick && swapPick.matchId === m.id && swapPick.pid === pid;
              return `<span data-swap-match="${escapeHtml(m.id)}" data-swap-pid="${escapeHtml(pid)}" class="cursor-pointer rounded${picked ? " bc-swap-pick" : ""}">${inner}</span>`;
            };

            if (pIds.length === 4 && useTeams()) {
              // ในทีม: ชื่อสั้นขึ้นก่อน ชื่อยาวไว้คนที่สอง · บังคับบรรทัดเดียว ใช้ความยาวได้มากที่สุด
              // ถ้าจะล้นบรรทัด → ตัดชื่อคนที่สองด้วย … (คนแรกกันที่ไว้ไม่เกิน 60% ของบรรทัด)
              const team = (a, b) => {
                const len = (pid) => String(membersMap[pid] || "?").length;
                const [x, y] = len(a) <= len(b) ? [a, b] : [b, a];
                return `<span class="shrink-0 truncate" style="max-width: 70%;">${formatName(x)},</span><span class="truncate min-w-0">${formatName(y)}</span>`;
              };
              // ทีมละบรรทัด — กล่องสีเล็กๆ (แดง/ฟ้า) นำหน้าชื่อแต่ละทีม
              const teamRow = (color, textColor, a, b) => `
                <div class="flex items-start gap-1.5 min-w-0">
                  <span class="shrink-0 w-3 h-3 mt-1 rounded-[3px]" style="background: ${color};"></span>
                  <span class="font-bold flex gap-x-1 min-w-0" style="color: ${textColor};">${team(a, b)}</span>
                </div>`;
              return `<div class="flex flex-col gap-1 w-full min-w-0">
                ${teamRow("#fb7185", "#fda4af", pIds[0], pIds[1])}
                ${teamRow("#38bdf8", "#7dd3fc", pIds[2], pIds[3])}
              </div>`;
            }
            return pIds.map(formatName).join(", ");
          })()}
        </div>
        </div>
        <!-- ซ้าย: ตัวปรับลูก / ปุ่ม Done · ขวา: ✏️ / ช่องเลือกสนาม (สนามอยู่ใต้ ✏️ พอดี) -->
        <div class="grid items-center gap-1.5 shrink-0" style="grid-template-columns: auto 3.4rem;">
          <div class="flex justify-center">${(() => {
            if (currentSession?.simpleShuttleCount) {
              const qty = escapeHtml(m.shuttleNumbers || "0");
              return `
                <div class="flex items-center gap-1 bg-slate-100 dark:bg-slate-800 rounded-lg p-0.5 shrink-0 select-none">
                  <button data-match-shuttle-dec="${m.id}" class="w-5 h-5 rounded bg-white dark:bg-slate-700 hover:bg-slate-200 dark:hover:bg-slate-650 flex items-center justify-center font-black text-slate-600 dark:text-slate-350 text-[10px] transition-transform active:scale-90" title="ลดจำนวนลูก">−</button>
                  <div class="px-1.5 text-center font-bold text-[11px] text-slate-700 dark:text-slate-200 tabular-nums">${qty} ลูก</div>
                  <button data-match-shuttle-inc="${m.id}" class="w-5 h-5 rounded bg-white dark:bg-slate-700 hover:bg-slate-200 dark:hover:bg-slate-650 flex items-center justify-center font-black text-slate-600 dark:text-slate-350 text-[10px] transition-transform active:scale-90" title="เพิ่มจำนวนลูก">+</button>
                </div>
              `;
            }
            const displayVal = m.shuttleNumbers || "—";
            return `
              <div class="flex items-center gap-1 bg-emerald-100 dark:bg-emerald-900/40 text-emerald-800 dark:text-emerald-300 rounded-lg p-0.5 shrink-0 select-none">
                <button data-match-shuttle-dec="${m.id}" class="w-5 h-5 rounded bg-white dark:bg-emerald-800 hover:bg-slate-100 dark:hover:bg-emerald-700 flex items-center justify-center font-black text-emerald-800 dark:text-emerald-300 text-[10px] transition-transform active:scale-90" title="ลดจำนวนลูก">−</button>
                <div class="px-1.5 text-center font-bold text-[10px] tabular-nums">ลูกที่ ${escapeHtml(displayVal)}</div>
                <button data-match-shuttle-inc="${m.id}" class="w-5 h-5 rounded bg-white dark:bg-emerald-800 hover:bg-slate-100 dark:hover:bg-emerald-700 flex items-center justify-center font-black text-emerald-800 dark:text-emerald-300 text-[10px] transition-transform active:scale-90" title="เพิ่มจำนวนลูก">+</button>
              </div>
            `;
          })()}</div>
          <div class="flex justify-center"><button data-match-edit="${m.id}" class="text-slate-400 hover:text-emerald-600 px-1 text-sm" title="แก้ไขเกม">✏️</button></div>
          <div class="flex justify-center">${doneButton}</div>
          <div class="flex justify-center">${courtSelect}</div>
        </div>
      </div>
    </div>
  `}).join("");

  list.querySelectorAll("button[data-match-edit]").forEach(btn => {
    btn.addEventListener("click", () => {
      const matchId = btn.dataset.matchEdit;
      const match = (currentSession.matches || []).find(x => x.id === matchId);
      if (!match) return;

      editingMatchId = matchId;
      matchDraftPlayers = [...(match.players || [match.a1, match.a2, match.b1, match.b2].filter(Boolean))];
      matchDraftExempts = [...(match.exemptPlayers || [])];
      $("fldMatchShuttles").value = match.shuttleNumbers || "";
      populateMatchCourtSelect(match.courtId || "");
      $("matchModalTitle").textContent = "✏️ แก้ไขเกม";

      renderMatchDraft();
      $("matchModal").classList.remove("hidden");
    });
  });

  // แตะชื่อผู้เล่นในการ์ด → เลือก · แตะชื่อในเกมอื่น → ถามแล้วสลับ 2 คนนั้น (บันทึกผ่าน transaction)
  list.querySelectorAll("[data-swap-pid]").forEach(el => {
    el.addEventListener("click", async (e) => {
      e.stopPropagation();
      const matchId = el.dataset.swapMatch, pid = el.dataset.swapPid;
      const nameOf = (id) => (currentSession.members || []).find(x => x.id === id)?.name || "?";
      const noOf = (id) => (currentSession.matches || []).findIndex(x => x.id === id) + 1;
      const playersIn = (id) => {
        const mm = (currentSession.matches || []).find(x => x.id === id);
        return mm ? (mm.players || [mm.a1, mm.a2, mm.b1, mm.b2].filter(Boolean)) : [];
      };
      // แตะชื่อคนละทีมในเกมเดียวกัน (เกม 4 คน) → สลับทีม 2 คนนั้น
      if (swapPick && swapPick.matchId === matchId && swapPick.pid !== pid) {
        const p = playersIn(matchId);
        const ia = p.indexOf(swapPick.pid), ib = p.indexOf(pid);
        if (p.length === 4 && ia >= 0 && ib >= 0 && (ia < 2) !== (ib < 2)) {
          const pick = swapPick;
          swapPick = null;
          renderMatches();
          if (!confirm(`สลับทีม ${nameOf(pick.pid)} ↔ ${nameOf(pid)} (เกมที่ ${noOf(matchId)}) ?`)) return;
          const ok = await saveMatches(arr => swapTeamsInMatch(arr, matchId, pick.pid, pid));
          if (!ok) return;
          const now = playersIn(matchId);
          toast(now.indexOf(pid) === ia
            ? `🔁 สลับทีม ${nameOf(pick.pid)} ↔ ${nameOf(pid)} แล้ว`
            : "สลับไม่ได้ — ข้อมูลเปลี่ยนไปแล้ว ลองใหม่อีกครั้ง", 3000);
          return;
        }
      }
      if (!swapPick || swapPick.matchId === matchId) {
        // เลือกครั้งแรก / แตะชื่ออื่นทีมเดียวกัน = เปลี่ยนตัวที่เลือก / แตะชื่อเดิมซ้ำ = ยกเลิก
        swapPick = (swapPick && swapPick.matchId === matchId && swapPick.pid === pid) ? null : { matchId, pid };
        renderMatches();
        if (swapPick) toast(`🔁 แตะชื่อในเกมอื่น หรือทีมตรงข้าม เพื่อสลับกับ ${nameOf(pid)}`, 3000);
        return;
      }
      const pick = swapPick;
      swapPick = null;
      renderMatches();
      if (pid === pick.pid || playersIn(pick.matchId).includes(pid) || playersIn(matchId).includes(pick.pid)) {
        toast("สลับไม่ได้ — คนนี้อยู่ในเกมนั้นแล้ว", 3000);
        return;
      }
      if (!confirm(`สลับ ${nameOf(pick.pid)} (เกมที่ ${noOf(pick.matchId)}) ↔ ${nameOf(pid)} (เกมที่ ${noOf(matchId)}) ?`)) return;
      const ok = await saveMatches(arr => swapPlayersInMatches(arr, pick.matchId, pick.pid, matchId, pid));
      if (!ok) return;
      toast(playersIn(pick.matchId).includes(pid)
        ? `🔁 สลับ ${nameOf(pick.pid)} ↔ ${nameOf(pid)} แล้ว`
        : "สลับไม่ได้ — ข้อมูลเปลี่ยนไปแล้ว ลองใหม่อีกครั้ง", 3000);
    });
  });

  list.querySelectorAll("button[data-match-del]").forEach(btn => {
    btn.addEventListener("click", () => {
      if (!confirm("ลบเกมนี้?")) return;
      const matchId = btn.dataset.matchDel;
      saveMatches(arr => arr.filter(x => x.id !== matchId));
    });
  });

  // Checkbox "เกมนี้จบแล้ว" → toggle field `finished` ของเกมนั้น
  list.querySelectorAll("button[data-match-finish]").forEach(btn => {
    btn.addEventListener("click", () => {
      const matchId = btn.dataset.matchFinish;
      // ตั้งค่าตามที่เห็นบนจอ (ไม่ใช่สลับ) — กดพร้อมกัน 2 เครื่องจะได้ไม่หักล้างกัน
      const target = !(currentSession.matches || []).find(m => m.id === matchId)?.finished;
      saveMatches(arr => arr.map(m => m.id === matchId ? { ...m, finished: target } : m));
    });
  });

  // เปลี่ยนสนามของเกมจากการ์ดโดยตรง
  list.querySelectorAll("select[data-match-court]").forEach(sel => {
    sel.addEventListener("change", () => {
      const matchId = sel.dataset.matchCourt;
      const courtId = sel.value || null;
      saveMatches(arr => arr.map(m => m.id === matchId ? { ...m, courtId } : m));
    });
  });

  // บวกลดจำนวนลูกแบดในเกมจากหน้า card โดยตรง (รองรับทั้งสองโหมด)
  list.querySelectorAll("button[data-match-shuttle-dec]").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const matchId = btn.dataset.matchShuttleDec;
      const isSimple = !!currentSession?.simpleShuttleCount;
      const match = (currentSession.matches || []).find(x => x.id === matchId);
      if (!match) return;

      // คิดจากค่าล่าสุดบน server ตอนบันทึก (เผื่ออีกเครื่องเพิ่งกด +/− ไป)
      let change;
      if (isSimple) {
        if (!confirm("ลดจำนวนลูก 1 ลูก?")) return;
        change = (cur) => String(Math.max(0, (parseInt(cur, 10) || 0) - 1));
      } else {
        const nums = listShuttleNumbers(match.shuttleNumbers || "");
        if (nums.length === 0) return toast("ไม่มีลูกให้ลดแล้วครับ");
        const lastNum = Math.max(...nums);
        if (!confirm(`ลดลูกเบอร์ ${lastNum}?`)) return;
        change = (cur) => formatShuttleNumbers(listShuttleNumbers(cur || "").filter(n => n !== lastNum));
      }

      saveMatches(arr => arr.map(m => m.id === matchId ? { ...m, shuttleNumbers: change(m.shuttleNumbers) } : m));
      const idx = (currentSession.matches || []).findIndex(x => x.id === matchId);
      toast(`ลดจำนวนลูกเกมที่ ${idx + 1} เรียบร้อย 🏸`);
    });
  });

  list.querySelectorAll("button[data-match-shuttle-inc]").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const matchId = btn.dataset.matchShuttleInc;
      const isSimple = !!currentSession?.simpleShuttleCount;
      const match = (currentSession.matches || []).find(x => x.id === matchId);
      if (!match) return;

      let change;
      if (isSimple) {
        if (!confirm("เพิ่มจำนวนลูก 1 ลูก?")) return;
        change = (cur) => String((parseInt(cur, 10) || 0) + 1);
      } else {
        const nums = listShuttleNumbers(match.shuttleNumbers || "");
        const nextFree = getNextUnusedShuttle(nums, matchId);
        if (!confirm(`เพิ่มลูกเบอร์ ${nextFree}?`)) return;
        // เบอร์ที่ยืนยันไว้ถูกเกมอื่นใช้ไปแล้ว (เครื่องนี้ข้อมูลค้าง) → ใช้เบอร์ถัดไปที่ว่างจริงแทน
        change = (cur, arr) => {
          const used = arr.flatMap(m => listShuttleNumbers(m.shuttleNumbers || ""));
          const n = used.includes(nextFree) ? Math.max(...used) + 1 : nextFree;
          return formatShuttleNumbers([...listShuttleNumbers(cur || ""), n]);
        };
      }

      saveMatches(arr => arr.map(m => m.id === matchId ? { ...m, shuttleNumbers: change(m.shuttleNumbers, arr) } : m));
      const idx = (currentSession.matches || []).findIndex(x => x.id === matchId);
      toast(`เพิ่มจำนวนลูกเกมที่ ${idx + 1} เรียบร้อย 🏸`);
    });
  });
}

// ---------- Save matches / members (transaction) ----------
// ทุกปุ่มที่แก้ "เกม" หรือ "สมาชิก" ส่ง "สิ่งที่จะเปลี่ยน" (mutate) มา แทนการส่งรายการทั้งก้อน
// → อ่านรายการล่าสุดจาก server ก่อน แล้วแก้เฉพาะรายการที่กด (อ้างด้วย id ไม่ใช่ลำดับ)
// กันเครื่องที่ข้อมูลค้าง (ยังเห็น 4 เกม) เขียนทับของที่คนอื่นเพิ่มไว้ (11 เกม → เหลือ 4, 2026-11-15)
// mutate ต้องเป็น pure function (Firestore อาจเรียกซ้ำถ้ามีคนเขียนชนกัน)
// opts.backup === false → ไม่ทำสำเนาสำรอง (ใช้ตอนล้างสลิป PDPA — ไม่ให้ก๊อปรูปที่กำลังลบไปเก็บไว้)
async function txUpdateList(ref, field, mutate, opts = {}) {
  let before = null, written = null;
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new Error("ไม่พบทีมนี้");
    const data = snap.data();
    before = data[field] || [];
    written = mutate([...before]);

    // ด่านกันหายก้อนใหญ่: กดครั้งเดียวลบได้ไม่เกิน 1 รายการ — มากกว่านั้น = บั๊กหรือข้อมูลค้าง → ไม่บันทึก
    const kept = new Set(written.map(x => x?.id));
    if (before.filter(x => !kept.has(x?.id)).length > 1) {
      throw Object.assign(new Error("การบันทึกนี้จะลบหลายรายการพร้อมกัน — ยกเลิกไว้ก่อน"), { guard: true });
    }

    const patch = { [field]: written, updatedAt: serverTimestamp() };
    // สำรองข้อมูลบน server (ก่อนแก้) อย่างมาก 1 ชุดต่อ 5 นาที ไม่ว่ากี่เครื่องจะกดพร้อมกัน
    // abs() = เผื่อนาฬิกาเครื่องอื่นเดินเร็วจน backupAt อยู่ในอนาคต
    const now = Date.now();
    if (opts.backup !== false && Math.abs(now - (data.backupAt || 0)) >= BACKUP_EVERY_MS) {
      const slot = ((data.backupSlot ?? -1) + 1) % BACKUP_SLOTS;
      tx.set(backupRef(ref.id, slot), { sessionId: ref.id, at: now, matches: data.matches || [], members: data.members || [] });
      patch.backupAt = now;
      patch.backupSlot = slot;
    }
    tx.update(ref, patch);
  });
  return { before, written };
}

// คืนค่า true = บันทึกสำเร็จ
async function saveListField(field, mutate) {
  const sessionId = currentSessionId;
  if (!sessionId || !currentSession) return false;
  if (blockIfOffline()) return false; // เครื่องนี้ไม่มีเน็ต → ไม่แก้จอ ไม่ส่ง (transaction ต้องใช้เน็ต)
  const ids = (arr) => arr.map(x => x.id).join(",");
  const localIds = ids(currentSession[field] || []);

  // Optimistic local update so UI feels snappy
  currentSession[field] = mutate([...(currentSession[field] || [])]);
  renderSession();

  try {
    const { before, written } = await txUpdateList(doc(db, "sessions", sessionId), field, mutate);
    if (currentSessionId === sessionId && currentSession) {
      currentSession[field] = written;
      renderSession();
      // รายการในเครื่องไม่ตรงกับ server = listener หลุด → ต่อใหม่ให้ข้อมูลช่องอื่นสดด้วย
      if (ids(before) !== localIds) forceResyncFirestore(`${field} ในเครื่องค้าง`);
    }
    return true;
  } catch (err) {
    console.error(err);
    toast(err.guard ? `⛔ ${err.message}` : "บันทึกไม่สำเร็จ (เน็ตหลุด?) — กดใหม่อีกครั้ง", 4000);
    forceResyncFirestore("บันทึกไม่สำเร็จ");
    return false;
  }
}

function saveMatches(mutate) { return saveListField("matches", mutate); }
function saveMembers(mutate) { return saveListField("members", mutate); }

// เพิ่มสมาชิกใหม่ — ข้ามถ้ามี id นี้หรือชื่อซ้ำอยู่แล้ว (เช่นอีกเครื่องเพิ่งเพิ่มชื่อเดียวกันไป)
function addMemberOnce(arr, member) {
  const lower = (member.name || "").toLowerCase();
  return arr.some(m => m.id === member.id || (m.name || "").toLowerCase() === lower) ? arr : [...arr, member];
}

// ============================================================
// SHUTTLE STOCK — สต็อกลูกแบด (กองกลางกองเดียว เก็บที่ settings/shuttleStock)
// คงเหลือ = ยอดตอนกด Update ล่าสุด − ลูกที่ใช้ในเกมหลังจากนั้น
// คิดสดจากเกมจริงทุกครั้ง (ไม่หักสะสม) → ลบ/แก้เกม หรือ Restore แล้วสต็อกตามเอง
// ============================================================
const SHUTTLES_PER_TUBE = 12;
const STOCK_LOOKBACK_DAYS = 7; // ยังตามนับทีมย้อนหลังกี่วัน (เผื่อกลับไปแก้เกมของวันก่อน)
const STOCK_DOC = doc(db, "settings", "shuttleStock");

// ลูกที่ใช้จริงของ 1 ทีม = ลูกในเกม + ลูกเบิกรายคน (นับแบบเดียวกับตอนคิดเงิน)
function sessionShuttlesUsed(s) {
  const inMatches = (s?.matches || []).reduce((sum, m) => {
    const players = m.players || [m.a1, m.a2, m.b1, m.b2].filter(Boolean);
    return players.length === 0 ? sum : sum + parseShuttleCount(m.shuttleNumbers, s);
  }, 0);
  return inMatches + (s?.members || []).reduce((sum, m) => sum + (m.shuttlesUsed || 0), 0);
}

function stockFromDate(today) {
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - STOCK_LOOKBACK_DAYS);
  return d.toISOString().slice(0, 10);
}

function stockRemaining(stock, sessions) {
  const used = sessions.reduce((sum, s) => {
    if ((s.date || "") < stock.fromDate) return sum;
    return sum + Math.max(0, sessionShuttlesUsed(s) - (stock.baseline?.[s.id] || 0));
  }, 0);
  return Math.max(0, (stock.count || 0) - used);
}

// เอกสารสต็อกใหม่หลังกด Update: ยอดใหม่ + จำว่าตอนนี้แต่ละทีมใช้ไปแล้วเท่าไหร่ (จะได้ไม่หักซ้ำ)
function rebaseStock(prev, sessions, delta, today) {
  const remaining = prev ? stockRemaining(prev, sessions) : 0;
  const fromDate = stockFromDate(today);
  const baseline = {};
  sessions.forEach(s => {
    const used = (s.date || "") >= fromDate ? sessionShuttlesUsed(s) : 0;
    if (used) baseline[s.id] = used;
  });
  return { count: Math.max(0, remaining + delta), fromDate, baseline, warnTubes: prev?.warnTubes ?? 2 };
}

function stockInfo(total, warnTubes) {
  return {
    total,
    tubes: Math.floor(total / SHUTTLES_PER_TUBE),
    pcs: total % SHUTTLES_PER_TUBE,
    warnTubes,
    low: warnTubes > 0 && total <= warnTubes * SHUTTLES_PER_TUBE,
  };
}

// ---------- หน้าตาสต็อก: ตัวเลขใหญ่ + หลอดใสเรียงลูกแบด ----------
const STOCK_MAX_TUBES = 4; // วาดสูงสุดกี่ช่อง (หลอดจะได้สูงเต็ม) เกินนั้นเป็น 3 หลอด + "+N"

function stockDigitsHtml(total, size = "") {
  const cls = ["bc-stock-num", size, String(total).length > 2 ? "bc-stock-num-long" : ""].filter(Boolean).join(" ");
  return `<span class="${cls}">${total}</span>`;
}

// หลอดเต็ม = 12 ลูก, หลอดสุดท้าย = ลูกเศษ; สต็อกหมดแสดงหลอดเปล่า 1 หลอด
function stockTubesSvg(total) {
  const full = Math.floor(total / SHUTTLES_PER_TUBE);
  const loose = total % SHUTTLES_PER_TUBE;
  const all = Array(full).fill(SHUTTLES_PER_TUBE);
  if (loose || !full) all.push(loose);
  const maxTubes = all.length > STOCK_MAX_TUBES ? STOCK_MAX_TUBES - 1 : STOCK_MAX_TUBES; // "+N" กินที่ 1 ช่อง
  const hidden = Math.max(0, all.length - maxTubes);
  const tubes = hidden ? [...all.slice(0, maxTubes - 1), all[all.length - 1]] : all;

  // ลูกแบด 1 ลูกในหลอด (หัวคว่ำลง) วางที่ก้นหลอดแล้วซ้อนขึ้นทีละ 6.6
  const shuttle = (y) => `<g transform="translate(13 ${y})">
      <path d="M-3.5 0-9-13Q-6-16-4.5-13Q-1.5-17 0-13Q1.5-17 4.5-13Q6-16 9-13L3.5 0Z" fill="#eef0f8" stroke="#8b91b2" stroke-width=".5"/>
      <path d="M-4.5-13-1.5 0M0-13V0M4.5-13 1.5 0" stroke="#9aa0c0" stroke-width=".6" fill="none"/>
      <path d="M-4 0h8v1a4 4 0 0 1-8 0Z" fill="#e2b377"/>
      <rect class="bc-stock-band" x="-4" y="-.8" width="8" height="1.8"/>
    </g>`;
  const tube = (count, i) => `<g data-tube="${count}" transform="translate(${i * 30 + (hidden ? 30 : 0)} 3)">
      <rect x="1" width="24" height="96" rx="7" fill="#000" opacity=".35"/>
      ${Array.from({ length: count }, (_, n) => shuttle(88 - n * 6.6)).join("")}
      <rect x="3.5" y="5" width="4" height="86" rx="2" fill="#fff" opacity=".12"/>
      <rect x="1" width="24" height="96" rx="7" fill="none" stroke="#fff" stroke-opacity=".22"/>
      <rect x="0" y="-3" width="26" height="7" rx="3" fill="currentColor"/>
      <rect x="0" y="93" width="26" height="6" rx="3" fill="currentColor"/>
    </g>`;

  const width = tubes.length * 30 + (hidden ? 30 : 0);
  return `<svg class="bc-stock-tubes" viewBox="0 0 ${width} 106" preserveAspectRatio="xMaxYMax meet" aria-hidden="true">
      ${hidden ? `<text x="14" y="56" text-anchor="middle" font-size="14" font-weight="800" fill="currentColor">+${hidden}</text>` : ""}
      ${tubes.map(tube).join("")}
      <rect x="0" y="103" width="${width}" height="3" rx="1.5" fill="currentColor" opacity=".5"/>
    </svg>`;
}

// การ์ดหน้า Home — info = null คือยังไม่เคยตั้งสต็อก, canEdit = เฉพาะ admin (กดตัวเลขเพื่อ Update)
function stockCardHtml(info, canEdit) {
  const btn = "h-[26px] rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] font-bold text-slate-700 dark:text-slate-200 active:scale-95 transition-transform";
  const title = `<div class="bc-stock-title">${info?.low ? "Low stock" : "Shuttle Stock"}</div>`;
  const box = "bc-stock bg-white dark:bg-slate-800 rounded-2xl shadow-sm border";

  if (!info) {
    const first = canEdit ? `<button type="button" data-stock-act="update" class="${btn} px-2.5">Update</button>` : "";
    return `<div class="${box} px-4 py-3">
      <div class="flex items-center justify-between gap-2">${title}${first}</div>
      <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">กด Update เพื่อใส่จำนวนลูกที่มีอยู่</p>
    </div>`;
  }
  const caption = `<span class="bc-stock-unit">shuttles</span>${info.tubes} tube${info.tubes === 1 ? "" : "s"} + ${info.pcs} pcs`;
  const number = `${stockDigitsHtml(info.total)}<span class="bc-stock-caption">${caption}</span>`;
  const tap = canEdit
    ? `<button type="button" data-stock-act="update" aria-label="Update stock, ${info.total} shuttles" class="bc-stock-tap">${number}</button>`
    : `<div class="bc-stock-tap">${number}</div>`;
  return `<div class="${box} ${info.low ? "bc-stock-low" : ""} pl-4 pr-10 py-1.5" ${info.low ? 'style="border-color:#fb7185 !important"' : ""}>
      <span class="bc-stock-glow" aria-hidden="true"></span>
      <div class="relative flex items-stretch gap-1.5">
        <div class="shrink-0 py-0.5">
          <div class="flex items-center h-[26px]">${title}</div>
          ${tap}
        </div>
        <div class="flex-1 min-w-0 relative">${stockTubesSvg(info.total)}</div>
      </div>
    </div>`;
}

// แถวเดียวในหน้าจัดเกม (ดูอย่างเดียว)
function stockRowHtml(info) {
  return `<div class="bc-stock bc-stock-row ${info.low ? "bc-stock-low" : ""} bg-slate-50 dark:bg-slate-900/50 rounded-xl border ${info.low ? "!border-rose-400" : "border-slate-100 dark:border-slate-700"} px-4 py-1.5">
      <span class="bc-stock-glow" aria-hidden="true"></span>
      <div class="relative flex items-center gap-3">
        ${stockDigitsHtml(info.total, "bc-stock-num-sm")}
        <div class="shrink-0">
          <div class="bc-stock-title">${info.low ? "Low stock" : "Stock"}</div>
          <div class="bc-stock-caption">shuttles · ${info.tubes} tube${info.tubes === 1 ? "" : "s"} + ${info.pcs} pcs</div>
        </div>
        <div class="flex-1 min-w-0 relative self-stretch min-h-[52px]">${stockTubesSvg(info.total)}</div>
      </div>
    </div>`;
}

let shuttleStock = null;     // เอกสาร settings/shuttleStock
let stockSessions = null;    // ทีมตั้งแต่ shuttleStock.fromDate
let stockLoaded = false;
let stockDocUnsub = null;
let stockSessionsUnsub = null;
let stockSessionsFrom = null;

function watchShuttleStock() {
  if (stockDocUnsub) return;
  stockDocUnsub = onSnapshot(STOCK_DOC, snap => {
    if (!snap.exists() && snap.metadata.fromCache) return; // ยังไม่ได้คำตอบจาก server
    const data = snap.exists() ? snap.data() : null;
    shuttleStock = data?.fromDate ? data : null;
    stockLoaded = true;
    if (shuttleStock) watchStockSessions(shuttleStock.fromDate);
    renderShuttleStock();
  }, err => { console.warn("[Stock] listen failed:", err); stockDocUnsub = null; });
}

function watchStockSessions(fromDate) {
  if (fromDate === stockSessionsFrom) return;
  stockSessionsUnsub?.();
  stockSessionsFrom = fromDate;
  stockSessionsUnsub = onSnapshot(query(SESSIONS, where("date", ">=", fromDate)), snap => {
    stockSessions = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    renderShuttleStock();
  }, err => { console.warn("[Stock] sessions listen failed:", err); stockSessionsFrom = null; });
}

function currentStockInfo() {
  if (!shuttleStock || !stockSessions) return null;
  // ทีมที่เปิดอยู่ใช้ข้อมูลบนจอ เพื่อให้ตัวเลขลดทันทีที่ใส่ลูก
  const sessions = stockSessions.map(s => (s.id === currentSessionId && currentSession) ? { ...currentSession, id: s.id } : s);
  return stockInfo(stockRemaining(shuttleStock, sessions), shuttleStock.warnTubes ?? 2);
}

function renderShuttleStock() {
  const info = currentStockInfo();
  const admin = isAuthed();
  const ready = stockLoaded && (!shuttleStock || !!stockSessions);
  const put = (id, html) => {
    const el = $(id);
    if (!el) return;
    el.innerHTML = html;
    el.classList.toggle("hidden", !html);
  };
  put("stockHome", ready && (info || admin) ? stockCardHtml(info, admin) : "");
  put("stockManagerHome", info ? stockCardHtml(info, false) : "");
  put("stockSession", info ? stockRowHtml(info) : "");
  put("stockModalChip", info
    ? `<span class="rounded-full border px-2.5 py-0.5 text-xs whitespace-nowrap ${info.low ? "border-rose-400 text-rose-400" : "border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400"}">${info.low ? "⚠️" : "🏸"} <b class="text-sm ${info.low ? "" : "text-emerald-600"}">${info.total}</b> left</span>`
    : "");
}

// อ่าน-คำนวณ-เขียนใน transaction: admin 2 เครื่องกดพร้อมกันได้ครบทั้งสองยอด
async function saveShuttleStock(delta) {
  const today = todayISO();
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(STOCK_DOC);
    const prev = snap.exists() && snap.data().fromDate ? snap.data() : null;
    const from = prev ? prev.fromDate : stockFromDate(today);
    const got = await getDocsFromServer(query(SESSIONS, where("date", ">=", from)));
    const sessions = got.docs.map(d => ({ id: d.id, ...d.data() }));
    tx.set(STOCK_DOC, { ...rebaseStock(prev, sessions, delta, today), updatedAt: serverTimestamp() });
  });
}

const stockNumber = (id) => parseInt($(id).value, 10) || 0;
const stockDelta = () => stockNumber("fldStockTubes") * SHUTTLES_PER_TUBE + stockNumber("fldStockPcs");

function renderStockPreview() {
  const now = currentStockInfo()?.total || 0;
  $("stockPreview").textContent = `${now} → ${Math.max(0, now + stockDelta())} shuttles`;
  const warn = Math.max(0, stockNumber("fldStockWarn"));
  $("stockWarnPreview").textContent = warn ? `or less (${warn * SHUTTLES_PER_TUBE} shuttles)` : "warning is off";
}

document.addEventListener("click", e => {
  const act = e.target.closest("[data-stock-act]")?.dataset.stockAct;
  if (act && isAuthed()) {
    if (act !== "warn") { // เฟืองเปิดซ้อนบนหน้าต่าง Update → ห้ามล้างเลขที่พิมพ์ค้างไว้
      $("fldStockTubes").value = 0;
      $("fldStockPcs").value = 0;
    }
    $("fldStockWarn").value = shuttleStock?.warnTubes ?? 2;
    renderStockPreview();
    $("btnStockWarnOpen").classList.toggle("hidden", !shuttleStock); // ตั้งค่าเตือนได้หลังมีสต็อกแล้ว
    $(act === "warn" ? "stockWarnModal" : "stockUpdateModal").classList.remove("hidden");
    return;
  }
  const step = e.target.closest("[data-stock-step]");
  if (step) {
    const input = $(step.dataset.stockStep);
    const next = stockNumber(step.dataset.stockStep) + Number(step.dataset.by);
    input.value = input.min === "0" ? Math.max(0, next) : next;
    renderStockPreview();
    return;
  }
  const close = e.target.closest("[data-stock-close]");
  if (close) $(close.dataset.stockClose).classList.add("hidden");
});

["fldStockTubes", "fldStockPcs", "fldStockWarn"].forEach(id => $(id)?.addEventListener("input", renderStockPreview));

$("btnSaveStock")?.addEventListener("click", async () => {
  if (!isAuthed()) return;
  const btn = $("btnSaveStock");
  btn.disabled = true; // กันกดสองครั้งแล้วบวกซ้ำ
  try {
    await saveShuttleStock(stockDelta());
    $("stockUpdateModal").classList.add("hidden");
    toast("อัปเดตสต็อกแล้ว ✓");
  } catch (err) {
    console.error(err);
    toast("บันทึกสต็อกไม่สำเร็จ (เน็ตหลุด?) — กดใหม่อีกครั้ง", 4000);
  } finally {
    btn.disabled = false;
  }
});

$("btnSaveStockWarn")?.addEventListener("click", () => {
  if (!isAuthed()) return;
  setDoc(STOCK_DOC, { warnTubes: Math.max(0, stockNumber("fldStockWarn")) }, { merge: true })
    .catch(err => { console.error(err); toast("บันทึกการเตือนไม่สำเร็จ"); });
  $("stockWarnModal").classList.add("hidden");
});

// ---------- กู้คืนจากสำเนาสำรอง ----------
function fmtBackupTime(at) {
  const d = new Date(at);
  const time = d.toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString()
    ? time
    : `${d.toLocaleDateString("th-TH", { day: "numeric", month: "short" })} ${time}`;
}

let backupList = [];

async function openBackupsModal() {
  if (!currentSessionId) return;
  const sessionId = currentSessionId;
  $("backupsList").innerHTML = `<p class="text-slate-400 text-center py-6 text-sm">กำลังโหลด...</p>`;
  $("backupsModal").classList.remove("hidden");
  const snaps = await Promise.all(
    Array.from({ length: BACKUP_SLOTS }, (_, i) => getDoc(backupRef(sessionId, i)).catch(() => null))
  );
  backupList = snaps
    .filter(s => s?.exists() && s.data().sessionId === sessionId)
    .map(s => s.data())
    .sort((a, b) => b.at - a.at);
  renderBackupsList();
}

function renderBackupsList() {
  const box = $("backupsList");
  if (backupList.length === 0) {
    box.innerHTML = `<p class="text-slate-400 text-center py-6 text-sm">ยังไม่มีสำเนา — ระบบจะเริ่มเก็บเมื่อมีการจัดเกมหรือแก้รายชื่อ</p>`;
    return;
  }
  const btnClass = "shrink-0 px-2.5 py-1.5 rounded-lg text-xs font-bold border border-amber-300 dark:border-amber-700 text-amber-700 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/40 transition-transform active:scale-95";
  box.innerHTML = backupList.map((b, i) => `
    <div class="flex items-center gap-2 py-2.5">
      <div class="flex-1 min-w-0">
        <div class="text-sm font-bold text-slate-800 dark:text-slate-100 tabular-nums">${fmtBackupTime(b.at)}${b.reason ? ` <span class="text-[10px] font-semibold text-amber-600 dark:text-amber-400">· ${escapeHtml(b.reason)}</span>` : ""}</div>
        <div class="text-xs text-slate-500 dark:text-slate-400 tabular-nums">${(b.matches || []).length} เกม · ${(b.members || []).length} คน</div>
      </div>
      <button data-restore="${i}" class="${btnClass}">↩ Restore</button>
    </div>`).join("");
  box.querySelectorAll("button[data-restore]").forEach(btn => btn.addEventListener("click", () =>
    restoreBackup(backupList[+btn.dataset.restore])
  ));
}

// ย้อนทั้งเกมและสมาชิกกลับไปเป็นเหมือนเวลานั้น (Ball ขอ 2026-12-16 — เดิมแยกกู้เกม/สมาชิก)
async function restoreBackup(b) {
  if (!b || !currentSessionId) return;
  const count = (obj, f) => (obj?.[f] || []).length;
  if (!confirm(`ย้อนข้อมูลกลับไปเป็นเวลา ${fmtBackupTime(b.at)}?\n\nเกม: ${count(currentSession, "matches")} → ${count(b, "matches")}\nสมาชิก: ${count(currentSession, "members")} → ${count(b, "members")}\n\nทุกอย่างที่แก้หลังเวลานั้นจะหายไป (รวมสถานะจ่ายเงิน) — ข้อมูลตอนนี้จะถูกเก็บสำเนาไว้ก่อน กู้กลับได้`)) return;

  const sessionId = currentSessionId;
  const ref = doc(db, "sessions", sessionId);
  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) throw new Error("ไม่พบทีมนี้");
      const data = snap.data();
      // เก็บสำเนาของตอนนี้ไว้ก่อนเสมอ (ไม่สนรอบ 5 นาที)
      const slot = ((data.backupSlot ?? -1) + 1) % BACKUP_SLOTS;
      const at = Date.now();
      tx.set(backupRef(sessionId, slot), { sessionId, at, reason: "ก่อนกู้คืน", matches: data.matches || [], members: data.members || [] });
      tx.update(ref, { matches: b.matches || [], members: b.members || [], backupAt: at, backupSlot: slot, updatedAt: serverTimestamp() });
    });
    $("backupsModal").classList.add("hidden");
    toast(`↩ ย้อนกลับไปเวลา ${fmtBackupTime(b.at)} แล้ว`);
    forceResyncFirestore("กู้คืนจากสำเนา");
  } catch (err) {
    console.error(err);
    toast("กู้คืนไม่สำเร็จ: " + err.message, 4000);
  }
}

$("btnOpenBackups")?.addEventListener("click", openBackupsModal);
$("btnCloseBackups")?.addEventListener("click", () => $("backupsModal").classList.add("hidden"));
$("backupsModal")?.addEventListener("click", e => { if (e.target.id === "backupsModal") $("backupsModal").classList.add("hidden"); });

// ---------- Save (debounced) ----------
async function saveSession(patch) {
  if (!currentSessionId) return;

// --- 1. เพิ่มบล็อกนี้เพื่อจดจำสนามล่าสุดลงในเครื่อง ---
  if (patch.courts && patch.courts.length > 0) {
    saveGlobalDefaults({ lastUsedCourts: patch.courts });
  }
  // ------------------------------------------------

  // Optimistic local update so UI feels snappy
  Object.assign(currentSession, patch);
  renderSession();

  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(async () => {
    try {
      await updateDoc(doc(db, "sessions", currentSessionId), {
        ...patch,
        updatedAt: serverTimestamp()
      });
    } catch (err) {
      console.error(err);
      // ถ้าเจอ "doc size > 1MB" → เสนอลบรูปสลิปอัตโนมัติ
      if (err.message?.includes("exceeds the maximum") || err.message?.includes("size")) {
        await handleDocSizeError(patch);
      } else {
        toast("บันทึกไม่ได้: " + err.message);
      }
    }
  }, 400);
}

// ประมาณขนาด document ของ session (เพื่อโชว์เตือนก่อนจะเต็ม 1MB)
function estimateSessionSize(session) {
  if (!session) return 0;
  try {
    return new Blob([JSON.stringify(session)]).size;
  } catch {
    return 0;
  }
}

// อัปเดต UI ของปุ่ม "🧹 ลดขนาด" — โชว์ปุ่มเมื่อใช้ > 70% ของ 1MB
function updateCleanupButton() {
  const btn = $("btnCleanupSize");
  const label = $("cleanupSizeLabel");
  if (!btn || !currentSession) return;

  const size = estimateSessionSize(currentSession);
  const FIRESTORE_LIMIT = 1048576;
  const pct = Math.round((size / FIRESTORE_LIMIT) * 100);
  const removableCount = (currentSession.members || [])
    .filter(m => m.isPaid && m.slipQR && m.slipImage).length;

  // โชว์ปุ่มเฉพาะเมื่อใช้ > 70% AND มีสลิปให้ลบได้
  if (pct >= 70 && removableCount > 0) {
    btn.classList.remove("hidden");
    if (label) label.textContent = `ลดขนาด (${pct}%)`;
    // ใช้ > 85% → เปลี่ยนสีแดงเตือน
    if (pct >= 85) {
      btn.classList.remove("bg-amber-50", "dark:bg-amber-900/30", "text-amber-700", "dark:text-amber-300", "border-amber-200", "dark:border-amber-800/50", "hover:bg-amber-100");
      btn.classList.add("bg-rose-50", "dark:bg-rose-900/30", "text-rose-700", "dark:text-rose-300", "border-rose-200", "dark:border-rose-800/50", "hover:bg-rose-100", "animate-pulse");
    } else {
      btn.classList.remove("bg-rose-50", "dark:bg-rose-900/30", "text-rose-700", "dark:text-rose-300", "border-rose-200", "dark:border-rose-800/50", "hover:bg-rose-100", "animate-pulse");
      btn.classList.add("bg-amber-50", "dark:bg-amber-900/30", "text-amber-700", "dark:text-amber-300", "border-amber-200", "dark:border-amber-800/50", "hover:bg-amber-100");
    }
  } else {
    btn.classList.add("hidden");
  }
}

// ลบรูปสลิป (slipImage) ของคนที่จ่ายแล้วและ verify ด้วย QR แล้ว — เก็บข้อมูล QR ไว้
// ใช้กับ saveMembers → แก้บนรายชื่อล่าสุดจาก server ไม่เขียนทับทั้งก้อน
function stripVerifiedSlipImages(arr) {
  return arr.map(m => {
    if (m && m.isPaid && m.slipQR && m.slipImage) {
      const { slipImage, ...rest } = m;
      return rest;
    }
    return m;
  });
}

$("btnCleanupSize")?.addEventListener("click", async () => {
  if (!currentSession || !currentSessionId) return;
  const members = currentSession.members || [];
  const removableCount = members.filter(m => m.isPaid && m.slipQR && m.slipImage).length;
  if (removableCount === 0) {
    toast("ไม่มีสลิปที่ลบได้ — ต้องเป็นคนที่ verify ด้วย QR แล้ว");
    return;
  }
  const size = estimateSessionSize(currentSession);
  const sizeKB = Math.round(size / 1024);
  if (!confirm(`ลดขนาด session?\n\n• ขนาดปัจจุบัน: ${sizeKB} KB\n• จะลบรูปสลิป ${removableCount} รูป (เฉพาะคนที่ verify QR แล้ว)\n• ยังเก็บข้อมูล QR ไว้สำหรับ verify ภายหลัง\n\nดำเนินการ?`)) return;

  // saveMembers แจ้งเตือนเองถ้าบันทึกไม่สำเร็จ
  if (await saveMembers(stripVerifiedSlipImages)) {
    toast(`✓ ลบสลิป ${removableCount} รูปแล้ว — ลดขนาด session สำเร็จ`, 4000);
  }
});

// แก้ปัญหา Firestore document > 1MB
// เกิดจากรูปสลิป (base64) สะสมเยอะเกิน → ลบรูปสลิปของคนที่ verify ด้วย QR แล้ว
async function handleDocSizeError(patch) {
  const members = currentSession.members || [];
  const removableCount = members.filter(m => m.isPaid && m.slipQR && m.slipImage).length;

  if (removableCount === 0) {
    toast("⚠️ ทีมนี้มีข้อมูลเกิน 1 MB และไม่มีสลิปที่ verify ด้วย QR ให้ลบได้", 5000);
    alert("⚠️ ขนาดข้อมูลทีมเกิน 1 MB\n\nไม่สามารถลบสลิปอัตโนมัติได้เพราะยังไม่มีสลิปที่ verify ด้วย QR\n\nวิธีแก้:\n• ลบสมาชิกที่ไม่จำเป็น\n• ลบเกมเก่าที่ไม่ใช้\n• ติดต่อ admin เพื่อย้ายไปทีมใหม่");
    return;
  }

  const proceed = confirm(`⚠️ ขนาดข้อมูลทีมเกิน 1 MB\n\nระบบสามารถลดขนาดได้โดยลบรูปสลิป ${removableCount} รูป\n(เฉพาะคนที่ verify ด้วย QR แล้ว — ยังคงเก็บข้อมูล QR ไว้)\n\nดำเนินการลบและลองบันทึกใหม่?`);
  if (!proceed) {
    toast("⚠️ บันทึกไม่ได้ — ยกเลิกการลบสลิป", 4000);
    return;
  }

  // ลบ slipImage แต่เก็บ slipQR ไว้ — ทำบนรายชื่อล่าสุดจาก server (ไม่เขียนทับทั้งก้อน)
  // แล้วค่อยบันทึกช่องที่ค้างอยู่ซ้ำ
  if (!(await saveMembers(stripVerifiedSlipImages))) return;

  try {
    await updateDoc(doc(db, "sessions", currentSessionId), {
      ...patch,
      updatedAt: serverTimestamp()
    });
    toast(`✓ ลดขนาดสำเร็จ — ลบสลิป ${removableCount} รูป (ยังเก็บข้อมูล QR)`, 4000);
  } catch (err2) {
    console.error("[Cleanup] Retry failed:", err2);
    toast("⚠️ ลดขนาดแล้วยังบันทึกไม่ได้: " + err2.message, 5000);
  }
}

// Field listeners
// ✏️ Session Name Popup Modal handlers (Done / Cancel)
const openSessionNameModal = () => {
  if (!currentSession) return;
  if ($("fldSessionNameModal")) $("fldSessionNameModal").value = currentSession.location || "";
  $("sessionNameModal")?.classList.remove("hidden");
  setTimeout(() => {
    const inp = $("fldSessionNameModal");
    if (inp) inp.focus();
  }, 40);
};
const closeSessionNameModal = () => $("sessionNameModal")?.classList.add("hidden");
const saveSessionNameModal = () => {
  const loc = ($("fldSessionNameModal")?.value || "").trim();
  localStorage.setItem("defaultLocation", loc);
  saveSession({ location: loc });
  closeSessionNameModal();
  toast("✓ บันทึกชื่อทีมแล้ว");
};
$("btnOpenSessionNameModal")?.addEventListener("click", openSessionNameModal);
$("btnCancelSessionNameModal")?.addEventListener("click", closeSessionNameModal);
$("btnSaveSessionNameModal")?.addEventListener("click", saveSessionNameModal);
$("sessionNameModal")?.addEventListener("click", e => {
  if (e.target.id === "sessionNameModal") closeSessionNameModal();
});
$("fldSessionNameModal")?.addEventListener("keydown", e => {
  if (e.key === "Enter") { e.preventDefault(); saveSessionNameModal(); }
  else if (e.key === "Escape") closeSessionNameModal();
});
$("fldDate").addEventListener("change", e => saveSession({ date: e.target.value }));
// 📍 Map Link Popup Modal handlers
const openMapLinkModal = () => {
  if (!currentSession) return;
  if ($("fldMapModalName")) $("fldMapModalName").value = currentSession.mapName || "";
  if ($("fldMapModalUrl")) $("fldMapModalUrl").value = currentSession.mapUrl || "";
  $("mapLinkModal")?.classList.remove("hidden");
  setTimeout(() => $("fldMapModalUrl")?.focus(), 40);
};
const closeMapLinkModal = () => $("mapLinkModal")?.classList.add("hidden");

$("btnOpenMapModal")?.addEventListener("click", openMapLinkModal);
$("btnCancelMapModal")?.addEventListener("click", closeMapLinkModal);
$("mapLinkModal")?.addEventListener("click", e => {
  if (e.target.id === "mapLinkModal") closeMapLinkModal();
});
$("btnCopyMapUrl")?.addEventListener("click", async () => {
  const url = ($("fldMapModalUrl")?.value || "").trim();
  if (!url) return toast("ยังไม่มีลิงก์ให้คัดลอก");
  try {
    await navigator.clipboard.writeText(url);
    toast("📋 คัดลอกลิงก์แผนที่แล้ว");
  } catch {
    const inp = $("fldMapModalUrl");
    if (inp) { inp.select(); document.execCommand("copy"); }
    toast("📋 คัดลอกลิงก์แผนที่แล้ว");
  }
});
$("btnSaveMapModal")?.addEventListener("click", () => {
  const mapName = ($("fldMapModalName")?.value || "").trim();
  const mapUrl = ($("fldMapModalUrl")?.value || "").trim();
  localStorage.setItem("defaultMapName", mapName);
  localStorage.setItem("defaultMapUrl", mapUrl);
  saveSession({ mapName, mapUrl });
  closeMapLinkModal();
  toast(mapUrl || mapName ? "📍 บันทึกลิงก์แผนที่แล้ว" : "ล้างลิงก์แผนที่แล้ว");
});
$("fldCourtFee").addEventListener("input", e => {
  const val = +e.target.value || 0;
  localStorage.setItem("defaultCourtFee", val);
  saveSession({ courtFee: val });
});
$("fldCourtFeeType").addEventListener("change", e => {
  const val = e.target.value;
  localStorage.setItem("defaultCourtFeeType", val);
  saveSession({ courtFeeType: val });
});
$("fldShuttlePrice").addEventListener("input", e => {
  const val = +e.target.value || 0;
  localStorage.setItem("defaultShuttlePrice", val);
  saveSession({ shuttlePrice: val });
});
$("fldOtherCost").addEventListener("input", e => {
  const val = +e.target.value || 0;
  localStorage.setItem("defaultOtherCost", val);
  saveSession({ otherCost: val });
});
$("fldOtherCostType").addEventListener("change", e => {
  const val = e.target.value;
  localStorage.setItem("defaultOtherCostType", val);
  saveSession({ otherCostType: val });
});

$("fldSimpleShuttleCount")?.addEventListener("change", e => saveSession({ simpleShuttleCount: e.target.checked }));

// Add member
async function addMember() {
  const input = $("fldNewMember");
  const name = input.value.trim();
  if (!name) return;
  if ((currentSession.members || []).some(m => (m.name || "").toLowerCase() === name.toLowerCase())) {
    toast(`มีชื่อ "${name}" ในทีมแล้ว`);
    return;
  }
  const newId = uid();
  trackOwnSubmit(newId);
  input.value = "";
  await loadPlayerProfiles();
  const newMember = { id: newId, name, shuttlesUsed: 0, skill: rememberedSkill(name) };
  addKnownMember(name); // จดจำไว้สำหรับครั้งหน้า
  saveMembers(arr => addMemberOnce(arr, newMember));
  input.focus();
}
$("btnAddMember").addEventListener("click", addMember);
$("fldNewMember").addEventListener("keypress", e => { if (e.key === "Enter") addMember(); });

// Share link (Listener moved to bottom)

// QR — legacy share-session link QR (dead element; kept as defensive no-op)
$("btnQR").addEventListener("click", () => {
  const url = location.href;
  const canvas = $("qrCanvas");
  if (canvas && typeof QRCode !== "undefined") {
    canvas.innerHTML = "";
    try {
      new QRCode(canvas, { text: url, width: 220, height: 220, correctLevel: QRCode.CorrectLevel.M });
    } catch (e) { /* ignore */ }
  }
  const txt = $("qrUrlText"); if (txt) txt.textContent = url;
  const modal = $("qrModal"); if (modal) modal.classList.remove("hidden");
});
$("btnCloseQR").addEventListener("click", () => $("qrModal").classList.add("hidden"));
$("qrModal").addEventListener("click", e => { if (e.target.id === "qrModal") $("qrModal").classList.add("hidden"); });

// Close/reopen
$("btnCloseSession").addEventListener("click", () => {
  const newStatus = currentSession.status === "closed" ? "open" : "closed";
  if (newStatus === "closed") {
    // ตรวจก่อนปิด — เจอเรื่องที่น่าจะผิดให้ถามก่อน · ตัวตรวจพังเมื่อไหร่ก็ปิดได้ตามปกติ (ห้ามขวางการปิด)
    let warning = null;
    try { warning = closeCourtWarning(currentSession); } catch (e) { console.warn("[Audit] close check failed", e); }
    if (warning && !confirm(warning)) return;
  }
  saveSession({ status: newStatus });
  toast(newStatus === "closed" ? "ปิด Court แล้ว ✓" : "เปิด Court อีกครั้ง ✓");
});

// Delete
$("btnDeleteSession").addEventListener("click", async () => {
  if (isInManagerLinkView() || isManagerAuthed()) {
    toast("เฉพาะ Admin เท่านั้นที่สามารถลบทีมได้");
    return;
  }
  if (!confirm("ลบทีมนี้ทิ้ง? (ไม่สามารถกู้คืนได้)")) return;
  const deletingId = currentSessionId;
  try {
    // Mark ว่าเป็น user-initiated delete (ป้องกัน toast "ไม่พบทีม" ที่ซ้ำซ้อน)
    recentlyDeletedSessionId = deletingId;
    setTimeout(() => {
      if (recentlyDeletedSessionId === deletingId) recentlyDeletedSessionId = null;
    }, 5000);

    // ลบ receipts subcollection ก่อน (best-effort) — กัน orphan
    await deleteAllReceiptsForSession(deletingId);
    await deleteSessionBackups(deletingId);
    await deleteDoc(doc(db, "sessions", deletingId));
    // Cleanup listener ทันที (snapshot fire "ไม่มี" จะไม่ trigger logic)
    if (unsubscribeSession) { unsubscribeSession(); unsubscribeSession = null; }
    location.hash = "#/";
    toast("ลบทีมแล้ว");
  } catch (err) {
    recentlyDeletedSessionId = null;
    toast("ลบไม่ได้: " + err.message);
  }
});

// ============================================================
// MATCH & STATS
// ============================================================
let matchDraftPlayers = [];
let matchDraftExempts = [];
let editingMatchId = null;

function getNextShuttleNumber() {
  const matches = currentSession?.matches || [];
  let maxShuttle = 0;
  matches.forEach(m => {
    const nums = listShuttleNumbers(m.shuttleNumbers || "");
    nums.forEach(n => {
      if (n > maxShuttle) maxShuttle = n;
    });
  });
  return maxShuttle + 1;
}

function formatShuttleNumbers(nums) {
  if (nums.length === 0) return "";
  const uniqueNums = Array.from(new Set(nums)).sort((a, b) => a - b);
  const parts = [];
  let start = uniqueNums[0];
  let prev = start;
  for (let i = 1; i <= uniqueNums.length; i++) {
    const curr = uniqueNums[i];
    if (curr === prev + 1) {
      prev = curr;
    } else {
      if (prev === start) {
        parts.push(String(start));
      } else {
        parts.push(start + "-" + prev);
      }
      start = curr;
      prev = curr;
    }
  }
  return parts.join(", ");
}

function getNextUnusedShuttle(currentNums, excludeMatchId = editingMatchId) {
  const sessionMatches = currentSession?.matches || [];
  let maxShuttle = 0;
  
  sessionMatches.forEach(m => {
    if (m.id === excludeMatchId) return;
    const nums = listShuttleNumbers(m.shuttleNumbers || "");
    nums.forEach(n => {
      if (n > maxShuttle) maxShuttle = n;
    });
  });
  
  currentNums.forEach(n => {
    if (n > maxShuttle) maxShuttle = n;
  });
  
  return maxShuttle + 1;
}

// สนามที่เลือกไว้ล่าสุด — ใช้เป็นค่าเริ่มต้นของเกมถัดไป (ข้ามเกมที่ไม่ได้ระบุสนาม, สนามต้องยังอยู่ในทีม)
function getLastUsedCourtId() {
  const matches = currentSession?.matches || [];
  const courts = currentSession?.courts || [];
  for (let i = matches.length - 1; i >= 0; i--) {
    const id = matches[i].courtId;
    if (id && courts.some(c => c.id === id)) return id;
  }
  return "";
}

// ช่องเลือกสนามในป๊อปอัปจัดเกม (ไม่บังคับ) — ตัวเลือก = สนามที่เพิ่มไว้ในทีม
function populateMatchCourtSelect(selectedId) {
  const sel = $("fldMatchCourt");
  if (!sel) return;
  const courts = (currentSession?.courts || []).filter(c => c.number || c.startTime || c.endTime);
  const label = (c) => {
    const name = c.number ? `สนาม ${c.number}` : "สนาม —";
    const time = c.startTime && c.endTime ? `${c.startTime}-${c.endTime}` : (c.startTime || c.endTime || "");
    return time ? `${name} · ${time}` : name;
  };
  sel.innerHTML = `<option value="">🏟️ เลือกสนาม</option>` +
    courts.map(c => `<option value="${escapeHtml(c.id)}">🏟️ ${escapeHtml(label(c))}</option>`).join("");
  sel.value = courts.some(c => c.id === selectedId) ? selectedId : "";
  sel.classList.toggle("hidden", courts.length === 0);
}

$("btnAddMatch").addEventListener("click", () => {
  const members = currentSession.members || [];
  if (members.length < 4) return alert("ต้องมีสมาชิกอย่างน้อย 4 คน ถึงจะจัดเกมได้ครับ");
  
  editingMatchId = null;
  matchDraftPlayers = [];
  matchDraftExempts = [];
  
  const isSimple = !!currentSession?.simpleShuttleCount;
  $("fldMatchShuttles").value = isSimple ? "" : String(getNextShuttleNumber());
  
  populateMatchCourtSelect(getLastUsedCourtId());
  $("matchModalTitle").textContent = "🏸 จัดเกมใหม่";
  renderMatchDraft();
  $("matchModal").classList.remove("hidden");
});

// ============================================================
// 🎖️  Skill / Mode helpers (Phase 1-3 of Advance mode feature)
// ============================================================
// Skill: A=5 (เก่งสุด), B=4, C=3, P=2, S=1 (อ่อนสุด)
const SKILL_VALUE = { A: 5, B: 4, C: 3, P: 2, S: 1 };
const SKILL_LEVELS = ["A", "B", "C", "P", "S"];

function isAdvanceMode() {
  if (!currentSession || !Array.isArray(currentSession.members)) return false;
  return currentSession.members.some(m => m && m.skill);
}
function useTeams() { return true; }

function getSkillValue(memberId, members) {
  const m = (members || currentSession?.members || []).find(x => x.id === memberId);
  const s = (m && m.skill) || null;
  return s && SKILL_VALUE[s] ? SKILL_VALUE[s] : 2.5; // unknown → กลางๆ
}

// Check if two players are buddies
function areBuddies(id1, id2, members) {
  const m1 = (members || currentSession?.members || []).find(m => m.id === id1);
  const m2 = (members || currentSession?.members || []).find(m => m.id === id2);
  if (!m1 || !m2) return false;
  return m1.buddyId === id2 || m2.buddyId === id1;
}

// คะแนน skill gap ของ 4 ใน combo — split เป็น 2 vs 2 ทั้ง 3 วิธี เลือก gap ต่ำสุด
function bestSkillSplitGap(ids, members) {
  if (ids.length !== 4) return 0;
  const v = ids.map(id => getSkillValue(id, members));
  const pairs = [
    Math.abs((v[0] + v[1]) - (v[2] + v[3])),
    Math.abs((v[0] + v[2]) - (v[1] + v[3])),
    Math.abs((v[0] + v[3]) - (v[1] + v[2]))
  ];
  return Math.min(...pairs);
}

// คืน split ที่ดีที่สุดของ 4 ids → { teamA, teamB, gap }
// ถ้า teammateCount มี → minimize teammate overlap ก่อน skill gap
function findBestTeamSplit(ids, members, teammateCount) {
  if (ids.length !== 4) return { teamA: ids.slice(0, 2), teamB: ids.slice(2, 4), gap: 0 };
  const splits = [
    { a: [ids[0], ids[1]], b: [ids[2], ids[3]] },
    { a: [ids[0], ids[2]], b: [ids[1], ids[3]] },
    { a: [ids[0], ids[3]], b: [ids[1], ids[2]] }
  ];
  const scored = splits.map(s => {
    const va = getSkillValue(s.a[0], members) + getSkillValue(s.a[1], members);
    const vb = getSkillValue(s.b[0], members) + getSkillValue(s.b[1], members);
    const gap = Math.abs(va - vb);
    let teammateOverlap = 0;
    if (teammateCount) {
      teammateOverlap += (teammateCount[s.a[0]]?.[s.a[1]] || 0);
      teammateOverlap += (teammateCount[s.b[0]]?.[s.b[1]] || 0);
    }
    
    // Add Buddy separation penalty
    let buddyPenalty = 0;
    for (let i = 0; i < 4; i++) {
      for (let j = i + 1; j < 4; j++) {
        const idI = ids[i];
        const idJ = ids[j];
        if (areBuddies(idI, idJ, members)) {
          const separated = (s.a.includes(idI) && s.b.includes(idJ)) || (s.b.includes(idI) && s.a.includes(idJ));
          if (separated) {
            buddyPenalty += 99999;
          }
        }
      }
    }
    
    return { teamA: s.a, teamB: s.b, gap: gap + buddyPenalty, teammateOverlap, strA: va, strB: vb };
  });
  // ลำดับความสำคัญ: teammateOverlap ↑ → gap ↑ → สุ่ม (กันได้ split เดิมซ้ำๆ)
  scored.sort((x, y) => {
    if (x.teammateOverlap !== y.teammateOverlap) return x.teammateOverlap - y.teammateOverlap;
    if (x.gap !== y.gap) return x.gap - y.gap;
    return Math.random() - 0.5;
  });
  return scored[0];
}

// ---------- Match scoring helpers (shared by renderMatchDraft + auto-draft) ----------
// คำนวณคะแนนของชุด N คน (ปกติ N=4) เพื่อใช้ในการแนะนำและสุ่ม
//   balance = ผลรวมเกมส่วนเกินจาก minGames (ยิ่งน้อย = ทุกคนเล่นเท่าๆ กัน)
//   max     = คู่ที่จับกันมากสุดในชุด (ยิ่งน้อย = ไม่สร้างคู่ที่ซ้ำหนัก)
//   unmet   = จำนวนคู่ในชุดที่ยังไม่เคยจับกันมาก่อน (ยิ่งมาก = สร้างคู่ใหม่ๆ)
//   sum     = ผลรวม partner overlap ทุกคู่ (tiebreaker)
function scoreMatchCombo(ids, gamesPlayed, partnerCount, minGames, opts) {
  let sum = 0, max = 0, unmet = 0;
  const n = ids.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const o = (partnerCount[ids[i]] && partnerCount[ids[i]][ids[j]]) || 0;
      sum += o;
      if (o > max) max = o;
      if (o === 0) unmet++;
    }
  }
  const balance = ids.reduce((acc, id) => acc + (gamesPlayed[id] - minGames), 0);
  
  // ใน Advance mode → คะแนน skillGap = gap ของ best 2v2 split ในชุดนี้
  let skillGap = 0;
  if (opts && opts.advanceMode && n === 4) {
    skillGap = bestSkillSplitGap(ids, opts.members);
  }
  
  // ใน Buddy system → prioritized buddy pairing in auto draft
  let buddyImbalance = 0;
  if (opts && opts.members && n === 4) {
    ids.forEach(id => {
      const m = (opts.members || []).find(x => x.id === id);
      if (m) {
        const buddyId = m.buddyId 
          ? m.buddyId 
          : (opts.members || []).find(x => x.buddyId === m.id)?.id || null;
        if (buddyId) {
          // m has a buddy. Check if the buddy is registered in this session and NOT paid (eligible to play)
          const buddyExists = (opts.members || []).some(x => x.id === buddyId && !x.isPaid);
          if (buddyExists) {
            const buddyInCombo = ids.includes(buddyId);
            if (!buddyInCombo) {
              // One buddy is selected but the other is left behind on the bench!
              buddyImbalance += 10; // add a penalty to avoid splitting buddies
            }
          }
        }
      }
    });
  }
  
  let teamImbalance = 0;
  
  return { balance, max, unmet, sum, skillGap, teamImbalance, buddyImbalance };
}

// เปรียบเทียบ score: buddyImbalance ↓ (ถ้ามี) → balance ↑ → max ↑ → skillGap ↑ (Advance only) → unmet ↓ → sum ↑
function compareScores(x, y) {
  if ((x.buddyImbalance || 0) !== (y.buddyImbalance || 0)) {
    return (x.buddyImbalance || 0) - (y.buddyImbalance || 0);
  }
  if ((x.teamImbalance || 0) !== (y.teamImbalance || 0)) {
    return (x.teamImbalance || 0) - (y.teamImbalance || 0);
  }
  if (x.balance !== y.balance) return x.balance - y.balance;
  if (x.max !== y.max) return x.max - y.max;
  // skillGap มีค่าเฉพาะ Advance — ถ้าเป็น 0 ทั้งคู่ก็ไม่กระทบลำดับ
  if ((x.skillGap || 0) !== (y.skillGap || 0)) return (x.skillGap || 0) - (y.skillGap || 0);
  if (x.unmet !== y.unmet) return y.unmet - x.unmet;
  return x.sum - y.sum;
}

// หา "ชุดที่ดีที่สุด" สำหรับเติมที่นั่ง slotsNeeded ที่เหลือ โดยมี fixedIds ที่ถูกเลือกไว้แล้ว
// deterministic = true → เลือกแบบคงที่ (สำหรับ UI), false → สุ่มในกลุ่มเสมอ (สำหรับ Auto Draft)
function findOptimalAddition(availableMembers, fixedIds, slotsNeeded, gamesPlayed, partnerCount, minGames, deterministic, opts) {
  if (slotsNeeded <= 0) return [];
  const ids = availableMembers.map(m => m.id);
  if (ids.length < slotsNeeded) return ids.slice();

  const combos = [];
  const picked = [];

  function recurse(start) {
    if (picked.length === slotsNeeded) {
      const combined = fixedIds.concat(picked);
      const sc = scoreMatchCombo(combined, gamesPlayed, partnerCount, minGames, opts);
      combos.push({ pickedIds: picked.slice(), ...sc });
      return;
    }
    const remaining = slotsNeeded - picked.length;
    for (let i = start; i <= ids.length - remaining; i++) {
      picked.push(ids[i]);
      recurse(i + 1);
      picked.pop();
    }
  }
  recurse(0);

  combos.sort(compareScores);
  const best = combos[0];
  const tied = combos.filter(c =>
    c.balance === best.balance && c.max === best.max &&
    c.unmet === best.unmet && c.sum === best.sum &&
    (c.teamImbalance || 0) === (best.teamImbalance || 0) &&
    (c.buddyImbalance || 0) === (best.buddyImbalance || 0) &&
    (c.skillGap || 0) === (best.skillGap || 0)
  );

  if (deterministic) {
    // tie-break แบบคงที่ — เรียง id ที่ sort แล้วเป็น string
    tied.sort((a, b) => {
      const ak = a.pickedIds.slice().sort().join('|');
      const bk = b.pickedIds.slice().sort().join('|');
      return ak < bk ? -1 : ak > bk ? 1 : 0;
    });
    return tied[0].pickedIds;
  } else {
    return tied[Math.floor(Math.random() * tied.length)].pickedIds;
  }
}

// อัปเดต info badges ใน header ของ match modal — เกมที่ X + ลูกล่าสุด #Y
function updateMatchModalInfo() {
  const allMatches = currentSession?.matches || [];

  // คำนวณ "เกมที่ X"
  // - สร้างใหม่ → matches.length + 1
  // - แก้ไข → index ของเกมนั้น + 1
  let gameNum;
  if (editingMatchId) {
    const idx = allMatches.findIndex(m => m.id === editingMatchId);
    gameNum = idx >= 0 ? idx + 1 : allMatches.length;
  } else {
    gameNum = allMatches.length + 1;
  }
  const gameNumEl = $("matchModalGameNum");
  if (gameNumEl) gameNumEl.textContent = gameNum;

  // หาเบอร์ลูกล่าสุดที่เคยใช้ (max number ในเกมทั้งหมด ยกเว้นเกมที่กำลังแก้)
  const otherMatches = allMatches.filter(m => m.id !== editingMatchId);
  let maxShuttle = null;
  otherMatches.forEach(m => {
    const nums = listShuttleNumbers(m.shuttleNumbers || "");
    nums.forEach(n => {
      if (maxShuttle === null || n > maxShuttle) maxShuttle = n;
    });
  });

  const lastShuttleWrap = $("matchModalLastShuttle");
  const lastShuttleNumEl = $("matchModalLastShuttleNum");
  if (maxShuttle !== null && lastShuttleWrap && lastShuttleNumEl) {
    lastShuttleNumEl.textContent = maxShuttle;
    lastShuttleWrap.classList.remove("hidden");
  } else {
    lastShuttleWrap?.classList.add("hidden");
  }
}

function renderMatchDraft() {
  const allMembers = currentSession.members || [];
  const selectedDiv = $("selectedPlayers");
  const availableDiv = $("availablePlayers");

  // อัปเดตข้อมูลฉลาก (Label) และ placeholder ของช่องกรอกลูกแบดแบบไดนามิกตามโหมดระบบนับลูกแบด
  const isSimple = !!currentSession?.simpleShuttleCount;
  const lblShuttles = $("lblMatchShuttles");
  const fldShuttles = $("fldMatchShuttles");
  const stepperContainer = $("matchShuttlesStepper");
  const stepperDisplay = $("displayMatchShuttles");
  
  if (lblShuttles && fldShuttles) {
    if (stepperContainer) {
      stepperContainer.classList.remove("hidden");
    }
    if (isSimple) {
      lblShuttles.textContent = "จำนวนลูกแบดที่ใช้ในเกมนี้ (กดปุ่มบวกลบได้เลย)";
      fldShuttles.classList.add("hidden");
      if (stepperDisplay) {
        let count = parseInt(fldShuttles.value, 10);
        if (isNaN(count) || count < 0) {
          count = 1;
          fldShuttles.value = "1";
        }
        stepperDisplay.textContent = count;
      }
    } else {
      lblShuttles.textContent = "เบอร์ลูกแบดที่ใช้ในเกมนี้ (ระบุเบอร์ลูก เช่น 1, 2 หรือ 1-3)";
      fldShuttles.classList.remove("hidden");
      fldShuttles.placeholder = "เว้นว่างได้ถ้าไม่ระบุ";
      fldShuttles.type = "text";
      if (stepperDisplay) {
        const nums = listShuttleNumbers(fldShuttles.value);
        stepperDisplay.textContent = nums.length;
      }
    }
  }

  // อัปเดต header info ทุกครั้งที่ render
  updateMatchModalInfo();

  // ----- Compute stats (ยกเว้นเกมที่กำลังแก้ไข) -----
  const matches = (currentSession.matches || []).filter(m => m.id !== editingMatchId);
  const matchesCount = matches.length;

  const gamesPlayed = {};
  const partnerCount = {}; // partnerCount[a][b] = ครั้งที่ a เคยอยู่ทีมเดียวกับ b
  const lastMatchIndex = {};
  allMembers.forEach(m => {
    gamesPlayed[m.id] = 0;
    partnerCount[m.id] = {};
    lastMatchIndex[m.id] = -1;
  });

  matches.forEach((match, idx) => {
    const pIds = match.players || [match.a1, match.a2, match.b1, match.b2].filter(Boolean);
    pIds.forEach(id => {
      if (gamesPlayed[id] !== undefined) {
        gamesPlayed[id]++;
        lastMatchIndex[id] = idx;
      }
    });
    for (let i = 0; i < pIds.length; i++) {
      for (let j = i + 1; j < pIds.length; j++) {
        const a = pIds[i], b = pIds[j];
        if (partnerCount[a] && partnerCount[b]) {
          partnerCount[a][b] = (partnerCount[a][b] || 0) + 1;
          partnerCount[b][a] = (partnerCount[b][a] || 0) + 1;
        }
      }
    }
  });

  // ----- Selected players (กล่องบน) -----
  const useT = useTeams();
  const selectedBox = $("selectedPlayersBox");
  const teamBoxes = $("teamBoxes");

  // Ensure matchDraftPlayers has exactly 4 elements to preserve slot positions
  while (matchDraftPlayers.length < 4) {
    matchDraftPlayers.push(null);
  }

  const activeCount = matchDraftPlayers.filter(Boolean).length;
  $("selPlayerCount").textContent = activeCount;

  if (useT) {
    selectedBox?.classList.add("hidden");
    teamBoxes?.classList.remove("hidden");
    
    // Render Team A Slot 0 & 1
    let teamAHtml = "";
    let countA = 0;
    const teamAPlayers = [];
    [0, 1].forEach(slotIdx => {
      const id = matchDraftPlayers[slotIdx];
      if (id) {
        countA++;
        teamAPlayers.push(id);
        const m = allMembers.find(x => x.id === id);
        if (m) {
          const skillBadge = `<span class="bg-rose-700 text-white font-extrabold rounded px-1.5 py-0.5 text-[9px] shrink-0" title="ระดับมือ">${m.skill || '?'}</span>`;
          const isExempt = matchDraftExempts.includes(id);
          teamAHtml += `
            <div class="inline-flex items-center bg-rose-500 text-white text-xs font-semibold rounded-full shadow-sm ring-2 ${isExempt ? 'ring-amber-400 ring-offset-2' : 'ring-rose-300 dark:ring-rose-900/50 ring-offset-1'} pr-1.5 pl-3 py-0.5 gap-1.5 shrink-0">
              <span class="truncate max-w-[65px] ${isExempt ? 'text-amber-200 line-through font-normal' : ''}">${escapeHtml(m.name)}</span>
              ${skillBadge}
              <button data-draft-id="${id}" class="hover:bg-rose-600 rounded-full w-4 h-4 flex items-center justify-center font-bold text-[10px] shrink-0" title="เอาออกจากทีม A">✕</button>
            </div>
          `;
        }
      } else {
        // Dotted empty placeholder
        teamAHtml += `<div class="px-3 py-1.5 border border-dashed border-rose-300 dark:border-rose-800 text-rose-400 dark:text-rose-600/70 text-xs rounded-full cursor-default select-none font-medium flex items-center justify-center shrink-0 w-28">ว่าง (Slot ${slotIdx + 1})</div>`;
      }
    });
    $("teamAPlayers").innerHTML = `<div class="flex flex-wrap gap-2">${teamAHtml}</div>`;
    $("teamACount").textContent = countA;
    
    // Render Team B Slot 2 & 3
    let teamBHtml = "";
    let countB = 0;
    const teamBPlayers = [];
    [2, 3].forEach(slotIdx => {
      const id = matchDraftPlayers[slotIdx];
      if (id) {
        countB++;
        teamBPlayers.push(id);
        const m = allMembers.find(x => x.id === id);
        if (m) {
          const skillBadge = `<span class="bg-sky-700 text-white font-extrabold rounded px-1.5 py-0.5 text-[9px] shrink-0" title="ระดับมือ">${m.skill || '?'}</span>`;
          const isExempt = matchDraftExempts.includes(id);
          teamBHtml += `
            <div class="inline-flex items-center bg-sky-500 text-white text-xs font-semibold rounded-full shadow-sm ring-2 ${isExempt ? 'ring-amber-400 ring-offset-2' : 'ring-sky-300 dark:ring-sky-900/50 ring-offset-1'} pr-1.5 pl-3 py-0.5 gap-1.5 shrink-0">
              <span class="truncate max-w-[65px] ${isExempt ? 'text-amber-200 line-through font-normal' : ''}">${escapeHtml(m.name)}</span>
              ${skillBadge}
              <button data-draft-id="${id}" class="hover:bg-sky-600 rounded-full w-4 h-4 flex items-center justify-center font-bold text-[10px] shrink-0" title="เอาออกจากทีม B">✕</button>
            </div>
          `;
        }
      } else {
        // Dotted empty placeholder
        teamBHtml += `<div class="px-3 py-1.5 border border-dashed border-sky-300 dark:border-sky-800 text-sky-400 dark:text-sky-600/70 text-xs rounded-full cursor-default select-none font-medium flex items-center justify-center shrink-0 w-28">ว่าง (Slot ${slotIdx - 1})</div>`;
      }
    });
    $("teamBPlayers").innerHTML = `<div class="flex flex-wrap gap-2">${teamBHtml}</div>`;
    $("teamBCount").textContent = countB;
    
    // Calculate strengths
    const getTeamStrength = (playerIds) => {
      return playerIds.reduce((sum, id) => sum + getSkillValue(id, allMembers), 0);
    };
    const strA = getTeamStrength(teamAPlayers);
    const strB = getTeamStrength(teamBPlayers);
    
    $("teamAStrength").textContent = `Strength: ${strA.toFixed(1)}`;
    $("teamBStrength").textContent = `Strength: ${strB.toFixed(1)}`;

    // Update team-level exempt buttons UI (บวกลูก: team who carries the fee)
    const isExemptA = teamAPlayers.length > 0 && teamAPlayers.every(id => matchDraftExempts.includes(id));
    const isExemptB = teamBPlayers.length > 0 && teamBPlayers.every(id => matchDraftExempts.includes(id));

    const btnExemptA = $("btnExemptTeamA");
    if (btnExemptA) {
      if (isExemptB) {
        btnExemptA.className = "px-2.5 py-0.5 rounded-full text-[10px] font-extrabold transition-all active:scale-95 bg-amber-400 dark:bg-amber-500 text-slate-900 shadow-sm ring-2 ring-amber-400 dark:ring-amber-500 ring-offset-1 dark:ring-offset-slate-950 flex items-center gap-0.5";
        btnExemptA.title = "ยกเลิก บวกลูกทีม A (ทีม A รับผิดชอบ) 🏸";
      } else {
        btnExemptA.className = "px-2.5 py-0.5 rounded-full text-[10px] font-bold transition-all active:scale-95 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-400 dark:text-slate-500 hover:text-slate-600 hover:bg-slate-50 dark:hover:bg-slate-800 shadow-sm flex items-center gap-0.5";
        btnExemptA.title = "บวกลูกทีม A (ทีม A รับผิดชอบค่าลูกทั้งหมด) 🏸";
      }
    }

    const btnExemptB = $("btnExemptTeamB");
    if (btnExemptB) {
      if (isExemptA) {
        btnExemptB.className = "px-2.5 py-0.5 rounded-full text-[10px] font-extrabold transition-all active:scale-95 bg-amber-400 dark:bg-amber-500 text-slate-900 shadow-sm ring-2 ring-amber-400 dark:ring-amber-500 ring-offset-1 dark:ring-offset-slate-950 flex items-center gap-0.5";
        btnExemptB.title = "ยกเลิก บวกลูกทีม B (ทีม B รับผิดชอบ) 🏸";
      } else {
        btnExemptB.className = "px-2.5 py-0.5 rounded-full text-[10px] font-bold transition-all active:scale-95 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-400 dark:text-slate-500 hover:text-slate-600 hover:bg-slate-50 dark:hover:bg-slate-800 shadow-sm flex items-center gap-0.5";
        btnExemptB.title = "บวกลูกทีม B (ทีม B รับผิดชอบค่าลูกทั้งหมด) 🏸";
      }
    }
  } else {
    selectedBox?.classList.remove("hidden");
    teamBoxes?.classList.add("hidden");
    
    let selHtml = "";
    matchDraftPlayers.forEach(id => {
      if (!id) return;
      const m = allMembers.find(x => x.id === id);
      if (!m) return;
      const skillBadge = `<span class="bg-emerald-700 text-white font-extrabold rounded px-1.5 py-0.5 text-[9px] shrink-0" title="ระดับมือ">${m.skill || '?'}</span>`;
      const isExempt = matchDraftExempts.includes(id);
      const exemptBtn = `
        <button data-act="toggle-exempt" data-player-id="${id}" class="w-4 h-4 flex items-center justify-center rounded-full text-[10px] transition-transform active:scale-95 shrink-0 ${isExempt ? 'bg-amber-400 text-slate-900 font-extrabold' : 'bg-emerald-600 hover:bg-emerald-700 text-white'}" title="${isExempt ? 'จ่ายปกติ' : 'ยกเว้นค่าลูกเกมนี้'}">
          🏸
        </button>
      `;
      selHtml += `
        <div class="inline-flex items-center bg-emerald-500 text-white text-xs font-semibold rounded-full shadow-sm ring-2 ${isExempt ? 'ring-amber-400 ring-offset-2' : 'ring-emerald-300 dark:ring-emerald-900/50 ring-offset-1'} pr-1.5 pl-3 py-0.5 gap-1.5 shrink-0">
          <span class="truncate max-w-[65px] ${isExempt ? 'text-amber-200 line-through font-normal' : ''}">${escapeHtml(m.name)}</span>
          ${skillBadge}
          ${exemptBtn}
          <button data-draft-id="${id}" class="hover:bg-emerald-600 rounded-full w-4 h-4 flex items-center justify-center font-bold text-[10px] shrink-0" title="เอาออก">✕</button>
        </div>
      `;
    });

    if (activeCount === 0) {
      selHtml = `<div class="text-slate-400 text-sm py-4 w-full text-center border-2 border-dashed border-slate-200 dark:border-slate-700 rounded-xl">ยังไม่ได้เลือกผู้เล่น<br><span class="text-xs">แตะชื่อด้านล่างเพื่อดึงลงสนาม</span></div>`;
    } else {
      selHtml = `<div class="flex flex-wrap gap-2">${selHtml}</div>`;
    }
    selectedDiv.innerHTML = selHtml;
  }

  // ----- Available players (รายการแนวตั้ง) -----
  // คนที่จ่ายเงินแล้ว = "ออกจากทีม" → ไม่อยู่ใน pool ให้เลือกจัดเกมใหม่
  // (ประวัติเกมเก่ายังมีชื่ออยู่ ไม่กระทบ — เพราะอ่านจาก currentSession.matches โดยตรง)
  const available = allMembers.filter(m => !matchDraftPlayers.includes(m.id) && !m.isPaid);
  const activeAvailable = available.filter(m => !m.isPaused && !m.hasLeft);
  const pausedAvailable = available.filter(m => m.isPaused || m.hasLeft);

  if (available.length === 0) {
    availableDiv.innerHTML = `<div class="text-slate-400 text-sm py-2 w-full text-center">ไม่มีผู้เล่นเหลือ</div>`;
  } else {
    // Partner overlap กับคนที่เลือกแล้ว (ใช้แสดง pill ในแถว)
    const overlapWithSelected = {}; // { id: { selectedId: count } }
    const totalOverlap = {};
    available.forEach(m => {
      overlapWithSelected[m.id] = {};
      let total = 0;
      matchDraftPlayers.forEach(selId => {
        if (!selId) return;
        const cnt = partnerCount[m.id][selId] || 0;
        if (cnt > 0) overlapWithSelected[m.id][selId] = cnt;
        total += cnt;
      });
      totalOverlap[m.id] = total;
    });

    // ✨ Joint Optimization: หาชุด "คนที่ดีที่สุดที่ควรเพิ่มเข้าที่นั่งที่เหลือ"
    // ใช้ algorithm เดียวกับ Auto Draft → Top ① ② ③ ④ จะตรงกับ Auto Draft เสมอ
    const minGames = Math.min(...allMembers.map(m => gamesPlayed[m.id]));
    const slotsNeeded = 4 - activeCount;
    let topPickIds = new Set();
    if (slotsNeeded > 0) {
      const optimal = findOptimalAddition(
        activeAvailable, matchDraftPlayers.filter(Boolean), slotsNeeded,
        gamesPlayed, partnerCount, minGames, true /* deterministic */,
        { advanceMode: isAdvanceMode(), members: allMembers, useTeams: useTeams() }
      );
      topPickIds = new Set(optimal);
    }

    // เรียงสำหรับการแสดงผล: games asc → totalOverlap asc → restCount desc
    const indivSort = (a, b) => {
      if (gamesPlayed[a.id] !== gamesPlayed[b.id]) return gamesPlayed[a.id] - gamesPlayed[b.id];
      if (totalOverlap[a.id] !== totalOverlap[b.id]) return totalOverlap[a.id] - totalOverlap[b.id];
      const restA = lastMatchIndex[a.id] === -1 ? 9999 : (matchesCount - 1 - lastMatchIndex[a.id]);
      const restB = lastMatchIndex[b.id] === -1 ? 9999 : (matchesCount - 1 - lastMatchIndex[b.id]);
      return restB - restA;
    };

    // แยก Top picks (จาก joint optimization) ออกจาก rest และ paused
    const topPicks = activeAvailable.filter(m => topPickIds.has(m.id)).sort(indivSort);
    const restPicks = activeAvailable.filter(m => !topPickIds.has(m.id)).sort(indivSort);
    const pausedPicks = pausedAvailable.sort(indivSort);

    // map: id → rank ใน top picks (สำหรับ badge ① ② ③ ④)
    const rankMap = new Map();
    topPicks.forEach((m, idx) => rankMap.set(m.id, idx + 1));

    // คำนวณจำนวนเกมที่รอนานสุดในกลุ่ม active เพื่อติดป้าย "รอนานสุด" (Wait-Time Tag)
    const maxActiveRested = activeAvailable.reduce((mx, p) => {
      const li = lastMatchIndex[p.id];
      const r = li === -1 ? matchesCount : (matchesCount - 1 - li);
      return r > mx ? r : mx;
    }, 0);

    const renderRow = (m) => {
      const isTop = rankMap.has(m.id);
      const rank = rankMap.get(m.id) || null;
      const games = gamesPlayed[m.id];
      const lastIdx = lastMatchIndex[m.id];

      // Rest / Wait-Time Tag calculation
      let restHtml;
      if (matchesCount === 0) {
        restHtml = `<span class="text-slate-300 text-sm">—</span>`;
      } else if (lastIdx === -1) {
        // ยังไม่เคยลงเลย — พักมานานกว่าทุกคน
        restHtml = `<span class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-amber-500/20 text-amber-400 border border-amber-400/35 whitespace-nowrap" title="ยังไม่เคยลงสนามในทีมนี้">⏳ รอ ${matchesCount}</span>`;
      } else {
        const rested = matchesCount - 1 - lastIdx;
        if (rested === 0) {
          restHtml = `<span class="text-base" title="เพิ่งลงเกมที่แล้ว">🔥</span>`;
        } else if (rested >= 2 && !m.isPaused && !m.hasLeft && rested === maxActiveRested) {
          restHtml = `<span class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md text-[10px] font-extrabold bg-amber-500/25 text-amber-300 border border-amber-400/50 whitespace-nowrap" title="นั่งรอนานที่สุด (${rested} เกม)">⏳ รอนานสุด·${rested}</span>`;
        } else if (rested >= 2) {
          restHtml = `<span class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-amber-500/15 text-amber-400 whitespace-nowrap" title="พักมา ${rested} เกม">⏳ รอ ${rested}</span>`;
        } else {
          restHtml = `<span class="flex items-center gap-1 text-slate-500 dark:text-slate-400" title="พักมา ${rested} เกม">
              <span class="text-base">🪑</span>
              <span class="font-medium text-slate-700 dark:text-slate-300 tabular-nums">${rested}</span>
            </span>`;
        }
      }

      // Rank badge — top 4 only, or pause/left icon for inactive members
      const rankBadge = isTop
        ? `<span class="w-6 h-6 flex items-center justify-center rounded-full text-xs font-bold bg-emerald-500 text-white flex-shrink-0">${rank}</span>`
        : (m.hasLeft
            ? `<span class="w-6 h-6 flex items-center justify-center text-sm flex-shrink-0" title="กลับก่อน (เลิกเล่นแล้ว)">🏠</span>`
            : (m.isPaused
                ? `<span class="w-6 h-6 flex items-center justify-center text-sm flex-shrink-0" title="พักคิวชั่วคราว">⏸️</span>`
                : `<span class="w-6 h-6 flex-shrink-0"></span>`));

      // Partner pills — แสดงเฉพาะคนที่เคยจับคู่กับคนที่ selected
      let partnerHtml = "";
      const partnerEntries = Object.entries(overlapWithSelected[m.id]);
      if (partnerEntries.length > 0) {
        const pills = partnerEntries
          .sort((a, b) => b[1] - a[1]) // มากสุดก่อน
          .map(([selId, cnt]) => {
            const selMember = allMembers.find(x => x.id === selId);
            const partnerName = selMember ? selMember.name : "?";
            const color = cnt >= 3
              ? "bg-rose-100 dark:bg-rose-900/30 text-rose-700 dark:text-rose-400"
              : cnt === 2
                ? "bg-amber-100 dark:bg-amber-900/30 text-amber-800 dark:text-amber-300"
                : "bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-300";
            return `<span class="${color} px-1.5 py-0.5 rounded-md text-[11px] font-semibold whitespace-nowrap">${escapeHtml(partnerName)}·${cnt}</span>`;
          })
          .join('');
        partnerHtml = `<div class="flex flex-wrap items-center gap-1 w-full pl-8 mt-1.5">${pills}</div>`;
      }

      const rowClass = isTop
        ? "bg-emerald-50/50 dark:bg-emerald-900/10 border-l-4 border-emerald-500"
        : (m.hasLeft
            ? "bg-slate-100/60 dark:bg-slate-900/40 border-l-4 border-slate-400/50 opacity-60"
            : (m.isPaused
                ? "bg-amber-50/20 dark:bg-amber-950/10 border-l-4 border-amber-400/50 opacity-70"
                : "bg-white dark:bg-slate-800 border-l-4 border-transparent"));

      const nameClass = isTop
        ? "font-semibold text-slate-800 dark:text-slate-100"
        : ((m.isPaused || m.hasLeft)
            ? "font-medium text-slate-500 dark:text-slate-400"
            : "font-medium text-slate-700 dark:text-slate-300");

      // ระดับมือในหน้าจัดเกม = ดูอย่างเดียว (ตั้งได้จากรายชื่อสมาชิก) — แตะแล้วเพิ่ม/เอาออกเหมือนแตะชื่อ
      // กันกดเพิ่มคนลงเกมแล้วเด้งไปหน้าปรับระดับมือ (2026-11-15)
      const skillBadge = m.skill
        ? `<button data-draft-id="${m.id}" class="text-[9px] px-1.5 py-0.5 rounded shrink-0 bg-indigo-100 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-400 font-extrabold" title="ระดับมือ">${m.skill}</button>`
        : "";

      return `
        <div class="w-full px-3 py-2 flex flex-col gap-1 border-b border-slate-100 dark:border-slate-800 last:border-0 hover:bg-slate-50/50 dark:hover:bg-slate-700/20 transition-colors ${rowClass}">
          <div class="w-full flex items-center justify-between gap-2">
            <button data-draft-id="${m.id}" class="flex-1 text-left flex items-center gap-2 min-w-0 py-1">
              ${rankBadge}
              <span class="${nameClass} truncate">${escapeHtml(m.name)}</span>
              ${(() => {
                const buddy = m.buddyId 
                  ? allMembers.find(x => x.id === m.buddyId) 
                  : allMembers.find(x => x.buddyId === m.id);
                if (buddy) {
                  return `<span class="text-[9px] px-1.5 py-0.25 bg-emerald-100 dark:bg-emerald-900/50 text-emerald-700 dark:text-emerald-300 font-extrabold rounded shrink-0">🤝 ${escapeHtml(buddy.name)}</span>`;
                }
                return "";
              })()}
              ${m.excludeAllShuttles ? `<span class="text-[9px] px-1.5 py-0.25 bg-sky-100 dark:bg-sky-900/50 text-sky-700 dark:text-sky-300 font-extrabold rounded shrink-0">🏸 ฟรีค่าลูก</span>` : ''}
              ${(!m.excludeAllShuttles && m.shuttlesExcluded > 0) ? `<span class="text-[9px] px-1.5 py-0.25 bg-sky-50 dark:bg-sky-900/30 text-sky-600 dark:text-sky-400 font-extrabold rounded shrink-0">🏸 ยกเว้น ${m.shuttlesExcluded} ลูก</span>` : ''}
            </button>
            
            <div class="flex items-center gap-1.5 shrink-0">
              ${skillBadge}
              
              <span class="flex items-center gap-0.5 text-xs text-slate-400">
                <span>🏸</span>
                <span class="font-bold text-slate-700 dark:text-slate-300 tabular-nums w-4 text-right">${games}</span>
              </span>
              <span class="flex items-center text-xs shrink-0">${restHtml}</span>
            </div>
          </div>
          ${partnerHtml}
        </div>
      `;
    };

    const topRowsHtml = topPicks.map(renderRow).join('');
    const restRowsHtml = restPicks.map(renderRow).join('');
    const pausedRowsHtml = pausedPicks.map(renderRow).join('');

    // ถ้ามีทั้ง Top และ Rest → ใส่ section header เล็กๆ คั่น
    const restSection = restPicks.length > 0
      ? `<div class="px-3 py-1.5 text-[10px] font-semibold text-slate-400 bg-slate-50 dark:bg-slate-900/50 uppercase tracking-wide border-t border-slate-200 dark:border-slate-700">อื่นๆ</div>${restRowsHtml}`
      : '';

    // ถ้ามีคนถูกพักคิว → แสดง section พักคิว
    const pausedSection = pausedPicks.length > 0
      ? `<div class="px-3 py-1.5 text-[10px] font-semibold text-amber-600 dark:text-amber-500 bg-amber-50/50 dark:bg-amber-950/20 uppercase tracking-wide border-t border-amber-200 dark:border-amber-900/30 flex items-center gap-1"><span>⏸️</span> สมาชิกที่พักคิว</div>${pausedRowsHtml}`
      : '';

    availableDiv.innerHTML = `<div class="bg-white dark:bg-slate-800 rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
      <div class="divide-y divide-slate-100">${topRowsHtml}</div>
      ${restSection ? `<div class="divide-y divide-slate-100">${restSection}</div>` : ''}
      ${pausedSection ? `<div class="divide-y divide-slate-100">${pausedSection}</div>` : ''}
    </div>`;
  }
  
  $("btnSaveMatch").disabled = activeCount !== 4;
  $("btnSaveMatch").className = activeCount === 4
    ? "text-xs bg-emerald-600 hover:bg-emerald-700 text-white px-2.5 py-1.5 rounded-lg font-bold shadow-sm flex items-center gap-1 transition-all active:scale-95 shrink-0"
    : "text-xs bg-slate-200 dark:bg-slate-700 text-slate-400 dark:text-slate-500 px-2.5 py-1.5 rounded-lg font-bold shrink-0 cursor-not-allowed";

  $("matchModal").querySelectorAll("button[data-draft-id]").forEach(btn => {
    btn.addEventListener("click", () => {
      const pid = btn.dataset.draftId;
      if (matchDraftPlayers.includes(pid)) {
        const idx = matchDraftPlayers.indexOf(pid);
        if (idx !== -1) {
          matchDraftPlayers[idx] = null;
          matchDraftExempts = matchDraftExempts.filter(id => id !== pid);
        }
      } else {
        const m = allMembers.find(x => x.id === pid);
        if (!m) return;
        
        let targetIdx = -1;
        if (useT) {
          if (m.team === "A") {
            if (matchDraftPlayers[0] === null) targetIdx = 0;
            else if (matchDraftPlayers[1] === null) targetIdx = 1;
            else if (matchDraftPlayers[2] === null) targetIdx = 2;
            else if (matchDraftPlayers[3] === null) targetIdx = 3;
          } else if (m.team === "B") {
            if (matchDraftPlayers[2] === null) targetIdx = 2;
            else if (matchDraftPlayers[3] === null) targetIdx = 3;
            else if (matchDraftPlayers[0] === null) targetIdx = 0;
            else if (matchDraftPlayers[1] === null) targetIdx = 1;
          } else {
            targetIdx = matchDraftPlayers.findIndex(x => x === null);
          }
        } else {
          targetIdx = matchDraftPlayers.findIndex(x => x === null);
        }
        
        if (targetIdx !== -1) {
          matchDraftPlayers[targetIdx] = pid;
        } else {
          return toast("เลือกได้สูงสุด 4 คนครับ");
        }
      }
      renderMatchDraft();
    });
  });

  // Wire up "toggle-exempt" buttons inside Match Modal
  $("matchModal").querySelectorAll("button[data-act='toggle-exempt']").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation(); // ป้องกันการไปโดนคลิกถอดถอนผู้เล่นหลัก
      const pid = btn.dataset.playerId;
      if (matchDraftExempts.includes(pid)) {
        matchDraftExempts = matchDraftExempts.filter(id => id !== pid);
      } else {
        matchDraftExempts.push(pid);
      }
      renderMatchDraft();
    });
  });

}

$("btnCancelMatch").addEventListener("click", () => $("matchModal").classList.add("hidden"));
$("matchModal").addEventListener("click", e => { if (e.target.id === "matchModal") $("matchModal").classList.add("hidden"); });

$("btnAutoSplit")?.addEventListener("click", () => {
  const original = [...matchDraftPlayers];
  const players = matchDraftPlayers.filter(Boolean);
  if (players.length !== 4) return toast("กรุณาเลือกผู้เล่นให้ครบ 4 คนก่อนครับ");
  
  // Shuffle until we get a different pairing/placement
  let attempts = 0;
  while (attempts < 10) {
    // Fisher-Yates shuffle
    for (let i = players.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [players[i], players[j]] = [players[j], players[i]];
    }
    
    // Check if it's different from the original order
    const isDifferent = players.some((p, idx) => p !== original[idx]);
    if (isDifferent) break;
    attempts++;
  }
  
  matchDraftPlayers = players;
  renderMatchDraft();
  toast("สุ่มสลับตำแหน่ง/ทีมเรียบร้อยครับ 🎲");
});

// ---------- Auto Draft (สุ่มจัดคิว) ----------
const autoDraftBtn = $("btnAutoDraft");
if (autoDraftBtn) {
  autoDraftBtn.addEventListener("click", () => {
    const allMembers = (currentSession && currentSession.members) || [];
    // กันคนที่กำลังเล่นอยู่ในคอร์ดที่ยังไม่กด Done ออกอัตโนมัติ (ยกเว้นเกมที่กำลังแก้ไข)
    const activePlayerIds = new Set();
    (currentSession.matches || []).forEach(m => {
      if (m.finished || m.id === editingMatchId) return;
      (m.players || [m.a1, m.a2, m.b1, m.b2].filter(Boolean)).forEach(pid => activePlayerIds.add(pid));
    });
    // คนที่จ่ายเงินแล้ว พักคิวอยู่ กลับก่อน หรือกำลังเล่นอยู่ในคอร์ดที่ยังไม่จบ = ไม่อยู่ใน pool
    const eligibleMembers = allMembers.filter(m => !m.isPaid && !m.isPaused && !m.hasLeft && !activePlayerIds.has(m.id));
    if (eligibleMembers.length < 4) {
      return toast("ต้องมีสมาชิกที่ว่างพร้อมเล่น (ยังไม่จ่าย ไม่พักคิว ไม่กลับก่อน และไม่อยู่ในเกมที่ยังไม่จบ) อย่างน้อย 4 คน");
    }

    try {
      const allMatches = (currentSession.matches || []).filter(m => m.id !== editingMatchId);
      const gamesPlayed = {};
      const partnerCount = {};      // นับ "เคยอยู่ในเกมเดียวกัน" (รวม opponents)
      const teammateCount = {};     // นับ "เคยเป็นเพื่อนร่วมทีม" (ไม่รวม opponents)
      // ใช้ allMembers สำหรับ initialization (เพื่อให้ score คำนวณถูกต้องถ้ามี edge case
      // ที่คนเคยจ่ายแล้วถูก unmark หลังจัดเกม) — แต่ pool ที่เลือกจะใช้ eligibleMembers
      allMembers.forEach(m => {
        gamesPlayed[m.id] = 0;
        partnerCount[m.id] = {};
        teammateCount[m.id] = {};
      });

      allMatches.forEach(match => {
        const pIds = match.players || [match.a1, match.a2, match.b1, match.b2].filter(Boolean);
        pIds.forEach(id => { if (gamesPlayed[id] !== undefined) gamesPlayed[id]++; });

        // partnerCount = นับทุกคู่ในเกมเดียวกัน (ใช้สำหรับ findOptimalAddition)
        for (let i = 0; i < pIds.length; i++) {
          for (let j = i + 1; j < pIds.length; j++) {
            const a = pIds[i], b = pIds[j];
            if (partnerCount[a] && partnerCount[b]) {
              partnerCount[a][b] = (partnerCount[a][b] || 0) + 1;
              partnerCount[b][a] = (partnerCount[b][a] || 0) + 1;
            }
          }
        }

        // teammateCount = นับเฉพาะคู่ที่อยู่ทีมเดียวกัน (positions 0-1 = ทีม A, 2-3 = ทีม B)
        // ใช้สำหรับ findBestTeamSplit เพื่อให้รู้ว่าใครเคยเป็นคู่ทีมกันบ้าง
        if (pIds.length === 4) {
          [[0, 1], [2, 3]].forEach(([i, j]) => {
            const a = pIds[i], b = pIds[j];
            if (teammateCount[a] && teammateCount[b]) {
              teammateCount[a][b] = (teammateCount[a][b] || 0) + 1;
              teammateCount[b][a] = (teammateCount[b][a] || 0) + 1;
            }
          });
        }
      });

      // minGames คำนวณเฉพาะคนที่ eligible — ไม่งั้นคนจ่ายแล้วที่เล่นน้อยจะดึง balance ผิด
      const minGames = Math.min(...eligibleMembers.map(m => gamesPlayed[m.id]));
      const picked = findOptimalAddition(eligibleMembers, [], 4, gamesPlayed, partnerCount, minGames, false, {
        advanceMode: isAdvanceMode(),
        members: allMembers,
        useTeams: useTeams()
      });

      if (picked && picked.length === 4) {
        if (useTeams()) {
          // ส่ง teammateCount (ไม่ใช่ partnerCount!) เข้าไป
          // เพราะ findBestTeamSplit ต้องการรู้ "ใครเคยเป็นเพื่อนร่วมทีม" ไม่ใช่ "ใครเคยอยู่เกมเดียวกัน"
          const split = findBestTeamSplit(picked, allMembers, teammateCount);
          matchDraftPlayers = [split.teamA[0] || null, split.teamA[1] || null, split.teamB[0] || null, split.teamB[1] || null];
        } else {
          matchDraftPlayers = [...picked];
        }
        renderMatchDraft();
        toast("สุ่มจัดคิวเรียบร้อย ✨");
      }
    } catch (err) {
      console.error("[AutoDraft] Error:", err);
      toast("เกิดข้อผิดพลาดในการสุ่ม");
    }
  });
}

$("btnSaveMatch").addEventListener("click", () => {
  if (matchDraftPlayers.filter(Boolean).length !== 4) return alert("กรุณาเลือกผู้เล่นให้ครบ 4 คน");

  const shuttles = $("fldMatchShuttles").value.trim();
  const matches = [...(currentSession.matches || [])];

  // ตรวจสอบเบอร์ลูกแบดซ้ำ
  const newNumbers = listShuttleNumbers(shuttles);
  if (newNumbers.length > 0) {
    // 1) เบอร์ซ้ำในเกมเดียวกัน
    const seen = new Set();
    const dupesInThis = new Set();
    newNumbers.forEach(n => {
      if (seen.has(n)) dupesInThis.add(n);
      seen.add(n);
    });
    if (dupesInThis.size > 0) {
      return alert(`เบอร์ลูกแบดซ้ำในเกมนี้: ${[...dupesInThis].sort((a, b) => a - b).join(", ")}`);
    }

    // 2) เบอร์ซ้ำกับเกมอื่น (ยกเว้นเกมที่กำลังแก้ไขอยู่)
    const otherUsed = new Map(); // number -> matchIndex (1-based)
    matches.forEach((m, i) => {
      if (m.id === editingMatchId) return;
      listShuttleNumbers(m.shuttleNumbers || "").forEach(n => {
        if (!otherUsed.has(n)) otherUsed.set(n, i + 1);
      });
    });
    const conflicts = [...new Set(newNumbers)].filter(n => otherUsed.has(n));
    if (conflicts.length > 0) {
      const sorted = conflicts.sort((a, b) => a - b);
      const detail = sorted.map(n => `${n} (เกมที่ ${otherUsed.get(n)})`).join(", ");
      return alert(`เบอร์ลูกแบดถูกใช้ในเกมอื่นแล้ว: ${detail}`);
    }
  }

  const finalDraftPlayers = [...matchDraftPlayers];
  const finalDraftExempts = [...matchDraftExempts];

  const courtId = $("fldMatchCourt")?.value || null;   // ไม่เลือก = null
  if (editingMatchId) {
    const editId = editingMatchId;
    saveMatches(arr => arr.map(m => {
      if (m.id !== editId) return m;
      const { a1, a2, b1, b2, ...rest } = m;   // ทิ้ง field รูปแบบเก่า
      return { ...rest, players: finalDraftPlayers, shuttleNumbers: shuttles, exemptPlayers: finalDraftExempts, courtId };
    }));
  } else {
    const newMatch = { id: uid(), players: finalDraftPlayers, shuttleNumbers: shuttles, exemptPlayers: finalDraftExempts, courtId };
    saveMatches(arr => arr.some(m => m.id === newMatch.id) ? arr : [...arr, newMatch]);
  }
  $("matchModal").classList.add("hidden");
});

$("btnViewStats").addEventListener("click", () => {
  const members = currentSession.members || [];
  const matches = currentSession.matches || [];

  // playedWith[id1][id2] = จำนวนเกมที่ id1 และ id2 อยู่ในเกมเดียวกัน
  const stats = {};
  members.forEach(m => { stats[m.id] = { name: m.name, games: 0, playedWith: {} }; });

  matches.forEach(m => {
    const p = m.players || [m.a1, m.a2, m.b1, m.b2].filter(Boolean);
    p.forEach(id1 => {
      if (!stats[id1]) return;
      stats[id1].games++;
      p.forEach(id2 => {
        if (id1 !== id2 && stats[id2]) {
          stats[id1].playedWith[id2] = (stats[id1].playedWith[id2] || 0) + 1;
        }
      });
    });
  });

  // เรียงจากคนที่เล่นน้อยที่สุดก่อน (เพื่อเห็นว่าใครต้องลงเล่นเพิ่ม)
  const sortedIds = Object.keys(stats).sort((a, b) => stats[a].games - stats[b].games);

  let html = "";
  if (matches.length === 0) {
    html = `<p class="text-center text-slate-500 dark:text-slate-400 text-sm py-4">ยังไม่มีข้อมูลสถิติ เริ่มจัดเกมได้เลย</p>`;
  } else {
    sortedIds.forEach(id => {
      const st = stats[id];

      // เรียงคนที่เล่นด้วยจากมาก -> น้อย
      const playedEntries = Object.entries(st.playedWith).sort((a, b) => b[1] - a[1]);

      let chipsHtml = "";
      if (playedEntries.length === 0) {
        chipsHtml = `<span class="text-slate-400 italic">ยังไม่ได้ลงเล่น</span>`;
      } else {
        chipsHtml = playedEntries.map(([pid, count]) => {
          const name = stats[pid] ? stats[pid].name : "?";
          // สีของ badge: เล่นด้วยกันมาก = เขียวเข้ม, น้อย = เทา
          const badgeColor = count >= 3
            ? "bg-emerald-500 text-white"
            : count === 2
              ? "bg-emerald-300 text-emerald-900"
              : "bg-slate-500 text-white";
          return `<span class="inline-flex items-center gap-1 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-full px-2.5 py-1 text-xs">
            <span class="text-slate-700 dark:text-slate-300">${escapeHtml(name)}</span>
            <span class="${badgeColor} text-[10px] font-bold rounded-full px-1.5 min-w-[18px] text-center">${count}</span>
          </span>`;
        }).join("");
      }

      html += `
        <div class="bg-white dark:bg-slate-800 p-3 rounded-xl border border-slate-200 dark:border-slate-700 text-sm">
          <div class="flex justify-between items-center mb-2">
            <span class="font-bold text-slate-800 dark:text-slate-200">${escapeHtml(st.name)}</span>
            <span class="bg-emerald-100 text-emerald-800 dark:text-emerald-300 text-xs px-2.5 py-1 rounded-full font-semibold">🏸 ${st.games} เกม</span>
          </div>
          <div class="text-[10px] text-slate-400 mb-1.5 uppercase tracking-wide font-semibold">เคยเล่นด้วยกัน</div>
          <div class="flex flex-wrap gap-1.5">
            ${chipsHtml}
          </div>
        </div>
      `;
    });
  }
  $("statsContent").innerHTML = html;
  $("statsModal").classList.remove("hidden");
});

$("btnCloseStats").addEventListener("click", () => $("statsModal").classList.add("hidden"));
$("statsModal").addEventListener("click", e => { if (e.target.id === "statsModal") $("statsModal").classList.add("hidden"); });

// Bind Audit Log Modal Events
$("btnViewAuditLog")?.addEventListener("click", () => {
  renderAuditLog();
  $("auditLogModal").classList.remove("hidden");
});
$("btnCloseAuditLog")?.addEventListener("click", () => $("auditLogModal").classList.add("hidden"));
$("btnCloseAuditLogFooter")?.addEventListener("click", () => $("auditLogModal").classList.add("hidden"));
$("auditLogModal")?.addEventListener("click", e => { if (e.target.id === "auditLogModal") $("auditLogModal").classList.add("hidden"); });

// ============================================================
// PAYMENT QR + SLIP UPLOAD
// ============================================================

// ---------- QR decoding (jsQR) ----------
// อ่าน QR จากไฟล์รูป (สลิปที่ user upload)
async function decodeQRFromFile(file) {
  return new Promise((resolve) => {
    if (typeof window.jsQR !== "function") return resolve(null);
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        // Downscale image if too large (max 1000px on either side) to prevent out-of-memory crashes on iOS WebViews/LINE
        let width = img.width;
        let height = img.height;
        const maxDim = 1000;
        if (width > maxDim || height > maxDim) {
          if (width > height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }

        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, width, height);
        try {
          const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const code = window.jsQR(imageData.data, imageData.width, imageData.height);
          resolve(code ? code.data : null);
        } catch (err) {
          console.warn("[decodeQR] failed:", err);
          resolve(null);
        }
      };
      img.onerror = () => resolve(null);
      img.src = e.target.result;
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

// Parse EMVCo TLV string เพื่อหายอดเงิน (tag 54)
// คืน number ถ้าเจอ, null ถ้าไม่ใช่ format นี้หรือไม่มี tag 54
function parseAmountFromEMVQR(qrString) {
  if (!qrString || typeof qrString !== "string") return null;
  // EMVCo TLV ต้องเริ่มด้วย "0002" (Payload Format Indicator tag) + "01" (value length=2)
  // ตามด้วย "01" (value = format version)
  if (!/^00020[12]/.test(qrString)) return null;

  let pos = 0;
  let safetyCounter = 0;
  while (pos < qrString.length - 4 && safetyCounter < 100) {
    safetyCounter++;
    const tag = qrString.substr(pos, 2);
    const lenStr = qrString.substr(pos + 2, 2);
    const len = parseInt(lenStr, 10);
    if (isNaN(len) || len < 0) break;
    const value = qrString.substr(pos + 4, len);
    if (tag === "54") {
      // tag 54 = Transaction Amount
      const amount = parseFloat(value);
      return isNaN(amount) ? null : amount;
    }
    pos += 4 + len;
  }
  return null;
}

// อ่าน QR จาก video frame (live camera scan)
function decodeQRFromVideoFrame(video, canvas) {
  if (typeof window.jsQR !== "function") return null;
  if (!video.videoWidth || !video.videoHeight) return null;
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  try {
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return window.jsQR(imageData.data, imageData.width, imageData.height);
  } catch (err) {
    return null;
  }
}

// ---------- Image compression ----------
// ย่อรูปด้วย HTML5 Canvas → คืน base64 (JPEG)
async function compressImage(file, maxWidth = 800, quality = 0.7) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("อ่านไฟล์ไม่สำเร็จ"));
    reader.onload = (e) => {
      const img = new Image();
      img.onerror = () => reject(new Error("โหลดรูปไม่สำเร็จ"));
      img.onload = () => {
        const canvas = document.createElement("canvas");
        const scale = Math.min(1, maxWidth / img.width);
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

        // 🚀 Adaptive compression — ถ้ายังใหญ่เกิน 700KB → ลด quality ไปเรื่อยๆ
        const TARGET_SIZE = 700 * 1024;  // 700KB
        const MIN_QUALITY = 0.3;
        let currentQuality = quality;
        let dataUrl = canvas.toDataURL("image/jpeg", currentQuality);

        // ขนาด data URL ≈ base64 size * 0.75 ~= file size
        while (dataUrl.length * 0.75 > TARGET_SIZE && currentQuality > MIN_QUALITY) {
          currentQuality = Math.max(MIN_QUALITY, currentQuality - 0.1);
          dataUrl = canvas.toDataURL("image/jpeg", currentQuality);
        }
        resolve(dataUrl);
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  });
}

// ---------- Payment Modal (Join View + Manage View Show-QR) ----------
let paymentMemberIdx = null;
let paymentQRDataUrl = null;        // เก็บ dataURL ปัจจุบันสำหรับปุ่ม Download
let paymentQRMemberName = null;

async function openPaymentModal(memberIdx) {
  if (!currentSession) return;
  const members = currentSession.members || [];
  const m = members[memberIdx];
  if (!m) return;

  paymentMemberIdx = memberIdx;
  paymentQRMemberName = m.name || "member";
  paymentQRDataUrl = null;

  const totals = calcSessionTotals(currentSession);
  const cost = totals.perMember?.[memberIdx] ?? 0;

  $("paymentMemberName").textContent = m.name || "—";
  $("paymentAmount").textContent = fmt(cost) + " ฿";

  // Reset UI
  $("paymentSlipInput").value = "";
  $("paymentUploadLabel").classList.remove("hidden");
  $("paymentUploading").classList.add("hidden");
  $("paymentModal").classList.remove("hidden");

  const wrap = $("paymentQRWrap");
  const noQR = $("paymentNoQR");
  const canvas = $("paymentQRCanvas");
  const imgEl = $("paymentQRImg");
  const modeEl = $("paymentQRMode");
  const btnDownload = $("btnDownloadPaymentQR");

  // ดึง PromptPay ID (โหลด defaults ถ้ายังไม่โหลด)
  if (!globalDefaultsLoaded) {
    try { await loadGlobalDefaults(); } catch (_) {}
  }
  const cfg = getAdminPromptPayConfig();

  // === 1) Dynamic QR (PromptPay) — preferred ===
  if (cfg.id && cost > 0) {
    try {
      // Show canvas, hide img during generation so the browserWebView/LINE WebView paints it 100% successfully
      if (canvas) {
        canvas.classList.remove("hidden");
        imgEl?.classList.add("hidden");
      }

      const dataUrl = await renderPromptPayQR(canvas, cfg.id, cost, cfg.type);
      if (!dataUrl) throw new Error("payload invalid");

      // ALWAYS set the download URL to the local base64 Data URL so programmatic downloads work 100% natively without opening new tabs!
      paymentQRDataUrl = dataUrl;

      // Set image source to base64 Data URL, show image, and hide raw canvas
      if (imgEl) {
        imgEl.src = dataUrl;
        imgEl.classList.remove("hidden");
      }
      if (canvas) {
        canvas.classList.add("hidden");
      }

      if (modeEl) modeEl.textContent = "📱 สแกน QR — ยอดเงินถูกล็อกอัตโนมัติ ✓";
      if (btnDownload) btnDownload.classList.remove("hidden");
      wrap?.classList.remove("hidden");
      noQR?.classList.add("hidden");
      return;
    } catch (err) {
      console.warn("[Payment] Dynamic QR failed, fallback:", err);
      // continue to fallback
    }
  }

  // === 2) Fallback: Static bankQR (per-session image) ===
  if (currentSession.bankQR) {
    if (canvas) canvas.classList.add("hidden");
    if (imgEl) {
      imgEl.src = currentSession.bankQR;
      imgEl.classList.remove("hidden");
    }
    if (modeEl) modeEl.textContent = "📱 สแกน QR — กรุณาใส่ยอดเงินเอง";
    if (btnDownload) btnDownload.classList.add("hidden");  // ไม่ให้โหลด static (มีปุ่มแยกใน Manage อยู่แล้ว)
    wrap?.classList.remove("hidden");
    noQR?.classList.add("hidden");
    return;
  }

  // === 3) No QR at all ===
  wrap?.classList.add("hidden");
  noQR?.classList.remove("hidden");
}

// Download dynamic QR ลงเครื่อง
$("btnDownloadPaymentQR")?.addEventListener("click", () => {
  if (!paymentQRDataUrl) {
    toast("⚠️ ยังไม่มี QR ให้บันทึก");
    return;
  }

  // Intercept if running inside LINE in-app browser to guide user to open in Chrome/Safari
  const isLine = /Line/i.test(navigator.userAgent);
  if (isLine) {
    alert(
      "⚠️ แอป LINE ไม่รองรับการดาวน์โหลดรูปภาพโดยตรง!\n\n" +
      "กรุณาเปิดลิงก์นี้ในเบราว์เซอร์ปกติเพื่อบันทึกรูปภาพ:\n" +
      "• สำหรับ iPhone (iOS): แตะไอคอนรูปเข็มทิศ 🧭 ที่มุมขวาล่างสุด เพื่อเปิดใน Safari\n" +
      "• สำหรับ Android: แตะปุ่มจุด 3 จุด ┇ ที่มุมขวาบนสุด แล้วเลือก 'เปิดด้วยเบราว์เซอร์อื่น' หรือ 'เปิดใน Chrome'"
    );
    return;
  }

  const safeName = (paymentQRMemberName || "member").replace(/[^a-zA-Z0-9ก-๙]/g, "_").slice(0, 25);
  const a = document.createElement("a");
  a.href = paymentQRDataUrl;
  a.download = `PromptPay_${safeName}_${Date.now()}.png`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  toast("💾 บันทึก QR แล้ว");
});

function closePaymentModal() {
  $("paymentModal").classList.add("hidden");
  paymentMemberIdx = null;
}

$("btnClosePaymentModal")?.addEventListener("click", closePaymentModal);
$("paymentModal")?.addEventListener("click", (e) => {
  if (e.target.id === "paymentModal") closePaymentModal();
});

$("paymentSlipInput")?.addEventListener("change", async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file || paymentMemberIdx === null || !currentSession || !currentSessionId) return;
  if (blockIfOffline()) { e.target.value = ""; return; } // ไม่มีเน็ต → ไม่เริ่มอัปโหลด (กันค้าง "กำลังอัปโหลด")

  $("paymentUploadLabel").classList.add("hidden");
  $("paymentUploading").classList.remove("hidden");

  try {
    // 1) decode QR จากไฟล์ "ต้นฉบับ" (ก่อน compress) — ความละเอียดเต็มอ่านง่ายกว่า
    const qrData = await decodeQRFromFile(file);

    // 2) เช็คยอดเงินจาก QR (EMVCo tag 54)
    const totals = calcSessionTotals(currentSession);
    const expectedAmount = totals.perMember?.[paymentMemberIdx] ?? 0;
    const qrAmount = parseAmountFromEMVQR(qrData);

    // ตรวจสอบ 3 case:
    // (a) QR มียอด + ยอดไม่ตรง → Reject ทันที
    // (b) QR ไม่มียอด → confirm กับ user
    // (c) QR มียอด + ตรง → ผ่านอัตโนมัติ
    if (qrAmount !== null && Math.abs(qrAmount - expectedAmount) > 0.01) {
      alert(`❌ ยอดเงินในสลิปไม่ตรง\n\n• ยอดในสลิป: ${qrAmount.toFixed(2)} ฿\n• ยอดที่ต้องจ่าย: ${expectedAmount.toFixed(2)} ฿\n\nกรุณาตรวจสอบและส่งสลิปที่ถูกต้อง`);
      $("paymentUploadLabel").classList.remove("hidden");
      $("paymentUploading").classList.add("hidden");
      $("paymentSlipInput").value = "";
      return;
    }

    if (!qrData) {
      const proceed = confirm("⚠️ ไม่พบ QR Code ในรูปนี้\n\nอาจเป็นเพราะ:\n• รูปไม่ใช่สลิป\n• QR เบลอ/ไม่ชัด\n• สลิปไม่มี QR (ธนาคารบางที่)\n\nยืนยันส่งสลิปนี้?");
      if (!proceed) {
        $("paymentUploadLabel").classList.remove("hidden");
        $("paymentUploading").classList.add("hidden");
        $("paymentSlipInput").value = "";
        return;
      }
    } else if (qrAmount === null) {
      // มี QR แต่ไม่มียอด (URL หรือ format อื่น) — confirm
      const proceed = confirm(`คุณยืนยันว่าโอน ${expectedAmount.toFixed(2)} ฿ ถูกต้องแล้ว?`);
      if (!proceed) {
        $("paymentUploadLabel").classList.remove("hidden");
        $("paymentUploading").classList.add("hidden");
        $("paymentSlipInput").value = "";
        return;
      }
    }

    // 3) compress เพื่อบันทึก — แยกเก็บลง receipts subcollection (กัน main doc เต็ม 1MB)
    const base64 = await compressImage(file, 600, 0.55);

    // 4) บันทึกรูปสลิปลง subcollection (sessions/{id}/receipts/{memberId})
    const targetId = currentSession.members?.[paymentMemberIdx]?.id;
    if (!targetId) throw new Error("ไม่พบ memberId");

    const receiptSaved = await saveReceipt(currentSessionId, targetId, base64);
    if (!receiptSaved) {
      throw new Error("บันทึกรูปสลิปไม่สำเร็จ");
    }

    // 5) Auto-tick: อัปเดต member status (ไม่เก็บรูปใน main doc)
    // แก้เฉพาะคนนี้บนรายการล่าสุดจาก server (มือถือที่เปิดหน้าจ่ายเงินค้างไว้นานอาจข้อมูลเก่า)
    await txUpdateList(doc(db, "sessions", currentSessionId), "members", arr => arr.map(m =>
      m.id === targetId
        ? {
            ...m,
            ...paidFields(true, targetId),
            hasReceipt: true,             // flag → admin เปิดดูสลิปจาก subcollection
            slipQR: qrData || null,
            slipQRAmount: qrAmount !== null ? qrAmount : null
          }
        : m
    ));

    const dupOwner = qrData ? findDuplicateSlipOwner(qrData, targetId) : null;
    if (dupOwner) {
      alert(`⚠️ ตรวจพบสลิป QR ซ้ำ!\n\nสลิปนี้ตรงกับสลิปของ "${dupOwner.name}" ในทีมนี้แล้ว\nกรุณาตรวจสอบกับแอดมินอีกครั้ง`);
    }

    if (qrAmount !== null) {
      toast(`✓ จ่ายเงินเรียบร้อย (ยอดตรง ${qrAmount.toFixed(2)} ฿ ✓)`);
    } else if (qrData) {
      toast("✓ จ่ายเงินเรียบร้อย (พบ QR ✓)");
    } else {
      toast("✓ จ่ายเงินเรียบร้อย");
    }
    closePaymentModal();
  } catch (err) {
    console.error("[Payment] Upload error:", err);
    toast("เกิดข้อผิดพลาดในการอัปโหลด: " + (err.message || err));
    $("paymentUploadLabel").classList.remove("hidden");
    $("paymentUploading").classList.add("hidden");
  }
});

// 🛡️ Duplicate Slip Guard — เช็คว่ามีสมาชิกคนอื่นในทีมนี้ใช้ slipQR เดียวกันอยู่แล้วหรือไม่
function findDuplicateSlipOwner(qrData, excludeMemberId) {
  const clean = (qrData || "").trim();
  if (!clean || !currentSession) return null;
  return (currentSession.members || []).find(
    m => m.id !== excludeMemberId && m.slipQR && String(m.slipQR).trim() === clean
  ) || null;
}

// ---------- Slip Viewer Modal (Admin View) ----------
// signature: openSlipViewer(memberId, memberName, legacySlipImage, slipQR, slipQRAmount)
// - legacySlipImage = รูปที่อาจเก็บไว้ใน member doc (back-compat); ใหม่จะดึงจาก receipts subcollection
async function openSlipViewer(memberId, memberName, legacySlipImage, slipQR, slipQRAmount) {
  $("slipViewerName").textContent = memberName || "—";
  const imgEl = $("slipViewerImg");

  // 1) ใช้ legacy slipImage ก่อน (ถ้ามี) เพื่อโชว์เร็ว
  if (legacySlipImage) {
    imgEl.src = legacySlipImage;
    imgEl.classList.remove("hidden");
  } else {
    imgEl.src = "";
    imgEl.classList.add("hidden");
  }

  $("slipViewerModal").classList.remove("hidden");

  // 2) ดึงรูปจาก receipts subcollection (ใหม่)
  if (memberId && currentSessionId) {
    try {
      const receipt = await getReceipt(currentSessionId, memberId);
      if (receipt && receipt.imageBase64) {
        imgEl.src = receipt.imageBase64;
        imgEl.classList.remove("hidden");
      } else if (!legacySlipImage) {
        // ไม่มีทั้งคู่ — โชว์ข้อความ
        imgEl.classList.add("hidden");
      }
    } catch (err) {
      console.warn("[SlipViewer] fetch receipt failed:", err);
    }
  }
  // แสดง QR text (ถ้ามี) ใต้รูป
  let qrInfoEl = $("slipViewerQRInfo");
  if (!qrInfoEl) {
    qrInfoEl = document.createElement("div");
    qrInfoEl.id = "slipViewerQRInfo";
    qrInfoEl.className = "mt-3 p-3 bg-emerald-50 dark:bg-emerald-900/30 border border-emerald-200 dark:border-emerald-800/50 rounded-lg text-xs break-all";
    imgEl.parentNode.insertBefore(qrInfoEl, imgEl.nextSibling);
  }
  if (slipQR) {
    const dupOwner = findDuplicateSlipOwner(slipQR, memberId);
    const dupBanner = dupOwner
      ? `<div class="mb-2 p-2 rounded-lg bg-rose-100 dark:bg-rose-950/70 border border-rose-300 dark:border-rose-700 text-rose-700 dark:text-rose-300 font-bold text-xs">🚨 ตรวจพบสลิป QR ซ้ำกับ "${escapeHtml(dupOwner.name)}" ในทีมนี้!</div>`
      : "";
    const amountBadge = (slipQRAmount !== null && slipQRAmount !== undefined)
      ? `<div class="mb-2 inline-block bg-emerald-200 dark:bg-emerald-800/50 text-emerald-900 dark:text-emerald-100 px-2 py-1 rounded font-bold text-sm">💰 ยอดในสลิป: ${Number(slipQRAmount).toFixed(2)} ฿ ✓</div>`
      : "";
    qrInfoEl.innerHTML = `
      ${dupBanner}
      <div class="font-bold text-emerald-700 dark:text-emerald-300 mb-1.5">🔍 ข้อมูล QR ที่อ่านได้</div>
      ${amountBadge}
      <div class="font-mono text-emerald-900 dark:text-emerald-200 text-[10px]">${escapeHtml(slipQR)}</div>
      <div class="text-[10px] text-emerald-600 dark:text-emerald-400 mt-2">💡 ใช้ link/code นี้เช็คกับธนาคารเพื่อ verify สลิป</div>`;
    qrInfoEl.classList.remove("hidden");
  } else {
    qrInfoEl.classList.add("hidden");
  }
  $("slipViewerModal").classList.remove("hidden");
}

function closeSlipViewer() {
  $("slipViewerModal").classList.add("hidden");
  $("slipViewerImg").src = "";
}

$("btnCloseSlipViewer")?.addEventListener("click", closeSlipViewer);
$("btnCloseSlipViewer2")?.addEventListener("click", closeSlipViewer);
$("slipViewerModal")?.addEventListener("click", (e) => {
  if (e.target.id === "slipViewerModal") closeSlipViewer();
});

$("btnDownloadSlip")?.addEventListener("click", () => {
  const img = $("slipViewerImg");
  const name = $("slipViewerName").textContent || "slip";
  if (!img.src) return;
  const a = document.createElement("a");
  a.href = img.src;
  a.download = `slip_${name}_${Date.now()}.jpg`;
  a.click();
});

// ---------- Camera QR Scanner (admin/manager scan member's slip QR live) ----------
let cameraStream = null;
let cameraScanInterval = null;
let cameraScanTargetId = null;

async function openCameraScan(memberIdx) {
  if (!currentSession) return;
  const member = currentSession.members?.[memberIdx];
  if (!member) return;

  if (typeof window.jsQR !== "function") {
    return toast("⚠️ Library อ่าน QR โหลดไม่สำเร็จ ลองรีเฟรชหน้า");
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return toast("⚠️ เบราว์เซอร์นี้ไม่รองรับกล้อง");
  }

  cameraScanTargetId = member.id;
  $("cameraScanMemberName").textContent = member.name;
  $("cameraScanStatus").textContent = "⏳ กำลังเปิดกล้อง...";
  $("cameraScanModal").classList.remove("hidden");

  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" } },
      audio: false
    });
    const video = $("cameraScanVideo");
    video.srcObject = cameraStream;
    await video.play();

    $("cameraScanStatus").textContent = "🔍 กำลังสแกน QR...";

    const canvas = document.createElement("canvas");
    let scanning = true;

    cameraScanInterval = setInterval(() => {
      if (!scanning) return;
      const code = decodeQRFromVideoFrame(video, canvas);
      if (code && code.data) {
        scanning = false;
        handleCameraQRDetected(code.data);
      }
    }, 250);

  } catch (err) {
    console.error("[Camera] Error:", err);
    $("cameraScanStatus").textContent = "❌ เปิดกล้องไม่ได้: " + (err.message || err);
    setTimeout(closeCameraScan, 2500);
  }
}

function closeCameraScan() {
  if (cameraScanInterval) {
    clearInterval(cameraScanInterval);
    cameraScanInterval = null;
  }
  if (cameraStream) {
    cameraStream.getTracks().forEach(t => t.stop());
    cameraStream = null;
  }
  const video = $("cameraScanVideo");
  if (video) video.srcObject = null;
  $("cameraScanModal").classList.add("hidden");
  cameraScanTargetId = null;
}

async function handleCameraQRDetected(qrData) {
  if (!cameraScanTargetId || !currentSession || !currentSessionId) {
    closeCameraScan();
    return;
  }

  const member = (currentSession.members || []).find(m => m.id === cameraScanTargetId);
  if (!member) {
    closeCameraScan();
    return;
  }

  // เช็คยอดเงินจาก QR
  const memberIdx = (currentSession.members || []).findIndex(m => m.id === cameraScanTargetId);
  const totals = calcSessionTotals(currentSession);
  const expectedAmount = totals.perMember?.[memberIdx] ?? 0;
  const qrAmount = parseAmountFromEMVQR(qrData);

  // กรณียอดไม่ตรง — ขอ confirm จาก admin (เพราะ admin scan เอง สามารถตัดสินใจได้)
  if (qrAmount !== null && Math.abs(qrAmount - expectedAmount) > 0.01) {
    closeCameraScan();
    const proceed = confirm(`⚠️ ยอดเงินไม่ตรง\n\n• ยอดในสลิป: ${qrAmount.toFixed(2)} ฿\n• ยอดที่ต้องจ่าย: ${expectedAmount.toFixed(2)} ฿\n\nยืนยันรับชำระจาก ${member.name} หรือไม่?`);
    if (!proceed) {
      toast("ยกเลิก — ยอดไม่ตรง");
      return;
    }
    // admin ยืนยันแล้ว → ดำเนินการต่อ
    await saveCameraScanResult(member, qrData, qrAmount);
    return;
  }

  $("cameraScanStatus").textContent = qrAmount !== null
    ? `✓ พบ QR — ยอด ${qrAmount.toFixed(2)} ฿ ตรง! กำลังบันทึก...`
    : `✓ พบ QR! กำลังบันทึก...`;

  await saveCameraScanResult(member, qrData, qrAmount);
}

async function saveCameraScanResult(member, qrData, qrAmount) {
  if (blockIfOffline()) {
    if ($("cameraScanStatus")) $("cameraScanStatus").textContent = OFFLINE_SAVE_MSG;
    setTimeout(closeCameraScan, 2500);
    return;
  }
  try {
    await txUpdateList(doc(db, "sessions", currentSessionId), "members", arr => arr.map(m =>
      m.id === member.id
        ? { ...m, ...paidFields(true, member.id), slipQR: qrData, slipQRAmount: qrAmount !== null ? qrAmount : null }
        : m
    ));
    const dupOwner = qrData ? findDuplicateSlipOwner(qrData, member.id) : null;
    if (dupOwner) {
      alert(`⚠️ ระวัง! สลิปนี้ซ้ำกับ "${dupOwner.name}" ในทีมนี้\nกรุณาตรวจสอบสลิปอีกครั้ง`);
    }
    const amountMsg = qrAmount !== null ? ` · ยอด ${qrAmount.toFixed(2)} ฿ ✓` : "";
    toast(`✓ ${member.name} จ่ายแล้ว${amountMsg}`);
    closeCameraScan();
  } catch (err) {
    console.error("[CameraScan] Save error:", err);
    $("cameraScanStatus").textContent = "❌ บันทึกไม่สำเร็จ: " + (err.message || err);
    setTimeout(closeCameraScan, 2500);
  }
}

$("btnCloseCameraScan")?.addEventListener("click", closeCameraScan);

// ============================================================
// JOIN VIEW
// ============================================================
let joinUnsubscribe = null;
let previousJoinMembers = null;  // เปรียบเทียบเพื่อ detect คนใหม่

async function setupJoinView(id) {
  $("joinFormSection").classList.remove("hidden");
  $("joinSuccessSection").classList.add("hidden");
  $("fldJoinName").value = "";
  $("joinSessionName").textContent = "กำลังโหลด...";
  $("joinSessionDate").textContent = "";
  $("joinCount").textContent = "0";
  $("joinMembersList").innerHTML = "";
  previousJoinMembers = null;  // reset เมื่อเปิด join view ใหม่

  if (joinUnsubscribe) { joinUnsubscribe(); joinUnsubscribe = null; }

  try {
    const ref = doc(db, "sessions", id);
    // Subscribe to live updates immediately
    joinUnsubscribe = onSnapshot(ref, (docSnap) => {
      if (!docSnap.exists()) {
        $("joinSessionName").textContent = "ไม่พบทีมนี้ หรือถูกลบไปแล้ว";
        $("joinFormSection").classList.add("hidden");
        return;
      }
      const s = docSnap.data();
      currentSession = { id: docSnap.id, ...s }; // เก็บใส่ตัวแปรโกลบอลให้ปุ่มแชร์เข้าถึงได้

      // 🔔 Detect คนเพิ่งเข้าร่วม (ยกเว้นตัวเองที่เพิ่งกดลงชื่อ)
      const currentMembers = s.members || [];
      if (previousJoinMembers !== null) {
        const newcomers = findNewMembers(previousJoinMembers, currentMembers, mySubmittedJoinIds);
        newcomers.forEach(m => notifyNewMember(m.name || "ใครบางคน"));
      }
      previousJoinMembers = currentMembers.map(m => ({ id: m.id }));

      $("joinSessionName").textContent = s.location || "ทีมแบดมินตัน";
      $("joinSessionDate").textContent = s.date ? formatDate(s.date) : "";

      // 📍 Google Maps navigation button
      const mapBtn = $("btnJoinMapLink");
      if (mapBtn) {
        const url = (s.mapUrl || "").trim();
        const mName = (s.mapName || "").trim();
        const lbl = $("joinMapLinkLabel");
        if (lbl) lbl.textContent = mName ? `นำทางไป ${mName}` : "นำทางไปสนาม (Google Maps)";
        if (/^https?:\/\//i.test(url)) {
          mapBtn.href = url;
          mapBtn.classList.remove("hidden");
        } else {
          mapBtn.href = "#";
          mapBtn.classList.add("hidden");
        }
      }

      // Render courts info — ซ่อนเมื่อทีมปิดแล้ว (ไม่จำเป็นต้องดูสนามอีก)
      const courtsSection = $("joinCourtsSection");
      const courtsListEl = $("joinCourtsList");
      const courts = (s.courts || []).filter(c => c.number || c.startTime || c.endTime);
      const sessionClosed = s.status === "closed";
      const joinTitleEl = $("joinViewTitle");
      if (joinTitleEl) {
        joinTitleEl.textContent = sessionClosed ? "Payment Summary" : "Join the Squad";
      }
      const sharePublicLbl = $("btnShareJoinPublicLabel");
      if (sharePublicLbl) {
        sharePublicLbl.textContent = sessionClosed
          ? "แชร์ลิงก์ค่าใช้จ่ายให้เพื่อน"
          : "แชร์ลิงก์ชวนเพื่อนมาตีด้วยกัน";
      }
      if (courtsSection && courtsListEl) {
        if (courts.length === 0 || sessionClosed) {
          courtsSection.classList.add("hidden");
        } else {
          courtsSection.classList.remove("hidden");
          courtsListEl.innerHTML = courts.map(c => {
            const num = c.number ? `สนาม ${escapeHtml(c.number)}` : "สนาม —";
            let timeStr = "";
            if (c.startTime && c.endTime) timeStr = `${c.startTime} - ${c.endTime}`;
            else if (c.startTime) timeStr = `เริ่ม ${c.startTime}`;
            else if (c.endTime) timeStr = `ถึง ${c.endTime}`;
            return `<li class="flex items-center gap-2">
              <span class="font-semibold text-slate-800 dark:text-slate-200">${num}</span>
              ${timeStr ? `<span class="text-xs text-slate-500 dark:text-slate-400">🕐 ${timeStr}</span>` : ""}
            </li>`;
          }).join("");
        }
      }

// --- Render members + payment info ---
      const mems = s.members || [];
      $("joinCount").textContent = mems.length;

      const isClosed = s.status === "closed";
      const regClosed = !!s.registrationClosed && !isClosed;  // ปิดรับเฉยๆ (Court ยังเปิด)
      const totals = calcSessionTotals(s);

      const closedBanner = $("joinClosedBanner");
      const paySection = $("joinPaymentSection");
      const totalDueBox = $("joinTotalDueBox");
      const formSection = $("joinFormSection");
      const btnJoinAnother = $("btnJoinAnother");

      // ===== State 3: ปิด Court แล้ว =====
      if (isClosed) {
        if (closedBanner) closedBanner.classList.remove("hidden");
        formSection?.classList.add("hidden");
        btnJoinAnother?.classList.add("hidden");

        const unpaidCount = mems.filter(m => !m.isPaid).length;
        const allPaid = mems.length > 0 && unpaidCount === 0;

        if (allPaid) {
          paySection?.classList.add("hidden");
          totalDueBox?.classList.add("hidden");
          if (closedBanner) {
            closedBanner.textContent = "✅ ปิด Court แล้ว — ทุกคนจ่ายครบ 🎉";
            closedBanner.className = "bg-emerald-50 border border-emerald-200 text-emerald-800 p-3 rounded-xl mb-4 text-center text-sm font-semibold";
          }
        } else {
          paySection?.classList.remove("hidden");
          if (closedBanner) {
            closedBanner.textContent = "🔒 ปิดแล้ว — กดปุ่ม 💰 จ่ายเงิน ที่ชื่อของคุณเพื่อดู QR";
            closedBanner.className = "bg-amber-50 border border-amber-200 text-amber-800 p-3 rounded-xl mb-4 text-center text-sm font-semibold";
          }
          if (unpaidCount > 0) {
            totalDueBox?.classList.remove("hidden");
            $("joinUnpaidCount").textContent = unpaidCount;
          } else {
            totalDueBox?.classList.add("hidden");
          }
        }
      }
      // ===== State 2: ปิดรับสมาชิกแล้ว (Court ยังเปิดอยู่) =====
      else if (regClosed) {
        if (closedBanner) {
          closedBanner.classList.remove("hidden");
          closedBanner.textContent = "🔒 ปิดรับสมาชิกแล้ว";
          closedBanner.className = "bg-amber-50 border border-amber-200 text-amber-800 p-3 rounded-xl mb-4 text-center text-sm font-semibold";
        }
        // ซ่อน form + ปุ่มลงชื่อให้คนอื่น
        formSection?.classList.add("hidden");
        btnJoinAnother?.classList.add("hidden");
        // ไม่แสดงยอด (Court ยังเปิดอยู่)
        paySection?.classList.add("hidden");
        totalDueBox?.classList.add("hidden");
      }
      // ===== State 1: เปิดรับ + เปิด Court =====
      else {
        if (closedBanner) closedBanner.classList.add("hidden");
        paySection?.classList.add("hidden");
        totalDueBox?.classList.add("hidden");
        formSection?.classList.remove("hidden");
        btnJoinAnother?.classList.remove("hidden");
      }

      // ซ่อนระดับมือในหน้า Join / จ่ายเงิน เสมอ (ให้เห็นเฉพาะแอดมินในหน้า Session)
      const joinSkillSec = $("joinSkillSection");
      const joinBuddySec = $("joinBuddySection");
      joinSkillSec?.classList.add("hidden");
      if (joinBuddySec) {
        if (s.mode === "advance") {
          joinBuddySec.classList.remove("hidden");
          populateBuddyDropdown($("fldJoinBuddy"), null);
        } else {
          joinBuddySec.classList.add("hidden");
        }
      }

      // Render members list
      // - ปิดทีม: แสดงยอดเงิน + สถานะจ่าย (ไม่แสดงระดับมือ)
      // - เปิดทีม: แสดงแค่ชื่อ (ไม่โชว์ยอด / ไม่แสดงระดับมือ)
      $("joinMembersList").innerHTML = mems.map((m, idx) => {
        const isPaid = !!m.isPaid;
        const badgeSkill = '';
        
        let badgeBuddy = '';
        const buddyMember = m.buddyId 
          ? mems.find(x => x.id === m.buddyId) 
          : mems.find(x => x.buddyId === m.id);
        if (buddyMember) {
          badgeBuddy = `<span class="text-[9px] px-1.5 py-0.25 bg-emerald-100 dark:bg-emerald-900/50 text-emerald-700 dark:text-emerald-300 font-bold rounded shrink-0">🤝 ${escapeHtml(buddyMember.name)}</span>`;
        }

        if (isClosed) {
          const cost = totals.perMember?.[idx] ?? 0;
          const priceBadge = isPaid
            ? `<span class="text-[10px] font-semibold text-emerald-700 dark:text-emerald-300 bg-emerald-100 dark:bg-emerald-900/40 px-1.5 py-0.5 rounded">✓ จ่ายแล้ว</span>`
            : `<span class="text-sm font-bold text-rose-600 dark:text-rose-400">${fmt(cost)} ฿</span>`;

          // ปุ่ม "💰 จ่ายเงิน" — แสดงเฉพาะคนยังไม่จ่าย
          const payBtn = isPaid ? "" : `
            <button data-pay-member-idx="${idx}"
              class="ml-2 shrink-0 bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white text-[11px] font-bold px-2.5 py-1 rounded-md shadow-sm transition-transform active:scale-95">
              💰 จ่ายเงิน
            </button>`;

          return `
            <li class="flex items-center justify-between py-2 border-b border-slate-100 dark:border-slate-800 last:border-0 pr-2">
              <div class="flex items-center gap-2 min-w-0 flex-1">
                <span class="${isPaid ? 'text-emerald-500' : 'text-rose-400'} shrink-0 text-xs">●</span>
                <button data-act="edit-player-join" data-idx="${idx}" class="text-left font-medium hover:text-emerald-600 flex items-center gap-1.5 ${isPaid ? 'text-slate-500 dark:text-slate-500 line-through' : 'text-slate-800 dark:text-slate-100'} truncate" title="คลิกเพื่อตั้งค่าระดับมือ">
                  <span>${escapeHtml(m.name)}</span>
                  ${badgeSkill}
                  ${badgeBuddy}
                </button>
              </div>
              <div class="flex items-center shrink-0 ml-2">
                ${priceBadge}
                ${payBtn}
              </div>
            </li>
          `;
        }

        // เปิดทีม — แค่ชื่อ
        return `
          <li class="flex items-center gap-2 py-1.5 border-b border-slate-100/50 dark:border-slate-800/50 last:border-0">
            <span class="text-emerald-500 text-xs shrink-0">●</span>
            <button data-act="edit-player-join" data-idx="${idx}" class="text-left font-medium text-slate-800 dark:text-slate-200 hover:text-emerald-600 flex items-center gap-1.5 truncate" title="คลิกเพื่อตั้งค่าระดับมือ">
              <span>${escapeHtml(m.name)}</span>
              ${badgeSkill}
              ${badgeBuddy}
            </button>
          </li>
        `;
      }).join("");

      // Wire up "💰 จ่ายเงิน" buttons
      $("joinMembersList").querySelectorAll("button[data-pay-member-idx]").forEach(btn => {
        btn.addEventListener("click", () => {
          const idx = parseInt(btn.dataset.payMemberIdx, 10);
          if (!isNaN(idx)) openPaymentModal(idx);
        });
      });

      // Wire up "edit-player-join" buttons
      $("joinMembersList").querySelectorAll("button[data-act='edit-player-join']").forEach(btn => {
        btn.addEventListener("click", () => {
          const idx = parseInt(btn.dataset.idx, 10);
          if (!isNaN(idx)) openPlayerSettingsModal(idx, false);
        });
      });
      // --- สิ้นสุด ---
    });
  } catch (e) {
    $("joinSessionName").textContent = "เกิดข้อผิดพลาดในการโหลด";
    console.error(e);
  }
}

$("btnSubmitJoin").addEventListener("click", async () => {
  const name = $("fldJoinName").value.trim();
  if (!name) return toast("กรุณาพิมพ์ชื่อ");
  if (!currentSessionId) return;

  $("btnSubmitJoin").disabled = true;
  $("btnSubmitJoin").textContent = "กำลังลงชื่อ...";

  try {
    const ref = doc(db, "sessions", currentSessionId);
    let errorMsg = "";
    const newId = uid();
    await loadPlayerProfiles();
    const explicitSkill = (currentSession && currentSession.mode === "advance") ? currentJoinSkill : null;
    const skill = explicitSkill || rememberedSkill(name);   // ไม่ได้เลือกเอง → ใช้ระดับมือที่เคยตั้งไว้
    const buddyId = (currentSession && currentSession.mode === "advance") ? ($("fldJoinBuddy")?.value || null) : null;

    await runTransaction(db, async (transaction) => {
      const sfDoc = await transaction.get(ref);
      if (!sfDoc.exists()) throw new Error("ไม่พบทีมนี้");

      const s = sfDoc.data();

      // Guard: ถ้าปิดรับ/ปิด Court แล้ว ห้ามลงทะเบียนเพิ่ม (race condition safety)
      if (s.status === "closed") {
        errorMsg = "🔒 ทีมนี้ปิดแล้ว — ไม่รับสมาชิกเพิ่ม";
        return;
      }
      if (s.registrationClosed) {
        errorMsg = "🔒 ปิดรับสมาชิกแล้ว — ไม่สามารถลงชื่อได้";
        return;
      }

      const members = s.members || [];

      // Prevent duplicate names
      const exists = members.some(m => (m.name || "").trim().toLowerCase() === name.toLowerCase());
      if (exists) {
        errorMsg = `มีชื่อ "${name}" ในทีมแล้ว`;
        return;
      }

      members.push({
        id: newId,
        name,
        shuttlesUsed: 0,
        skill: skill || null,
        buddyId: buddyId || null,
        // คนที่ลงชื่อผ่านลิงก์ join = ยังไม่มาถึงสนาม → พักคิวไว้ก่อน
        // พอมาถึงค่อยกดปลด pause (ปุ่ม ⏸️ ต่อแถว หรือเมนูพักคิว) ในหน้าจัดการ
        isPaused: true
      });

      transaction.update(ref, { members, updatedAt: serverTimestamp() });
    });

    if (errorMsg) {
      toast(errorMsg);
      return;
    }

    trackOwnSubmit(newId);
    addKnownMember(name); // จดจำชื่อในเครื่องของผู้เล่นไว้
    // (ตัด auto-invite ต่อการลงชื่อออก เพื่อประหยัด quota LINE — push เข้ากลุ่มนับตามจำนวนสมาชิก)
    // ต้องการอัปเดตรายชื่อเข้ากลุ่ม ใช้ปุ่ม "LINE" ในหน้าทีมเอารอบเดียวแทน

    // รีเซ็ตการเลือกฟอร์มลงชื่อหลังกดเข้าร่วมสำเร็จ
    currentJoinSkill = null;
    const joinBuddySelect = $("fldJoinBuddy");
    if (joinBuddySelect) joinBuddySelect.value = "";
    updateJoinSkillUI();

    // Show success with the added name
    const successNameEl = $("joinSuccessName");
    const isXmasJoin = document.documentElement.classList.contains("theme-christmas");
    if (successNameEl) {
      successNameEl.textContent = isXmasJoin
        ? `🎄 เพิ่ม "${name}" แล้ว! เจอกันที่คอร์ดนะ ✨`
        : `เพิ่ม "${name}" แล้ว 🎉`;
    }

    $("joinFormSection").classList.add("hidden");
    $("joinSuccessSection").classList.remove("hidden");
    if (isXmasJoin && typeof window.__bcXmasCelebrateJoin === "function") {
      window.__bcXmasCelebrateJoin();
    }

  } catch (e) {
    toast("ผิดพลาด: " + e.message);
  } finally {
    $("btnSubmitJoin").disabled = false;
    $("btnSubmitJoin").textContent = "ลงชื่อเข้าร่วม";
  }
});

// "ลงชื่อให้คนอื่นเพิ่ม" — กลับไปแสดง form อีกครั้ง
const btnJoinAnother = $("btnJoinAnother");
if (btnJoinAnother) {
  btnJoinAnother.addEventListener("click", () => {
    $("joinSuccessSection").classList.add("hidden");
    $("joinFormSection").classList.remove("hidden");
    const input = $("fldJoinName");
    if (input) {
      input.value = "";
      input.focus();
    }
  });
}

// ============================================================
// SHARE & BANK QR
// ============================================================

// แปลง startTime/endTime → string สำหรับแสดง
function formatTimeRangeForShare(startTime, endTime) {
  if (startTime && endTime) return `${startTime} - ${endTime}`;
  if (startTime) return `เริ่ม ${startTime}`;
  if (endTime) return `ถึง ${endTime}`;
  return "";
}

// สร้างข้อความ "🏟️ สนาม X  🕐 เวลา" สำหรับ share message
// - group courts ที่เวลาเดียวกัน → รวมเลขสนามในบรรทัดเดียว
// - คนละเวลา → แยกบรรทัด
// - คืน "" ถ้าไม่มีข้อมูลสนามเลย
function formatCourtsForShare(courts) {
  const valid = (courts || []).filter(c => c.number || c.startTime || c.endTime);
  if (valid.length === 0) return "";

  // จัดกลุ่มตามคู่ (startTime, endTime)
  const groups = new Map();
  valid.forEach(c => {
    const key = `${c.startTime || ''}|${c.endTime || ''}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  });

  const lines = [];
  groups.forEach(group => {
    const numbers = group.map(c => c.number).filter(Boolean);
    const timeStr = formatTimeRangeForShare(group[0].startTime, group[0].endTime);

    let line = "";
    if (numbers.length > 0) line += `🏟️ สนาม ${numbers.join(", ")}`;
    if (timeStr) line += (line ? "  " : "") + `🕐 ${timeStr}`;
    if (line) lines.push(line);
  });

  return lines.join("\n");
}

// 🎨 Helper: สร้าง status header สำหรับ share text (เน้นคำสำคัญด้วยเส้นแบ่ง)
function buildShareStatusHeader(session) {
  if (session.status === "closed") {
    return `🔴 ปิด Court — ต้องชำระเงิน\n━━━━━━━━━━━━━━━\n\n`;
  }
  if (session.registrationClosed) {
    return `🟡 ปิดรับสมาชิกแล้ว\n━━━━━━━━━━━━━━━\n\n`;
  }
  return `🟢 เปิดรับสมาชิก\n━━━━━━━━━━━━━━━\n\n`;
}

// 🎨 Helper: สร้าง share text แบ่งตาม state (ใช้กับ btnShareJoin + btnShareJoinPublic)
function buildShareText(session, joinUrl) {
  const courtClosed = session.status === "closed";
  const regClosed = !!session.registrationClosed || courtClosed;
  const dateText = session.date ? formatDate(session.date) : "วันนี้";
  const members = session.members || [];
  const courtInfo = formatCourtsForShare(session.courts);

  // ===== Status Header =====
  let text = buildShareStatusHeader(session);

  // ===== Body Header =====
  // ใส่ "Register" เฉพาะตอนเปิดรับเท่านั้น
  if (courtClosed || regClosed) {
    text += `🏸 ตีแบดวันที่ ${dateText}\n`;
  } else {
    text += `🏸 Register ตีแบดวันที่ ${dateText}\n`;
  }
  if (courtInfo) text += `${courtInfo}\n`;

  // ===== Member List =====
  if (members.length > 0) {
    const memberLabel = regClosed ? "สมาชิก" : "อัปเดตคนลงชื่อแล้ว";
    const memberEmoji = regClosed ? "" : " 🔥";
    text += `${memberLabel} (${members.length} คน)${memberEmoji}\n`;
    members.forEach((m, idx) => {
      text += `${idx + 1}. ${m.name}\n`;
    });
  }

  // ===== CTA + Link =====
  if (courtClosed) {
    text += `💰 คลิกลิงก์เพื่อชำระเงิน :\n${joinUrl}`;
  } else if (regClosed) {
    text += `👀 ดูรายชื่อสมาชิก :\n${joinUrl}`;
  } else {
    text += `👇 กดลิงก์ลงชื่อเลย 😎 :\n${joinUrl}`;
  }

  return text;
}

$("btnShareJoin").addEventListener("click", async () => {
  if (!currentSessionId || !currentSession) return;
  if (currentSession.status === "closed") return;  // ปิด Court แล้ว → Invite ใช้ไม่ได้
  const joinUrl = location.origin + location.pathname + `?openExternalBrowser=1#/join/${currentSessionId}`;
  const shareText = buildShareText(currentSession, joinUrl);

  const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);

  if (isMobile && navigator.share) {
    try {
      await navigator.share({ text: shareText });
      toast("แชร์ลิงก์สำเร็จ ✓");
    } catch (err) {
      if (err.name !== "AbortError") toast("แชร์ไม่สำเร็จ");
    }
  } else {
    // บังคับก๊อปปี้สำหรับใช้งานบนคอมพิวเตอร์ (เอาแค่ลิงก์เปล่าๆ ตามที่ขอ)
    const textToCopy = isMobile ? shareText : joinUrl;
    navigator.clipboard.writeText(textToCopy).then(() => {
      toast(isMobile ? "คัดลอกข้อความแล้ว (นำไปวางในไลน์ได้เลย)" : "คัดลอกลิงก์แล้ว (นำไปวางในเบราว์เซอร์ได้เลย)");
    }).catch(() => {
      toast("ไม่สามารถคัดลอกได้");
    });
  }
});

$("btnShareJoinPublic").addEventListener("click", async () => {
  if (!currentSessionId || !currentSession) return;
  const joinUrl = location.origin + location.pathname + `?openExternalBrowser=1#/join/${currentSessionId}`;
  const shareText = buildShareText(currentSession, joinUrl);

  const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);

  if (isMobile && navigator.share) {
    try {
      await navigator.share({ text: shareText });
      toast("แชร์ลิงก์สำเร็จ ✓");
    } catch (err) {
      if (err.name !== "AbortError") toast("แชร์ไม่สำเร็จ");
    }
  } else {
    const textToCopy = isMobile ? shareText : joinUrl;
    navigator.clipboard.writeText(textToCopy).then(() => {
      toast(isMobile ? "คัดลอกข้อความแล้ว" : "คัดลอกลิงก์แล้ว");
    }).catch(() => {
      toast("ไม่สามารถคัดลอกได้");
    });
  }
});

// ============================================================
// 🛡️ Temporary Manager PIN System
// ============================================================
// - แต่ละ session มี PIN 4 หลัก + วันหมดอายุ (24 ชม.)
// - ผู้รับลิงก์ #/m/{id} ต้องใส่ PIN ก่อนจัดการกลุ่ม
// - admin/manager ที่ login → bypass

const TM_PIN_TTL_MS = 24 * 60 * 60 * 1000; // 24 ชั่วโมง

function generatePin() {
  return String(Math.floor(1000 + Math.random() * 9000));
}

// Format expiry → "อีก X ชม." หรือ "อีก X น."
function formatExpiry(expiresAt) {
  if (!expiresAt) return "";
  const ms = expiresAt - Date.now();
  if (ms <= 0) return "หมดอายุ";
  const hours = Math.floor(ms / 3600000);
  const mins = Math.floor((ms % 3600000) / 60000);
  if (hours > 0) return `อีก ${hours} ชม.`;
  return `อีก ${mins} น.`;
}

// Local "ตั๋วเข้า" — เก็บใน localStorage ว่าใส่ PIN ถูกต้องแล้ว
function setTempManagerAuth(sessionId, expiresAt) {
  if (!sessionId || !expiresAt) return;
  localStorage.setItem(`tmAuth_${sessionId}`, String(expiresAt));
}

function hasValidTempManagerPin(sessionId) {
  if (!sessionId) return false;
  const exp = parseInt(localStorage.getItem(`tmAuth_${sessionId}`) || "0", 10);
  return exp > Date.now();
}

// เช็คว่าตอนนี้ user กำลังดู session ผ่าน manager link หรือไม่
function isInManagerLinkView() {
  return (location.hash || "").startsWith("#/m/");
}

function updateTempPinDisplay() {
  const s = currentSession;
  const display = $("tempPinSmallDisplay");
  if (!s || !display) return;

  const pin = s.tempManagerPin;
  const expiresAt = s.tempManagerExpiresAt || 0;
  const valid = pin && expiresAt > Date.now();

  if (valid) {
    display.classList.remove("hidden");
    $("tempPinValueSmall").textContent = pin;
    $("tempPinExpirySmall").textContent = formatExpiry(expiresAt);

    // ใน manager link view — ห้าม reset PIN
    const inMgrView = isInManagerLinkView();
    const resetIcon = $("tempPinResetIcon");
    display.disabled = inMgrView;
    if (inMgrView) {
      display.classList.remove("cursor-pointer", "hover:bg-indigo-100", "dark:hover:bg-indigo-800/40", "active:scale-95");
      display.classList.add("cursor-default");
      display.title = "PIN สำหรับ Temp Manager (ดูได้อย่างเดียว)";
      if (resetIcon) resetIcon.classList.add("hidden");
    } else {
      display.classList.add("cursor-pointer", "hover:bg-indigo-100", "dark:hover:bg-indigo-800/40", "active:scale-95");
      display.classList.remove("cursor-default");
      display.title = "กดเพื่อรีเซ็ต PIN ใหม่";
      if (resetIcon) resetIcon.classList.remove("hidden");
    }
  } else {
    display.classList.add("hidden");
  }
}

// Click ปุ่ม Temp Manager — Generate PIN (ถ้ายังไม่มีหรือหมดอายุ) + Copy ลิงก์
$("btnShare").addEventListener("click", async () => {
  if (!currentSessionId || !currentSession) return;

  const s = currentSession;
  const expired = !s.tempManagerExpiresAt || s.tempManagerExpiresAt < Date.now();

  let pin = s.tempManagerPin;
  let expiresAt = s.tempManagerExpiresAt;

  // ถ้ายังไม่มี PIN หรือหมดอายุ → Generate ใหม่
  if (!pin || expired) {
    pin = generatePin();
    expiresAt = Date.now() + TM_PIN_TTL_MS;
    await saveSession({
      tempManagerPin: pin,
      tempManagerExpiresAt: expiresAt
    });
  }

  const managerUrl = location.origin + location.pathname + `?openExternalBrowser=1#/m/${currentSessionId}`;
  const dateText = s.date ? formatDate(s.date) : "วันนี้";

  const shareText = `🛡️ Temporary Manager — ${dateText}
━━━━━━━━━━━━━━━

📋 ลิงก์: ${managerUrl}
🔢 PIN: ${pin}
⏰ หมดอายุ: ${formatExpiry(expiresAt)}`;

  const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);

  if (isMobile && navigator.share) {
    try {
      await navigator.share({ text: shareText });
      toast("แชร์ลิงก์ Temp Manager สำเร็จ ✓");
    } catch (err) {
      if (err.name !== "AbortError") toast("แชร์ไม่สำเร็จ");
    }
  } else {
    const textToCopy = isMobile ? shareText : managerUrl;
    navigator.clipboard.writeText(textToCopy).then(() => {
      toast(`คัดลอกแล้ว · PIN: ${pin} (24 ชม.)`, 4000);
    }).catch(() => {
      toast("ไม่สามารถคัดลอกได้");
    });
  }

  updateTempPinDisplay();
});

// ---------- Click ตัว PIN counter → Reset PIN ใหม่ ----------
$("tempPinSmallDisplay")?.addEventListener("click", async () => {
  if (!currentSessionId || !currentSession) return;
  // Manager link view ห้าม reset
  if (isInManagerLinkView()) return;
  const s = currentSession;
  const currentPin = s.tempManagerPin;
  if (!currentPin) return;

  if (!confirm(`รีเซ็ต PIN ใหม่?\n\nPIN ปัจจุบัน (${currentPin}) จะใช้ไม่ได้ทันที — คนที่ถือลิงก์เดิมต้องใช้ PIN ใหม่`)) return;

  const newPin = generatePin();
  const newExpiresAt = Date.now() + TM_PIN_TTL_MS;
  await saveSession({
    tempManagerPin: newPin,
    tempManagerExpiresAt: newExpiresAt
  });

  // Copy ลิงก์ + PIN ใหม่ไป clipboard (ทำเหมือนตอนกดปุ่ม Temp Manager)
  const managerUrl = location.origin + location.pathname + `?openExternalBrowser=1#/m/${currentSessionId}`;
  const dateText = s.date ? formatDate(s.date) : "วันนี้";
  const shareText = `🛡️ Temporary Manager — ${dateText}
━━━━━━━━━━━━━━━

📋 ลิงก์: ${managerUrl}
🔢 PIN: ${newPin}
⏰ หมดอายุ: ${formatExpiry(newExpiresAt)}`;

  const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
  if (isMobile && navigator.share) {
    try { await navigator.share({ text: shareText }); } catch (err) { /* ignore */ }
  } else {
    try { await navigator.clipboard.writeText(shareText); } catch (err) { /* ignore */ }
  }

  toast(`✓ PIN ใหม่: ${newPin}`, 4000);
  updateTempPinDisplay();
});

// PIN input UX — auto-submit เมื่อพิมพ์ครบ 4 หลัก + clear error ตอนพิมพ์
$("fldManagerPin")?.addEventListener("input", (e) => {
  const v = e.target.value.replace(/\D/g, "").slice(0, 4);
  e.target.value = v;
  $("managerPinError")?.classList.add("hidden");
  if (v.length === 4) {
    // auto-submit เมื่อพิมพ์ครบ 4 หลัก
    $("managerPinForm")?.dispatchEvent(new Event("submit", { cancelable: true }));
  }
});

// PIN Entry Form — ตรวจ PIN ก่อนเข้า session
$("managerPinForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("fldManagerPin");
  const errorEl = $("managerPinError");
  const pin = input.value.trim();

  if (!/^\d{4}$/.test(pin)) {
    errorEl.textContent = "PIN ต้องเป็นตัวเลข 4 หลัก";
    errorEl.classList.remove("hidden");
    return;
  }

  if (!currentSessionId) {
    errorEl.textContent = "ไม่พบ session";
    errorEl.classList.remove("hidden");
    return;
  }

  // ตรวจกับ Firestore
  try {
    const ref = doc(db, "sessions", currentSessionId);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      errorEl.textContent = "ไม่พบกลุ่มนี้ อาจถูกลบไปแล้ว";
      errorEl.classList.remove("hidden");
      return;
    }

    const data = snap.data();
    const correctPin = data.tempManagerPin;
    const expiresAt = data.tempManagerExpiresAt || 0;

    if (!correctPin || expiresAt < Date.now()) {
      errorEl.textContent = "ลิงก์หมดอายุแล้ว — แจ้ง Admin ขอ PIN ใหม่";
      errorEl.classList.remove("hidden");
      return;
    }

    if (pin !== correctPin) {
      errorEl.textContent = "PIN ไม่ถูกต้อง";
      errorEl.classList.remove("hidden");
      input.value = "";
      input.focus();
      return;
    }

    // ✅ Pass — save auth ใน localStorage + redirect
    setTempManagerAuth(currentSessionId, expiresAt);
    errorEl.classList.add("hidden");
    input.value = "";
    toast("✅ เข้าจัดการกลุ่มได้แล้ว");
    // Re-route เพื่อให้เข้า session view
    route();
  } catch (err) {
    console.error(err);
    errorEl.textContent = "เกิดข้อผิดพลาด: " + err.message;
    errorEl.classList.remove("hidden");
  }
});

// Helper: rounded rectangle path
function roundRectPath(ctx, x, y, w, h, r) {
  if (typeof ctx.roundRect === "function") {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    return;
  }
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
}

$("btnExport").addEventListener("click", () => {
  const s = currentSession;
  if (!s || !s.members || s.members.length === 0) return toast("ไม่มีข้อมูลให้ออกบิล");

  const totals = calcTotals();
  const members = s.members;
  const hasQR = !!s.bankQR;

  const buildBill = (qrImg) => {
    // ===== Layout constants =====
    const W = 540;
    const PAD = 32;
    const innerW = W - PAD * 2;
    const rowH = 42;
    const FONT = "'Sarabun', -apple-system, 'Segoe UI', sans-serif";

    // QR dimensions (preserve aspect ratio)
    let qrW = 0, qrH = 0;
    if (qrImg) {
      const maxQrSize = 240;
      const aspect = qrImg.width / qrImg.height;
      if (aspect >= 1) { qrW = maxQrSize; qrH = Math.round(maxQrSize / aspect); }
      else            { qrH = maxQrSize; qrW = Math.round(maxQrSize * aspect); }
    }

    // ===== Pre-calc canvas height =====
    const hasOther = totals.totalOtherCost > 0;
    const summaryRows = 2 + (hasOther ? 1 : 0);
    const summaryH = 24 + summaryRows * 24 + 16 + 32 + 16;
    const qrSectionH = qrImg ? (28 + 18 + qrH + 32) : 0;

    let H = 0;
    H += 56;                          // top accent + title margin
    H += 28;                          // title
    H += 24;                          // subtitle
    H += 32;                          // gap to list header
    H += 24;                          // list header + underline
    H += members.length * rowH + 8;   // rows
    H += 20;                          // gap before summary
    H += summaryH;                    // summary box
    H += qrSectionH;                  // optional QR
    H += 40;                          // footer

    // ===== Canvas =====
    const isXmas = document.documentElement.classList.contains("theme-christmas");
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");

    // Calculate MVP (most games played today) for Christmas badge
    const mvpIds = new Set();
    if (isXmas && (s.matches || []).length > 0) {
      const counts = {};
      (s.matches || []).forEach(m => {
        const pids = m.players || [m.a1, m.a2, m.b1, m.b2].filter(Boolean);
        pids.forEach(pid => { counts[pid] = (counts[pid] || 0) + 1; });
      });
      const maxG = Math.max(0, ...Object.values(counts));
      if (maxG > 0) {
        Object.entries(counts).forEach(([pid, c]) => { if (c === maxG) mvpIds.add(pid); });
      }
    }

    // Background
    if (isXmas) {
      const bgGrad = ctx.createLinearGradient(0, 0, 0, H);
      bgGrad.addColorStop(0, "#160929");
      bgGrad.addColorStop(0.5, "#2a104c");
      bgGrad.addColorStop(1, "#4d1766");
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, W, H);
      // Subtle festive golden bokeh & snow specks in corners
      const specks = [
        [44, 34, 2.2, "rgba(253,224,71,0.55)"], [92, 24, 1.5, "rgba(255,255,255,0.45)"],
        [460, 28, 2.4, "rgba(253,224,71,0.55)"], [504, 46, 1.6, "rgba(232,121,249,0.55)"],
        [32, 86, 1.5, "rgba(255,255,255,0.35)"], [512, 92, 1.8, "rgba(255,255,255,0.35)"],
        [68, H - 36, 2, "rgba(232,121,249,0.4)"], [478, H - 42, 2.2, "rgba(253,224,71,0.45)"]
      ];
      specks.forEach(([sx, sy, sr, sc]) => {
        ctx.fillStyle = sc;
        ctx.beginPath();
        ctx.arc(sx, sy, sr, 0, Math.PI * 2);
        ctx.fill();
      });
    } else {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, W, H);
    }

    // Top accent gradient
    const topGrad = ctx.createLinearGradient(0, 0, W, 0);
    if (isXmas) {
      topGrad.addColorStop(0, "#d946ef");
      topGrad.addColorStop(0.55, "#a855f7");
      topGrad.addColorStop(1, "#fbbf24");
    } else {
      topGrad.addColorStop(0, "#10b981");
      topGrad.addColorStop(1, "#059669");
    }
    ctx.fillStyle = topGrad;
    ctx.fillRect(0, 0, W, isXmas ? 7 : 6);

    // ===== Title =====
    let y = 52;
    ctx.fillStyle = isXmas ? "#faf5ff" : "#0f172a";
    ctx.font = "bold 22px " + FONT;
    ctx.textAlign = "center";
    ctx.fillText((isXmas ? "🎄 " : "🏸 ") + (s.location || "สรุปทีม") + (isXmas ? " 🏸" : ""), W / 2, y);

    y += 26;
    ctx.fillStyle = isXmas ? "#d8b4fe" : "#64748b";
    ctx.font = "13px " + FONT;
    ctx.fillText(
      formatDate(s.date) + "  ·  " + members.length + " คน  ·  " + totals.totalShuttles + " ลูก" + (isXmas ? "  ·  ✨ Merry Christmas" : ""),
      W / 2, y
    );

    y += 36;

    // ===== List header =====
    ctx.fillStyle = isXmas ? "#c4b5fd" : "#94a3b8";
    ctx.font = "bold 11px " + FONT;
    ctx.textAlign = "left";
    ctx.fillText("รายชื่อ", PAD, y);
    ctx.textAlign = "right";
    ctx.fillText("ยอดที่ต้องจ่าย", W - PAD, y);

    y += 8;
    ctx.beginPath();
    ctx.strokeStyle = isXmas ? "rgba(216,180,254,0.28)" : "#e2e8f0";
    ctx.lineWidth = 1;
    ctx.moveTo(PAD, y);
    ctx.lineTo(W - PAD, y);
    ctx.stroke();

    y += 22;

    // ===== Member rows =====
    members.forEach((m, idx) => {
      const cost = totals.perMember[idx];
      const isPaid = !!m.isPaid;

      // Status indicator (circle/check)
      const dotX = PAD + 7;
      const dotY = y - 6;
      if (isPaid) {
        ctx.fillStyle = isXmas ? "#22c55e" : "#10b981";
        ctx.beginPath();
        ctx.arc(dotX, dotY, 7, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "white";
        ctx.lineWidth = 2;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(dotX - 3, dotY);
        ctx.lineTo(dotX - 1, dotY + 3);
        ctx.lineTo(dotX + 4, dotY - 3);
        ctx.stroke();
        ctx.lineCap = "butt";
      } else {
        ctx.strokeStyle = isXmas ? "rgba(216,180,254,0.45)" : "#cbd5e1";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(dotX, dotY, 6, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Name (+ MVP Crown in Christmas theme)
      const nameX = PAD + 22;
      const displayName = (isXmas && mvpIds.has(m.id)) ? (m.name + " 👑") : m.name;
      ctx.fillStyle = isPaid ? (isXmas ? "#a78bfa" : "#94a3b8") : (isXmas ? "#faf5ff" : "#0f172a");
      ctx.font = "18px " + FONT;
      ctx.textAlign = "left";
      ctx.fillText(displayName, nameX, y);

      if (isPaid) {
        const tw = ctx.measureText(displayName).width;
        ctx.strokeStyle = isXmas ? "rgba(167,139,250,0.6)" : "#cbd5e1";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(nameX, y - 6);
        ctx.lineTo(nameX + tw, y - 6);
        ctx.stroke();
      }

      // Price
      ctx.fillStyle = isPaid ? (isXmas ? "#4ade80" : "#10b981") : (isXmas ? "#fb7185" : "#dc2626");
      ctx.font = "bold 18px " + FONT;
      ctx.textAlign = "right";
      ctx.fillText(fmt(cost) + " ฿", W - PAD, y);

      // Subtle row divider
      if (idx < members.length - 1) {
        ctx.beginPath();
        ctx.strokeStyle = isXmas ? "rgba(216,180,254,0.14)" : "#f1f5f9";
        ctx.lineWidth = 1;
        ctx.moveTo(PAD, y + 14);
        ctx.lineTo(W - PAD, y + 14);
        ctx.stroke();
      }

      y += rowH;
    });

    y += 12;

    // ===== Summary box =====
    const sumBoxY = y;
    ctx.fillStyle = isXmas ? "rgba(15, 5, 30, 0.58)" : "#f0fdf4";
    roundRectPath(ctx, PAD, sumBoxY, innerW, summaryH, 12);
    ctx.fill();
    if (isXmas) {
      ctx.strokeStyle = "rgba(217, 70, 239, 0.5)";
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }

    let sy = sumBoxY + 26;
    ctx.font = "14px " + FONT;
    ctx.fillStyle = isXmas ? "#e9d5ff" : "#475569";
    ctx.textAlign = "left";
    ctx.fillText("ค่าคอร์ด", PAD + 18, sy);
    ctx.textAlign = "right";
    ctx.fillText(fmt(totals.totalCourtCost) + " ฿", W - PAD - 18, sy);

    sy += 22;
    ctx.textAlign = "left";
    ctx.fillText("ค่าลูก (" + totals.totalShuttles + " ลูก)", PAD + 18, sy);
    ctx.textAlign = "right";
    ctx.fillText(fmt(totals.totalShuttleCost) + " ฿", W - PAD - 18, sy);

    if (hasOther) {
      sy += 22;
      ctx.textAlign = "left";
      ctx.fillText("ค่าอื่นๆ", PAD + 18, sy);
      ctx.textAlign = "right";
      ctx.fillText(fmt(totals.totalOtherCost) + " ฿", W - PAD - 18, sy);
    }

    sy += 16;
    ctx.beginPath();
    ctx.strokeStyle = isXmas ? "rgba(216,180,254,0.28)" : "#bbf7d0";
    ctx.lineWidth = 1;
    ctx.moveTo(PAD + 18, sy);
    ctx.lineTo(W - PAD - 18, sy);
    ctx.stroke();

    sy += 22;
    ctx.fillStyle = isXmas ? "#faf5ff" : "#065f46";
    ctx.font = "bold 16px " + FONT;
    ctx.textAlign = "left";
    ctx.fillText("รวมทั้งสิ้น", PAD + 18, sy);
    ctx.fillStyle = isXmas ? "#f0abfc" : "#059669";
    ctx.font = "bold 20px " + FONT;
    ctx.textAlign = "right";
    ctx.fillText(fmt(totals.totalAll) + " ฿", W - PAD - 18, sy);

    y = sumBoxY + summaryH;

    // ===== QR section =====
    if (qrImg) {
      y += 28;
      ctx.fillStyle = isXmas ? "#faf5ff" : "#0f172a";
      ctx.font = "bold 14px " + FONT;
      ctx.textAlign = "center";
      ctx.fillText("📱 สแกน QR เพื่อโอนเงิน", W / 2, y);

      y += 18;
      const qrX = (W - qrW) / 2;

      // Pure white frame around QR (preserves quiet zone for all Thai bank apps)
      ctx.fillStyle = "#ffffff";
      ctx.strokeStyle = isXmas ? "rgba(240,171,252,0.55)" : "#e2e8f0";
      ctx.lineWidth = isXmas ? 1.5 : 1;
      roundRectPath(ctx, qrX - 10, y, qrW + 20, qrH + 20, 12);
      ctx.fill();
      ctx.stroke();

      // QR image (aspect-ratio preserved)
      ctx.drawImage(qrImg, qrX, y + 10, qrW, qrH);
    }

    // ===== Footer =====
    ctx.fillStyle = isXmas ? "#c4b5fd" : "#cbd5e1";
    ctx.font = "10px " + FONT;
    ctx.textAlign = "center";
    const ts = new Date().toLocaleString("th-TH", { dateStyle: "medium", timeStyle: "short" });
    ctx.fillText((isXmas ? "🎄 BadCount Christmas  ·  " : "สร้างด้วย BadCount  ·  ") + ts, W / 2, H - 16);

    // ===== Download =====
    const dataUrl = canvas.toDataURL("image/jpeg", 0.95);
    const a = document.createElement("a");
    a.href = dataUrl;
    const safeLoc = (s.location || "bill").replace(/[^a-zA-Z0-9ก-๙]/g, "_").slice(0, 30);
    a.download = `Bill_${safeLoc}_${s.date || todayISO()}.jpg`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    toast("บันทึกรูปสรุปค่าใช้จ่ายแล้ว");
  };

  // Robust image loader with decode() for mobile compatibility
  const loadImageSafe = (src) => new Promise((resolve) => {
    if (!src) return resolve(null);
    const img = new Image();
    let settled = false;
    const finish = (val) => { if (!settled) { settled = true; resolve(val); } };

    // Timeout fallback (10s) in case mobile hangs
    const timer = setTimeout(() => {
      console.warn("[Export] QR image load timeout");
      finish(null);
    }, 10000);

    img.onload = () => {
      // decode() ensures the image is fully decoded and ready for drawImage
      if (typeof img.decode === "function") {
        img.decode()
          .then(() => { clearTimeout(timer); finish(img); })
          .catch((err) => { console.warn("[Export] decode failed:", err); clearTimeout(timer); finish(img); });
      } else {
        clearTimeout(timer); finish(img);
      }
    };
    img.onerror = (err) => {
      console.warn("[Export] QR image failed to load:", err);
      clearTimeout(timer);
      finish(null);
    };

    // Crucial: assign onload before src
    img.src = src;

    // Already cached/sync? Force check.
    if (img.complete && img.naturalWidth > 0) {
      img.onload();
    }
  });

  loadImageSafe(hasQR ? s.bankQR : null).then((qrImg) => {
    if (hasQR && !qrImg) {
      toast("⚠️ โหลด QR ไม่ได้ — บิลจะออกโดยไม่มี QR");
    }
    buildBill(qrImg);
  });
});

function renderBankQR() {
  if (!currentSession) return;
  if (currentSession.bankQR) {
    $("qrUploadSection").classList.add("hidden");
    $("qrDisplaySection").classList.remove("hidden");
    $("qrDisplaySection").classList.add("flex");
    $("bankQRImg").src = currentSession.bankQR;
    $("btnDownloadQR").classList.remove("hidden");
  } else {
    $("qrUploadSection").classList.remove("hidden");
    $("qrUploadSection").classList.add("flex");
    $("qrDisplaySection").classList.add("hidden");
    $("qrDisplaySection").classList.remove("flex");
    $("btnDownloadQR").classList.add("hidden");
  }
}

$("btnQR").addEventListener("click", () => {
  if (!currentSession) return;
  renderBankQR();
  $("qrModal").classList.remove("hidden");
});

$("fldBankQR").addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = function(evt) {
    const img = new Image();
    img.onload = function() {
      const canvas = document.createElement("canvas");
      const MAX_WIDTH = 600;
      let width = img.width;
      let height = img.height;
      if (width > MAX_WIDTH) {
        height *= MAX_WIDTH / width;
        width = MAX_WIDTH;
      }
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0, width, height);
      const dataUrl = canvas.toDataURL("image/jpeg", 0.7);
      // Save 3 places: localStorage (cache), session (Firestore), global defaults (Firestore)
      localStorage.setItem("defaultBankQR", dataUrl);
      Promise.all([
        saveSession({ bankQR: dataUrl }),
        saveGlobalDefaults({ bankQR: dataUrl })
      ]).then(() => {
        renderBankQR();
        toast("อัปโหลด QR Code สำเร็จ — ใช้ได้ทุกทีม ✓");
      });
    };
    img.src = evt.target.result;
  };
  reader.readAsDataURL(file);
});

$("btnRemoveQR").addEventListener("click", () => {
  if (!confirm("ต้องการลบรูป QR Code รับเงินใช่หรือไม่? (จะลบทั้งระบบ — ทีมใหม่จะไม่มี QR)")) return;
  localStorage.removeItem("defaultBankQR");
  Promise.all([
    saveSession({ bankQR: null }),
    saveGlobalDefaults({ bankQR: null })
  ]).then(() => {
    $("fldBankQR").value = "";
    renderBankQR();
  });
});

$("btnCloseQR").addEventListener("click", () => $("qrModal").classList.add("hidden"));
$("qrModal").addEventListener("click", e => { if (e.target.id === "qrModal") $("qrModal").classList.add("hidden"); });

$("btnDownloadQR").addEventListener("click", () => {
  const img = $("bankQRImg");
  
  if (img && img.src) {
    const w = window.open();
    if (w) {
      w.document.write(`
        <!DOCTYPE html>
        <html>
        <head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
        <body style="margin:0;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;background:#f8fafc;font-family:sans-serif;">
          <img src="${img.src}" style="width:100%;max-width:350px;border-radius:16px;box-shadow:0 4px 12px rgba(0,0,0,0.1);">
          <p style="margin-top:24px;color:#475569;font-weight:bold;">แตะค้างที่รูปภาพเพื่อบันทึกลงเครื่อง (Save Image)</p>
          <button onclick="window.close()" style="margin-top:20px;padding:10px 24px;border:none;background:#10b981;color:white;border-radius:8px;font-size:16px;">ปิดหน้าต่าง</button>
        </body>
        </html>
      `);
      w.document.close();
    } else {
      const a = document.createElement("a");
      a.href = img.src;
      a.download = `Bank_QR_${todayISO()}.jpg`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    }
  }
});

// ============================================================
// HISTORY VIEW
// ============================================================
// แสดงทีมล่าสุด 50 อัน — ทีมเก่ากว่านี้ยังอยู่ใน DB เข้าได้ผ่าน URL โดยตรง
const HISTORY_LIMIT = 50;

async function loadHistory() {
  const container = $("historyList");
  if (!container) return;
  
  if (unsubscribeList) { unsubscribeList(); unsubscribeList = null; }

  container.innerHTML = `<p class="text-slate-400 text-center py-6 text-sm">กำลังโหลด...</p>`;
  try {
    const q = query(SESSIONS, orderBy("createdAt", "desc"), limit(HISTORY_LIMIT));
    unsubscribeList = onSnapshot(q, (snap) => {
      renderSessionList(container, snap, false);
    }, (err) => {
      console.error(err);
      container.innerHTML = `<p class="text-red-500 text-center py-6 text-sm">${err.message}</p>`;
    });
  } catch (err) {
    console.error(err);
  }
}

function renderSessionList(container, snap, isHome, isManager = false) {
  if (snap.empty) {
    container.innerHTML = `<p class="text-slate-400 text-center py-6 text-sm">ยังไม่มีทีม${isHome ? " เริ่มทีมแรกได้เลย" : ""}</p>`;
    return;
  }

  const rows = [];
  snap.forEach(d => {
    const s = d.data();
    const totals = calcSessionTotals(s);
    const members = s.members || [];
    const isClosed = s.status === "closed";

    const cardClass = isClosed
      ? "block p-3 pr-10 rounded-xl border-2 border-emerald-200 dark:border-emerald-800/50 bg-emerald-50 dark:bg-emerald-900/20 hover:bg-emerald-100 dark:hover:bg-emerald-900/30 hover:border-emerald-400 transition"
      : "block p-3 pr-10 rounded-xl border border-slate-100 dark:border-slate-700 hover:border-emerald-300 hover:bg-emerald-50/50 dark:hover:bg-slate-800/50 transition";
    const priceClass = isClosed ? "font-bold text-emerald-700 dark:text-emerald-400" : "font-bold text-emerald-600 dark:text-emerald-500";
    const statusBadge = isClosed
      ? `<span class="inline-flex items-center gap-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300 bg-emerald-100 dark:bg-emerald-900/50 px-1.5 py-0.5 rounded">✓ ปิดแล้ว</span>`
      : `<span class="text-xs text-emerald-600 dark:text-emerald-500">เปิดอยู่</span>`;

    // Courts compact summary — บรรทัดที่ 3 ของการ์ด (ไม่ต่อท้ายบรรทัดวันที่ จะได้ไม่ตกบรรทัด)
    const courtNums = (s.courts || []).map(c => c.number).filter(Boolean);
    const courtLine = courtNums.length > 0
      ? `<div class="text-xs ${isClosed ? "text-emerald-700/70 dark:text-emerald-400/70" : "text-slate-500 dark:text-slate-400"} mt-0.5 truncate">🏟️ ${escapeHtml(courtNums.join(", "))}</div>`
      : "";

// 1. ตรวจสอบรายชื่อคนที่ยังไม่ได้จ่ายเงิน
    let unpaidListHtml = "";
    if (isClosed) {
      const unpaidMembers = [];
      members.forEach((m, idx) => {
        // เช็คว่ายังไม่จ่าย และมียอดที่ต้องจ่ายมากกว่า 0
        if (!m.isPaid && totals.perMember && totals.perMember[idx] > 0) {
          unpaidMembers.push({ name: m.name, amount: totals.perMember[idx] });
        }
      });

      // 2. ถ้ามีคนค้างจ่าย ให้สร้าง HTML แสดงรายชื่อและจำนวนเงิน
      if (unpaidMembers.length > 0) {
        unpaidListHtml = `
          <div class="mt-2 pt-2 border-t border-emerald-100/50 dark:border-slate-700">
            <div class="text-[10px] font-semibold text-rose-600 dark:text-rose-400 mb-1">ค้างชำระ:</div>
            <div class="flex flex-wrap gap-1.5">
              ${unpaidMembers.map(u => `
                <span class="inline-flex items-center gap-1 bg-white dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800/50 text-rose-700 dark:text-rose-300 text-[10px] px-1.5 py-0.5 rounded shadow-sm">
                  <span class="truncate max-w-[80px]">${escapeHtml(u.name)}</span>
                  <span class="font-bold border-l border-rose-200 dark:border-rose-800/50 pl-1">${fmt(u.amount)}฿</span>
                </span>
              `).join("")}
            </div>
          </div>
        `;
      }
    }

    // 3. วาดการ์ดแสดงผล
    const mapText = (s.mapName || "").trim() || (s.mapUrl || "").trim();
    const mapLine = mapText
      ? `<div class="text-[11px] ${isClosed ? "text-emerald-700/80 dark:text-emerald-400/80" : "text-sky-600 dark:text-sky-400"} mt-0.5 truncate">📍 ${escapeHtml(mapText)}</div>`
      : "";
    rows.push(`
      <div class="relative">
        <a href="#/${isManager ? 'm' : 'session'}/${d.id}" class="${cardClass}">
          <div class="flex items-start justify-between gap-2">
            <div class="flex-1 min-w-0">
              <div class="font-semibold truncate ${isClosed ? "text-emerald-900 dark:text-emerald-300" : "text-slate-800 dark:text-slate-200"}">${escapeHtml(s.location || "ทีม")}</div>
              <div class="text-xs ${isClosed ? "text-emerald-700/70 dark:text-emerald-400/70" : "text-slate-500 dark:text-slate-400"} mt-0.5">${formatDate(s.date)} · ${members.length} คน · ${totals.totalShuttles} ลูก</div>
              ${mapLine}
              ${courtLine}
            </div>
            <div class="text-right flex flex-col items-end shrink-0">
              <div class="${priceClass}">${fmt(totals.totalAll)} ฿</div>
              <div class="mt-0.5">${statusBadge}</div>
            </div>
          </div>
          ${unpaidListHtml}
        </a>
        ${isManager ? '' : `
        <button data-quick-del="${d.id}" class="absolute top-3 right-2 w-8 h-8 rounded-lg flex items-center justify-center text-slate-300 hover:bg-red-50 hover:text-red-500 transition-colors" title="ลบทีมนี้">
          ✕
        </button>
        `}
      </div>
    `);
  });
  container.innerHTML = rows.join("");

  container.querySelectorAll("button[data-quick-del]").forEach(btn => {
    btn.addEventListener("click", async () => {
      if (!confirm("ต้องการลบทีมนี้ทิ้งใช่หรือไม่? (ไม่สามารถกู้คืนได้)")) return;
      try {
        const delId = btn.dataset.quickDel;
        await deleteAllReceiptsForSession(delId);
        await deleteSessionBackups(delId);
        await deleteDoc(doc(db, "sessions", delId));
        toast("ลบทีมแล้ว");
        if (isHome) loadRecentSessions();
        else loadHistory();
      } catch (err) {
        toast("ลบไม่ได้: " + err.message);
      }
    });
  });
}

function calcSessionTotals(s) {
  const members = s.members || [];
  const matches = s.matches || [];
  const N = members.length;
  
  // ดึงตั้งค่าค่าใช้จ่าย
  const courtFee = +s.courtFee || 0;
  const courtFeeType = s.courtFeeType || "total"; 
  const shuttlePrice = +s.shuttlePrice || 0;
  const otherCost = +s.otherCost || 0;
  const otherCostType = s.otherCostType || "perPerson";

  // คำนวณลูกแบด
  const manualShuttles = members.reduce((sum, m) => sum + (m.shuttlesUsed || 0), 0);
  let matchShuttlesTotal = 0;
  const matchShuttlesMap = {};

  matches.forEach(match => {
    const pIds = match.players || [match.a1, match.a2, match.b1, match.b2].filter(Boolean);
    if (pIds.length === 0) return;

    const count = parseShuttleCount(match.shuttleNumbers, s);
    matchShuttlesTotal += count;
    
    // ฟรีค่าลูกในเกมนี้ (v3.31.1): ลดเฉพาะคนที่ได้สิทธิ์ (ไม่เสียค่าลูกเกมนี้) — คนอื่นจ่ายเท่าเดิม ไม่หารส่วนนั้นเพิ่ม
    const exemptPlayers = match.exemptPlayers || [];
    pIds.forEach(id => {
      if (!exemptPlayers.includes(id)) {
        matchShuttlesMap[id] = (matchShuttlesMap[id] || 0) + count;
      }
    });
  });

  const totalShuttles = manualShuttles + matchShuttlesTotal;

  // คำนวณค่าคอร์ดและค่าอื่นๆ ต่อคน
  const courtPer = N > 0 ? (courtFeeType === "total" ? courtFee / N : courtFee) : 0;
  const otherPer = N > 0 ? (otherCostType === "total" ? otherCost / N : otherCost) : 0;

  let totalAll = 0;
  let unpaidTotal = 0;

  // คำนวณยอดเงินรายบุคคล
  const perMember = members.map((m) => {
    // ✍️ Manual Override: ถ้ากำหนดราคาเองโดยผู้ดูแลระบบ ให้ใช้ราคานั้นโดยไม่สนการคำนวณใดๆ
    if (m.manualFee !== undefined && m.manualFee !== null && m.manualFee !== "" && !isNaN(m.manualFee)) {
      const cost = +m.manualFee;
      totalAll += cost;
      if (!m.isPaid) {
        unpaidTotal += cost;
      }
      return cost;
    }

    const individualShuttles = (m.shuttlesUsed || 0) + (matchShuttlesMap[m.id] || 0);
    
    // คำนวณจำนวนลูกที่จะคิดเงิน โดยลบส่วนที่ยกเว้นออก
    let payableShuttles = individualShuttles;
    if (m.excludeAllShuttles) {
      payableShuttles = 0;
    } else if (m.shuttlesExcluded && m.shuttlesExcluded > 0) {
      payableShuttles = Math.max(0, individualShuttles - m.shuttlesExcluded);
    }

    const cost = courtPer + otherPer + (payableShuttles * shuttlePrice);
    
    totalAll += cost;

    // ถ้ายอดนี้ยังไม่ถูกทำเครื่องหมายว่าจ่ายแล้ว ให้บวกเข้ายอดค้างชำระ
    if (!m.isPaid) {
      unpaidTotal += cost;
    }

    return cost;
  });

  return { totalShuttles, totalAll, unpaidTotal, perMember };
}

function formatDate(iso) {
  if (!iso) return "-";
  try {
    const d = new Date(iso);
    return d.toLocaleDateString("en-GB", { year: "numeric", month: "short", day: "numeric" });
  } catch { return iso; }
}

function escapeHtml(s) {
  return String(s || "").replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;" }[c]));
}

// ============================================================
// PWA Install Button
// ============================================================
let deferredInstallPrompt = null;
const INSTALL_DISMISSED_KEY = "installDismissed";

// Detect platform
function isIOS() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}
function isInStandaloneMode() {
  return window.matchMedia("(display-mode: standalone)").matches ||
    window.navigator.standalone === true;
}

// Show/hide install banner based on platform
function updateInstallBanner() {
  const banner = $("installBanner");
  if (!banner) return;

  // Already installed as PWA — hide
  if (isInStandaloneMode()) {
    banner.classList.add("hidden");
    return;
  }

  // User dismissed before — hide (reset after 7 days)
  const dismissed = parseInt(localStorage.getItem(INSTALL_DISMISSED_KEY) || "0", 10);
  if (dismissed > Date.now()) {
    banner.classList.add("hidden");
    return;
  }

  // Android/Desktop: show only if beforeinstallprompt was captured
  // iOS: always show (will open instruction modal)
  if (isIOS() || deferredInstallPrompt) {
    banner.classList.remove("hidden");
  }
}

// Capture beforeinstallprompt (Android / Desktop Chrome)
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  updateInstallBanner();
});

// Handle install button click
$("btnInstallApp")?.addEventListener("click", async () => {
  if (isIOS()) {
    // iOS: show instruction modal
    $("iosInstallModal")?.classList.remove("hidden");
    return;
  }

  if (deferredInstallPrompt) {
    // Android/Desktop: trigger native install prompt
    deferredInstallPrompt.prompt();
    const result = await deferredInstallPrompt.userChoice;
    if (result.outcome === "accepted") {
      toast("ติดตั้ง BadCount สำเร็จ! 🎉");
      $("installBanner")?.classList.add("hidden");
    }
    deferredInstallPrompt = null;
  }
});

// Close iOS modal
$("btnCloseIosModal")?.addEventListener("click", () => {
  $("iosInstallModal")?.classList.add("hidden");
  // Dismiss banner for 7 days
  localStorage.setItem(INSTALL_DISMISSED_KEY, String(Date.now() + 7 * 24 * 60 * 60 * 1000));
  $("installBanner")?.classList.add("hidden");
});

// Hide banner when app is installed
window.addEventListener("appinstalled", () => {
  deferredInstallPrompt = null;
  $("installBanner")?.classList.add("hidden");
  toast("ติดตั้ง BadCount สำเร็จ! 🎉");
});

// Check on page load (after a short delay for iOS detection)
setTimeout(updateInstallBanner, 1000);

// ============================================================
// ADMIN SUMMARY & PERSONAL STATS
// ============================================================

// --- Admin Summary ---
// --- Admin Summary period navigation (month / year / all) ---
const THAI_MONTHS_FULL = ['มกราคม','กุมภาพันธ์','มีนาคม','เมษายน','พฤษภาคม','มิถุนายน','กรกฎาคม','สิงหาคม','กันยายน','ตุลาคม','พฤศจิกายน','ธันวาคม'];

const adminSummaryState = (() => {
  const n = new Date();
  return { mode: 'month', year: n.getFullYear(), month: n.getMonth() + 1 };
})();

function renderAdminSummaryNav() {
  ['Month','Year','All'].forEach(cap => {
    const btn = $(`btnAsMode${cap}`);
    if (!btn) return;
    const active = adminSummaryState.mode === cap.toLowerCase();
    btn.className = `as-mode-btn flex-1 px-4 py-2 rounded-xl font-bold text-sm transition-colors ${active
      ? 'bg-indigo-600 text-white shadow-sm'
      : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'}`;
  });

  const nav = $("asNav");
  const label = $("asNavLabel");
  if (adminSummaryState.mode === 'all') {
    nav?.classList.add('hidden');
  } else {
    nav?.classList.remove('hidden');
    if (label) {
      label.textContent = adminSummaryState.mode === 'month'
        ? `${THAI_MONTHS_FULL[adminSummaryState.month - 1]} ${adminSummaryState.year + 543}`
        : `ปี ${adminSummaryState.year + 543}`;
    }
  }
}

function shiftAdminSummary(dir) {
  if (adminSummaryState.mode === 'month') {
    let m = adminSummaryState.month + dir;
    let y = adminSummaryState.year;
    if (m < 1) { m = 12; y--; } else if (m > 12) { m = 1; y++; }
    adminSummaryState.month = m;
    adminSummaryState.year = y;
  } else if (adminSummaryState.mode === 'year') {
    adminSummaryState.year += dir;
  }
  renderAdminSummaryNav();
  loadAdminSummaryData();
}

async function loadAdminSummaryData() {
  const container = $("adminSummaryResult");
  if (!container) return;

  container.classList.add("hidden");
  $("asPeriod").textContent = "กำลังคำนวณ...";
  container.classList.remove("hidden");

  try {
    const snap = await getDocs(SESSIONS);
    let totalCourt = 0, totalShuttle = 0, totalOther = 0;
    let closedRevenue = 0, expectedCollection = 0, unpaid = 0;
    let totalShuttlesQty = 0, totalGamesQty = 0, sessionsQty = 0;
    const { mode, year, month } = adminSummaryState;
    const yStr = String(year);
    const mStr = String(month).padStart(2, '0');

    snap.forEach(doc => {
      const s = doc.data();
      if (!s.date) return;

      let match = false;
      if (mode === 'all') match = true;
      else if (mode === 'year' && s.date.startsWith(yStr)) match = true;
      else if (mode === 'month' && s.date.startsWith(`${yStr}-${mStr}`)) match = true;

      if (match) {
        const totals = calcTotals(s);
        totalCourt += totals.totalCourtCost || 0;
        totalShuttle += totals.totalShuttleCost || 0;
        totalOther += totals.totalOtherCost || 0;
        totalShuttlesQty += totals.totalShuttles || 0;
        totalGamesQty += (s.matches || []).length;
        sessionsQty += 1;
        
        // Expected collection is sum of what every member owes
        const sessionExpected = (totals.perMember || []).reduce((sum, cost) => sum + cost, 0);
        expectedCollection += sessionExpected;

        // Unpaid is sum of what unpaid members owe
        let sessionUnpaid = 0;
        (s.members || []).forEach((m, idx) => {
          if (!m.isPaid) sessionUnpaid += (totals.perMember[idx] || 0);
        });
        unpaid += sessionUnpaid;

        // รายรับปิดคอร์ด (Revenue) — คำนวณเฉพาะ session ที่ปิดคอร์ดแล้วเท่านั้น
        if (s.status === "closed") {
          closedRevenue += sessionExpected;
        }
      }
    });

    $("asTotalCourt").textContent = fmt(totalCourt) + " ฿";
    $("asTotalShuttle").textContent = fmt(totalShuttle) + " ฿";
    $("asTotalOther").textContent = fmt(totalOther) + " ฿";
    $("asActualCost").textContent = fmt(closedRevenue) + " ฿";
    $("asExpectedCollection").textContent = fmt(expectedCollection) + " ฿";
    $("asUnpaid").textContent = fmt(unpaid) + " ฿";

    // 📉 Shuttle Burn Rate Analytics
    if ($("asBurnTotal")) $("asBurnTotal").textContent = `${totalShuttlesQty} ลูก`;
    if ($("asBurnTubes")) $("asBurnTubes").textContent = `~${Math.ceil(totalShuttlesQty / 12)} หลอด`;
    if ($("asBurnPerGame")) $("asBurnPerGame").textContent = totalGamesQty > 0 ? (totalShuttlesQty / totalGamesQty).toFixed(2) : "0.00";
    if ($("asBurnPerSession")) $("asBurnPerSession").textContent = sessionsQty > 0 ? (totalShuttlesQty / sessionsQty).toFixed(1) : "0.0";

    // 🏦 Load Club Kitty alongside Admin Summary
    if (typeof window.__bcLoadKitty === "function") window.__bcLoadKitty();

    let periodLabel = "ทั้งหมด (All Time)";
    if (mode === 'month') periodLabel = `${THAI_MONTHS_FULL[month - 1]} ${year + 543}`;
    else if (mode === 'year') periodLabel = `ปี ${year + 543}`;
    $("asPeriod").textContent = `ข้อมูล: ${periodLabel}`;

  } catch (err) {
    console.error(err);
    $("asPeriod").textContent = "เกิดข้อผิดพลาดในการโหลดข้อมูล";
  }
}

["Month", "Year", "All"].forEach(cap => {
  $(`btnAsMode${cap}`)?.addEventListener("click", () => {
    adminSummaryState.mode = cap.toLowerCase();
    renderAdminSummaryNav();
    loadAdminSummaryData();
  });
});
$("btnAsPrev")?.addEventListener("click", () => shiftAdminSummary(-1));
$("btnAsNext")?.addEventListener("click", () => shiftAdminSummary(1));

// --- Personal Stats ---
async function loadPersonalStatsData(playerName, filterType) {
  const container = $("personalStatsResult");
  const namesToSearch = (playerName || "")
    .split("+")
    .map(n => n.trim().toLowerCase())
    .filter(Boolean);
  
  if (namesToSearch.length === 0) {
    toast("กรุณาใส่ชื่อผู้เล่น");
    return;
  }

  // จดจำชื่อไว้แนะนำคราวหน้า (แยกทีละชื่อ)
  (playerName || "").split("+").forEach(n => {
    const trimmed = n.trim();
    if (trimmed) {
      addKnownMember(trimmed);
    }
  });

  container.classList.add("hidden");
  $("psPeriod").textContent = "กำลังคำนวณ...";
  container.classList.remove("hidden");
  $("psName").textContent = playerName;

  try {
    const snap = await getDocs(query(SESSIONS, orderBy("date", "desc")));
    let sessionsCount = 0, gamesPlayed = 0, shuttlesUsed = 0, totalCost = 0;
    const historyList = [];
    const now = new Date();
    const currYear = String(now.getFullYear());
    const currMonth = String(now.getMonth() + 1).padStart(2, '0');

    snap.forEach(doc => {
      const s = doc.data();
      if (!s.date || !s.members) return;
      
      let match = false;
      if (filterType === 'all') match = true;
      else if (filterType === 'year' && s.date.startsWith(currYear)) match = true;
      else if (filterType === 'month' && s.date.startsWith(`${currYear}-${currMonth}`)) match = true;

      if (!match) return;

      // ค้นหาสมาชิกทั้งหมดในสัญจรนี้ที่มีชื่อตรงกับในรายการค้นหา
      const matchedMembers = [];
      s.members.forEach((m, idx) => {
        const mNameNormalized = (m.name || "").trim().toLowerCase();
        if (namesToSearch.includes(mNameNormalized)) {
          matchedMembers.push({ member: m, index: idx });
        }
      });

      if (matchedMembers.length > 0) {
        sessionsCount++;
        const totals = calcTotals(s);
        
        let sGames = 0;
        let sShuttles = 0;
        let sCost = 0;
        let sPaid = true;

        matchedMembers.forEach(({ member, index }) => {
          // Count games for this player
          let pGames = 0;
          (s.matches || []).forEach(matchObj => {
            const pIds = matchObj.players || [matchObj.a1, matchObj.a2, matchObj.b1, matchObj.b2].filter(Boolean);
            if (pIds.includes(member.id)) pGames++;
          });
          sGames += pGames;

          // Shuttles
          const pShuttles = (member.shuttlesUsed || 0) + (totals.matchShuttlesMap ? totals.matchShuttlesMap[member.id] || 0 : 0);
          sShuttles += pShuttles;

          // Cost
          const pCost = totals.perMember[index] || 0;
          sCost += pCost;

          if (!member.isPaid) {
            sPaid = false;
          }
        });

        gamesPlayed += sGames;
        shuttlesUsed += sShuttles;
        totalCost += sCost;

        {
          historyList.push({
            date: s.date,
            location: s.location,
            cost: sCost,
            paid: sPaid
          });
        }
      }
    });

    $("psSessions").textContent = sessionsCount;
    $("psGames").textContent = gamesPlayed;
    $("psShuttles").textContent = shuttlesUsed;
    $("psTotalCost").textContent = fmt(totalCost) + " ฿";

    const histContainer = $("psHistoryList");
    if (historyList.length === 0) {
      histContainer.innerHTML = `<p class="text-slate-400 text-sm text-center py-2">ไม่พบประวัติการเล่นในช่วงเวลานี้</p>`;
    } else {
      const rowHtml = (h) => {
        const d = new Date(h.date);
        const dateStr = isNaN(d) ? h.date : d.toLocaleDateString('th-TH', { year: 'numeric', month: 'short', day: 'numeric' });
        return `
        <div class="flex justify-between items-center p-3 bg-slate-50 dark:bg-slate-900/50 rounded-lg text-sm">
          <div>
            <div class="font-bold text-slate-700 dark:text-slate-300">${dateStr}</div>
            <div class="text-xs text-slate-500 dark:text-slate-400">${escapeHtml(h.location || 'ไม่ระบุสถานที่')}</div>
          </div>
          <div class="text-right">
            <div class="font-bold ${h.paid ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}">${fmt(h.cost)} ฿</div>
            <div class="text-[10px] ${h.paid ? 'text-emerald-500' : 'text-rose-500'}">${h.paid ? 'จ่ายแล้ว' : 'ค้างจ่าย'}</div>
          </div>
        </div>`;
      };
      // แสดง 10 ทีมล่าสุดก่อน ที่เหลือกด "ดูทั้งหมด"
      const HIST_PREVIEW = 10;
      const renderHist = (all) => {
        const list = all ? historyList : historyList.slice(0, HIST_PREVIEW);
        let html = list.map(rowHtml).join("");
        if (historyList.length > HIST_PREVIEW) {
          html += all
            ? `<button id="psHistToggle" class="w-full py-2 text-xs font-semibold text-slate-500 dark:text-slate-400 hover:underline">ย่อรายการ ▲</button>`
            : `<button id="psHistToggle" class="w-full py-2 text-xs font-semibold text-emerald-600 dark:text-emerald-400 hover:underline">ดูทั้งหมด (${historyList.length} ทีม) ▼</button>`;
        }
        histContainer.innerHTML = html;
        $("psHistToggle")?.addEventListener("click", () => renderHist(!all));
      };
      renderHist(false);
    }

    let periodLabel = "ทั้งหมด (All Time)";
    if (filterType === 'month') periodLabel = `เดือน ${currMonth}/${currYear}`;
    else if (filterType === 'year') periodLabel = `ปี ${currYear}`;
    $("psPeriod").textContent = `ข้อมูล: ${periodLabel}`;

    // Save latest stats snapshot for Shareable Personal Stats Card export
    window.__bcLastPersonalStats = {
      name: $("psName")?.textContent || playerName,
      periodLabel,
      sessionsCount,
      gamesPlayed,
      shuttlesUsed,
      totalCost
    };

  } catch (err) {
    console.error(err);
    $("psPeriod").textContent = "เกิดข้อผิดพลาดในการโหลดข้อมูล";
  }
}

// ============================================================
// 🔎 Personal Stats — Chip/Token input + Smart name suggestions
// ============================================================
// พิมพ์/กดชื่อ → กลายเป็น chip ในกล่อง พร้อม + คั่นอัตโนมัติ ใส่คนถัดไปได้เลย
// Suggestion แนะนำชื่อที่ "ใกล้เคียง" กับชื่อที่เลือกไว้ (รองรับไทย+อังกฤษ) จนกว่าจะไม่มีชื่อใกล้เคียง

let allPlayerNamesCache = null;   // Set ของชื่อผู้เล่นทั้งหมด (local + cloud)
let playerSkillCache = new Map(); // nameLower → ระดับมือล่าสุดที่เคยตั้ง (จำข้ามทีม)
let statsChips = [];              // ชื่อที่เลือกไว้ (display form)
let statsSuggList = [];           // รายการ suggestion ปัจจุบัน (index-based เพื่อเลี่ยงปัญหา escaping)

// ---- Thai → rough Latin phonetic (สำหรับจับคู่ข้ามภาษา เช่น บอล ~ Ball, เอก ~ Ek) ----
const THAI_ROMAN_MAP = {
  'ก':'k','ข':'kh','ฃ':'kh','ค':'kh','ฅ':'kh','ฆ':'kh','ง':'ng',
  'จ':'j','ฉ':'ch','ช':'ch','ซ':'s','ฌ':'ch','ญ':'y',
  'ฎ':'d','ฏ':'t','ฐ':'th','ฑ':'th','ฒ':'th','ณ':'n',
  'ด':'d','ต':'t','ถ':'th','ท':'th','ธ':'th','น':'n',
  'บ':'b','ป':'p','ผ':'ph','ฝ':'f','พ':'ph','ฟ':'f','ภ':'ph','ม':'m',
  'ย':'y','ร':'r','ล':'l','ว':'w','ศ':'s','ษ':'s','ส':'s',
  'ห':'h','ฬ':'l','อ':'o','ฮ':'h',
  'ะ':'a','ั':'a','า':'a','ำ':'am','ิ':'i','ี':'i','ึ':'ue','ื':'ue',
  'ุ':'u','ู':'u','เ':'e','แ':'ae','โ':'o','ใ':'ai','ไ':'ai','ๅ':'a',
  '็':'','่':'','้':'','๊':'','๋':'','์':'','ฺ':'','ฯ':'','ๆ':''
};

function phoneticKey(str) {
  let out = '';
  for (const ch of String(str).toLowerCase()) {
    if (Object.prototype.hasOwnProperty.call(THAI_ROMAN_MAP, ch)) out += THAI_ROMAN_MAP[ch];
    else if (/[a-z0-9]/.test(ch)) out += ch;
  }
  // ยุบตัวอักษรซ้ำ (ball→bal, ee→e) เพื่อจับเสียงที่ใกล้กัน
  return out.replace(/(.)\1+/g, '$1');
}

function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  const dp = Array.from({ length: m + 1 }, (_, i) => i);
  for (let j = 1; j <= n; j++) {
    let prev = dp[0];
    dp[0] = j;
    for (let i = 1; i <= m; i++) {
      const tmp = dp[i];
      dp[i] = Math.min(dp[i] + 1, dp[i - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[m];
}

function simRatio(a, b) {
  if (!a && !b) return 1;
  const L = Math.max(a.length, b.length) || 1;
  return 1 - levenshtein(a, b) / L;
}

// คะแนนความใกล้เคียง 0..1 ระหว่างชื่อสองชื่อ (รองรับ substring, typo, ข้ามภาษาไทย/อังกฤษ)
function nameSimilarity(query, cand) {
  const q = String(query).toLowerCase().trim();
  const c = String(cand).toLowerCase().trim();
  if (!q || !c) return 0;
  if (q === c) return 1;
  let best = simRatio(q, c);
  if (c.includes(q) || q.includes(c)) {
    const s = Math.min(q.length, c.length), l = Math.max(q.length, c.length);
    best = Math.max(best, 0.7 + 0.3 * (s / l));
  }
  const pq = phoneticKey(q), pc = phoneticKey(c);
  if (pq && pc) {
    best = Math.max(best, simRatio(pq, pc));
    if (pc.includes(pq) || pq.includes(pc)) {
      const s = Math.min(pq.length, pc.length), l = Math.max(pq.length, pc.length);
      best = Math.max(best, 0.65 + 0.3 * (s / l));
    }
  }
  return best;
}

function getAllKnownNames() {
  const set = new Set(getKnownMembers());
  if (allPlayerNamesCache) allPlayerNamesCache.forEach(n => set.add(n));
  return Array.from(set);
}

// ---- Chip rendering ----
function renderStatsChips() {
  const box = $("statsChipsBox");
  const input = $("fldStatsPlayerName");
  if (!box || !input) return;
  box.querySelectorAll('[data-chip]').forEach(n => n.remove());
  statsChips.forEach((name, i) => {
    const chip = document.createElement('span');
    chip.setAttribute('data-chip', String(i));
    chip.className = 'inline-flex items-center gap-0.5 bg-emerald-100 dark:bg-emerald-900/40 text-emerald-800 dark:text-emerald-300 text-sm font-semibold pl-2 pr-1 py-1 rounded-lg';
    const plus = i > 0 ? '<span class="text-emerald-500 font-bold mr-1">+</span>' : '';
    chip.innerHTML = `${plus}<span>${escapeHtml(name)}</span>`;
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'ml-0.5 w-4 h-4 flex items-center justify-center rounded text-emerald-600 dark:text-emerald-300 hover:bg-emerald-200 dark:hover:bg-emerald-800 leading-none';
    x.textContent = '×';
    x.addEventListener('click', (e) => { e.stopPropagation(); removeStatsChip(i); });
    chip.appendChild(x);
    box.insertBefore(chip, input);
  });
  input.placeholder = statsChips.length ? '+ เพิ่มชื่อคนถัดไป…' : 'พิมพ์ชื่อผู้เล่น เช่น Ball / บอล…';
}

function addStatsChip(name) {
  const t = String(name).trim();
  if (!t) return;
  if (!statsChips.some(c => c.toLowerCase() === t.toLowerCase())) {
    statsChips.push(t);
    addKnownMember(t);
  }
  const input = $("fldStatsPlayerName");
  if (input) input.value = '';
  renderStatsChips();
  renderStatsSuggestions();   // refresh → คราวนี้จะแนะนำชื่อใกล้เคียงกับที่เลือก
  input?.focus();
}

function removeStatsChip(i) {
  statsChips.splice(i, 1);
  renderStatsChips();
  renderStatsSuggestions();
  $("fldStatsPlayerName")?.focus();
}

// ---- Smart suggestions ----
function renderStatsSuggestions() {
  const box = $("statsSuggestBox");
  const input = $("fldStatsPlayerName");
  if (!box || !input) return;

  const typed = input.value.trim();
  const selectedLc = new Set(statsChips.map(c => c.toLowerCase()));
  const all = getAllKnownNames().filter(n => !selectedLc.has(n.toLowerCase()));

  let ranked;
  if (typed) {
    // กำลังพิมพ์ → เรียงตามความเกี่ยวข้องกับสิ่งที่พิมพ์ (prefix > substring > fuzzy)
    const tl = typed.toLowerCase();
    ranked = all.map(n => {
      const nl = n.toLowerCase();
      let s;
      if (nl.startsWith(tl)) s = 1;
      else if (nl.includes(tl)) s = 0.85;
      else s = nameSimilarity(typed, n);
      return { n, s };
    }).filter(x => x.s >= 0.45).sort((a, b) => b.s - a.s).slice(0, 8);
  } else if (statsChips.length) {
    // เลือกชื่อไว้แล้ว + ช่องว่าง → แนะนำชื่อที่ใกล้เคียงกับชื่อที่เลือก (ไทย/อังกฤษ)
    ranked = all.map(n => {
      let s = 0;
      statsChips.forEach(c => { s = Math.max(s, nameSimilarity(c, n)); });
      return { n, s };
    }).filter(x => x.s >= 0.55).sort((a, b) => b.s - a.s).slice(0, 8);
  } else {
    // ยังไม่มีอะไร → โชว์ชื่อทั้งหมด (เรียง ก-ฮ/A-Z) ไม่กี่รายการ
    ranked = all.slice().sort((a, b) => a.localeCompare(b, 'th')).slice(0, 8).map(n => ({ n, s: 0 }));
  }

  statsSuggList = ranked.map(r => r.n);

  if (statsSuggList.length === 0) {
    if (statsChips.length && !typed) {
      box.innerHTML = `<div class="px-4 py-3 text-sm text-slate-400">ไม่มีชื่อใกล้เคียงเพิ่มเติม</div>`;
      box.classList.remove('hidden');
    } else {
      box.classList.add('hidden');
    }
    return;
  }

  const icon = (statsChips.length && !typed) ? '+' : '🔍';
  box.innerHTML = statsSuggList.map((n, i) => `
    <button type="button" data-sugg-idx="${i}" class="w-full text-left px-4 py-2.5 hover:bg-emerald-50 dark:hover:bg-emerald-900/30 text-sm border-b border-slate-100 dark:border-slate-800 last:border-0 flex items-center gap-2">
      <span class="text-emerald-500 shrink-0">${icon}</span>
      <span class="truncate">${escapeHtml(n)}</span>
    </button>`).join('');
  box.querySelectorAll('[data-sugg-idx]').forEach(btn => {
    // ใช้ mousedown + preventDefault เพื่อไม่ให้ input blur ก่อนคลิกติด
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const idx = parseInt(btn.dataset.suggIdx, 10);
      if (!isNaN(idx) && statsSuggList[idx]) addStatsChip(statsSuggList[idx]);
    });
  });
  box.classList.remove('hidden');
}

function runPersonalStatsSearch() {
  const input = $("fldStatsPlayerName");
  if (input && input.value.trim()) addStatsChip(input.value);   // ผูกชื่อที่ค้างพิมพ์เป็น chip ด้วย
  if (statsChips.length === 0) { toast("กรุณาใส่ชื่อผู้เล่น"); return; }
  $("statsSuggestBox")?.classList.add('hidden');
  loadPersonalStatsData(statsChips.join(' + '), $("fldStatsFilter").value);
}

(function setupStatsChipInput() {
  const box = $("statsChipsBox");
  const input = $("fldStatsPlayerName");
  const sugg = $("statsSuggestBox");
  if (!box || !input) return;

  box.addEventListener('click', (e) => { if (e.target === box) input.focus(); });
  input.addEventListener('focus', renderStatsSuggestions);
  input.addEventListener('input', renderStatsSuggestions);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (input.value.trim()) addStatsChip(input.value);
      else runPersonalStatsSearch();
    } else if (e.key === '+' || e.key === ',') {
      e.preventDefault();
      if (input.value.trim()) addStatsChip(input.value);
    } else if (e.key === 'Backspace' && !input.value && statsChips.length) {
      removeStatsChip(statsChips.length - 1);
    }
  });

  document.addEventListener('click', (e) => {
    if (sugg && !box.contains(e.target) && !sugg.contains(e.target)) sugg.classList.add('hidden');
  });

  $("btnLoadPersonalStats")?.addEventListener('click', runPersonalStatsSearch);
})();

// โหลดรายชื่อผู้เล่นทั้งหมดเข้า cache (เรียกตอนเข้าหน้า personal-stats) แล้ว refresh suggestion
// โหลดรายชื่อ + ระดับมือล่าสุดของผู้เล่นทั้งหมดจาก cloud (cache ครั้งเดียว/เซสชัน)
async function loadPlayerProfiles() {
  if (allPlayerNamesCache) return;   // โหลดแล้ว
  const names = new Set(getKnownMembers());
  const skills = new Map();
  try {
    // เรียงทีมใหม่→เก่า เพื่อให้ระดับมือจากทีมล่าสุดของแต่ละชื่อชนะ
    const snap = await getDocs(query(SESSIONS, orderBy("date", "desc")));
    snap.forEach(doc => {
      const s = doc.data();
      (s.members || []).forEach(m => {
        if (!m.name) return;
        const trimmed = m.name.trim();
        if (!trimmed) return;
        names.add(trimmed);
        const lc = trimmed.toLowerCase();
        if (!skills.has(lc) && m.skill) skills.set(lc, m.skill);
      });
    });
  } catch (err) {
    console.warn("loadPlayerProfiles failed:", err);
  }
  allPlayerNamesCache = names;
  playerSkillCache = skills;
}

// คืนระดับมือที่จำไว้ของชื่อนี้ (จากทีมก่อนๆ) — ไม่มี = null
function rememberedSkill(name) {
  if (!name) return null;
  return playerSkillCache.get(String(name).trim().toLowerCase()) || null;
}

async function populatePlayerDatalist() {
  renderStatsChips();
  await loadPlayerProfiles();
  try { renderStatsSuggestions(); } catch (_) {}
}

let editingPlayerIdx = null;
let editingPlayerIsAdmin = true;
let editingPlayerSkill = null;
let editingPlayerBuddyId = null;

// Public Join form state
let currentJoinSkill = null;

function populateBuddyDropdown(selectEl, currentBuddyId, excludeMemberId = null) {
  if (!selectEl) return;
  const members = currentSession?.members || [];
  let html = '<option value="">ไม่มี Buddy</option>';
  members.forEach(m => {
    if (excludeMemberId && m.id === excludeMemberId) return;
    const selected = m.id === currentBuddyId ? 'selected' : '';
    html += `<option value="${m.id}" ${selected}>${escapeHtml(m.name)}</option>`;
  });
  selectEl.innerHTML = html;
}

function updateJoinSkillUI() {
  const container = $("joinSkillSection");
  if (!container) return;
  container.querySelectorAll("button[data-join-skill]").forEach(btn => {
    const s = btn.dataset.joinSkill;
    if (s === currentJoinSkill) {
      btn.className = "py-2.5 rounded-xl font-bold border transition-all text-sm flex flex-col items-center justify-center bg-indigo-600 border-indigo-600 text-white shadow-md scale-95";
    } else {
      btn.className = "py-2.5 rounded-xl font-bold border transition-all text-sm flex flex-col items-center justify-center bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800";
    }
  });
}

// Bind Join Form selectors
$("joinSkillSection")?.querySelectorAll("button[data-join-skill]").forEach(btn => {
  btn.addEventListener("click", () => {
    currentJoinSkill = btn.dataset.joinSkill;
    updateJoinSkillUI();
  });
});

// Settings Modal controls
function updateModalSkillUI() {
  const container = $("playerModalSkillSection");
  if (!container) return;
  container.querySelectorAll("button[data-skill-opt]").forEach(btn => {
    const s = btn.dataset.skillOpt;
    if (s === editingPlayerSkill) {
      btn.className = "py-2.5 rounded-xl font-bold border transition-all text-sm flex flex-col items-center justify-center bg-indigo-600 border-indigo-600 text-white shadow-md scale-95";
    } else {
      btn.className = "py-2.5 rounded-xl font-bold border transition-all text-sm flex flex-col items-center justify-center bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800";
    }
  });
}

// Bind Settings Modal selectors
$("playerModalSkillSection")?.querySelectorAll("button[data-skill-opt]").forEach(btn => {
  btn.addEventListener("click", () => {
    // Toggle: re-clicking the active skill clears it
    editingPlayerSkill = (editingPlayerSkill === btn.dataset.skillOpt) ? null : btn.dataset.skillOpt;
    updateModalSkillUI();
  });
});

// Close player modal
$("btnClosePlayerSettings")?.addEventListener("click", () => $("playerSettingsModal").classList.add("hidden"));
$("playerSettingsModal")?.addEventListener("click", e => {
  if (e.target.id === "playerSettingsModal") $("playerSettingsModal").classList.add("hidden");
});

$("btnEditPlayerName")?.addEventListener("click", () => {
  const currentName = $("playerModalName").textContent.trim();
  const newName = prompt("แก้ไขชื่อผู้เล่น:", currentName);
  if (newName !== null && newName.trim() !== "") {
    $("playerModalName").textContent = newName.trim();
  }
});

function openPlayerSettingsModal(idx, isAdminView) {
  const members = currentSession?.members || [];
  const m = members[idx];
  if (!m) return;
  
  editingPlayerIdx = idx;
  editingPlayerIsAdmin = isAdminView;
  editingPlayerSkill = m.skill || null;
  editingPlayerBuddyId = m.buddyId || members.find(x => x.buddyId === m.id)?.id || null;
  
  $("playerModalName").textContent = m.name;
  
  // The settings modal is only accessible by administrators/managers.
  // We always show both the Skill and Buddy sections so they can configure players at any time.
  const skillSec = $("playerModalSkillSection");
  const buddySec = $("playerModalBuddySection");
  
  if (skillSec) skillSec.classList.toggle("hidden", !isAdminView);
  if (buddySec) {
    buddySec.classList.remove("hidden");
    // Populate Buddy dropdown
    populateBuddyDropdown($("fldPlayerBuddy"), editingPlayerBuddyId, m.id);
  }
  
  // Populate Shuttle Exclusion fields
  const fldExType = $("fldPlayerExclusionType");
  const fldExCount = $("fldPlayerExclusionCount");
  const countSec = $("playerExclusionCountSection");
  if (fldExType && fldExCount && countSec) {
    if (m.excludeAllShuttles) {
      fldExType.value = "all";
      fldExCount.value = "";
      countSec.classList.add("hidden");
    } else if (m.shuttlesExcluded && m.shuttlesExcluded > 0) {
      fldExType.value = "partial";
      fldExCount.value = m.shuttlesExcluded;
      countSec.classList.remove("hidden");
    } else {
      fldExType.value = "none";
      fldExCount.value = "";
      countSec.classList.add("hidden");
    }
  }

  // Populate Manual Fee field
  const fldManualFee = $("fldPlayerManualFee");
  if (fldManualFee) {
    fldManualFee.value = (m.manualFee !== undefined && m.manualFee !== null) ? m.manualFee : "";
  }

  // Pause & Left Early toggles — เฉพาะฝั่งแอดมิน (หน้าลงชื่อของสมาชิกไม่ให้ปลดเอง)
  $("playerModalPauseSection")?.classList.toggle("hidden", !isAdminView);
  updatePlayerPauseUI(!!m.isPaused);
  updatePlayerLeftUI(!!m.hasLeft);

  // Render current values
  updateModalSkillUI();
  
  $("playerSettingsModal").classList.remove("hidden");
}

// ปุ่มพักคิวใน pop-up ผู้เล่น — สีเหลืองอำพันเหมือนแถวสมาชิกที่พักคิว
const PAUSE_ON_CLASSES = ["bg-amber-50", "dark:bg-amber-950/40", "border-amber-300", "dark:border-amber-800/60", "text-amber-700", "dark:text-amber-300"];
const PAUSE_OFF_CLASSES = ["bg-white", "dark:bg-slate-900", "border-slate-200", "dark:border-slate-700", "text-slate-700", "dark:text-slate-300"];
const LEFT_ON_CLASSES = ["bg-slate-200", "dark:bg-slate-700", "border-slate-400", "dark:border-slate-500", "text-slate-900", "dark:text-white"];
const LEFT_OFF_CLASSES = ["bg-white", "dark:bg-slate-900", "border-slate-200", "dark:border-slate-700", "text-slate-700", "dark:text-slate-300"];

function updatePlayerPauseUI(paused) {
  const btn = $("btnPlayerPauseToggle");
  if (!btn) return;
  btn.classList.remove(...PAUSE_ON_CLASSES, ...PAUSE_OFF_CLASSES);
  btn.classList.add(...(paused ? PAUSE_ON_CLASSES : PAUSE_OFF_CLASSES));
  $("playerPauseIcon").textContent = paused ? "▶️" : "⏸️";
  $("playerPauseLabel").textContent = paused ? "พักคิวอยู่" : "พักคิว";
  $("playerPauseHint").textContent = paused ? "แตะเพื่อกลับเข้าคิว" : "พักชั่วคราว";
}

function updatePlayerLeftUI(hasLeft) {
  const btn = $("btnPlayerLeftToggle");
  if (!btn) return;
  btn.classList.remove(...LEFT_ON_CLASSES, ...LEFT_OFF_CLASSES);
  btn.classList.add(...(hasLeft ? LEFT_ON_CLASSES : LEFT_OFF_CLASSES));
  $("playerLeftIcon").textContent = hasLeft ? "↩️" : "🏠";
  $("playerLeftLabel").textContent = hasLeft ? "กลับก่อนแล้ว" : "กลับก่อน";
  $("playerLeftHint").textContent = hasLeft ? "แตะเพื่อกลับมาเล่น" : "เลิกเล่น · ยังคิดเงิน";
}

$("btnPlayerPauseToggle")?.addEventListener("click", () => {
  if (editingPlayerIdx === null || !editingPlayerIsAdmin) return;
  const members = [...(currentSession?.members || [])];
  const m = members[editingPlayerIdx];
  if (!m) return;
  const paused = !m.isPaused;
  saveMembers(arr => arr.map(x => x.id === m.id ? { ...x, isPaused: paused, hasLeft: paused ? false : !!x.hasLeft } : x));
  updatePlayerPauseUI(paused);
  if (paused) updatePlayerLeftUI(false);
  toast(paused ? `⏸️ พักคิว ${m.name} แล้ว` : `พาคุณ ${m.name} กลับเข้าคิวเรียบร้อย 🏸`);
});

$("btnPlayerLeftToggle")?.addEventListener("click", () => {
  if (editingPlayerIdx === null || !editingPlayerIsAdmin) return;
  const members = [...(currentSession?.members || [])];
  const m = members[editingPlayerIdx];
  if (!m) return;
  const left = !m.hasLeft;
  saveMembers(arr => arr.map(x => x.id === m.id ? { ...x, hasLeft: left, isPaused: left ? false : !!x.isPaused } : x));
  updatePlayerLeftUI(left);
  if (left) updatePlayerPauseUI(false);
  toast(left ? `🏠 ${m.name} กลับก่อนแล้ว (ไม่ดึงลงเกม · ยังคิดเงินปกติ)` : `พาคุณ ${m.name} กลับมาเล่นต่อเรียบร้อย 🏸`);
});

$("btnSavePlayerSettings")?.addEventListener("click", async () => {
  if (editingPlayerIdx === null) return;
  
  const saveBtn = $("btnSavePlayerSettings");
  saveBtn.disabled = true;
  saveBtn.textContent = "กำลังบันทึก...";
  
  try {
    const ref = doc(db, "sessions", currentSessionId);
    const chosenBuddyId = $("fldPlayerBuddy")?.value || null;
    const exType = $("fldPlayerExclusionType")?.value || "none";
    const exCountVal = $("fldPlayerExclusionCount")?.value.trim() || "";
    const manualFeeVal = $("fldPlayerManualFee")?.value.trim() || "";
    const chosenName = $("playerModalName").textContent.trim();
    
    let finalExcludeAllShuttles = false;
    let finalShuttlesExcluded = 0;
    
    if (exType === "all") {
      finalExcludeAllShuttles = true;
    } else if (exType === "partial") {
      if (exCountVal === "" || isNaN(parseInt(exCountVal, 10))) {
        finalExcludeAllShuttles = true;
      } else {
        finalShuttlesExcluded = Math.max(1, parseInt(exCountVal, 10));
      }
    }

    let finalManualFee = null;
    if (manualFeeVal !== "" && !isNaN(parseFloat(manualFeeVal))) {
      finalManualFee = parseFloat(manualFeeVal);
    }
    
    // อ้างผู้เล่นด้วย id แล้วแก้บนรายการล่าสุดจาก server (ลำดับในเครื่องอาจค้าง)
    const playerId = (currentSession?.members || [])[editingPlayerIdx]?.id;
    if (!playerId) throw new Error("ไม่พบผู้เล่นคนนี้");
    const applySettings = (arr) => arr.map(y => {
      if (y.id === playerId) {
        return {
          ...y,
          name: chosenName, // Save edited name
          skill: editingPlayerSkill || null,
          buddyId: chosenBuddyId,
          excludeAllShuttles: finalExcludeAllShuttles,
          shuttlesExcluded: finalShuttlesExcluded,
          manualFee: finalManualFee
        };
      }
      // คนที่เคยจับคู่กับผู้เล่นนี้ แต่ตอนนี้ไม่ได้เลือกแล้ว → ปลดคู่
      if (y.buddyId === playerId && chosenBuddyId !== y.id) return { ...y, buddyId: null };
      return y;
    });

    if (editingPlayerIsAdmin) {
      if (await saveMembers(applySettings)) toast("บันทึกการตั้งค่าผู้เล่นสำเร็จ ✨");
    } else {
      await txUpdateList(ref, "members", applySettings);
      toast("ตั้งค่าผู้เล่นเรียบร้อยครับ ✨");
    }
    
    $("playerSettingsModal").classList.add("hidden");
  } catch (err) {
    console.error(err);
    toast("เกิดข้อผิดพลาด: " + err.message);
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = "บันทึกตั้งค่า";
  }
});

// ============================================================
// Init
// ============================================================
// ============================================================
// 🏆 อันดับผู้ใช้จ่ายสูงสุด (Spending Ranking)
// เก็บที่ settings/rankings → { list: { <id>: { year, players:[{names:[...]}], updatedAt } } }
// (Firestore rules ให้ client เขียนได้เฉพาะ sessions/settings — collection ใหม่ถูกบล็อก)
// ============================================================
const RANKINGS_DOC = doc(db, "settings", "rankings");
const RANK_SLOTS = 10;
let rankSessionsCache = null;   // session ทั้งหมด (โหลดใหม่ทุกครั้งที่เข้าหน้า)
let rankState = null;           // { id, year, players: [{ names: [...] }] }
let rankDirty = false;
let rankEditIdx = null;         // index ใน rankState.players (-1 = เพิ่มใหม่)
let rankChips = [];
let rankSuggList = [];

// คำนวณแบบเดียวกับ loadPersonalStatsData: จับชื่อตรงตัว (ไม่สนตัวพิมพ์) รวมทุกชื่อที่เลือก
function rankCalcPlayer(names, year) {
  const lc = (names || []).map(n => String(n).trim().toLowerCase()).filter(Boolean);
  let sessions = 0, games = 0, shuttles = 0, cost = 0;
  (rankSessionsCache || []).forEach(s => {
    if (!s.date || !s.members || !String(s.date).startsWith(String(year))) return;
    const matched = [];
    s.members.forEach((m, idx) => {
      if (lc.includes((m.name || "").trim().toLowerCase())) matched.push({ member: m, index: idx });
    });
    if (!matched.length) return;
    sessions++;
    const totals = calcTotals(s);
    matched.forEach(({ member, index }) => {
      (s.matches || []).forEach(mo => {
        const p = mo.players || [mo.a1, mo.a2, mo.b1, mo.b2].filter(Boolean);
        if (p.includes(member.id)) games++;
      });
      shuttles += (member.shuttlesUsed || 0) + (totals.matchShuttlesMap ? totals.matchShuttlesMap[member.id] || 0 : 0);
      cost += totals.perMember[index] || 0;
    });
  });
  return { sessions, games, shuttles, cost };
}

const rankShortestName = (names) => (names || []).slice().sort((a, b) => a.length - b.length)[0] || "";

// คืนแถวที่คำนวณแล้ว เรียงจากจ่ายมาก → น้อย
function rankRows(players, year) {
  return (players || [])
    .filter(p => p && (p.names || []).length)
    .map(p => ({ names: p.names, display: rankShortestName(p.names), ...rankCalcPlayer(p.names, year) }))
    .sort((a, b) => b.cost - a.cost || b.games - a.games);
}

async function rankLoadSessions() {
  const snap = await getDocs(query(SESSIONS, orderBy("date", "desc")));
  rankSessionsCache = [];
  snap.forEach(d => rankSessionsCache.push(d.data()));
}

function rankYears() {
  const set = new Set([String(new Date().getFullYear())]);
  (rankSessionsCache || []).forEach(s => { if (s.date) set.add(String(s.date).slice(0, 4)); });
  return [...set].filter(y => /^\d{4}$/.test(y)).sort().reverse();
}

const rankMedal = (i) => ["🥇", "🥈", "🥉"][i] || `${i + 1}`;

// ---------- หน้า list (เหมือนรายการ Court) ----------
async function loadRankingsList() {
  const box = $("rankingsList");
  if (!box) return;
  box.innerHTML = `<p class="text-slate-400 text-center py-6 text-sm">กำลังโหลด...</p>`;
  try {
    const [snap] = await Promise.all([getDoc(RANKINGS_DOC), rankLoadSessions()]);
    const list = snap.exists() ? (snap.data().list || {}) : {};
    const items = Object.entries(list).map(([id, r]) => ({ id, ...r }))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    if (!items.length) {
      box.innerHTML = `<p class="text-slate-400 text-center py-6 text-sm">ยังไม่มีอันดับที่บันทึกไว้ กด "+ สร้างใหม่" ได้เลย</p>`;
      return;
    }
    box.innerHTML = items.map(r => {
      const rows = rankRows(r.players, r.year);
      const top = rows[0];
      const saved = r.updatedAt ? new Date(r.updatedAt).toLocaleDateString("th-TH", { day: "numeric", month: "short", year: "numeric" }) : "-";
      return `
      <div class="relative">
        <a href="#/ranking/${r.id}" class="block p-3 pr-10 rounded-xl border-2 border-emerald-200 dark:border-emerald-800/50 bg-emerald-50 dark:bg-emerald-900/20 hover:border-emerald-400 transition">
          <div class="flex items-start justify-between gap-2">
            <div class="flex-1 min-w-0">
              <div class="font-semibold truncate text-emerald-900 dark:text-emerald-300">🏆 อันดับปี ${Number(r.year) + 543}</div>
              <div class="text-xs text-emerald-700/70 dark:text-emerald-400/70 mt-0.5">${rows.length} คน · บันทึก ${saved}</div>
            </div>
            <div class="text-right shrink-0">
              ${top ? `<div class="font-bold text-emerald-700 dark:text-emerald-400 truncate max-w-[9rem]">🥇 ${escapeHtml(top.display)}</div>
              <div class="text-xs text-emerald-700/70 dark:text-emerald-400/70">${fmt(top.cost)} ฿</div>` : ""}
            </div>
          </div>
        </a>
        <button data-rank-del="${r.id}" class="absolute top-3 right-2 w-8 h-8 rounded-lg flex items-center justify-center text-slate-300 hover:bg-red-50 hover:text-red-500 transition-colors" title="ลบอันดับนี้">✕</button>
      </div>`;
    }).join("");
    box.querySelectorAll("[data-rank-del]").forEach(btn => btn.addEventListener("click", async () => {
      if (!confirm("ต้องการลบอันดับนี้ใช่หรือไม่?")) return;
      try {
        await updateDoc(RANKINGS_DOC, { [`list.${btn.dataset.rankDel}`]: deleteField() });
        toast("ลบแล้ว");
        loadRankingsList();
      } catch (err) { toast("ลบไม่ได้: " + err.message); }
    }));
  } catch (err) {
    console.error(err);
    box.innerHTML = `<p class="text-red-500 text-center py-6 text-sm">โหลดผิดพลาด: ${escapeHtml(err.message)}</p>`;
  }
}

// ---------- หน้า editor ----------
async function openRankingEditor(id) {
  const table = $("rankTable");
  table.innerHTML = `<p class="text-slate-400 text-center py-6 text-sm">กำลังคำนวณ...</p>`;
  rankDirty = false;
  updateRankSaveBtn();
  try {
    const tasks = [rankLoadSessions()];
    try { tasks.push(loadPlayerProfiles()); } catch (_) {}
    let saved = null;
    if (id) tasks.push(getDoc(RANKINGS_DOC).then(snap => { saved = snap.exists() ? (snap.data().list || {})[id] : null; }));
    await Promise.all(tasks);
    if (id && !saved) {
      table.innerHTML = `<p class="text-slate-400 text-center py-6 text-sm">ไม่พบอันดับนี้ (อาจถูกลบไปแล้ว)</p>`;
      return;
    }
    rankState = saved
      ? { id, year: String(saved.year), players: (saved.players || []).map(p => ({ names: [...(p.names || [])] })) }
      : { id: null, year: String(new Date().getFullYear()), players: [] };
    const sel = $("fldRankYear");
    const years = rankYears();
    if (!years.includes(rankState.year)) years.unshift(rankState.year);
    sel.innerHTML = years.map(y => `<option value="${y}">ปี ${Number(y) + 543}</option>`).join("");
    sel.value = rankState.year;
    renderRankTable();
  } catch (err) {
    console.error(err);
    table.innerHTML = `<p class="text-red-500 text-center py-6 text-sm">โหลดผิดพลาด: ${escapeHtml(err.message)}</p>`;
  }
}

function updateRankSaveBtn() {
  const b = $("btnSaveRanking");
  if (!b) return;
  b.textContent = rankDirty ? "💾 บันทึก •" : "💾 บันทึก";
}

function renderRankTable() {
  const table = $("rankTable");
  if (!rankState) return;
  const rows = rankRows(rankState.players, rankState.year);
  // เก็บลำดับใหม่กลับเข้า state (เรียงตามยอดจ่ายอัตโนมัติ)
  rankState.players = rows.map(r => ({ names: r.names }));
  const head = `
    <div class="grid grid-cols-[1.75rem_1fr_2.25rem_2.25rem_4.75rem] gap-1 px-2 pb-2 text-[11px] font-semibold text-slate-500 dark:text-slate-400 border-b border-slate-100 dark:border-slate-700">
      <div class="text-center">#</div><div>ผู้เล่น</div><div class="text-center">เกม</div><div class="text-center">ลูก</div><div class="text-right">จ่าย (฿)</div>
    </div>`;
  let body = rows.map((r, i) => `
    <div class="grid grid-cols-[1.75rem_1fr_2.25rem_2.25rem_4.75rem] gap-1 items-center px-2 py-2.5 border-b border-slate-100 dark:border-slate-800 text-sm">
      <div class="text-center font-bold">${rankMedal(i)}</div>
      <button data-rank-edit="${i}" class="text-left min-w-0 flex items-center gap-1 font-semibold text-slate-800 dark:text-slate-100 hover:text-emerald-600">
        <span class="truncate">${escapeHtml(r.display)}</span><span class="shrink-0 text-xs">✏️</span>
      </button>
      <div class="text-center">${r.games}</div>
      <div class="text-center">${r.shuttles}</div>
      <div class="text-right font-bold text-emerald-600 dark:text-emerald-400">${fmt(r.cost)}</div>
    </div>`).join("");
  for (let i = rows.length; i < RANK_SLOTS; i++) {
    body += `
    <div class="grid grid-cols-[1.75rem_1fr] gap-1 items-center px-2 py-2.5 border-b border-slate-100 dark:border-slate-800 text-sm">
      <div class="text-center text-slate-300 dark:text-slate-600 font-bold">${i + 1}</div>
      <button data-rank-edit="-1" class="text-left text-slate-400 hover:text-emerald-600">+ เพิ่มผู้เล่น</button>
    </div>`;
  }
  table.innerHTML = head + body;
  table.querySelectorAll("[data-rank-edit]").forEach(b => b.addEventListener("click", () => openRankEdit(Number(b.dataset.rankEdit))));
}

// ---------- modal เลือกชื่อ (chip เหมือนหน้าสถิติ) ----------
function openRankEdit(idx) {
  rankEditIdx = idx;
  rankChips = idx >= 0 ? [...rankState.players[idx].names] : [];
  $("btnRankEditRemove").classList.toggle("hidden", idx < 0);
  $("fldRankName").value = "";
  renderRankChips();
  $("rankEditModal").classList.remove("hidden");
  setTimeout(() => $("fldRankName").focus(), 50);
}

function closeRankEdit() {
  $("rankEditModal").classList.add("hidden");
  $("rankSuggestBox").classList.add("hidden");
}

function renderRankChips() {
  const box = $("rankChipsBox");
  const input = $("fldRankName");
  box.querySelectorAll("[data-chip]").forEach(n => n.remove());
  rankChips.forEach((name, i) => {
    const chip = document.createElement("span");
    chip.setAttribute("data-chip", String(i));
    chip.className = "inline-flex items-center gap-0.5 bg-emerald-100 dark:bg-emerald-900/40 text-emerald-800 dark:text-emerald-300 text-sm font-semibold pl-2 pr-1 py-1 rounded-lg";
    chip.innerHTML = `${i > 0 ? '<span class="text-emerald-500 font-bold mr-1">+</span>' : ""}<span>${escapeHtml(name)}</span>`;
    const x = document.createElement("button");
    x.type = "button";
    x.className = "ml-0.5 w-4 h-4 flex items-center justify-center rounded text-emerald-600 dark:text-emerald-300 leading-none";
    x.textContent = "×";
    x.addEventListener("click", (e) => { e.stopPropagation(); rankChips.splice(i, 1); renderRankChips(); });
    chip.appendChild(x);
    box.insertBefore(chip, input);
  });
  input.placeholder = rankChips.length ? "+ เพิ่มชื่อคนถัดไป…" : "พิมพ์ชื่อผู้เล่น เช่น Ball / บอล…";
  const st = rankCalcPlayer(rankChips, rankState?.year);
  $("rankEditPreview").textContent = rankChips.length
    ? `แสดงชื่อ: ${rankShortestName(rankChips)} · ${st.sessions} ทีม · ${st.games} เกม · ${st.shuttles} ลูก · ${fmt(st.cost)} ฿`
    : "";
  renderRankSuggestions();
}

function addRankChip(name) {
  const n = String(name || "").trim();
  if (!n) return;
  if (!rankChips.some(c => c.toLowerCase() === n.toLowerCase())) rankChips.push(n);
  $("fldRankName").value = "";
  renderRankChips();
}

function renderRankSuggestions() {
  const box = $("rankSuggestBox");
  const typed = $("fldRankName").value.trim();
  const chosen = new Set(rankChips.map(c => c.toLowerCase()));
  // ชื่อที่อยู่ในอันดับคนอื่นแล้ว ไม่ต้องแนะนำซ้ำ
  (rankState?.players || []).forEach((p, i) => { if (i !== rankEditIdx) (p.names || []).forEach(n => chosen.add(n.toLowerCase())); });
  const all = getAllKnownNames().filter(n => !chosen.has(n.toLowerCase()));
  let ranked;
  if (typed) {
    const tl = typed.toLowerCase();
    ranked = all.map(n => {
      const nl = n.toLowerCase();
      return { n, s: nl.startsWith(tl) ? 1 : nl.includes(tl) ? 0.85 : nameSimilarity(typed, n) };
    }).filter(x => x.s >= 0.45).sort((a, b) => b.s - a.s).slice(0, 8);
  } else if (rankChips.length) {
    ranked = all.map(n => ({ n, s: Math.max(...rankChips.map(c => nameSimilarity(c, n))) }))
      .filter(x => x.s >= 0.55).sort((a, b) => b.s - a.s).slice(0, 8);
  } else {
    ranked = [];
  }
  rankSuggList = ranked.map(r => r.n);
  if (!rankSuggList.length) { box.classList.add("hidden"); return; }
  box.innerHTML = rankSuggList.map((n, i) => `
    <button type="button" data-rsugg="${i}" class="w-full text-left px-4 py-2.5 hover:bg-emerald-50 dark:hover:bg-emerald-900/30 text-sm border-b border-slate-100 dark:border-slate-800 last:border-0 flex items-center gap-2">
      <span class="text-emerald-500 shrink-0">${typed ? "🔍" : "+"}</span><span class="truncate">${escapeHtml(n)}</span>
    </button>`).join("");
  box.querySelectorAll("[data-rsugg]").forEach(b => b.addEventListener("mousedown", (e) => {
    e.preventDefault();
    addRankChip(rankSuggList[Number(b.dataset.rsugg)]);
  }));
  box.classList.remove("hidden");
}

(function setupRanking() {
  $("btnGotoRankings")?.addEventListener("click", () => { location.hash = "#/rankings"; });
  $("btnNewRanking")?.addEventListener("click", () => { location.hash = "#/ranking/new"; });
  $("fldRankYear")?.addEventListener("change", (e) => {
    if (!rankState) return;
    rankState.year = e.target.value;
    rankDirty = true; updateRankSaveBtn();
    renderRankTable();
  });
  $("btnSaveRanking")?.addEventListener("click", async () => {
    if (!rankState) return;
    const players = rankState.players.filter(p => p.names.length).map(p => ({ names: p.names }));
    if (!players.length) { toast("ยังไม่มีผู้เล่นในอันดับ"); return; }
    const id = rankState.id || ("r" + Date.now());
    try {
      await setDoc(RANKINGS_DOC, { list: { [id]: { year: rankState.year, players, updatedAt: Date.now() } } }, { merge: true });
      rankDirty = false; updateRankSaveBtn();
      toast("บันทึกแล้ว ✓");
      if (!rankState.id) { rankState.id = id; history.replaceState(null, "", `#/ranking/${id}`); }
    } catch (err) { toast("บันทึกไม่ได้: " + err.message); }
  });
  const input = $("fldRankName");
  input?.addEventListener("input", renderRankSuggestions);
  input?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); addRankChip(input.value); }
    else if (e.key === "Backspace" && !input.value && rankChips.length) { rankChips.pop(); renderRankChips(); }
  });
  $("rankChipsBox")?.addEventListener("click", () => input?.focus());
  $("btnRankEditClose")?.addEventListener("click", closeRankEdit);
  $("btnRankEditApply")?.addEventListener("click", () => {
    if (input.value.trim()) addRankChip(input.value);
    if (rankEditIdx >= 0) {
      if (rankChips.length) rankState.players[rankEditIdx] = { names: [...rankChips] };
      else rankState.players.splice(rankEditIdx, 1);
    } else if (rankChips.length) {
      if (rankState.players.length >= RANK_SLOTS) { toast(`ใส่ได้สูงสุด ${RANK_SLOTS} คน`); return; }
      rankState.players.push({ names: [...rankChips] });
    }
    rankDirty = true; updateRankSaveBtn();
    closeRankEdit();
    renderRankTable();
  });
  $("btnRankEditRemove")?.addEventListener("click", () => {
    if (rankEditIdx >= 0) rankState.players.splice(rankEditIdx, 1);
    rankDirty = true; updateRankSaveBtn();
    closeRankEdit();
    renderRankTable();
  });
})();

route();

// ---------- Register Service Worker (PWA support) ----------
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("/sw.js")
      .then(() => console.log("[PWA] Service worker registered"))
      .catch((err) => console.warn("[PWA] SW registration failed:", err));
  });
}

// ---------- บังคับอัปเดตเมื่อมีเวอร์ชันใหม่ ----------
// เทียบเลข ?v= ของ app.js ที่เครื่องนี้รันอยู่ กับเลขใน index.html ล่าสุดบน server
// ไม่ตรง = เด้งหน้าต่างขวางกลางจอ (ปิดไม่ได้) ให้กดอัปเดต — กันเครื่องที่ค้างเวอร์ชันเก่าเขียนข้อมูลทับ (2026-11-15)
const RUNNING_VERSION = new URL(import.meta.url).searchParams.get("v");

async function checkForUpdate() {
  if (!RUNNING_VERSION || !navigator.onLine || !$("updateOverlay")?.classList.contains("hidden")) return;
  try {
    const res = await fetch(`index.html?check=${Date.now()}`, { cache: "no-store" });
    if (!res.ok) return;
    const latest = (await res.text()).match(/app\.js\?v=([\w.-]+)/)?.[1];
    if (latest && latest !== RUNNING_VERSION) {
      $("updateVersions").textContent = `${RUNNING_VERSION} → ${latest}`;
      $("updateOverlay").classList.remove("hidden");
    }
  } catch { /* offline ชั่วคราว — ไว้เช็ครอบหน้า */ }
}

$("btnDoUpdate")?.addEventListener("click", async () => {
  const btn = $("btnDoUpdate");
  btn.disabled = true;
  btn.textContent = "กำลังอัปเดต...";
  try {
    // ถอด service worker + ล้าง cache เก่า แล้วโหลดใหม่จาก server
    const regs = (await navigator.serviceWorker?.getRegistrations?.()) || [];
    await Promise.all(regs.map(r => r.unregister()));
    const keys = (await window.caches?.keys()) || [];
    await Promise.all(keys.map(k => caches.delete(k)));
  } catch { /* ไม่เป็นไร — reload ต่อได้เลย */ }
  location.reload();
});

setTimeout(checkForUpdate, 3000);
setInterval(checkForUpdate, 10 * 60 * 1000);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") checkForUpdate();
});


// ---------- พักคิวสมาชิก (Pause Queue Management) ----------
function openPauseMembersModal() {
  if (!currentSession) return;
  const container = $("pauseMembersListContainer");
  if (!container) return;

  const members = currentSession.members || [];
  if (members.length === 0) {
    container.innerHTML = `<p class="text-slate-400 text-center py-6 text-sm">ยังไม่มีสมาชิก</p>`;
  } else {
    container.innerHTML = members.map((m, idx) => {
      const isPaused = !!m.isPaused;
      return `
        <div class="flex items-center justify-between py-2.5 hover:bg-slate-50 dark:hover:bg-slate-700/30 px-2 rounded-lg transition-colors cursor-pointer">
          <label class="flex items-center gap-3 w-full cursor-pointer select-none">
            <input type="checkbox" data-pause-idx="${idx}" class="w-5 h-5 accent-amber-600 rounded cursor-pointer border-slate-300 dark:border-slate-600 dark:bg-slate-900" ${isPaused ? 'checked' : ''} />
            <span class="text-sm font-semibold text-slate-700 dark:text-slate-200">${escapeHtml(m.name)}</span>
          </label>
        </div>
      `;
    }).join("");
  }

  $("pauseMembersModal").classList.remove("hidden");
}

async function savePauseMembers() {
  if (!currentSession) return;
  const container = $("pauseMembersListContainer");
  if (!container) return;

  const saveBtn = $("btnSavePauseMembers");
  saveBtn.disabled = true;
  const originalText = saveBtn.textContent;
  saveBtn.textContent = "กำลังบันทึก...";

  try {
    const members = currentSession.members || [];
    const pausedById = new Map();   // id → พัก/ไม่พัก (อ้างด้วย id ไม่ใช่ลำดับ)
    container.querySelectorAll("input[data-pause-idx]").forEach(cb => {
      const m = members[parseInt(cb.dataset.pauseIdx, 10)];
      if (m) pausedById.set(m.id, cb.checked);
    });

    if (await saveMembers(arr => arr.map(m => pausedById.has(m.id) ? { ...m, isPaused: pausedById.get(m.id) } : m))) {
      toast("✓ บันทึกสถานะการพักคิวแล้ว ⏸️");
    }
    $("pauseMembersModal").classList.add("hidden");
  } catch (err) {
    console.error(err);
    toast("เกิดข้อผิดพลาด: " + err.message);
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = originalText;
  }
}

// === [PATCH] Clear-all player skills (with confirm) ===
async function clearAllPlayerSkills() {
  if (!currentSession || !Array.isArray(currentSession.members) || currentSession.members.length === 0) {
    toast("ยังไม่มีสมาชิก");
    return;
  }
  const haveSkillCount = currentSession.members.filter(m => m && m.skill).length;
  if (haveSkillCount === 0) {
    toast("ยังไม่มีใครตั้งระดับมือ");
    return;
  }
  const ok = confirm("ยืนยันล้างระดับมือของสมาชิกทั้งหมด " + haveSkillCount + " คน?\nการกระทำนี้ย้อนกลับไม่ได้");
  if (!ok) return;
  const clearSkill = (arr) => arr.map(m => {
    const copy = Object.assign({}, m || {});
    delete copy.skill;
    return copy;
  });
  try {
    if (await saveMembers(clearSkill)) toast("ล้างระดับมือทั้งหมดเรียบร้อย");
  } catch (e) {
    console.error("[clearAllPlayerSkills] save failed:", e);
    toast("บันทึกไม่สำเร็จ ลองอีกครั้ง");
  }
}

document.addEventListener("DOMContentLoaded", () => {
  // LINE App In-App Browser Warning Banner
  const isLine = /Line/i.test(navigator.userAgent);
  const lineAlert = document.getElementById("lineBrowserAlert");
  const closeAlertBtn = document.getElementById("btnCloseLineAlert");
  if (isLine && lineAlert) {
    const isDismissed = sessionStorage.getItem("lineAlertDismissed") === "true";
    if (!isDismissed) {
      lineAlert.classList.remove("hidden");
    }
  }
  if (closeAlertBtn && lineAlert) {
    closeAlertBtn.addEventListener("click", () => {
      lineAlert.classList.add("hidden");
      sessionStorage.setItem("lineAlertDismissed", "true");
    });
  }

  const clearBtn = document.getElementById("btnClearAllSkills");
  if (clearBtn) {
    clearBtn.addEventListener("click", clearAllPlayerSkills);
  }

  // Bind Pause Queue event listeners
  const pauseBtn = document.getElementById("btnPauseMembers");
  if (pauseBtn) {
    pauseBtn.addEventListener("click", openPauseMembersModal);
  }
  const closePauseBtn = document.getElementById("btnClosePauseMembers");
  if (closePauseBtn) {
    closePauseBtn.addEventListener("click", () => {
      $("pauseMembersModal").classList.add("hidden");
    });
  }
  const savePauseBtn = document.getElementById("btnSavePauseMembers");
  if (savePauseBtn) {
    savePauseBtn.addEventListener("click", savePauseMembers);
  }
  const pauseModal = $("pauseMembersModal");
  if (pauseModal) {
    pauseModal.addEventListener("click", (e) => {
      if (e.target === pauseModal) {
        pauseModal.classList.add("hidden");
      }
    });
  }

  // Bind Shuttle Exclusion event listeners inside player settings modal
  const playerExclusionTypeSelect = document.getElementById("fldPlayerExclusionType");
  if (playerExclusionTypeSelect) {
    playerExclusionTypeSelect.addEventListener("change", () => {
      const type = playerExclusionTypeSelect.value;
      const countSection = $("playerExclusionCountSection");
      if (type === "partial") {
        countSection.classList.remove("hidden");
      } else {
        countSection.classList.add("hidden");
      }
    });
  }

  // Bind team-level shuttle exemption button clicks
  const btnExemptA = document.getElementById("btnExemptTeamA");
  if (btnExemptA) {
    btnExemptA.addEventListener("click", (e) => {
      e.stopPropagation();
      const pA1 = matchDraftPlayers[0];
      const pA2 = matchDraftPlayers[1];
      const pIdsA = [pA1, pA2].filter(Boolean);
      if (pIdsA.length === 0) return toast("เลือกผู้เล่นทีม A ก่อนครับ");

      const pB1 = matchDraftPlayers[2];
      const pB2 = matchDraftPlayers[3];
      const pIdsB = [pB1, pB2].filter(Boolean);
      if (pIdsB.length === 0) return toast("เลือกผู้เล่นทีม B ก่อนครับ");

      const allBExempt = pIdsB.every(id => matchDraftExempts.includes(id));
      if (allBExempt) {
        // Clear all team exemptions (making neither team responsible)
        matchDraftExempts = matchDraftExempts.filter(id => !pIdsB.includes(id) && !pIdsA.includes(id));
        toast("ยกเลิก บวกลูกทีม A 🏸");
      } else {
        // Exempt Team B (making Team A responsible), and clear Team A exemption
        matchDraftExempts = matchDraftExempts.filter(id => !pIdsA.includes(id));
        pIdsB.forEach(id => {
          if (!matchDraftExempts.includes(id)) matchDraftExempts.push(id);
        });
        toast("บวกลูก Team A (ทีม A รับผิดชอบค่าลูกทั้งหมด) 🏸");
      }
      renderMatchDraft();
    });
  }

  const btnExemptB = document.getElementById("btnExemptTeamB");
  if (btnExemptB) {
    btnExemptB.addEventListener("click", (e) => {
      e.stopPropagation();
      const pB1 = matchDraftPlayers[2];
      const pB2 = matchDraftPlayers[3];
      const pIdsB = [pB1, pB2].filter(Boolean);
      if (pIdsB.length === 0) return toast("เลือกผู้เล่นทีม B ก่อนครับ");

      const pA1 = matchDraftPlayers[0];
      const pA2 = matchDraftPlayers[1];
      const pIdsA = [pA1, pA2].filter(Boolean);
      if (pIdsA.length === 0) return toast("เลือกผู้เล่นทีม A ก่อนครับ");

      const allAExempt = pIdsA.every(id => matchDraftExempts.includes(id));
      if (allAExempt) {
        // Clear all team exemptions
        matchDraftExempts = matchDraftExempts.filter(id => !pIdsA.includes(id) && !pIdsB.includes(id));
        toast("ยกเลิก บวกลูกทีม B 🏸");
      } else {
        // Exempt Team A (making Team B responsible), and clear Team B exemption
        matchDraftExempts = matchDraftExempts.filter(id => !pIdsB.includes(id));
        pIdsA.forEach(id => {
          if (!matchDraftExempts.includes(id)) matchDraftExempts.push(id);
        });
        toast("บวกลูก Team B (ทีม B รับผิดชอบค่าลูกทั้งหมด) 🏸");
      }
      renderMatchDraft();
    });
  }

  // ระบบปุ่มบวกลดจำนวนลูกแบดในป็อปอัปจัดเกม (Match Modal Stepper)
  const btnMatchDec = document.getElementById("btnMatchDecShuttles");
  const btnMatchInc = document.getElementById("btnMatchIncShuttles");
  const fldShuttlesInput = document.getElementById("fldMatchShuttles");
  const stepperDisplayEl = document.getElementById("displayMatchShuttles");

  if (btnMatchDec && btnMatchInc && fldShuttlesInput && stepperDisplayEl) {
    btnMatchDec.addEventListener("click", () => {
      const isSimple = !!currentSession?.simpleShuttleCount;
      if (isSimple) {
        let count = parseInt(fldShuttlesInput.value, 10) || 0;
        count = Math.max(0, count - 1);
        fldShuttlesInput.value = String(count);
        stepperDisplayEl.textContent = count;
      } else {
        const val = fldShuttlesInput.value;
        const nums = listShuttleNumbers(val);
        if (nums.length > 0) {
          nums.sort((a, b) => a - b);
          nums.pop();
        }
        const newVal = formatShuttleNumbers(nums);
        fldShuttlesInput.value = newVal;
        stepperDisplayEl.textContent = nums.length;
      }
    });

    btnMatchInc.addEventListener("click", () => {
      const isSimple = !!currentSession?.simpleShuttleCount;
      if (isSimple) {
        let count = parseInt(fldShuttlesInput.value, 10) || 0;
        count = count + 1;
        fldShuttlesInput.value = String(count);
        stepperDisplayEl.textContent = count;
      } else {
        const val = fldShuttlesInput.value;
        const nums = listShuttleNumbers(val);
        const nextFree = getNextUnusedShuttle(nums);
        nums.push(nextFree);
        const newVal = formatShuttleNumbers(nums);
        fldShuttlesInput.value = newVal;
        stepperDisplayEl.textContent = nums.length;
      }
    });

    // ซิงค์จำนวนลูกบน Stepper ขณะที่ผู้ใช้พิมพ์ในกล่องข้อความแบบ Real-time
    fldShuttlesInput.addEventListener("input", () => {
      const isSimple = !!currentSession?.simpleShuttleCount;
      if (!isSimple) {
        const nums = listShuttleNumbers(fldShuttlesInput.value);
        stepperDisplayEl.textContent = nums.length;
      }
    });
  }
});

// ============================================================
// 📱 Android Hardware Back Button Modal Closing Integration
// ============================================================
(function() {
  // รวบรวมทุก popup/modal อัตโนมัติ (ทุก element ที่ id ลงท้ายด้วย Modal) ไม่พลาดแม้เพิ่ม modal ใหม่ในอนาคต
  const explicitModalIds = [
    "testPromptPayModal",
    "iosInstallModal",
    "sessionNameModal",
    "mapLinkModal",
    "qrModal",
    "matchModal",
    "paymentModal",
    "slipViewerModal",
    "cameraScanModal",
    "rankEditModal",
    "playerSettingsModal",
    "pauseMembersModal",
    "backupsModal",
    "statsModal",
    "auditLogModal",
    "themePickerModal",
    "wrappedModal"
  ];

  let openModalsStack = [];
  let closingFromPopstate = false;

  function updateBodyScrollLock() {
    if (openModalsStack.length > 0) {
      document.body.classList.add("modal-open");
    } else {
      document.body.classList.remove("modal-open");
    }
  }

  function closeModalElement(modalId) {
    const el = document.getElementById(modalId);
    if (el && document.activeElement && el.contains(document.activeElement)) {
      document.activeElement.blur();
    }
    if (modalId === "cameraScanModal" && typeof closeCameraScan === "function") {
      try { closeCameraScan(); return; } catch (_) {}
    }
    if (el && !el.classList.contains("hidden")) {
      el.classList.add("hidden");
    }
  }

  // Expose helper ให้ปุ่ม Back บน Header ปิด popup บนสุดก่อนย้อนหน้า
  window.__bcCloseTopModal = () => {
    if (openModalsStack.length === 0) return false;
    const topId = openModalsStack[openModalsStack.length - 1];
    closeModalElement(topId);
    return true;
  };

  // มอนิเตอร์การเปิด-ปิด Modals ด้วย MutationObserver
  const observer = new MutationObserver((mutations) => {
    mutations.forEach((mutation) => {
      if (mutation.attributeName === "class") {
        const target = mutation.target;
        const isHidden = target.classList.contains("hidden");
        const modalId = target.id;

        if (!isHidden) {
          // Modal ถูกเปิด!
          if (!openModalsStack.includes(modalId)) {
            openModalsStack.push(modalId);
            updateBodyScrollLock();

            // ดัน state ปัจจุบัน (พร้อม URL เดิม) เข้า history เพื่อดักปุ่ม Back ไม่ให้ย้อนหน้าหลัง popup
            if (!history.state || !history.state.isModal || history.state.modalId !== modalId) {
              history.pushState({ isModal: true, modalId: modalId }, "", location.href);
            }
          }
        } else {
          // Modal ถูกปิด!
          const index = openModalsStack.indexOf(modalId);
          if (index !== -1) {
            openModalsStack.splice(index, 1);
            updateBodyScrollLock();

            // ถ้าถูกปิดแบบแมนนวล (กด X / Cancel / Done / พื้นหลัง) ให้ย้อน dummy state ออก 1 ขั้น
            if (!closingFromPopstate && history.state && history.state.isModal && history.state.modalId === modalId) {
              history.back();
            }
          }
        }
      }
    });
  });

  // รอให้ DOM โหลดเต็มที่แล้วเริ่มการผูกการสังเกตการณ์
  function initModalObserver() {
    const idSet = new Set(explicitModalIds);
    document.querySelectorAll('div[id$="Modal"].fixed').forEach(el => {
      if (el.id) idSet.add(el.id);
    });
    idSet.forEach((id) => {
      const el = document.getElementById(id);
      if (el) {
        observer.observe(el, { attributes: true, attributeFilter: ["class"] });
        if (!el.classList.contains("hidden")) {
          openModalsStack.push(id);
        }
      }
    });
    updateBodyScrollLock();

    // ฟังการกด Back (Android hardware/gesture Back หรือ Browser Back)
    window.addEventListener("popstate", (event) => {
      if (openModalsStack.length === 0) return;
      const stateModalId = (event.state && event.state.isModal) ? event.state.modalId : null;

      closingFromPopstate = true;
      try {
        for (let i = openModalsStack.length - 1; i >= 0; i--) {
          const modalId = openModalsStack[i];
          if (modalId !== stateModalId) {
            closeModalElement(modalId);
          }
        }
      } finally {
        setTimeout(() => { closingFromPopstate = false; }, 0);
      }
    });

    // เมื่อ URL Hash เปลี่ยน (เช่น กด Home) ให้ปิด Modals ทั้งหมดที่เปิดค้างอยู่
    window.addEventListener("hashchange", () => {
      if (openModalsStack.length > 0) {
        closingFromPopstate = true;
        try {
          const toClose = [...openModalsStack];
          toClose.reverse().forEach((modalId) => closeModalElement(modalId));
          openModalsStack = [];
          updateBodyScrollLock();
        } finally {
          setTimeout(() => { closingFromPopstate = false; }, 0);
        }
      }
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initModalObserver);
  } else {
    initModalObserver();
  }
})();

// ============================================================
// 🎨 Global App Theme Manager (Admin-only via BadCount Icon)
// เก็บค่าใน Firestore settings/theme → เปลี่ยนพร้อมกันทั้งทีม
// ============================================================
(function initGlobalAppTheme() {
  const APP_THEME_KEY = "bc_app_theme";
  const THEME_DOC_REF = doc(db, "settings", "theme");
  let currentAppTheme = "default";

  function syncThemePickerUI() {
    document.querySelectorAll("#themePickerModal [data-pick-theme]").forEach((btn) => {
      const val = btn.getAttribute("data-pick-theme");
      btn.classList.toggle("is-active", val === currentAppTheme);
    });
  }

  function applyAppTheme(themeName) {
    const normalized = themeName === "christmas-storyboard" ? "christmas-storyboard" : "default";
    currentAppTheme = normalized;
    const isXmas = normalized === "christmas-storyboard";
    document.documentElement.classList.toggle("theme-christmas", isXmas);
    try { localStorage.setItem(APP_THEME_KEY, normalized); } catch (_) {}
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute("content", isXmas ? "#180a2e" : "#111317");
    syncThemePickerUI();
  }

  // Apply cached theme immediately
  try {
    applyAppTheme(localStorage.getItem(APP_THEME_KEY) || "default");
  } catch (_) {}

  // Subscribe to global theme setting in Firestore (realtime for all users)
  try {
    onSnapshot(THEME_DOC_REF, (snap) => {
      const data = snap.exists() ? snap.data() : null;
      applyAppTheme(data && data.theme ? data.theme : "default");
    }, (err) => {
      console.warn("[Theme] snapshot error:", err);
    });
  } catch (err) {
    console.warn("[Theme] init error:", err);
  }

  // Brand icon click -> open Theme Picker ONLY for Admin
  const brandBtn = $("btnBrandTheme");
  const modal = $("themePickerModal");
  const closeBtn = $("btnCloseThemePicker");

  if (brandBtn) {
    brandBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!isAuthed()) return;
      syncThemePickerUI();
      modal?.classList.remove("hidden");
    });
  }

  closeBtn?.addEventListener("click", () => modal?.classList.add("hidden"));
  modal?.addEventListener("click", (e) => {
    if (e.target === modal) modal.classList.add("hidden");
  });

  document.querySelectorAll("#themePickerModal [data-pick-theme]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!isAuthed()) return;
      const nextTheme = btn.getAttribute("data-pick-theme") || "default";
      const prevTheme = currentAppTheme;
      applyAppTheme(nextTheme);
      modal?.classList.add("hidden");
      try {
        await setDoc(THEME_DOC_REF, { theme: nextTheme, updatedAt: Date.now() }, { merge: true });
        toast(nextTheme === "christmas-storyboard"
          ? "🎄 เปิดธีม Christmas Neon Purple ให้ทั้งทีมแล้ว"
          : "🏸 กลับมาใช้ธีมปกติให้ทั้งทีมแล้ว");
      } catch (err) {
        console.error("[Theme] save error:", err);
        applyAppTheme(prevTheme);
        toast("❌ บันทึกธีมไม่สำเร็จ ลองใหม่อีกครั้ง");
      }
    });
  });

  // Interactive Christmas Animations (GPU-only, passive, zero impact on logic/layout)
  const canAnimateXmas = () =>
    document.documentElement.classList.contains("theme-christmas") &&
    !(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

  function spawnBurst(x, y, glyphs, colors, count, spread, large) {
    for (let i = 0; i < count; i++) {
      const p = document.createElement("span");
      p.className = large ? "xmas-tap-sparkle xmas-burst-lg" : "xmas-tap-sparkle";
      p.textContent = glyphs[i % glyphs.length];
      p.style.left = x + "px";
      p.style.top = y + "px";
      p.style.color = colors[i % colors.length];
      const angle = (Math.PI * 2 * i) / count + (Math.random() * 0.45 - 0.22);
      const dist = spread + Math.random() * spread;
      p.style.setProperty("--dx", `${Math.round(Math.cos(angle) * dist)}px`);
      p.style.setProperty("--dy", `${Math.round(Math.sin(angle) * dist - 10)}px`);
      document.body.appendChild(p);
      setTimeout(() => p.remove(), large ? 820 : 680);
    }
  }

  function spawnGoldShower() {
    const glyphs = ["★", "✦", "❄", "✧"];
    const colors = ["#fde047", "#fbbf24", "#e879f9", "#ffffff"];
    for (let i = 0; i < 14; i++) {
      const d = document.createElement("span");
      d.className = "xmas-gold-drop";
      d.textContent = glyphs[i % glyphs.length];
      d.style.left = (6 + (i * 6.5) + (Math.random() * 3 - 1.5)) + "%";
      d.style.color = colors[i % colors.length];
      d.style.animationDelay = (i * 45) + "ms";
      d.style.setProperty("--drift", `${Math.round(Math.random() * 50 - 25)}px`);
      document.body.appendChild(d);
      setTimeout(() => d.remove(), 1600 + i * 45);
    }
  }

  function spawnSnowGlobe(x, y) {
    const glyphs = ["❄", "❅", "✦", "•", "✧"];
    const colors = ["#ffffff", "#f5d0fe", "#e879f9", "#fde047"];
    for (let i = 0; i < 16; i++) {
      const f = document.createElement("span");
      f.className = "xmas-globe-flake";
      f.textContent = glyphs[i % glyphs.length];
      f.style.left = x + "px";
      f.style.top = y + "px";
      f.style.color = colors[i % colors.length];
      const angle = (Math.PI * 2 * i) / 16 + (Math.random() * 0.35 - 0.17);
      const r1 = 36 + Math.random() * 52;
      const gx = Math.round(Math.cos(angle) * r1);
      const gy = Math.round(Math.sin(angle) * r1 - 32);
      f.style.setProperty("--gx", `${gx}px`);
      f.style.setProperty("--gy", `${gy}px`);
      f.style.setProperty("--gx2", `${Math.round(gx * 1.25 + (Math.random() * 24 - 12))}px`);
      f.style.setProperty("--gy2", `${gy + 65 + Math.round(Math.random() * 35)}px`);
      document.body.appendChild(f);
      setTimeout(() => f.remove(), 1500);
    }
  }

  const SPARKLE_GLYPHS = ["❄", "✦", "❅", "✧"];
  const SPARKLE_COLORS = ["#e879f9", "#fde047", "#ffffff", "#c084fc"];
  const DONE_GLYPHS = ["★", "✦", "❄", "✧"];
  const DONE_COLORS = ["#fde047", "#e879f9", "#4ade80", "#ffffff"];
  const PAID_GLYPHS = ["★", "✦", "✧"];
  const PAID_COLORS = ["#fde047", "#fbbf24", "#fef08a", "#e879f9"];

  // Expose Join Welcome Celebration hook for join submit handler
  window.__bcXmasCelebrateJoin = () => {
    if (!canAnimateXmas()) return;
    const cx = Math.round(window.innerWidth / 2);
    const cy = Math.round(Math.min(window.innerHeight * 0.38, 280));
    spawnSnowGlobe(cx, cy);
    setTimeout(spawnGoldShower, 140);
  };

  let lastEmptyTapAt = 0;
  let lastEmptyTapX = 0;
  let lastEmptyTapY = 0;

  document.addEventListener("pointerdown", (e) => {
    if (!canAnimateXmas()) return;
    const x = e.clientX;
    const y = e.clientY;
    if (!x && !y) return;

    const el = e.target;
    const doneBtn = el?.closest ? el.closest("button[data-match-finish]") : null;
    if (doneBtn && !doneBtn.disabled) {
      // Only celebrate when marking a match as Done (not when un-finishing)
      if (!doneBtn.textContent.includes("✓")) {
        spawnBurst(x, y, DONE_GLYPHS, DONE_COLORS, 10, 28, true);
      } else {
        spawnBurst(x, y, SPARKLE_GLYPHS, SPARKLE_COLORS, 5, 18, false);
      }
      return;
    }

    const paidBtn = el?.closest ? el.closest('button[data-act="toggle-paid"]') : null;
    if (paidBtn && !paidBtn.disabled) {
      const markingPaid = !paidBtn.classList.contains("bg-emerald-500");
      if (markingPaid) {
        spawnBurst(x, y, PAID_GLYPHS, PAID_COLORS, 8, 24, true);
        // If this was the last unpaid member in the session -> trigger Golden Star Shower!
        const mems = currentSession?.members || [];
        const unpaidLeft = mems.filter((m) => !m.isPaid).length;
        if (mems.length > 0 && unpaidLeft === 1) {
          setTimeout(spawnGoldShower, 160);
        }
      } else {
        spawnBurst(x, y, SPARKLE_GLYPHS, SPARKLE_COLORS, 4, 16, false);
      }
      return;
    }

    const interactive = el?.closest ? el.closest("button, a, input, select, textarea, label") : null;
    if (interactive) {
      if (!interactive.disabled && (interactive.tagName === "BUTTON" || interactive.tagName === "A")) {
        spawnBurst(x, y, SPARKLE_GLYPHS, SPARKLE_COLORS, 5, 18, false);
      }
      return;
    }

    // Double-tap on empty space -> Snow Globe Swirl!
    const now = Date.now();
    if (now - lastEmptyTapAt < 340 && Math.hypot(x - lastEmptyTapX, y - lastEmptyTapY) < 46) {
      lastEmptyTapAt = 0;
      spawnSnowGlobe(x, y);
    } else {
      lastEmptyTapAt = now;
      lastEmptyTapX = x;
      lastEmptyTapY = y;
    }
  }, { passive: true });
})();

// ============================================================
// 📷 Shareable Personal Stats Card + 🎁 BadCount Wrapped (Year-End)
// ============================================================
(function initStatsCardAndWrapped() {
  const FONT = "'Sarabun', 'Noto Sans Thai', -apple-system, 'Segoe UI', sans-serif";

  function downloadCanvasPng(canvas, filename) {
    const dataUrl = canvas.toDataURL("image/png");
    if (/Line/i.test(navigator.userAgent)) {
      const w = window.open("");
      if (w) {
        w.document.write(`<body style="margin:0;background:#111;display:flex;justify-content:center;align-items:center;min-height:100vh;"><img src="${dataUrl}" style="max-width:100%;height:auto;" /></body>`);
      } else {
        toast("กดค้างที่รูปเพื่อบันทึก");
      }
      return;
    }
    const a = document.createElement("a");
    a.href = dataUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast("📷 บันทึกรูปแล้ว ✓");
  }

  function drawCardBackdrop(ctx, W, H, isXmas) {
    const bgGrad = ctx.createLinearGradient(0, 0, 0, H);
    if (isXmas) {
      bgGrad.addColorStop(0, "#160929");
      bgGrad.addColorStop(0.5, "#2b104e");
      bgGrad.addColorStop(1, "#581a6d");
    } else {
      bgGrad.addColorStop(0, "#0d0e12");
      bgGrad.addColorStop(1, "#171a22");
    }
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, W, H);

    // Top gradient bar
    const topGrad = ctx.createLinearGradient(0, 0, W, 0);
    if (isXmas) {
      topGrad.addColorStop(0, "#d946ef");
      topGrad.addColorStop(0.55, "#a855f7");
      topGrad.addColorStop(1, "#fbbf24");
    } else {
      topGrad.addColorStop(0, "#b5f714");
      topGrad.addColorStop(1, "#22c55e");
    }
    ctx.fillStyle = topGrad;
    ctx.fillRect(0, 0, W, 7);

    // Decorative corner specks
    if (isXmas) {
      [[42, 34, 2.2, "rgba(253,224,71,0.55)"], [96, 26, 1.5, "rgba(255,255,255,0.45)"],
       [464, 30, 2.4, "rgba(253,224,71,0.55)"], [504, 52, 1.8, "rgba(232,121,249,0.55)"],
       [54, H - 40, 2, "rgba(232,121,249,0.45)"], [486, H - 36, 2.2, "rgba(253,224,71,0.5)"]
      ].forEach(([sx, sy, sr, sc]) => {
        ctx.fillStyle = sc;
        ctx.beginPath();
        ctx.arc(sx, sy, sr, 0, Math.PI * 2);
        ctx.fill();
      });
    }
  }

  // --- 1. Shareable Personal Stats Card ---
  $("btnExportPersonalStats")?.addEventListener("click", () => {
    const st = window.__bcLastPersonalStats;
    if (!st) return toast("กรุณากดค้นหาสถิติก่อน");
    const isXmas = document.documentElement.classList.contains("theme-christmas");
    const W = 540, H = 560, PAD = 32;
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");

    drawCardBackdrop(ctx, W, H, isXmas);

    const accent = isXmas ? "#f0abfc" : "#b5f714";
    const subColor = isXmas ? "#d8b4fe" : "#94a3b8";
    const cardFill = isXmas ? "rgba(15, 5, 30, 0.58)" : "rgba(255, 255, 255, 0.05)";
    const cardStroke = isXmas ? "rgba(216, 180, 254, 0.32)" : "rgba(255, 255, 255, 0.12)";

    // Brand label
    ctx.textAlign = "center";
    ctx.fillStyle = subColor;
    ctx.font = "bold 12px " + FONT;
    ctx.fillText(isXmas ? "🎄 BADCOUNT PERSONAL STATS ✨" : "🏸 BADCOUNT PERSONAL STATS", W / 2, 46);

    // Player Name
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 32px " + FONT;
    ctx.fillText(st.name || "Player", W / 2, 92);

    // Period
    ctx.fillStyle = accent;
    ctx.font = "600 14px " + FONT;
    ctx.fillText(st.periodLabel || "ทั้งหมด", W / 2, 120);

    // 2x2 Stat Tiles
    const tiles = [
      { label: "ทีมที่เข้าร่วม", val: `${st.sessionsCount} ทีม`, emoji: "📅" },
      { label: "เกมที่ลงเล่น", val: `${st.gamesPlayed} เกม`, emoji: "🏸" },
      { label: "ลูกแบดที่ใช้", val: `${st.shuttlesUsed} ลูก`, emoji: "🪶" },
      { label: "รวมค่าใช้จ่าย", val: `${fmt(st.totalCost)} ฿`, emoji: "💰", highlight: true }
    ];
    const gap = 14;
    const boxW = (W - PAD * 2 - gap) / 2;
    const boxH = 128;
    const startY = 152;
    tiles.forEach((t, i) => {
      const col = i % 2;
      const row = Math.floor(i / 2);
      const bx = PAD + col * (boxW + gap);
      const by = startY + row * (boxH + gap);
      ctx.fillStyle = cardFill;
      ctx.strokeStyle = t.highlight ? accent : cardStroke;
      ctx.lineWidth = t.highlight ? 1.8 : 1;
      roundRectPath(ctx, bx, by, boxW, boxH, 16);
      ctx.fill();
      ctx.stroke();

      ctx.textAlign = "center";
      ctx.font = "22px " + FONT;
      ctx.fillText(t.emoji, bx + boxW / 2, by + 36);
      ctx.fillStyle = subColor;
      ctx.font = "600 13px " + FONT;
      ctx.fillText(t.label, bx + boxW / 2, by + 64);
      ctx.fillStyle = t.highlight ? accent : "#ffffff";
      ctx.font = "bold 24px " + FONT;
      ctx.fillText(t.val, bx + boxW / 2, by + 102);
    });

    // Avg games/session pill
    const avgG = st.sessionsCount > 0 ? (st.gamesPlayed / st.sessionsCount).toFixed(1) : "0.0";
    const avgY = startY + boxH * 2 + gap + 22;
    ctx.fillStyle = cardFill;
    ctx.strokeStyle = cardStroke;
    ctx.lineWidth = 1;
    roundRectPath(ctx, PAD, avgY, W - PAD * 2, 54, 14);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#faf5ff";
    ctx.font = "600 15px " + FONT;
    ctx.textAlign = "center";
    ctx.fillText(`🔥 เฉลี่ย ${avgG} เกม / ทีม  ·  ~${Math.ceil(st.shuttlesUsed / 12)} หลอด`, W / 2, avgY + 33);

    // Footer
    ctx.fillStyle = subColor;
    ctx.font = "11px " + FONT;
    ctx.fillText(isXmas ? "🎄 BadCount Christmas Edition" : "BadCount — Count Every Game.", W / 2, H - 20);

    const safeName = String(st.name || "stats").replace(/[^\wก-๙-]+/g, "_");
    downloadCanvasPng(canvas, `badcount-stats-${safeName}.png`);
  });

  // --- 2. BadCount Wrapped (Year-End Summary Modal + Export) ---
  let wrappedAllSessions = null;
  let lastWrappedData = null;

  let wrappedRankingsList = {};

  function buildWrappedAliasMap(year) {
    const aliasMap = new Map(); // lowerName -> { key, display }
    const entries = Object.values(wrappedRankingsList || {});
    if (!entries.length) return aliasMap;
    // เลือกรายการของปีที่เลือก (ล่าสุดสุด) ก่อน ถ้าไม่มีค่อยใช้รายการล่าสุดที่มีอยู่
    const yearMatches = entries.filter(r => String(r.year) === String(year));
    const pool = (yearMatches.length ? yearMatches : entries)
      .slice()
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const chosen = pool[0];
    if (!chosen || !Array.isArray(chosen.players)) return aliasMap;

    chosen.players.forEach(p => {
      const names = (p && Array.isArray(p.names)) ? p.names.map(n => String(n || "").trim()).filter(Boolean) : [];
      if (!names.length) return;
      const display = rankShortestName(names);
      const canonicalKey = "alias:" + display.toLowerCase();
      names.forEach(n => {
        aliasMap.set(n.toLowerCase(), { key: canonicalKey, display });
      });
    });
    return aliasMap;
  }

  function computeWrappedForYear(sessions, year) {
    const filtered = sessions.filter(s => String(s.date || "").startsWith(String(year)));
    const aliasMap = buildWrappedAliasMap(year);
    let totalGames = 0;
    let totalShuttles = 0;
    const playerMap = new Map(); // canonicalKey -> { name, sessions, games, cost }
    const duoMap = new Map();    // "a|b" -> { names:[nA,nB], games }

    filtered.forEach(s => {
      const mems = s.members || [];
      const matches = s.matches || [];
      const totals = calcTotals(s);
      totalGames += matches.length;
      totalShuttles += totals.totalShuttles;

      const idToKey = new Map();
      const idToName = new Map();
      const seenInSession = new Set();

      mems.forEach((m, idx) => {
        const rawName = (m.name || "").trim();
        if (!rawName) return;
        const lower = rawName.toLowerCase();
        const mapped = aliasMap.get(lower);
        const key = mapped ? mapped.key : lower;
        const displayName = mapped ? mapped.display : rawName;
        idToKey.set(m.id, key);
        idToName.set(m.id, displayName);
        if (!playerMap.has(key)) playerMap.set(key, { name: displayName, sessions: 0, games: 0, cost: 0 });
        const rec = playerMap.get(key);
        if (!seenInSession.has(key)) {
          rec.sessions += 1;
          seenInSession.add(key);
        }
        rec.cost += totals.perMember[idx] || 0;
      });

      matches.forEach(m => {
        const pids = m.players || [m.a1, m.a2, m.b1, m.b2].filter(Boolean);
        pids.forEach(pid => {
          const key = idToKey.get(pid);
          if (key && playerMap.has(key)) playerMap.get(key).games += 1;
        });
        // Count true team pairs ([0,1] and [2,3] for modern m.players, or legacy a1+a2 / b1+b2)
        const pairs = [];
        if (pids.length === 4) {
          pairs.push([pids[0], pids[1]], [pids[2], pids[3]]);
        } else {
          if (m.a1 && m.a2) pairs.push([m.a1, m.a2]);
          if (m.b1 && m.b2) pairs.push([m.b1, m.b2]);
        }
        pairs.forEach(([p1, p2]) => {
          const k1 = idToKey.get(p1), k2 = idToKey.get(p2);
          if (!k1 || !k2 || k1 === k2) return;
          const pairKey = k1 < k2 ? `${k1}|${k2}` : `${k2}|${k1}`;
          if (!duoMap.has(pairKey)) {
            const n1 = idToName.get(p1), n2 = idToName.get(p2);
            duoMap.set(pairKey, { names: k1 < k2 ? [n1, n2] : [n2, n1], games: 0 });
          }
          duoMap.get(pairKey).games += 1;
        });
      });
    });

    const players = Array.from(playerMap.values());
    const topAttendance = [...players].sort((a, b) => b.sessions - a.sessions || b.games - a.games)[0] || null;
    const topGames = [...players].sort((a, b) => b.games - a.games || b.sessions - a.sessions)[0] || null;
    const topSpender = [...players].sort((a, b) => b.cost - a.cost)[0] || null;
    const bestDuo = Array.from(duoMap.values()).sort((a, b) => b.games - a.games)[0] || null;

    return {
      year,
      sessionsCount: filtered.length,
      totalGames,
      totalShuttles,
      totalTubes: Math.ceil(totalShuttles / 12),
      uniquePlayers: players.length,
      topAttendance,
      topGames,
      topSpender,
      bestDuo
    };
  }

  function renderWrappedUI(year) {
    const box = $("wrappedContent");
    const exportBtn = $("btnExportWrapped");
    if (!box || !wrappedAllSessions) return;
    const w = computeWrappedForYear(wrappedAllSessions, year);
    lastWrappedData = w;

    if (w.sessionsCount === 0) {
      box.innerHTML = `<p class="text-slate-400 text-center py-8 text-sm">ยังไม่มีข้อมูลทีมในปี ${year}</p>`;
      exportBtn?.classList.add("hidden");
      return;
    }

    exportBtn?.classList.remove("hidden");
    const awardRow = (emoji, title, name, sub) => `
      <div class="flex items-center justify-between gap-2 p-3 rounded-xl bg-slate-50 dark:bg-slate-900/50 border border-slate-200/70 dark:border-slate-700/60">
        <div class="flex items-center gap-2.5 min-w-0">
          <span class="text-xl shrink-0">${emoji}</span>
          <div class="min-w-0">
            <div class="text-[11px] text-slate-500 dark:text-slate-400">${title}</div>
            <div class="font-bold text-sm text-slate-800 dark:text-slate-100 truncate">${escapeHtml(name)}</div>
          </div>
        </div>
        <span class="text-xs font-extrabold text-emerald-600 dark:text-emerald-400 shrink-0">${escapeHtml(sub)}</span>
      </div>`;

    box.innerHTML = `
      <div class="grid grid-cols-2 gap-2.5 text-center">
        <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-900/50">
          <div class="text-[11px] text-slate-500 dark:text-slate-400">จำนวนทีม</div>
          <div class="text-xl font-extrabold">${w.sessionsCount}</div>
        </div>
        <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-900/50">
          <div class="text-[11px] text-slate-500 dark:text-slate-400">เกมทั้งหมด</div>
          <div class="text-xl font-extrabold">${w.totalGames}</div>
        </div>
        <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-900/50">
          <div class="text-[11px] text-slate-500 dark:text-slate-400">ลูกแบดที่ใช้</div>
          <div class="text-xl font-extrabold">${w.totalShuttles} <span class="text-xs font-normal text-slate-400">(~${w.totalTubes} หลอด)</span></div>
        </div>
        <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-900/50">
          <div class="text-[11px] text-slate-500 dark:text-slate-400">นักแบดทั้งหมด</div>
          <div class="text-xl font-extrabold">${w.uniquePlayers} คน</div>
        </div>
      </div>
      <div class="space-y-2 pt-1">
        ${w.topAttendance ? awardRow("🦅", "ขาประจำแห่งปี (มาบ่อยสุด)", w.topAttendance.name, `${w.topAttendance.sessions} ทีม`) : ""}
        ${w.topGames ? awardRow("🏸", "Iron Man (ตีเยอะเกมสุด)", w.topGames.name, `${w.topGames.games} เกม`) : ""}
        ${w.topSpender ? awardRow("💸", "สายเปย์แห่งปี", w.topSpender.name, `${fmt(w.topSpender.cost)} ฿`) : ""}
        ${w.bestDuo ? awardRow("🤝", "คู่หูแห่งปี (Best Duo)", `${w.bestDuo.names[0]} + ${w.bestDuo.names[1]}`, `${w.bestDuo.games} เกม`) : ""}
      </div>
    `;
  }

  $("btnOpenWrapped")?.addEventListener("click", async () => {
    const modal = $("wrappedModal");
    const box = $("wrappedContent");
    const sel = $("fldWrappedYear");
    if (!modal || !box || !sel) return;

    modal.classList.remove("hidden");
    box.innerHTML = `<p class="text-slate-400 text-center py-8 text-sm">กำลังรวบรวมสถิติทั้งปี...</p>`;
    $("btnExportWrapped")?.classList.add("hidden");

    try {
      const [snap, rankSnap] = await Promise.all([
        getDocs(SESSIONS),
        getDoc(RANKINGS_DOC).catch(() => null)
      ]);
      wrappedAllSessions = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      wrappedRankingsList = (rankSnap && rankSnap.exists()) ? (rankSnap.data().list || {}) : {};
      const yearsSet = new Set();
      wrappedAllSessions.forEach(s => {
        const y = String(s.date || "").slice(0, 4);
        if (/^\d{4}$/.test(y)) yearsSet.add(y);
      });
      const currentYr = String(new Date().getFullYear());
      if (yearsSet.size === 0) yearsSet.add(currentYr);
      const years = Array.from(yearsSet).sort((a, b) => b.localeCompare(a));
      sel.innerHTML = years.map(y => `<option value="${y}">ปี ${y}</option>`).join("");
      const defYear = years.includes(currentYr) ? currentYr : years[0];
      sel.value = defYear;
      renderWrappedUI(defYear);
    } catch (err) {
      console.error("[Wrapped] load error:", err);
      box.innerHTML = `<p class="text-rose-400 text-center py-8 text-sm">โหลดข้อมูลไม่สำเร็จ ลองใหม่อีกครั้ง</p>`;
    }
  });

  $("fldWrappedYear")?.addEventListener("change", (e) => {
    renderWrappedUI(e.target.value);
  });

  $("btnCloseWrapped")?.addEventListener("click", () => $("wrappedModal")?.classList.add("hidden"));
  $("wrappedModal")?.addEventListener("click", (e) => {
    if (e.target.id === "wrappedModal") $("wrappedModal").classList.add("hidden");
  });

  $("btnExportWrapped")?.addEventListener("click", () => {
    const w = lastWrappedData;
    if (!w || w.sessionsCount === 0) return;
    const isXmas = document.documentElement.classList.contains("theme-christmas");
    const W = 540, H = 760, PAD = 32;
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");

    drawCardBackdrop(ctx, W, H, isXmas);

    const accent = isXmas ? "#f0abfc" : "#b5f714";
    const gold = "#fde047";
    const subColor = isXmas ? "#d8b4fe" : "#94a3b8";
    const cardFill = isXmas ? "rgba(15, 5, 30, 0.58)" : "rgba(255, 255, 255, 0.05)";
    const cardStroke = isXmas ? "rgba(216, 180, 254, 0.32)" : "rgba(255, 255, 255, 0.12)";

    ctx.textAlign = "center";
    ctx.fillStyle = isXmas ? gold : accent;
    ctx.font = "bold 13px " + FONT;
    ctx.fillText(isXmas ? "🎄 BADCOUNT YEAR-END WRAPPED ✨" : "🏸 BADCOUNT YEAR-END WRAPPED", W / 2, 46);

    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 36px " + FONT;
    ctx.fillText(`WRAPPED ${w.year}`, W / 2, 92);

    ctx.fillStyle = subColor;
    ctx.font = "13px " + FONT;
    ctx.fillText(`สรุปผลงานทั้งปีของทีมแบดมินตัน`, W / 2, 118);

    // 4 summary boxes
    const stats = [
      ["ทีมทั้งหมด", `${w.sessionsCount} ทีม`],
      ["เกมที่ตีรวม", `${w.totalGames} เกม`],
      ["ลูกแบดรวม", `${w.totalShuttles} ลูก (~${w.totalTubes} หลอด)`],
      ["นักแบดรวม", `${w.uniquePlayers} คน`]
    ];
    const gap = 12;
    const bw = (W - PAD * 2 - gap) / 2;
    const bh = 78;
    const sy = 144;
    stats.forEach(([lbl, val], i) => {
      const bx = PAD + (i % 2) * (bw + gap);
      const by = sy + Math.floor(i / 2) * (bh + gap);
      ctx.fillStyle = cardFill;
      ctx.strokeStyle = cardStroke;
      ctx.lineWidth = 1;
      roundRectPath(ctx, bx, by, bw, bh, 14);
      ctx.fill();
      ctx.stroke();
      ctx.textAlign = "center";
      ctx.fillStyle = subColor;
      ctx.font = "600 12px " + FONT;
      ctx.fillText(lbl, bx + bw / 2, by + 28);
      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 20px " + FONT;
      ctx.fillText(val, bx + bw / 2, by + 58);
    });

    // Awards list
    const awards = [];
    if (w.topAttendance) awards.push(["🦅", "ขาประจำแห่งปี", w.topAttendance.name, `${w.topAttendance.sessions} ทีม`]);
    if (w.topGames) awards.push(["🏸", "Iron Man (ตีเยอะสุด)", w.topGames.name, `${w.topGames.games} เกม`]);
    if (w.topSpender) awards.push(["💸", "สายเปย์แห่งปี", w.topSpender.name, `${fmt(w.topSpender.cost)} ฿`]);
    if (w.bestDuo) awards.push(["🤝", "คู่หูแห่งปี (Best Duo)", `${w.bestDuo.names[0]} + ${w.bestDuo.names[1]}`, `${w.bestDuo.games} เกม`]);

    let ay = sy + bh * 2 + gap + 28;
    ctx.textAlign = "left";
    ctx.fillStyle = isXmas ? gold : accent;
    ctx.font = "bold 13px " + FONT;
    ctx.fillText("🏆 รางวัลประจำปี", PAD, ay);
    ay += 14;

    awards.forEach(([em, title, name, val]) => {
      ctx.fillStyle = cardFill;
      ctx.strokeStyle = cardStroke;
      ctx.lineWidth = 1;
      roundRectPath(ctx, PAD, ay, W - PAD * 2, 70, 14);
      ctx.fill();
      ctx.stroke();

      ctx.textAlign = "left";
      ctx.font = "24px " + FONT;
      ctx.fillText(em, PAD + 16, ay + 43);

      ctx.fillStyle = subColor;
      ctx.font = "600 12px " + FONT;
      ctx.fillText(title, PAD + 56, ay + 27);

      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 18px " + FONT;
      ctx.fillText(name, PAD + 56, ay + 52);

      ctx.textAlign = "right";
      ctx.fillStyle = accent;
      ctx.font = "bold 17px " + FONT;
      ctx.fillText(val, W - PAD - 16, ay + 43);

      ay += 82;
    });

    ctx.textAlign = "center";
    ctx.fillStyle = subColor;
    ctx.font = "11px " + FONT;
    ctx.fillText(isXmas ? `🎄 BadCount Wrapped ${w.year}` : `BadCount Wrapped ${w.year} — Count Every Game.`, W / 2, H - 20);

    downloadCanvasPng(canvas, `badcount-wrapped-${w.year}.png`);
  });
})();

// ============================================================
// v3.23.0 — BIG-TEXT MODE (#36) + AUTO-FILL ALL COURTS (#22) + CLUB KITTY (#28)
// ============================================================
(function initV323Features() {
  // ---------- 1) 👀 Big-Text Court Mode (#36) ----------
  const BIG_TEXT_KEY = "bc_big_text";
  const applyBigText = (on) => {
    document.documentElement.classList.toggle("big-text-mode", on);
    $("btnBigTextToggle")?.classList.toggle("is-active", on);
    requestAnimationFrame(() => fitMemberNameFonts());
  };
  applyBigText(localStorage.getItem(BIG_TEXT_KEY) === "1");

  $("btnBigTextToggle")?.addEventListener("click", () => {
    const next = !document.documentElement.classList.contains("big-text-mode");
    localStorage.setItem(BIG_TEXT_KEY, next ? "1" : "0");
    applyBigText(next);
    toast(next ? "👀 เปิดโหมดตัวใหญ่ข้างสนามแล้ว" : "ปิดโหมดตัวใหญ่แล้ว", 2000);
  });

  // ---------- 2) 🤖 Auto-Fill All Courts (#22) ----------
  const SKILL_RANK = { BG: 1, N: 2, S: 3, "P-": 4, P: 5, "P+": 6, C: 7 };

  $("btnAutoFillCourts")?.addEventListener("click", () => {
    if (!currentSession) return;
    const courts = currentSession.courts || [];
    const matches = currentSession.matches || [];
    const members = currentSession.members || [];

    if (courts.length === 0) {
      toast("ยังไม่มีสนาม กรุณาเพิ่มสนามก่อน");
      return;
    }

    // หาคอร์ดที่ว่าง (ยังไม่มีเกมที่ !finished ค้างอยู่)
    const busyCourtIds = new Set(matches.filter(m => !m.finished && m.courtId).map(m => m.courtId));
    const freeCourts = courts.filter(c => !busyCourtIds.has(c.id));
    if (freeCourts.length === 0) {
      toast("ทุกสนามกำลังเล่นอยู่แล้ว ไม่มีสนามว่าง", 2500);
      return;
    }

    // หาผู้เล่นที่ว่าง (ยังไม่จ่ายเงิน, ไม่ pause, ไม่กลับก่อน และไม่อยู่ในเกมที่ยังไม่จบ)
    const busyPlayerIds = new Set();
    matches.forEach(m => {
      if (m.finished) return;
      (m.players || [m.a1, m.a2, m.b1, m.b2].filter(Boolean)).forEach(pid => busyPlayerIds.add(pid));
    });
    const freeMembers = members.filter(m => !m.isPaid && !m.isPaused && !m.hasLeft && !busyPlayerIds.has(m.id));
    if (freeMembers.length < 4) {
      toast(`ผู้เล่นที่ว่างมีไม่ครบ 4 คน (ว่างอยู่ ${freeMembers.length} คน)`, 2600);
      return;
    }

    // คำนวณสถิติจำนวนเกม + ตาสุดท้ายที่ลง + ประวัติคู่หู/ร่วมวง เพื่อไม่ให้จัดซ้ำกลุ่มเดิม
    const stats = {};
    members.forEach(m => { stats[m.id] = { games: 0, lastIdx: -1 }; });
    const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
    const partnerCount = new Map();
    const togetherCount = new Map();
    const recentPartner = new Set();
    const recentTogether = new Set();
    const recentCutoff = Math.max(0, matches.length - Math.max(courts.length, 2));

    matches.forEach((m, idx) => {
      const pIds = m.players || [m.a1, m.a2, m.b1, m.b2].filter(Boolean);
      const isRecent = idx >= recentCutoff;
      pIds.forEach(pid => {
        if (stats[pid]) {
          stats[pid].games += 1;
          stats[pid].lastIdx = idx;
        }
      });
      // บันทึกประวัติคนเคยอยู่ร่วมวงเดียวกัน (ทั้งคู่หูและคู่แข่ง)
      for (let i = 0; i < pIds.length; i++) {
        for (let j = i + 1; j < pIds.length; j++) {
          const k = pairKey(pIds[i], pIds[j]);
          togetherCount.set(k, (togetherCount.get(k) || 0) + 1);
          if (isRecent) recentTogether.add(k);
        }
      }
      // บันทึกประวัติคู่หู (ทีมเดียวกัน: [0,1] และ [2,3])
      if (pIds.length === 4) {
        const k1 = pairKey(pIds[0], pIds[1]);
        const k2 = pairKey(pIds[2], pIds[3]);
        partnerCount.set(k1, (partnerCount.get(k1) || 0) + 1);
        partnerCount.set(k2, (partnerCount.get(k2) || 0) + 1);
        if (isRecent) {
          recentPartner.add(k1);
          recentPartner.add(k2);
        }
      }
    });

    const rankedPool = freeMembers
      .map(m => ({ m, games: stats[m.id].games, lastIdx: stats[m.id].lastIdx, jitter: Math.random() }))
      .sort((a, b) => (a.games - b.games) || (a.lastIdx - b.lastIdx) || (a.jitter - b.jitter))
      .map(x => x.m);

    const courtsToFill = Math.min(freeCourts.length, Math.floor(rankedPool.length / 4));
    // คัดผู้เล่นที่จะได้ลงรอบนี้ก่อน แล้วนำทุกคนมาสลับคละข้ามสนาม (ไม่ล็อกกลุ่มตาม lastIdx)
    const selected = rankedPool.slice(0, courtsToFill * 4);
    const selectedIdSet = new Set(selected.map(m => m.id));
    // สร้างแผนที่คู่บัดดี้ (เฉพาะคู่ที่ทั้งสองคนอยู่ในรอบนี้)
    const buddyOf = new Map();
    selected.forEach(m => {
      const bId = m.buddyId || members.find(x => x.buddyId === m.id)?.id || null;
      if (bId && selectedIdSet.has(bId)) {
        buddyOf.set(m.id, bId);
        buddyOf.set(bId, m.id);
      }
    });
    const rankOf = (m) => SKILL_RANK[m.skill] || 3;

    const scoreFour = (a, b, c, d) => {
      const kAB = pairKey(a.id, b.id);
      const kCD = pairKey(c.id, d.id);
      const allKeys = [
        kAB, kCD,
        pairKey(a.id, c.id), pairKey(a.id, d.id),
        pairKey(b.id, c.id), pairKey(b.id, d.id)
      ];
      let penalty = 0;
      // 0. เคารพคู่บัดดี้: ให้อยู่สนามเดียวกัน (+60 ถ้าถูกแยกคอร์ด) และอยู่ทีมเดียวกัน (+35 ถ้าอยู่คนละฝั่ง)
      const fourIds = new Set([a.id, b.id, c.id, d.id]);
      for (const p of [a, b, c, d]) {
        const bId = buddyOf.get(p.id);
        if (!bId) continue;
        if (!fourIds.has(bId)) {
          penalty += 60;
        } else {
          const sameTeam = (p.id === a.id && bId === b.id) || (p.id === b.id && bId === a.id)
            || (p.id === c.id && bId === d.id) || (p.id === d.id && bId === c.id);
          if (!sameTeam) penalty += 35;
        }
      }
      // 1. เลี่ยงคู่หูซ้ำแบบกำลังสอง (ยิ่งซ้ำเยอะ ยิ่งหักคะแนนหนัก) — ยกเว้นคู่บัดดี้
      const pAB = buddyOf.get(a.id) === b.id ? 0 : (partnerCount.get(kAB) || 0);
      const pCD = buddyOf.get(c.id) === d.id ? 0 : (partnerCount.get(kCD) || 0);
      penalty += pAB * pAB * 22 + pCD * pCD * 22;
      if (buddyOf.get(a.id) !== b.id && recentPartner.has(kAB)) penalty += 28;
      if (buddyOf.get(c.id) !== d.id && recentPartner.has(kCD)) penalty += 28;
      // 2. เกลี่ยการเจอกันร่วมวงให้ทั่วถึงทุกคนแบบกำลังสอง (ลดโอกาสเกิด 1 เกม vs 4 เกม)
      for (const k of allKeys) {
        const tc = togetherCount.get(k) || 0;
        penalty += tc * tc * 10;
        if (recentTogether.has(k)) penalty += 10;
      }
      // 3. บาลานซ์ฝีมือระหว่างทีมแดง vs ทีมฟ้า (โดยไม่กั้นคนละระดับมือไม่ให้เจอกัน)
      const diff = Math.abs((rankOf(a) + rankOf(b)) - (rankOf(c) + rankOf(d)));
      penalty += diff * 4;
      return penalty;
    };

    const bestSplitForGroup = (g) => {
      const splits = [
        [g[0], g[1], g[2], g[3]],
        [g[0], g[2], g[1], g[3]],
        [g[0], g[3], g[1], g[2]]
      ];
      let best = splits[0];
      let bestScore = Infinity;
      for (const sp of splits) {
        const sc = scoreFour(sp[0], sp[1], sp[2], sp[3]) + Math.random() * 0.4;
        if (sc < bestScore) {
          bestScore = sc;
          best = sp;
        }
      }
      return { ordered: best, score: bestScore };
    };

    // ลองสุ่มคละข้ามสนามหลายรูปแบบแล้วเลือกชุดที่ซ้ำน้อยสุด + บาลานซ์สุด (<1ms)
    const TRIALS = courtsToFill === 1 ? 1 : 250;
    let bestGroups = null;
    let bestTotalScore = Infinity;
    for (let t = 0; t < TRIALS; t++) {
      const shuffled = [...selected];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      let total = 0;
      const groups = [];
      for (let c = 0; c < courtsToFill; c++) {
        const res = bestSplitForGroup(shuffled.slice(c * 4, c * 4 + 4));
        total += res.score;
        groups.push(res.ordered);
      }
      if (total < bestTotalScore) {
        bestTotalScore = total;
        bestGroups = groups;
      }
    }

    const isSimple = !!currentSession.simpleShuttleCount;
    let nextShuttle = isSimple ? 0 : getNextShuttleNumber();

    const newMatches = [];
    const previewLines = [];
    for (let i = 0; i < courtsToFill; i++) {
      const court = freeCourts[i];
      const ordered = bestGroups[i];
      const shuttleStr = isSimple ? "" : String(nextShuttle++);
      const courtLabel = court.number ? `สนาม ${court.number}` : `สนาม #${i + 1}`;
      previewLines.push(`• ${courtLabel}: ${ordered[0].name}+${ordered[1].name} vs ${ordered[2].name}+${ordered[3].name}${shuttleStr ? ` (ลูก ${shuttleStr})` : ""}`);
      newMatches.push({
        id: uid(),
        players: ordered.map(p => p.id),
        shuttleNumbers: shuttleStr,
        exemptPlayers: [],
        courtId: court.id
      });
    }

    if (!confirm(`🤖 จัดเกมลง ${newMatches.length} สนามว่างพร้อมกัน?\n\n${previewLines.join("\n")}`)) return;

    saveMatches(arr => {
      const existingIds = new Set(arr.map(x => x.id));
      const toAdd = newMatches.filter(x => !existingIds.has(x.id));
      return [...arr, ...toAdd];
    });
    toast(`🤖 จัดเกมลง ${newMatches.length} สนามพร้อมกันแล้ว!`, 2800);
  });

  // ---------- 3) 🏦 Club Kitty / Wallet (#28) ----------
  const KITTY_DOC = () => doc(db, "settings", "kitty");
  let kittyEntriesCache = [];

  function renderClubKitty(entries) {
    kittyEntriesCache = Array.isArray(entries) ? entries : [];
    const balEl = $("kittyBalance");
    const listEl = $("kittyList");
    if (!balEl || !listEl) return;

    const balance = kittyEntriesCache.reduce((sum, e) => {
      const amt = Number(e.amount) || 0;
      return sum + (e.type === "out" ? -amt : amt);
    }, 0);

    balEl.textContent = `${balance < 0 ? "-" : ""}${fmt(Math.abs(balance))} ฿`;
    balEl.className = `text-xl font-black tabular-nums ${balance < 0 ? "text-rose-500" : "text-emerald-600 dark:text-emerald-400"}`;

    if (kittyEntriesCache.length === 0) {
      listEl.innerHTML = `<p class="text-slate-400 text-center text-xs py-3">ยังไม่มีรายการกองกลาง</p>`;
      return;
    }

    const sorted = [...kittyEntriesCache].sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 30);
    listEl.innerHTML = sorted.map(e => {
      const isOut = e.type === "out";
      const sign = isOut ? "−" : "+";
      const color = isOut ? "text-rose-600 dark:text-rose-400" : "text-emerald-600 dark:text-emerald-400";
      const icon = isOut ? "💸" : "💰";
      const dateStr = e.date ? formatDate(e.date) : "";
      return `
        <div class="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-100 dark:border-slate-700/50 text-xs">
          <div class="min-w-0 flex-1">
            <div class="font-semibold text-slate-800 dark:text-slate-200 truncate">${icon} ${escapeHtml(e.note || (isOut ? "รายจ่ายกองกลาง" : "รายรับกองกลาง"))}</div>
            ${dateStr ? `<div class="text-[10px] text-slate-400">${escapeHtml(dateStr)}</div>` : ""}
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <span class="font-extrabold tabular-nums ${color}">${sign}${fmt(Number(e.amount) || 0)} ฿</span>
            <button type="button" data-kitty-del="${escapeHtml(e.id)}" class="text-slate-300 hover:text-rose-500 text-base leading-none px-1" title="ลบรายการ">×</button>
          </div>
        </div>
      `;
    }).join("");

    listEl.querySelectorAll("button[data-kitty-del]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const delId = btn.dataset.kittyDel;
        if (!confirm("ลบรายการนี้ออกจากกองกลาง?")) return;
        try {
          await runTransaction(db, async tx => {
            const snap = await tx.get(KITTY_DOC());
            const prev = snap.exists() && Array.isArray(snap.data().entries) ? snap.data().entries : [];
            const next = prev.filter(x => x.id !== delId);
            tx.set(KITTY_DOC(), { entries: next, updatedAt: serverTimestamp() }, { merge: true });
          });
          await loadClubKitty();
          toast("ลบรายการกองกลางแล้ว");
        } catch (err) {
          console.error("[Kitty] delete failed:", err);
          toast("ลบไม่สำเร็จ: " + err.message);
        }
      });
    });
  }

  async function loadClubKitty() {
    if (!$("clubKittyCard")) return;
    try {
      const snap = await getDoc(KITTY_DOC());
      const entries = snap.exists() && Array.isArray(snap.data().entries) ? snap.data().entries : [];
      renderClubKitty(entries);
    } catch (err) {
      console.warn("[Kitty] load failed:", err);
    }
  }
  window.__bcLoadKitty = loadClubKitty;

  $("btnAddKitty")?.addEventListener("click", async () => {
    const type = $("fldKittyType")?.value === "out" ? "out" : "in";
    const amount = parseFloat($("fldKittyAmount")?.value);
    const note = ($("fldKittyNote")?.value || "").trim();
    if (!amount || amount <= 0) {
      toast("กรุณาใส่จำนวนเงินที่ถูกต้อง");
      return;
    }
    const btn = $("btnAddKitty");
    btn.disabled = true;
    try {
      const entry = {
        id: uid(),
        type,
        amount: Math.round(amount * 100) / 100,
        note: note || (type === "out" ? "จ่ายกองกลาง" : "เข้ากองกลาง"),
        date: todayISO(),
        at: Date.now()
      };
      await runTransaction(db, async tx => {
        const snap = await tx.get(KITTY_DOC());
        const prev = snap.exists() && Array.isArray(snap.data().entries) ? snap.data().entries : [];
        tx.set(KITTY_DOC(), { entries: [...prev, entry], updatedAt: serverTimestamp() }, { merge: true });
      });
      if ($("fldKittyAmount")) $("fldKittyAmount").value = "";
      if ($("fldKittyNote")) $("fldKittyNote").value = "";
      await loadClubKitty();
      toast(`✓ บันทึกกองกลาง ${type === "out" ? "−" : "+"}${fmt(entry.amount)} ฿ แล้ว`);
    } catch (err) {
      console.error("[Kitty] add failed:", err);
      toast("บันทึกไม่สำเร็จ: " + err.message);
    } finally {
      btn.disabled = false;
    }
  });
})();

// ============================================================
// v3.25.0 — CLUB SETTINGS (Cloud) + PURGE OLD SLIPS (30d) + 3-PAGE QUICK GUIDE
// ============================================================
(function initV325Features() {
  // ---------- 1) ⚙️ Club Settings Modal (synced to Firestore settings/defaults) ----------
  const csModal = $("clubSettingsModal");
  const closeClubSettings = () => csModal?.classList.add("hidden");
  let csSelectedDays = new Set([0]);

  function renderCsRecurringDays() {
    $("csRecurringDays")?.querySelectorAll("button[data-rec-day]").forEach(btn => {
      const d = Number(btn.dataset.recDay);
      const active = csSelectedDays.has(d);
      btn.className = active
        ? "py-2 rounded-lg text-xs font-extrabold border transition-colors bg-emerald-600 text-white border-emerald-500 shadow-sm"
        : "py-2 rounded-lg text-xs font-bold border transition-colors bg-white dark:bg-slate-900 text-slate-500 dark:text-slate-400 border-slate-200 dark:border-slate-700";
    });
  }

  $("csRecurringDays")?.querySelectorAll("button[data-rec-day]").forEach(btn => {
    btn.addEventListener("click", () => {
      const d = Number(btn.dataset.recDay);
      if (csSelectedDays.has(d)) csSelectedDays.delete(d);
      else csSelectedDays.add(d);
      renderCsRecurringDays();
    });
  });

  $("btnOpenClubSettings")?.addEventListener("click", async () => {
    if (!globalDefaultsLoaded) {
      try { await loadGlobalDefaults(); } catch (_) {}
    }
    const g = globalDefaults || {};
    if ($("csLocation")) $("csLocation").value = g.defaultLocation ?? localStorage.getItem("defaultLocation") ?? "";
    if ($("csMapName")) $("csMapName").value = g.defaultMapName ?? localStorage.getItem("defaultMapName") ?? "";
    if ($("csMapUrl")) $("csMapUrl").value = g.defaultMapUrl ?? localStorage.getItem("defaultMapUrl") ?? "";
    if ($("csPromptpayId")) $("csPromptpayId").value = g.adminPromptpayId || "";
    if ($("csPromptpayType")) $("csPromptpayType").value = g.adminPromptpayType === "id" ? "id" : "phone";
    if ($("csCourtFee")) $("csCourtFee").value = g.defaultCourtFee ?? (localStorage.getItem("defaultCourtFee") || "");
    if ($("csCourtFeeType")) $("csCourtFeeType").value = g.defaultCourtFeeType || localStorage.getItem("defaultCourtFeeType") || "perPerson";
    if ($("csShuttlePrice")) $("csShuttlePrice").value = g.defaultShuttlePrice ?? (localStorage.getItem("defaultShuttlePrice") || "");
    if ($("csOtherCost")) $("csOtherCost").value = g.defaultOtherCost ?? (localStorage.getItem("defaultOtherCost") || "");
    if ($("csOtherCostType")) $("csOtherCostType").value = g.defaultOtherCostType || localStorage.getItem("defaultOtherCostType") || "perPerson";
    csSelectedDays = new Set(getConfiguredRecurringDays());
    renderCsRecurringDays();
    $("purgeOldSlipsStatus")?.classList.add("hidden");
    csModal?.classList.remove("hidden");
  });

  $("btnCloseClubSettings")?.addEventListener("click", closeClubSettings);
  $("btnCancelClubSettings")?.addEventListener("click", closeClubSettings);
  csModal?.addEventListener("click", (e) => {
    if (e.target.id === "clubSettingsModal") closeClubSettings();
  });

  $("btnSaveClubSettings")?.addEventListener("click", async () => {
    const btn = $("btnSaveClubSettings");
    const defaultLocation = ($("csLocation")?.value || "").trim();
    const defaultMapName = ($("csMapName")?.value || "").trim();
    const defaultMapUrl = ($("csMapUrl")?.value || "").trim();
    const adminPromptpayId = ($("csPromptpayId")?.value || "").replace(/\D/g, "");
    const adminPromptpayType = $("csPromptpayType")?.value === "id" ? "id" : "phone";
    const defaultCourtFee = parseFloat($("csCourtFee")?.value) || 0;
    const defaultCourtFeeType = $("csCourtFeeType")?.value || "perPerson";
    const defaultShuttlePrice = parseFloat($("csShuttlePrice")?.value) || 0;
    const defaultOtherCost = parseFloat($("csOtherCost")?.value) || 0;
    const defaultOtherCostType = $("csOtherCostType")?.value || "perPerson";

    if (adminPromptpayId && adminPromptpayType === "phone" && adminPromptpayId.length !== 10) {
      return toast("เบอร์ PromptPay ต้องมี 10 หลักครับ");
    }
    if (adminPromptpayId && adminPromptpayType === "id" && adminPromptpayId.length !== 13) {
      return toast("เลขบัตรประชาชน PromptPay ต้องมี 13 หลักครับ");
    }

    btn.disabled = true;
    const orig = btn.textContent;
    btn.textContent = "กำลังบันทึก...";
    try {
      await saveGlobalDefaults({
        defaultLocation,
        defaultMapName,
        defaultMapUrl,
        adminPromptpayId,
        adminPromptpayType,
        defaultCourtFee,
        defaultCourtFeeType,
        defaultShuttlePrice,
        defaultOtherCost,
        defaultOtherCostType,
        recurringDays: Array.from(csSelectedDays).sort((a, b) => a - b)
      });
      // Sync localStorage & Home PromptPay inputs
      localStorage.setItem("defaultLocation", defaultLocation);
      localStorage.setItem("defaultMapName", defaultMapName);
      localStorage.setItem("defaultMapUrl", defaultMapUrl);
      localStorage.setItem("defaultCourtFee", String(defaultCourtFee));
      localStorage.setItem("defaultCourtFeeType", defaultCourtFeeType);
      localStorage.setItem("defaultShuttlePrice", String(defaultShuttlePrice));
      localStorage.setItem("defaultOtherCost", String(defaultOtherCost));
      localStorage.setItem("defaultOtherCostType", defaultOtherCostType);
      if ($("fldAdminPromptpayId")) $("fldAdminPromptpayId").value = adminPromptpayId;
      if ($("fldAdminPromptpayType")) $("fldAdminPromptpayType").value = adminPromptpayType;
      closeClubSettings();
      toast("✓ บันทึกค่าเริ่มต้นทีมลงคลาวด์แล้ว");
    } catch (err) {
      console.error("[ClubSettings] save failed:", err);
      toast("บันทึกไม่สำเร็จ: " + (err.message || err));
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  });

  // ---------- 2) 🧹 Purge Old Payment Slip Images (> 30 days) ----------
  $("btnPurgeOldSlips")?.addEventListener("click", async () => {
    const btn = $("btnPurgeOldSlips");
    const statusEl = $("purgeOldSlipsStatus");
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = "⏳ กำลังตรวจสอบสลิปเก่า...";
    if (statusEl) {
      statusEl.textContent = "กำลังสแกนทีมที่เก่ากว่า 30 วัน...";
      statusEl.classList.remove("hidden");
    }

    try {
      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - 30);
      const cutoffISO = `${cutoffDate.getFullYear()}-${String(cutoffDate.getMonth() + 1).padStart(2, "0")}-${String(cutoffDate.getDate()).padStart(2, "0")}`;

      const snap = await getDocs(SESSIONS);
      const targets = []; // { id, date, receiptCount, legacyCount }

      for (const d of snap.docs) {
        const s = d.data();
        if (!s.date || s.date >= cutoffISO) continue;
        const mems = s.members || [];
        const hasReceiptFlag = mems.some(m => m && m.hasReceipt);
        const legacyCount = mems.filter(m => m && m.slipImage).length;
        let receiptCount = 0;
        if (hasReceiptFlag) {
          try {
            const rSnap = await getDocs(collection(db, "sessions", d.id, "receipts"));
            receiptCount = rSnap.size;
          } catch (_) {}
        }
        if (receiptCount > 0 || legacyCount > 0) {
          targets.push({ id: d.id, date: s.date, receiptCount, legacyCount });
        }
      }

      if (targets.length === 0) {
        if (statusEl) statusEl.textContent = "✓ ไม่พบรูปสลิปเก่ากว่า 30 วันค้างอยู่ในระบบ";
        toast("✓ ไม่มีรูปสลิปเก่ากว่า 30 วันค้างอยู่แล้ว");
        return;
      }

      const totalImgs = targets.reduce((sum, t) => sum + t.receiptCount + t.legacyCount, 0);
      if (!confirm(
        `🧹 ล้างรูปสลิปเก่ากว่า 30 วัน?\n\n` +
        `• พบทั้งหมด ${targets.length} ทีม (${totalImgs} รูป)\n` +
        `• ลบเฉพาะไฟล์รูปสลิปเพื่อประหยัดพื้นที่ & ความปลอดภัย PDPA\n` +
        `• ยอดเงิน, สถานะจ่ายแล้ว และข้อมูล QR ยังคงอยู่ครบ\n\n` +
        `ยืนยันการล้างรูปสลิป?`
      )) {
        if (statusEl) statusEl.textContent = "ยกเลิกการล้างสลิปแล้ว";
        return;
      }

      btn.textContent = "🧹 กำลังล้างรูปสลิป...";
      for (const t of targets) {
        if (t.receiptCount > 0) {
          await deleteAllReceiptsForSession(t.id);
        }
        // แก้บนรายชื่อล่าสุดจาก server (ไม่ใช่ที่อ่านไว้ก่อนกดยืนยัน) และไม่ทำสำเนาสำรองที่มีรูปสลิป
        await txUpdateList(doc(db, "sessions", t.id), "members", arr => arr.map(m => {
          if (!m) return m;
          const { slipImage, ...rest } = m;
          return { ...rest, hasReceipt: false };
        }), { backup: false });
      }

      if (statusEl) statusEl.textContent = `✓ ล้างรูปสลิปแล้ว ${totalImgs} รูป จาก ${targets.length} ทีม`;
      toast(`✓ ล้างรูปสลิปเก่าแล้ว ${totalImgs} รูป (${targets.length} ทีม)`, 3500);
    } catch (err) {
      console.error("[PurgeSlips] error:", err);
      if (statusEl) statusEl.textContent = "❌ เกิดข้อผิดพลาด: " + (err.message || err);
      toast("ล้างสลิปไม่สำเร็จ: " + (err.message || err));
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  });

  // ---------- 3) 📖 Quick Guide 3-Page Carousel ----------
  const GUIDE_SLIDES = [
    {
      emoji: "🏸",
      title: "1. เปิดทีม & ส่งลิงก์เชิญเพื่อน",
      points: [
        "กด <b>+ Open Court</b> (หรือ <b>สร้างกลุ่มอาทิตย์หน้า</b> เพื่อก๊อปปี้ตั้งค่าเดิม)",
        "ใส่ชื่อทีม, สนาม, เวลา และลิงก์แผนที่ Google Maps (ตั้งค่าเริ่มต้นไว้ใน ⚙️ ตั้งค่าทีม ได้)",
        "กด <b>✉️ Invite</b> ส่งลิงก์เข้ากลุ่ม LINE — เพื่อนกดลงชื่อเองได้เลย <b>ไม่ต้องโหลดแอป</b>"
      ]
    },
    {
      emoji: "🤖",
      title: "2. จัดเกมแฟร์ & นับลูกอัตโนมัติ",
      points: [
        "กด <b>+ จัดเกมใหม่</b> (ทีละคอร์ด) หรือ <b>🤖 จัดทุกคอร์ด</b> (จัดพร้อมกันทุกคอร์ดว่าง ไม่ซ้ำวง/คู่หู)",
        "กด <b>✓ Done</b> เมื่อเกมจบ เพื่อคืนคอร์ดและผู้เล่นกลับเข้าคิวอัตโนมัติ",
        "แตะที่ชื่อสมาชิกเพื่อตั้ง <b>ระดับมือ / คู่ Buddy / ⏸️ พักคิว / 🏠 กลับก่อน</b> (กลับก่อนจะไม่ดึงลงเกมแต่ยังคิดเงินปกติ)"
      ]
    },
    {
      emoji: "💰",
      title: "3. ปิดคอร์ด & เก็บเงินอัตโนมัติ",
      points: [
        "กด <b>✅ ปิด Court</b> เมื่อตีจบ — เพื่อนเปิดลิงก์เดิมจะเห็นยอดตัวเอง + <b>QR PromptPay ล็อกยอดเป๊ะ</b>",
        "เพื่อนอัปโหลดสลิปแล้วระบบตรวจยอด + กันสลิปซ้ำ + ติ๊กจ่ายแล้วให้อัตโนมัติ",
        "กด <b>🔔 ทวงเงิน</b>, <b>📥 Export</b> ส่งรูปบิลเข้ากลุ่ม หรือดู <b>🎁 BadCount Wrapped</b> สรุปสถิติทั้งปีได้ทันที!"
      ]
    }
  ];

  let guidePage = 0;
  const guideModal = $("quickGuideModal");
  const closeGuide = () => guideModal?.classList.add("hidden");

  function renderQuickGuide() {
    const slide = GUIDE_SLIDES[guidePage];
    if (!slide) return;
    if ($("quickGuideStepBadge")) $("quickGuideStepBadge").textContent = `หน้า ${guidePage + 1} / ${GUIDE_SLIDES.length}`;
    if ($("quickGuideBody")) {
      $("quickGuideBody").innerHTML = `
        <div class="text-center mb-4">
          <div class="text-5xl mb-2">${slide.emoji}</div>
          <h3 class="text-lg font-extrabold text-slate-800 dark:text-slate-100">${slide.title}</h3>
        </div>
        <ul class="space-y-2.5 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
          ${slide.points.map(pt => `<li class="flex items-start gap-2"><span class="text-emerald-500 font-bold shrink-0">✓</span><span>${pt}</span></li>`).join("")}
        </ul>
      `;
    }
    if ($("quickGuideDots")) {
      $("quickGuideDots").innerHTML = GUIDE_SLIDES.map((_, i) => `
        <button type="button" data-guide-dot="${i}" class="h-2 rounded-full transition-all ${i === guidePage ? "w-6 bg-emerald-500" : "w-2 bg-slate-300 dark:bg-slate-600"}"></button>
      `).join("");
      $("quickGuideDots").querySelectorAll("button[data-guide-dot]").forEach(b => {
        b.addEventListener("click", () => {
          guidePage = Number(b.dataset.guideDot) || 0;
          renderQuickGuide();
        });
      });
    }
    const prevBtn = $("btnQuickGuidePrev");
    const nextBtn = $("btnQuickGuideNext");
    if (prevBtn) {
      prevBtn.disabled = guidePage === 0;
      prevBtn.classList.toggle("opacity-40", guidePage === 0);
    }
    if (nextBtn) {
      nextBtn.textContent = guidePage === GUIDE_SLIDES.length - 1 ? "เริ่มใช้งานเลย! 🏸" : "ถัดไป →";
    }
  }

  $("btnOpenQuickGuide")?.addEventListener("click", () => {
    guidePage = 0;
    renderQuickGuide();
    guideModal?.classList.remove("hidden");
  });
  $("btnCloseQuickGuide")?.addEventListener("click", closeGuide);
  guideModal?.addEventListener("click", (e) => {
    if (e.target.id === "quickGuideModal") closeGuide();
  });
  $("btnQuickGuidePrev")?.addEventListener("click", () => {
    if (guidePage > 0) { guidePage--; renderQuickGuide(); }
  });
  $("btnQuickGuideNext")?.addEventListener("click", () => {
    if (guidePage < GUIDE_SLIDES.length - 1) { guidePage++; renderQuickGuide(); }
    else closeGuide();
  });
})();

