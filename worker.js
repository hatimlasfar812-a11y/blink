/* =====================================================================
   Blink Backend — v3.0.0-production
   Cloudflare Worker (بدون مكتبات خارجية)

   المحتويات:
     1) أدوات عامة وأخطاء
     2) CORS وحماية HTTP وقراءة الطلب
     3) حساب الخدمة (Service Account) — Fail Closed
     4) التحقق من هوية المستخدم وصلاحياته
     5) أدوات Firestore REST (قراءة، دفعات، معاملات)
     6) إنشاء الطلب (الأسعار من Firestore فقط)
     7) قبول السائق وتحديث الحالات (State Machine)
     8) نقاط الولاء (عند التسليم فقط، مرة واحدة)
     9) نقاط الاتصال (Endpoints) و /health

   الأسرار تُقرأ من متغيرات Cloudflare فقط، ولا يوجد أي سر داخل هذا الملف.
   ===================================================================== */

const VERSION = "3.0.0-production";
/* ============================================================
   FCM NOTIFICATION SYSTEM (added 2026-12)
   ============================================================ */

async function sendFCM(env, projectId, token, message) {
  const url = `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`;
  let accessToken;
  try { accessToken = await getAdminToken(env); }
  catch (e) { return { ok: false, error: "no_admin_token" }; }
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ message: { ...message, token } })
    });
    if (res.ok) return { ok: true };
    const data = await res.json().catch(() => ({}));
    const errorCode = data?.error?.details?.[0]?.errorCode || data?.error?.status || "";
    return { ok: false, status: res.status, errorCode };
  } catch (e) {
    return { ok: false, error: "network_error" };
  }
}

async function loadUserTokens(cfg, uid) {
  const url = `${cfg.base}/users/${encodeURIComponent(uid)}/fcm_tokens?pageSize=20`;
  const res = await adminCall(cfg, url);
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  const docs = Array.isArray(data.documents) ? data.documents : [];
  return docs.map(d => {
    const parsed = parseFsDoc(d);
    return { tokenId: d.name.split("/").pop(), ...parsed };
  }).filter(t => t.status === "active" && t.token);
}

function buildFCMMessage(platform, payload) {
  const base = {
    notification: { title: payload.title, body: payload.body },
    data: {
      deepLink: String(payload.deepLink || "/"),
      orderId: String(payload.orderId || ""),
      eventType: String(payload.eventType || ""),
      targetUid: String(payload.targetUid || ""),
      messageId: String(payload.messageId || "")
    }
  };
  if (platform === "web") {
    return {
      ...base,
      webpush: {
        fcmOptions: { link: payload.deepLink || "/" },
        notification: {
          tag: payload.tag || payload.orderId || undefined,
          requireInteraction: payload.requireInteraction === true
        }
      }
    };
  }
  return base;
}

async function notifyUser(cfg, uid, payload) {
  const tokens = await loadUserTokens(cfg, uid);
  if (!tokens.length) return { sent: 0, failed: 0 };
  let sent = 0, failed = 0;
  for (const t of tokens) {
    const msg = buildFCMMessage(t.platform || "web", { ...payload, targetUid: uid });
    const r = await sendFCM(cfg.env, cfg.projectId, t.token, msg);
    if (r.ok) { sent++; }
    else {
      failed++;
      if (r.errorCode === "UNREGISTERED" || r.errorCode === "INVALID_ARGUMENT") {
        try {
          await adminCommit(cfg, finalizeWrites(cfg, [
            buildUpdate(`users/${uid}/fcm_tokens/${t.tokenId}`, { status: fsStr("invalid") }, ["updatedAt"])
          ]));
        } catch (_) {}
      }
    }
  }
  return { sent, failed };
}

async function queryUsersByField(cfg, field, value, max = 20) {
  const url = `${cfg.base}:runQuery`;
  const body = {
    structuredQuery: {
      from: [{ collectionId: "users" }],
      where: { fieldFilter: { field: { fieldPath: field }, op: "EQUAL", value: { stringValue: value } } },
      limit: max
    }
  };
  const res = await adminCall(cfg, url, { method: "POST", body: JSON.stringify(body) });
  if (!res.ok) return [];
  const rows = await res.json().catch(() => []);
  const uids = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row.document?.name) uids.push(row.document.name.split("/").pop());
  }
  return uids;
}

async function buildNotificationEvent(cfg, { type, orderId, actor, targets, payload }) {
  const now = Date.now();
  const bucket = Math.floor(now / 60000);
  const eventId = (await sha256Hex(`${type}|${orderId}|${actor?.uid || "system"}|${bucket}`)).slice(0, 32);

  const existing = await adminGetDoc(cfg, `notification_events/${eventId}`);
  if (existing) return { eventId, duplicate: true };

  const expiresAt = new Date(now + 10 * 60 * 1000);
  const event = {
    type, orderId,
    actorUid: actor?.uid || "",
    actorRole: actor?.role || "",
    targets,
    payload: {
      title: payload.title,
      body: payload.body,
      deepLink: payload.deepLink || "",
      orderId: orderId || "",
      eventType: type,
      messageId: eventId,
      tag: payload.tag || "",
      requireInteraction: payload.requireInteraction === true
    },
    status: "pending",
    attempts: 0,
    expiresAt: expiresAt.toISOString(),
    nextAttemptAt: now
  };

  const fields = {};
  for (const [k, v] of Object.entries(event)) {
    if (v !== undefined && v !== null) fields[k] = toFsValue(v);
  }

  const write = {
    update: { name: `${cfg.dbPath}/notification_events/${eventId}`, fields },
    updateTransforms: [{ fieldPath: "createdAt", setToServerValue: "REQUEST_TIME" }],
    currentDocument: { exists: false }
  };

  try {
    await adminCommit(cfg, [write]);
    return { eventId, duplicate: false };
  } catch (e) {
    if (e instanceof HttpError && e.code === "ALREADY_EXISTS") return { eventId, duplicate: true };
    throw e;
  }
}

async function processNotificationEvent(cfg, eventId) {
  const event = await adminGetDoc(cfg, `notification_events/${eventId}`);
  if (!event) return { sent: 0, failed: 0, error: "not_found" };
  if (event.status === "sent" || event.status === "failed_permanent") {
    return { sent: 0, failed: 0, error: "already_processed" };
  }

  try {
    await adminCommit(cfg, finalizeWrites(cfg, [
      buildUpdate(`notification_events/${eventId}`, { status: fsStr("sending") }, ["updatedAt"])
    ]));
  } catch (_) {}

  let totalSent = 0, totalFailed = 0;
  const targets = Array.isArray(event.targets) ? event.targets : [];
  for (const t of targets) {
    const r = await notifyUser(cfg, t.userId, event.payload || {});
    totalSent += r.sent;
    totalFailed += r.failed;
  }

  const finalStatus = (totalSent > 0 && totalFailed === 0) ? "sent" : (totalSent > 0 ? "sent" : "failed");

  try {
    await adminCommit(cfg, finalizeWrites(cfg, [
      buildUpdate(`notification_events/${eventId}`, {
        status: fsStr(finalStatus),
        attempts: { integerValue: String((Number(event.attempts) || 0) + 1) },
        lastError: totalFailed > 0 ? fsStr(`${totalFailed}_failed`) : fsNull()
      }, ["sentAt", "updatedAt"])
    ]));
  } catch (_) {}

  return { sent: totalSent, failed: totalFailed };
}

async function notifyOrderCreated(cfg, orderId) {
  const order = await adminGetDoc(cfg, `orders/${orderId}`);
  if (!order || !order.restaurantId) return { sent: 0 };

  const partnerUids = await queryUsersByField(cfg, "restaurantId", order.restaurantId);
  if (!partnerUids.length) return { sent: 0 };

  const total = Number(order.total ?? order.pricing?.total ?? 0).toFixed(2);
  const customerName = String(order.customerName || "زبون").slice(0, 30);

  const built = await buildNotificationEvent(cfg, {
    type: "order_created",
    orderId,
    actor: { uid: order.uid || order.userId || "", role: "customer" },
    targets: partnerUids.map(uid => ({ userId: uid, role: "partner" })),
    payload: {
      title: "طلب جديد",
      body: `${customerName} - ${total} د.م`,
      deepLink: `/partner.html?orderId=${orderId}`,
      orderId,
      tag: `new_${orderId}`,
      requireInteraction: true
    }
  });

  if (built.duplicate) return { sent: 0, duplicate: true };
  return await processNotificationEvent(cfg, built.eventId);
}

async function processNotifyRequest(cfg, auth, profile, body) {
  const type = String(body.type || "").trim();
  const orderId = String(body.orderId || "").trim();

  if (!type) throw new HttpError(400, "type required");
  if (!orderId || !ORDER_ID_RE.test(orderId)) throw new HttpError(400, "valid orderId required");

  const order = await adminGetDoc(cfg, `orders/${orderId}`);
  if (!order) throw new HttpError(404, "Order not found");

  let targets = [];
  let payload = {};

  if (type === "order_assigned") {
    if (profile.role !== "driver") throw new HttpError(403, "Only driver");
    if (order.driverId !== profile.driverDocId) throw new HttpError(403, "Not your order");
    if (order.status !== "assigned") throw new HttpError(409, "Order not assigned");

    const customerUid = order.uid || order.userId;
    if (customerUid) targets.push({ userId: customerUid, role: "customer" });
    if (order.restaurantId) {
      const partnerUids = await queryUsersByField(cfg, "restaurantId", order.restaurantId);
      for (const uid of partnerUids) targets.push({ userId: uid, role: "partner" });
    }
    payload = {
      title: "طلبك في الطريق",
      body: `السائق ${order.driverName || ""} في طريقه لاستلام طلبك`,
      deepLink: `/?orderId=${orderId}`,
      orderId,
      tag: `assigned_${orderId}`
    };
  } else if (type === "order_confirmed") {
    if (profile.role !== "partner") throw new HttpError(403, "Only partner");
    if (order.restaurantId !== profile.restaurantId) throw new HttpError(403, "Not your order");
    if (order.confirmationStatus !== "confirmed") throw new HttpError(409, "Order not confirmed");

    const customerUid = order.uid || order.userId;
    if (customerUid) targets.push({ userId: customerUid, role: "customer" });
    payload = {
      title: "تم قبول طلبك",
      body: `مطعم ${order.restaurantName || ""} بدأ تحضير طلبك`,
      deepLink: `/?orderId=${orderId}`,
      orderId,
      tag: `confirmed_${orderId}`
    };
  } else if (type === "order_rejected") {
    if (profile.role !== "partner") throw new HttpError(403, "Only partner");
    if (order.restaurantId !== profile.restaurantId) throw new HttpError(403, "Not your order");
    if (order.confirmationStatus !== "rejected") throw new HttpError(409, "Order not rejected");

    const customerUid = order.uid || order.userId;
    if (customerUid) targets.push({ userId: customerUid, role: "customer" });
    payload = {
      title: "تم رفض طلبك",
      body: `مطعم ${order.restaurantName || ""} رفض الطلب`,
      deepLink: `/?orderId=${orderId}`,
      orderId,
      tag: `rejected_${orderId}`
    };
  } else if (type === "order_offer") {
    if (profile.role !== "partner") throw new HttpError(403, "Only partner");
    if (order.restaurantId !== profile.restaurantId) throw new HttpError(403, "Not your order");
    if (order.status !== "searching_driver") throw new HttpError(409, "Not searching");
    if (!order.offeredTo) throw new HttpError(409, "No driver offered");

    const exp = Date.parse(order.offerExpiresAt || "");
    if (!Number.isFinite(exp) || exp <= Date.now()) throw new HttpError(409, "Offer expired");

    const driverUids = await queryUsersByField(cfg, "driverDocId", order.offeredTo, 1);
    if (!driverUids.length) throw new HttpError(404, "Driver user not found");
    targets.push({ userId: driverUids[0], role: "driver" });
    payload = {
      title: "عرض طلب جديد",
      body: `طلب من ${order.restaurantName || "مطعم"} - ${order.driverFee || 0} د.م`,
      deepLink: `/driver.html?orderId=${orderId}`,
      orderId,
      tag: `offer_${orderId}`,
      requireInteraction: true
    };
  } else {
    throw new HttpError(400, "Unknown notification type");
  }

  if (!targets.length) return { sent: 0, message: "No targets" };

  const built = await buildNotificationEvent(cfg, {
    type, orderId,
    actor: { uid: auth.uid, role: profile.role },
    targets, payload
  });
  if (built.duplicate) return { sent: 0, duplicate: true };
  return await processNotificationEvent(cfg, built.eventId);
}

const DEFAULT_ALLOWED_ORIGINS = ["https://hatimlasfar812-a11y.github.io"];

/* ---------- حدود الأمان ---------- */
const MAX_BODY_BYTES = 64 * 1024;   // أقصى حجم لجسم الطلب
const MAX_ITEMS = 30;               // أقصى عدد أسطر في السلة
const MAX_QTY = 99;
const MAX_OPTIONS = 10;
const MAX_OPTION_NAME = 60;
const MAX_OPTION_PRICE = 100;       // سقف احتياطي لسعر أي إضافة
const MAX_FEE = 100;                // سقف احتياطي لأي رسم توصيل/خدمة
const MAX_ORDER_TOTAL = 10000;      // سقف منطقي لمجموع الطلب
const MAX_NOTE = 500;

const ORDER_ID_RE = /^[A-Za-z0-9]{8,64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/* =====================================================================
   1) أدوات عامة وأخطاء
   ===================================================================== */

const DEFAULT_CODES = {
  400: "BAD_REQUEST", 401: "UNAUTHENTICATED", 403: "FORBIDDEN", 404: "NOT_FOUND",
  405: "METHOD_NOT_ALLOWED", 409: "CONFLICT", 410: "GONE", 413: "PAYLOAD_TOO_LARGE",
  415: "UNSUPPORTED_MEDIA_TYPE", 429: "RATE_LIMITED", 500: "INTERNAL_ERROR",
  502: "UPSTREAM_ERROR", 503: "SERVICE_UNAVAILABLE"
};

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code || DEFAULT_CODES[status] || "ERROR";
  }
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const round2 = (n) => Math.round(n * 100) / 100;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function toNum(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(typeof v === "string" ? v.replace(",", ".") : v);
  return Number.isFinite(n) ? n : null;
}

function feeFromEnv(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= MAX_FEE ? n : fallback;
}

function randomId(len = 20) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => chars[b % chars.length]).join("");
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

/* ---------- تحويل قيم Firestore REST <-> JavaScript ---------- */

function parseFsValue(v) {
  if (!v || typeof v !== "object") return undefined;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("timestampValue" in v) return v.timestampValue;
  if ("nullValue" in v) return null;
  if ("geoPointValue" in v) {
    return { latitude: v.geoPointValue.latitude, longitude: v.geoPointValue.longitude };
  }
  if ("mapValue" in v) {
    const out = {};
    for (const [k, x] of Object.entries(v.mapValue.fields || {})) out[k] = parseFsValue(x);
    return out;
  }
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(parseFsValue);
  return undefined;
}

function parseFsDoc(doc) {
  const out = {};
  for (const [k, v] of Object.entries(doc?.fields || {})) out[k] = parseFsValue(v);
  return out;
}

function toFsValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return { nullValue: null };
    return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  }
  if (typeof v === "string") return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toFsValue) } };
  if (typeof v === "object") {
    const fields = {};
    for (const [k, x] of Object.entries(v)) {
      if (x !== undefined) fields[k] = toFsValue(x);
    }
    return { mapValue: { fields } };
  }
  return { nullValue: null };
}

const fsStr = (s) => ({ stringValue: String(s) });
const fsNull = () => ({ nullValue: null });

/* =====================================================================
   2) CORS وحماية HTTP وقراءة الطلب
   ===================================================================== */

function getAllowedOrigins(env) {
  const extra = String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s && s !== "*");               // لا نقبل * مطلقاً
  return [...new Set([...DEFAULT_ALLOWED_ORIGINS, ...extra])];
}

// قراءة JSON بحد أقصى للحجم وبفحص Content-Type
async function readJsonBody(request) {
  const type = (request.headers.get("Content-Type") || "").toLowerCase();
  if (!type.includes("application/json")) {
    throw new HttpError(415, "Content-Type must be application/json");
  }
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, "Request body is too large");
  if (!request.body) throw new HttpError(400, "Request body is required", "INVALID_JSON");

  const reader = request.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > MAX_BODY_BYTES) {
      try { await reader.cancel(); } catch (_) { /* تجاهل */ }
      throw new HttpError(413, "Request body is too large");
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(received);
  let offset = 0;
  for (const c of chunks) { merged.set(c, offset); offset += c.byteLength; }

  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder().decode(merged));
  } catch (_) {
    throw new HttpError(400, "Invalid JSON body", "INVALID_JSON");
  }
  if (!isPlainObject(parsed)) throw new HttpError(400, "Invalid JSON body", "INVALID_JSON");
  return parsed;
}

// تحديد معدل الطلبات: يعمل فقط إن ربطتَ Rate Limiting باسم RATE_LIMITER (اختياري)
async function rateLimit(env, key) {
  const limiter = env.RATE_LIMITER;
  if (!limiter || typeof limiter.limit !== "function") return;
  let success = true;
  try {
    ({ success } = await limiter.limit({ key }));
  } catch (_) {
    return; // عطل في خدمة التحديد لا يوقف الخدمة
  }
  if (!success) throw new HttpError(429, "Too many requests, please slow down");
}

/* =====================================================================
   3) حساب الخدمة (Service Account) — Fail Closed
   ===================================================================== */

const SA_SCOPE = "https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging";
let adminTokenCache = { token: null, exp: 0 };

function b64url(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToDer(pem) {
  const b64 = String(pem)
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\\n/g, "")
    .replace(/\s+/g, "");
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

// يقرأ السر (JSON مباشر أو JSON مشفّر base64) ويتحقق من حقوله
function decodeServiceAccount(raw) {
  let text = String(raw || "").trim();
  if (!text) throw new Error("not_configured");
  if (!text.startsWith("{")) {
    try { text = atob(text); } catch (_) { throw new Error("bad_secret_json"); }
  }
  let sa;
  try { sa = JSON.parse(text); } catch (_) { throw new Error("bad_secret_json"); }
  if (
    !isPlainObject(sa) ||
    typeof sa.client_email !== "string" ||
    typeof sa.private_key !== "string" ||
    !sa.private_key.includes("PRIVATE KEY")
  ) {
    throw new Error("bad_secret_fields");
  }
  return sa;
}

async function mintAdminToken(env) {
  const sa = decodeServiceAccount(env.FIREBASE_SERVICE_ACCOUNT);

  const expectedProject = env["FIREBASE-PROJECT-ID"];
  if (sa.project_id && expectedProject && sa.project_id !== expectedProject) {
    throw new Error("project_mismatch");
  }

  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: SA_SCOPE,
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600
  }));
  const unsigned = `${header}.${claims}`;

  let signature;
  try {
    const key = await crypto.subtle.importKey(
      "pkcs8",
      pemToDer(sa.private_key),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"]
    );
    signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  } catch (_) {
    throw new Error("bad_private_key");
  }

  let res;
  try {
    res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: `${unsigned}.${b64url(new Uint8Array(signature))}`
      }).toString()
    });
  } catch (_) {
    throw new Error("token_unreachable");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error(`token_http_${res.status}`);

  adminTokenCache = {
    token: data.access_token,
    exp: now + Number(data.expires_in || 3600)
  };
  return adminTokenCache.token;
}

// يعيد توكن صالحاً من الذاكرة المؤقتة، أو يطلب توكناً جديداً (الذاكرة تضيع عند إعادة تشغيل الـ Worker وهذا مقبول)
async function getAdminToken(env) {
  const now = Math.floor(Date.now() / 1000);
  if (adminTokenCache.token && adminTokenCache.exp - 120 > now) return adminTokenCache.token;
  return mintAdminToken(env);
}

function invalidateAdminToken() {
  adminTokenCache = { token: null, exp: 0 };
}

// Fail Closed: أي فشل في حساب الخدمة يوقف العملية، ولا يوجد بديل صامت بصلاحيات المستخدم
async function requireAdminToken(env) {
  try {
    return await getAdminToken(env);
  } catch (e) {
    console.error("service_account_error:", String(e?.message || "unknown").slice(0, 40));
    throw new HttpError(503, "Service temporarily unavailable", "SERVICE_UNAVAILABLE");
  }
}

/* =====================================================================
   4) التحقق من هوية المستخدم وصلاحياته
   ===================================================================== */

function getConfig(env) {
  const projectId = env["FIREBASE-PROJECT-ID"];
  const apiKey = env["FIREBASE-WEB-API-KEY"];
  const dbPath = `projects/${projectId}/databases/(default)/documents`;
  return { env, projectId, apiKey, dbPath, base: `https://firestore.googleapis.com/v1/${dbPath}` };
}

// يتحقق من توكن Firebase عبر Google ويرجع هوية المستخدم (UID)
async function verifyAuth(request, cfg) {
  const header = request.headers.get("Authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) throw new HttpError(401, "Authentication required", "UNAUTHENTICATED");

  const idToken = match[1].trim();
  if (idToken.length > 4096 || !JWT_RE.test(idToken)) {
    throw new HttpError(401, "Invalid token", "INVALID_TOKEN");
  }

  let res;
  try {
    res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(cfg.apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken })
      }
    );
  } catch (_) {
    throw new HttpError(502, "Auth service unreachable", "AUTH_UNAVAILABLE");
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.users?.length) {
    const googleMsg = String(data?.error?.message || "");
    if (googleMsg.includes("TOKEN_EXPIRED")) {
      throw new HttpError(401, "Session expired", "TOKEN_EXPIRED");
    }
    if (res.status >= 500) throw new HttpError(502, "Auth service error", "AUTH_UNAVAILABLE");
    throw new HttpError(401, "Invalid token", "INVALID_TOKEN");
  }

  const user = data.users[0];
  if (user.disabled) throw new HttpError(403, "Account disabled", "ACCOUNT_DISABLED");
  return { uid: user.localId, email: user.email || null, idToken };
}

// الدور يُقرأ من users/{uid} بتوكن المستخدم نفسه (تحميه قواعد Firestore، ولا يستطيع تغيير دوره بنفسه)
async function loadProfile(cfg, auth) {
  const data = await fsGetDoc(cfg, auth.idToken, `users/${encodeURIComponent(auth.uid)}`);
  if (!data) return null;
  return {
    uid: auth.uid,
    role: typeof data.role === "string" ? data.role : "customer",
    driverDocId: typeof data.driverDocId === "string" ? data.driverDocId : null,
    restaurantId: typeof data.restaurantId === "string" ? data.restaurantId : null,
    name: data.name || data.fullName || "",
    phone: typeof data.phone === "string" ? data.phone : ""
  };
}

function requireRole(profile, roles) {
  if (!profile) throw new HttpError(403, "User profile not found", "PROFILE_NOT_FOUND");
  if (!roles.includes(profile.role)) throw new HttpError(403, "Role not allowed", "ROLE_NOT_ALLOWED");
  return profile;
}

/* =====================================================================
   5) أدوات Firestore REST
   ===================================================================== */

async function fsCall(url, token, init = {}) {
  try {
    return await fetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
    });
  } catch (_) {
    throw new HttpError(502, "Database unreachable", "DB_UNREACHABLE");
  }
}

const fsJson = (res) => res.json().catch(() => ({}));

// طلب بصلاحية حساب الخدمة، مع تجديد التوكن وإعادة المحاولة مرة واحدة إن رفضه Firestore (انتهاء الصلاحية)
async function adminCall(cfg, url, init = {}) {
  let token = await requireAdminToken(cfg.env);
  let res = await fsCall(url, token, init);
  if (res.status === 401) {
    invalidateAdminToken();
    token = await requireAdminToken(cfg.env);
    res = await fsCall(url, token, init);
  }
  return res;
}

function readFailure(res, asAdmin) {
  if (asAdmin) {
    console.error("admin_read_failed:", res.status);
    return new HttpError(503, "Service temporarily unavailable", "SERVICE_UNAVAILABLE");
  }
  if (res.status === 401) return new HttpError(401, "Session expired", "TOKEN_EXPIRED");
  if (res.status === 403) return new HttpError(403, "Access denied");
  return new HttpError(502, "Database read failed", "DB_READ_FAILED");
}

// قراءة وثيقة (بتوكن المستخدم) — تعيد null إن لم توجد
async function fsGetDoc(cfg, token, path, txId) {
  const q = txId ? `?transaction=${encodeURIComponent(txId)}` : "";
  const res = await fsCall(`${cfg.base}/${path}${q}`, token);
  if (res.status === 404) return null;
  if (!res.ok) throw readFailure(res, false);
  return parseFsDoc(await res.json());
}

// قراءة عدة وثائق بطلب واحد (بصلاحية حساب الخدمة)
async function adminBatchGet(cfg, paths) {
  const res = await adminCall(cfg, `${cfg.base}:batchGet`, {
    method: "POST",
    body: JSON.stringify({ documents: paths.map((p) => `${cfg.dbPath}/${p}`) })
  });
  if (!res.ok) throw readFailure(res, true);
  const rows = await res.json();
  const out = new Map(paths.map((p) => [p, null]));
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row.found?.name) {
      out.set(row.found.name.slice(cfg.dbPath.length + 1), parseFsDoc(row.found));
    }
  }
  return out;
}

async function adminGetDoc(cfg, path) {
  const map = await adminBatchGet(cfg, [path]);
  return map.get(path) || null;
}

// تحويل خطأ commit إلى خطأ مفهوم
function classifyCommitError(res, data, asAdmin) {
  const code = String(data?.error?.status || "");
  if (res.status === 409 && code === "ABORTED") return { retry: true };
  if (res.status === 409 && code === "ALREADY_EXISTS") {
    return { http: new HttpError(409, "Already exists", "ALREADY_EXISTS") };
  }
  if (res.status === 409 || res.status === 404 || code === "FAILED_PRECONDITION") {
    return { http: new HttpError(409, "The record changed, please try again", "CONFLICT") };
  }
  if (asAdmin && (res.status === 401 || res.status === 403)) {
    console.error("admin_write_denied:", res.status);
    return { http: new HttpError(503, "Service temporarily unavailable", "SERVICE_UNAVAILABLE") };
  }
  if (res.status === 401) return { http: new HttpError(401, "Session expired", "TOKEN_EXPIRED") };
  if (res.status === 403) return { http: new HttpError(403, "Not allowed by database rules", "RULES_DENIED") };
  if (res.status === 400) return { http: new HttpError(400, "Data rejected by database", "DB_REJECTED") };
  return { http: new HttpError(502, "Database write failed", "DB_WRITE_FAILED") };
}

// لا نعتبر الكتابة ناجحة إلا إذا أكد Firestore عدد النتائج
function confirmWrites(data, count) {
  if (!Array.isArray(data?.writeResults) || data.writeResults.length !== count) {
    throw new HttpError(502, "Database did not confirm the write", "DB_UNCONFIRMED");
  }
}

// كتابة دفعة ذرية (كلها أو لا شيء) بصلاحية حساب الخدمة
async function adminCommit(cfg, writes) {
  const res = await adminCall(cfg, `${cfg.base}:commit`, {
    method: "POST",
    body: JSON.stringify({ writes })
  });
  const data = await fsJson(res);
  if (!res.ok) {
    const c = classifyCommitError(res, data, true);
    throw c.http || new HttpError(409, "Conflict", "CONFLICT");
  }
  confirmWrites(data, writes.length);
  return data;
}

// تحديث حقول محددة في وثيقة موجودة (مع حقول وقت يضعها الخادم)
function buildUpdate(path, fields, timeFields = []) {
  return {
    update: { name: `${path.startsWith("projects/") ? "" : "__DB__/"}${path}`, fields },
    updateMask: { fieldPaths: Object.keys(fields) },
    updateTransforms: timeFields.map((f) => ({ fieldPath: f, setToServerValue: "REQUEST_TIME" })),
    currentDocument: { exists: true }
  };
}

// يضبط اسم الوثيقة الكامل داخل الكتابات قبل الإرسال
function finalizeWrites(cfg, writes) {
  return writes.map((w) => ({
    ...w,
    update: { ...w.update, name: w.update.name.replace(/^__DB__\//, `${cfg.dbPath}/`) }
  }));
}

/* ---------- المعاملات (Transactions) بتوكن المستخدم وتحت قواعد Firestore ---------- */

async function beginTx(cfg, idToken) {
  const res = await fsCall(`${cfg.base}:beginTransaction`, idToken, {
    method: "POST",
    body: JSON.stringify({ options: { readWrite: {} } })
  });
  if (!res.ok) throw readFailure(res, false);
  const data = await res.json();
  if (!data.transaction) throw new HttpError(502, "Database transaction failed", "DB_TX_FAILED");
  return data.transaction;
}

// إلغاء المعاملة حتى لا تبقى الوثائق محجوزة (نفشل بصمت لأنها تنتهي تلقائياً)
async function rollbackTx(cfg, idToken, txId) {
  try {
    await fsCall(`${cfg.base}:rollback`, idToken, {
      method: "POST",
      body: JSON.stringify({ transaction: txId })
    });
  } catch (_) { /* تجاهل */ }
}

async function runUserTx(cfg, auth, build) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const txId = await beginTx(cfg, auth.idToken);
    let commitAttempted = false;
    try {
      const read = (path) => fsGetDoc(cfg, auth.idToken, path, txId);
      const { writes, result } = await build(read);

      // لا كتابات (مثلاً إعادة إرسال لطلب مقبول سابقاً): ننهي دون كتابة
      if (!writes || writes.length === 0) return result;

      commitAttempted = true;
      const final = finalizeWrites(cfg, writes);
      const res = await fsCall(`${cfg.base}:commit`, auth.idToken, {
        method: "POST",
        body: JSON.stringify({ transaction: txId, writes: final })
      });
      const data = await fsJson(res);
      if (res.ok) {
        confirmWrites(data, final.length);
        return result;
      }
      const c = classifyCommitError(res, data, false);
      if (c.retry) {
        await sleep(40 * (attempt + 1));
        continue;
      }
      throw c.http;
    } finally {
      if (!commitAttempted) await rollbackTx(cfg, auth.idToken, txId);
    }
  }
  throw new HttpError(409, "The order is busy, please try again", "CONFLICT");
}

/* =====================================================================
   6) إنشاء الطلب — الأسعار من Firestore فقط
   ===================================================================== */

// ---- خيارات الإضافات والصلصات ----
// المصادر الموثوقة (بالترتيب): قوائم داخل وثيقة المنتج ثم إعداد المطعم ثم الإعداد العام في MENU_OPTIONS
let menuOptionsCache = { raw: undefined, value: null };
function getMenuOptions(env) {
  const raw = String(env.MENU_OPTIONS || "");
  if (menuOptionsCache.raw === raw) return menuOptionsCache.value;
  let value = null;
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (isPlainObject(parsed)) value = parsed;
    } catch (_) {
      console.error("menu_options_invalid_json");
    }
  }
  menuOptionsCache = { raw, value };
  return value;
}

function listToEntries(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const e of list) {
    if (typeof e === "string" && e.trim()) {
      out.push({ name: e.trim(), price: 0 });
    } else if (isPlainObject(e)) {
      const name = typeof e.name === "string" ? e.name : typeof e.label === "string" ? e.label : "";
      const price = toNum(e.price) ?? 0;
      if (name.trim() && price >= 0 && price <= MAX_OPTION_PRICE) {
        out.push({ name: name.trim(), price: round2(price) });
      }
    }
  }
  return out;
}

function catalogFor(group, product, restaurantId, env) {
  const map = new Map();
  const add = (list) => {
    for (const e of listToEntries(list)) {
      const key = e.name.toLowerCase();
      if (!map.has(key)) map.set(key, e);
    }
  };
  (group === "extras" ? ["extras"] : ["sauce", "sauces"]).forEach((k) => add(product[k]));
  const mo = getMenuOptions(env);
  if (mo) {
    add(mo.restaurants?.[restaurantId]?.[group]);
    add(mo.global?.[group]);
  }
  return map;
}

function readOptionList(input, label) {
  if (input === undefined || input === null) return [];
  const arr = Array.isArray(input) ? input : [input];
  if (arr.length > MAX_OPTIONS) throw new HttpError(400, `Too many ${label}`, "TOO_MANY_OPTIONS");
  return arr.map((opt) => {
    let name;
    let clientPrice = null;
    let wasObject = false;
    if (typeof opt === "string") {
      name = opt;
    } else if (isPlainObject(opt)) {
      name = opt.name;
      clientPrice = toNum(opt.price);
      wasObject = true;
    } else {
      throw new HttpError(400, `Invalid ${label} entry`, "INVALID_OPTION");
    }
    if (typeof name !== "string") throw new HttpError(400, `Invalid ${label} name`, "INVALID_OPTION");
    name = name.trim();
    if (!name || name.length > MAX_OPTION_NAME) throw new HttpError(400, `Invalid ${label} name`, "INVALID_OPTION");
    return { name, clientPrice, wasObject };
  });
}

function readWithoutList(input) {
  if (input === undefined || input === null) return [];
  const arr = Array.isArray(input) ? input : [input];
  if (arr.length > MAX_OPTIONS) throw new HttpError(400, "Too many removals", "TOO_MANY_OPTIONS");
  return arr.map((s) => {
    if (typeof s !== "string" || !s.trim() || s.length > MAX_OPTION_NAME) {
      throw new HttpError(400, "Invalid item note", "INVALID_OPTION");
    }
    return s.trim();
  });
}

// يحوّل خيارات العميل إلى خيارات بأسعار موثوقة (يتجاهل أي سعر أرسله العميل)
function resolveOptions(list, group, product, restaurantId, env, mode, flags) {
  if (!list.length) return [];
  const catalog = catalogFor(group, product, restaurantId, env);
  return list.map(({ name, clientPrice, wasObject }) => {
    const entry = catalog.get(name.toLowerCase());
    let price;
    let finalName;
    if (entry) {
      price = entry.price;
      finalName = entry.name;
    } else if (mode === "legacy_unverified") {
      // وضع انتقالي غير آمن يُفعَّل يدوياً فقط (انظر التقرير)
      price = clientPrice !== null && clientPrice >= 0 && clientPrice <= MAX_OPTION_PRICE ? round2(clientPrice) : 0;
      finalName = name;
      flags.unverified = true;
    } else {
      throw new HttpError(400, `Option "${name.slice(0, 40)}" is not available`, "OPTION_NOT_ALLOWED");
    }
    return wasObject || price > 0 ? { name: finalName, price } : finalName;
  });
}

const optionsSum = (opts) => opts.reduce((s, o) => s + (typeof o === "object" ? o.price : 0), 0);

// ---- العنوان ----
function sanitizeDelivery(d) {
  if (!isPlainObject(d)) throw new HttpError(400, "Delivery address is required", "INVALID_ADDRESS");
  const address = typeof d.address === "string" ? d.address.trim() : "";
  if (!address || address.length > 300) throw new HttpError(400, "Invalid delivery address", "INVALID_ADDRESS");

  const hasLat = d.latitude !== undefined && d.latitude !== null && d.latitude !== "";
  const hasLng = d.longitude !== undefined && d.longitude !== null && d.longitude !== "";
  if (hasLat !== hasLng) {
    throw new HttpError(400, "Both latitude and longitude are required together", "INVALID_COORDINATES");
  }

  let latitude = null;
  let longitude = null;
  if (hasLat) {
    latitude = toNum(d.latitude);
    longitude = toNum(d.longitude);
    if (
      latitude === null || longitude === null ||
      latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180 ||
      (latitude === 0 && longitude === 0)
    ) {
      throw new HttpError(400, "Invalid coordinates", "INVALID_COORDINATES");
    }
  }
  const small = (v) => (typeof v === "string" ? v.slice(0, 50) : "");
  return { address, latitude, longitude, building: small(d.building), floor: small(d.floor) };
}

// ---- الرسوم ----
function restaurantDeliveryFee(restaurant, env) {
  const flat = feeFromEnv(env.DELIVERY_FEE, 10);
  if (String(env.DELIVERY_FEE_MODE || "restaurant").toLowerCase() === "flat") return flat;

  if (restaurant.freeDelivery === true) return 0;
  const raw = restaurant.deliveryFee;
  if (typeof raw === "string" && raw.trim().toLowerCase() === "free") return 0;
  const n = toNum(raw);
  if (n !== null && n >= 0 && n <= MAX_FEE) return round2(n);
  return flat;
}

function restaurantIsClosed(r) {
  if (r.active === false) return true;
  const status = String(r.status || "").toLowerCase();
  if (["inactive", "disabled", "hidden", "deleted"].includes(status)) return true;
  if (r.isOpen === false || r.emergencyClosed === true) return true;
  const tempUntil = Date.parse(r.tempClosedUntil || "");
  return Number.isFinite(tempUntil) && tempUntil > Date.now();
}

function orderSummary(orderId, o, duplicate) {
  return {
    orderId,
    subtotal: Number(o.subtotal ?? o.pricing?.subtotal ?? 0),
    deliveryFee: Number(o.deliveryFee ?? o.pricing?.deliveryFee ?? 0),
    serviceFee: Number(o.serviceFee ?? o.pricing?.serviceFee ?? 0),
    total: Number(o.total ?? o.pricing?.total ?? 0),
    duplicate
  };
}

// يبحث عن طلب موجود لنفس المستخدم (إعادة الإرسال) ويرفض إن كان المعرّف يخص غيره
async function findOwnOrder(cfg, candidateIds, primaryId, uid) {
  const paths = candidateIds.map((id) => `orders/${id}`);
  const found = await adminBatchGet(cfg, paths);
  for (const id of candidateIds) {
    const doc = found.get(`orders/${id}`);
    if (!doc) continue;
    if (doc.uid === uid || doc.userId === uid) return { id, doc };
    if (id === primaryId) throw new HttpError(409, "Order already exists", "ORDER_EXISTS");
  }
  return null;
}

async function createOrder(cfg, request, auth, profile, body) {
  const env = cfg.env;

  // 1) حساب الخدمة مطلوب لهذه العملية (Fail Closed): نتأكد منه قبل أي عمل
  await requireAdminToken(env);

  // 2) التحقق من المدخلات
  const restaurantId = body.restaurantId;
  if (typeof restaurantId !== "string" || !SAFE_ID_RE.test(restaurantId)) {
    throw new HttpError(400, "Invalid restaurantId", "INVALID_RESTAURANT");
  }
  const rawItems = body.items;
  if (!Array.isArray(rawItems) || rawItems.length === 0) throw new HttpError(400, "Cart is empty", "EMPTY_CART");
  if (rawItems.length > MAX_ITEMS) throw new HttpError(400, "Too many items", "TOO_MANY_ITEMS");

  const delivery = sanitizeDelivery(body.delivery);
  const note = typeof body.note === "string" ? body.note.slice(0, MAX_NOTE) : "";

  const lines = rawItems.map((raw) => {
    if (!isPlainObject(raw)) throw new HttpError(400, "Invalid cart item", "INVALID_ITEM");
    if (typeof raw.id !== "string" || !SAFE_ID_RE.test(raw.id)) {
      throw new HttpError(400, "Invalid product id", "INVALID_ITEM");
    }
    const quantity = Number(raw.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QTY) {
      throw new HttpError(400, "Invalid quantity", "INVALID_QUANTITY");
    }
    return {
      id: raw.id,
      quantity,
      extras: readOptionList(raw.extras, "extras"),
      sauce: readOptionList(raw.sauce, "sauce"),
      without: readWithoutList(raw.without)
    };
  });

  // 3) معرّف الطلب وحماية التكرار (Idempotency)
  let primaryId;
  let candidateIds;
  const explicitId = body.orderId;
  const keyHeader = request.headers.get("Idempotency-Key");

  if (explicitId !== undefined && explicitId !== null && explicitId !== "") {
    if (typeof explicitId !== "string" || !ORDER_ID_RE.test(explicitId)) {
      throw new HttpError(400, "Invalid orderId", "INVALID_ORDER_ID");
    }
    primaryId = explicitId;
    candidateIds = [primaryId];
  } else if (keyHeader) {
    if (!IDEMPOTENCY_KEY_RE.test(keyHeader)) throw new HttpError(400, "Invalid Idempotency-Key", "INVALID_IDEMPOTENCY_KEY");
    primaryId = (await sha256Hex(`${auth.uid}|${keyHeader}`)).slice(0, 24);
    candidateIds = [primaryId];
  } else {
    // بدون معرّف من العميل: نشتق معرّفاً من محتوى الطلب + دقيقة زمنية، فتُرجع إعادة الإرسال السريعة الطلب نفسه
    const fingerprint = JSON.stringify({
      u: auth.uid, r: restaurantId,
      i: lines.map((l) => [l.id, l.quantity, l.extras.map((o) => o.name), l.sauce.map((o) => o.name), l.without]),
      a: delivery.address, la: delivery.latitude, lo: delivery.longitude, n: note
    });
    const bucket = Math.floor(Date.now() / 60000);
    primaryId = (await sha256Hex(`${fingerprint}|${bucket}`)).slice(0, 24);
    const previousId = (await sha256Hex(`${fingerprint}|${bucket - 1}`)).slice(0, 24);
    candidateIds = [primaryId, previousId];
  }

  const existing = await findOwnOrder(cfg, candidateIds, primaryId, auth.uid);
  if (existing) return { status: 200, ...orderSummary(existing.id, existing.doc, true) };

  // 4) المطعم والمنتجات من Firestore (مصدر الأسعار الوحيد)
  const restaurant = await adminGetDoc(cfg, `restaurants/${restaurantId}`);
  if (!restaurant) throw new HttpError(404, "Restaurant not found", "RESTAURANT_NOT_FOUND");
  if (restaurantIsClosed(restaurant)) throw new HttpError(409, "Restaurant is closed", "RESTAURANT_CLOSED");

  const uniqueIds = [...new Set(lines.map((l) => l.id))];
  const products = await adminBatchGet(cfg, uniqueIds.map((id) => `restaurants/${restaurantId}/menu/${id}`));

  const mode = String(env.OPTIONS_PRICING || "strict").toLowerCase() === "legacy_unverified"
    ? "legacy_unverified" : "strict";
  const flags = { unverified: false };

  let subtotal = 0;
  const items = lines.map((line) => {
    const product = products.get(`restaurants/${restaurantId}/menu/${line.id}`);
    if (!product) throw new HttpError(404, "Product not found", "PRODUCT_NOT_FOUND");
    if (product.available === false) {
      throw new HttpError(409, `Product ${String(product.name || line.id).slice(0, 60)} is unavailable`, "PRODUCT_UNAVAILABLE");
    }
    const basePrice = toNum(product.price);
    if (basePrice === null || basePrice <= 0) throw new HttpError(409, "Product has no valid price", "PRODUCT_PRICE_INVALID");

    const extras = resolveOptions(line.extras, "extras", product, restaurantId, env, mode, flags);
    const sauce = resolveOptions(line.sauce, "sauce", product, restaurantId, env, mode, flags);

    const unitPrice = round2(basePrice + optionsSum(extras) + optionsSum(sauce));
    subtotal += unitPrice * line.quantity;

    return {
      id: line.id,
      name: String(product.name || "منتج"),
      image: typeof product.image === "string" ? product.image : "",
      price: basePrice,
      quantity: line.quantity,
      available: true,
      restaurantId,
      restaurantName: String(restaurant.name || "Restaurant Blink"),
      restaurantLogo: String(restaurant.logo || restaurant.image || ""),
      extras,
      sauce,
      without: line.without
    };
  });

  // 5) الرسوم والإجمالي (الخصم 0: لا يوجد في الخادم أي خصم يرسله العميل)
  const deliveryFee = restaurantDeliveryFee(restaurant, env);
  const serviceFee = feeFromEnv(env.SERVICE_FEE, 2);
  subtotal = round2(subtotal);
  const discount = 0;
  const total = round2(subtotal + deliveryFee + serviceFee - discount);
  if (!(total > 0) || total > MAX_ORDER_TOTAL) throw new HttpError(400, "Order total is out of range", "INVALID_TOTAL");

  // 6) بناء الطلب بنفس بنية النسخة السابقة
  const loc = restaurant.location || restaurant.coordinates || null;
  const pickup = {
    name: String(restaurant.name || ""),
    address: String(restaurant.address || restaurant.city || loc?.address || ""),
    latitude: toNum(loc?.latitude ?? loc?.lat),
    longitude: toNum(loc?.longitude ?? loc?.lng ?? loc?.lon),
    phone: String(restaurant.phone || "")
  };
  const currency = "MAD";
  const pricing = {
    currency, subtotal, deliveryFee, serviceFee, discount, total,
    status: flags.unverified ? "server_validated_options_unverified" : "server_validated"
  };

  const order = {
    schemaVersion: 2,
    orderType: "restaurant",
    source: "customer_app",
    serviceType: "food",
    userId: auth.uid,
    uid: auth.uid,
    orderNumber: primaryId.slice(0, 8).toUpperCase(),
    restaurantId,
    restaurantName: String(restaurant.name || "Restaurant Blink"),
    restaurantLogo: String(restaurant.logo || restaurant.image || ""),
    restaurantLocation: restaurant.location || null,
    restaurantAddress: String(restaurant.address || ""),
    restaurantPhone: String(restaurant.phone || ""),
    pickup,
    delivery,
    address: delivery.address,
    customerName: profile.name || "Customer",
    customerPhone: profile.phone || "",
    items,
    itemCount: items.reduce((s, i) => s + i.quantity, 0),
    subtotal, deliveryFee, serviceFee, discount, total, currency,
    pricing,
    paymentMethod: "Cash",
    paymentStatus: "pending",
    status: "pending",
    confirmationStatus: "pending",
    dispatchStatus: "not_started",
    createdBy: { uid: auth.uid, role: "customer", source: "customer_app" },
    note
  };
  if (delivery.latitude !== null) {
    order.latitude = delivery.latitude;     // تقرؤه تطبيقات السائق والإدارة والتتبع
    order.longitude = delivery.longitude;
  }

  const fields = {};
  for (const [k, v] of Object.entries(order)) {
    if (v !== undefined) fields[k] = toFsValue(v);
  }

  // 7) الكتابة بصلاحية حساب الخدمة فقط، ولا بديل بصلاحية المستخدم
  const write = {
    update: { name: `${cfg.dbPath}/orders/${primaryId}`, fields },
    updateTransforms: ["createdAt", "updatedAt", "statusUpdatedAt"].map((f) => ({
      fieldPath: f, setToServerValue: "REQUEST_TIME"
    })),
    currentDocument: { exists: false }
  };

  try {
    await adminCommit(cfg, [write]);
  } catch (e) {
    if (e instanceof HttpError && e.code === "ALREADY_EXISTS") {
      // تسابق طلبين متطابقين: نعيد الطلب الذي سبق إن كان لنفس المستخدم
      const again = await findOwnOrder(cfg, [primaryId], primaryId, auth.uid);
      if (again) return { status: 200, ...orderSummary(again.id, again.doc, true) };
    }
    throw e;
  }

  return { status: 201, orderId: primaryId, subtotal, deliveryFee, serviceFee, total, duplicate: false };
}

/* =====================================================================
   7) قبول السائق وتحديث الحالات (State Machine)
   ===================================================================== */

const OK_ADMIN_STATUS = ["active", "warned", "pending_verification"];

function driverIsBlocked(driver) {
  const status = driver.adminStatus || "active";
  if (OK_ADMIN_STATUS.includes(status)) return false;
  if (status === "suspended_temp") {
    const until = Date.parse(driver.suspendedUntil || "");
    return !(Number.isFinite(until) && until < Date.now());
  }
  return true; // banned وأي حالة غير معروفة
}

// ---- جدول الانتقالات المسموحة ----
// السائق:  assigned -> picked_up -> (on_the_way) -> delivered
// الشريك:  تعليم الطلب جاهزاً (ready) فقط
// الزبون:  لا يغيّر الحالة إطلاقاً
const DRIVER_TRANSITIONS = {
  assigned: ["picked_up"],
  picked_up: ["on_the_way", "delivered"],
  on_the_way: ["delivered"]
};
const DRIVER_TIME_FIELD = { picked_up: "pickedUpAt", on_the_way: "onTheWayAt", delivered: "deliveredAt" };
const TERMINAL = ["delivered", "cancelled", "rejected"];

async function acceptOrder(cfg, auth, profile, orderId) {
  const driverId = profile.driverDocId;
  if (!driverId) throw new HttpError(403, "No driver profile linked", "NO_DRIVER_PROFILE");

  return runUserTx(cfg, auth, async (read) => {
    const driver = await read(`drivers/${driverId}`);
    if (!driver) throw new HttpError(403, "Driver profile not found", "NO_DRIVER_PROFILE");
    if (driverIsBlocked(driver)) throw new HttpError(403, "Driver account is suspended", "DRIVER_SUSPENDED");

    const order = await read(`orders/${orderId}`);
    if (!order) throw new HttpError(404, "Order not found", "ORDER_NOT_FOUND");

    // إعادة إرسال لطلب قبله هذا السائق فعلاً: نجاح دون كتابة جديدة
    if (order.driverId === driverId && driver.currentOrderId === orderId && !TERMINAL.includes(order.status)) {
      return { writes: [], result: { orderId, duplicate: true } };
    }

    if (driver.status !== "online") throw new HttpError(409, "Driver is not online", "DRIVER_NOT_ONLINE");
    if (driver.currentOrderId || driver.currentRequestId) {
      throw new HttpError(409, "Driver already has an active task", "DRIVER_BUSY");
    }
    if (order.status !== "searching_driver") throw new HttpError(409, "Order is no longer available", "ORDER_NOT_AVAILABLE");
    if (order.driverId) throw new HttpError(409, "Order already has a driver", "ORDER_TAKEN");
    if (order.offeredTo !== driverId) throw new HttpError(403, "This order is not offered to you", "NOT_OFFERED_TO_YOU");

    const expiry = Date.parse(order.offerExpiresAt || "");
    if (!Number.isFinite(expiry) || expiry <= Date.now()) throw new HttpError(410, "The offer has expired", "OFFER_EXPIRED");

    const orderWrite = buildUpdate(
      `orders/${orderId}`,
      {
        status: fsStr("assigned"),
        driverId: fsStr(driverId),
        driverName: fsStr(driver.name || profile.name || "سائق"),
        driverPhone: fsStr(driver.phone || ""),
        offeredTo: fsNull()
      },
      ["assignedAt", "updatedAt"]
    );
    const driverWrite = buildUpdate(
      `drivers/${driverId}`,
      { status: fsStr("online_busy"), currentOrderId: fsStr(orderId) },
      ["updatedAt"]
    );
    return { writes: [orderWrite, driverWrite], result: { orderId, duplicate: false } };
  });
}

async function updateStatusAsDriver(cfg, auth, profile, orderId, newStatus) {
  const driverId = profile.driverDocId;
  if (!driverId) throw new HttpError(403, "No driver profile linked", "NO_DRIVER_PROFILE");
  if (!DRIVER_TIME_FIELD[newStatus]) throw new HttpError(400, "Status not allowed for drivers", "STATUS_NOT_ALLOWED");

  return runUserTx(cfg, auth, async (read) => {
    const driver = await read(`drivers/${driverId}`);
    if (!driver) throw new HttpError(403, "Driver profile not found", "NO_DRIVER_PROFILE");
    if (driverIsBlocked(driver)) throw new HttpError(403, "Driver account is suspended", "DRIVER_SUSPENDED");

    const order = await read(`orders/${orderId}`);
    if (!order) throw new HttpError(404, "Order not found", "ORDER_NOT_FOUND");
    if (order.driverId !== driverId) throw new HttpError(403, "This order is not assigned to you", "NOT_YOUR_ORDER");

    // الطلب يجب أن يكون هو الطلب الحالي المسجّل على السائق
    if (driver.currentOrderId !== orderId) {
      throw new HttpError(409, "This is not your current order", "NOT_CURRENT_ORDER");
    }

    const allowed = DRIVER_TRANSITIONS[order.status] || [];
    if (!allowed.includes(newStatus)) {
      throw new HttpError(409, `Cannot change status from ${order.status} to ${newStatus}`, "INVALID_TRANSITION");
    }

    const writes = [
      buildUpdate(`orders/${orderId}`, { status: fsStr(newStatus) }, [DRIVER_TIME_FIELD[newStatus], "updatedAt"])
    ];
    if (newStatus === "delivered") {
      writes.push(
        buildUpdate(
          `drivers/${driverId}`,
          { currentOrderId: fsNull(), status: fsStr(driver.currentRequestId ? "online_busy" : "online") },
          ["updatedAt"]
        )
      );
    }
    return { writes, result: { orderId, status: newStatus } };
  });
}

async function updateStatusAsPartner(cfg, auth, profile, orderId, newStatus) {
  if (!profile.restaurantId) throw new HttpError(403, "No restaurant linked", "NO_RESTAURANT_PROFILE");
  if (newStatus !== "ready") throw new HttpError(403, "Partners can only mark orders as ready", "STATUS_NOT_ALLOWED");

  return runUserTx(cfg, auth, async (read) => {
    const order = await read(`orders/${orderId}`);
    if (!order) throw new HttpError(404, "Order not found", "ORDER_NOT_FOUND");
    if (order.restaurantId !== profile.restaurantId) {
      throw new HttpError(403, "This order belongs to another restaurant", "NOT_YOUR_RESTAURANT");
    }
    if (order.confirmationStatus !== "confirmed") throw new HttpError(409, "Order is not confirmed yet", "NOT_CONFIRMED");
    if (TERMINAL.includes(order.status)) throw new HttpError(409, "Order is already closed", "ORDER_CLOSED");
    if (order.foodReadyAt || order.readyAt || order.status === "ready") {
      throw new HttpError(409, "Order is already marked ready", "ALREADY_READY");
    }

    // نغيّر الحالة إلى ready فقط إن لم يكن هناك سائق أو عرض قائم (حتى لا نفسد assigned/searching_driver)
    const changeStatus = !order.driverId && ["confirmed", "preparing"].includes(order.status);
    const writes = [
      buildUpdate(
        `orders/${orderId}`,
        { status: fsStr(changeStatus ? "ready" : order.status) },
        ["foodReadyAt", "readyAt", "updatedAt"]
      )
    ];
    return { writes, result: { orderId, status: changeStatus ? "ready" : order.status } };
  });
}

/* =====================================================================
   8) نقاط الولاء — عند التسليم فقط، مرة واحدة، ذرياً
   ===================================================================== */

// نقطة لكل 10 دراهم (تقريب لأسفل كما في النسخة السابقة)
const pointsFor = (total) => Math.floor(total / 10);

async function markPointsStatus(cfg, orderId, status, errorCode) {
  try {
    const fields = { pointsStatus: fsStr(status) };
    if (errorCode) fields.pointsError = fsStr(errorCode);
    await adminCommit(cfg, finalizeWrites(cfg, [buildUpdate(`orders/${orderId}`, fields, ["updatedAt"])]));
  } catch (e) {
    console.error("points_status_write_failed:", orderId.slice(0, 6));
  }
}

// تعيد: awarded | already_awarded | not_eligible | failed  (ولا ترمي خطأ أبداً)
async function awardDeliveredPoints(cfg, orderId) {
  try {
    const order = await adminGetDoc(cfg, `orders/${orderId}`);
    if (!order) return { result: "not_eligible", reason: "order_not_found" };
    if (order.status !== "delivered") return { result: "not_eligible", reason: "not_delivered" };

    const uid = typeof order.uid === "string" ? order.uid : order.userId;
    const total = toNum(order.total ?? order.pricing?.total);
    if (typeof uid !== "string" || !uid || total === null || total <= 0) {
      return { result: "not_eligible", reason: "invalid_order" };
    }
    const points = pointsFor(total);
    if (points <= 0) return { result: "not_eligible", reason: "no_points" };

    const writes = [
      {
        update: {
          name: `${cfg.dbPath}/pointTransactions/${orderId}_points`,
          fields: {
            userId: fsStr(uid),
            orderId: fsStr(orderId),
            title: fsStr(`طلب رقم #${orderId.slice(0, 6).toUpperCase()}`),
            amount: { integerValue: String(points) }
          }
        },
        updateTransforms: [{ fieldPath: "createdAt", setToServerValue: "REQUEST_TIME" }],
        currentDocument: { exists: false }      // يمنع منح النقاط مرتين
      },
      {
        update: { name: `${cfg.dbPath}/users/${uid}`, fields: {} },
        updateMask: { fieldPaths: [] },
        updateTransforms: [{ fieldPath: "points", increment: { integerValue: String(points) } }],
        currentDocument: { exists: true }
      },
      ...finalizeWrites(cfg, [
        buildUpdate(`orders/${orderId}`, { pointsStatus: fsStr("awarded") }, ["updatedAt"])
      ])
    ];

    try {
      await adminCommit(cfg, writes);
      return { result: "awarded", points };
    } catch (e) {
      if (e instanceof HttpError && e.code === "ALREADY_EXISTS") {
        await markPointsStatus(cfg, orderId, "awarded");
        return { result: "already_awarded", points };
      }
      throw e;
    }
  } catch (e) {
    const code = e instanceof HttpError ? e.code : "UNKNOWN";
    console.error("points_award_failed:", orderId.slice(0, 6), code);
    await markPointsStatus(cfg, orderId, "failed", code);
    return { result: "failed", reason: code };
  }
}

/* =====================================================================
   9) نقاط الاتصال (Endpoints) و /health
   ===================================================================== */

// تعليم الطلب بعد بيانات المصادقة: المصادقة + الدور + تحديد المعدل
async function authorize(rc, roles) {
  const auth = await verifyAuth(rc.request, rc.cfg);
  const profile = requireRole(await loadProfile(rc.cfg, auth), roles);
  await rateLimit(rc.env, `${auth.uid}:${rc.path}`);
  return { auth, profile };
}

function validOrderIdField(body) {
  const id = body.orderId;
  if (typeof id !== "string" || !ORDER_ID_RE.test(id)) throw new HttpError(400, "Invalid orderId", "INVALID_ORDER_ID");
  return id;
}

const ROUTES = {
  "/api/auth/verify": {
    methods: ["GET", "POST"],
    async handler(rc) {
      const auth = await verifyAuth(rc.request, rc.cfg);
      return { body: { success: true, uid: auth.uid } };
    }
  },

  "/api/user/me": {
    methods: ["GET", "POST"],
    async handler(rc) {
      const auth = await verifyAuth(rc.request, rc.cfg);
      const profile = await loadProfile(rc.cfg, auth);
      if (!profile) throw new HttpError(404, "User not found", "PROFILE_NOT_FOUND");
      return {
        body: {
          success: true,
          role: profile.role,
          driverDocId: profile.driverDocId,
          restaurantId: profile.restaurantId,
          name: profile.name
        }
      };
    }
  },

"/api/orders/create": {
  methods: ["POST"],
  async handler(rc) {
    const { auth, profile } = await authorize(rc, ["customer"]);
    const body = await readJsonBody(rc.request);
    const { status, ...result } = await createOrder(rc.cfg, rc.request, auth, profile, body);
    
    // 🔔 إشعار الشريك بالطلب الجديد (لا يؤثر على نجاح الطلب)
    if (!result.duplicate && result.orderId) {
      rc.ctx.waitUntil(
        notifyOrderCreated(rc.cfg, result.orderId).catch(e =>
          console.warn("notify_order_created_failed:", String(e?.message || e).slice(0, 60))
        )
      );
    }
    
    return { status, body: { success: true, ...result } };
  }
},
"/api/test-push": {
    methods: ["POST"],
    async handler(rc) {
      const { auth } = await authorize(rc, ["customer", "driver", "partner", "admin"]);
      
      const result = await notifyUser(rc.cfg, auth.uid, {
        title: "🔔 إشعار تجريبي",
        body: "مبروك! نظام الإشعارات يعمل بنجاح على الآيفون.",
        deepLink: "/driver.html",
        eventType: "test",
        messageId: "test_" + Date.now(),
        requireInteraction: true
      });

      return { body: { success: true, ...result } };
    }
  },

  "/api/notify": {
    methods: ["POST"],
    async handler(rc) {
      const { auth, profile } = await authorize(rc, ["customer", "driver", "partner", "admin"]);
      const body = await readJsonBody(rc.request);
      const result = await processNotifyRequest(rc.cfg, auth, profile, body);
      return { body: { success: true, ...result } };
    }
  },

  "/api/driver/accept-order": {
    methods: ["POST"],
    async handler(rc) {
      const { auth, profile } = await authorize(rc, ["driver"]);
      const body = await readJsonBody(rc.request);
      const orderId = validOrderIdField(body);
      const result = await acceptOrder(rc.cfg, auth, profile, orderId);
      return { body: { success: true, message: "Order accepted", orderId: result.orderId } };
    }
  },

  "/api/orders/update-status": {
    methods: ["POST"],
    async handler(rc) {
      const { auth, profile } = await authorize(rc, ["driver", "partner"]);
      const body = await readJsonBody(rc.request);
      const orderId = validOrderIdField(body);
      const newStatus = body.newStatus;
      if (typeof newStatus !== "string" || newStatus.length > 30) {
        throw new HttpError(400, "Invalid newStatus", "INVALID_STATUS");
      }

      const result = profile.role === "driver"
        ? await updateStatusAsDriver(rc.cfg, auth, profile, orderId, newStatus)
        : await updateStatusAsPartner(rc.cfg, auth, profile, orderId, newStatus);

      const out = { success: true, message: "Status updated", orderId: result.orderId, status: result.status };

      // عند التسليم: نمنح النقاط. فشلها لا يفسد التسليم، ويُسجَّل في الطلب للمعالجة لاحقاً
      if (profile.role === "driver" && result.status === "delivered") {
        const points = await awardDeliveredPoints(rc.cfg, orderId);
        out.points = points.result;
      }
      return { body: out };
    }
  },

  // إعادة محاولة منح النقاط (آمنة التكرار): للزبون صاحب الطلب أو للمدير
  "/api/orders/retry-points": {
    methods: ["POST"],
    async handler(rc) {
      const { auth, profile } = await authorize(rc, ["customer", "admin"]);
      const body = await readJsonBody(rc.request);
      const orderId = validOrderIdField(body);

      const order = await adminGetDoc(rc.cfg, `orders/${orderId}`);
      if (!order) throw new HttpError(404, "Order not found", "ORDER_NOT_FOUND");
      if (profile.role !== "admin" && order.uid !== auth.uid && order.userId !== auth.uid) {
        throw new HttpError(403, "This order does not belong to you", "NOT_YOUR_ORDER");
      }
      if (order.status !== "delivered") {
        throw new HttpError(409, "Points are only awarded for delivered orders", "NOT_ELIGIBLE");
      }
      const outcome = await awardDeliveredPoints(rc.cfg, orderId);
      if (outcome.result === "failed") throw new HttpError(503, "Points could not be awarded now", "SERVICE_UNAVAILABLE");
      return { body: { success: true, points: outcome.result, amount: outcome.points ?? 0 } };
    }
  },

  // فحص صلاحية المدير فقط (لا توجد عمليات إدارة في هذه النسخة)
  "/api/admin/ping": {
    methods: ["GET"],
    async handler(rc) {
      const { auth } = await authorize(rc, ["admin"]);
      return { body: { success: true, message: "Admin verified", uid: auth.uid } };
    }
  }
};

// ---- /health ----
async function handleHealth(rc) {
  const { cfg, env, url } = rc;
  const out = {
    success: true,
    service: "Blink Backend",
    version: VERSION,
    status: "operational",
    timestamp: new Date().toISOString()
  };
  if (url.searchParams.get("check") !== "1") return out;

  const checks = {};
  checks.firebaseConfig = cfg.projectId && cfg.apiKey ? "ready" : "not_configured";

  // خدمة المصادقة (نرسل توكناً مزيفاً عمداً: المتوقع رد INVALID_ID_TOKEN)
  if (cfg.apiKey) {
    try {
      const r = await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(cfg.apiKey)}`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: "health-check" }) }
      );
      const d = await r.json().catch(() => ({}));
      checks.authService = String(d?.error?.message || "").includes("INVALID_ID_TOKEN") ? "ready" : "failed";
    } catch (_) {
      checks.authService = "failed";
    }
  } else {
    checks.authService = "not_configured";
  }

  // حساب الخدمة + Firestore
  if (!env.FIREBASE_SERVICE_ACCOUNT) {
    checks.serviceAccount = "not_configured";
    checks.firestore = "not_configured";
  } else {
    try {
      const token = await getAdminToken(env);
      checks.serviceAccount = "ready";
      const probe = await fsCall(`${cfg.base}/restaurants?pageSize=1`, token);
      if (probe.ok) {
        checks.firestore = "ready";
      } else {
        checks.firestore = "failed";
        out.firestoreError = `firestore_http_${probe.status}`;
      }
    } catch (e) {
      checks.serviceAccount = "failed";
      checks.firestore = "failed";
      out.adminError = String(e?.message || "unknown").slice(0, 40);
    }
  }

  out.checks = checks;
  out.adminWriter =
    checks.serviceAccount === "ready" && checks.firestore === "ready" ? "ready"
      : checks.serviceAccount === "not_configured" ? "not_configured" : "failed";
  if (Object.values(checks).some((v) => v === "failed")) out.status = "degraded";
  return out;
}

/* ---------- نقطة الدخول ---------- */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // CORS: مصادر معتمدة فقط، بدون *
    const origin = request.headers.get("Origin");
    const originAllowed = !origin || getAllowedOrigins(env).includes(origin);

    const headers = {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, Idempotency-Key",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin"
    };
    if (origin && originAllowed) headers["Access-Control-Allow-Origin"] = origin;

    const reply = (data, status = 200, extra = {}) =>
      Response.json(data, { status, headers: { ...headers, ...extra } });
    const fail = (err) =>
      reply({ success: false, error: err.message, code: err.code }, err.status,
        err.status === 405 && err.allow ? { Allow: err.allow } : {});

    if (request.method === "OPTIONS") {
      return new Response(null, { status: originAllowed ? 204 : 403, headers });
    }
    if (!originAllowed) return fail(new HttpError(403, "Origin not allowed", "ORIGIN_NOT_ALLOWED"));

    try {
      const cfg = getConfig(env);
      const rc = { request, env, ctx, cfg, url, path: url.pathname };

      if (url.pathname === "/health") {
        if (request.method !== "GET") {
          const e = new HttpError(405, "Method not allowed");
          e.allow = "GET";
          throw e;
        }
        return reply(await handleHealth(rc));
      }

      const route = ROUTES[url.pathname];
      if (!route) throw new HttpError(404, "Endpoint not found", "ENDPOINT_NOT_FOUND");

      if (!route.methods.includes(request.method)) {
        const e = new HttpError(405, "Method not allowed");
        e.allow = route.methods.join(", ");
        throw e;
      }
      if (!cfg.projectId || !cfg.apiKey) throw new HttpError(500, "Server not configured", "SERVER_NOT_CONFIGURED");

      const result = await route.handler(rc);
      return reply(result.body, result.status || 200);
    } catch (err) {
      if (err instanceof HttpError) return fail(err);
      console.error("unhandled_error:", String(err?.message || err).slice(0, 80));
      return fail(new HttpError(500, "Internal server error"));
    }
  }
};