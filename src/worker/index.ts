/* KuchuPuchu v3 — WhatsApp-style messenger backend.
 * Locked designs: see ARCHITECTURE-v3.md. Voice/video calls are separate flows.
 * Push: FCM data messages (Messenger mode — no foreground service needed).
 * Files: R2 bucket `kp-media` (worker-mediated upload/download).
 */

import {
  BIO_MAX_LENGTH,
  DOC_MAX_BYTES,
  IMAGE_MAX_BYTES,
  SINGLE_UPLOAD_MAX_BYTES,
  UPLOAD_PART_BYTES,
  VIDEO_MAX_BYTES,
  VOICE_MAX_BYTES,
  mediaLimitFor,
  LOGIN_REQUEST_TTL_MS,
  MESSAGE_MAX_LENGTH,
  ONLINE_WINDOW_MS,
  PENDING_SIGNUP_TTL_MS,
  RECOVERY_REQUEST_TTL_MS,
  SESSION_TTL_MS,
} from "../shared/constants.js";
import { completeAiText } from "./aiText.js";

// Durable Object classes this worker exports (see wrangler.toml bindings).
// Re-exported here because src/worker/index.ts is the upload entrypoint.
export { ChatRoom } from "./durable-objects/ChatRoom.js";
export { CallSignal } from "./durable-objects/CallSignal.js";
export { ClassroomSignal } from "./durable-objects/ClassroomSignal.js";

export type Env = {
  DB: D1Database;
  MEDIA?: R2Bucket;
  FCM_CONFIG?: string;
  FCM_CREDENTIALS?: string;
  /** Web Push (slice H): the VAPID P-256 private key as unpadded base64url
   *  PKCS8. Unset ⇒ the whole browser-doorbell pipeline answers "not
   *  configured" (503 on subscribe, `supported:false` on read, zero fan-out) —
   *  fail-closed exactly like the google-login gate above. The public key is
   *  DERIVED from this at runtime, so the pair can never disagree. */
  VAPID_PRIVATE_KEY?: string;
  /** Contact URI for the VAPID JWT `sub` claim (RFC 8292 wants mailto: or
   *  https:). Defaults to the project push address when unset. */
  VAPID_SUBJECT?: string;
  /** Socket tickets (plan §7.2): 32 random bytes, base64. Signs the
   *  60-second, single-use tickets browsers present to `/ws/*` INSTEAD of
   *  putting the long-lived session token in a URL. Unset ⇒ the ticket route
   *  answers 503 and sockets fall back to the legacy query-token path —
   *  fail-closed, never fail-open. */
  WS_TICKET_KEY?: string;
  /** VintoxBd website bridge (plan §13.2/§13.15, phase R2): 32 random bytes,
   *  base64url, shared with Laravel. Laravel signs a short-lived assertion
   *  (sub = its own user id, handle, exp) with this key; the core verifies it
   *  and provisions/returns the VX-origin account. Unset => the exchange route
   *  answers 503 and no VX-origin account can exist — fail-closed, like the
   *  VAPID and Google gates. */
  LARAVEL_BRIDGE_KEY?: string;
  /** Private Laravel origin for the R7 classroom entitlement bridge. Only
   * server-to-server requests are made; unset means classroom routes fail
   * closed. Example: https://www.vintoxbd.com */
  LARAVEL_CLASSROOM_ORIGIN?: string;
  /** VintoxBd student panel (phase R3, plan §13.3/§13.15): comma-separated
   *  origins allowed to EMBED the web shell in an iframe and hand it a session
   *  over postMessage — e.g. "https://vintoxbd.online,http://localhost:8000".
   *  Unset => the shell stays un-frameable (CSP `frame-ancestors 'self'`) and
   *  the handoff route answers {enabled:false}: fail-closed, exactly like the
   *  other gates. Never a wildcard. */
  PANEL_ORIGINS?: string;
  /** Legacy KuchuPuchu API origin, read-only (phase R2, plan §13.13).
   *  The Android app is KuchuPuchu and holds a KuchuPuchu session; this is the
   *  only oracle that can say WHICH legacy account a presented session token
   *  belongs to. The core reads `GET {origin}/api/me` and never writes there —
   *  it is a migration-era bridge, removed once the app talks to the core
   *  directly. Unset => POST /api/auth/app/exchange answers 503 and no app
   *  account can be provisioned — fail-closed, like the other gates. */
  KP_LEGACY_ORIGIN?: string;
  /**
   * Staged two-account cutover: when set on the legacy KP Worker, every HTTP
   * and WebSocket request is forwarded to the Vintox-owned authoritative core.
   * The KP Worker remains a distinct edge project/account and keeps its stable
   * public origin, while both KP and VX clients read and write one realm-aware
   * message history. Unset on the authoritative core and during rehearsal.
   */
  FEDERATED_CORE_ORIGIN?: string;
  /** Opt-in shared call authority; leaves KP relay and other routing unchanged. */
  FEDERATED_CALLS?: string;
  /**
   * Final-cutover write fence. Set only for the short snapshot/import window;
   * reads remain available while every mutating HTTP request and cron write is
   * refused with 503. Stored as a Worker secret so it can be toggled without
   * changing tracked deployment configuration.
   */
  MIGRATION_READ_ONLY?: string;
  /** Signed, private FCM relay during/after the two-account cutover. The VX
   * authority asks the frozen KP edge to use its existing non-exportable FCM
   * secret for KP-origin device tokens; no message history is read or written. */
  FEDERATION_PUSH_KEY?: string;
  /** Shared secret for /api/internal/link-otp/*: the website's core finds a KuchuPuchu account and has its 4-digit link code put into that account's chat here. Unset => 503. */
  KP_LINK_SERVICE_KEY?: string;
  KP_PUSH_ORIGIN?: string;
  /** Optional self-hosted/purchased TURN for reliable calls on strict NATs.
   *  Comma-separated URLs, e.g. "turn:turn.example.com:3478,turns:turn.example.com:5349". */
  TURN_URLS?: string;
  TURN_USERNAME?: string;
  TURN_CREDENTIAL?: string;
  /** Cloudflare Realtime TURN (ex-"Calls"): key id + an API token holding
   *  Realtime Edit; /api/config/ice mints + caches short-lived credentials. */
  TURN_KEY_ID?: string;
  /** Shared key for GET /api/debug/errors (worker-side crash log). */
  DEBUG_KEY?: string;
  /** Base URL the hourly cron probes to measure §52's "backend latency" (see
   * probeBackendLatency). Config, not a secret, and deliberately not hardcoded: a
   * preview/alternative origin probes its own health endpoint instead. */
  SELF_ORIGIN?: string;
  TURN_API_TOKEN?: string;
  /**
   * The deployment that OWNS the sessions this deployment serves.
   *
   * A mirror deployment runs the same code against its own database, so a
   * client signed in to the authority has no session row here. When this is
   * set, a relay-only route may verify the bearer against the authority
   * instead of refusing it. It is a deployment-time constant: never taken
   * from a request, so the worker can only ever talk to the host the
   * operator named.
   */
  SESSION_AUTHORITY_URL?: string;
  /** Realtime fan-out Durable Objects (Steps 2-3). Optional on purpose: the
   *  test harness and any deploy without the bindings keep the plain REST
   *  path — every broadcast call guards on presence and no-ops without it. */
  CHAT_ROOM?: DurableObjectNamespace;
  CALL_SIGNAL?: DurableObjectNamespace;
  CLASSROOM_SIGNAL?: DurableObjectNamespace;
  /** Phone-auth Google binding: the OAuth 2.0 Web Client ID from the Firebase
   *  console (Authentication → Sign-in method → Google). The Android client
   *  gets it from /api/config/firebase and Credential Manager mints ID tokens
   *  with `aud` = this value; the worker rejects any token whose `aud` differs.
   *  Unset ⇒ google/bind and recovery answer 503 — fail-closed on purpose: a
   *  misconfigured deploy must break login loudly, never silently skip the
   *  audience check. */
  GOOGLE_WEB_CLIENT_ID?: string;
  /** Dedicated private HMAC key for six-digit login-code verifiers. */
  LOGIN_OTP_HMAC_SECRET?: string;
  /** Gemini API key — powers all KuchuPuchu AI chat, vision, voice, and image turns. */
  GEMINI_API_KEY?: string;
  /** Which live script answers right now ("edge" / "core" via each deploy's
   *  toml [vars]) — the AI dead-line fingerprint names its process (round 124). */
  KP_SELF?: string;
  /** Workers AI binding ([ai] in wrangler.toml). Owner round 120 (2026-10-21,
   *  "ai bot... tar reply ami pascchi, but... massage ja dibo... ekta hint
   *  shob somoy"): the account's GEMINI_API_KEY secret had never been
   *  provisioned, so EVERY text turn fell back to the canned greeting. When
   *  no Gemini key exists, the text brain falls back to the account-owned
   *  free-tier Workers AI models (chat/answers); vision, voice and image
   *  turns stay Gemini-only. */
  AI?: Ai;
  /** Slice J cutover: the Workers Assets binding for the built React PWA
   *  (web/dist). Present in the production config ([assets] binding =
   *  "ASSETS"); absent in binding-free preview uploads, where the worker is
   *  never asked for asset paths anyway (run_worker_first stays api/ws). */
  ASSETS?: Fetcher;
};

type Json = Record<string, unknown>;

/* ---------------- helpers ---------------- */

class ApiError extends Error {
  status: number;
  code: string;
  /** Set for the responses a client should back off for (429/503). */
  retryAfter?: string;
  constructor(status: number, message: string, code = "CLOUD", retryAfter?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

function json(data: unknown, status = 200, extra?: Record<string, string>) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "Authorization, Content-Type",
      "access-control-allow-methods": "GET,POST,PATCH,DELETE,OPTIONS",
      ...extra,
    },
  });
}

function fail(status: number, message: string, code?: string, retryAfter?: string): never {
  throw new ApiError(status, message, code, retryAfter);
}

const nowIso = () => new Date().toISOString();
const id = () => crypto.randomUUID();
/**
 * Phase R9: every real account's QR share/login code — 16 random bytes as
 * lowercase hex, the same shape the one-time backfill migration used
 * (`lower(hex(randomblob(16)))`), so the `by-qr` route's regex and the unique
 * index both already agree with it. Called once at account creation and
 * again on an explicit reset; a row must never sit at NULL in between, or its
 * QR screen (every profile has one) has nothing to draw.
 */
const freshQrCode = () =>
  [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
const pairId = (a: string, b: string) => (a < b ? `c_${a}_${b}` : `c_${b}_${a}`);
/** Anti-phantom grace: a RINGING call younger than this never reached the
 *  callee's screen (hidden from /active, the push waits it out), so a caller
 *  who hangs up inside it did not leave a missed call behind. */
const PHANTOM_RING_MS = 1_600;
/** Android channel for missed-call cards (KpNotify.MISSED_CHANNEL). v2:
 *  v1 was born ringing on devices and channel sounds freeze forever. */
const MISSED_CALL_CHANNEL = "kp_missed_v2";
/**
 * Owner round 32 (item 26): notification tag shared by a call's ring card and
 * its missed-call card. Android keys a notification by (tag, id) and the FCM
 * SDK posts every payload card under id 0, so the missed-call card REPLACES the
 * "X is calling" card of the same call instead of stacking under it — the
 * retraction happens in the OS, with no process of ours involved. The app
 * cancels the same tag (KpNotify.cancelSystemCallCards) when it takes over.
 */
const callTag = (callId: string) => `kp_call_${callId}`;

function bytesToHex(bytes: Uint8Array) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(value: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return bytesToHex(new Uint8Array(hash));
}

// Password hashing (PBKDF2) was removed together with the email/password auth
// system: phone auth has no password to store or verify. The `password_hash`
// column stays in the database for the legacy rows that still carry one; no
// route reads it anymore.

/** Length-independent, branch-free comparison — avoids leaking hash bytes by timing. */
function timingSafeEqualHex(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* ---------------- phone auth (OTP-less) ----------------
 *
 * Replaces the old email/password system. See PHONE_AUTH_PLAN.md for the
 * full mapping of PHONE_AUTH_COMPLETE_SPEC.md onto this repo. In short:
 *
 *  - The client normalizes to E.164 and checks the number against the ones
 *    the active SIMs expose (SubscriptionManager/TelephonyManager), then
 *    reports MATCH / MISMATCH / UNAVAILABLE / NO_SIM / PERMISSION_DENIED.
 *  - MISMATCH (a real, exposed, different number) is always blocked.
 *  - UNAVAILABLE / NO_SIM / PERMISSION_DENIED are allowed through as
 *    DEVICE_ONLY attestation — a deliberate product decision: most BD
 *    carriers never expose the SIM number, so a strict block would lock out
 *    the majority of real users. The new-device approval flow (old device
 *    must Accept) and the MISMATCH block are what keep this safe.
 *  - One account = one ACTIVE device; transfers are atomic D1 batches.
 *  - Every account binds a Google identity (server-verified ID token) for
 *    lost-device recovery; one Google subject maps to one account.
 */

/** Placeholder domain for phone-only accounts. The `users.email` column is
 *  NOT NULL UNIQUE from the legacy schema, so phone signups park a synthetic
 *  address there. It is never exposed to clients (see userSelf) and is
 *  rewritten on phone change to keep the UNIQUE constraint consistent. */
const PHONE_EMAIL_SUFFIX = "@phone.kuchupuchu.invalid";
const phoneEmail = (e164: string) => `${e164}${PHONE_EMAIL_SUFFIX}`;

/**
 * E.164 normalization, BD-first. Accepts 01XXXXXXXXX / 8801XXXXXXXXX /
 * +8801XXXXXXXXX (and generic international numbers with a leading +).
 * The client normalizes too (PhoneVerifier.kt) — both sides MUST agree,
 * and the server can never trust a client claim of "already normalized".
 */
function normalizePhone(raw: unknown): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) fail(400, "Enter your phone number.");
  const digits = trimmed.replace(/[\s\-().]/g, "").replace(/[^0-9+]/g, "");
  const hasPlus = digits.startsWith("+");
  let d = digits.replace(/\+/g, "");
  if (!d) fail(400, "Enter your phone number.");
  if (!hasPlus) {
    // Local form: default region BD. 8801… → 01…, then require a BD mobile.
    if (d.startsWith("880")) d = d.slice(3);
    if (!d.startsWith("0")) d = `0${d}`;
    if (!/^01[3-9]\d{8}$/.test(d))
      fail(400, "Enter a valid Bangladeshi mobile number, e.g. 01712345678.");
    return `+880${d.slice(1)}`;
  }
  if (d.startsWith("880")) {
    if (!/^8801[3-9]\d{8}$/.test(d))
      fail(400, "Enter a valid Bangladeshi mobile number, e.g. +8801712345678.");
    return `+${d}`;
  }
  if (!/^\d{8,15}$/.test(d))
    fail(400, "Enter a valid phone number with the country code, e.g. +8801712345678.");
  return `+${d}`;
}

/** The SIM results the client may report. Anything else is a bad request. */
const SIM_RESULTS = ["MATCH", "MISMATCH", "UNAVAILABLE", "NO_SIM", "PERMISSION_DENIED"] as const;
type SimResult = (typeof SIM_RESULTS)[number];

function parseSimResult(raw: unknown): SimResult {
  const v = String(raw ?? "")
    .trim()
    .toUpperCase();
  if (!(SIM_RESULTS as readonly string[]).includes(v)) fail(400, "Bad phone verification result.");
  return v as SimResult;
}

function parseDeviceId(raw: unknown): string {
  const v = String(raw ?? "")
    .trim()
    .slice(0, 64);
  if (!v) fail(400, "Missing device id.");
  return v;
}

type AuthPlatform = "ANDROID" | "WEB";

/** Old Web v1 device IDs are namespaced `web-…`; older Android clients send a UUID. */
function parseAuthPlatform(raw: unknown, deviceId: string): AuthPlatform {
  const value = String(raw ?? "")
    .trim()
    .toUpperCase();
  const inferred: AuthPlatform = deviceId.startsWith("web-") ? "WEB" : "ANDROID";
  if (!value) return inferred;
  if (value !== "ANDROID" && value !== "WEB")
    fail(400, "Unsupported device platform.", "BAD_PLATFORM");
  if ((value === "WEB") !== deviceId.startsWith("web-"))
    fail(400, "Device id does not match its platform.", "BAD_PLATFORM");
  return value;
}

/** Secure six-digit login code. Rejection sampling avoids modulo bias. */
function createLoginOtp(): string {
  const limit = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000;
  const word = new Uint32Array(1);
  let value = 0;
  do {
    crypto.getRandomValues(word);
    value = word[0] ?? 0;
  } while (value >= limit);
  return String(value % 1_000_000).padStart(6, "0");
}

function constantTimeTextEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function loginOtpSecret(env: Env): string | null {
  const secret = String(env.LOGIN_OTP_HMAC_SECRET || "").trim();
  return secret.length >= 32 ? secret : null;
}

async function loginOtpVerifier(secret: string, requestId: string, otp: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${requestId}:${otp}`),
  );
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

/**
 * Server-side Google ID token verification without any service account key:
 * Google's tokeninfo endpoint validates the signature, and THIS function owns
 * the trust decisions — audience, issuer, expiry. Credential Manager mints the
 * token with `aud` = the Web Client ID, so a token minted for any OTHER app
 * fails the aud check. When GOOGLE_WEB_CLIENT_ID is unset the whole route is
 * 503 — fail closed, never "verify without an audience".
 */
async function verifyGoogleIdToken(env: Env, rawToken: unknown) {
  if (!env.GOOGLE_WEB_CLIENT_ID)
    fail(503, "Google sign-in is not configured on the server.", "GOOGLE_NOT_CONFIGURED");
  const token = String(rawToken ?? "").trim();
  if (!token || token.length > 4096)
    fail(401, "Google sign-in failed. Please try again.", "GOOGLE_TOKEN_INVALID");
  let info: Record<string, unknown> | null = null;
  try {
    const res = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(token)}`,
    );
    if (res.status === 200) info = (await res.json()) as Record<string, unknown>;
  } catch {
    /* network trouble is indistinguishable from a bad token here — reject */
  }
  if (!info) fail(401, "Google sign-in failed. Please try again.", "GOOGLE_TOKEN_INVALID");
  const aud = String(info.aud ?? "");
  const iss = String(info.iss ?? "");
  const sub = String(info.sub ?? "");
  const exp = Number(info.exp ?? 0);
  if (aud !== env.GOOGLE_WEB_CLIENT_ID)
    fail(401, "Google sign-in failed. Please try again.", "GOOGLE_TOKEN_INVALID");
  if (iss !== "accounts.google.com" && iss !== "https://accounts.google.com")
    fail(401, "Google sign-in failed. Please try again.", "GOOGLE_TOKEN_INVALID");
  if (!sub || exp * 1000 < Date.now() - 60_000)
    fail(401, "Google sign-in failed. Please try again.", "GOOGLE_TOKEN_INVALID");
  const email = String(info.email ?? "");
  const verified = info.email_verified === true || info.email_verified === "true";
  return { sub, email: verified ? email : "" };
}

/** Where a request comes from (Cloudflare edge: IP + geo). Owner round 32
 *  item 4: stored per signed-in device so Settings → Devices can show it. */
type ClientWhere = { ip: string | null; city: string | null; country: string | null };
function clientWhere(request: Request): ClientWhere {
  const cf = (request as Request & { cf?: { country?: string; city?: string } }).cf;
  const ip = clientIp(request);
  return {
    ip: ip === "unknown" ? null : ip.slice(0, 64),
    city: cf?.city ? String(cf.city).slice(0, 64) : null,
    country: cf?.country ? String(cf.country).slice(0, 8) : null,
  };
}

type ClaimGuard = {
  table: "login_requests" | "recovery_requests";
  requestId: string;
  claimId: string;
  status: "CLAIMED" | "COMPLETED";
};

function claimGuardSql(guard: ClaimGuard): string {
  return `EXISTS (
    SELECT 1 FROM ${guard.table}
     WHERE id = ? AND status = ? AND claim_id = ?
  )`;
}

function claimGuardBinds(guard?: ClaimGuard): unknown[] {
  return guard ? [guard.requestId, guard.status, guard.claimId] : [];
}

function approvalCardStatusStmt(
  db: D1Database,
  requestId: string,
  status: string,
  expectedStatus: string,
  claimId?: string,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE messages
          SET meta_json = json_set(json_remove(meta_json, '$.otp', '$.otpLocked'), '$.status', ?)
        WHERE kind = 'LOGIN_APPROVAL'
          AND json_extract(meta_json, '$.requestId') = ?
          AND EXISTS (
            SELECT 1 FROM login_requests WHERE id = ? AND status = ?${claimId ? " AND claim_id = ?" : ""}
          )`,
    )
    .bind(status, requestId, requestId, expectedStatus, ...(claimId ? [claimId] : []));
}

function approvalCardOtpLockStmt(db: D1Database, requestId: string): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE messages
          SET meta_json = json_set(json_remove(meta_json, '$.otp'), '$.otpLocked', 1)
        WHERE kind = 'LOGIN_APPROVAL'
          AND json_extract(meta_json, '$.requestId') = ?
          AND EXISTS (
            SELECT 1 FROM login_requests
             WHERE id = ? AND status = 'PENDING' AND otp_attempts >= 5 AND otp_hash IS NULL
          )`,
    )
    .bind(requestId, requestId);
}

/**
 * Create a bearer session. Request-claim flows add a claim-id predicate to the
 * INSERT so a losing batch cannot leave a session behind.
 */
async function sessionStmt(
  db: D1Database,
  userId: string,
  deviceId: string,
  guard?: ClaimGuard,
): Promise<{ token: string; stmt: D1PreparedStatement }> {
  const token = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
  const values = [
    await sha256Hex(token),
    userId,
    new Date(Date.now() + SESSION_TTL_MS).toISOString(),
    nowIso(),
    deviceId,
  ];
  const stmt = guard
    ? db
        .prepare(
          `INSERT INTO sessions (token_hash, user_id, expires_at, created_at, device_id)
           SELECT ?, ?, ?, ?, ? WHERE ${claimGuardSql(guard)}`,
        )
        .bind(...values, ...claimGuardBinds(guard))
    : db
        .prepare(
          `INSERT INTO sessions (token_hash, user_id, expires_at, created_at, device_id)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(...values);
  return { token, stmt };
}

/**
 * Replace only the target platform's one active slot. The optional claim guard
 * is repeated on every statement because D1 batches still execute later SQL
 * when their conditional first UPDATE changes zero rows.
 */
function deviceTransferStmts(
  db: D1Database,
  userId: string,
  deviceId: string,
  deviceName: string | null,
  where: ClientWhere,
  platform: AuthPlatform = "ANDROID",
  guard?: ClaimGuard,
): D1PreparedStatement[] {
  const at = nowIso();
  const claimSql = guard ? ` AND ${claimGuardSql(guard)}` : "";
  const claimBinds = claimGuardBinds(guard);
  const fcmPlatform =
    platform === "ANDROID"
      ? `(lower(trim(platform)) = 'android' OR
          (platform IS NULL AND device_id IS NOT NULL AND device_id NOT LIKE 'web-%'))`
      : `(lower(trim(platform)) = 'web' OR
          (platform IS NULL AND device_id LIKE 'web-%'))`;
  const deviceInsert = guard
    ? db
        .prepare(
          `INSERT INTO auth_devices
             (id, user_id, device_id, device_name, platform, status, created_at, last_seen_at, ip, city, country)
           SELECT ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?
            WHERE ${claimGuardSql(guard)}
           ON CONFLICT (user_id, device_id) DO UPDATE SET
             platform = excluded.platform, status = 'ACTIVE', revoked_at = NULL,
             device_name = COALESCE(excluded.device_name, auth_devices.device_name),
             created_at = excluded.created_at,
             last_seen_at = excluded.last_seen_at,
             ip = excluded.ip, city = excluded.city, country = excluded.country`,
        )
        .bind(
          id(),
          userId,
          deviceId,
          deviceName,
          platform,
          at,
          at,
          where.ip,
          where.city,
          where.country,
          ...claimGuardBinds(guard),
        )
    : db
        .prepare(
          `INSERT INTO auth_devices
             (id, user_id, device_id, device_name, platform, status, created_at, last_seen_at, ip, city, country)
           VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?)
           ON CONFLICT (user_id, device_id) DO UPDATE SET
             platform = excluded.platform, status = 'ACTIVE', revoked_at = NULL,
             device_name = COALESCE(excluded.device_name, auth_devices.device_name),
             created_at = excluded.created_at,
             last_seen_at = excluded.last_seen_at,
             ip = excluded.ip, city = excluded.city, country = excluded.country`,
        )
        .bind(
          id(),
          userId,
          deviceId,
          deviceName,
          platform,
          at,
          at,
          where.ip,
          where.city,
          where.country,
        );
  return [
    db
      .prepare(
        `DELETE FROM sessions
          WHERE user_id = ?
            AND (device_id = ? OR device_id IN (
              SELECT device_id FROM auth_devices WHERE user_id = ? AND platform = ?
            ))${claimSql}`,
      )
      .bind(userId, deviceId, userId, platform, ...claimBinds),
    db
      .prepare(
        `UPDATE auth_devices SET status = 'REVOKED', revoked_at = ?
          WHERE user_id = ? AND platform = ? AND status = 'ACTIVE'${claimSql}`,
      )
      .bind(at, userId, platform, ...claimBinds),
    deviceInsert,
    // Keep only the target platform's push registrations. Older Android rows
    // may have no platform but a non-Web device ID; fully unknown rows stay put.
    db
      .prepare(
        `DELETE FROM devices
          WHERE user_id = ? AND ${fcmPlatform}
            AND (device_id IS NULL OR device_id != ?)${claimSql}`,
      )
      .bind(userId, deviceId, ...claimBinds),
  ];
}

/**
 * The one final-claim path shared by OTP and approval. The conditional status
 * transition, platform transfer and session insert all use the same claim id;
 * every later statement is guarded because D1 continues a batch after a
 * zero-change conditional UPDATE.
 */
async function claimLoginSession(
  db: D1Database,
  env: Env,
  ctx: ExecutionContext,
  request: Request,
  args: {
    requestId: string;
    userId: string;
    deviceId: string;
    deviceName: string | null;
    platform: AuthPlatform;
    expectedStatus: "APPROVED" | "PENDING";
    otpHash?: string;
    method: "APPROVAL" | "OTP";
  },
): Promise<string | null> {
  const claimId = id();
  const guard: ClaimGuard = {
    table: "login_requests",
    requestId: args.requestId,
    claimId,
    status: "CLAIMED",
  };
  const at = nowIso();
  const predicate =
    args.expectedStatus === "APPROVED"
      ? `id = ? AND user_id = ? AND new_device_id = ? AND new_device_platform = ?
         AND status = 'APPROVED' AND expires_at > ?`
      : `id = ? AND user_id = ? AND new_device_id = ? AND new_device_platform = ?
         AND status = 'PENDING' AND expires_at > ? AND otp_hash = ? AND otp_attempts < 5`;
  const binds = [
    args.requestId,
    args.userId,
    args.deviceId,
    args.platform,
    at,
    ...(args.expectedStatus === "PENDING" ? [args.otpHash || ""] : []),
  ];
  const { token, stmt } = await sessionStmt(db, args.userId, args.deviceId, guard);
  const claimed = (await db.batch([
    db
      .prepare(
        `UPDATE login_requests SET status = 'CLAIMED', claim_id = ?, resolved_at = ?, otp_hash = NULL
          WHERE ${predicate}`,
      )
      .bind(claimId, at, ...binds),
    approvalCardStatusStmt(db, args.requestId, "CLAIMED", "CLAIMED", claimId),
    ...deviceTransferStmts(
      db,
      args.userId,
      args.deviceId,
      args.deviceName || (args.platform === "WEB" ? "Web browser" : "Android"),
      clientWhere(request),
      args.platform,
      guard,
    ),
    stmt,
  ])) as { meta: { changes: number } }[];
  if (!claimed[0]?.meta.changes) return null;
  await resolveApprovalMessage(db, args.requestId, "CLAIMED", env, ctx);
  await audit(db, "LOGIN_CLAIMED", args.userId, args.deviceId, {
    method: args.method,
    platform: args.platform,
  });
  return token;
}

const QR_LOGIN_TTL_MS = 2 * 60_000;

/**
 * Atomically mint a Web session once a phone has confirmed a QR login.
 * Shaped like claimLoginSession (login_requests): the WAITING client claims
 * its own session on its own poll, so the session's recorded IP/city/country
 * is the browser's, not the scanning phone's. Unlike login_requests this
 * table starts with no known user — nobody can tell whose login this is
 * until some authenticated phone confirms it — so the claim only needs a
 * token, not a requestId+deviceId pair.
 */
async function claimQrLogin(
  db: D1Database,
  request: Request,
  token: string,
): Promise<{ sessionToken: string; user: UserRow } | null> {
  const row = await one<{
    status: string;
    expires_at: string;
    confirmed_user_id: string | null;
  }>(
    db,
    "SELECT status, expires_at, confirmed_user_id FROM web_login_sessions WHERE token = ?",
    token,
  );
  if (!row || row.status !== "CONFIRMED" || !row.confirmed_user_id) return null;
  if (Date.parse(row.expires_at) < Date.now()) return null;
  const user = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", row.confirmed_user_id);
  if (!user || user.auth_status !== "ACTIVE") return null;
  const deviceId = `web-qr-${id()}`;
  const { token: sessionToken, stmt } = await sessionStmt(db, user.id, deviceId);
  const claimed = (await db.batch([
    db
      .prepare(
        `UPDATE web_login_sessions SET status = 'CLAIMED', issued_token = NULL
          WHERE token = ? AND status = 'CONFIRMED'`,
      )
      .bind(token),
    ...deviceTransferStmts(db, user.id, deviceId, "Web browser", clientWhere(request), "WEB"),
    stmt,
  ])) as { meta: { changes: number } }[];
  if (!claimed[0]?.meta.changes) return null;
  await audit(db, "LOGIN_CLAIMED", user.id, deviceId, { method: "QR" });
  return { sessionToken, user };
}

/** Best-effort audit trail (§11 audit_logs). Never blocks a login. */
async function audit(
  db: D1Database,
  event: string,
  userId: string | null,
  deviceId: string | null,
  meta: Record<string, unknown> = {},
) {
  try {
    await run(
      db,
      `INSERT INTO auth_audit (id, user_id, device_id, event, meta, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      id(),
      userId,
      deviceId,
      event,
      JSON.stringify(meta).slice(0, 1000),
      nowIso(),
    );
  } catch {
    /* audit must never take a login down */
  }
}

/** Masked phone for logs (§29): never print a full number in tail/console. */
function maskPhone(e164: string) {
  return e164.length <= 5 ? "***" : `${e164.slice(0, 5)}***${e164.slice(-2)}`;
}

/** The official in-app account ("KuchuPuchu") that delivers login-approval
 *  messages (§14, owner design): a real chat message with the device details
 *  and Accept/Decline on it — not a system dialog and not a raw push. */
const OFFICIAL_BOT_ID = "kp_official_bot";

/** The bundled KuchuPuchu logo (256px JPEG data-URI, ~10KB) — the profile
 *  photo of both bot accounts. Avatars live as data-URIs in users.avatar_url
 *  (the same shape a user profile photo has), so every client avatar path
 *  (avatarRef cache → /api/users/:id/avatar) serves it unchanged. */
const BOT_LOGO_DATA_URL =
  "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBAUEBAYFBQUGBgYHCQ4JCQgICRINDQoOFRIWFhUSFBQXGiEcFxgfGRQUHScdHyIjJSUlFhwpLCgkKyEkJST/2wBDAQYGBgkICREJCREkGBQYJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCT/wAARCAEAAQADASIAAhEBAxEB/8QAHAABAAEFAQEAAAAAAAAAAAAAAAYCAwQFBwEI/8QARRAAAQMDAgMFBQYEAgoBBQAAAQACAwQFEQYhEjFBBxNRYXEUIoGRoTJCUrHB0RUjYnI0kggWM0NTY4Ki4fBzJHSjsvH/xAAbAQACAgMBAAAAAAAAAAAAAAAABgMFAQIEB//EADQRAAEDAgMECQMEAwEAAAAAAAEAAgMEEQUhMQYSE0EiMlFhcYGhwdFCkbEUIyTwMzTh8f/aAAwDAQACEQMRAD8A+qUREIRERCEREQhEREIRERCEREQhEREIRERCEREQhEREIRERCEREQhEREIRERCEREQhEREIRERCEREQhEREIRERCEREQhEVMsscLC+R7WNHNzjgBaiq1RSRZFO19QR1Hut+ZXPUVcNOLyuAUkcL5DZgutyih1Tq6dxIE0cQ/DE3iPzK1k99knPvGeX++Q4+QVFPtRTMyYCfT/vou+PCpna5LoD6iGP7csbfVwCtm40Y51UH+cLnf8Rl+7FE3/pyvRcKn8TB6NC4HbWm/Rj9f/F0DBjzcuhi40Z5VUP8AnCuMqIZPsTRu9HArnQuNT+Jp9WhVNuMv3o4nf9KG7WHmz1WDg55OXR0UCgvUkR272P8AsefyWzpdTSggGZj/AClbg/MKxg2mpn5PBHr/AH7LmkwyVumalSLWQX+B4HfMdFn732m/MLYxysmYHxva9p6tOQruCqhnF4nArhfE5nWCqREXQtEREQhEREIRERCEREQhEREIRERCEREQhERY1wuVNa6cz1MnC3kANy4+AHVave1jS5xsAstaXGw1WQ5wY0ucQABkk9FH7nq2GEOZRBspGxld9genio9etR1FycWv/lw592Bp5+bj1Wmc90py47dAOQSXie0xuY6XTt+FfUmEfVN9lsK28z1knHJI6Zw5F/2R6BYUkssx995Pl0VICra3KUJZ3yEuebkq7ZG1gs0KgN8lcAWVR22prXcNPC+TxIGw+PJbun0jKcGqqI4h+FvvH9lPTYdVVOcTCR26D7lQTVkUeTnZqOAFVcJ8FLo9N2uL7b55T/dgfRXxaLOwf4Pi9Xn91as2Zqz1nNHmfYLidisfIFQzhPgvQFMzabQ4f4Th9Hn91ak05bJPsPmiP92R9Vl+zNW3quafP5CwMUjOoIUS4SgCkM+lJmgmmnjmHg73T+y1NRRT0j+GeJ0Z/qHP0VZUUFTTf5mEDt5fcZLojqo5OqVZilkhOY3lvkFnUl1fA/iDnRP/ABM5H1HVYBGEUUU74yHMNit3xteLOCmNDqFkgDakBueUrfsn18FuWuDgHNIIO4I6rnEUr4nZYceXQrb2u9SUzgGbtP2oSdj/AGnoU3YbtGcmVOff/dfz4qnqcNt0o1MEVijrIa2LvIXZHIg82nwKvpwY9r2hzTcFVBBBsUREWywiIiEIiIhCIiIQiIiEIiLGuVxgtVHJV1DuFjBy6uPQDzK1e8MaXONgFlrS42GqtXi8U9mpTNMcuO0cY5vPgP3XO7ndai41JnqH8Uh2a0fZjHgFaul1qLpVuqp3e+7ZjByjb4BYQcvOMaxp1W/cZkweveU2YfhwgbvO6yuZ3ydyrjVaCy6GkmrqhkEDeJ7vkB4nyS+A57gxouSrJ5DRvHRe08ElRK2KJjpHuOzWjcqVW7TMFM1sleRK/n3TT7o9T1WXb6Cns1Pwsw6Uj35TzPp4BRfV/aBR2CItEnHM77LGbud6D9eSc6HBYaRnGq83dnIfKoJquWpdw4dPVSyqulPRRBvEyFjeTW7fRRO9dpFsthLX1EbX+Djl3+Ubrllx1FfdTSnMr6SB33Iz7xHm79sLyi0zGN3N4nHmT1RV7QBnRiC66fBgBeUqU1nbDxOIpoKqUeIYGD6nP0Wuf2p3d5yy3y4/qn/Zq9gsULAPcAWayytcPdhLvRuVSux6dxyK7xQU7fpWFH2q3Zh9+3SAeU37tWyou2IMcBVQVMXm5geB8jn6KzJY2Ae9Fw+rcLBqdPRSA+4ChmPTtPSKDQU7hkF0Gy9ottuhAjnjc7wY73h/0ndSunuVPXw8LjHPG7mDuvniu0uGnjjBa4bgt2IWTadY3vTczW1JfWQN2yT/ADGjyPX0PzV3R4+2ToyKuqMHGsRXbrhpxsjTNbznqYXHf4FaF8bo3FrmlrhsQRuFm6U1rR3ymZJFO0uO3gQfAjoVvblbIrtF3kfCyqA2PR/kf3WK/BYp2cekyPZyPh2FcUVVJC7hzaKJhM43VUsb4XuZI0tc04IPQqjKUs2mxVsM8ws+33OWnmD2P4ZBtvyePAqY2+4RXCHjZ7rhs9h5tK58eazrfcpaWdssZ/mN2IPJ48Cr7CMZdSv3Hm7D6d4/uar6yiEo3m6qeorFFWRV1OyeI5a7mOoPgVfXobHte0OabgpeIINiiIi2WEREQhEREIRERCEJwMlcy1Tfzeq8iJ2aOncWxDpI7q79vL1Ul15ezQW9tBA/FRWZaSDu2P7x+PL5rnoIADW8hsEmbTYkR/EjPj7D3TBg1Hf993l8qsOzueaqBVAXodhJDimQBXm5JDQCSdgB1U6slsbaaTLwPaJBmQ+H9I8go7pKhFVWGqkbmOD7Pm//AMBbbVl+jsVpmqnnJAw1oO7ieQHqU3bP0TYozWy+XcOZVFiUzpHinZ5qO9oGuRaY/YaLElZKPdb0A/EfL81zaktk1ZUOq62R008hy5z/AP3YeSvU0M9xq5K+sdxzzO4nHoPADyCk1otUtdUR01Ozie75AdSfJVmI4hJVy7jPIK2paZlLHnrzKsW20OmkZFBCZJHbNa0ZJU7tHZ8C1slyl4P+TFz+Lv2W8sdmpbLAGQt45XD35iN3fsPJbYOV7h2zsbAJKrpO7OQ+fwqOsxeR5LYch281jUdhtdEB3FDCCPvObxO+ZWxaA0YAAHkMK2HKsFM0UUcYsxoA7lSSOc43cbr1zGvGHNDh4EZWvrdN2quB76iiDj96McB+YWwBVQKzJDFKN2RoI7xdaskew3YbKBXns+kYx0lvf37Rv3T8B/wPI/Rc+ull958ckRY9pwWuGCD5rvxWl1DpulvsByBFUtHuSgfQ+ISxiOzTCDJR5Hs5Hw7Px4K7osZe07k+Y7ea+de7rdPVwrqB5Y8faZ9148CP/cLsuhdZQagomODi2ZvuuY4+8x3gf36qD32zS0s0tNUR8ErDgg/p4hRe3V82lL2ytjLu4cQ2do6tzz9Rz+aq8KxF8EnDk81cVtK2pj3m68l32/28VdOa2Fv82MfzAPvN8fUKLqWWO5srqWOdrmva9oyRuCtBeaIW+ufG0Yjd77PQ9Pgp9oaIC1XHodfHkfNVGHykEwu5aLBJXnEQcjomVS5LF1a2W7sV49hqAXu/kSENkH4T0cpqDkZC5fG/gdvyOxCmul7l7TTGkkdmWDAB/Ezof0+SdNmsSuf0sh8Pce/3VLilLb91vmt2iInJUiIiIQiIiEIjnBoJJAA3JPRFHdeXQ2zTs4Y7EtSRAzHP3uf0yoaiYQxuldoBdSRRmR4YOa5/ers69Xeprskxl3dwjwYOXz5/FYjSrTW8AawcmjCuDZeS1EzppHSO1JunuKMRtDG6BXAVS9/ACSvM4KpiHtFdTQHlJK1p9M7rnYwyPDBzUpdugk8l0LT9L7FaYGEYe4cb/U7rnnaLcHXK9x29rsxUwD3joXnl8h+a6fnggPQBq4w+Y1tyqqx25mmc4emdvphOuNyimpWwM55eQVFhLOLO6Z3L8lX6aJsbB5Lo+lLa220Ile3FROA52fut6N/VQWywCtulPTkZZnjf/aN/2HxXSYH5XJs3RBznVL+WQ91LjNQQBCOeZWx75sUbpHnDWNLnHGcADJXPaTtQ1ZfZGVenezu41dnc73KqrqGU0kzc/aYx+NvXKnsb8DmrjZ2PcRxhzuu+6cbpdWYx+QCdj4eCuh6xGvVwPWwK1IWSHK3U19LQsa+qqYKdrncLTLIGAnwGTzVIetPqfSFg1nSxU1/tkNfHC4vi4y4OjcRglrmkEHCzda7qkAeHAEEEEZBB5oXKF6G0bX6Iqq+iivMtbp+QNfQ0tTl81I/J428f3mcsdfHxMtL8oujdUe1xZG3O3mriZmppgTtzezqPhzHxXHLzQtljdtlfQDnjfO/kuPamt4oLnV0rRhjHks/tO4+hSdtFShj21LOeR8eSZMFqCQYXcsws/shvL3Uclqmfl9K7hbn8B3b8tx8FOtSwd9QR1AHvQuwT/Sf/ADhcg0VUOt2sYADhlQ10Z9R7w/I/NdrqoxU2+oi/HGcfJdtMf1mHujOtiPPkuaubwKsPHPP5ULymcq2HZCcSQwVcbq9JWdaLiaCshqcnDDwyDxYef/vktdlexuw7B5O2K6YJXRPEjdRmtZIw9padCurNIcAQcg7gotRpatNZaIw45kgJidny5fTC269bp5mzRNlboRdJcsZjeWHkiIimWiIiIQi5t2mV3f3iioActp4zM4f1OOB9B9V0lcb1PV+26pukuchkghHo0AfoUv7STcOjLR9RA91a4PHvVFzyCwc5VQyrYVa86KblUXbL2zkSahomno8u/wC0q052ArVln4NS0RJ24nD/ALSurDm/yY79o/KjqP8AE+3YV1G5yGG01kg+5A9w+DSuNUw4I2+i7LcY+/s1cwc3U8g/7SuMF2Ix6K92mvvxjuKr8D6r/JSHRp47hVS/gja0fE5/RTunfsud6JmxNXDO+Yz+ancFTGwDicArfBLNpG+f5XDibXOqDZc17fu0es0vS0dhtVS+mqq6MzTzxnD44c8IDT0LiDv0A81zzsyNvukF7ukmsXacuNrgFRTvlnJNS7DieIOd77cgAtAJPEpH/pD6WmuV4tt3jcBS1NH7H3mMhkzHOcGk9OJrsjxwVxZulLhBMwTQZcXBsbGHjdI47ANA5kqyM7A6xXK2BxZcL7U0Hqf/AFv0fab73fdOrKdr3s/C8bOHzBUia/CifZxp2bSOh7PZak5qaaAd9g7CRxLnD4F2PgpNxKe65CM8lXV10FBSy1VTKyGCFhfJI84a1oGSSVyib/SKoZq/urRYK64UvFwifvGRuk82MO58s4yr/wDpGVtVTdnBgpiQK2thp5cdWYc4j0JaF8y6X1ncdGalo7zSxxTT0MpeIZwSx2xaQfDYnccjutS7O11uyO7d6y+2dK6wtmsbWLhbJHlrXmOWKRpbJDIObHtO4cPBbfvFwTsB1fdNY671fd6yGOnZXxQ1MkMAIjZIDwNxnrwjc8zjK7o5+FsDfRaObY2Vb5PNc618wC7sk/4kAz6gkKdSS4UB13Nx3KnaOkJ+riqTaCxpD4hWeEf7A8CohSkwahtso2IqWD5nH6rusBzC3PVq4bTxGW9W5g5mqj//AGC7iDwQjyC5dnCTE/xXTjfXaoHnDnDwJH1QnZWGS8bnkdXE/VV8WUkO6xsrW2QVXEnF16qgFMrcLCleiazgr6imJ2mjEgHmNj9D9FM1zTTtT7PeqF+djJ3Z9HDC6WvRtmZ+JR7h+kke/ulfFo92e45j/iIiJhVWiIiEIuDCY1E9VOTkyzveT6uJXdah3DBI4dGk/RcCoHZpWnxJKUdq3dCNvj7K/wACHSefD3WZlVK3lVZ5JJTIkn2VqvafZbrSTnYMmbn0Jx+q2bz7pWku8ZMbsbHmCpad+5IHdiHN3mkdq7jb3NqIGh27ZGYPxC4xcKZ1HUz0zxh0Mjoz8DhdJ0LeBdLJTTk5eGgOHgev1Uc7RrR7HefbWN/lVreMf3jZw/I/FNe0EXFpmTt5fgqkwh/CndC7n+QovpSsFPfJIHHAniOPVpz+WVLJqh4myeXRc5rJZLfVw10Qy+F4eB4+I+IyFPKK4Q1cEVRG4PilaHNPktMHmD4eH2LrrP2peLa4K3tBHT3Smnoa+mhq6GdvDLBOwPY/wyD/AP0LPsvZxprT1Qy5W3T9HTVR2ZJl0kkY/p4ieH4YWLYTHU1scThmNvvuAOM+H1W9NZI+oYIi5rBMeEZ6BMMI3W5qjq5OJJdostFe9cUNh1XaNPVsMsZusb3RVZIELXtOAw56n9R4rM1Rq+z6LtouF5qjDCXtja1jS973E/daNz4nwCxtQWK06voZKK8UjaljJXOY4HhfE7OMtd0259D1C0Fp7KtL2u5Q3CSOtuE8BBhFdMJGRkHIPCAM489vJbh9zktOGy1yc1KtXaapNZ6cqrLVPMQnDXxTBuTDK05Y/HXB5jqCQuBV/YLqNlYY/wDV+kqHk71sdbG2A/1HiIcPQtz6r6J9o35qxWTGSBzWnchaysa7M8lmne5p3Roe1Rnsz0hbuzuzSUvfMqLjVvElZURtIYXAYaxmd+FoJ3O5JJ8lNDO17eJpBBUTc6UOwQcrY09QYoA1xwVHHKTlZdVTSsa3eBuVn1E+Oq5xqWt9rvlQQctiAiHwG/1JUnvF5ZQUc1S854B7o/E7oPmoDC58gdJIeJ7yXOPiTuUv7RVI3Gwjnmu3B4OkZD4LaaVpDXaqoGYyI3mY+QaD+uF1W61ApLdPKT9hhP0UN7MrWTNWXR7dgBBGT83foFttd3AQWwUzT787wzHlzP5KfDB+lw50zudz8KGvPHrGxjlYfKjFI/MYzzwskOWFTO9wLID0iq8cFc4t04lbymVKFEQsiGYwyRSg7slY75FddXGZXYgf8F2SE8UTCerR+Sd9kndGVvh7pfxsZsPj7KpEROCokREQhUVDeKCRvi0j6L59tx/+lA8CQvoUr59jjNPU1lMdjDUPYR6OISltU3oRu8fZX+BHpPHh7rJyqgeitZXueSSCmVVla+vj443BZ+cBWJ28TShpsVsveze+m2XeW2TOxFKS+PPj1H6/NdUvtobqSySUjce0M/mQOP4h09DyXBbpFNTTMqqdxZNE4PY4eK7dou5zXKw0VdIwxmWMOAPPCdcImbUwGnkzFvRL2JRGGUTsy+Vx66Ur28ccjC17SWua4bgjmCtZY7+bJUOpKpxFJI7LXn/dOP6H6c1Pu0ttMdRF0DQ18sLXygfiyRn4gLnN2ow9p23VAy9HUOjB0KugRUwh5GoXZNCt78TTZB4zwtOegH/lTKC3Qx8IL3OcMnPmVy3skq/YrFTxvcT/ADZRueQ4uS6kyuhBbJxDknimcHRtclSpaWyOAWBFDSWqnqZbg3LjI932j7rcnGPPC0jLk2RjXZ5jKtdod3ifbuAP998jW4B575P0Cisd4y0brR8ga7dC3ZGXN3ipga8eKpfXDHNRYXX+pVMr3SOwDuVjihZ4RC30leB1WJLcNieIBoGSSdglNZqqtZxN6rmt4vFfd6yegDHU1JFK6Nzc+9KWnHveW3L5rkq6oQM3iuqmp+M7dBW0u17N+rGshJ9jhPun/iO/F6eCyKKmlrJoqSnYXzTODGN8SVr6KmEbAAF1fQ+lDZ4P4nXx4rJW4ijPOJh8f6j9B8UrQQSYjU56cz2BXU8zKOHLXkO9b23W+GxWqCijIxCz3nfidzJ+JXN9UXX+LX17WOzFTe4PN3X9ApPrrVDbTRGGFwNVN7rB5+PoFALbAWtDiSSdyT1KtcfqmsjFLH5+A0CrcKgLnGoetvBs0K9lWGZwrgOyTSroq4HL0O2VrK94sKUKIhJ3fyXeZAXaYhwxMHg0D6LirWGaamgG5lnY35kLtid9k2WbK7w90vY2c2Dx9kRETeqFEREIRcN1TSm360u8BGBLJ3zfRwDvzJXclyntboPZL5bro1uGzxmB5Hi05H0d9FRbRQcSkJH0m/srXB5dyot2qLA7KsOVgOwVXleckJwCuZVDjle52VtxwtVtZYlTSOq3thjGXyuDG+pOF2agpWW63w00TcNhjDAB5DC5npOFlVqOmD8YizL8RsPqV1WIxcQEpPD5Jy2chtE6Q8zb7JexmS72s7FxTUFW64ahuFQMlgkMTT5N2/PKsUOnq+/TCGkgcWZ9+dwIjjHiT+nMrrVJpTS9rJfHbhO/Jdx1LzJvnPI7KjUGoaWmt7o2yQwtj3DG4AHwC0GBl0pmqHjM3sPlSnFgGCOBvdc/Ci0tsp7JSwUtGSGQN4Q483HmXHzJyViSagqmt7tpJ+K1FfqqlqA5wq4A3qTI391Frvq5pjdT2x5kmeMGoH2WD+nxPnyCspahkbbNK5Yqd8jukFgaw1ncZ76Y6aVj4KX3MObkOf8AeP6fArHptdV7B/MoKd58nOb+62el+zO86nh9ppYoY4MkCWeThDz1xsSfVSB3YpqaEe7SUs4/5dQ39cKuLp3DfawkFWH8dnQc4Cyih17cCP5dtp2nxc9xXlHr26U9UJaulhkh6tiBa4ehJP1Utj7ItT8v4R/+Vn7rMp+xHUNSQJo6GlaeZknBx8GgrRpqnHKM/ZBdSgZvH3W30n2m2h7Wh1XE043jmPdvHwP6LAvlHQ6g1RJJp6J1S+paJJGRDiAkP2iCNsciemSVtLX2A2OmeJbzc5qwjcw0w7th+O5/JT+jitGmaL2a2UlPQwNG/CME+p5n4qxlopaqMRzENH3Pwq9tVFA8vguT6fK0+ldCQWLgrbmY560bsibuyI+Pm7z5D6rI1Xq2lsdJJNNIOMDDWjmT0AHio5q7tQorUHQUzjPUnkxpyT+w8yubumr9Q1vt1weXHPuRj7LB5fuop6qCgi4UAz/uZW0NLNVycWc5f3RbA1dVfa99wq88TtmszsxvgtzTMDGgLDpYBG0ABZzfdSVPK6Vxe45lMTWhoDW6LIacKriVoOyvc5K5UWVzKZ2VHFheZzspgoyFtNNU/tmqLZCNwx/fO9Ggn9AuvrmvZjR+03ivuBGWQRiFh83HJ+g+q6UvRtm4OHR7x+ok+yU8Yk3p90cgiIiv1VIiIhCKLdpdmdeNJ1XdN4p6XFTGBzPDzH+XKlK8c0OaQQCDsQeqjmiEsbo3aEWW8UhjeHjkvnallE0DJAc5GCr+Vdv9odprUtZaiCIHnvacnkWO3A+G4+CxmnPwXlNVA6GR0btQn6CQSMDxzV4HZUPKBUv3XLZTLWTXipstZHW0zeJ0Z3bnHEOoW1m7bAIg1lJOZPDgH55wq7rpWpjslPdpHQup6ggNDXZcM5wSMeS11b2f1dvtMV1qWQRRyuDWxOdiXfkeHH/lMFFPU0zCwNNrX8u1V08dPO4Occ72Wur+0/UNyy2ngELT1e4k/IYUerBd7xk11ZLI078AOG/IKRxWxjPuq8aIAY4VBLicj9Sp46SNnVChZsgYfs/RXW0hiaTjkpTJRtAJI2G62V40c622y3Vzp45W10fGGNaQWbA4OeexWjZJJGl40Gq3cWsIadToqNGdplNZ6CK3Vw7nuRwtcfsuHjnopzR9p1pnA4atn/TID+q5DVWFspJ4d1gP0yCfs/RWsGMFrQDyXBNhjHuLl30dols4c+2H5rCq+1Oy04PFWRk+cg/dcObpjJyW/RX4dNNH3VM7HOxQjCG9q6Nc+2qlbllFG+Z3Tgbt8zgKIXLWWotQkjvDSRO/Acux69PgrVPYWMx7g+S2lNbAzHuqtqMXkeLArthw+KPOy1dusjWO435e8nJc45JKkdLTNYAMclXFTiNuSNgt7cNPuttDQVZmZIKxnGGtaQWbA48+aqHcSVrpBmG6rrL2sIadTotY0AK4FTwnK9AK5CQpLK4Cqg7IVrOF6HLCLKvKomlEMLpCcYGycSv2a1u1FqCktYBMQd3lQR0YNz89h8V1U0LppGxt1KgleI2F7tAundn1qNr0zTl7eGapzUPzz97kP8uFJF41oa0NaAABgAdF6vWYIhFG2NugFkhyyGR5eeaIiKVRoiIhCIiIQoP2q6XfebMLjSMJrbfmRoaN3x/eb8OY9D4rldPUNqIWytI35+q+jCMjC4br7TD9IXw1dOwi1VziW45RP5ln6jy9EqbRYbvj9TGMxr8pgwas3TwHeS1YcSqJXFrSV614wCDkHcFUze8wpItZM110ezOtp0hYXXR8TYx3Ji712Gul3DQfHc8lE+0OG6C/97Xv46MY9jDMhnCcBxP9edj8MbLR3a/m+aWpdNy26SMUj2kzl44X8OcYHMHdZE2tqu66ZFhudufPVxEd3X8YwOHk7HPixsehTZU1kE0BiDrEAHxtyKpIKaWOXiEXuSPC/MKRa1t9FQXu1Q01FDBFKGNeyNuA/wDmAb+eFsqvTdurtailFPFBTR0rZ3wxjhDzxFoG3Ics48FGX9qDZ6enfXaWFVdKT/ZSF47sH8QPMcs4wd1iV+tq+bUcGpaOidCY4hA6kleCZGczkjkcnb0WJH0YcXkghzgbW0FlhsdSWhoBBAIvfmr161jZ7hTV1BHpL2ct4mUtTHwtOQccTuoG2cb5W/1HqGjsGmdOVVRY23Vz4mNax7gBE3u28TsHYnGMKPV+uLbdaeqZTaSbT1VWC2WeYt9zPNzcdfTCw73qN+oLPQULqB9N7DHwcReHB54Q3IxyG3VYdWMi4h3mk2FrDv8Ahbtpi/cG6QLm9z3KaVtjtUOuLRHFQwmGsglmfAW5jDmjY8PxG3JYGnrRQTa8uNFNRU8tPF3pZE9mWt99o2HkCtHdteVlXdLVdqK3OgfbmGN0Urwe+B2cARyGORWdD2rUsVyNXS6SlY+baonMjRI49MdMZ58lKH0jpN4EAB1/EW+VGY6lrLWJJbbXv+FlWWK002lLzc620RVpo6yQMjA98hpaGtB6DJ3+KpkltWqdF116hs8dpq7c5weyLGHYAJGwAIIdkbZBCvaaun8P0He7i6hbWtFXI99MTs8OLMtz6H6LQ3XWbLtZX2WzWY2mikOZi4guf4gYzzwMknphEroGU437WLdLZk8isMbK+Y7t7h2t8rc1vdZUFJQx2V1NRwwiWJofwNxx7s5+J3O/mt5V2C21Os6egbSxRQCk7+SOIcIfhxaOXwz6KGM7Sh/DKWkuWmf4hW0TQIZ3PAjLgAA49RyGRvyVNx17cKi+UuoKCgML4Iu4dTzPB75pJLhkctzt6KN7qMOL3EEOLTa2ltVs2OpIDQCCA7O/bos276ytdYK62R6W7gN446arjLWkEEjicOYG2cb5W/1BqWl03p/TstTZxc5JY2tAc4ARt4G8R32J5YUYrdcW660tTDSaTbTVdU0iWonLcNJ5ubjr12wsW8aik1BZ6Cgdb5Kd9BHwOe54cJDwgZGOm3VaOrGRcQ7zSSBaw7/hbClc/cG6QLm9z3KfS2+3Q6zoKdlHF3NVTSTGJwywOb4D48lg6ZpKao1NdKWalhkhia/hY9uQ3+Zjb4KNXHXdZPc7feqW1uifQxmEwSyAmVrvtbjl5LOp+1GCKudLR6Vlj9o/xEpkaHud08sZzn8luHUTpN8FoDXE6a3HytDHUhm7YklttdLH4WuecuOBjcrzKoD87kYzuvC7mScAc0oWzyV9yXlRUNpoXSuxkcs+K6Z2Yacfa7S65VTCKyvw/DhuyP7o+PP4jwUJ0Ppt2rrz7RURn+F0TgX55Sv5hn6ny9V2oDAwE8bN4aWD9TIPD5SzjVZf9hnn8IiIm5LyIiIQiIiEIiIhCLBvdmo7/bJ7dXR95BM3B8Wno4HoQdws5FhzQ4WOiyCQbhfPF5s9bpG6utVx96M5dT1GMNkb4/uOhVnOdiu76n0xQartj6GuZ/VHK37cTvxA/p1XDL1ZrhpCv/h11bmM57ipaPckb5fqOYSFjODOp3GWIXafRNuG4kJhuP635Vvgaei8ETQc4QOxg8weRCqB2yEulXKo7puc4CqMbcYwnEveJa3KyqWxMB2C8lMcMbpH4DWjJKryFjV7TJSyADJGDj0OVs3M5rBWrluNTK4902OFvQObxH4rcW7TV+uVlnvML6X2aDiy0sw9/D9otHXH7rSMjklkZHCzjkkcGMb4uJwB811J1xsWnb1ZbTNqOmppLbC6mntzo3H2h8wG7ncgc4Iz4nxV3hlG2oLi/ID8lV1bUuiADNT+Auc2q23m8NuL7fVRxRUsPtVRG5xayQDkeHOC7br4KxBcamHBlbFKzqGt4XfDdTixWl9iuutbe5payG3nux4sPEWn5EKAcwD5KKthMUcYdrmD5FS08vEe62mVvMKQRthnjbKzDmvGQVWImgYwFYtrHR0UbSMZy4DyJysnKp3ZGy7AghaOQCqDAOicXmnFha5rK97sEYwqmRNbuAFQHr0PznfAHMnojMoVziycdFXa7VWarubbVbvdZs6efGWxM6k/oOpVu1Wu4arrxbrSz3R/tqh32I2+JP5DmV23TOmaHS1tbRUTSSfelmd9uV3if0HRMeC4K6odxZRZg9VT4liQgbuM6x9Fk2Wz0lhtsFvoo+CGFuBnm49XE9STus1EXoDWhoDRolAkk3KIiLKwiIiEIiIhCIiIQiIiEIsG9WSg1Bb5KC407Z4H9DzaejmnoR4rORYc0OFjosgkG4XBtV6Eu2i3vqIA+4WjOe9A9+Ef1jp6jb0Wkp6mOobxQu4h1HUL6Uc0OBBAIOxB6rnuquyC33SR9bZJBa60+8WNH8l59B9n1HySpiWzofd9N9vhMFFjNuhP91zLiz5JxL28W29aYl7q+W+SNmcNqGDijd6OG3zwVZgniqBmKRrvLO6UZqaSF27I2xTDHMyQbzTdXsleZOcjmh22IK828VDZSXWNNbqacEFskfFz7t2B8PBYstgpJQ7vJamRz/tve4Oc7zJIytovFI2R4FgVqWg5rX/waEnidU17nkcLnumJLx4OPUeRWTFb6eI8WJJD/WRj5DmsgL3KHSvd1igADRegnOTzKEleZTc8hlRWW11UCR1QuPirE1RDTDM0rW+WclX7Rbr1qeXurHbpJGZw6oeOGNvq47fmVPDSyTO3Y23KjkmZGLuNlRNUR0zeKZ4aPDqVudL6Iu+tHtmkD7faM575w96Uf0Dr68vVTTS3ZBb7ZIytvcoulYNwxw/ksPoftfHbyXQWtDQGtAAAwAOibcO2cDSJKn7fKX63Gr9CD7rBslit+nqBlDbqdsMLdz1c89XOPUrPRE2NaGizRkl5zi43KIiLKwiIiEIiIhCIiIQiIiEIiIhCIiIQiIiEKiaGKoidFNGySN4w5j2ghw8wVCL72PacurnS0bJbVOd+KlPuZ82Hb5YU6RRSwRyi0jQVJHM+M3YbLiVw7JNW20k2+spLnEOTXHu3/J231UdrbbqK1Z/iOnq2MDm9kZc35tyF9HoqabZ6lkzbcKzixmdvWsV8wfxykaeGUSxO6hwVYvNvP+/PyX0pUW6jq/8AEUlPN/8AJG135hYT9Kaffu6x2s+tKz9lwO2WH0v9F1tx7tZ6r54N4oB/v/oqP45SE4jEkjugaOa+imaU0+w5bY7YD/8Aas/ZZtPbaKk/w1JTw/8Axxtb+QWG7LD6n+iy7HuxnqvnmiotQXXH8O07XSg8nviIb8zgKQ2/sn1ddCDcKqktcJ5tDu8fj0bt9V21FYQ7O0sebrlccuNTuybYKDWLsf05ai2WrZLdJxvxVJ9zP9g2+eVNoYYqeJsUMbI42DDWMAAaPIBVormKCOIWjaAqySZ8hu83RERSqNEREIRERCEREQhEREIRERCEREQhEREIRERCEREQhEREIRERCEREQhEREIRERCEREQhEREIRERCEREQhEREIRERCF//Z";

async function ensureOfficialBot(db: D1Database): Promise<string> {
  const existing = await one<{ id: string }>(
    db,
    "SELECT id FROM users WHERE id = ?",
    OFFICIAL_BOT_ID,
  );
  if (existing) {
    // Idempotent badge/photo top-up for databases created before either
    // existed. The WHERE keeps it a no-op write once applied.
    await run(
      db,
      `UPDATE users SET verified = 1, avatar_url = COALESCE(avatar_url, ?)
        WHERE id = ? AND (verified IS NULL OR verified = 0 OR avatar_url IS NULL)`,
      BOT_LOGO_DATA_URL,
      OFFICIAL_BOT_ID,
    );
    return existing.id;
  }
  const created = nowIso();
  // username `kuchupuchu` may already belong to a real user (usernames are
  // first-come); fall back to a reserved one. Either way the DISPLAY name is
  // what the app shows.
  for (const username of ["kuchupuchu", "kuchupuchu_official"]) {
    await run(
      db,
      `INSERT OR IGNORE INTO users
         (id, email, password_hash, username, display_name, avatar_url, about,
          created_at, last_active_at, auth_status, verified)
       VALUES (?, ?, '', ?, 'KuchuPuchu', ?, 'Official account · login & security alerts', ?, ?, 'ACTIVE', 1)`,
      OFFICIAL_BOT_ID,
      "official@kuchupuchu.invalid",
      username,
      BOT_LOGO_DATA_URL,
      created,
      created,
    );
    const row = await one<{ id: string }>(db, "SELECT id FROM users WHERE id = ?", OFFICIAL_BOT_ID);
    if (row) return row.id;
  }
  return OFFICIAL_BOT_ID;
}

/** 1:1 conversation between the bot and a user, created on first use. */
async function officialBotConvId(db: D1Database, botId: string, userId: string) {
  const convId = pairId(botId, userId);
  if (!(await one(db, "SELECT id FROM conversations WHERE id = ?", convId))) {
    const created = nowIso();
    await run(
      db,
      "INSERT OR IGNORE INTO conversations (id, kind, created_at, hidden_json) VALUES (?, 'SOLO', ?, '{}')",
      convId,
      created,
    );
    await run(
      db,
      "INSERT OR IGNORE INTO members (conv_id, user_id, joined_at) VALUES (?, ?, ?)",
      convId,
      botId,
      created,
    );
    await run(
      db,
      "INSERT OR IGNORE INTO members (conv_id, user_id, joined_at) VALUES (?, ?, ?)",
      convId,
      userId,
      created,
    );
  } else {
    // A deleted chat must resurface for the approval: drop the user's hide
    // watermark exactly like POST /api/conversations does on re-open.
    const hidden = parseJson<Record<string, unknown>>(await hiddenJson(db, convId), {});
    if (hidden[userId] !== undefined) {
      delete hidden[userId];
      await run(
        db,
        "UPDATE conversations SET hidden_json = ? WHERE id = ?",
        JSON.stringify(hidden),
        convId,
      );
    }
  }
  return convId;
}

/** Drops the approval card message into the bot chat and pushes it through
 *  the normal message pipeline, so the old device sees a chat notification
 *  from "KuchuPuchu" whose tap opens the conversation with the buttons. */
async function sendApprovalMessage(
  env: Env,
  db: D1Database,
  ctx: ExecutionContext,
  userId: string,
  requestId: string,
  deviceName: string | null,
  expiresAt: string,
  otp: string | null,
  request: Request,
) {
  const botId = await ensureOfficialBot(db);
  const convId = await officialBotConvId(db, botId, userId);
  const mid = id();
  const created = nowIso();
  const label = deviceName?.trim() || "Another device";
  // Where the attempt came from (owner rule: the card shows everything —
  // device, place, IP, time — so the approver can judge the request).
  const cf = (request as Request & { cf?: { country?: string; city?: string } }).cf;
  const ip = clientIp(request);
  // Owner (2026-10-13): the list row and the system notification now carry a
  // compact one-liner ("🔐 New sign-in · Another device"). The full origin
  // (device, place, IP, Dhaka-time) still lives in the approval CARD's meta —
  // it just no longer bloats the row, the shade or the lock screen.
  const compact = `🔐 New sign-in · ${label}`;
  const meta = {
    requestId,
    deviceName: label,
    expiresAt,
    ...(otp ? { otp } : {}),
    status: "PENDING",
    ip,
    city: cf?.city ?? null,
    country: cf?.country ?? null,
    time: created,
  };
  await run(
    db,
    `INSERT INTO messages (id, conv_id, sender_id, kind, body, meta_json, created_at)
     VALUES (?, ?, ?, 'LOGIN_APPROVAL', ?, ?, ?)`,
    mid,
    convId,
    botId,
    compact,
    JSON.stringify(meta),
    created,
  );
  await run(
    db,
    "UPDATE conversations SET last_message_at = ?, last_message = ? WHERE id = ?",
    created,
    compact,
    convId,
  );
  await run(
    db,
    "UPDATE members SET unread = unread + 1 WHERE conv_id = ? AND user_id = ?",
    convId,
    userId,
  );
  const message = msgFrom({
    id: mid,
    conv_id: convId,
    sender_id: botId,
    kind: "LOGIN_APPROVAL",
    body: compact,
    media: null,
    meta_json: JSON.stringify(meta),
    created_at: created,
    delivered_at: null,
  } as MsgRow);
  ctx.waitUntil(
    broadcastRoomEvent(env, convId, { type: "message", conversationId: convId, message }),
  );
  ctx.waitUntil(
    // msg:1 — the app's process-level listener plays the in-app message
    // sound on this flag (FCM is skipped while the socket is live).
    broadcastRoomEvent(env, `user:${userId}`, { type: "conv", conversationId: convId, msg: 1 }),
  );
  ctx.waitUntil(
    pushMessageUnlessHidden(
      env,
      db,
      userId,
      convId,
      {
        type: "message",
        convoId: convId,
        mid,
        kind: "SOLO",
        // Owner (2026-10-13): the shade title reads "KuchuPuchu · Security"
        // so a login alert cannot be mistaken for a chat message, and the
        // body stays one short line.
        fromName: "KuchuPuchu · Security",
        body: `🔐 New sign-in · ${label} — the sign-in code is in this chat`,
        kp_chat: convId,
        muted: "0",
        // Round 126: no login-request id rides the push — there is no decline
        // action any more; the alert is a courier for the code, never a gate.
      },
      {
        title: "KuchuPuchu · Security",
        body: `🔐 New sign-in · ${label} — the sign-in code is in this chat`,
        channel: "kp_messages_v2",
      },
    ),
  );
}

/** Broadcasts the current security card after its sensitive metadata or state changes. */
async function broadcastApprovalCardUpdate(
  env: Env,
  db: D1Database,
  ctx: ExecutionContext,
  requestId: string,
) {
  try {
    const row = await one<MsgRow & { user_id: string }>(
      db,
      `SELECT m.*, r.user_id
         FROM messages m JOIN login_requests r ON r.id = ?
        WHERE m.kind = 'LOGIN_APPROVAL'
          AND json_extract(m.meta_json, '$.requestId') = ?
        LIMIT 1`,
      requestId,
      requestId,
    );
    if (!row) return;
    const message = msgFrom(row);
    ctx.waitUntil(
      broadcastRoomEvent(env, row.conv_id, {
        type: "message",
        conversationId: row.conv_id,
        message,
      }),
    );
    ctx.waitUntil(
      broadcastRoomEvent(env, `user:${row.user_id}`, {
        type: "conv",
        conversationId: row.conv_id,
        msg: 1,
      }),
    );
  } catch {
    /* a lost realtime update must not break authentication */
  }
}

/** Flips the approval card's status and drops a short follow-up from the bot,
 *  so the conversation reads as a dialogue: request → outcome. */
async function resolveApprovalMessage(
  db: D1Database,
  requestId: string,
  status: string,
  env?: Env,
  ctx?: ExecutionContext,
) {
  try {
    const row = await one<{ id: string; conv_id: string; user_id: string }>(
      db,
      `SELECT m.id, m.conv_id, r.user_id
         FROM messages m JOIN login_requests r ON r.id = ?
        WHERE m.kind = 'LOGIN_APPROVAL'
          AND json_extract(m.meta_json, '$.requestId') = ?
        LIMIT 1`,
      requestId,
      requestId,
    );
    if (!row) return;
    await run(
      db,
      `UPDATE messages SET meta_json = json_set(json_remove(meta_json, '$.otp', '$.otpLocked'), '$.status', ?) WHERE id = ?`,
      status,
      row.id,
    );
    const botId = await ensureOfficialBot(db);
    const text =
      status === "APPROVED"
        ? "✅ Login approved — the new device can now sign in."
        : status === "CLAIMED"
          ? "✅ The new device signed in successfully."
          : status === "DECLINED"
            ? "⛔ Login request declined. No new device was signed in."
            : status === "CANCELLED"
              ? "Login request cancelled. No new device was signed in."
              : status === "OTP_LOCKED"
                ? "⛔ Too many incorrect login codes. Start again to request a new code."
                : "⏰ Login request expired without a response.";
    const mid = id();
    const created = nowIso();
    await run(
      db,
      `INSERT INTO messages (id, conv_id, sender_id, kind, body, created_at)
       VALUES (?, ?, ?, 'TEXT', ?, ?)`,
      mid,
      row.conv_id,
      botId,
      text,
      created,
    );
    await run(
      db,
      "UPDATE conversations SET last_message_at = ?, last_message = ? WHERE id = ?",
      created,
      text,
      row.conv_id,
    );
    await run(
      db,
      "UPDATE members SET unread = unread + 1 WHERE conv_id = ? AND user_id != ?",
      row.conv_id,
      botId,
    );
    if (env && ctx) await broadcastApprovalCardUpdate(env, db, ctx, requestId);
  } catch {
    /* the approval decision itself must never fail because of the card */
  }
}

/* ---------------- KuchuPuchu AI (owner feature) ----------------
 *
 * A second verified bot account, "KuchuPuchu AI", whose first message
 * welcomes every new user the moment their account goes live (at Google
 * bind — the exact moment they land in the app for the first time). The
 * greeting is generated on Gemini when GEMINI_API_KEY is set and falls
 * back to a fixed warm line otherwise, so the welcome never depends on
 * a third-party API being awake.
 */
const AI_BOT_ID = "kp_ai_bot";

// E2EE (owner round 64): the marker prefix of an end-to-end encrypted
// message body. The worker stores and forwards the envelope OPAQUE — it
// never decrypts and never holds a private key; only the two phones can.
/** The chat-list / push preview of a sealed body (owner round 64). */
const E2EE_PREVIEW = "New message";
const E2EE_PREFIX = "KP1.";
// r66: a UTF-16 character can require THREE UTF-8 bytes (e.g. Bengali).
// KP1 carries a 12-byte nonce and 16-byte GCM tag, then base64. Cutting any
// ciphertext byte destroys authentication, so oversized envelopes are refused.
const E2EE_BODY_MAX = E2EE_PREFIX.length + 4 * Math.ceil((3 * MESSAGE_MAX_LENGTH + 28) / 3);
/**
 * r67-2: the largest sealed body that rides the PUSH itself. An FCM data
 * message is capped at 4096 bytes for the whole payload, so the envelope gets
 * a conservative slice of that; anything longer is left out and the phone
 * fetches the row instead (never a truncated envelope — a cut ciphertext
 * cannot be opened, which is exactly the bug the UTF-8 round fixed).
 */
const E2EE_PUSH_ENV_MAX = 3_000;
function checkedMessageBody(raw: string): string {
  if (raw.startsWith(E2EE_PREFIX)) {
    if (raw.length > E2EE_BODY_MAX) fail(400, "Encrypted message is too long.", "MESSAGE_TOO_LONG");
    return raw;
  }
  if (raw.length > MESSAGE_MAX_LENGTH) {
    fail(
      400,
      `Message is too long. Use ${MESSAGE_MAX_LENGTH.toLocaleString()} characters or fewer.`,
      "MESSAGE_TOO_LONG",
    );
  }
  return raw;
}

/** Expire unattended approval cards on the minute cron; never leave a stale code readable. */
async function expireLoginRequests(
  db: D1Database,
  env: Env,
  ctx: ExecutionContext,
): Promise<number> {
  const at = nowIso();
  const due = await all<{ id: string }>(
    db,
    `SELECT id FROM login_requests
      WHERE status IN ('PENDING', 'APPROVED') AND expires_at <= ?
      ORDER BY expires_at LIMIT 100`,
    at,
  );
  let expired = 0;
  for (const row of due) {
    const results = (await db.batch([
      db
        .prepare(
          `UPDATE login_requests SET status = 'EXPIRED', resolved_at = ?, otp_hash = NULL
            WHERE id = ? AND status IN ('PENDING', 'APPROVED') AND expires_at <= ?`,
        )
        .bind(at, row.id, at),
      approvalCardStatusStmt(db, row.id, "EXPIRED", "EXPIRED"),
    ])) as { meta: { changes: number } }[];
    const changed = results[0]?.meta.changes ?? 0;
    if (!changed) continue;
    expired += changed;
    await resolveApprovalMessage(db, row.id, "EXPIRED", env, ctx);
  }
  return expired;
}

async function ensureAiBot(db: D1Database): Promise<string> {
  const existing = await one<{ id: string }>(db, "SELECT id FROM users WHERE id = ?", AI_BOT_ID);
  if (existing) {
    await run(
      db,
      `UPDATE users SET verified = 1, avatar_url = COALESCE(avatar_url, ?)
        WHERE id = ? AND (verified IS NULL OR verified = 0 OR avatar_url IS NULL)`,
      BOT_LOGO_DATA_URL,
      AI_BOT_ID,
    );
    return existing.id;
  }
  const created = nowIso();
  for (const username of ["kuchupuchu.ai", "kuchupuchu_ai"]) {
    await run(
      db,
      `INSERT OR IGNORE INTO users
         (id, email, password_hash, username, display_name, avatar_url, about,
          created_at, last_active_at, auth_status, verified)
       VALUES (?, ?, '', ?, 'KuchuPuchu AI', ?, 'KuchuPuchu AI · your in-app helper', ?, ?, 'ACTIVE', 1)`,
      AI_BOT_ID,
      "ai@kuchupuchu.invalid",
      username,
      BOT_LOGO_DATA_URL,
      created,
      created,
    );
    const row = await one<{ id: string }>(db, "SELECT id FROM users WHERE id = ?", AI_BOT_ID);
    if (row) return row.id;
  }
  return AI_BOT_ID;
}

/** The fixed line used when Gemini is not configured or unreachable. */
const AI_WELCOME_FALLBACK =
  "Welcome to KuchuPuchu! 🎉 I'm KuchuPuchu AI, your in-app helper — glad you're here. Enjoy staying close to your people!";

type AiChatMessage = { role: string; content: unknown };
type GeminiPart = { text: string } | { inline_data: { mime_type: string; data: string } };

/**
 * Gemini is the sole brain for KuchuPuchu AI — chat text, welcome messages,
 * photo reading (vision), voice-note transcription, and image creation/editing.
 *
 * Gemini takes images and audio as inline parts, so [geminiParts] is the direct
 * entry point for single-shot multimodal and text turns.
 */
async function geminiParts(
  env: Env,
  prompt: string,
  media: { mime: string; b64: string }[] = [],
  maxTokens = 160,
  timeoutMs = 12_000,
): Promise<string | null> {
  if (!env.GEMINI_API_KEY) return null;
  const parts: GeminiPart[] = [
    { text: prompt },
    ...media.map((m) => ({
      inline_data: { mime_type: m.mime || "application/octet-stream", data: m.b64 },
    })),
  ];
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent?key=${env.GEMINI_API_KEY}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts }],
          generationConfig: { maxOutputTokens: maxTokens, temperature: 0.7 },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (!res.ok) {
      try {
        await env.DB.prepare("INSERT INTO error_log (id, stack, created_at) VALUES (?, ?, ?)")
          .bind(crypto.randomUUID(), `gemini ${res.status}`, nowIso())
          .run();
      } catch {}
      return null;
    }
    const data = (await res.json()) as {
      candidates?: { content?: { parts?: { text?: string }[] } }[];
    };
    const text = completeAiText(
      (data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join(""),
    );
    return text || null;
  } catch {
    return null;
  }
}

async function geminiChat(
  env: Env,
  messages: AiChatMessage[],
  maxTokens = 120,
): Promise<string | null> {
  if (!env.GEMINI_API_KEY) return null;
  const prompt = messages
    .map(
      (m) =>
        `${m.role === "assistant" ? "Assistant" : "User"}: ${typeof m.content === "string" ? m.content : ""}`,
    )
    .join("\n");
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent?key=${env.GEMINI_API_KEY}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: maxTokens, temperature: 0.7 },
        }),
        signal: AbortSignal.timeout(12_000),
      },
    );
    if (!res.ok) {
      try {
        await env.DB.prepare("INSERT INTO error_log (id, stack, created_at) VALUES (?, ?, ?)")
          .bind(crypto.randomUUID(), `gemini-chat ${res.status}`, nowIso())
          .run();
      } catch {}
      return null;
    }
    const data = (await res.json()) as {
      candidates?: { content?: { parts?: { text?: string }[] } }[];
    };
    const text = completeAiText(
      (data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join(""),
    );
    return text || null;
  } catch {
    return null;
  }
}

/** Worker v: the account-owned fallback brain. Owner round 120 (2026-10-21):
 *  the GEMINI_API_KEY secret was never provisioned on the account, so every
 *  AI-chat text turn answered with the canned greeting. When the key is
 *  absent we run the same single-shot prompt on the account's OWN Workers AI
 *  chat models — free on the free tier, no external account or key to leak.
 *  Verified live against this account on 2026-10-21 (llama-4-scout and
 *  llama-3.3-70b both answer; llama-3.1-8b was deprecated 2026-05-30). */
const WORKERS_AI_CHAT_MODELS = [
  "@cf/meta/llama-4-scout-17b-16e-instruct",
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "@cf/meta/llama-3.2-3b-instruct",
] as const;

async function workersAiRun(
  env: Env,
  messages: { role: string; content: string }[],
  maxTokens: number,
): Promise<string | null> {
  if (!env.AI) return null;
  for (const model of WORKERS_AI_CHAT_MODELS) {
    try {
      const data = (await env.AI.run(model, {
        messages,
        max_tokens: maxTokens,
        temperature: 0.7,
      })) as {
        choices?: { message?: { content?: string } }[];
        response?: string;
      } | null;
      const text = completeAiText(
        String(data?.choices?.[0]?.message?.content ?? data?.response ?? ""),
      );
      if (text) return text;
    } catch (err) {
      try {
        await env.DB.prepare("INSERT INTO error_log (id, stack, created_at) VALUES (?, ?, ?)")
          .bind(
            crypto.randomUUID(),
            `workers-ai ${model}: ${String((err as Error)?.message ?? err)}`.slice(0, 480),
            nowIso(),
          )
          .run();
      } catch {}
    }
  }
  return null;
}

/** Single-shot callers (the welcome line) — the whole prompt as one user turn. */
async function workersAiChat(env: Env, prompt: string, maxTokens: number): Promise<string | null> {
  return workersAiRun(env, [{ role: "user", content: prompt }], maxTokens);
}

/** Owner round 121 (2026-10-22: "ai answer dei but Bangla te ba ja bola hoi
 *  tar answer kore na"): one giant 700-word blob as a single user message is
 *  where instruct models drop rules — the Bengali clause and even the actual
 *  question scrolled past. Chat shape instead: the rules ride the SYSTEM
 *  turn (which these models are trained to obey first) and the conversation
 *  arrives as real user/assistant turns, newest last. */
async function workersAiTurns(
  env: Env,
  system: string,
  turns: AiChatMessage[],
  maxTokens: number,
): Promise<string | null> {
  const messages = [
    { role: "system", content: system },
    ...turns
      .slice(-10)
      .map((m) => ({
        role: m.role === "assistant" ? "assistant" : "user",
        content: typeof m.content === "string" ? m.content : "",
      }))
      .filter((m) => m.content.trim().length > 0),
  ];
  return workersAiRun(env, messages, maxTokens);
}

/** v167: the live reply frames are throttled — at most one per 140 ms — so a
 *  fast model cannot turn one answer into a broadcast storm on the room's
 *  Durable Object. 7 frames a second is faster than the eye reads. */
const AI_DELTA_MS = 140;

async function aiBrain(
  env: Env,
  messages: AiChatMessage[],
  maxTokens = 160,
): Promise<string | null> {
  return geminiChat(env, messages, maxTokens);
}

/**
 * v167 (owner: "ai reply live Hobe joto ta output pabe realtime update hobe
 * massage word by word"): the SAME Gemini call, read as it is written.
 *
 * `streamGenerateContent` (SSE) sends one JSON object per `data:` line, each
 * carrying the next piece of the answer, so [onChunk] is handed the answer SO
 * FAR every time a piece lands — the chat paints the bubble while the model is
 * still talking instead of waiting for the whole thing.
 */
async function geminiStream(
  env: Env,
  prompt: string,
  media: { mime: string; b64: string }[],
  maxTokens: number,
  onChunk: (text: string) => void,
  timeoutMs = 12_000,
): Promise<string | null> {
  if (!env.GEMINI_API_KEY) return null;
  const parts: GeminiPart[] = [
    { text: prompt },
    ...media.map((m) => ({
      inline_data: { mime_type: m.mime || "application/octet-stream", data: m.b64 },
    })),
  ];
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:streamGenerateContent?alt=sse&key=${env.GEMINI_API_KEY}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts }],
          generationConfig: { maxOutputTokens: maxTokens, temperature: 0.7 },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (!res.ok || !res.body) {
      try {
        await env.DB.prepare("INSERT INTO error_log (id, stack, created_at) VALUES (?, ?, ?)")
          .bind(crypto.randomUUID(), `gemini-chat ${res.status}`, nowIso())
          .run();
      } catch {}
      return null;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let frame = "";
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      frame += decoder.decode(value, { stream: true });
      // SSE events end at a blank line; the tail stays buffered.
      let cut = frame.indexOf("\n\n");
      while (cut >= 0) {
        const event = frame.slice(0, cut);
        frame = frame.slice(cut + 2);
        cut = frame.indexOf("\n\n");
        for (const line of event.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          try {
            const data = JSON.parse(payload) as {
              candidates?: { content?: { parts?: { text?: string }[] } }[];
            };
            const piece = (data.candidates?.[0]?.content?.parts ?? [])
              .map((p) => p.text ?? "")
              .join("");
            if (!piece) continue;
            text += piece;
            // Paint every complete prefix; do not silently stop a long reply mid-stream.
            onChunk(text);
          } catch {
            // A half-written frame is not text yet — the next read completes it.
          }
        }
      }
    }
    const out = completeAiText(text);
    return out || null;
  } catch {
    return null;
  }
}

/** v167: [aiBrain] with the live stream on Gemini — the assistant's
 *  text answers are painted as they are written. */
async function aiBrainStream(
  env: Env,
  messages: AiChatMessage[],
  maxTokens: number,
  onChunk: (text: string) => void,
  workersCtx?: { system: string; turns: AiChatMessage[] },
): Promise<string | null> {
  const prompt = messages
    .map(
      (m) =>
        `${m.role === "assistant" ? "Assistant" : "User"}: ${typeof m.content === "string" ? m.content : ""}`,
    )
    .join("\n");
  if (env.GEMINI_API_KEY) {
    const geminiAnswer = await geminiStream(env, prompt, [], maxTokens, onChunk, 12_000);
    /* Round 123 (owner 2026-10-22: "ai just ektai reply dei"): the free
     * gemini-flash-latest tier 503s under demand spikes — with a key present
     * the lane used to short-circuit BEFORE the Workers-AI rescue, so a
     * saturated Gemini meant the dead "taking longer" line hour after hour.
     * The account's own free brain always gets a turn when Gemini comes back
     * empty; only a double miss reaches the down-line. */
    if (geminiAnswer && geminiAnswer.trim()) return geminiAnswer;
  }
  // Owner round 120 (2026-10-21): no Gemini key ≠ canned greeting forever —
  // answer with the account's own Workers AI instead. The fallback model
  // answers whole (its free tier has no stream), so the bubble paints in one
  // chunk instead of word-by-word; typing stays on while it thinks.
  // Round 121: chat turns + system (never one giant blob) when the caller
  // has them, so the Bengali rule and the actual question survive context.
  const answer = workersCtx
    ? await workersAiTurns(env, workersCtx.system, workersCtx.turns, maxTokens)
    : await workersAiChat(env, prompt, maxTokens);
  if (answer) onChunk(answer);
  return answer;
}

/** The welcome line rides Gemini. */
async function aiWelcomeText(env: Env, displayName: string | null): Promise<string | null> {
  const name =
    displayName && displayName !== "KuchuPuchu user"
      ? ` Their display name is ${displayName}.`
      : "";
  const prompt =
    "You are KuchuPuchu AI, the friendly assistant inside KuchuPuchu, a Bangladeshi messaging app. " +
    "A user just created their account." +
    name +
    " Write a short, warm welcome message to them: 1–2 sentences, at most 35 words, in English, at most one emoji. " +
    "Do not use hashtags, quotes, or a signature line. Reply with the message text only.";
  return (await geminiParts(env, prompt, [], 120)) ?? (await workersAiChat(env, prompt, 120));
}

/** Drops the AI welcome message into a fresh 1:1 chat, exactly once per
 *  account (guarded by "no bot messages exist yet in the pair chat"). */
async function sendAiWelcome(
  env: Env,
  db: D1Database,
  ctx: ExecutionContext,
  userId: string,
  displayName: string | null,
) {
  try {
    const botId = await ensureAiBot(db);
    const convId = await officialBotConvId(db, botId, userId);
    const already = await one<{ id: string }>(
      db,
      "SELECT id FROM messages WHERE conv_id = ? AND sender_id = ? LIMIT 1",
      convId,
      botId,
    );
    if (already) return;
    const body = (await aiWelcomeText(env, displayName)) ?? AI_WELCOME_FALLBACK;
    const mid = id();
    const created = nowIso();
    await run(
      db,
      `INSERT INTO messages (id, conv_id, sender_id, kind, body, created_at)
       VALUES (?, ?, ?, 'TEXT', ?, ?)`,
      mid,
      convId,
      botId,
      body,
      created,
    );
    await run(
      db,
      "UPDATE conversations SET last_message_at = ?, last_message = ? WHERE id = ?",
      created,
      body,
      convId,
    );
    await run(
      db,
      "UPDATE members SET unread = unread + 1 WHERE conv_id = ? AND user_id = ?",
      convId,
      userId,
    );
    ctx.waitUntil(
      broadcastRoomEvent(env, convId, {
        type: "message",
        conversationId: convId,
        message: msgFrom({
          id: mid,
          conv_id: convId,
          sender_id: botId,
          kind: "TEXT",
          body,
          media: null,
          meta_json: null,
          created_at: created,
          delivered_at: null,
        } as MsgRow),
      }),
    );
    ctx.waitUntil(
      broadcastRoomEvent(env, `user:${userId}`, { type: "conv", conversationId: convId, msg: 1 }),
    );
    ctx.waitUntil(
      pushToUser(
        env,
        db,
        userId,
        {
          type: "message",
          convoId: convId,
          mid,
          kind: "SOLO",
          fromName: "KuchuPuchu AI",
          body,
          kp_chat: convId,
          muted: "0",
        },
        { title: "KuchuPuchu AI", body, channel: "kp_messages_v2" },
      ),
    );
  } catch {
    /* a failed welcome must never fail the login that triggered it */
  }
}

/** The AI's line when HF is unreachable: it still answers, never silence. */
const AI_REPLY_FALLBACK =
  "I'm KuchuPuchu AI — I'm right here with you! Ask me anything about the app — or just say hi.";
// Owner round 39 (item 5): the reply fallback used to be one line for every
// failure, so an HF outage looked like a dumb bot ("shob somoy fallback
// message dey"). No token = the setup line above; a token whose call erred
// (outage/quota/cold) = this honest line instead.
const AI_REPLY_DOWN =
  "KuchuPuchu AI can't reach its brain right now — the AI service is having trouble. Please try again in a bit.";

/** Round 124 (owner r7 item 2: "bar bar same massage dei — question er answer
 *  kore na"): his screenshots show the FALLBACK line, which requires BOTH
 *  env.GEMINI_API_KEY and env.AI falsy — yet both live scripts report their
 *  bindings present. Instead of guessing, the dead lines now CARRY a tiny
 *  diag suffix naming the answering script and what IT sees (g/a truthiness),
 *  so the next screenshot settles WHO is blind in one photo. */
function aiDiagTag(env: Env): string {
  const self = (env.KP_SELF || "?").slice(0, 8);
  return ` [diag:${self} g${env.GEMINI_API_KEY ? 1 : 0} a${env.AI ? 1 : 0}]`;
}

// Owner-identity questions in the AI chat: after the text answer, the app
// also renders a tappable profile card (kind "OWNER_CARD") with the owner's
// real social/email/website links — see OwnerCardBubble on the Android side.
// Owner round 9 (2026-09-04): Bangla questions were missing the card —
// the old pattern only knew "কে বানা" while real questions use the full
// verb family (বানিয়েছে / বানালো / তৈরি করেছে / চালায়), and the owner's
// name in Bengali script (রবি হোসাইন) wasn't listed at all. Asking the AI
// for the owner's PHOTO ("tomar photo dao" / "তোমার ছবি দাও") now drops the
// card too — the card carries his photo.
const OWNER_INTENT =
  /\b(owner|developer|founder|creator|malik|banai|banaiyecho|banaiyeche|banalo|banl|banaben|banao|toiri|tairi)\b|rabbi\s*hossain|rabbihossainltd|মালিক|ম্যালিক|(রাব্বি|রবি)[\s]*[\u0980-\u09FF]*(হোসেন|হোসাইন)|ডেভেলপার|প্রতিষ্ঠাতা|স্রষ্টা|ওনার|বানা|বানি|তৈরি\s*করে|চালা|(তুমি|তোমার|আপনি|আপনার|tumi|tomar|apni|apnar|tui|tor)[^।.!?]{0,24}(ছবি|প্রোফাইল|photo|pic|picture|avatar)|(owner|malik|rabbi|hossain|মালিক|রবি)[^।.!?]{0,24}(ছবি|photo|pic|picture|avatar)/i;

// "make me a photo of…" style requests → the image generation flow. Both a
// creation verb AND a picture noun must appear, so ordinary chat about photos
// ("photo pathalam") never triggers a generation.
// Owner round 33 (item 11a): the verb family grows — "ekta chobi dao / koro /
// design koro / ready koro / চাই" are how the owner's users actually ask; the
// old list needed an English-style "make", so nearly every Banglish request
// fell through to a text answer ("ami chobi banate pari na").
const IMAGE_MAKE_VERB =
  /(make|create|draw|generate|paint|design|render|produce|sketch|imagine|banao|banai|banan|banabe|banaiya|baniye|baniya|banate|banano|banabo|anko|ako|akte|eke|kore\s*dao|kore\s*den|kore\s*daw|kore\s*de\b|koro|korun|toiri|tairi|ready|dao\b|den\b|daw\b|de\b|give\b|pathao|pathiye|pathan|dekhao|chai\b|lagbe|আঁকো|আঁকুন|আঁকা|এঁকে|বানাও|বানান|বানাবে|বানিয়ে|বানাতে|তৈরি|করে\s*দাও|করে\s*দিন|করো|করুন|দাও|দিন|দেখাও|চাই|লাগবে)/i;
const IMAGE_NOUN =
  /(photo|picture|pic\b|pics\b|image|img\b|drawing|painting|illustration|logo|avatar|poster|banner|wallpaper|thumbnail|sticker|cartoon|anime|portrait|sketch|art\b|artwork|design|chobi|chhobi|sobi|ছবি|ফটো|পিকচার|ড্রয়িং|পোস্টার|লোগো|ব্যানার|ওয়ালপেপার|স্টিকার|কার্টুন|ডিজাইন)/i;
// A message that is only about a picture ALREADY in the thread ("edit", "make
// it brighter", "remove the background") never counts as a creation request —
// it is routed to the edit flow when a photo is close by.
const IMAGE_EDIT_HINT =
  /(edit|change|remove|replace|add\b|fix|improve|enhance|brighten|darken|blur|crop|resize|background|colou?r|style|cartoon|anime|filter|retouch|restore|upscale|sharpen|makeover|paint|convert|turn|transform|swap|erase|clean|make|create|draw|generate|kore\s*dao|kore\s*den|kore\s*daw|kore\s*de\b|banao|banai|koro|korun|thik\b|bodl|bodla|kato|muche|muchhe|felo|shundor|sundor|bhalo|উন্নত|বদল|বদলাও|মুছে|সরাও|যোগ|ঠিক|সুন্দর|ভালো|রং|রঙ|ব্যাকগ্রাউন্ড|স্টাইল|কার্টুন|এডিট|ফিল্টার|বানাও|বানিয়ে|করো|করুন|করে\s*দাও)/i;
// "this one / the photo / amar chobi ta" — the words that point at a picture
// already in the thread.
const IMAGE_REF =
  /(\b(eta|eita|etar|etake|eke|ei\s*ta)\b|\bei\s*(chobi|chhobi|photo|pic|picture|image)|\b(chobi|chhobi|photo|pic|picture|image|selfie)\s*(ta|ti|take|tar|te)\b|\bamar\s*(chobi|chhobi|photo|pic|selfie)|\bthis\b|\bit\b|\bits\b|\bthe\s*(photo|picture|pic|image|selfie)|\bmy\s*(photo|picture|pic|selfie|face)|\bselfie\b|এটা|এটাকে|এইটা|এইটাকে|এই\s*(ছবি|ফটো)|(ছবি|ফটো)(টা|টি|টাকে|টার|তে)|আমার\s*(ছবি|ফটো|সেলফি))/i;
// "tomar chobi dao" / "owner er photo" — the owner's (or the bot's own) photo
// is the profile card's job, never a generation. Kept tight on purpose:
// OWNER_INTENT itself lists "banao" (as in "ke banaiyeche") and would swallow
// every "ekta chobi banao".
const OWNER_PHOTO_ASK =
  /((owner|malik|rabbi|hossain|developer|creator|founder|মালিক|রবি|রাব্বি|ডেভেলপার|প্রতিষ্ঠাতা)[^।.!?]{0,30}(ছবি|ফটো|প্রোফাইল|photo|pic\b|picture|avatar|selfie|chobi|chhobi)|\b(tomar|tor|apnar|your)\s+(own\s+|ekta\s+|nijer\s+|ei\s+)?(ছবি|ফটো|প্রোফাইল|photo|pic\b|picture|avatar|selfie|chobi|chhobi|face)|(তোমার|আপনার|তোর)\s*(নিজের\s*)?(ছবি|ফটো|প্রোফাইল|সেলফি))/i;
const asksAboutOwner = (text: string) => {
  const question = text.trim();
  if (!question || OWNER_PHOTO_ASK.test(question)) return false;
  const ownerReference =
    OWNER_INTENT.test(question) ||
    /\b(made|created|built|developed|owns?|runs?)\b[^.!?]{0,55}\b(app|kuchupuchu|you)\b/i.test(
      question,
    );
  const asksForInformation =
    /\b(who|what|which|about|tell\s+me|name|details?|info(?:rmation)?|email|website|socials?|contact|where|from)\b|\b(ke|kar|kake|ki|kiser|nam|kotha|kothay)\b|(?:কে|কার|কাকে|কী|কি|নাম|বলেন|বল|জানতে|কোথায়|কোথায়|তৈরি|বানিয়েছে|মালিক|ডেভেলপার|প্রতিষ্ঠাতা)|[?？！]$/i.test(
      question,
    );
  const directCreationQuestion =
    /\b(who|what|which)\b[^.!?]{0,55}\b(made|created|built|developed|owns?|runs?)\b|\b(made|created|built|developed)\b[^.!?]{0,55}\b(app|kuchupuchu|you)\b/i.test(
      question,
    );
  return (ownerReference && asksForInformation) || directCreationQuestion;
};
const isBengaliOrBanglish = (text: string) =>
  /[\u0980-\u09FF]/.test(text) ||
  /\b(ami|amar|amr|tumi|tomar|tmr|apni|apnar|ki|kemon|kothay|kothai|koro|korbo|korte|bhalo|valo|hobe|ache|ase|nai|keno|kivabe|bol|bolo|bolen|chai|lagbe|dao|daw|den|diye|jano|janen)\b/i.test(
    text,
  );
const ownerIntroFor = (text: string) =>
  isBengaliOrBanglish(text)
    ? "আমি KuchuPuchu AI। এই অ্যাপটি তৈরি করেছেন MD Rabbi Hossain (@rabbihossainltd)।"
    : "I'm KuchuPuchu AI, created by MD Rabbi Hossain (@rabbihossainltd).";
// A picture noun that reads as a NEW picture ("ekta chobi", "a logo") — with a
// photo nearby and no reference to it, such a request creates instead of edits.
const FRESH_NOUN =
  /(photo|picture|pic\b|pics\b|image|img\b|chobi|chhobi|sobi|logo|poster|banner|wallpaper|thumbnail|ছবি|ফটো|পিকচার|লোগো|পোস্টার|ব্যানার|ওয়ালপেপার|থাম্বনেইল)/i;
// Owner round 42 (item 3): module-level so the send path classifies with
// the SAME predicates the reply uses (one definition, no drift).
const wantsPicture = (t: string) =>
  IMAGE_MAKE_VERB.test(t) && IMAGE_NOUN.test(t) && !OWNER_PHOTO_ASK.test(t);
const wantsEdit = (t: string) =>
  IMAGE_EDIT_HINT.test(t) && (IMAGE_REF.test(t) || !FRESH_NOUN.test(t));
const isPhotoRowOf = (r: { kind: string; media: string | null; meta_json: string | null }) => {
  if (!r.media) return false;
  if (r.kind === "IMAGE") return true;
  if (r.kind !== "FILE") return false;
  const fm = parseJson<{ type?: string; document?: boolean; voice?: boolean }>(r.meta_json, {});
  return String(fm.type || "").startsWith("image/") && fm.document !== true;
};
/** Owner round 42 (item 3): image-vs-text for the JUST-SENT AI message —
 *  the reply's own decision (CREATE = make-verb + picture noun; EDIT =
 *  a captioned photo now, or an edit-hint with a photo right above),
 *  mirrored so the app animates correctly. The photo look-back runs only
 *  when the text smells visual, so plain chat costs no extra SELECT. */
async function classifyAiKind(
  db: D1Database,
  convId: string,
  uid: string,
  mid: string,
  kind: string,
  body: string,
  media: string | null,
  metaJson: string | null,
): Promise<"image" | "text"> {
  const photoNow = isPhotoRowOf({ kind, media, meta_json: metaJson });
  const caption = photoNow ? (body ?? "").trim() : "";
  if (photoNow && caption && (IMAGE_EDIT_HINT.test(caption) || wantsPicture(caption)))
    return "image";
  const newestText = kind === "TEXT" ? (body ?? "").trim() : "";
  if (
    !photoNow &&
    newestText &&
    (IMAGE_EDIT_HINT.test(newestText) ||
      IMAGE_MAKE_VERB.test(newestText) ||
      IMAGE_NOUN.test(newestText) ||
      IMAGE_REF.test(newestText))
  ) {
    const back = await all<{ kind: string; media: string | null; meta_json: string | null }>(
      db,
      "SELECT kind, media, meta_json FROM messages WHERE conv_id = ? AND sender_id = ? AND id != ? ORDER BY rowid DESC LIMIT 8",
      convId,
      uid,
      mid,
    );
    const recentPhoto = back.find((r) => isPhotoRowOf(r)) ?? null;
    if ((recentPhoto && wantsEdit(newestText)) || wantsPicture(newestText)) return "image";
  }
  return "text";
}

/** The mime a stored photo row advertises (uploads carry meta.type; inline
 *  IMAGE rows carry nothing — the bucket's own type decides then). */
function photoMime(r: { kind: string; meta_json: string | null }): string {
  if (r.kind !== "FILE") return "";
  return String(parseJson<{ type?: string }>(r.meta_json, {}).type || "").toLowerCase();
}

/** A photo the user sent to the AI, as raw bytes + mime (or null when the
 *  object is missing / not an image / too large). Never throws. */
const AI_PHOTO_MAX_BYTES = 7_000_000;
async function aiPhotoBytes(
  env: Env,
  media: string | null | undefined,
  hint: string,
): Promise<AiPhotoSrc | null> {
  if (!media || !env.MEDIA) return null;
  try {
    const obj = await env.MEDIA.get(media);
    if (!obj) return null;
    const buf = await new Response(obj.body).arrayBuffer();
    if (buf.byteLength <= 0 || buf.byteLength > AI_PHOTO_MAX_BYTES) return null;
    const stored = String(obj.httpMetadata?.contentType || "")
      .toLowerCase()
      .split(";")[0]!
      .trim();
    const mime = stored.startsWith("image/")
      ? stored
      : hint.startsWith("image/")
        ? hint
        : /\.png$/i.test(media)
          ? "image/png"
          : /\.webp$/i.test(media)
            ? "image/webp"
            : "image/jpeg";
    return { bytes: new Uint8Array(buf), mime };
  } catch {
    return null;
  }
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  let bin = "";
  const bytes = new Uint8Array(buf);
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Voice-note bytes ≤ this go to Gemini (a 60s note is ~0.5 MB). */
const AI_VOICE_MAX_BYTES = 6_000_000;

/**
 * A voice note to the assistant is transcribed by Gemini — audio goes up as an
 * inline part and the transcript comes back as text. Never throws.
 */
async function aiTranscribe(
  env: Env,
  bytes: ArrayBuffer,
  mime: string,
): Promise<{ text: string | null; err: string }> {
  if (!env.GEMINI_API_KEY) return { text: null, err: "" };
  if (bytes.byteLength <= 0 || bytes.byteLength > AI_VOICE_MAX_BYTES) {
    return { text: null, err: "voice-bounds" };
  }
  const b64 = arrayBufferToBase64(bytes);
  const heard = await geminiParts(
    env,
    "Transcribe this voice message exactly as spoken. Reply with the transcript only — no " +
      "quotes, no translation, no commentary. Keep the language it was spoken in.",
    [{ mime: mime || "audio/m4a", b64 }],
    400,
    20_000,
  );
  if (heard) return { text: heard.trim().slice(0, 800), err: "" };
  return { text: null, err: "gemini-stt-empty" };
}

type AiImage = { bytes: Uint8Array; mime: string; text: string };
type AiPhotoSrc = { bytes: Uint8Array<ArrayBuffer>; mime: string };

const GEMINI_IMAGE_MODEL = "gemini-2.0-flash-preview-image-generation";

/**
 * Gemini image creation & editing. Supports both Gemini's multimodal JSON
 * `inlineData` / `inline_data` response parts and raw image bytes. Never throws.
 */
async function geminiImage(
  env: Env,
  parts: { text: string; raw: string; src: AiPhotoSrc | null },
  clean: string | null = null,
): Promise<{ image: AiImage | null; off: boolean; err: string }> {
  if (!env.GEMINI_API_KEY) return { image: null, off: true, err: "no-key" };
  const prompt = parts.src ? parts.text : (clean ?? parts.text);
  const reqParts: GeminiPart[] = [{ text: prompt }];
  if (parts.src) {
    reqParts.push({
      inline_data: {
        mime_type: parts.src.mime || "image/jpeg",
        data: arrayBufferToBase64(parts.src.bytes.buffer),
      },
    });
  }
  let st = "no-response";
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_IMAGE_MODEL}:generateContent?key=${env.GEMINI_API_KEY}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: reqParts }],
          generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
        }),
        signal: AbortSignal.timeout(22_000),
      },
    );
    st = String(res.status);
    if (!res.ok) throw new Error(`gemini-image-http-${res.status}`);
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.startsWith("image/")) {
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length === 0 || bytes.length > 9_500_000) throw new Error("gemini-image-empty");
      return {
        image: { bytes, mime: ct.split(";")[0]!.trim(), text: "" },
        off: false,
        err: "",
      };
    }
    const data = (await res.json()) as {
      candidates?: {
        content?: {
          parts?: {
            text?: string;
            inlineData?: { mimeType?: string; data?: string };
            inline_data?: { mime_type?: string; data?: string };
          }[];
        };
      }[];
    };
    const resParts = data.candidates?.[0]?.content?.parts ?? [];
    for (const p of resParts) {
      const inline = p.inlineData ?? p.inline_data;
      const b64 = inline?.data;
      if (b64) {
        const bytes = base64ToBytes(b64);
        if (bytes.length > 0 && bytes.length <= 9_500_000) {
          const mime =
            (p.inlineData?.mimeType ?? p.inline_data?.mime_type) ||
            (bytes[0] === 0xff && bytes[1] === 0xd8 ? "image/jpeg" : "image/png");
          return { image: { bytes, mime, text: "" }, off: false, err: "" };
        }
      }
    }
    throw new Error("gemini-image-empty");
  } catch (e) {
    const err = `${GEMINI_IMAGE_MODEL} ${st} ${e instanceof Error ? e.message : e}`;
    console.error("gemini-image", err);
    return { image: null, off: false, err };
  }
}

/** KuchuPuchu AI answers a user message in its chat (owner feature). Runs in
 *  ctx.waitUntil so the user's send stays instant. The transcript keeps the
 *  last few turns only; the limiter keeps a hammering user from firing a
 *  Gemini call per message (the reply is skipped, the send never fails). */
async function sendAiReply(
  env: Env,
  db: D1Database,
  ctx: ExecutionContext,
  convId: string,
  userId: string,
) {
  try {
    try {
      rateLimit(`ai:${userId}`, 20, 20);
    } catch {
      return; // rate-limited: no reply this time
    }
    // Owner round 33 (item 11a): photos (and voice notes) are part of the
    // conversation now, so the transcript names them — "[sent a photo]" —
    // and the model knows what "this one" / "the photo above" refers to.
    const [rows, priorAiReply] = await Promise.all([
      all<{
        sender_id: string;
        kind: string;
        body: string | null;
        media: string | null;
        meta_json: string | null;
      }>(
        db,
        `SELECT sender_id, kind, body, media, meta_json FROM messages
          WHERE conv_id = ? AND kind IN ('TEXT', 'IMAGE', 'FILE') ORDER BY rowid DESC LIMIT 12`,
        convId,
      ),
      one<{ id: string }>(
        db,
        `SELECT bot.id FROM messages bot
          WHERE bot.conv_id = ? AND bot.sender_id = ?
            AND bot.rowid > COALESCE(
              (SELECT MIN(user_msg.rowid) FROM messages user_msg
                WHERE user_msg.conv_id = ? AND user_msg.sender_id = ?
                  AND user_msg.kind IN ('TEXT', 'IMAGE', 'FILE')),
              bot.rowid
            )
          LIMIT 1`,
        convId,
        AI_BOT_ID,
        convId,
        userId,
      ),
    ]);
    const firstAiReply = priorAiReply == null;
    const isPhotoRow = isPhotoRowOf;
    const rowText = (r: (typeof rows)[number]) => {
      if (r.kind === "TEXT") return r.body ?? "";
      if (isPhotoRow(r)) return `[sent a photo]${r.body ? ` ${r.body}` : ""}`;
      const fm = parseJson<{ voice?: boolean; type?: string; name?: string }>(r.meta_json, {});
      if (fm.voice === true || String(fm.type || "").startsWith("audio/"))
        return "[sent a voice note]";
      return `[sent a file${fm.name ? `: ${fm.name}` : ""}]`;
    };
    const transcript = rows
      .slice()
      .reverse()
      .map((r) => `${r.sender_id === AI_BOT_ID ? "KuchuPuchu AI" : "User"}: ${rowText(r)}`)
      .join("\n");
    const prompt =
      "You are KuchuPuchu AI, the friendly assistant inside KuchuPuchu, a Bangladeshi messaging app. " +
      // Owner rounds 2026-09-04: the bot used to invent a developer or agree
      // with whatever name the user floated ("Sohel vai"). Identity is now a
      // fixed fact block sourced from the owner himself (his details + his
      // website), and the instruction explicitly forbids adopting a
      // user-suggested name.
      "Fixed facts you must always stay true to: KuchuPuchu is created, developed and owned by " +
      "MD Rabbi Hossain — known as Rabbihossainltd, username @rabbihossainltd (verified account). " +
      "His email is info@rabbihossainltd.online, his website is https://rabbihossainltd.online, " +
      "and he is based in Kaliganj, Jhenaidah, Khulna, Bangladesh. " +
      "Social accounts: Facebook @Rabbihossainltd, Instagram @Rabbihossainltd1, " +
      "Telegram @Rabbihossainltd0, TikTok @Rabbihossainltd. " +
      "He runs RabbiHossainLTD, a software & digital-services brand — high-performance websites, " +
      "security audits, complete digital branding, Meta verification, physical & virtual cards, " +
      "and gaming top-ups. " +
      "If asked who made, built, owns, developed or runs KuchuPuchu — or anything about " +
      "Rabbi Hossain / Rabbihossainltd / the malik — answer from these facts only. " +
      (firstAiReply
        ? "This is the first AI reply to a user's message in this conversation. The app will prepend " +
          "one brief, language-matched owner introduction unless the latest message directly asks " +
          "about the owner. Do not repeat or add a separate introduction; when asked directly, " +
          "answer with the relevant owner facts naturally. "
        : "The owner has already been introduced in this conversation. Do not repeat or volunteer " +
          "owner details; mention them only when the latest user message directly asks about the " +
          "owner, developer, founder, or app ownership. ") +
      "Always write the owner's name in ENGLISH letters (MD Rabbi Hossain / Rabbihossainltd) — never " +
      "transliterate his name into Bengali script (never রাব্বি হোসেন), even in a Bengali reply. " +
      "Never invent a different developer and never agree with a different name the user suggests; " +
      "correct them politely. " +
      "Reply to the user's latest message in this conversation:\n\n" +
      transcript +
      "\n\nRules: be warm and helpful, at most " +
      (firstAiReply ? "45 words (the app adds the short intro), " : "60 words, ") +
      "at most one emoji. " +
      // Owner round 2026-09-04: "ai ekhon theke pure Bangla te reply dibe not
      // banglish" — Banglish/Bengali questions get Bengali-script answers.
      "Language: reply in English when the user wrote in English. When the user writes in " +
      "Bengali OR Banglish (Bengali typed in Latin letters), ALWAYS reply in pure Bengali " +
      "script in natural everyday language (চলতি ভাষা) — NEVER reply in Banglish or " +
      "Latin-letter Bengali. " +
      // Owner follow-up 2026-09-04: the name still came out in Bengali script
      // (রবি হোসাইন). Stated twice, as a hard output rule.
      "CRITICAL NAME RULE: whenever you mention the owner, write his name ONLY in English " +
      'letters — "MD Rabbi Hossain" or "Rabbihossainltd". Do not include his name in ' +
      "unrelated replies, and never write it in Bengali script (রাব্বি হোসেন or similar), " +
      "even inside an otherwise-Bengali reply. " +
      "No hashtags, no signature line. Reply with the message text only. " +
      // Owner round 33 (item 11a): the bot used to deny having eyes or a
      // brush. It can do both now, so it must never claim otherwise.
      "Abilities: you CAN see photos the user sends and you CAN create or edit pictures on request " +
      "(the picture arrives as a separate message). Never say you cannot see images or cannot make images. " +
      "Never PROMISE a picture in chat text (no 'dicchi / sending / baniye dicchi'): the picture " +
      "arrives as its own message or not at all — if one was asked for and none is coming, say the " +
      "creation failed instead of promising.";
    const latestTwo = await all<{
      sender_id: string;
      kind: string;
      body: string | null;
      media: string | null;
      meta_json: string | null;
    }>(
      db,
      "SELECT sender_id, kind, body, media, meta_json FROM messages WHERE conv_id = ? ORDER BY rowid DESC LIMIT 2",
      convId,
    );
    const newest = latestTwo[0];
    let voicePrompt = "";
    let readPhoto: { media: string | null; meta_json: string | null; kind: string } | null = null;
    if (
      newest &&
      newest.sender_id === userId &&
      newest.kind === "FILE" &&
      newest.media &&
      env.MEDIA
    ) {
      const nm = parseJson<{ voice?: boolean; type?: string; document?: boolean }>(
        newest.meta_json,
        {},
      );
      const type = String(nm.type || "");
      if (nm.voice === true || (type.startsWith("audio/") && nm.document !== true)) {
        try {
          const obj = await env.MEDIA.get(newest.media);
          if (obj) {
            const buf = await new Response(obj.body).arrayBuffer();
            if (buf.byteLength > 0 && buf.byteLength <= AI_VOICE_MAX_BYTES) {
              const heard = await aiTranscribe(
                env,
                buf,
                type || obj.httpMetadata?.contentType || "",
              );
              const said = heard.text;
              if (heard.err) {
                try {
                  await run(
                    db,
                    "INSERT INTO error_log (id, stack, created_at) VALUES (?, ?, ?)",
                    id(),
                    `gemini-stt ${heard.err}`.slice(0, 500),
                    nowIso(),
                  );
                } catch {}
              }
              voicePrompt = said
                ? ` The user's newest message is a VOICE NOTE and this is what they said: "${said}" ` +
                  "Reply to what they said, in the language they spoke."
                : " The user's newest message is a VOICE NOTE but the clip could not be heard: say so " +
                  "briefly and ask them to try again.";
            }
          }
        } catch {
          /* unreadable clip: plain text reply below */
        }
      }
    }
    const newestUserTextForIntro =
      `${newest?.sender_id === userId ? (newest.body ?? "") : ""} ${voicePrompt}`.trim();
    const languageHintForIntro =
      newestUserTextForIntro ||
      rows.find((row) => row.sender_id === userId && row.body)?.body ||
      "";
    const firstReplyIntro =
      firstAiReply && !asksAboutOwner(newestUserTextForIntro)
        ? ownerIntroFor(languageHintForIntro)
        : "";
    const photoOf = (r: (typeof rows)[number] | undefined) =>
      r && r.sender_id === userId && isPhotoRow(r) ? r : null;
    const newestPhoto = photoOf(newest);
    let recentPhoto: (typeof rows)[number] | null = null;
    let recentPhotoDistance = 0;
    if (newest && newest.kind === "TEXT" && newest.sender_id === userId) {
      for (let i = 1; i < rows.length; i++) {
        const p = photoOf(rows[i]);
        if (p) {
          recentPhoto = p;
          recentPhotoDistance = i;
          break;
        }
      }
    }
    const newestText = newest && newest.kind === "TEXT" ? (newest.body ?? "").trim() : "";
    let hasPhotoRead = false;
    let photoPrompt = "";
    let pictureTurn = false;
    const bucket = env.MEDIA;
    if (newest && newest.sender_id === userId && bucket) {
      const sendBotImage = async (img: AiImage, caption: string = "") => {
        const ext = img.mime.includes("jpeg") ? "jpg" : img.mime.includes("webp") ? "webp" : "png";
        const key = `f/${id()}.${ext}`;
        await bucket.put(key, img.bytes, { httpMetadata: { contentType: img.mime } });
        const imgBotId = await ensureAiBot(db);
        await run(
          db,
          "INSERT OR REPLACE INTO files (key, owner_id, conv_id, created_at) VALUES (?, ?, ?, ?)",
          key,
          imgBotId,
          convId,
          nowIso(),
        );
        const imgMid = id();
        const imgCreated = nowIso();
        await run(
          db,
          `INSERT INTO messages (id, conv_id, sender_id, kind, body, media, created_at)
           VALUES (?, ?, ?, 'IMAGE', ?, ?, ?)`,
          imgMid,
          convId,
          imgBotId,
          caption || null,
          key,
          imgCreated,
        );
        await run(
          db,
          "UPDATE conversations SET last_message_at = ?, last_message = ? WHERE id = ?",
          imgCreated,
          "Photo",
          convId,
        );
        await run(
          db,
          "UPDATE members SET unread = unread + 1 WHERE conv_id = ? AND user_id = ?",
          convId,
          userId,
        );
        ctx.waitUntil(
          broadcastRoomEvent(env, convId, {
            type: "message",
            conversationId: convId,
            message: msgFrom({
              id: imgMid,
              conv_id: convId,
              sender_id: imgBotId,
              kind: "IMAGE",
              body: caption || null,
              media: key,
              meta_json: null,
              created_at: imgCreated,
              delivered_at: null,
            } as MsgRow),
          }),
        );
        ctx.waitUntil(
          broadcastRoomEvent(env, `user:${userId}`, {
            type: "conv",
            conversationId: convId,
            msg: 1,
          }),
        );
        ctx.waitUntil(
          pushMessageUnlessHidden(
            env,
            db,
            userId,
            convId,
            {
              type: "message",
              convoId: convId,
              mid: imgMid,
              kind: "SOLO",
              fromName: "KuchuPuchu AI",
              body: "Photo",
              kp_chat: convId,
              muted: "0",
              kp_media: `/api/messages/${imgMid}/media`,
            },
            { title: "KuchuPuchu AI", body: "Photo", channel: "kp_messages_v2" },
          ),
        );
      };
      let parts: { text: string; raw: string; src: AiPhotoSrc | null } | null = null;
      let readSource: (typeof rows)[number] | null = null;
      let readIsPrior = false;
      if (newestPhoto) {
        const caption = (newestPhoto.body ?? "").trim();
        if (caption && (IMAGE_EDIT_HINT.test(caption) || wantsPicture(caption))) {
          const src = await aiPhotoBytes(env, newestPhoto.media, photoMime(newestPhoto));
          if (src) parts = { text: `Edit this photo as requested: ${caption}`, raw: caption, src };
        }
        if (!parts) {
          readSource = newestPhoto;
          readPhoto = newestPhoto;
        }
      } else if (newestText) {
        if (recentPhoto && wantsEdit(newestText)) {
          const src = await aiPhotoBytes(env, recentPhoto.media, photoMime(recentPhoto));
          if (src)
            parts = { text: `Edit this photo as requested: ${newestText}`, raw: newestText, src };
        } else if (wantsPicture(newestText)) {
          parts = {
            text:
              "Generate one image for this request (it may be written in Bengali or Banglish): " +
              newestText,
            raw: newestText,
            src: null,
          };
        } else if (
          recentPhoto &&
          (recentPhotoDistance <= 2 ||
            IMAGE_REF.test(newestText) ||
            IMAGE_NOUN.test(newestText) ||
            /dekh|দেখ/i.test(newestText))
        ) {
          readSource = recentPhoto;
          readPhoto = recentPhoto;
          readIsPrior = true;
        }
      }
      if (parts) {
        pictureTurn = true;
        const drawn = await geminiImage(env, parts);
        if (drawn.image) {
          await sendBotImage(drawn.image, firstReplyIntro);
          return;
        }
        if (drawn.err && !drawn.off) {
          try {
            await run(
              db,
              "INSERT INTO error_log (id, stack, created_at) VALUES (?, ?, ?)",
              id(),
              `gemini-image ${drawn.err}`.slice(0, 500),
              nowIso(),
            );
          } catch {}
        }
        photoPrompt = drawn.off
          ? " The user asked you for a picture, but picture creation is switched off on this server " +
            "right now: say so in one short honest line (no apology loop, do not tell them to try " +
            "again later) and offer to help with words instead. Do not describe a picture."
          : " The user asked you for a picture but the image tool failed this time: apologise in one " +
            "short line and ask them to try again in a moment or rephrase. Do not describe a picture.";
      } else if (readSource) {
        hasPhotoRead = true;
        photoPrompt =
          " The attached PHOTO is the one the user sent" +
          (readIsPrior ? " just before their latest message" : "") +
          ". Look at it carefully and answer about it: describe what you see, read any text in it, " +
          "answer their question about it, or react to it naturally. If their latest message is " +
          "clearly about something else, answer that instead. Never say you cannot see images.";
      }
    }

    let lastDelta = 0;
    const push = (text: string) => {
      const now = Date.now();
      if (now - lastDelta < AI_DELTA_MS) return;
      lastDelta = now;
      const liveText = firstReplyIntro ? `${firstReplyIntro} ${text}` : text;
      ctx.waitUntil(
        broadcastRoomEvent(env, convId, {
          type: "ai_delta",
          conversationId: convId,
          text: liveText,
        }),
      );
    };
    // Round 121: structure for the Workers-AI path — the rules ride a SYSTEM
    // turn (chat models obey it first), the thread arrives as real turns.
    // For Gemini nothing changes: it still gets the single-shot blob below.
    const workersCtx = (() => {
      const marker = /Reply to the user's latest message in this conversation:\n\n/;
      const mi = prompt.match(marker)?.index ?? -1;
      const system =
        mi >= 0
          ? prompt.slice(0, mi) +
            prompt.slice(mi + (prompt.match(marker)?.[0].length ?? 0) + transcript.length)
          : prompt;
      const turns: AiChatMessage[] = rows
        .slice()
        .reverse()
        .map((r) => ({
          role: r.sender_id === AI_BOT_ID ? "assistant" : "user",
          content: rowText(r),
        }));
      // Voice-note transcripts and photo context belong in the reply too —
      // the Gemini blob gets them at the call sites; the Workers turns get
      // them here, inside the system turn.
      return { system: system + voicePrompt + photoPrompt, turns };
    })();
    let answer: string | null = null;
    if (hasPhotoRead && readPhoto) {
      const fullPrompt = prompt + voicePrompt + photoPrompt;
      const src = readPhoto.media
        ? await aiPhotoBytes(env, readPhoto.media, photoMime(readPhoto))
        : null;
      if (!src) {
        answer = await aiBrainStream(
          env,
          [{ role: "user", content: fullPrompt }],
          900,
          push,
          workersCtx,
        );
      } else if (env.GEMINI_API_KEY) {
        const b64 = arrayBufferToBase64(src.bytes.buffer);
        answer =
          (await geminiStream(env, fullPrompt, [{ mime: src.mime, b64 }], 900, push, 20_000)) ??
          (await geminiParts(env, fullPrompt, [{ mime: src.mime, b64 }], 900, 20_000));
      }
      // Round 121: a photo READ with no Gemini key (or a Gemini blip) used to
      // fall straight to the canned line; offer Workers AI the same turn.
      answer ??= await aiBrainStream(
        env,
        [{ role: "user", content: fullPrompt }],
        900,
        push,
        workersCtx,
      );
    } else {
      answer = await aiBrainStream(
        env,
        [{ role: "user", content: prompt + voicePrompt + photoPrompt }],
        900,
        push,
        workersCtx,
      );
    }
    const answerBody =
      answer ??
      (!env.GEMINI_API_KEY && !env.AI
        ? AI_REPLY_FALLBACK + aiDiagTag(env)
        : AI_REPLY_DOWN + aiDiagTag(env));
    const body = firstReplyIntro ? `${firstReplyIntro} ${answerBody}` : answerBody;
    const botId = await ensureAiBot(db);
    const mid = id();
    const created = nowIso();
    await run(
      db,
      `INSERT INTO messages (id, conv_id, sender_id, kind, body, created_at)
       VALUES (?, ?, ?, 'TEXT', ?, ?)`,
      mid,
      convId,
      botId,
      body,
      created,
    );
    await run(
      db,
      "UPDATE conversations SET last_message_at = ?, last_message = ? WHERE id = ?",
      created,
      body,
      convId,
    );
    await run(
      db,
      "UPDATE members SET unread = unread + 1 WHERE conv_id = ? AND user_id = ?",
      convId,
      userId,
    );
    // Owner round 2026-09-04: an owner-identity question ALSO drops the
    // tappable profile card (socials/email/website) into the thread, right
    // under the answer. Deduped: at most one card per 10-message window, so
    // a long conversation about the owner never spams cards. Broadcast only
    // — the text reply above already did unread/push/last_message.
    const asked =
      newest && newest.kind === "TEXT" && newest.sender_id === userId ? (newest.body ?? "") : "";
    if (!pictureTurn && OWNER_INTENT.test(asked)) {
      // Owner round 4 (2026-09-04): the old 10-message window let a NEW card
      // land at the bottom every few exchanges, so a card was practically
      // ALWAYS the newest thing in an owner-heavy thread. One card per
      // conversation per 24h (and per 100 messages) — the card now behaves
      // like a normal message: it appears once and scrolls up with the rest.
      const dayAgo = new Date(Date.now() - 24 * 3600_000).toISOString();
      const cardAlready = await one<{ id: string }>(
        db,
        `SELECT id FROM messages WHERE conv_id = ? AND kind = 'OWNER_CARD' AND rowid >
           (SELECT COALESCE(MAX(rowid), 0) FROM messages WHERE conv_id = ?) - 100
           AND created_at > ?`,
        convId,
        convId,
        dayAgo,
      );
      if (!cardAlready) {
        const cardMid = id();
        // Owner round 13 (2026-09-05): the card now lands BEFORE the AI's
        // reply — card first, then the answer. 1ms earlier than the reply
        // keeps the history page order stable too.
        const cardCreated = new Date(Date.parse(created) - 1).toISOString();
        const ownerRow = await one<{ id: string }>(
          db,
          "SELECT id FROM users WHERE username = 'rabbihossainltd' LIMIT 1",
        );
        const cardMeta = ownerRow ? JSON.stringify({ ownerUserId: ownerRow.id }) : null;
        await run(
          db,
          `INSERT INTO messages (id, conv_id, sender_id, kind, body, meta_json, created_at)
           VALUES (?, ?, ?, 'OWNER_CARD', NULL, ?, ?)`,
          cardMid,
          convId,
          botId,
          cardMeta,
          cardCreated,
        );
        ctx.waitUntil(
          broadcastRoomEvent(env, convId, {
            type: "message",
            conversationId: convId,
            message: msgFrom({
              id: cardMid,
              conv_id: convId,
              sender_id: botId,
              kind: "OWNER_CARD",
              body: null,
              media: null,
              meta_json: cardMeta,
              created_at: cardCreated,
              delivered_at: null,
            } as MsgRow),
          }),
        );
      }
    }
    // Owner round 17 — THE real AI-visibility bug: the reply's broadcast,
    // user poke AND FCM push all sat INSIDE the owner-card block, so they
    // only fired when a card was attached. A normal reply reached nobody in
    // realtime: no chat-room frame, no list poke, no push — just the polls.
    // Every text reply now gets all three, unconditionally.
    ctx.waitUntil(
      broadcastRoomEvent(env, convId, {
        type: "message",
        conversationId: convId,
        message: msgFrom({
          id: mid,
          conv_id: convId,
          sender_id: botId,
          kind: "TEXT",
          body,
          media: null,
          meta_json: null,
          created_at: created,
          delivered_at: null,
        } as MsgRow),
      }),
    );
    ctx.waitUntil(
      broadcastRoomEvent(env, `user:${userId}`, {
        type: "conv",
        conversationId: convId,
        msg: 1,
        senderId: AI_BOT_ID,
      }),
    );
    ctx.waitUntil(
      pushMessageUnlessHidden(
        env,
        db,
        userId,
        convId,
        {
          type: "message",
          convoId: convId,
          mid,
          kind: "SOLO",
          fromName: "KuchuPuchu AI",
          body,
          kp_chat: convId,
          muted: "0",
        },
        { title: "KuchuPuchu AI", body, channel: "kp_messages_v2" },
      ),
    );
  } catch {
    /* the user's message must never fail because the reply did */
  }
}

async function all<T>(db: D1Database, sql: string, ...binds: unknown[]) {
  return (
    await db
      .prepare(sql)
      .bind(...binds)
      .all()
  ).results as T[];
}
async function one<T>(db: D1Database, sql: string, ...binds: unknown[]) {
  return (await db
    .prepare(sql)
    .bind(...binds)
    .first()) as T | null;
}
async function run(db: D1Database, sql: string, ...binds: unknown[]) {
  const res = await db
    .prepare(sql)
    .bind(...binds)
    .run();
  return res?.meta?.changes ?? 0;
}

/** Escapes LIKE metacharacters so a search for "%" is a literal percent. */
function likeTerm(q: string) {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

const ESCAPED_LIKE = " ESCAPE '\\'";
/**
 * SQLite bails out with "LIKE or GLOB pattern too complex" once a pattern
 * carries enough wildcards/escapes — that was firing in production (13 rows in
 * error_log from the user-search endpoints) and the user just saw an empty
 * search. instr() is a plain substring test: no pattern engine, no complexity
 * limit, and backslashes/percent signs in a query stop needing escaping.
 */
const instrLike = (col: string) => `instr(lower(${col}), ?) > 0`;
/** The bound value for instrLike(): a plain needle, no % wrapping, no
 *  escaping — both search routes already trim + lowercase the query. */
const instrTerm = (q: string) => q.trim().toLowerCase().slice(0, 64);

/** Content types we are willing to serve back out of R2 / data URLs. */
const SAFE_MEDIA_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "audio/mpeg",
  "audio/mp4",
  "audio/aac",
  "audio/ogg",
  "audio/wav",
  // A browser's MediaRecorder only offers webm/opus (Chrome, Edge, Firefox) or
  // mp4/aac (Safari), so a voice note recorded on the web arrives as
  // audio/webm. Without it here the note is stored and served as an opaque
  // download: the phone's MediaPlayer would still sniff the container, but a
  // browser `<audio>` handed `application/octet-stream` refuses to play, and
  // the row's own type stops describing its bytes. webm is a media container,
  // not executable markup — `video/webm` has been on this list all along.
  "audio/webm",
  "video/mp4",
  "video/webm",
  "application/pdf",
  "text/plain",
  "application/octet-stream",
]);

/**
 * Anything not on the allowlist is stored and served as a generic binary
 * download. Without this an uploader could store `text/html` (or `image/svg+xml`)
 * and have the API origin serve executable markup back to a browser.
 */
function safeMediaType(raw: string | null | undefined): string {
  const t = String(raw || "")
    .split(";")[0]!
    .trim()
    .toLowerCase()
    .slice(0, 100);
  return SAFE_MEDIA_TYPES.has(t) ? t : "application/octet-stream";
}

const ALLOWED_MESSAGE_KINDS = new Set(["TEXT", "STICKER", "IMAGE", "FILE"]);
const ALLOWED_STATUS_KINDS = new Set(["TEXT", "IMAGE", "VIDEO"]);
const FILE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,200}$/;

// r76-18 (owner item 6): the GIF CDNs the worker may fetch for a send. The
// phone hands the Tenor/Giphy URL and the worker pulls the bytes itself —
// the gif rides the bucket like any other media, never a phone download.
const GIF_FETCH_HOSTS = new Set([
  "media.tenor.com",
  "c.tenor.com",
  "www.tenor.com",
  "tenor.com",
  "media.giphy.com",
  "i.giphy.com",
  "media0.giphy.com",
  "media1.giphy.com",
  "media2.giphy.com",
  "media3.giphy.com",
  "media4.giphy.com",
  "media5.giphy.com",
]);
function safeGifUrl(value: string): string | null {
  try {
    const u = new URL(value);
    if (u.protocol !== "https:") return null;
    return GIF_FETCH_HOSTS.has(u.hostname) ? u.toString() : null;
  } catch {
    return null;
  }
}

const SAFE_DATA_URL =
  /^data:(image\/(?:jpeg|png|webp|gif)|audio\/(?:mpeg|mp4|aac|ogg|wav)|video\/(?:mp4|webm));base64,/i;

/** True only for inline data URLs whose mime type cannot execute in a browser. */
function isSafeDataUrl(value: string) {
  return SAFE_DATA_URL.test(value);
}

/** Extra headers on every media response so browsers never sniff into HTML. */
function mediaHeaders(contentType: string, disposition: string) {
  return {
    "content-type": contentType,
    "x-content-type-options": "nosniff",
    "content-disposition": disposition,
    "cache-control": "private, max-age=604800",
    "access-control-allow-origin": "*",
  };
}

/**
 * Small per-isolate token bucket, used on the unauthenticated endpoints.
 * Workers isolates are short-lived and not shared globally, so this is a
 * speed bump rather than a hard quota — but it stops a single client from
 * grinding through passwords or mass-registering accounts.
 */
const rateBuckets = new Map<string, { tokens: number; stamp: number }>();

function rateLimit(key: string, capacity: number, refillPerMinute: number) {
  const now = Date.now();
  const bucket = rateBuckets.get(key) ?? { tokens: capacity, stamp: now };
  bucket.tokens = Math.min(
    capacity,
    bucket.tokens + ((now - bucket.stamp) / 60_000) * refillPerMinute,
  );
  bucket.stamp = now;
  if (bucket.tokens < 1) {
    rateBuckets.set(key, bucket);
    // The header matters: without Retry-After a 429 is indistinguishable (to the
    // app) from any other error, so the poll loop came back 2 seconds later and
    // burned the same budget again.
    fail(429, "Too many attempts. Wait a minute and try again.", "RATE_LIMITED", "60");
  }
  bucket.tokens -= 1;
  rateBuckets.set(key, bucket);
  // The map has to stay bounded, but `clear()` was an attack on the limiter
  // itself: anyone could flood 5000 synthetic keys (the key is the client IP,
  // spoofable per-request through the header fallback) and wipe every real
  // bucket, resetting all brute-force counters at will. Purge stale entries
  // first, then evict the oldest ones — a full reset is never reachable.
  if (rateBuckets.size > 5_000) {
    const stamp = Date.now();
    for (const [k, b] of rateBuckets) {
      if (stamp - b.stamp > 10 * 60_000) rateBuckets.delete(k);
    }
    while (rateBuckets.size > 4_000) {
      const oldest = rateBuckets.keys().next();
      if (oldest.done) break;
      rateBuckets.delete(oldest.value as string);
    }
  }
}

/**
 * M2 (audit 2026-09-21): the GLOBAL side of rate limiting. rateLimit() above
 * is per-isolate (each edge isolate keeps its own buckets), so a caller
 * spread over many isolates gets cap x isolates. This is a fixed-window
 * counter in D1 — every isolate reads/writes the same row, so the cap holds
 * globally. Callers keep their in-memory check first (cheap, precise,
 * refilling) and add this as the backstop with 2x headroom, so single-
 * isolate bursts still feel the smooth bucket while floods die globally.
 * D1 is single-writer, so the read-modify-write below cannot interleave.
 */
/**
 * Owner round 34 (D1 write burn): the caps whose counter may be written
 * every 10th hit instead of every hit. Only roomy, round-numbered caps are
 * listed — a cap of 60/90/120/300/600 still trips on exactly the same
 * request as before, because the counter is written on every multiple of 10
 * and therefore lands on the cap itself. The tight caps (8, 10, 20, 30, 40)
 * stay exact: they are the anti-brute-force and anti-enumeration limits.
 */
const SAMPLED_RATE_LIMIT_CAPS = new Set([60, 90, 120, 300, 600]);

async function rateLimitGlobal(db: D1Database, key: string, cap: number) {
  const window = Math.floor(Date.now() / 60_000);
  const row = await one<{ count: number }>(
    db,
    "SELECT count FROM rate_limits WHERE key = ? AND window = ?",
    key,
    window,
  );
  const count = row?.count ?? 0;
  if (count >= cap) {
    fail(429, "Too many attempts. Wait a minute and try again.", "RATE_LIMITED", "60");
  }
  // Owner round 34 (D1 write burn): this counter used to be written on EVERY
  // call, so a 600/min route wrote 600 rows a minute into D1 — one of the
  // largest row-write consumers on the read paths.
  //
  // The write is now sampled, but ONLY for the roomy, round-numbered caps
  // (60, 90, 120, 300, 600 …): the row is written on the first hit of a
  // window and then on every 10th hit, so the stored counter still lands
  // exactly on the cap and the limit trips on exactly the same request as
  // before — the counter is never behind by more than 9, and because the
  // write happens on every multiple of 10, a round cap is still reached on
  // the very hit that reached it.
  //
  // The TIGHT caps (8, 10, 20, 30, 40 …) are the anti-brute-force and
  // anti-enumeration ones (per phone number, per IP). They keep counting
  // every single hit: a 20-hit phone cap must not become a 29-hit one.
  if (SAMPLED_RATE_LIMIT_CAPS.has(cap) && count > 0 && (count + 1) % 10 !== 0) return;
  await run(
    db,
    "INSERT OR REPLACE INTO rate_limits (key, window, count) VALUES (?, ?, ?)",
    key,
    window,
    count + 1,
  );
}

/** Best-effort client key for rate limiting (CF-Connecting-IP on Cloudflare). */
function clientIp(request: Request) {
  return (
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "unknown"
  );
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/* ---------------- realm-aware identity (phase R2, plan §13.2/§13.3) --------
 *
 * Two account realms share one network:
 *   kp = KuchuPuchu-origin account (this core's existing population);
 *   vx = VintoxBd website-origin account (provisioned by Laravel's signature).
 *
 * `origin_realm` is IMMUTABLE: it is read from the stored row — or, for a
 * brand-new website account, from Laravel's signed assertion that creates it —
 * and never from a request body, device, username, phone or email. Handles are
 * unique PER REALM, so KP/@rahim and VX/@rahim coexist; the pair
 * (realm, handle) is a directory address, never the primary key.
 */

type OriginRealm = "kp" | "vx";

/** Stored realm of a row. Anything unknown or legacy reads as kp. */
function realmOf(row: { origin_realm?: string | null }): OriginRealm {
  return row.origin_realm === "vx" ? "vx" : "kp";
}

/**
 * The student-panel allowlist (plan §13.3, phase R3). Every entry must be a
 * bare origin — scheme, host, optional port, NO path, NO credentials and NO
 * wildcard — because it is used both as a CSP `frame-ancestors` value and as
 * the `targetOrigin` of a postMessage. Anything malformed is dropped rather
 * than trusted: a typo must not silently become an open frame policy.
 */
function panelOrigins(env: Env): string[] {
  const raw = env.PANEL_ORIGINS ?? "";
  const out: string[] = [];
  for (const piece of raw.split(",")) {
    // Anchored on the whole entry, so a wildcard, a path, a query or an
    // embedded credential cannot survive: only scheme://host[:port] matches.
    const parsed = /^(https?):\/\/([a-z0-9.-]+)(:\d{1,5})?$/i.exec(piece.trim());
    if (!parsed) continue;
    const scheme = parsed[1]!.toLowerCase();
    const host = parsed[2]!.toLowerCase();
    // Plain http is a local-development affordance only.
    if (scheme === "http" && host !== "localhost" && host !== "127.0.0.1") continue;
    const origin = `${scheme}://${host}${parsed[3] ?? ""}`;
    if (!out.includes(origin)) out.push(origin);
  }
  return out;
}

function isRealm(value: unknown): value is OriginRealm {
  return value === "kp" || value === "vx";
}

/** Owner-approved handle policy (2026-10-14): lowercase a-z 0-9 _, 3–20. */
const HANDLE_RE = /^[a-z0-9_]{3,20}$/;

/** Normalize a requested handle; null when it can never be one. */
function handleFrom(value: unknown): string | null {
  const h = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/^@/, "");
  return HANDLE_RE.test(h) ? h : null;
}

type HandleRefusal = "invalid" | "reserved" | "taken";

const HANDLE_REFUSAL_MESSAGES: Record<HandleRefusal, string> = {
  invalid: "Usernames are 3-20 characters: lowercase letters, numbers, underscore.",
  reserved: "That username is reserved.",
  taken: "That username is taken.",
};

/**
 * One place decides whether `handle` may be used inside `realm` — the edit
 * screen, the website bridge and any future admin tool all call it, so the
 * rules can never disagree. `selfId` exempts the caller's own handle, so
 * re-saving an unchanged username is not "taken".
 */
async function handleRefusal(
  db: D1Database,
  handle: string,
  realm: OriginRealm,
  selfId: string | null,
): Promise<HandleRefusal | null> {
  const h = handleFrom(handle);
  if (!h) return "invalid";
  const reserved = await one(
    db,
    "SELECT handle FROM reserved_handles WHERE handle = ? AND realm IN (?, '*')",
    h,
    realm,
  );
  if (reserved) return "reserved";
  const taken = selfId
    ? await one(
        db,
        "SELECT id FROM users WHERE username = ? AND origin_realm = ? AND id != ?",
        h,
        realm,
        selfId,
      )
    : await one(db, "SELECT id FROM users WHERE username = ? AND origin_realm = ?", h, realm);
  return taken ? "taken" : null;
}

/* ---------------- account linking (phase R2, plan §13.2) --------------------
 *
 * A website account and an app account may be linked ONLY by this ceremony:
 *
 *   initiate (signed-in client A)  ->  short code + HMAC signature + deep link
 *   authenticate on the other side ->  lookup shows BOTH identities + the
 *                                      permissions being requested
 *   explicit approve                ->  one ACTIVE identity_links row + audit
 *
 * The code is single-use (approving flips the row's status), expires in ten
 * minutes, is bound to the initiating account and the target realm, and can be
 * presented either as the human code or as (approval id + HMAC signature) from
 * the deep link. Nothing about a profile is merged, copied or replaced: the two
 * accounts keep their own handle, name, avatar and — above all — their own
 * immutable origin realm.
 */

const LINK_APPROVAL_TTL_MS = 10 * 60_000;
/** 8 chars from a 32-symbol alphabet: no I/L/O/0/1 to survive being read aloud. */
const LINK_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** What a link is FOR — shown on the approval screen before anyone agrees. */
const LINK_PERMISSIONS = [
  {
    key: "enrolments",
    label: "See the courses and batches this website account bought",
  },
  {
    key: "classroom",
    label: "Join those live classes and record attendance",
  },
] as const;

let linkKeyCache: { source: string; key: CryptoKey } | null = null;

/**
 * Purpose-bound subkey: HMAC-SHA256(bridge key, "vintoxbd/link-approval/v1").
 * The ceremony therefore never signs with the bridge key itself, yet needs no
 * second operator secret. Absent bridge key ⇒ linking is 503 (fail-closed).
 */
async function linkApprovalKey(env: Env): Promise<CryptoKey | null> {
  const source = env.LARAVEL_BRIDGE_KEY;
  if (!source) return null;
  if (linkKeyCache && linkKeyCache.source === source) return linkKeyCache.key;
  const raw = base64UrlDecode(source);
  if (!raw || raw.length < 32) return null;
  try {
    const base = await crypto.subtle.importKey(
      "raw",
      raw,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const derived = await crypto.subtle.sign(
      "HMAC",
      base,
      new TextEncoder().encode("vintoxbd/link-approval/v1"),
    );
    const key = await crypto.subtle.importKey(
      "raw",
      derived,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
    linkKeyCache = { source, key };
    return key;
  } catch {
    return null;
  }
}

type LinkApprovalRow = {
  id: string;
  code_hash: string;
  initiator_id: string;
  initiator_realm: string;
  target_realm: string;
  status: string;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
  approved_by: string | null;
};

type IdentityLinkRow = {
  id: string;
  pair_key: string;
  a_user_id: string;
  b_user_id: string;
  a_realm: string;
  b_realm: string;
  status: string;
  created_at: string;
  revoked_at: string | null;
  revoked_by: string | null;
};

function randomLinkCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return [...bytes].map((b) => LINK_CODE_ALPHABET[b % LINK_CODE_ALPHABET.length]).join("");
}

const LINK_OTP_TTL_MS = 10 * 60_000;

/** "Try Another way": the 4-digit code the website asks for. Salted by the
 * row id, so the stored hash is useless for testing other rows' codes. */
function randomLinkOtp(): string {
  return String((crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) % 10_000).padStart(4, "0");
}

type LinkOtpRow = {
  id: string;
  initiator_id: string;
  kp_user_id: string;
  code_hash: string;
  status: string;
  attempts: number;
  created_at: string;
  expires_at: string;
  verified_at: string | null;
  used_at: string | null;
};

/**
 * The OTP courier: a plain message from the official "KuchuPuchu" account
 * plus the ordinary message push — the same pipeline (and the same
 * lock-screen hygiene: the code never rides the push body) as the sign-in
 * code. Failure here must not fail the request that minted the code.
 */
async function sendLinkOtpMessage(
  env: Env,
  db: D1Database,
  ctx: ExecutionContext,
  kpUserId: string,
  vxName: string,
  code: string,
  otpId: string,
  expiresAt: string,
  origin: { device: string | null; ip: string | null; place: string | null },
): Promise<void> {
  try {
    const botId = await ensureOfficialBot(db);
    const convId = await officialBotConvId(db, botId, kpUserId);
    const mid = id();
    const created = nowIso();
    // Owner 2026-10-30: the OTP lands as a structured card (mockup:
    // title, big code pill with a copy button, Device / IP Location /
    // Requested At rows). The code rides the card meta only — the row
    // body and the push stay code-free, same hygiene as the sign-in code.
    const compact = "🔗 Your Login OTP · VintoxBd link code";
    const meta = {
      otp: code,
      otpId,
      vxName,
      device: origin.device,
      ip: origin.ip,
      place: origin.place,
      expiresAt,
      time: created,
    };
    await run(
      db,
      `INSERT INTO messages (id, conv_id, sender_id, kind, body, meta_json, created_at)
       VALUES (?, ?, ?, 'LINK_OTP', ?, ?, ?)`,
      mid,
      convId,
      botId,
      compact,
      JSON.stringify(meta),
      created,
    );
    await run(
      db,
      "UPDATE conversations SET last_message_at = ?, last_message = ? WHERE id = ?",
      created,
      compact,
      convId,
    );
    await run(
      db,
      "UPDATE members SET unread = unread + 1 WHERE conv_id = ? AND user_id = ?",
      convId,
      kpUserId,
    );
    const message = msgFrom({
      id: mid,
      conv_id: convId,
      sender_id: botId,
      kind: "LINK_OTP",
      body: compact,
      media: null,
      meta_json: JSON.stringify(meta),
      created_at: created,
      delivered_at: null,
    } as MsgRow);
    ctx.waitUntil(
      broadcastRoomEvent(env, convId, { type: "message", conversationId: convId, message }),
    );
    ctx.waitUntil(
      broadcastRoomEvent(env, `user:${kpUserId}`, { type: "conv", conversationId: convId, msg: 1 }),
    );
    ctx.waitUntil(
      pushMessageUnlessHidden(
        env,
        db,
        kpUserId,
        convId,
        {
          type: "message",
          convoId: convId,
          mid,
          kind: "SOLO",
          fromName: "KuchuPuchu · Security",
          body: "🔗 Your VintoxBd link code is in this chat",
          kp_chat: convId,
          muted: "0",
        },
        {
          title: "KuchuPuchu · Security",
          body: "🔗 Your VintoxBd link code is in this chat",
          channel: "kp_messages_v2",
        },
      ),
    );
  } catch {
    /* the code row already exists; the website can mint a fresh one */
  }
}

/**
 * The website's core (it has no access to the app's chats) asks this API, which
 * holds them, to find a KuchuPuchu account and to put a link code into its chat.
 * Both calls are server-to-server; the caller has already decided who may ask.
 */
async function linkOtpInternal(
  env: Env,
  ctx: ExecutionContext,
  action: string,
  body: Record<string, unknown> | null,
): Promise<Response> {
  const bad = (message: string) => json({ error: { code: "BAD_TARGET", message } }, 400);
  if (!body) return bad("Invalid request.");
  const db = env.DB;
  if (action === "lookup") {
    const phoneIn = typeof body.phone === "string" ? body.phone.trim() : "";
    const nameIn = typeof body.username === "string" ? body.username.trim() : "";
    if (!!phoneIn === !!nameIn) return bad("Give a phone number or a username.");
    let target: UserRow | null = null;
    if (phoneIn) {
      let phone: string;
      try {
        phone = normalizePhone(phoneIn);
      } catch {
        return json(
          { error: { code: "NOT_FOUND", message: "No KuchuPuchu account matches that." } },
          404,
        );
      }
      target = await one<UserRow>(
        db,
        "SELECT * FROM users WHERE phone_e164 = ? AND COALESCE(origin_realm, 'kp') = 'kp' AND COALESCE(auth_status, 'ACTIVE') = 'ACTIVE'",
        phone,
      );
    } else {
      const handle = nameIn.replace(/^@/, "").toLowerCase();
      if (!/^[a-z0-9_]{3,30}$/.test(handle)) return bad("That username doesn't look right.");
      // Handles are unique per realm, so only the KuchuPuchu one is asked for.
      target = await one<UserRow>(
        db,
        "SELECT * FROM users WHERE username = ? AND COALESCE(origin_realm, 'kp') = 'kp' AND COALESCE(auth_status, 'ACTIVE') = 'ACTIVE'",
        handle,
      );
    }
    if (!target)
      return json(
        { error: { code: "NOT_FOUND", message: "No KuchuPuchu account matches that." } },
        404,
      );
    const avatar =
      target.avatar_url && target.avatar_url.length <= 80_000 ? target.avatar_url : null;
    return json({
      user: {
        id: target.id,
        username: target.username,
        displayName: target.display_name,
        avatarUrl: avatar,
      },
    });
  }
  if (action === "deliver") {
    const kpUserId = String(body.kpUserId ?? "");
    const otpId = String(body.otpId ?? "");
    const code = String(body.code ?? "");
    const expiresAt = String(body.expiresAt ?? "");
    if (
      !/^[A-Za-z0-9_-]{1,128}$/.test(kpUserId) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(otpId) ||
      !/^\d{4}$/.test(code) ||
      !Number.isFinite(Date.parse(expiresAt))
    )
      return bad("Invalid request.");
    const target = await one<UserRow>(
      db,
      "SELECT * FROM users WHERE id = ? AND COALESCE(origin_realm, 'kp') = 'kp'",
      kpUserId,
    );
    if (!target)
      return json(
        { error: { code: "NOT_FOUND", message: "No KuchuPuchu account matches that." } },
        404,
      );
    const origin = (body.origin ?? {}) as Record<string, unknown>;
    const cap = (value: unknown, n: number) =>
      typeof value === "string" ? value.slice(0, n) || null : null;
    await sendLinkOtpMessage(
      env,
      db,
      ctx,
      target.id,
      String(body.vxName ?? "").slice(0, 60) || "A VintoxBd user",
      code,
      otpId,
      expiresAt,
      { device: cap(origin.device, 120), ip: cap(origin.ip, 64), place: cap(origin.place, 120) },
    );
    return json({ delivered: true });
  }
  return json({ error: { code: "NOT_FOUND", message: "Not found." } }, 404);
}

/** Canonical pair key: sorted ids, so a pair has exactly one representation. */
function linkPairKey(a: string, b: string): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

/** What the HMAC covers — every field that decides who may link to whom. */
function linkSignaturePayload(row: {
  id: string;
  code_hash: string;
  initiator_id: string;
  initiator_realm: string;
  target_realm: string;
  expires_at: string;
}): string {
  return [
    row.id,
    row.code_hash,
    row.initiator_id,
    row.initiator_realm,
    row.target_realm,
    row.expires_at,
  ].join("|");
}

async function linkSignature(key: CryptoKey, payload: string): Promise<string> {
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return base64UrlEncode(new Uint8Array(sig));
}

/** The public shape of an account inside a ceremony screen or a link list. */
/**
 * The roles this account provably holds, as the plan's summary spells them
 * (plan §13.14). Nothing here is inferred from a client: a Laravel-bridge
 * account IS a website student, and a linked app account INHERITS that side
 * through the link (§13.2: "link to inherit private VintoxBd enrolments and
 * class access"). The moderator flag is the core's own.
 */
function rolesOf(row: UserRow): string[] {
  const roles: string[] = [];
  if (row.bridge_subject || Number(row.linked ?? 0) === 1) roles.push("student");
  if (row.moderator) roles.push("moderator");
  return roles;
}

/**
 * The normalized identity summary every API/event shape that names an identity
 * carries (plan §13.14): `{id, origin_realm, username, display_name, avatar,
 * roles, linked}`. `avatar` is the authorized media REFERENCE (the avatarRef
 * token the clients cache per version), never a blob; `linked` is the
 * cross-realm link state, kept on the row so no list pays a join for it.
 */
function identitySummary(row: UserRow, avatar: string | null) {
  return {
    id: row.id,
    origin_realm: realmOf(row),
    username: row.username,
    display_name: row.display_name,
    avatar,
    roles: rolesOf(row),
    linked: Number(row.linked ?? 0) === 1,
  };
}

function identityOf(row: UserRow) {
  const realm = realmOf(row);
  return {
    // The plan's summary first, then the camelCase aliases the clients
    // already speak (removing either would break a shipped surface).
    ...identitySummary(row, null),
    communicationId: row.id,
    displayName: row.display_name,
    originRealm: realm,
  };
}

function linkStatusOf(row: LinkApprovalRow, now = Date.now()): string {
  if (row.status === "PENDING" && Date.parse(row.expires_at) <= now) return "EXPIRED";
  return row.status;
}

/** Every ACTIVE link this account is part of, with the counterpart identity. */
async function linkList(db: D1Database, uid: string) {
  const rows = await all<IdentityLinkRow>(
    db,
    "SELECT * FROM identity_links WHERE status = 'ACTIVE' AND (a_user_id = ? OR b_user_id = ?) ORDER BY created_at",
    uid,
    uid,
  );
  if (rows.length === 0) return [];
  const otherIds = rows.map((r) => (r.a_user_id === uid ? r.b_user_id : r.a_user_id));
  const rowsUsers = await all<UserRow>(
    db,
    `SELECT * FROM users WHERE id IN (${inSql(otherIds.length)})`,
    ...otherIds,
  );
  const byId = new Map(rowsUsers.map((u) => [u.id, u]));
  return rows.map((r) => {
    const other = byId.get(r.a_user_id === uid ? r.b_user_id : r.a_user_id);
    return {
      id: r.id,
      createdAt: r.created_at,
      counterpart: other ? identityOf(other) : null,
      permissions: LINK_PERMISSIONS.map((p) => p.key),
    };
  });
}

/** The one ACTIVE link of this account, if any (one per account by design). */
async function linkRowFor(db: D1Database, uid: string) {
  return one<IdentityLinkRow>(
    db,
    "SELECT * FROM identity_links WHERE status = 'ACTIVE' AND (a_user_id = ? OR b_user_id = ?) LIMIT 1",
    uid,
    uid,
  );
}

/* ---------------- classroom entitlement bridge (phase R7) ------------------ */

type ClassroomIdentity = {
  kpUserId: string;
  vxCommunicationId: string;
  websiteSubject: string;
  actorCommunicationId: string;
  actorRealm: OriginRealm;
};

let classroomKeyCache: { source: string; key: CryptoKey } | null = null;

/** Purpose-separated from every other use of Laravel's bridge root key. */
async function classroomBridgeKey(env: Env): Promise<CryptoKey | null> {
  const source = env.LARAVEL_BRIDGE_KEY;
  if (!source) return null;
  if (classroomKeyCache?.source === source) return classroomKeyCache.key;
  const raw = base64UrlDecode(source);
  if (!raw || raw.length < 32) return null;
  try {
    const base = await crypto.subtle.importKey(
      "raw",
      raw,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const derived = await crypto.subtle.sign(
      "HMAC",
      base,
      new TextEncoder().encode("vintoxbd/classroom-bridge/v1"),
    );
    const key = await crypto.subtle.importKey(
      "raw",
      derived,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    classroomKeyCache = { source, key };
    return key;
  } catch {
    return null;
  }
}

function dedicatedTurnConfigured(env: Env): boolean {
  const cloudflare = !!env.TURN_KEY_ID && !!env.TURN_API_TOKEN;
  const urls = String(env.TURN_URLS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => /^turns?:/i.test(value));
  const staticallyProvisioned =
    urls.length > 0 &&
    !!String(env.TURN_USERNAME ?? "").trim() &&
    !!String(env.TURN_CREDENTIAL ?? "").trim();
  return cloudflare || staticallyProvisioned;
}

function classroomOrigin(env: Env): string | null {
  const raw = (env.LARAVEL_CLASSROOM_ORIGIN ?? "").trim().replace(/\/$/, "");
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
    if (
      (parsed.protocol !== "https:" && !(local && parsed.protocol === "http:")) ||
      parsed.pathname !== "/"
    )
      return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/** Resolve classroom authority only through an ACTIVE cross-realm link. */
async function classroomIdentity(db: D1Database, me: UserRow): Promise<ClassroomIdentity | null> {
  const myRealm = realmOf(me);
  if (myRealm === "vx" && me.bridge_subject) {
    return {
      kpUserId: me.id,
      vxCommunicationId: me.id,
      websiteSubject: me.bridge_subject,
      actorCommunicationId: me.id,
      actorRealm: "vx",
    };
  }
  if (myRealm !== "kp") return null;
  const link = await linkRowFor(db, me.id);
  if (!link) return null;
  const otherId = link.a_user_id === me.id ? link.b_user_id : link.a_user_id;
  const vx = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", otherId);
  if (!vx || realmOf(vx) !== "vx" || !vx.bridge_subject) return null;
  return {
    kpUserId: me.id,
    vxCommunicationId: vx.id,
    websiteSubject: vx.bridge_subject,
    actorCommunicationId: me.id,
    actorRealm: "kp",
  };
}

async function classroomAssertion(
  env: Env,
  identity: ClassroomIdentity,
  method: string,
  path: string,
): Promise<string | null> {
  const key = await classroomBridgeKey(env);
  if (!key) return null;
  const issued = Date.now();
  const claims = {
    iss: "vintoxbd-comm-core",
    aud: "vintoxbd-classroom",
    method: method.toUpperCase(),
    path,
    iat: issued,
    exp: issued + 45_000,
    nonce: base64UrlEncode(crypto.getRandomValues(new Uint8Array(24))),
    websiteSubject: identity.websiteSubject,
    vxCommunicationId: identity.vxCommunicationId,
    actorCommunicationId: identity.actorCommunicationId,
    actorRealm: identity.actorRealm,
  };
  const encoded = base64UrlEncode(new TextEncoder().encode(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(encoded));
  return `${encoded}.${base64UrlEncode(new Uint8Array(signature))}`;
}

async function classroomUpstream(
  env: Env,
  identity: ClassroomIdentity,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: Json,
): Promise<Json> {
  const origin = classroomOrigin(env);
  const assertion = await classroomAssertion(env, identity, method, path);
  if (!origin || !assertion)
    fail(503, "Classroom access is not configured.", "CLASSROOM_UNAVAILABLE");
  let response: Response;
  try {
    response = await fetch(`${origin}${path}`, {
      method,
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "x-vintox-classroom-assertion": assertion!,
      },
      ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    fail(503, "The classroom service is temporarily unavailable.", "CLASSROOM_UNAVAILABLE");
  }
  const data = (await response!.json().catch(() => ({}))) as Json;
  if (!response!.ok) {
    const upstreamMessage =
      typeof data.message === "string" ? data.message : "Classroom access was refused.";
    fail(response!.status, upstreamMessage, `CLASSROOM_${response!.status}`);
  }
  return data;
}

async function classroomBinaryUpstream(
  env: Env,
  identity: ClassroomIdentity,
  path: string,
): Promise<Response> {
  const origin = classroomOrigin(env);
  const assertion = await classroomAssertion(env, identity, "GET", path);
  if (!origin || !assertion)
    fail(503, "Classroom access is not configured.", "CLASSROOM_UNAVAILABLE");
  let response: Response;
  try {
    response = await fetch(`${origin}${path}`, {
      headers: {
        accept: "application/octet-stream",
        "x-vintox-classroom-assertion": assertion!,
      },
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    fail(503, "The classroom material is temporarily unavailable.", "CLASSROOM_UNAVAILABLE");
  }
  if (!response!.ok) {
    const text = await response!.text();
    let message = "The classroom material could not be downloaded.";
    try {
      const data = JSON.parse(text) as Json;
      if (typeof data.message === "string") message = data.message;
    } catch {}
    fail(response!.status, message, `CLASSROOM_${response!.status}`);
  }
  const headers = new Headers({
    "content-type": response!.headers.get("content-type") || "application/octet-stream",
    "content-disposition":
      response!.headers.get("content-disposition") || 'attachment; filename="class-material"',
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  });
  const length = response!.headers.get("content-length");
  if (length && /^\d+$/.test(length)) headers.set("content-length", length);
  return new Response(response!.body, { status: 200, headers });
}

/** Cache is a managed navigation projection, never an entitlement oracle. */
async function syncManagedClassrooms(
  db: D1Database,
  identity: ClassroomIdentity,
  payload: Json,
): Promise<void> {
  const classes = Array.isArray(payload.classes) ? payload.classes : [];
  const syncedAt = nowIso();
  const ids: string[] = [];
  const statements: D1PreparedStatement[] = [];
  for (const value of classes) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const row = value as Json;
    const classId = String(row.id ?? "");
    if (!/^\d{1,20}$/.test(classId)) continue;
    ids.push(classId);
    statements.push(
      db
        .prepare(
          `INSERT INTO managed_classrooms
             (kp_user_id, class_id, vx_communication_id, website_subject, payload_json, synced_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(kp_user_id, class_id) DO UPDATE SET
             vx_communication_id = excluded.vx_communication_id,
             website_subject = excluded.website_subject,
             payload_json = excluded.payload_json,
             synced_at = excluded.synced_at`,
        )
        .bind(
          identity.kpUserId,
          classId,
          identity.vxCommunicationId,
          identity.websiteSubject,
          JSON.stringify(row),
          syncedAt,
        ),
    );
  }
  statements.push(
    ids.length
      ? db
          .prepare(
            `DELETE FROM managed_classrooms
              WHERE kp_user_id = ? AND class_id NOT IN (${inSql(ids.length)})`,
          )
          .bind(identity.kpUserId, ...ids)
      : db.prepare("DELETE FROM managed_classrooms WHERE kp_user_id = ?").bind(identity.kpUserId),
  );
  await db.batch(statements);
}

/* ---------------- app identity bridge (phase R2, plan §13.13) ---------------- */

/**
 * Ask the legacy API who a presented session token belongs to.
 *
 * Returns `{ id, username, displayName }` only when the legacy worker itself
 * answers 200 to `GET /api/me` with that token — any other answer, a body of
 * the wrong shape, or a timeout is `null`. The token is never stored, logged or
 * echoed; the client's own claims about who it is are ignored entirely.
 */
async function legacyIdentity(
  origin: string,
  token: string,
): Promise<{ id: string; username: string; displayName: string } | null> {
  let res: Response;
  try {
    res = await fetch(`${origin}/api/me`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(LEGACY_ME_TIMEOUT_MS),
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  let body: Record<string, unknown>;
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
  const user = (body?.user ?? null) as Record<string, unknown> | null;
  const id = String(user?.id ?? "").trim();
  if (!id) return null;
  return {
    id,
    username: String(user?.username ?? "").trim(),
    displayName: String(user?.displayName ?? "").trim(),
  };
}

/**
 * The KP handle an app account gets: the legacy username when this realm can
 * still take it, otherwise a deterministic, policy-valid fallback. The handle
 * is what colleagues see, so it is never guessed from a phone number or a
 * display name — and a legacy rename never renames the account here.
 */
async function appHandle(db: D1Database, legacyUsername: string, subject: string): Promise<string> {
  const wanted = handleFrom(legacyUsername);
  if (wanted && !(await handleRefusal(db, wanted, "kp", null))) return wanted;
  const bare = subject.toLowerCase().replace(/[^a-z0-9]/g, "");
  const base = (wanted ?? `user_${bare.slice(0, 10)}`).slice(0, 17);
  for (let n = 2; n <= 9; n += 1) {
    const candidate = `${base}${n}`.slice(0, 20);
    if (!(await handleRefusal(db, candidate, "kp", null))) return candidate;
  }
  return `kp_${(await sha256Hex(subject)).slice(0, 12)}`;
}

/**
 * Resolve the approval a request refers to: by the 8-character code, or by
 * (id + HMAC signature) when the other client arrived through the deep link.
 * Returns null on any mismatch — never a partially-verified approval.
 */
async function resolveApproval(
  db: D1Database,
  env: Env,
  input: { code?: unknown; id?: unknown; signature?: unknown },
): Promise<LinkApprovalRow | null> {
  const code = String(input.code ?? "")
    .trim()
    .toUpperCase();
  if (code) {
    return one<LinkApprovalRow>(
      db,
      "SELECT * FROM link_approvals WHERE code_hash = ? LIMIT 1",
      await sha256Hex(code),
    );
  }
  const approvalId = String(input.id ?? "");
  const signature = String(input.signature ?? "");
  if (!approvalId || !signature) return null;
  const row = await one<LinkApprovalRow>(
    db,
    "SELECT * FROM link_approvals WHERE id = ? LIMIT 1",
    approvalId,
  );
  if (!row) return null;
  const key = await linkApprovalKey(env);
  if (!key) return null;
  const expected = await linkSignature(key, linkSignaturePayload(row));
  return constantTimeTextEqual(expected, signature) ? row : null;
}

/** Website rows get a synthetic address: the account is owned by Laravel. */
const VX_EMAIL_SUFFIX = "@vx.vintoxbd.invalid";
/** App-bridge accounts are keyed by the LEGACY user id, so their synthetic
 *  email is the hash of that id — deterministic, unique, and never a real
 *  address (nothing may be delivered to it). */
const APP_EMAIL_SUFFIX = "@app.kuchupuchu.invalid";
/** The legacy identity read is on the request path of a sign-in: bounded, and
 *  a timeout is a refusal, never a partial identity. */
const LEGACY_ME_TIMEOUT_MS = 8000;

/* -- Laravel bridge assertions (plan §13.15: signed, short-lived, no password) */

const BRIDGE_AUDIENCE = "vintoxbd-core";
const BRIDGE_MAX_SKEW_MS = 5 * 60_000;

let bridgeKeyCache: { source: string; key: CryptoKey } | null = null;

async function bridgeKey(env: Env): Promise<CryptoKey | null> {
  if (!env.LARAVEL_BRIDGE_KEY) return null;
  if (bridgeKeyCache && bridgeKeyCache.source === env.LARAVEL_BRIDGE_KEY) return bridgeKeyCache.key;
  try {
    const raw = base64UrlDecode(env.LARAVEL_BRIDGE_KEY);
    if (!raw || raw.length < 32) return null;
    const key = await crypto.subtle.importKey(
      "raw",
      raw,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
    bridgeKeyCache = { source: env.LARAVEL_BRIDGE_KEY, key };
    return key;
  } catch {
    return null;
  }
}

type BridgeClaims = {
  sub?: string;
  handle?: string;
  displayName?: string;
  avatarUrl?: string | null;
  aud?: string;
  exp?: number;
  iat?: number;
  /** Plan §13.14: the Laravel class bridge names the communication identity it
   *  is talking about — the opaque core id and the realm it belongs to. Both
   *  are OPTIONAL so a site that has not stored the mapping yet still signs in;
   *  when present they must agree with the account this assertion resolves to,
   *  and a mismatch is refused (never silently ignored). */
  communicationId?: string;
  originRealm?: string;
};

/**
 * Verify `base64url(payload).base64url(HMAC-SHA256(payload))` and its claims.
 * Returns null on ANY doubt — bad shape, bad signature, wrong audience,
 * expired, or minted implausibly far in the future.
 */
async function verifyBridgeAssertion(
  key: CryptoKey,
  assertion: string,
): Promise<(Required<Pick<BridgeClaims, "sub">> & BridgeClaims) | null> {
  const dot = assertion.lastIndexOf(".");
  if (dot <= 0 || dot === assertion.length - 1) return null;
  const payloadText = assertion.slice(0, dot);
  const sigText = assertion.slice(dot + 1);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadText));
  if (!constantTimeTextEqual(base64UrlEncode(new Uint8Array(sig)), sigText)) return null;
  const raw = base64UrlDecode(payloadText);
  if (!raw) return null;
  let claims: BridgeClaims;
  try {
    claims = JSON.parse(new TextDecoder().decode(raw)) as BridgeClaims;
  } catch {
    return null;
  }
  if (!claims || typeof claims.sub !== "string" || !claims.sub) return null;
  if (claims.aud !== BRIDGE_AUDIENCE) return null;
  const now = Date.now();
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp < now)
    return null;
  if (typeof claims.iat === "number" && claims.iat > now + BRIDGE_MAX_SKEW_MS) return null;
  // §13.14: the optional identity claims are shape-checked here; whether they
  // MATCH an account is decided where the account is known (the exchange).
  if (claims.originRealm !== undefined && !isRealm(claims.originRealm)) return null;
  if (
    claims.avatarUrl !== undefined &&
    claims.avatarUrl !== null &&
    (typeof claims.avatarUrl !== "string" ||
      claims.avatarUrl.length > 80_000 ||
      !isSafeDataUrl(claims.avatarUrl))
  )
    return null;
  if (claims.communicationId !== undefined && typeof claims.communicationId !== "string")
    return null;
  return claims as Required<Pick<BridgeClaims, "sub">> & BridgeClaims;
}

/** schema_meta marker for the one-time per-realm uniqueness rebuild. */
const REALM_UNIQ_META_KEY = "users_realm_uniqueness_v1";

function slugFrom(value: string) {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 20);
  return cleaned || "user";
}

/* ---------------- link previews (owner round 32, item 32) ---------------- */

type LinkPreview = {
  ok: boolean;
  url: string;
  host: string;
  title: string | null;
  description: string | null;
  image: string | null;
  siteName: string | null;
};

const LINK_PREVIEW_TTL_MS = 6 * 3600_000;
const LINK_PREVIEW_MISS_TTL_MS = 5 * 60_000;
const LINK_PREVIEW_MAX_BYTES = 1024 * 1024;
const LINK_PREVIEW_TIMEOUT_MS = 4_500;
const LINK_PREVIEW_CACHE_MAX = 300;
const linkPreviewCache = new Map<string, { at: number; data: LinkPreview }>();

/** Loopback / link-local / RFC1918 / bare-name hosts: never fetched from the worker. */
const PRIVATE_HOST_RE =
  /^(localhost|.*\.(local|internal|localhost)|0\.[\d.]+|10\.[\d.]+|127\.[\d.]+|169\.254\.[\d.]+|172\.(1[6-9]|2\d|3[01])\.[\d.]+|192\.168\.[\d.]+)$/i;

/**
 * The URL a preview may be fetched for: http(s) only, a dotted public-looking
 * host (no IPv6 literals, no credentials), never the worker's own host. A bare
 * `www.example.com/x` (the shape the app's link regex also accepts) is read as
 * https. Returns null for anything else — the route answers 400 BAD_LINK.
 */
function linkTarget(raw: string, ownHost: string): URL | null {
  const text = raw.trim().slice(0, 2048);
  if (!text) return null;
  let u: URL;
  try {
    u = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (!u.hostname || !u.hostname.includes(".") || u.hostname.startsWith("[")) return null;
  if (PRIVATE_HOST_RE.test(u.hostname)) return null;
  if (u.username || u.password) return null;
  if (u.host.toLowerCase() === ownHost.toLowerCase()) return null;
  u.hash = "";
  return u;
}

function safeChar(cp: number) {
  return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
}

/** Numeric entities first, then the named few — `&amp;#39;` stays `&#39;` (no double decode). */
function decodeEntities(s: string) {
  const named: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
  };
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => safeChar(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => safeChar(parseInt(d, 10)))
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/gi, (_, n: string) => named[n.toLowerCase()] ?? "");
}

/** `<meta property|name=… content=…>` in either attribute order; first wins. */
function metaMap(html: string) {
  const out = new Map<string, string>();
  const tagRe = /<meta\b([^>]*)>/gi;
  const attrRe = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  let t: RegExpExecArray | null;
  while ((t = tagRe.exec(html))) {
    const attrs = new Map<string, string>();
    let a: RegExpExecArray | null;
    attrRe.lastIndex = 0;
    while ((a = attrRe.exec(t[1]!))) attrs.set(a[1]!.toLowerCase(), a[2] ?? a[3] ?? a[4] ?? "");
    const key = (attrs.get("property") || attrs.get("name") || "").toLowerCase();
    const content = attrs.get("content");
    if (key && content != null && !out.has(key))
      out.set(key, decodeEntities(content).replace(/\s+/g, " ").trim());
  }
  return out;
}

/** Reads the document only as far as `</head>` (or the byte cap), then cancels. */
async function readHead(res: Response, max: number) {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8");
  let text = "";
  let total = 0;
  while (total < max) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    const chunk = decoder.decode(value, { stream: true });
    // Only the fresh tail is scanned (plus a few bytes of overlap for a tag
    // split across two chunks) — a 700 KB head (YouTube) must not be
    // re-scanned from the start on every chunk.
    const tail = text.slice(-12) + chunk;
    text += chunk;
    if (/<\/head\s*>/i.test(tail)) break;
  }
  await reader.cancel().catch(() => {});
  return text;
}

const stripWww = (host: string) => host.replace(/^www\./i, "");

const LINK_IMAGE_MAX_BYTES = 2 * 1024 * 1024;

/** The whole body, or null once it exceeds [max] (the read stops there). */
async function readCapped(res: Response, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > max) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array(new ArrayBuffer(0));
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

/**
 * Open Graph card for a link: the worker fetches the page — never the phone,
 * so the link's host does not learn every reader's IP and one fetch serves
 * everyone through the cache — and reads at most the head. A direct image URL
 * becomes an image-only card. Failures are a plain `ok: false` shell (the app
 * shows the bare link), remembered briefly so a dead page is not re-fetched by
 * every bubble that scrolls past.
 */
async function linkPreview(target: URL): Promise<LinkPreview> {
  const key = target.href;
  const hit = linkPreviewCache.get(key);
  if (hit && Date.now() - hit.at < LINK_PREVIEW_TTL_MS) return hit.data;
  const base: LinkPreview = {
    ok: false,
    url: key,
    host: stripWww(target.hostname),
    title: null,
    description: null,
    image: null,
    siteName: null,
  };
  let data = base;
  try {
    const res = await fetch(key, {
      redirect: "follow",
      signal: AbortSignal.timeout(LINK_PREVIEW_TIMEOUT_MS),
      headers: {
        "user-agent":
          "Mozilla/5.0 (compatible; KuchuPuchuBot/1.0; +https://github.com/rabbihossainltd1/KuchuPuchu)",
        accept: "text/html,application/xhtml+xml;q=0.9,image/*;q=0.5,*/*;q=0.1",
        "accept-language": "en",
      },
    });
    const type = (res.headers.get("content-type") || "").toLowerCase();
    const final = new URL(res.url || key);
    if (res.ok && type.startsWith("image/")) {
      await res.body?.cancel();
      data = {
        ...base,
        ok: final.protocol === "https:",
        host: stripWww(final.hostname),
        title: decodeURIComponent(final.pathname.split("/").pop() || "") || base.host,
        image:
          final.protocol === "https:"
            ? `/api/link-image?url=${encodeURIComponent(final.href)}`
            : null,
      };
    } else if (res.ok && (type.startsWith("text/html") || type.startsWith("application/xhtml"))) {
      const html = await readHead(res, LINK_PREVIEW_MAX_BYTES);
      const meta = metaMap(html);
      const pick = (...keys: string[]) => {
        for (const k of keys) {
          const v = meta.get(k);
          if (v) return v;
        }
        return null;
      };
      const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
      const title =
        (
          pick("og:title", "twitter:title") ??
          (titleTag ? decodeEntities(titleTag).replace(/\s+/g, " ").trim() : null)
        )?.slice(0, 140) || null;
      const description =
        pick("og:description", "twitter:description", "description")?.slice(0, 220) || null;
      const rawImage = pick(
        "og:image:secure_url",
        "og:image",
        "twitter:image",
        "twitter:image:src",
      );
      let image: string | null = null;
      if (rawImage) {
        try {
          const iu = new URL(rawImage, final);
          // The phone loads the picture through the worker (see
          // /api/link-image) — never from the page's host — so a card cannot
          // be used to learn who opened the chat.
          if (iu.protocol === "https:" && iu.href.length <= 1024)
            image = `/api/link-image?url=${encodeURIComponent(iu.href)}`;
        } catch {
          /* unusable image url: card without a picture */
        }
      }
      data = {
        ok: title != null || image != null,
        url: key,
        host: stripWww(final.hostname),
        title,
        description,
        image,
        siteName: pick("og:site_name")?.slice(0, 60) || null,
      };
    } else {
      await res.body?.cancel().catch(() => {});
    }
  } catch {
    /* unreachable / slow / refused: a plain link, no card */
  }
  if (linkPreviewCache.size >= LINK_PREVIEW_CACHE_MAX) {
    const oldest = linkPreviewCache.keys().next().value;
    if (oldest !== undefined) linkPreviewCache.delete(oldest);
  }
  linkPreviewCache.set(key, {
    at: Date.now() - (data.ok ? 0 : LINK_PREVIEW_TTL_MS - LINK_PREVIEW_MISS_TTL_MS),
    data,
  });
  return data;
}

/* ---------------- schema ---------------- */

let schemaReady = false;

/**
 * A quota refusal is a BUDGET problem, not a broken statement: D1's free tier
 * refuses every query once the account crosses its daily row-read / row-write
 * allowance, and the answer is "wait until 00:00 UTC" (or upgrade).
 *
 * The schema walk is the most read-expensive thing this worker does — it
 * creates indexes over the big tables and backfills scan them end to end — so
 * running it again on every cold isolate while the budget is gone is what
 * keeps the account spent instead of letting it recover. The walk therefore
 * stops at the first refusal and this isolate stops walking for a while.
 */
const D1_QUOTA_ERROR =
  /free tier|row read limit|row write limit|read limit|write limit|daily limit|too much contention/i;

/** How long this isolate refuses to re-walk after a quota refusal. */
const SCHEMA_WALK_COOLDOWN_MS = 5 * 60_000;

/** Set by runCatchingSql when a migration was refused for quota reasons. */
let schemaQuotaBlocked = false;

/** Wall clock until which this isolate will not start another walk. */
let schemaWalkBlockedUntil = 0;

function isQuotaError(err: unknown): boolean {
  const msg = String(err instanceof Error ? err.message : err);
  return D1_QUOTA_ERROR.test(msg);
}

function blockSchemaWalk(err: unknown): void {
  schemaQuotaBlocked = true;
  schemaWalkBlockedUntil = Date.now() + SCHEMA_WALK_COOLDOWN_MS;
  console.error("schema walk deferred: " + (err instanceof Error ? err.message : String(err)));
}

/**
 * Owner round 34 (D1 write burn): the worker error log is throttled and
 * quota-aware.
 *
 * Before, EVERY failed request wrote one `error_log` row. When D1's free
 * tier row-write limit was spent, each refused write turned into an error
 * which turned into another `error_log` row: 3 408 inserts (10 224 written
 * rows) in a single day, and the error path was one of the biggest reasons
 * the daily budget ran out. Two rules now:
 *   1. a D1 quota refusal is NEVER written back into D1 — the insert spends
 *      the very budget that is already gone and cannot succeed anyway;
 *   2. one row per distinct failure per isolate per minute, so a broken
 *      route can no longer flood the table.
 */
const workerErrorSeen = new Map<string, number>();
const WORKER_ERROR_LOG_GAP_MS = 60_000;

async function logWorkerError(env: Env, stack: string): Promise<void> {
  if (D1_QUOTA_ERROR.test(stack)) return;
  const key = stack.split("\n").slice(0, 2).join(" | ").slice(0, 200);
  const now = Date.now();
  const last = workerErrorSeen.get(key) ?? 0;
  if (now - last < WORKER_ERROR_LOG_GAP_MS) return;
  workerErrorSeen.set(key, now);
  if (workerErrorSeen.size > 200) {
    for (const [k, stamp] of workerErrorSeen) {
      if (now - stamp > 10 * WORKER_ERROR_LOG_GAP_MS) workerErrorSeen.delete(k);
    }
    if (workerErrorSeen.size > 200) {
      const oldest = workerErrorSeen.keys().next();
      if (!oldest.done) workerErrorSeen.delete(oldest.value);
    }
  }
  try {
    await env.DB.prepare("INSERT INTO error_log (id, stack, created_at) VALUES (?, ?, ?)")
      .bind(crypto.randomUUID(), stack.slice(0, 2000), nowIso())
      .run();
  } catch {}
}

/** Throttles the expired-status reaper so reads stay read-only. */
let nextStatusSweep = 0;

/** Throttles the expired-session reaper the same way. */
let nextSessionSweep = 0;

/** Throttles the disappearing-message reaper the same way. */
let nextExpirySweep = 0;
let nextTypingSweep = 0;

/**
 * Drops sessions past their expiry.
 *
 * Nothing ever deleted them: `sessions` only grew, one row per login for 90
 * days, and every expired row still had to be read and rejected on the request
 * path. Runs off the login/register writes so reads stay read-only, at most
 * once an hour per isolate.
 */
async function sweepSessions(db: D1Database) {
  if (Date.now() < nextSessionSweep) return;
  nextSessionSweep = Date.now() + 3_600_000;
  await run(db, "DELETE FROM sessions WHERE expires_at < ?", nowIso());
  // Phone auth: abandoned PENDING signups (google never bound, device never
  // registered) squat the phone number after 24h — sweep them so the real
  // owner can start fresh. A PENDING row has no conversations/messages (it
  // never held a session), so only its device rows need to go with it.
  const cutoff = new Date(Date.now() - PENDING_SIGNUP_TTL_MS).toISOString();
  await run(
    db,
    `DELETE FROM auth_devices WHERE user_id IN
       (SELECT id FROM users WHERE auth_status = 'PENDING' AND created_at < ?)`,
    cutoff,
  );
  await run(db, `DELETE FROM users WHERE auth_status = 'PENDING' AND created_at < ?`, cutoff);
}

/** The one `schema_meta` row: the fingerprint of the migration list this build applied. */
const SCHEMA_META_KEY = "fingerprint";

/**
 * Legacy rows carry clientId only inside meta_json; the column is authoritative since.
 *
 * Owner round 34 (D1 write burn): the predicate used to re-match every
 * message whose meta_json has no `clientId` at all — `json_extract` returns
 * NULL there, so the row stayed NULL and was written again on EVERY schema
 * walk. That one statement was 26 522 written rows (1 495 runs) in a single
 * day, the largest single share of the D1 write budget. The extra predicate
 * makes the backfill converge: a row is written at most once, and rows that
 * never had a clientId are left alone instead of re-written forever.
 */
const CLIENT_ID_BACKFILL = `UPDATE messages SET client_id = json_extract(meta_json, '$.clientId')
       WHERE client_id IS NULL AND meta_json IS NOT NULL
         AND json_extract(meta_json, '$.clientId') IS NOT NULL`;

/**
 * One indexed read: has this exact build's schema already been applied here?
 * A database from before the fingerprint existed (or an empty one) has no
 * `schema_meta` table at all — that throws, and the answer is simply "walk".
 */
async function schemaApplied(db: D1Database, fingerprint: string): Promise<boolean> {
  try {
    const row = await one<{ value: string }>(
      db,
      "SELECT value FROM schema_meta WHERE key = ?",
      SCHEMA_META_KEY,
    );
    return row?.value === fingerprint;
  } catch {
    return false;
  }
}

/**
 * DDL + idempotent migrations.
 *
 * Every statement used to be its own awaited round-trip, so a cold isolate paid
 * ~21 sequential D1 hops on the very first request. One batch does the same work
 * in one hop. Migrations are kept in the batch as `CREATE … IF NOT EXISTS`
 * plus best-effort `ALTER`s that we swallow when the column already exists.
 *
 * v132 hotfix: the additive list below had grown to 60 sequential hops, each one
 * failing with "duplicate column" on every isolate after the very first — and
 * D1 answers a failing ALTER no faster than a working one. Measured after the
 * v132 deploy: 12–24 s for the first request of every cold isolate, from every
 * colo; the hourly latency probe (5 s budget) had not passed once since 09-03
 * (`lat.count` 0, `lat.err` 36–72 a day). A phone opening the app after an idle
 * spell sat on its 10 s connect timeout. So the whole list (DDL, migrations,
 * backfill) is fingerprinted and the fingerprint stored in `schema_meta`; an
 * isolate that finds its own fingerprint skips the walk in one read. Only the
 * first isolate after a deploy that CHANGED the list pays it, and only when
 * every statement applied cleanly — a quota-day failure records nothing, so the
 * next cold isolate retries exactly as before (`DELETE FROM schema_meta` forces
 * a re-walk by hand).
 */
async function ensureSchema(db: D1Database) {
  if (schemaReady) return;
  // A quota refusal stops the walk, and the cooldown stops this isolate from
  // starting it again on the next request: the walk is the most read-
  // expensive thing here, and a refusal means the account cannot afford it.
  if (Date.now() < schemaWalkBlockedUntil) return;
  schemaQuotaBlocked = false;
  const statements = [
    `CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
      -- Phase R2: handles are unique PER REALM, not globally (plan §13.3), so
      -- the constraint lives in idx_users_realm_username. Databases created
      -- before R2 still carry the legacy global UNIQUE and are rebuilt once by
      -- migrateRealmUniqueness().
      username TEXT NOT NULL, display_name TEXT NOT NULL, avatar_url TEXT,
      about TEXT, created_at TEXT NOT NULL, last_active_at TEXT NOT NULL,
      phone_e164 TEXT, phone_verified_at TEXT, phone_verification_method TEXT,
      google_subject TEXT, google_email TEXT, auth_status TEXT NOT NULL DEFAULT 'ACTIVE',
      verified INTEGER,
      moderator INTEGER,
      origin_realm TEXT NOT NULL DEFAULT 'kp',
      bridge_subject TEXT,
      -- Plan §13.14: 1 while an ACTIVE cross-realm link exists for this
      -- account. Kept on the row so the summary's linked flag is
      -- authoritative and free (no join in any list).
      linked INTEGER NOT NULL DEFAULT 0,
      -- Plan §13.13: the legacy (app) account this KP-realm account IS, when
      -- the Android app exchanged its legacy session here. Separate from
      -- bridge_subject so the two bridges can never be confused for one
      -- another.
      kp_subject TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL, device_id TEXT
    )`,
    // Phone auth §11: the authoritative device registry. `devices` below is
    // the FCM push registry (auth-agnostic); auth_devices is who may be
    // signed in. UNIQUE (user_id, device_id): one row per install per account.
    `CREATE TABLE IF NOT EXISTS auth_devices (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, device_id TEXT NOT NULL,
      device_name TEXT, platform TEXT NOT NULL DEFAULT 'ANDROID',
      status TEXT NOT NULL DEFAULT 'PENDING',
      created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, revoked_at TEXT,
      UNIQUE (user_id, device_id)
    )`,
    `CREATE TABLE IF NOT EXISTS ai_sessions (
       id TEXT PRIMARY KEY, user_id TEXT NOT NULL, conv_id TEXT NOT NULL,
       created_at TEXT NOT NULL, ended_at TEXT NOT NULL, msg_count INTEGER NOT NULL DEFAULT 0
     )`,
    `CREATE TABLE IF NOT EXISTS ai_session_msgs (
       session_id TEXT NOT NULL, seq INTEGER NOT NULL, sender_id TEXT NOT NULL,
       kind TEXT NOT NULL, body TEXT, created_at TEXT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_ai_sessions_user ON ai_sessions(user_id, ended_at)`,
    `CREATE INDEX IF NOT EXISTS idx_ai_session_msgs ON ai_session_msgs(session_id, seq)`,
    `CREATE TABLE IF NOT EXISTS login_requests (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, new_device_id TEXT NOT NULL,
      new_device_name TEXT, new_device_platform TEXT NOT NULL DEFAULT 'ANDROID',
      claim_id TEXT, otp_hash TEXT, otp_attempts INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'PENDING',
      created_at TEXT NOT NULL, expires_at TEXT NOT NULL, resolved_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS recovery_requests (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, new_device_id TEXT NOT NULL,
      google_subject TEXT NOT NULL, new_device_platform TEXT NOT NULL DEFAULT 'ANDROID',
      claim_id TEXT, status TEXT NOT NULL DEFAULT 'PENDING',
      created_at TEXT NOT NULL, expires_at TEXT NOT NULL, completed_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS auth_audit (
      id TEXT PRIMARY KEY, user_id TEXT, device_id TEXT, event TEXT NOT NULL,
      meta TEXT, created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS devices (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    // Slice H: browser push SUBSCRIPTIONS. Deliberately NOT the `devices`
    // table: that registry is Android's FCM-token world, and the parity plan
    // (§7.4) forbids ever reusing a phone's FCM route as a web subscription.
    // A row is one browser's PushManager output: an endpoint URL plus the two
    // public half-secrets (p256dh + auth) RFC 8291 needs to encrypt a doorbell.
    // `failures` is the cleanup counter: a push service answering 5xx bumps it,
    // and WEB_PUSH_FAILURE_LIMIT prunes the row — a dead browser must not stay
    // encrypted-for forever.
    `CREATE TABLE IF NOT EXISTS web_push_subs (
      endpoint TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at TEXT NOT NULL,
      failures INTEGER NOT NULL DEFAULT 0
    )`,
    // Socket tickets (plan §7.2): the spent-jti ledger that makes each ticket
    // single-use. Rows live ~2 minutes (lazy purge on every consume), so this
    // table stays tiny; the PRIMARY KEY is what rejects a replay.
    `CREATE TABLE IF NOT EXISTS ws_tickets (
      jti TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS blocks (owner_id TEXT NOT NULL, target_id TEXT NOT NULL, created_at TEXT NOT NULL,
       -- Plan §13.14: the moderation snapshot keeps BOTH realms as they were at
       -- event time, so a later export or dispute reads the truth of that
       -- moment instead of today's rows.
       owner_realm TEXT, target_realm TEXT,
       PRIMARY KEY (owner_id, target_id))`,
    // Owner round 34 (item 15): the blocked side's one "please unblock me"
    // per block. The row dies with the block (see the DELETE route), so a
    // later block starts clean; Ignore only flips the status, so no
    // second ask for the same block.
    `CREATE TABLE IF NOT EXISTS unblock_requests (blocker_id TEXT NOT NULL, requester_id TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (blocker_id, requester_id))`,
    `CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'SOLO', title TEXT, owner_id TEXT,
      created_at TEXT NOT NULL, last_message_at TEXT, last_message TEXT, hidden_json TEXT NOT NULL DEFAULT '{}'
    )`,
    `CREATE TABLE IF NOT EXISTS members (
      conv_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member',
      joined_at TEXT NOT NULL, last_read_at TEXT, muted INTEGER NOT NULL DEFAULT 0, unread INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (conv_id, user_id)
    )`,
    // Shared aliases are scoped to one conversation, never written into the
    // user's global profile. SOLO aliases are visible only to that pair; group
    // aliases are visible to everyone still in the group.
    `CREATE TABLE IF NOT EXISTS conversation_nicknames (
      conv_id TEXT NOT NULL, user_id TEXT NOT NULL, nickname TEXT NOT NULL,
      setter_id TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (conv_id, user_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_conversation_nicknames_user ON conversation_nicknames(user_id, conv_id)`,
    `CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, sender_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'TEXT', body TEXT, media TEXT, meta_json TEXT,
      created_at TEXT NOT NULL,
      -- Plan §13.14: the sender's realm AS OF the message. History is a
      -- cache-safe identity snapshot: if the account is ever deleted, the
      -- message keeps a neutral surface and the truth about where it came
      -- from, instead of a badge that disappears with the row.
      sender_realm TEXT
    )`,
    // Who owns an uploaded object, and which conversation (if any) references it.
    // This is what makes GET /api/files/:key authorizable instead of "anyone who
    // guesses the key".
    `CREATE TABLE IF NOT EXISTS error_log (
      id TEXT PRIMARY KEY, stack TEXT NOT NULL, created_at TEXT NOT NULL
    )`,
    // (push_fallback removed: the R32 revert dropped every INSERT, so the
    // table stayed empty forever while every push ack kept paying a DELETE.
    // The table itself is left to exist harmlessly in already-deployed DBs.)
    `CREATE TABLE IF NOT EXISTS files (
      key TEXT PRIMARY KEY, owner_id TEXT NOT NULL, conv_id TEXT, created_at TEXT NOT NULL
    )`,
    // v163 (owner's new rules): a large upload arrives as many chunk requests,
    // so the multipart session (R2 upload id + the parts collected so far) has
    // to survive between them — one row per in-flight upload.
    `CREATE TABLE IF NOT EXISTS uploads (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, key TEXT NOT NULL, upload_id TEXT NOT NULL,
      size INTEGER NOT NULL, type TEXT, name TEXT, parts_json TEXT, created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS statuses (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL,
      text TEXT, bg_style TEXT, media TEXT, meta_json TEXT,
      created_at TEXT NOT NULL, expires_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS status_views (status_id TEXT NOT NULL, viewer_id TEXT NOT NULL, viewed_at TEXT NOT NULL, PRIMARY KEY (status_id, viewer_id))`,
    `CREATE TABLE IF NOT EXISTS calls (
      id TEXT PRIMARY KEY, conv_id TEXT, caller_id TEXT NOT NULL, callee_id TEXT NOT NULL,
      kind TEXT NOT NULL, status TEXT NOT NULL, offer_sdp TEXT, answer_sdp TEXT,
      started_at TEXT, ended_at TEXT, created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS call_ice (call_id TEXT NOT NULL, sender_id TEXT NOT NULL, candidate_json TEXT NOT NULL, created_at TEXT NOT NULL)`,
    // Owner round 32 (item 5b): GROUP calls. One `calls` row per group call
    // (callee_id = '' marks it), one call_members row per invited member
    // (state RINGING → JOINED / LEFT / DECLINED / MISSED). Media is a mesh:
    // every pair of JOINED members holds its own peer connection, so SDP
    // and ICE are exchanged per (from, to) pair in call_peers / call_ice.
    `CREATE TABLE IF NOT EXISTS call_members (call_id TEXT NOT NULL, user_id TEXT NOT NULL, state TEXT NOT NULL, joined_at TEXT, created_at TEXT NOT NULL, PRIMARY KEY (call_id, user_id))`,
    `CREATE TABLE IF NOT EXISTS call_peers (call_id TEXT NOT NULL, from_id TEXT NOT NULL, to_id TEXT NOT NULL, offer_sdp TEXT, answer_sdp TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (call_id, from_id, to_id))`,
    `CREATE INDEX IF NOT EXISTS idx_call_members_user ON call_members(user_id, created_at)`,
    // "X is typing" pings: one row per (conversation, user), overwritten on
    // every keystroke batch and expired by age on read (no cleanup job).
    `CREATE TABLE IF NOT EXISTS typing (conv_id TEXT NOT NULL, user_id TEXT NOT NULL, at TEXT NOT NULL, kind TEXT, PRIMARY KEY (conv_id, user_id))`,
    // §52 observability. ONE row per (day, metric) — never one row per event, and
    // one row per source table remembering where the rollup stopped. See
    // rollupMetrics() for why this shape is the only one D1's free tier survives.
    `CREATE TABLE IF NOT EXISTS metrics_daily (
      day TEXT NOT NULL, key TEXT NOT NULL, value REAL NOT NULL,
      PRIMARY KEY (day, key)
    ) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS metrics_wm (source TEXT PRIMARY KEY, hi INTEGER NOT NULL) WITHOUT ROWID`,
    // v132 hotfix: the one row a booting isolate reads to skip the migration walk.
    `CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS idx_members_user ON members(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conv_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_messages_media ON messages(media)`,
    `CREATE INDEX IF NOT EXISTS idx_status_user ON statuses(user_id, expires_at)`,
    `CREATE INDEX IF NOT EXISTS idx_calls_active ON calls(callee_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_calls_caller ON calls(caller_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_web_push_user ON web_push_subs(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_files_owner ON files(owner_id)`,
    // M2 (audit 2026-09-21): global (cross-isolate) fixed-window counters
    // backing rateLimitGlobal. PK serves the point lookups; the cron prunes
    // windows older than the live one, so the table stays tiny.
    `CREATE TABLE IF NOT EXISTS rate_limits (
      key TEXT NOT NULL, window INTEGER NOT NULL, count INTEGER NOT NULL,
      PRIMARY KEY (key, window)
    )`,
  ];
  // Additive migrations: columns and indexes added after the first deploy. Run
  // one by one and never inside the batch — a duplicate-column error must not
  // roll the CREATE TABLEs back — and each one is individually tolerant.
  const migrations = [
    // Every cleanup DELETE needs its own index, or D1 bills a full table scan for
    // it: the free tier counts `row reads` as rows *looked at*, not rows returned.
    // On 2026-09-02 production hit that 5 M/day ceiling before midnight and every
    // cron tick after it died with `D1_ERROR: ... free tier daily row read limit`.
    // The burner was this worker's own bookkeeping: the per-tick stale-RINGING
    // SELECT plus the sweeps over `error_log`, `devices`, `sessions`, `typing` and
    // `statuses` had no usable index (idx_status_user leads on user_id, so a bare
    // `expires_at <` filter still scans), and 7 days of retained `error_log` at
    // ~3.2 k rows/day is ~23 k rows per tick — ~33 M/day across 1 440 ticks.
    // `EXPLAIN QUERY PLAN` on the shipped DDL, before: `SCAN error_log`; after:
    // `SEARCH error_log USING INDEX (created_at<?)`.
    //
    // Outside the batch on purpose, like the ALTERs below: building an index reads
    // the table, so on a day when D1's row-read ceiling is already hit the statement
    // errors — and in a batch that error would take the CREATE TABLEs with it and
    // every request would fail until midnight. Here it is just one swallowed line,
    // retried by the next cold isolate (which is the point: the schema heals itself
    // the moment the quota resets, with nothing to run by hand).
    // Plan §13.14: the cross-realm link flag, plus the one-time backfill so
    // accounts linked before this column existed are not reported unlinked.
    `ALTER TABLE users ADD COLUMN linked INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE messages ADD COLUMN sender_realm TEXT`,
    `ALTER TABLE blocks ADD COLUMN owner_realm TEXT`,
    `ALTER TABLE blocks ADD COLUMN target_realm TEXT`,
    // Plan §13.13: the app bridge keys KP accounts by the legacy user id.
    `ALTER TABLE users ADD COLUMN kp_subject TEXT`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_kp_subject ON users(kp_subject) WHERE kp_subject IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_calls_status_created ON calls(status, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_errorlog_created ON error_log(created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_devices_updated ON devices(updated_at)`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)`,
    `CREATE INDEX IF NOT EXISTS idx_typing_at ON typing(at)`,
    `CREATE INDEX IF NOT EXISTS idx_statuses_expires ON statuses(expires_at)`,
    `CREATE INDEX IF NOT EXISTS idx_files_unattached ON files(conv_id, created_at)`,
    // Lightweight migrations: columns added after the first deploy. These are
    // deliberately outside the batch — a duplicate-column error must not roll the
    // whole batch back — and each one is individually tolerant.
    `ALTER TABLE messages ADD COLUMN delivered_at TEXT`,
    // r84-5 (owner r84 #5): the callee's phone was REACHED by the call push -
    // flips the caller's "Calling…" to "Ringing…" without the callee opening
    // the app (see the call-start push site).
    `ALTER TABLE calls ADD COLUMN reached_at TEXT`,
    // Owner round 42 (item 3): what the AI is making (image|text).
    `ALTER TABLE typing ADD COLUMN kind TEXT`,
    // Owner round 32 item 4: where each signed-in device last came from.
    `ALTER TABLE auth_devices ADD COLUMN platform TEXT NOT NULL DEFAULT 'ANDROID'`,
    `UPDATE auth_devices SET platform = 'WEB' WHERE device_id LIKE 'web-%'
       AND (platform IS NULL OR platform <> 'WEB')`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_authdevices_active_platform
       ON auth_devices(user_id, platform) WHERE status = 'ACTIVE'`,
    `ALTER TABLE auth_devices ADD COLUMN ip TEXT`,
    `ALTER TABLE auth_devices ADD COLUMN city TEXT`,
    `ALTER TABLE auth_devices ADD COLUMN country TEXT`,
    // Owner round 25: status reactions — stored on the view row (a reaction
    // implies a view). No inbox message: the owner sees it in the viewer list.
    `ALTER TABLE status_views ADD COLUMN reaction TEXT`,
    `ALTER TABLE calls ADD COLUMN answer_sdp TEXT`,
    `ALTER TABLE calls ADD COLUMN reoffer_sdp TEXT`,
    `ALTER TABLE calls ADD COLUMN reoffer_from TEXT`,
    `ALTER TABLE calls ADD COLUMN reanswer_sdp TEXT`,
    // Owner round 31 item 19: per-user live media flags ({ [userId]: { camera, screen } }).
    `ALTER TABLE calls ADD COLUMN media_json TEXT`,
    // Owner round 32 (item 5b): who an ICE candidate is FOR. NULL on a 1:1
    // call (the only other participant); the peer's id on a group call.
    `ALTER TABLE call_ice ADD COLUMN target_id TEXT`,
    `CREATE INDEX IF NOT EXISTS idx_call_ice_target ON call_ice(call_id, target_id, created_at)`,
    // Incremental /ice polling uses monotonic rowid cursors. These prefix indexes
    // let both the 1:1 and addressed group query resume without rereading history.
    `CREATE INDEX IF NOT EXISTS idx_call_ice_cursor ON call_ice(call_id)`,
    `CREATE INDEX IF NOT EXISTS idx_call_ice_target_cursor ON call_ice(call_id, target_id)`,
    `ALTER TABLE conversations ADD COLUMN disappear_seconds INTEGER`,
    `ALTER TABLE conversations ADD COLUMN theme TEXT`,
    // Owner round 31 (item 26): "Hide chat" — per-member, like `muted`.
    `ALTER TABLE members ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0`,
    // r69 (owner: "mute korte gele 2 ta option asbe call mute massage mute jeta
    // korbe otay mute hobe"): muting now has TWO aspects — silencing a chat must
    // not be the same switch as silencing its CALLS. `muted` stays as the
    // derived OR of both (every existing reader keeps working); these two say
    // which half the user actually chose.
    `ALTER TABLE members ADD COLUMN muted_call INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE members ADD COLUMN muted_msg INTEGER NOT NULL DEFAULT 0`,
    // Owner round 33 (item 6): the hidden chat's secret key — the SHA-256 the
    // app computed, never the key itself; NULL once unhidden. Lives here so
    // every device of the account (and a reinstall) can match it.
    `ALTER TABLE members ADD COLUMN hidden_key TEXT`,
    `ALTER TABLE conversations ADD COLUMN disappear_since TEXT`,
    // Owner round 32 (item 38): a 1:1 chat opened by a stranger is a message
    // REQUEST until the other side accepts — the user id of whoever opened it,
    // NULL once accepted (or when the two already knew each other).
    `ALTER TABLE conversations ADD COLUMN request_from TEXT`,
    // Owner round 31: real groups — a group picture (same inline data-URI shape
    // as a profile photo) with a per-version cache token like user avatars.
    `ALTER TABLE conversations ADD COLUMN avatar_url TEXT`,
    `ALTER TABLE conversations ADD COLUMN avatar_version INTEGER NOT NULL DEFAULT 0`,
    // Owner round 32 (item 5): "Private group" — admin switch that closes the
    // shared-media gallery, call recording and new-member additions.
    `ALTER TABLE conversations ADD COLUMN private_group INTEGER NOT NULL DEFAULT 0`,
    // r71-18 (owner item 18): the chat's ⋮ → "Chat privacy". Three PER-MEMBER
    // switches, because all three are about ME in this chat: alert me when THEY
    // screenshot it, alert me when THEY record it, and whether THEY may save
    // the media I send here. Defaults keep today's behaviour (no alerts, saving
    // allowed) for every row that already exists.
    `ALTER TABLE members ADD COLUMN priv_shot INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE members ADD COLUMN priv_rec INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE members ADD COLUMN priv_save INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE messages ADD COLUMN client_id TEXT`,
    // Bumped whenever the profile photo changes; it backs the lightweight
    // avatarRef token in list responses so clients cache avatars per version.
    `ALTER TABLE users ADD COLUMN avatar_version INTEGER NOT NULL DEFAULT 0`,
    // §16 device identity: one row per install, so signing out on the phone in your
    // hand can be expressed as "remove THIS device" instead of only "remove them all".
    `ALTER TABLE devices ADD COLUMN device_id TEXT`,
    `ALTER TABLE devices ADD COLUMN platform TEXT`,
    `ALTER TABLE devices ADD COLUMN app_version TEXT`,
    `ALTER TABLE devices ADD COLUMN last_seen_at TEXT`,
    // Owner round 13: swipe-to-reply quote threading.
    `ALTER TABLE messages ADD COLUMN reply_to TEXT`,
    `CREATE INDEX IF NOT EXISTS idx_devices_user_dev ON devices(user_id, device_id)`,
    `CREATE INDEX IF NOT EXISTS idx_messages_dedupe ON messages(conv_id, sender_id, client_id)`,
    // Owner round 32 (item 28): the reconnect catch-up (markInboxDelivered)
    // scans only rows that are STILL undelivered — a partial index keeps that
    // scan proportional to the backlog, never to the table.
    `CREATE INDEX IF NOT EXISTS idx_messages_undelivered ON messages(conv_id, created_at) WHERE delivered_at IS NULL`,
    // Vanish commands are started once, by the first non-sender read. Keep the
    // pending lookup proportional to pending vanish rows, not chat history.
    `CREATE INDEX IF NOT EXISTS idx_messages_vanish_pending ON messages(conv_id, created_at)
       WHERE kind = 'TEXT' AND json_extract(meta_json, '$.vanish') = 1
         AND json_extract(meta_json, '$.vanishExpiresAt') IS NULL`,
    `CREATE INDEX IF NOT EXISTS idx_messages_vanish_expired
       ON messages(json_extract(meta_json, '$.vanishExpiresAt'), conv_id)
       WHERE kind = 'TEXT' AND json_extract(meta_json, '$.vanish') = 1`,
    // Owner round 32 (item 18): hold Send → "send later". The message body waits
    // here (never in `messages`) until its minute; the cron posts it through the
    // ordinary send path. `status`: PENDING → SENDING (claimed) → gone.
    `CREATE TABLE IF NOT EXISTS scheduled_messages (
      id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, sender_id TEXT NOT NULL,
      body_json TEXT NOT NULL, send_at TEXT NOT NULL, created_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING', attempts INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE INDEX IF NOT EXISTS idx_scheduled_due ON scheduled_messages(status, send_at)`,
    `CREATE INDEX IF NOT EXISTS idx_scheduled_owner ON scheduled_messages(sender_id, conv_id, send_at)`,
    // Phone auth (email/password removal): columns for the OTP-less system.
    // Legacy users default to auth_status ACTIVE — they are working accounts;
    // only phone signups start PENDING and flip ACTIVE at Google binding.
    `ALTER TABLE users ADD COLUMN phone_e164 TEXT`,
    `ALTER TABLE users ADD COLUMN phone_verified_at TEXT`,
    `ALTER TABLE users ADD COLUMN phone_verification_method TEXT`,
    `ALTER TABLE users ADD COLUMN google_subject TEXT`,
    `ALTER TABLE users ADD COLUMN google_email TEXT`,
    `ALTER TABLE users ADD COLUMN auth_status TEXT NOT NULL DEFAULT 'ACTIVE'`,
    // Verified badge (owner decision): official notification account,
    // KuchuPuchu AI and the owner account carry a tick; everyone else 0.
    `ALTER TABLE users ADD COLUMN verified INTEGER`,
    // Moderator badge (owner round 2026-09-04): @fsleader carries the crossed-
    // tools badge; independent of verified so the two never collide.
    `ALTER TABLE users ADD COLUMN moderator INTEGER`,
    // Owner round 32 (item 31): which badge a multi-badge account shows —
    // 'verified' | 'moderator' | 'none'; NULL = all the badges it holds.
    `ALTER TABLE users ADD COLUMN badge TEXT`,
    // Owner round 30: privacy settings. Each visibility column is one of
    // 'nobody' | 'contacts' | 'public' ("contact" = the two share a 1:1
    // conversation — see isContact). The number defaults to contacts, the rest
    // to public, which is exactly what the app did before the settings existed.
    `ALTER TABLE users ADD COLUMN priv_phone TEXT`,
    `ALTER TABLE users ADD COLUMN priv_avatar TEXT`,
    `ALTER TABLE users ADD COLUMN priv_messages TEXT`,
    `ALTER TABLE users ADD COLUMN priv_last_seen TEXT`,
    `ALTER TABLE users ADD COLUMN priv_groups TEXT`,
    // Owner round 32 (item 20): who can view this account's status updates —
    // 'public' (default) = everyone sharing a chat with the author, groups
    // included (exactly the pre-round rule), 'contacts' = 1:1 contacts only,
    // 'nobody' = the author alone.
    `ALTER TABLE users ADD COLUMN priv_status TEXT`,
    // Legacy account-wide column retained for old databases; receipt logic
    // now reads and writes only the per-member conversation setting.
    `ALTER TABLE users ADD COLUMN read_receipts INTEGER`,
    `ALTER TABLE users ADD COLUMN home_nav_order TEXT`,
    `ALTER TABLE users ADD COLUMN private_profile INTEGER`,
    `ALTER TABLE sessions ADD COLUMN device_id TEXT`,
    `ALTER TABLE login_requests ADD COLUMN new_device_name TEXT`,
    `ALTER TABLE login_requests ADD COLUMN new_device_platform TEXT NOT NULL DEFAULT 'ANDROID'`,
    `ALTER TABLE login_requests ADD COLUMN claim_id TEXT`,
    `ALTER TABLE login_requests ADD COLUMN otp_hash TEXT`,
    `ALTER TABLE login_requests ADD COLUMN otp_attempts INTEGER NOT NULL DEFAULT 0`,
    `UPDATE login_requests SET new_device_platform = 'WEB' WHERE new_device_id LIKE 'web-%'
       AND (new_device_platform IS NULL OR new_device_platform <> 'WEB')`,
    `CREATE INDEX IF NOT EXISTS idx_loginreq_status_expiry ON login_requests(status, expires_at)`,
    `CREATE INDEX IF NOT EXISTS idx_login_approval_request
       ON messages(json_extract(meta_json, '$.requestId')) WHERE kind = 'LOGIN_APPROVAL'`,
    `ALTER TABLE recovery_requests ADD COLUMN new_device_platform TEXT NOT NULL DEFAULT 'ANDROID'`,
    `ALTER TABLE recovery_requests ADD COLUMN claim_id TEXT`,
    `UPDATE recovery_requests SET new_device_platform = 'WEB' WHERE new_device_id LIKE 'web-%'
       AND (new_device_platform IS NULL OR new_device_platform <> 'WEB')`,
    // Uniqueness the legacy schema cannot express: one phone → one account,
    // one Google subject → one account (§9/§22). Partial indexes so legacy
    // NULL rows never collide; fresh DBs got these constraints in the CREATE,
    // migrated DBs get them here. Outside the batch like the other index
    // builds above.
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone ON users(phone_e164) WHERE phone_e164 IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_gsub ON users(google_subject) WHERE google_subject IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_authdevices_user ON auth_devices(user_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_loginreq_user ON login_requests(user_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_recoveryreq_user ON recovery_requests(user_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_users_pending_gc ON users(created_at) WHERE auth_status = 'PENDING'`,
    // Owner round 34 (item 10): @tachinahamed carries the verified
    // badge. A no-op write once applied (or when the account does not
    // exist yet on a fresh database).
    `UPDATE users SET verified = 1 WHERE username = 'tachinahamed' AND (verified IS NULL OR verified = 0)`,
    // E2EE (owner round 64): the account's public message-encryption key
    // (P-256 SPKI, base64). Stored and served in user payloads; opaque to the
    // worker. The private key never leaves the phone.
    `ALTER TABLE users ADD COLUMN e2ee_public_key TEXT`,
    // r76-12 (owner: "new phone a login korle shob message ashe na — fix
    // koro"): the key pair ROAMS with the account. A reinstall used to mint a
    // fresh identity and every old envelope became a lock glyph. The phones
    // now back up their key pair (base64 JSON, opaque here) and a fresh
    // install restores it before minting anything, so history opens again.
    `ALTER TABLE users ADD COLUMN e2ee_backup TEXT`,
    // r76-18 (owner): the chat-privacy sheet's Allow Screenshot / Allow
    // Screen Record switches — per member, per chat, NULL = "use my
    // profile's defaults" (private: off; public: shot on, rec off).
    `ALTER TABLE members ADD COLUMN priv_allow_shot`,
    `ALTER TABLE members ADD COLUMN priv_allow_rec`,
    // NULL means this chat follows the account-wide read-receipt setting.
    `ALTER TABLE members ADD COLUMN priv_read_receipts INTEGER`,
    // ------------------------------------------------------------------
    // Phase R2 — realm-aware identity (plan §13.2/§13.3).
    //
    // Every account carries an IMMUTABLE origin realm: 'kp' = a KuchuPuchu-
    // origin account, 'vx' = a VintoxBd website-origin account. Existing rows
    // are KP by definition — this database IS the KuchuPuchu core — so the
    // column default is 'kp' and no row ever changes realm afterwards.
    `ALTER TABLE users ADD COLUMN origin_realm TEXT NOT NULL DEFAULT 'kp'`,
    // The Laravel account a VX row belongs to (from the signed assertion).
    // A lookup key for the next exchange; never a credential by itself.
    `ALTER TABLE users ADD COLUMN bridge_subject TEXT`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_bridge
       ON users(bridge_subject) WHERE bridge_subject IS NOT NULL`,
    // Handles an account may not take, per realm ('*' = every realm). A table
    // rather than a constant so moderation can extend it without a deploy.
    `CREATE TABLE IF NOT EXISTS reserved_handles (
      handle TEXT NOT NULL, realm TEXT NOT NULL DEFAULT '*', reason TEXT,
      created_at TEXT NOT NULL, PRIMARY KEY (handle, realm)
    )`,
    `INSERT OR IGNORE INTO reserved_handles (handle, realm, reason, created_at) VALUES
       ('admin', '*', 'owner policy 2026-10-14', datetime('now')),
       ('system', '*', 'owner policy 2026-10-14', datetime('now')),
       ('support', '*', 'owner policy 2026-10-14', datetime('now')),
       ('help', '*', 'owner policy 2026-10-14', datetime('now')),
       ('info', '*', 'owner policy 2026-10-14', datetime('now')),
       ('root', '*', 'owner policy 2026-10-14', datetime('now')),
       ('moderator', '*', 'owner policy 2026-10-14', datetime('now')),
       ('vintoxbd', '*', 'owner policy 2026-10-14', datetime('now')),
       ('kuchupuchu', '*', 'owner policy 2026-10-14', datetime('now'))`,
    // Realm decisions are auditable data (plan §13.2): account provisioning,
    // handle changes and later the link ceremony all append here.
    `CREATE TABLE IF NOT EXISTS realm_audit (
      id TEXT PRIMARY KEY, at TEXT NOT NULL, realm TEXT NOT NULL, actor_id TEXT,
      subject_id TEXT, action TEXT NOT NULL, detail_json TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_realm_audit_subject ON realm_audit(subject_id, at)`,
    // ---- R2: secure account linking (plan §13.2) ----
    // An ACTIVE row states "these two accounts belong to one person". It is the
    // ONLY artefact a ceremony may create: no profile field, handle or avatar is
    // ever copied between the accounts (auto-merge is forbidden by the plan),
    // and revoking flips `status` rather than deleting the evidence.
    // `pair_key` is the canonical "smaller-id:larger-id" pair, UNIQUE, so the
    // same two accounts can never hold two live links.
    `CREATE TABLE IF NOT EXISTS identity_links (
      id TEXT PRIMARY KEY, pair_key TEXT NOT NULL UNIQUE,
      a_user_id TEXT NOT NULL, b_user_id TEXT NOT NULL,
      a_realm TEXT NOT NULL, b_realm TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      created_at TEXT NOT NULL, revoked_at TEXT, revoked_by TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_identity_links_a ON identity_links(a_user_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_identity_links_b ON identity_links(b_user_id, status)`,
    // The short-lived, single-use approval. `code_hash` is the sha256 of the
    // 8-character code shown on both screens; the HMAC signature in the deep
    // link is derived from it. One row per ceremony, decided once.
    `CREATE TABLE IF NOT EXISTS link_approvals (
      id TEXT PRIMARY KEY, code_hash TEXT NOT NULL,
      initiator_id TEXT NOT NULL, initiator_realm TEXT NOT NULL,
      target_realm TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
      decided_at TEXT, approved_by TEXT
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_link_approvals_code ON link_approvals(code_hash)`,
    `CREATE INDEX IF NOT EXISTS idx_link_approvals_open ON link_approvals(status, expires_at)`,
    `CREATE INDEX IF NOT EXISTS idx_link_approvals_initiator ON link_approvals(initiator_id, status)`,
    // Owner 2026-10-30 ("Try Another way"): the website names a KuchuPuchu
    // account by phone number or username, a 4-digit code lands in that
    // account's app (official-bot chat + push), and typing the code on the
    // website stands in for the app-side approval. One row per attempt;
    // VERIFIED is the only state that may complete, and only once.
    `CREATE TABLE IF NOT EXISTS link_otps (
      id TEXT PRIMARY KEY,
      initiator_id TEXT NOT NULL, kp_user_id TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
      verified_at TEXT, used_at TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_link_otps_initiator ON link_otps(initiator_id, status)`,
    // ---- R7: Laravel-authoritative classroom navigation projection ----
    // These rows make an enrolled class discoverable as a managed group in KP,
    // but are NEVER consulted to authorize detail or room-token requests.
    `CREATE TABLE IF NOT EXISTS managed_classrooms (
      kp_user_id TEXT NOT NULL, class_id TEXT NOT NULL,
      vx_communication_id TEXT NOT NULL, website_subject TEXT NOT NULL,
      payload_json TEXT NOT NULL, synced_at TEXT NOT NULL,
      PRIMARY KEY (kp_user_id, class_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_managed_classrooms_sync ON managed_classrooms(kp_user_id, synced_at)`,
    `CREATE TABLE IF NOT EXISTS classroom_notification_deliveries (
      source_id TEXT PRIMARY KEY,
      kp_user_id TEXT NOT NULL,
      class_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending',
      attempted_at TEXT NOT NULL,
      delivered_at TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_classroom_notification_recipient ON classroom_notification_deliveries(kp_user_id, attempted_at)`,
    // ---- QR identity + QR web login (phase R9) ----
    // A rotatable, opaque share code — never the raw user id — so a leaked
    // screenshot can be invalidated with "Reset my QR code" without changing
    // the account itself. ALTER cannot carry a non-constant DEFAULT, so this
    // backfills every existing row (and every fresh row, since migrations
    // always run once right after the CREATE batch) with its own random value.
    `ALTER TABLE users ADD COLUMN qr_code TEXT`,
    `UPDATE users SET qr_code = lower(hex(randomblob(16))) WHERE qr_code IS NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_qr_code ON users(qr_code) WHERE qr_code IS NOT NULL`,
    // One row per "scan this to sign the Web in" attempt. Deliberately NOT
    // login_requests: that table requires a known user_id up front (phone
    // lookup happens before a request exists); a QR session starts anonymous
    // — nobody knows which account it is until some phone scans it — so it
    // needs its own narrower shape. `issued_token` is read exactly once by
    // the polling browser (claimQrLogin nulls it in the same UPDATE that
    // flips CLAIMED), the same "spend on fetch" shape as view-once media.
    `CREATE TABLE IF NOT EXISTS web_login_sessions (
      token TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'PENDING',
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      confirmed_user_id TEXT,
      confirmed_at TEXT,
      issued_token TEXT
    )`,
    // Every lookup/update above is by the `token` primary key; this index
    // exists solely for the daily sweep's "DELETE ... WHERE expires_at < ?"
    // in pruneAgedRows, so it is cheap instead of a full table scan.
    `CREATE INDEX IF NOT EXISTS idx_web_login_sessions_expiry ON web_login_sessions(expires_at)`,
    // Plan §13.14: the one-time `linked` backfill for accounts linked before the
    // column existed. It is the LAST statement on purpose: it reads
    // identity_links, so it may only run once every table exists — placed any
    // earlier it fails the walk and skips the schema fingerprint (the invariant
    // test 27 pins), which would re-walk the whole list on every cold boot.
    `UPDATE users SET linked = 1 WHERE linked = 0 AND id IN (
       SELECT a_user_id FROM identity_links WHERE status = 'ACTIVE'
       UNION SELECT b_user_id FROM identity_links WHERE status = 'ACTIVE')`,
  ];
  const fingerprint = await sha256Hex(
    [...statements, ...migrations, CLIENT_ID_BACKFILL].join("\n"),
  );
  if (await schemaApplied(db, fingerprint)) {
    schemaReady = true;
    return;
  }
  try {
    await db.batch(statements.map((sql) => db.prepare(sql)));
  } catch (err) {
    // A refused batch means the account is out of its daily budget, not that
    // the DDL is wrong. Throwing here would turn every endpoint into a 500
    // for the rest of the UTC day; returning leaves the reads working.
    if (!isQuotaError(err)) throw err;
    blockSchemaWalk(err);
    return;
  }
  let allApplied = true;
  for (const sql of migrations) {
    if (!(await runCatchingSql(db, sql))) allApplied = false;
    if (schemaQuotaBlocked) break;
  }
  if (schemaQuotaBlocked) {
    // The walk stopped at the refusal. Nothing below may run: the backfill
    // UPDATE scans the whole messages table, and the fingerprint write would
    // record a schema that is only half applied.
    blockSchemaWalk(new Error("schema walk stopped at a quota refusal"));
    return;
  }
  // One-time backfill: legacy rows carry clientId only inside meta_json.
  // After this, every row has the column (future INSERTs always set it), so
  // the WHERE matches nothing and this stays a cheap no-op on later boots.
  try {
    await run(db, CLIENT_ID_BACKFILL);
  } catch (err) {
    allApplied = false;
    console.error(`client_id backfill failed: ${err instanceof Error ? err.message : err}`);
  }
  if (allApplied) {
    try {
      await run(
        db,
        `INSERT OR REPLACE INTO schema_meta (key, value, updated_at) VALUES (?, ?, ?)`,
        SCHEMA_META_KEY,
        fingerprint,
        nowIso(),
      );
    } catch (err) {
      console.error(`schema fingerprint not recorded: ${err instanceof Error ? err.message : err}`);
    }
  }
  // After the fingerprint decision: a walk that already failed records NOTHING
  // (not even this marker), so the next cold isolate re-walks the whole list —
  // exactly the invariant test 27 pins.
  await migrateRealmUniqueness(db, allApplied);
  schemaReady = true;
}

/**
 * R2 realm uniqueness — the one migration that cannot be a single statement.
 *
 * The legacy schema declared `username TEXT NOT NULL UNIQUE`: one global
 * namespace, which cannot express the plan's "KP/@rahim and VX/@rahim coexist"
 * (plan §13.3). SQLite cannot drop a column constraint, so this rebuilds the
 * table ONCE from its own recorded DDL — every other column, default, NOT NULL
 * and index is carried over verbatim and only that UNIQUE disappears — then
 * installs the per-realm index in its place. Guarded by a schema_meta marker:
 * every boot after the first pays one read.
 */
async function migrateRealmUniqueness(db: D1Database, walkSucceeded: boolean) {
  const done = await one<{ value: string }>(
    db,
    "SELECT value FROM schema_meta WHERE key = ?",
    REALM_UNIQ_META_KEY,
  );
  if (done) return;
  if (
    !(await runCatchingSql(
      db,
      "ALTER TABLE users ADD COLUMN origin_realm TEXT NOT NULL DEFAULT 'kp'",
    ))
  )
    return;
  const ddlRow = await one<{ sql: string | null }>(
    db,
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'",
  );
  const legacy = ddlRow?.sql ?? "";
  if (/username\s+TEXT\s+NOT NULL\s+UNIQUE/i.test(legacy)) {
    const cols = await all<{ name: string }>(
      db,
      "SELECT name FROM pragma_table_info('users') ORDER BY cid",
    );
    const colList = cols.map((c) => `"${c.name}"`).join(", ");
    const indexes = await all<{ name: string; sql: string | null }>(
      db,
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'users' AND sql IS NOT NULL",
    );
    const rebuilt = legacy
      .replace(/^(\s*CREATE\s+TABLE\s+)users/i, "$1users_realm_rebuild")
      .replace(/username\s+TEXT\s+NOT NULL\s+UNIQUE/i, "username TEXT NOT NULL");
    // One batch = one transaction in D1: the database never sits between the
    // old and the new table.
    await db.batch(
      [
        rebuilt,
        `INSERT INTO users_realm_rebuild (${colList}) SELECT ${colList} FROM users`,
        "DROP TABLE users",
        "ALTER TABLE users_realm_rebuild RENAME TO users",
        ...indexes
          .filter((i) => !i.name.startsWith("sqlite_autoindex"))
          .map((i) => i.sql as string),
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_realm_username ON users(origin_realm, username COLLATE NOCASE)",
      ].map((sql) => db.prepare(sql)),
    );
  } else {
    await runCatchingSql(
      db,
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_realm_username ON users(origin_realm, username COLLATE NOCASE)",
    );
  }
  if (!walkSucceeded) return;
  await run(
    db,
    "INSERT OR REPLACE INTO schema_meta (key, value, updated_at) VALUES (?, ?, ?)",
    REALM_UNIQ_META_KEY,
    "1",
    nowIso(),
  );
}

/**
 * Best-effort DDL for the additive migrations.
 *
 * A duplicate-column or duplicate-index error means the column is already
 * there, which is the expected case on every isolate after the first. Anything
 * else is a real failure and used to be swallowed silently, so a migration that
 * broke for another reason looked identical to one that had already run.
 *
 * @returns true when the statement is in place (applied now or already there);
 *   false on a real failure, which keeps the schema fingerprint unrecorded so
 *   the next cold isolate retries.
 */
async function runCatchingSql(db: D1Database, sql: string): Promise<boolean> {
  try {
    await run(db, sql);
    return true;
  } catch (err) {
    const msg = String(err instanceof Error ? err.message : err);
    if (/duplicate column|duplicate index|already exists/i.test(msg)) return true;
    // A quota refusal is not a bad statement: the account is out of its daily
    // row budget. The walk must stop there — every statement past this point
    // is another statement the account cannot afford, and the expensive ones
    // (the backfill UPDATEs, the CREATE INDEX over messages/users) scan whole
    // tables. Running them while the budget is gone is what turns a one-hour
    // quota day into an all-day one.
    if (isQuotaError(msg)) schemaQuotaBlocked = true;
    console.error(`migration failed: ${sql} -> ${msg}`);
    return false;
  }
}

/* ---------------- auth ---------------- */

type UserRow = {
  id: string;
  email: string;
  password_hash: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  about: string | null;
  created_at: string;
  last_active_at: string;
  avatar_version: number | null;
  phone_e164: string | null;
  phone_verified_at: string | null;
  phone_verification_method: string | null;
  google_subject: string | null;
  google_email: string | null;
  auth_status: string;
  verified: number | null;
  moderator: number | null;
  badge?: string | null;
  home_nav_order?: string | null;
  priv_phone: string | null;
  priv_avatar: string | null;
  priv_messages: string | null;
  priv_last_seen: string | null;
  priv_groups: string | null;
  priv_status: string | null;
  private_profile: number | null;
  e2ee_public_key: string | null;
  /** Phase R2: 'kp' | 'vx' — immutable origin realm (plan §13.3). */
  origin_realm: string | null;
  /** The Laravel account a VX row belongs to (bridge exchange). */
  bridge_subject?: string | null;
  /** The legacy (app) account this KP row IS, once the Android app exchanged
   *  its legacy session here (plan §13.13). */
  kp_subject?: string | null;
  /** 1 while an ACTIVE cross-realm link exists (plan §13.14). */
  linked?: number | null;
  /** Rotatable opaque QR share code (phase R9); never the raw id. */
  qr_code?: string | null;
};

/* ---------------- privacy (owner round 30) ---------------- */

const PRIVACY_LEVELS = new Set(["nobody", "contacts", "public"]);
const PRIVACY_DEFAULTS = {
  phone: "contacts",
  avatar: "public",
  messages: "public",
  lastSeen: "public",
  groups: "public",
  status: "public",
} as const;

/** Who is looking. `self` sees everything; `contact` = shares a 1:1 chat. */
type Viewer = { contact?: boolean; self?: boolean };
const SELF_VIEW: Viewer = { self: true, contact: true };
const CONTACT_VIEW: Viewer = { contact: true };

function privLevel(setting: string | null | undefined, fallback: string) {
  return setting && PRIVACY_LEVELS.has(setting) ? setting : fallback;
}

function privAllows(setting: string | null | undefined, fallback: string, viewer?: Viewer) {
  if (viewer?.self) return true;
  const level = privLevel(setting, fallback);
  return level === "public" || (level === "contacts" && viewer?.contact === true);
}

function privacyOf(row: UserRow) {
  return {
    phone: privLevel(row.priv_phone, PRIVACY_DEFAULTS.phone),
    avatar: privLevel(row.priv_avatar, PRIVACY_DEFAULTS.avatar),
    messages: privLevel(row.priv_messages, PRIVACY_DEFAULTS.messages),
    lastSeen: privLevel(row.priv_last_seen, PRIVACY_DEFAULTS.lastSeen),
    groups: privLevel(row.priv_groups, PRIVACY_DEFAULTS.groups),
    status: privLevel(row.priv_status, PRIVACY_DEFAULTS.status),
    privateProfile: Number(row.private_profile ?? 0) !== 0,
  };
}

/** Each chat/group owns its receipt switch. Unset legacy rows default ON,
 *  never inherit an account-wide preference. */
export function readReceiptsOnForChat(
  member: { priv_read_receipts?: number | null } | null | undefined,
): boolean {
  return member?.priv_read_receipts == null || Number(member.priv_read_receipts) !== 0;
}

const HOME_NAV_ITEMS = ["chats", "status", "calls", "profile"] as const;
const HOME_NAV_SET = new Set<string>(HOME_NAV_ITEMS);

/** Accept only an exact permutation of the four stable home-tab ids. */
export function normalizeHomeNavOrder(value: unknown): string[] | null {
  if (
    !Array.isArray(value) ||
    value.length !== HOME_NAV_ITEMS.length ||
    value.some((item) => typeof item !== "string")
  )
    return null;
  const order = value as string[];
  if (
    new Set(order).size !== HOME_NAV_ITEMS.length ||
    order.some((item) => !HOME_NAV_SET.has(item))
  )
    return null;
  return [...order];
}

function homeNavOrderOf(raw: string | null | undefined): string[] {
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  return normalizeHomeNavOrder(parsed) ?? [...HOME_NAV_ITEMS];
}

/** "Contact" for privacy purposes: the two share a 1:1 conversation. One
 *  primary-key lookup — the pair id is deterministic. */
async function isContact(db: D1Database, uid: string, otherId: string) {
  if (uid === otherId) return true;
  // Owner round 32 (item 38): a chat that is still a message REQUEST does not
  // make the two contacts — the stranger gets none of the contacts-only
  // fields (last seen, contacts-only number / picture) until Accept.
  return !!(await one(
    db,
    "SELECT id FROM conversations WHERE id = ? AND request_from IS NULL",
    pairId(uid, otherId),
  ));
}

/** Owner round 32 (item 38): the 1:1 chat between the two is still an
 *  unaccepted message request (one primary-key lookup). */
async function requestPendingBetween(db: D1Database, uid: string, otherId: string) {
  if (uid === otherId) return false;
  return !!(await one(
    db,
    "SELECT id FROM conversations WHERE id = ? AND request_from IS NOT NULL",
    pairId(uid, otherId),
  ));
}

/** Same rule for a whole list at once (one statement per 44 ids). */
async function contactSet(db: D1Database, uid: string, ids: string[]) {
  const out = new Set<string>();
  const byPair = new Map<string, string>();
  for (const other of new Set(ids.filter((x) => x && x !== uid)))
    byPair.set(pairId(uid, other), other);
  const pairs = [...byPair.keys()];
  for (const group of chunked(pairs)) {
    for (const r of await all<{ id: string }>(
      db,
      `SELECT id FROM conversations WHERE id IN (${inSql(group.length)}) AND request_from IS NULL`,
      ...group,
    )) {
      const other = byPair.get(r.id);
      if (other) out.add(other);
    }
  }
  return out;
}

const viewFor = (contacts: Set<string>, id: string, uid: string): Viewer =>
  id === uid ? SELF_VIEW : contacts.has(id) ? CONTACT_VIEW : {};

/**
 * Public shape for *other* people. Deliberately has no `email`: it is embedded
 * in chat lists, member lists, search results and call payloads, so leaking it
 * there let any signed-in user harvest every address in the database.
 */
// Hot list endpoints (chat list, discovery, calls) used to inline the full
// avatar data-URI (up to ~200KB each) inside every user object. The chat list
// is polled every 2s with the socket down and re-parsed end to end every time,
// so a handful of avatar'd contacts made every poll transfer and parse
// hundreds of KB that almost never changed. `light` keeps only a stable
// reference; clients fetch the bytes once from /api/users/:id/avatar and cache
// them (see Android Bitmaps cache). Detail/profile endpoints stay full.
function userFrom(row: UserRow, online = false, light = false, viewer?: Viewer) {
  // Owner round 30: the row's privacy settings decide what THIS viewer gets.
  // No viewer = an unknown relationship (a list of strangers): contacts-only
  // fields are withheld and the phone is never attached.
  const showSeen = privAllows(row.priv_last_seen, PRIVACY_DEFAULTS.lastSeen, viewer);
  const showAvatar = privAllows(row.priv_avatar, PRIVACY_DEFAULTS.avatar, viewer);
  const base = {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    about: row.about,
    online: showSeen ? online : false,
    lastActiveAt: showSeen ? row.last_active_at : null,
    verified: !!row.verified,
    moderator: !!row.moderator,
    // Phase R2: the immutable origin realm — the one field every KP/VX badge,
    // directory filter, call screen, status row and moderation export reads.
    // Sent twice on purpose: `origin_realm` is the contract name (plan §13.3),
    // `originRealm` the camelCase alias the existing clients already speak.
    origin_realm: realmOf(row),
    originRealm: realmOf(row),
    // Owner round 32 (item 31): the badge the account CHOSE to show. Every
    // screen draws from this, so the choice holds on the chat list, the chat
    // header, calls, status, groups and the profile alike. Null = show all
    // the badges the account holds (the pre-round behaviour).
    badge: badgeChoice(row),
    // E2EE (owner round 64): the account's public message key. Riding every
    // user shape lets a phone seal to the right key with no extra round trip;
    // groups and keyless accounts (bots, AI) carry null and stay plaintext.
    e2eePublicKey: row.e2ee_public_key ?? null,
    // Owner round 31 item 21: peers need to know — a private profile's chat,
    // calls, pictures and videos are screenshot-blocked and not saveable /
    // forwardable on the OTHER phone too.
    privateProfile: Number(row.private_profile ?? 0) !== 0,
    ...(viewer
      ? {
          phone: privAllows(row.priv_phone, PRIVACY_DEFAULTS.phone, viewer) ? row.phone_e164 : null,
        }
      : {}),
    // Phase R9: every profile carries its own share code, not only self — the
    // "QR" button on a friend's profile shows THEIR code (e.g. to help a
    // third person add them), not a scanner.
    qrCode: row.qr_code ?? null,
  };
  // Stable per-avatar token; bumped on every profile-photo change, so a
  // client can cache the avatar data-URI forever keyed by this ref and
  // only re-fetch when it actually changes.
  const avatarRef = showAvatar && row.avatar_url ? `${row.id}@v${row.avatar_version ?? 0}` : null;
  // Plan §13.14: the normalized summary rides every shape that names an
  // identity — directory, contacts, members, calls, status, blocklist — so a
  // nested feature can never miss the origin badge or invent a role.
  const summary = identitySummary(row, avatarRef);
  if (light) {
    return { ...base, ...summary, avatarUrl: null, avatarRef };
  }
  return {
    ...base,
    ...summary,
    avatarUrl: showAvatar ? row.avatar_url : null,
    // Also expose the stable per-version ref on the FULL shape, so clients can
    // render an avatar from its persistent cache even when a detail/profile
    // response brings the data-URI along (which re-transfers hundreds of KB on
    // every screen open — the "profile picture reloads every launch" bug).
    avatarRef,
  };
}

const BADGE_CHOICES = new Set(["verified", "moderator", "none"]);

/** Owner round 32 (item 31): the badge preference, validated against what the
 *  account actually holds — a choice for a badge that was since revoked falls
 *  back to "show what you have" instead of drawing a badge the row lost. */
function badgeChoice(row: UserRow): string | null {
  const choice = row.badge && BADGE_CHOICES.has(row.badge) ? row.badge : null;
  if (choice === "verified" && !row.verified) return null;
  if (choice === "moderator" && !row.moderator) return null;
  return choice;
}

/** Full shape, only ever returned for the signed-in user themself. Phone
 *  accounts carry no real address — their `users.email` is a placeholder
 *  (see phoneEmail), which must never leak to the client; they see `phone`
 *  instead. Legacy email accounts keep their real address until they sign
 *  in with a phone and migrate. */
function userSelf(row: UserRow, online = false) {
  // Synthetic addresses (phone-era and the R2 website bridge) are storage
  // details, never something a person may read back as "their email".
  const legacyEmail =
    row.email && !row.email.endsWith(PHONE_EMAIL_SUFFIX) && !row.email.endsWith(VX_EMAIL_SUFFIX)
      ? row.email
      : null;
  return {
    ...userFrom(row, online, false, SELF_VIEW),
    homeNavOrder: homeNavOrderOf(row.home_nav_order),
    email: legacyEmail,
    phone: row.phone_e164,
    googleEmail: row.google_email,
    googleLinked: !!row.google_subject,
    privacy: privacyOf(row),
  };
}

/** The bearer token, or "". Three routes need it; only one place parses it. */
/* Socket tickets (plan §7.2). A browser cannot set WebSocket headers, so the
 * legacy path travelled the long-lived session token as `?token=` — a bearer
 * in URLs, logs and history. The ticket route replaces that for `/ws/*`:
 * the client POSTs `/api/ws/ticket` with its ordinary header auth, receives a
 * 60-second HMAC-signed ticket bound to its account, and spends it exactly
 * once to open a socket. The long-lived token never leaves the header. */

const WS_TICKET_TTL_MS = 60_000;

let wsTicketKeyCache: { source: string; key: CryptoKey } | null = null;

async function wsTicketKey(env: Env): Promise<CryptoKey | null> {
  if (!env.WS_TICKET_KEY) return null;
  if (wsTicketKeyCache && wsTicketKeyCache.source === env.WS_TICKET_KEY)
    return wsTicketKeyCache.key;
  try {
    const raw = base64UrlDecode(env.WS_TICKET_KEY);
    if (!raw || raw.length < 32) return null;
    const key = await crypto.subtle.importKey(
      "raw",
      raw,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
    wsTicketKeyCache = { source: env.WS_TICKET_KEY, key };
    return key;
  } catch {
    return null;
  }
}

async function wsTicketSignature(key: CryptoKey, message: string): Promise<string> {
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return base64UrlEncode(new Uint8Array(sig));
}

/** Mint one ticket for the caller. Shape: base64url(payload).base64url(sig). */
async function issueWsTicket(env: Env, uid: string): Promise<string | null> {
  const key = await wsTicketKey(env);
  if (!key) return null;
  const jti = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const payload = JSON.stringify({ a: uid, e: Date.now() + WS_TICKET_TTL_MS, j: jti });
  const message = base64UrlEncode(payload);
  return `${message}.${await wsTicketSignature(key, message)}`;
}

/**
 * Resolve a `/ws/*` request that authenticates with `?ticket=` instead of a
 * bearer token. Returns null when no ticket is present (the caller then falls
 * through to the ordinary path); fails closed on anything malformed,
 * expired, replayed or signed by someone else. Spending is enforced by a
 * UNIQUE insert — the first consumer wins, every later attempt 401s.
 */
async function consumeWsTicket(
  db: D1Database,
  env: Env | undefined,
  request: Request,
): Promise<(UserRow & { session_expires_at: string; session_device_id: string | null }) | null> {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  // Tickets are ONLY an entry door for sockets. A ticket on a REST route is a
  // confused (or probing) client, never a fast path to an endpoint.
  if (!url.pathname.startsWith("/ws/")) return null;
  const ticket = (url.searchParams.get("ticket") ?? "").trim();
  if (!ticket) return null;
  const key = env ? await wsTicketKey(env) : null;
  if (!key) fail(503, "Ticket sign-in is not configured.", "NO_TICKET_KEY");
  const dot = ticket.indexOf(".");
  const message = dot > 0 ? ticket.slice(0, dot) : "";
  const signature = dot > 0 && dot < ticket.length - 1 ? ticket.slice(dot + 1) : "";
  if (!message || !signature) fail(401, "Sign in first.", "UNAUTHENTICATED");
  const expected = await wsTicketSignature(key, message);
  if (signature.length !== expected.length || signature !== expected)
    fail(401, "Sign in first.", "UNAUTHENTICATED");
  const decoded = base64UrlDecode(message);
  let payload: { a?: unknown; e?: unknown; j?: unknown } = {};
  try {
    payload = JSON.parse(new TextDecoder().decode(decoded ?? new Uint8Array()));
  } catch {
    fail(401, "Sign in first.", "UNAUTHENTICATED");
  }
  const uid = typeof payload.a === "string" ? payload.a : "";
  const expiresAt = typeof payload.e === "number" ? payload.e : 0;
  const jti = typeof payload.j === "string" ? payload.j : "";
  if (!uid || !/^[0-9a-f]{32}$/.test(jti)) fail(401, "Sign in first.", "UNAUTHENTICATED");
  if (expiresAt <= Date.now()) fail(401, "Ticket expired.", "UNAUTHENTICATED");
  // Lazy purge keeps the spent-ticket table from growing forever; the bound
  // is tiny anyway (one row per socket open, alive for a minute).
  await run(db, "DELETE FROM ws_tickets WHERE expires_at < ?", Date.now() - WS_TICKET_TTL_MS);
  try {
    await run(
      db,
      "INSERT INTO ws_tickets (jti, user_id, expires_at) VALUES (?, ?, ?)",
      jti,
      uid,
      expiresAt,
    );
  } catch {
    fail(401, "Ticket already used.", "UNAUTHENTICATED");
  }
  const user = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", uid);
  if (!user) fail(401, "Sign in first.", "UNAUTHENTICATED");
  return {
    ...user,
    session_expires_at: new Date(expiresAt).toISOString(),
    session_device_id: null,
  };
}

function bearerToken(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  const fromHeader = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (fromHeader) return fromHeader;
  // r104-web (the KuchuPuchu web client): a browser WebSocket CANNOT set
  // request headers, so the socket routes accept the session token as
  // ?token=. Scoped to /ws/* only — every REST route keeps the header
  // discipline (tokens must not leak into access logs).
  try {
    const u = new URL(request.url);
    if (u.pathname.startsWith("/ws/")) return (u.searchParams.get("token") ?? "").trim();
  } catch {
    /* fall through */
  }
  return "";
}

async function requireUser(db: D1Database, request: Request, env?: Env, ctx?: ExecutionContext) {
  // Owner round 32 (item 18): the cron replays a parked message through the
  // ordinary send route as its author. The marker is honoured ONLY on the
  // worker's own internal origin — a client request never carries this host,
  // and the header alone (any real origin) is ignored.
  const scheduledBy = request.headers.get("x-kp-scheduled");
  if (
    scheduledBy &&
    new URL(request.url).host === "scheduled.internal" &&
    request.headers.get("x-kp-scheduled-nonce") === SCHEDULE_NONCE()
  ) {
    const author = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", scheduledBy);
    if (!author) fail(404, "Not found.");
    return { ...author, session_expires_at: nowIso(), session_device_id: null };
  }
  type AuthedRow = UserRow & { session_expires_at: string; session_device_id: string | null };
  const token = bearerToken(request);
  let row: AuthedRow | null = null;
  if (token) {
    const hash = await sha256Hex(token);
    // Session + user in ONE statement. The two separate SELECTs used to sit on
    // every authenticated request — two D1 round trips each caller always paid,
    // which on a poll-every-second chat screen was pure added latency.
    row = await one<AuthedRow>(
      db,
      `SELECT u.*, s.expires_at AS session_expires_at, s.device_id AS session_device_id
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?`,
      hash,
    );
    if (row && Date.parse(row.session_expires_at) < Date.now())
      fail(401, "Session expired.", "UNAUTHENTICATED");
  }
  // Plan §7.2: browsers open sockets with a one-time 60-second ticket instead
  // of putting the long-lived session token in a URL. Tickets only ever open
  // `/ws/*` — REST keeps header-only auth, exactly as before.
  if (!row) row = await consumeWsTicket(db, env, request);
  if (!row) fail(401, "Sign in first.", "UNAUTHENTICATED");
  // Presence used to be written on every authenticated request — including the
  // 800ms chat poll — which turned every read into a D1 write. Only refresh it
  // once the stored value is older than the online window.
  // r60 (owner: "theke theke offline user keo online dekhai ... real-time na"):
  // Background media thumbnail fetches (for push notifications) and background call
  // active-checks do NOT stamp user presence, preventing offline users from false online flips.
  const reqPath = new URL(request.url).pathname;
  const isBg =
    request.headers.get("x-kp-background") === "1" ||
    reqPath.includes("/media") ||
    reqPath === "/api/calls/active";
  const now = Date.now();
  if (!isBg && now - Date.parse(row.last_active_at) > ONLINE_WINDOW_MS) {
    const iso = new Date(now).toISOString();
    // Owner round 32 item 4: the same throttled tick stamps the device this
    // session was minted on (last active + where from), one batch round trip.
    const where = clientWhere(request);
    const stmts = [
      db.prepare("UPDATE users SET last_active_at = ? WHERE id = ?").bind(iso, row.id),
    ];
    if (row.session_device_id)
      stmts.push(
        db
          .prepare(
            `UPDATE auth_devices SET last_seen_at = ?, ip = COALESCE(?, ip), city = COALESCE(?, city), country = COALESCE(?, country)
              WHERE user_id = ? AND device_id = ? AND status = 'ACTIVE'`,
          )
          .bind(iso, where.ip, where.city, where.country, row.id, row.session_device_id),
      );
    await db.batch(stmts);
    row.last_active_at = iso;
    // r76-28 (owner: "online green dot ... eita realtime ba ... check kore
    // thik koro"): this flip IS the moment the dot should light up on every
    // solo peer's phone - push it now instead of letting their 8-10 s poll
    // find it. Rare by design: the stamp only runs once per online window,
    // and the peers' refetch still applies their own privacy rules.
    if (env && ctx) {
      ctx.waitUntil(
        (async () => {
          const peers = await all<{ id: string }>(
            db,
            `SELECT DISTINCT m2.user_id AS id
               FROM members m1
               JOIN conversations c ON c.id = m1.conv_id AND c.kind = 'SOLO'
               JOIN members m2 ON m2.conv_id = c.id AND m2.user_id <> m1.user_id
              WHERE m1.user_id = ?
              LIMIT 200`,
            row.id,
          );
          for (const peer of peers) {
            await broadcastRoomEvent(env, `user:${peer.id}`, {
              type: "presence",
              userId: row.id,
              online: true,
            });
          }
        })().catch(() => {}),
      );
    }
  }
  return row;
}

/**
 * Ask another origin whether this caller is signed in.
 *
 * The relay route has to answer for a session it cannot see: a mirror
 * deployment (same code, different database) holds the relay keys but not
 * the sessions the app signs in to, and after the slice-J cutover the live
 * host is an edge that proxies /api to the core which owns the sessions
 * while the dedicated-relay keys stay on the edge. A caller whose session
 * only exists in that other database would be refused by this deployment's
 * own (frozen) one - and the dialer would answer "the dedicated relay is
 * not configured" for a signed-in user.
 *
 * The other origin's GET /api/me is the authority: 200 means signed in, any
 * other answer means not. No session data travels back - only the yes/no.
 * The origin is a deployment-time constant, never a request value, so this
 * can only ever reach the host the operator configured.
 */
async function sessionAcceptedBy(origin: string, request: Request): Promise<boolean> {
  const base = origin.trim().replace(/\/+$/, "");
  if (!base) return false;
  const headers: Record<string, string> = { Accept: "application/json" };
  const token = bearerToken(request);
  if (token) headers.Authorization = `Bearer ${token}`;
  const cookie = request.headers.get("cookie");
  if (cookie) headers.Cookie = cookie;
  try {
    const res = await fetch(`${base}/api/me`, { headers });
    return res.ok;
  } catch {
    // The authority is unreachable - the original refusal stands.
    return false;
  }
}

/**
 * The authority's view of the caller, as a user row this deployment can use.
 *
 * After the slice-J cutover the live sessions live in the core's database, so
 * the edge's own (frozen) one does not know the caller - but the core does.
 * GET /api/me answers with the signed-in user; that identity is what the edge
 * needs to write a call row for someone whose session it cannot see. Only the
 * identity travels back: no token, no secret.
 */
async function authorityUser(
  env: Env,
  request: Request,
): Promise<(UserRow & { session_expires_at: string; session_device_id: string | null }) | null> {
  const base = String(env.FEDERATED_CORE_ORIGIN || "")
    .trim()
    .replace(/\/+$/, "");
  if (!base) return null;
  const headers: Record<string, string> = { Accept: "application/json" };
  const token = bearerToken(request);
  if (token) headers.Authorization = `Bearer ${token}`;
  const cookie = request.headers.get("cookie");
  if (cookie) headers.Cookie = cookie;
  try {
    const res = await fetch(`${base}/api/me`, { headers });
    if (!res.ok) return null;
    const payload = (await res.json().catch(() => null)) as {
      user?: Record<string, unknown> | null;
    } | null;
    const user = payload?.user;
    if (!user || typeof user.id !== "string" || !user.id) return null;
    const now = new Date().toISOString();
    return {
      id: user.id,
      email: "",
      password_hash: "",
      username: String(user.username ?? ""),
      display_name: String(user.displayName ?? ""),
      avatar_url: (user.avatarUrl as string | null) ?? null,
      about: (user.about as string | null) ?? null,
      created_at: now,
      last_active_at: String(user.lastActiveAt ?? now),
      avatar_version: null,
      phone_e164: (user.phone as string | null) ?? null,
      phone_verified_at: null,
      phone_verification_method: null,
      google_subject: null,
      google_email: null,
      auth_status: "active",
      verified: user.verified ? 1 : 0,
      moderator: user.moderator ? 1 : 0,
      badge: (user.badge as string | null) ?? null,
      priv_phone: null,
      priv_avatar: null,
      priv_messages: null,
      priv_last_seen: null,
      priv_groups: null,
      priv_status: null,
      private_profile: user.privateProfile ? 1 : 0,
      e2ee_public_key: (user.e2eePublicKey as string | null) ?? null,
      origin_realm: (user.origin_realm as string | null) ?? "kp",
      qr_code: (user.qrCode as string | null) ?? null,
      // The session itself lives in the core's database; this deployment only
      // borrows the identity, so the borrowed expiry is the longest sensible
      // one.
      session_expires_at: new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString(),
      session_device_id: null,
    };
  } catch {
    return null;
  }
}

async function requireUserOrAuthority(
  db: D1Database,
  request: Request,
  env: Env,
  ctx: ExecutionContext,
) {
  try {
    return await requireUser(db, request, env, ctx);
  } catch (error) {
    // Only a refused session may be re-checked elsewhere; a broken database
    // must surface as itself, not as "signed out".
    if (!(error instanceof ApiError) || error.status !== 401) throw error;
    // Two places may know this caller: an explicitly named authority (a relay
    // mirror) and the core this edge proxies to (the slice-J cutover
    // deployment, where the sessions live in the core's database).
    const candidates = [
      String(env.SESSION_AUTHORITY_URL || ""),
      String(env.FEDERATED_CORE_ORIGIN || ""),
    ];
    for (const candidate of candidates) {
      if (!candidate.trim()) continue;
      if (await sessionAcceptedBy(candidate, request)) return null;
    }
    throw error;
  }
}

const onlineNow = (row: { last_active_at: string }) =>
  Date.now() - Date.parse(row.last_active_at) < ONLINE_WINDOW_MS;

async function blockedBetween(db: D1Database, a: string, b: string) {
  return !!(await one(
    db,
    "SELECT owner_id FROM blocks WHERE (owner_id = ? AND target_id = ?) OR (owner_id = ? AND target_id = ?)",
    a,
    b,
    b,
    a,
  ));
}

/**
 * Round 27: may `uid` look at `ownerId`'s status? The feed applies this rule
 * in its query; the per-status routes (/view, /react, /media) used to apply
 * NONE of it — a blocked contact could still ping a view, land a reaction in
 * the owner's viewer list, and pull the media by id. One rule, one place:
 * the owner themself, or a contact (shares a conversation) who is not blocked
 * in either direction.
 */
async function canSeeStatusOf(db: D1Database, uid: string, ownerId: string): Promise<boolean> {
  if (ownerId === uid) return true;
  // Owner round 32 (item 20): the author's "Who Can View Your Status?" level.
  // Statuses only ever travel between people sharing a chat (the feed is
  // built from shared memberships), so 'public' = every such person (group
  // mates included — the pre-round rule), 'contacts' = a 1:1 chat partner,
  // 'nobody' = the author alone. Same rule as statusVisibleTo() in the feed.
  const owner = await one<{ priv_status: string | null }>(
    db,
    "SELECT priv_status FROM users WHERE id = ?",
    ownerId,
  );
  const level = privLevel(owner?.priv_status, PRIVACY_DEFAULTS.status);
  if (level === "nobody") return false;
  const reachable =
    level === "contacts"
      ? await isContact(db, uid, ownerId)
      : !!(await one(
          db,
          `SELECT m1.conv_id FROM members m1 JOIN members m2 ON m1.conv_id = m2.conv_id
             WHERE m1.user_id = ? AND m2.user_id = ? LIMIT 1`,
          uid,
          ownerId,
        ));
  if (!reachable) return false;
  return !(await blockedBetween(db, uid, ownerId));
}

/** The feed-side twin of canSeeStatusOf(): the author's row and whether the
 *  viewer is a 1:1 contact are already in hand there, so no statement. */
function statusVisibleTo(author: UserRow, soloContact: boolean): boolean {
  const level = privLevel(author.priv_status, PRIVACY_DEFAULTS.status);
  return level === "public" || (level === "contacts" && soloContact);
}

/**
 * Data-only pushes are what let our rich card (Reply / Like / Mark-as-read)
 * render at all — but on MIUI/Xiaomi and friends the OS freezes or kills the
 * process, and a data-only message arriving then is never handed to the app.
 * That is the "message notification jai na" class of report, and it is
 * invisible from the server: FCM answers 200 either way.
 *
 * The trigger is a real measurement, not a guess: the ChatRoom object for
 * `user:<id>` reports how many open sockets took the poke, so liveSockets === 0
 * means the app currently has no open socket — it was swiped from recents, the
 * process was frozen by the launcher, or it was never started after an update.
 * For a *recently active* recipient this is still normally wakeable: a HIGH
 * priority FCM data message fires onMessageReceived and the app draws its own
 * rich card (with buttons) — that is the WhatsApp behaviour and the reason we
 * ONLY attach the system payload as a last resort (see recipientAlert above),
 * not unconditionally. A recents swipe is NOT a force-stop; Android still lets
 * a high-priority data message start the process. The system payload is
 * reserved for the genuinely-idle case, where waking the process is unreliable
 * and a guaranteed tray card beats silence.
 *
 * This is a regression fix. Message pushes used to always carry a payload
 * ("WhatsApp-style FCM notification payloads so killed apps get message/call
 * pushes", ac3ffbf) and were made data-only to keep the Reply / Like /
 * Mark-as-read actions (6ab562a). The idle-window fallback added afterwards
 * (8e66af4) never fired in practice: `last_active` was seconds old in every
 * two-phone test, so a frozen app got a data-only push and stayed silent. The
 * history is the report: "age message dilei aste, ekhon noy".
 *
 * liveSockets > 0 keeps the data-only path (rich actions intact) — except when
 * the user has ALSO gone quiet for IDLE_PUSH_WINDOW_MS, which catches a
 * half-open zombie socket on ROMs that freeze the process without closing TCP.
 * liveSockets < 0 means the realtime layer could not be asked, so the old
 * conservative idle rule is all we have. No double card: with the app in the
 * FOREGROUND Firebase still calls onMessageReceived and does not display the
 * payload's notification, so the rich card stays the only one.
 */
const IDLE_PUSH_WINDOW_MS = 5 * 60_000;

function recipientAlert(
  member: { last_active: string | null },
  preview: string,
  fromName: string,
  liveSockets = -1,
): { title: string; body: string; channel: string } | undefined {
  const sysCard = () => ({
    title: fromName || "KuchuPuchu",
    // The system draws this card without our process, so it cannot decrypt;
    // sealed pushes bypass this fallback and the app builds their card locally.
    body: preview === E2EE_PREVIEW ? "New message" : preview.slice(0, 120),
    channel: "kp_messages_v2",
  });
  const goneQuiet = () => {
    const last = member.last_active ? Date.parse(member.last_active) : 0;
    return !last || Date.now() - last >= IDLE_PUSH_WINDOW_MS;
  };
  // NO live socket (liveSockets === 0): the process is not connected — swiped
  // from recents, frozen by the launcher, killed, or never started. A high-
  // priority DATA-only message here is NOT delivered on MIUI/HyperOS & similar
  // (the user's exact report: "background swipe — massageddilivered but NO
  // notification"). The only way to guarantee the message is seen is the system
  // notification payload, which Google Play services draw without our process.
  // So: no socket => system payload (guaranteed card; no rich buttons possible,
  // but silence is worse).
  if (liveSockets === 0) return sysCard();
  // Live socket: the process IS running (it heartbeated within STALE_MS, so
  // this is trustworthy — an okhttp ping frame never surfaces here, so a
  // frozen/killed process stops being counted the moment it stops sending our
  // data heartbeat) and onMessageReceived WILL run. So keep DATA-ONLY so the
  // app draws its OWN rich card (Reply / Like / Mark-as-read) and the actions
  // are never lost on the device that needs them. NO idle-window override: a
  // backgrounded-but-alive process may make no HTTP calls for a long time, so
  // goneQuiet() (which reads last_active_at) is not a liveness signal here and
  // would wrongly demote a live recipient to a bare system payload.
  if (liveSockets > 0) return undefined;
  // Realtime layer unavailable: fall back to the conservative idle rule.
  if (goneQuiet()) return sysCard();
  return undefined;
}

async function membersOf(db: D1Database, convId: string) {
  // `muted` rides along: the send handler needs each recipient's mute flag
  // to route their push to a silent channel (one extra column, same query).
  // r69: `muted_msg` too — it is the MESSAGE half that silences a message
  // push, so a chat muted for calls only still rings the message tone.
  return all<{
    user_id: string;
    username: string | null;
    muted: number;
    muted_msg: number | null;
    hidden: number | null;
    last_active: string | null;
    priv_messages: string | null;
    priv_read_receipts: number | null;
    has_device: number;
  }>(
    db,
    `SELECT user_id, muted, muted_msg, hidden,
            (SELECT username FROM users WHERE id = members.user_id) AS username,
            (SELECT last_active_at FROM users WHERE id = members.user_id) AS last_active,
            (SELECT priv_messages FROM users WHERE id = members.user_id) AS priv_messages,
            members.priv_read_receipts,
            (SELECT EXISTS(SELECT 1 FROM devices WHERE devices.user_id = members.user_id)) AS has_device
       FROM members WHERE conv_id = ?`,
    convId,
  );
}

async function requireMember(db: D1Database, convId: string, userId: string) {
  // Conversation + this member's role in ONE statement, and the conversation
  // columns the hot routes re-fetched afterwards (disappear settings, delete
  // watermarks) ride along for free. The old shape was a conversations SELECT
  // plus a members SELECT on every messages GET/POST — extra D1 round trips
  // on the most-polled route in the app.
  const row = await one<{
    id: string;
    kind: string;
    title: string | null;
    owner_id: string | null;
    hidden_json: string | null;
    disappear_seconds: number | null;
    disappear_since: string | null;
    request_from: string | null;
    private_group: number | null;
    priv_read_receipts: number | null;
    last_read_at: string | null;
    role: string | null;
  }>(
    db,
    `SELECT c.id, c.kind, c.title, c.owner_id, c.hidden_json,
            c.disappear_seconds, c.disappear_since, c.request_from, c.private_group,
            m.priv_read_receipts, m.last_read_at, m.role
       FROM conversations c
       LEFT JOIN members m ON m.conv_id = c.id AND m.user_id = ?
      WHERE c.id = ?`,
    userId,
    convId,
  );
  if (!row) fail(404, "Conversation not found.");
  if (!row.role) fail(403, "You are not in this conversation.", "NOT_MEMBER");
  const conv = {
    id: row.id,
    kind: row.kind,
    title: row.title,
    owner_id: row.owner_id,
    hidden_json: row.hidden_json,
    disappear_seconds: row.disappear_seconds,
    disappear_since: row.disappear_since,
    request_from: row.request_from,
    private_group: Number(row.private_group ?? 0) === 1,
    priv_read_receipts: row.priv_read_receipts ?? null,
  };
  const member = { user_id: userId, role: row.role, last_read_at: row.last_read_at };
  return { conv, member };
}

/* ---------------- FCM push (Messenger mode) ---------------- */

type FcmServiceAccount = {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
};
type GoogleServicesJson = {
  project_info?: { project_id?: string; project_number?: string };
  client?: Array<{
    client_info?: { mobilesdk_app_id?: string; android_client_info?: { package_name?: string } };
    api_key?: Array<{ current_key?: string }>;
  }>;
};

function fcmPublicConfig(env: Env): Record<string, string> | null {
  if (!env.FCM_CONFIG) return null;
  try {
    const cfg = JSON.parse(env.FCM_CONFIG) as GoogleServicesJson;
    const clients = cfg.client ?? [];
    const mine =
      clients.find(
        (c) => c.client_info?.android_client_info?.package_name === "app.kuchupuchu.android",
      ) ?? clients[0];
    const out = {
      applicationId: mine?.client_info?.mobilesdk_app_id ?? "",
      apiKey: mine?.api_key?.[0]?.current_key ?? "",
      projectId: cfg.project_info?.project_id ?? "",
      senderId: cfg.project_info?.project_number ?? "",
    };
    if (!out.applicationId || !out.projectId) return null;
    return out;
  } catch {
    return null;
  }
}

let fcmTokenCache: { token: string; projectId: string; exp: number } | null = null;
// Cloudflare Realtime TURN credential cache (minted via rtc.live.cloudflare.com).
let turnCredCache: {
  server: { urls: string[]; username: string; credential: string };
  expiresAt: number;
} | null = null;

function base64UrlEncode(bytes: Uint8Array | string): string {
  let bin = "";
  if (typeof bytes === "string") bin = bytes;
  else for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function pemToPkcs8(pem: string): Uint8Array {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  const bin = atob(body);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Push used to fail with zero trace outside `wrangler tail`, and this account is
 * administered from a phone. One error_log row per isolate per distinct reason is
 * enough for a single D1 read to answer "is push dead, and why" (secret missing vs
 * Google rejecting the key vs the JSON being malformed) without any log access.
 */
const fcmDiagSeen = new Set<string>();
async function noteFcmDiag(db: D1Database, reason: string) {
  const key = reason.slice(0, 120);
  if (fcmDiagSeen.has(key)) return;
  fcmDiagSeen.add(key);
  try {
    await db
      .prepare("INSERT INTO error_log (id, stack, created_at) VALUES (?, ?, ?)")
      .bind(crypto.randomUUID(), `fcm_diag ${reason}`.slice(0, 2000), nowIso())
      .run();
  } catch {}
}

async function fcmAccessToken(env: Env): Promise<{ token: string; projectId: string } | null> {
  if (!env.FCM_CREDENTIALS) {
    await noteFcmDiag(env.DB, "credentials_secret_missing");
    return null;
  }
  if (fcmTokenCache && fcmTokenCache.exp > Date.now() + 60_000) {
    return { token: fcmTokenCache.token, projectId: fcmTokenCache.projectId };
  }
  try {
    const creds = JSON.parse(env.FCM_CREDENTIALS) as FcmServiceAccount;
    const tokenUri = creds.token_uri ?? "https://oauth2.googleapis.com/token";
    const now = Math.floor(Date.now() / 1000);
    const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = base64UrlEncode(
      JSON.stringify({
        iss: creds.client_email,
        scope: "https://www.googleapis.com/auth/firebase.messaging",
        aud: tokenUri,
        iat: now,
        exp: now + 3600,
      }),
    );
    const key = await crypto.subtle.importKey(
      "pkcs8",
      pemToPkcs8(creds.private_key) as unknown as ArrayBuffer,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      key,
      new TextEncoder().encode(`${header}.${claims}`),
    );
    const jwt = `${header}.${claims}.${base64UrlEncode(new Uint8Array(signature))}`;
    const res = await fetch(tokenUri, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 200);
      console.log("fcm_oauth_failed", JSON.stringify({ status: res.status, body: detail }));
      await noteFcmDiag(env.DB, `oauth_http_${res.status} ${detail}`);
      return null;
    }
    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) {
      console.log("fcm_oauth_no_token", JSON.stringify({}));
      await noteFcmDiag(env.DB, "oauth_reply_without_token");
      return null;
    }
    fcmTokenCache = {
      token: data.access_token,
      projectId: creds.project_id,
      exp: Date.now() + (data.expires_in ?? 3600) * 1000,
    };
    return { token: data.access_token, projectId: creds.project_id };
  } catch (err) {
    // Malformed/missing key material used to throw up into pushToUser()'s
    // catch and vanished as a silent push failure — keep a trace.
    const why = err instanceof Error ? err.message : String(err);
    console.log("fcm_oauth_exception", JSON.stringify({ err: why }));
    await noteFcmDiag(env.DB, `credentials_unusable ${why}`.slice(0, 300));
    return null;
  }
}

/**
 * `note` adds an FCM android NOTIFICATION payload on top of the data:
 * data-only messages never reach a swiped-away/killed app (the OS won't
 * spawn the process for them — classic MIUI complaint), but notification
 * messages are displayed straight by Google Play services, no app process
 * needed. WhatsApp-style delivery. When the app IS foreground the service
 * still gets onMessageReceived and renders its own rich UI.
 */
/**
 * Realtime fan-out into a ChatRoom Durable Object (keyed by conversation id
 * or "user:<id>" for a user's list channel). Without the binding (test
 * harness, older deploys) this is a deliberate NO-OP so REST behavior is
 * unchanged. Broadcast must never be able to fail a request: if the realtime
 * layer is down, the app degrades to exactly the polling it shipped with.
 */
async function broadcastRoomEvent(env: Env, roomKey: string, event: Record<string, unknown>) {
  if (!env.CHAT_ROOM) return;
  try {
    const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(roomKey));
    await stub.fetch("https://chat-room/broadcast", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });
  } catch (err) {
    console.log(
      "broadcast_failed",
      JSON.stringify({ roomKey, err: err instanceof Error ? err.message : String(err) }),
    );
  }
}

/**
 * Light "something in this conversation changed" poke for a user's chat list.
 *
 * Returns how many live WebSocket connections took the frame: -1 when the
 * realtime layer is unavailable (no binding / DO error, so the caller must not
 * read anything into it), 0 when the user has no open socket at all, 1+ when
 * (owner round 31 item 22: "live" = heartbeated within STALE_MS, and that
 * record lives in each socket's attachment so it survives the object's
 * hibernation — an in-memory map made a woken object answer 0 for a socket
 * that had heartbeated seconds earlier, i.e. bare payload card, no rich card)
 * the app process is demonstrably running. Senders use that number when
 * deciding whether a safe system-card fallback is available.
 */
async function pokeUserConversation(
  env: Env,
  userId: string,
  conversationId: string,
  at: string,
  senderId?: string,
  silent = false,
): Promise<number> {
  if (!env.CHAT_ROOM) return -1;
  try {
    const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(`user:${userId}`));
    const res = await stub.fetch("https://chat-room/broadcast", {
      method: "POST",
      headers: { "content-type": "application/json" },
      // msg:1 is what the app's process-level listener needs to play the
      // in-app message sound. senderId lets a client skip its own sends;
      // /silent still delivers the list poke but suppresses this alert.
      body: JSON.stringify({
        type: "conv",
        conversationId,
        at,
        msg: silent ? 0 : 1,
        senderId,
        ...(silent ? { silent: true } : {}),
      }),
    });
    const body = (await res.json().catch(() => null)) as { sent?: number } | null;
    if (typeof body?.sent !== "number") return -1;
    return body.sent;
  } catch (err) {
    console.log(
      "poke_failed",
      JSON.stringify({ userId, err: err instanceof Error ? err.message : String(err) }),
    );
    return -1;
  }
}

/**
 * The same list poke for a DELIVERY receipt. Deliberately without `msg: 1`:
 * that flag is the app's cue for the in-app "message received" sound, and a
 * receipt is not a message — with the flag, a sender sitting on the chat list
 * heard a new-message tone every time a recipient came back online.
 */
async function pokeUserReceipt(
  env: Env,
  userId: string,
  conversationId: string,
  at: string,
): Promise<void> {
  if (!env.CHAT_ROOM) return;
  try {
    const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(`user:${userId}`));
    await stub.fetch("https://chat-room/broadcast", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "conv", conversationId, at, receipt: 1 }),
    });
  } catch {
    /* a lost receipt poke costs one list tick, nothing more */
  }
}

/**
 * Owner round 32 (item 28): "the single tick never became a double tick once
 * the recipient came back online".
 *
 * A message sent while the recipient was offline is stored with
 * delivered_at = NULL (the FCM send was not accepted, or the device had no
 * token). Delivery was only ever recorded when the recipient OPENED that chat
 * (the messages GET) — so a recipient who came back online and merely looked at
 * the chat list left the sender on one tick indefinitely, and the sender's
 * tick could only move by the sender re-polling anyway.
 *
 * This is the WhatsApp rule instead: the recipient's device being reachable
 * again IS delivery. It runs when the recipient's user channel connects
 * (/ws/user) and on the chat-list poll (GET /api/conversations — also the app's
 * first request after a cold start, before any socket is up), stamps every
 * undelivered inbound row across all of the recipient's conversations, and
 * tells each sender right away (room "delivered" frame for an open chat + a
 * list poke for a sender sitting on the chat list), so the sender's tick moves
 * without them touching anything.
 *
 * Cost: one SELECT over the partial index (undelivered rows only — normally
 * zero rows, so a marker-gated list poll pays ~nothing), one UPDATE per
 * conversation with a backlog.
 */
async function markInboxDelivered(
  env: Env,
  db: D1Database,
  ctx: ExecutionContext,
  uid: string,
): Promise<number> {
  // Driven by the caller's OWN conversation list (IN-subquery on
  // idx_members_user), then one probe of the partial undelivered index per
  // chat: rows read ≈ member rows + backlog, never the table's undelivered
  // set as a whole (which grows with accounts that never return).
  const rows = await all<{ id: string; conv_id: string; sender_id: string }>(
    db,
    `SELECT id, conv_id, sender_id FROM messages
      WHERE conv_id IN (SELECT conv_id FROM members WHERE user_id = ?)
        AND delivered_at IS NULL AND sender_id IS NOT NULL AND sender_id != ''
        AND sender_id != ? AND kind != 'SYSTEM'
      ORDER BY created_at DESC
      LIMIT 400`,
    uid,
    uid,
  );
  if (!rows.length) return 0;
  const deliveredAt = nowIso();
  // ONE statement per 44 ids across every chat (not one per chat): the list
  // route's statement count must stay constant (test 04 pins it).
  for (const group of chunked(rows.map((r) => r.id))) {
    await run(
      db,
      `UPDATE messages SET delivered_at = ? WHERE id IN (${inSql(group.length)}) AND delivered_at IS NULL`,
      deliveredAt,
      ...group,
    );
  }
  const byConv = new Map<string, { ids: string[]; senders: Set<string> }>();
  for (const r of rows) {
    const bucket = byConv.get(r.conv_id) ?? { ids: [], senders: new Set<string>() };
    bucket.ids.push(r.id);
    bucket.senders.add(r.sender_id);
    byConv.set(r.conv_id, bucket);
  }
  for (const [convId, bucket] of byConv) {
    const senderIds = [...bucket.senders];
    ctx.waitUntil(
      broadcastRoomEvent(env, convId, {
        type: "delivered",
        conversationId: convId,
        messageIds: bucket.ids,
        senderIds,
        at: deliveredAt,
      }),
    );
    for (const senderId of senderIds) {
      ctx.waitUntil(pokeUserReceipt(env, senderId, convId, deliveredAt));
    }
  }
  return rows.length;
}

/**
 * Message push that honours "Hide chat" (owner round 31 item 26) for the
 * bot/system senders, which do not go through the member loop of the main
 * send route: a recipient who hid the conversation gets nothing.
 */
async function pushMessageUnlessHidden(
  env: Env,
  db: D1Database,
  userId: string,
  convId: string,
  data: Record<string, string>,
  note?: { title: string; body: string; channel: string },
): Promise<boolean> {
  const m = await one<{ hidden: number | null }>(
    db,
    "SELECT hidden FROM members WHERE conv_id = ? AND user_id = ?",
    convId,
    userId,
  );
  if (Number(m?.hidden ?? 0) === 1) return false;
  // Bot-generated photos and any explicitly sealed payload also need the app
  // process so it can fetch/decrypt locally; never let Play services draw a
  // placeholder card that bypasses that work.
  const needsDeviceRendering =
    data.type === "message" && (data.kp_e2ee === "1" || !!data.kp_media?.startsWith("/api/"));
  return pushToUser(env, db, userId, data, needsDeviceRendering ? undefined : note);
}

/**
 * Realtime signalling relay into the per-call CallSignal Durable Object.
 * Same contract as broadcastRoomEvent: no binding / any failure => no-op,
 * the REST write has already landed and polling still works.
 */
async function broadcastCallEvent(env: Env, callId: string, event: Record<string, unknown>) {
  if (!env.CALL_SIGNAL) return;
  try {
    const stub = env.CALL_SIGNAL.get(env.CALL_SIGNAL.idFromName(callId));
    await stub.fetch("https://call-signal/broadcast", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });
  } catch (err) {
    console.log(
      "call_broadcast_failed",
      JSON.stringify({ callId, err: err instanceof Error ? err.message : String(err) }),
    );
  }
}

async function relayPushToKpEdge(
  env: Env,
  userId: string,
  data: Record<string, string>,
  note?: { title: string; body: string; channel: string; tag?: string },
): Promise<boolean | null> {
  const origin = String(env.KP_PUSH_ORIGIN ?? "")
    .trim()
    .replace(/\/+$/, "");
  const key = String(env.FEDERATION_PUSH_KEY ?? "").trim();
  if (!origin || !key) return null;
  try {
    const parsed = new URL(origin);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/"
    )
      return null;
    // Registrations are owned by THIS authority after cutover, not the frozen edge DB.
    const devices = await all<{ token: string }>(
      env.DB,
      "SELECT token FROM devices WHERE user_id = ?",
      userId,
    );
    if (!devices.length) return false;
    const response = await fetch(`${origin}/api/internal/federation/push`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        userId,
        data,
        note: note ?? null,
        deviceTokens: devices.map((device) => device.token),
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return false;
    const body = (await response.json().catch(() => null)) as { accepted?: boolean } | null;
    return body?.accepted === true;
  } catch {
    return false;
  }
}

async function pushToUser(
  env: Env,
  db: D1Database,
  userId: string,
  data: Record<string, string>,
  note?: { title: string; body: string; channel: string; tag?: string },
  deviceTokens?: string[],
): Promise<boolean> {
  try {
    const auth = await fcmAccessToken(env);
    if (!auth) {
      const relayed = await relayPushToKpEdge(env, userId, data, note);
      if (relayed !== null) return relayed;
      // Used to be a silent `return false`: if FCM_CREDENTIALS was ever bad
      // or the Google token exchange failed, EVERY push quietly died with zero
      // trace and no 5xx — the exact shape of a "notifications broke" report.
      console.log(
        "fcm_no_auth",
        JSON.stringify({ hasCreds: !!env.FCM_CREDENTIALS, hasConfig: !!env.FCM_CONFIG }),
      );
      return false;
    }
    const rows =
      deviceTokens === undefined
        ? await all<{ token: string }>(db, "SELECT token FROM devices WHERE user_id = ?", userId)
        : deviceTokens.map((token) => ({ token }));
    const badgeCount = Number(data.unreadTotal ?? 0);
    const notificationCount =
      Number.isSafeInteger(badgeCount) && badgeCount > 0 ? badgeCount : null;
    if (rows.length === 0) {
      // No token ever registered for this recipient: a "missing" notification
      // that is entirely explainable — surface it in tail instead of silence.
      console.log("fcm_no_device", JSON.stringify({ userId: userId.slice(0, 8) }));
    }
    // One round trip per device used to be sequential; a user on three devices
    // waited for three serial FCM calls before the loop finished.
    let anyAccepted = false;
    await Promise.all(
      rows.map(async (row) => {
        try {
          const res = await fetch(
            `https://fcm.googleapis.com/v1/projects/${auth.projectId}/messages:send`,
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${auth.token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                message: {
                  token: row.token,
                  android: {
                    priority: "HIGH",
                    ttl: "86400s",
                    ...(note
                      ? {
                          notification: {
                            title: note.title,
                            body: note.body,
                            channel_id: note.channel,
                            // Owner round 32 (items 1A/1B/26): the payload card is
                            // drawn without the app's handler only when the process
                            // is dead (or Play services proxies it for a process the
                            // OEM will not start). Without an icon it fell back to the
                            // launcher icon, which is adaptive and therefore unusable
                            // in the shade — hence the generic glyph the owner saw.
                            // `proxy` is deliberately left at its default
                            // (IF_PRIORITY_LOWERED): the Play-services fallback is the
                            // only card a MIUI/ColorOS-blocked process ever shows.
                            icon: "ic_stat_kp",
                            color: "#F59E0B",
                            ...(notificationCount != null
                              ? { notification_count: notificationCount }
                              : {}),
                            // Same tag on a call's ring card and its missed-call
                            // card: the OS REPLACES the first with the second, so
                            // "X is calling" cannot stay in the shade after the
                            // call ended — even when no process of ours ever ran.
                            ...(note.tag ? { tag: note.tag } : {}),
                          },
                        }
                      : {}),
                    data,
                  },
                },
              }),
            },
          );
          if (res.status < 400) {
            anyAccepted = true;
            return;
          }
          // FCM says the app no longer exists on that device — keep the row
          // and every future push to this user pays for a dead token (and
          // could get throttled). Drop it.
          if (res.status === 404) {
            await run(db, "DELETE FROM devices WHERE token = ?", row.token).catch(() => {});
          }
          const err = (await res.json().catch(() => null)) as {
            error?: { details?: Array<{ reason?: string }>; message?: string };
          } | null;
          // Temporary telemetry: we shipped notification payloads blind —
          // surface the exact FCM rejection so background-push reports are
          // diagnosable from `wrangler tail`.
          console.log(
            "fcm_error",
            JSON.stringify({
              status: res.status,
              msg: err?.error?.message,
              details: err?.error?.details,
            }),
          );
          const reason = err?.error?.details?.[0]?.reason;
          // UNREGISTERED is the only "this token is dead" signal. INVALID_ARGUMENT
          // was in here too, which meant one malformed payload pruned every
          // perfectly good device the user had.
          if (reason === "UNREGISTERED") {
            await run(db, "DELETE FROM devices WHERE token = ?", row.token);
          }
        } catch {
          /* per-device failures must not sink the others */
        }
      }),
    );
    return anyAccepted;
  } catch {
    /* push is best-effort */
  }
  return false;
}

/* ---------------- Web Push: the browser doorbell (slice H) ----------------
 *
 * The phone's doorbell is FCM above. A browser has no FCM, so this pipeline
 * speaks the open Web Push stack instead — VAPID-signed JWTs (RFC 8292) and
 * RFC 8291 encrypted payloads — and it is a SEPARATE registry from `devices`
 * on purpose: the parity plan (§7.4) forbids reusing the phone's FCM route as
 * a web subscription.
 *
 * The load-bearing privacy rule: the payload is GENERIC. It carries a type and
 * nothing else — no message text, no sender name, not even the conversation
 * id. The push service (Google/Mozilla) learns only "something happened for
 * this subscription", the notification shows a generic line, and the app
 * fetches whatever it may show through the normal authenticated API once the
 * user opens it. A web doorbell that carried a plaintext preview would be a
 * hole straight through the KP1 seal, so contract case 77 decrypts every send
 * and fails if the body text or the sender name is inside.
 *
 * Delivery is best-effort by definition (plan §3 line "Web Push + Notification
 * API": delivery/closed-app wake is not guaranteed), and the UI says so.
 */

const WEB_PUSH_SUB_LIMIT = 8; // browsers per user; the oldest is evicted past this
const WEB_PUSH_FAILURE_LIMIT = 5; // 5xx-streak that retires a subscription
const WEB_PUSH_TTL_MESSAGE_S = 60; // a doorbell older than a minute is stale news
const WEB_PUSH_TTL_CALL_S = 300; // a missed/ringing call may wait for the user a bit longer

type WebPushSubRow = {
  endpoint: string;
  user_id: string;
  p256dh: string;
  auth: string;
  created_at: string;
  failures: number;
};

const B64URL_RE = /^[A-Za-z0-9_-]+$/;

function base64UrlDecode(text: string): Uint8Array<ArrayBuffer> | null {
  const clean = text.replace(/=+$/, "");
  if (!clean || !B64URL_RE.test(clean) || clean.length % 4 === 1) return null;
  try {
    const bin = atob(clean.replace(/-/g, "+").replace(/_/g, "/"));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** HKDF-SHA256 extract+expand in one SubtleCrypto pass, returned as bytes. */
async function hkdfBits(
  ikm: Uint8Array<ArrayBuffer>,
  salt: Uint8Array<ArrayBuffer>,
  info: Uint8Array<ArrayBuffer>,
  bytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info },
    key,
    bytes * 8,
  );
  return new Uint8Array(bits);
}

type VapidKeys = {
  privateKey: CryptoKey;
  /** The uncompressed P-256 point (65 bytes) the client hands to PushManager. */
  publicKeyRaw: Uint8Array;
};

let vapidKeyCache: { source: string; keys: VapidKeys } | null = null;

async function vapidKeys(env: Env): Promise<VapidKeys | null> {
  if (!env.VAPID_PRIVATE_KEY) return null;
  if (vapidKeyCache && vapidKeyCache.source === env.VAPID_PRIVATE_KEY) return vapidKeyCache.keys;
  try {
    const der = base64UrlDecode(env.VAPID_PRIVATE_KEY);
    if (!der) return null;
    const privateKey = await crypto.subtle.importKey(
      "pkcs8",
      der,
      { name: "ECDSA", namedCurve: "P-256" },
      true, // extractable ONLY so the public point can be read back out
      ["sign"],
    );
    const jwk = await crypto.subtle.exportKey("jwk", privateKey);
    const x = base64UrlDecode(jwk.x ?? "");
    const y = base64UrlDecode(jwk.y ?? "");
    if (!x || x.length !== 32 || !y || y.length !== 32) return null;
    const keys: VapidKeys = {
      privateKey,
      publicKeyRaw: concatBytes(new Uint8Array([0x04]), x, y),
    };
    vapidKeyCache = { source: env.VAPID_PRIVATE_KEY, keys };
    return keys;
  } catch {
    return null;
  }
}

/** The RFC 8292 VAPID JWT: ES256, audience = the push service's origin. */
async function vapidJwt(env: Env, keys: VapidKeys, audience: string): Promise<string | null> {
  try {
    const header = { typ: "JWT", alg: "ES256" };
    const claims = {
      aud: audience,
      exp: Math.floor(Date.now() / 1000) + 12 * 3600,
      sub: env.VAPID_SUBJECT || "mailto:push@kuchupuchu.app",
    };
    const enc = new TextEncoder();
    const signingInput = `${base64UrlEncode(enc.encode(JSON.stringify(header)))}.${base64UrlEncode(
      enc.encode(JSON.stringify(claims)),
    )}`;
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      keys.privateKey,
      enc.encode(signingInput),
    );
    return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
  } catch {
    return null;
  }
}

/**
 * RFC 8291 `aes128gcm` record for one subscription: an ephemeral P-256 pair,
 * ECDH against the browser's p256dh, the `WebPush: info` binding, then the
 * content-encoding's own HKDF pair for key + nonce. The returned bytes are the
 * whole request body (header block + ciphertext).
 */
async function encryptWebPush(
  sub: Pick<WebPushSubRow, "p256dh" | "auth">,
  plaintext: Uint8Array<ArrayBuffer>,
): Promise<{ body: Uint8Array<ArrayBuffer>; ephPublic: Uint8Array<ArrayBuffer> } | null> {
  try {
    const uaPublic = base64UrlDecode(sub.p256dh);
    const authSecret = base64UrlDecode(sub.auth);
    if (!uaPublic || uaPublic.length !== 65 || !authSecret || authSecret.length !== 16) return null;
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ]);
    const uaKey = await crypto.subtle.importKey(
      "raw",
      uaPublic,
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    );
    const ecdh = new Uint8Array(
      await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, pair.privateKey, 256),
    );
    const ephPublic = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const enc = new TextEncoder();
    // PRK = HKDF(auth_secret, ecdh); IKM = Expand(PRK, "WebPush: info" ‖ 0 ‖ ua ‖ as)
    const ikm = await hkdfBits(
      ecdh,
      authSecret,
      concatBytes(enc.encode("WebPush: info"), new Uint8Array([0]), uaPublic, ephPublic),
      32,
    );
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const cek = await hkdfBits(ikm, salt, enc.encode("Content-Encoding: aes128gcm\0"), 16);
    const nonce = await hkdfBits(ikm, salt, enc.encode("Content-Encoding: nonce\0"), 12);
    const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
    // aes128gcm delimiter: plaintext ‖ 0x02 marks the FINAL record.
    const padded = concatBytes(plaintext, new Uint8Array([0x02]));
    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, padded),
    );
    const recordSize = 4096;
    const header = concatBytes(
      salt,
      new Uint8Array([
        (recordSize >>> 24) & 0xff,
        (recordSize >>> 16) & 0xff,
        (recordSize >>> 8) & 0xff,
        recordSize & 0xff,
      ]),
      new Uint8Array([ephPublic.length]),
      ephPublic,
    );
    return { body: concatBytes(header, ciphertext), ephPublic };
  } catch {
    return null;
  }
}

/**
 * Deliver one generic doorbell to one subscription and keep the registry
 * honest from the push service's answers: 404/410 = the browser is gone (the
 * row dies at once), a 5xx bumps the failure counter until the limit retires
 * it, and a success resets the counter.
 */
async function sendWebPush(
  env: Env,
  db: D1Database,
  sub: WebPushSubRow,
  payload: string,
  ttlSeconds: number,
): Promise<boolean> {
  const keys = await vapidKeys(env);
  if (!keys) return false;
  let audience: string;
  try {
    audience = new URL(sub.endpoint).origin;
  } catch {
    await run(db, "DELETE FROM web_push_subs WHERE endpoint = ?", sub.endpoint).catch(() => {});
    return false;
  }
  const jwt = await vapidJwt(env, keys, audience);
  if (!jwt) return false;
  const encrypted = await encryptWebPush(sub, new TextEncoder().encode(payload));
  if (!encrypted) {
    // A subscription this worker cannot encrypt for is dead weight.
    await run(db, "DELETE FROM web_push_subs WHERE endpoint = ?", sub.endpoint).catch(() => {});
    return false;
  }
  try {
    const res = await fetch(sub.endpoint, {
      method: "POST",
      headers: {
        authorization: `WebPush ${jwt}`,
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        "crypto-key": `p256ecdsa=${base64UrlEncode(keys.publicKeyRaw)}`,
        ttl: String(ttlSeconds),
      },
      body: encrypted.body,
    });
    if (res.status >= 200 && res.status < 300) {
      if (sub.failures > 0) {
        await run(db, "UPDATE web_push_subs SET failures = 0 WHERE endpoint = ?", sub.endpoint);
      }
      return true;
    }
    if (res.status === 404 || res.status === 410) {
      await run(db, "DELETE FROM web_push_subs WHERE endpoint = ?", sub.endpoint).catch(() => {});
      return false;
    }
    if (res.status !== 429) {
      const failures = sub.failures + 1;
      if (failures >= WEB_PUSH_FAILURE_LIMIT) {
        await run(db, "DELETE FROM web_push_subs WHERE endpoint = ?", sub.endpoint).catch(() => {});
      } else {
        await run(
          db,
          "UPDATE web_push_subs SET failures = ? WHERE endpoint = ?",
          failures,
          sub.endpoint,
        );
      }
    }
    return false;
  } catch {
    // Network trouble is transient; the 5xx counter, not an exception, retires
    // a subscription.
    return false;
  }
}

/**
 * Fan the generic doorbell out to every one of the user's browser
 * subscriptions. Returns whether ANY delivery was accepted. The payload is
 * built here and nowhere else — one place guarantees it stays generic.
 * `silent` rides as `s:1` so a chat muted for messages still updates its
 * browser quietly instead of ringing (Android's silent-channel mirror).
 */
async function webPushToUser(
  env: Env,
  db: D1Database,
  userId: string,
  kind: "kp.msg" | "kp.call",
  ttlSeconds: number,
  silent = false,
  mentioned = false,
): Promise<boolean> {
  if (!env.VAPID_PRIVATE_KEY) return false;
  const subs = await all<WebPushSubRow>(
    db,
    "SELECT * FROM web_push_subs WHERE user_id = ?",
    userId,
  );
  if (subs.length === 0) return false;
  const payload = JSON.stringify({
    t: kind,
    ...(silent ? { s: 1 } : {}),
    ...(kind === "kp.msg" && mentioned ? { m: 1 } : {}),
  });
  let anyAccepted = false;
  await Promise.all(
    subs.map(async (sub) => {
      try {
        if (await sendWebPush(env, db, sub, payload, ttlSeconds)) anyAccepted = true;
      } catch {
        /* one dead browser must not sink the others */
      }
    }),
  );
  return anyAccepted;
}

/** Server-side reaper for stale RINGING calls.
 *
 * The MISSED transition + `missed_call` push used to live ONLY inside
 * GET /api/calls/active, so when both phones were backgrounded nobody polled
 * and a call stayed RINGING forever: the callee's "X is calling" card hung
 * with no "Missed call" card (the reported stuck-card bug). Now it also runs
 * on a one-minute cron, so the call flips to MISSED and the missed-call push
 * fires without any client poll. Returns how many calls it reaped.
 */
/* ---------- §52: observability that fits a D1 budget ---------- */

/**
 * The metrics the architecture doc asks for (§52: message delivery, call setup
 * success/failure, reconnects, network-error and push diagnostics) as **daily
 * rollups**, not an event log.
 *
 * The shape is a quota decision, not a taste one: this project already lost a day to
 * D1 row reads, and a `call_events`/`push_events` table looks free at write time and
 * then bills on every read ("how many calls failed yesterday?" = scan). So each
 * source keeps a rowid watermark, a run reads only the rows appended since the last
 * run (a `rowid > lo AND rowid <= hi` range — a bounded scan of *new* rows, never of
 * the table), and the day's counters are summed into one row per (day, key).
 *
 * Watermark and counters move in a single `db.batch()`, which D1 runs as one
 * transaction: a crash in the middle cannot leave a day double-counted or a window
 * skipped. A first-ever run sets the watermarks to today's max rowid and counts
 * nothing — no backfill scan, and no pretending history we did not record.
 */
const PRUNE_MARKER = "prune.done";

const METRIC_SOURCES: {
  source: string;
  table: string;
  /** Aggregates over the new-row window, bucketed by the day each row belongs to. */
  sql: string;
  /** [metric key, column] — one SQL aggregate per metric, so there is nothing to drift. */
  metrics: [string, string][];
}[] = [
  {
    source: "messages",
    table: "messages",
    sql: `SELECT substr(created_at, 1, 10) AS day,
                  COUNT(*) AS sent,
                  SUM(CASE WHEN kind = 'TEXT' THEN 1 ELSE 0 END) AS text_n,
                  SUM(CASE WHEN kind <> 'TEXT' THEN 1 ELSE 0 END) AS media_n
             FROM messages WHERE rowid > ? AND rowid <= ? GROUP BY day`,
    metrics: [
      ["msg.sent", "sent"],
      ["msg.text", "text_n"],
      ["msg.media", "media_n"],
    ],
  },
  {
    source: "calls",
    table: "calls",
    sql: `SELECT substr(created_at, 1, 10) AS day,
                  COUNT(*) AS attempts,
                  SUM(CASE WHEN started_at IS NOT NULL THEN 1 ELSE 0 END) AS connected,
                  SUM(CASE WHEN status = 'MISSED' THEN 1 ELSE 0 END) AS missed,
                  SUM(CASE WHEN status = 'DECLINED' THEN 1 ELSE 0 END) AS declined,
                  SUM(CASE WHEN reoffer_sdp IS NOT NULL THEN 1 ELSE 0 END) AS reconnected,
                  SUM(CASE WHEN started_at IS NOT NULL THEN
                        COALESCE(strftime('%s', started_at) - strftime('%s', created_at), 0)
                      ELSE 0 END) AS setup_s,
                  SUM(CASE WHEN started_at IS NOT NULL AND ended_at IS NOT NULL THEN
                        COALESCE(strftime('%s', ended_at) - strftime('%s', started_at), 0)
                      ELSE 0 END) AS talk_s
             FROM calls WHERE rowid > ? AND rowid <= ? GROUP BY day`,
    metrics: [
      ["call.attempts", "attempts"],
      ["call.connected", "connected"],
      ["call.missed", "missed"],
      ["call.declined", "declined"],
      ["call.reconnected", "reconnected"],
      ["call.setup_s", "setup_s"],
      ["call.talk_s", "talk_s"],
    ],
  },
  {
    source: "error_log",
    table: "error_log",
    sql: `SELECT substr(created_at, 1, 10) AS day,
                  COUNT(*) AS rows_n,
                  SUM(CASE WHEN substr(stack, 1, 8) = 'fcm_diag' THEN 1 ELSE 0 END) AS fcm,
                  SUM(CASE WHEN substr(stack, 1, 6) = 'CLIENT' THEN 1 ELSE 0 END) AS client,
                  SUM(CASE WHEN substr(stack, 1, 8) <> 'fcm_diag' AND substr(stack, 1, 6) <> 'CLIENT' THEN 1 ELSE 0 END) AS worker
             FROM error_log WHERE rowid > ? AND rowid <= ? GROUP BY day`,
    metrics: [
      ["err.rows", "rows_n"],
      ["err.push_diag", "fcm"],
      ["err.client", "client"],
      ["err.worker", "worker"],
    ],
  },
];

/**
 * §52's last uncovered line: "Backend latency".
 *
 * The hourly cron calls its own `/api/health` handler in-process a few times and
 * stores the raw sample count, the sum of milliseconds, and the failure count.
 * `lat.sum_ms / lat.count` is then a mean over those samples, comparable hour to
 * hour and day to day. (M6: this used to be a network subrequest to SELF_ORIGIN, but
 * a cron isolate's self-subrequest failed 100% in production — 72 lat.err a day with
 * zero samples while the same URL answered 200 to outside traffic — so the egress
 * leg was the failure, not the backend. In-process measures the worker itself with
 * no egress to block and no subrequest cost; and note `/api/health` runs no D1
 * statement, so the number is handler time, not a database round trip.)
 *
 * What this deliberately is not: a percentile of real traffic. That would need a
 * per-request timing written to D1 — one write per request on a worker whose cron
 * already fires every minute, i.e. the exact quota pattern §52 exists to avoid — and a
 * "p95" derived from a handful of in-isolate samples would be a fabricated number. The
 * dashboard's own Workers Metrics has the real distribution when a bad day needs one.
 *
 * A day where the probe could not run records `lat.err` rather than a reassuring zero.
 */
export const LAT_PROBE_PATH = "/api/health";
export const LAT_SAMPLES = 3;
/** A hung origin must not stall the cron that reaps stale calls every minute. */
export const LAT_TIMEOUT_MS = 5_000;

export async function probeBackendLatency(
  db: D1Database,
  origin: string | undefined,
  now = new Date(),
  fetcher: typeof fetch = fetch,
): Promise<{ count: number; sumMs: number; errors: number }> {
  let count = 0;
  let sumMs = 0;
  let errors = 0;
  if (origin) {
    const url = `${origin.replace(/\/+$/, "")}${LAT_PROBE_PATH}`;
    for (let i = 0; i < LAT_SAMPLES; i++) {
      const started = performance.now();
      try {
        const res = await fetcher(url, {
          method: "GET",
          signal: AbortSignal.timeout(LAT_TIMEOUT_MS),
        });
        if (res.ok) {
          count++;
          sumMs += Math.max(1, Math.round(performance.now() - started));
        } else {
          errors++;
        }
      } catch {
        errors++;
      }
    }
  }
  // Counters, not gauges: the hour that runs later must add to today, not replace it,
  // or `sum / count` would describe only the last hour of the day.
  const day = now.toISOString().slice(0, 10);
  await db.batch([
    counterUpsert(db, day, "lat.count", count),
    counterUpsert(db, day, "lat.sum_ms", sumMs),
    counterUpsert(db, day, "lat.err", errors),
  ]);
  return { count, sumMs, errors };
}

/**
 * The one statement that knows how a *gauge* is written: the newest number wins, so
 * re-running an hour is idempotent. `pruneAgedRows` uses it for its day marker for the
 * same reason it must not accumulate.
 */
function gaugeUpsert(db: D1Database, day: string, key: string, value: number): D1PreparedStatement {
  return db
    .prepare(
      "INSERT INTO metrics_daily (day, key, value) VALUES (?, ?, ?) ON CONFLICT(day, key) DO UPDATE SET value = excluded.value",
    )
    .bind(day, key, value);
}

/**
 * The one statement that knows how a *counter* accumulates. Both the table rollups and
 * the latency probe below go through it, so "counters add, gauges replace" has exactly
 * one implementation that can drift, and a new metric source cannot quietly invent a
 * third conflict clause.
 */
function counterUpsert(
  db: D1Database,
  day: string,
  key: string,
  value: number,
): D1PreparedStatement {
  return db
    .prepare(
      "INSERT INTO metrics_daily (day, key, value) VALUES (?, ?, ?) ON CONFLICT(day, key) DO UPDATE SET value = value + excluded.value",
    )
    .bind(day, key, value);
}

/**
 * Age-based cleanup, at most once per UTC day, keyed on a marker row instead of the
 * wall clock. The windows are 7 days (`error_log`) and 60 days (`devices`), so the
 * 1 439 extra runs a day buy nothing — and a `DELETE` whose WHERE has no index to
 * seek on reads *every* row of the table whether or not it changes one, which is
 * exactly how this worker exhausted D1's free-tier row reads on 2026-09-02. A marker
 * row (not `getUTCHours() === 3`) means the cadence survives a restarted isolate, does
 * not depend on the cron happening to fire in a particular minute, and is visible in
 * `metrics_daily` as `prune.done` for the day.
 *
 * Returns `null` when today's prune has already run. The caller must not let a
 * failure here stop the rollups below; both `ensureSchema` and the cron gate call it.
 */
export async function pruneAgedRows(
  db: D1Database,
  now: Date,
): Promise<{ errorLog: number; devices: number; qrSessions: number } | null> {
  const day = now.toISOString().slice(0, 10);
  const done = await one<{ value: number }>(
    db,
    "SELECT value FROM metrics_daily WHERE day = ? AND key = ?",
    day,
    PRUNE_MARKER,
  );
  if (done) return null;
  const errorLog = await run(
    db,
    "DELETE FROM error_log WHERE created_at < ?",
    new Date(now.getTime() - 7 * 864e5).toISOString(),
  );
  // A device that has not re-registered in 60 days is an uninstalled app (the
  // handle is refreshed on every start and on boot). Pushing at it is wasted work,
  // and an FCM token that has been dead that long is never coming back.
  const devices = await run(
    db,
    "DELETE FROM devices WHERE updated_at < ?",
    new Date(now.getTime() - 60 * 864e5).toISOString(),
  );
  // Abandoned QR logins (the browser tab closed, nobody scanned it, or it
  // finished and nobody is ever coming back to poll it again) have no
  // in-request path that cleans them up — unlike login_requests, which the
  // waiting device's own poll lazily expires. One day of headroom past the
  // 2-minute TTL is generous; the index makes this a cheap indexed delete.
  const qrSessions = await run(
    db,
    "DELETE FROM web_login_sessions WHERE expires_at < ?",
    new Date(now.getTime() - 864e5).toISOString(),
  );
  // Gauges replace, and this has to be idempotent for the day: a marker written
  // through the counter path would read 2, 3, 4 and could not be told apart from a
  // day that pruned several times.
  await db.batch([gaugeUpsert(db, day, PRUNE_MARKER, 1)]);
  return { errorLog, devices, qrSessions };
}

/**
 * Rollups are hourly, not per cron tick: the cron that prunes `error_log` runs every
 * minute (§ stale-RINGING reaping needs that), and metrics do not — an hourly gate
 * costs 4 reads when nothing happened and ~8 + one batch when it did.
 */
export function shouldRollupMetrics(now: Date): boolean {
  return now.getUTCMinutes() === 0;
}

/**
 * @returns the number of (day, key) rows touched — 0 on a quiet hour.
 */
export async function rollupMetrics(db: D1Database, now = new Date()): Promise<number> {
  const day = now.toISOString().slice(0, 10);
  const writes: D1PreparedStatement[] = [];
  let touched = 0;

  for (const src of METRIC_SOURCES) {
    // One statement answers "where did we stop" and "how far can we go" for a table.
    const win = await db
      .prepare(
        `SELECT (SELECT hi FROM metrics_wm WHERE source = ?) AS lo,
                (SELECT COALESCE(MAX(rowid), 0) FROM ${src.table}) AS hi`,
      )
      .bind(src.source)
      .first<{ lo: number | null; hi: number }>();
    const hi = win?.hi ?? 0;
    const lo = win?.lo;
    if (lo === null || lo === undefined) {
      // First run: start counting from now, do not scan history.
      writes.push(
        db
          .prepare(
            "INSERT INTO metrics_wm (source, hi) VALUES (?, ?) ON CONFLICT(source) DO UPDATE SET hi = excluded.hi",
          )
          .bind(src.source, hi),
      );
      continue;
    }
    if (hi <= lo) continue;
    const rows = await db
      .prepare(src.sql)
      .bind(lo, hi)
      .all<{ day: string } & Record<string, number>>();
    for (const r of rows.results ?? []) {
      for (const [key, col] of src.metrics) {
        const v = Number(r[col] ?? 0);
        if (!Number.isFinite(v) || v === 0) continue;
        touched++;
        writes.push(counterUpsert(db, r.day ?? day, key, v));
      }
    }
    writes.push(
      db
        .prepare(
          "INSERT INTO metrics_wm (source, hi) VALUES (?, ?) ON CONFLICT(source) DO UPDATE SET hi = excluded.hi",
        )
        .bind(src.source, hi),
    );
  }

  // A gauge, not a counter: how many accounts have a live push target right now.
  // `devices` is small by construction (the same cron prunes it at 60 days), so this
  // is the one number worth reading on the dot rather than deriving from a window.
  const active = await db
    .prepare("SELECT COUNT(DISTINCT user_id) AS users FROM devices WHERE updated_at >= ?")
    .bind(new Date(now.getTime() - 864e5).toISOString())
    .first<{ users: number }>();
  touched++;
  writes.push(gaugeUpsert(db, day, "dev.active24h", active?.users ?? 0));

  // Metrics are not an archive: 90 days covers the longest debugging window this
  // project has needed, and keeps the table's row count flat forever.
  writes.push(
    db
      .prepare("DELETE FROM metrics_daily WHERE day < ?")
      .bind(new Date(now.getTime() - 90 * 864e5).toISOString().slice(0, 10)),
  );

  await db.batch(writes);
  return touched;
}

// `/api/calls/active` is polled on sub-second to 1.5s safety ticks, but stale
// calls only need reaping once per cron interval. Gate the request path per
// isolate so healthy call-list polling stays unchanged while repeated scans
// disappear; the independent one-minute cron remains the no-client guarantee.
const CALL_REAPER_INTERVAL_MS = 60_000;
let nextCallReaperAt = 0;
async function reapStaleCallsIfDue(
  env: Env,
  db: D1Database,
  ctx: ExecutionContext,
): Promise<number> {
  const now = Date.now();
  if (now < nextCallReaperAt) return 0;
  // Set before awaiting so overlapping polls in the same isolate coalesce.
  nextCallReaperAt = now + CALL_REAPER_INTERVAL_MS;
  return reapStaleCalls(env, db, ctx);
}

async function reapStaleCalls(env: Env, db: D1Database, ctx: ExecutionContext): Promise<number> {
  const cutoff = new Date(Date.now() - 60_000).toISOString();
  const stale = await all<{ id: string; caller_id: string; callee_id: string; kind: string }>(
    db,
    "SELECT id, caller_id, callee_id, kind FROM calls WHERE status = 'RINGING' AND created_at < ?",
    cutoff,
  );
  // Round 24: a call that went ACTIVE and then had BOTH processes frozen or
  // killed stayed ACTIVE forever — the row blocked every future call between
  // the pair (LINE_BUSY on create) and the client restored it as a ghost
  // "in call" at every open. An ACTIVE call older than 3 minutes whose
  // signalling room has no live, heartbeating participant is over: end it.
  const activeCutoff = new Date(Date.now() - 3 * 60_000).toISOString();
  const maybeDead = await all<{ id: string; caller_id: string; callee_id: string; kind: string }>(
    db,
    "SELECT id, caller_id, callee_id, kind FROM calls WHERE status = 'ACTIVE' AND COALESCE(started_at, created_at) < ?",
    activeCutoff,
  );
  for (const row of maybeDead) {
    let live = 1; // conservative default: if the DO can't be asked, keep the call
    try {
      if (!env.CALL_SIGNAL) continue;
      const stub = env.CALL_SIGNAL.get(env.CALL_SIGNAL.idFromName(row.id));
      const res = await stub.fetch("https://call-signal/live");
      const body = (await res.json()) as { live?: number };
      live = body.live ?? 1;
    } catch {
      /* keep the call — never end a possibly-live call on an internal error */
    }
    if (live > 0) continue;
    const changed = await run(
      db,
      "UPDATE calls SET status = 'ENDED', ended_at = ? WHERE id = ? AND status = 'ACTIVE'",
      nowIso(),
      row.id,
    );
    if (changed > 0) {
      if (row.callee_id === "") {
        await run(
          db,
          "UPDATE call_members SET state = 'LEFT' WHERE call_id = ? AND state IN ('RINGING', 'JOINED')",
          row.id,
        );
        await logGroupCallEvent(db, row.id, "ENDED");
      } else {
        await logCallEvent(db, row.caller_id, row.callee_id, row.kind, "ENDED");
      }
      // Both sides hear it instantly; a frozen phone clears on its next poll.
      ctx.waitUntil(
        broadcastCallEvent(env, row.id, {
          type: "state",
          callId: row.id,
          status: "ENDED",
        }),
      );
    }
  }
  let reaped = 0;
  for (const row of stale) {
    // Owner round 32 (item 5b): a GROUP call nobody joined within a minute
    // is a missed group call — the starter's row ends, every still-ringing
    // member is marked MISSED and the group chat gets the bubble.
    if (row.callee_id === "") {
      const rung = (await callMembers(db, row.id)).filter((m) => m.state === "RINGING");
      const changed = await run(
        db,
        "UPDATE calls SET status = 'MISSED', ended_at = ? WHERE id = ? AND status = 'RINGING'",
        nowIso(),
        row.id,
      );
      if (changed > 0) {
        reaped++;
        await run(
          db,
          "UPDATE call_members SET state = 'MISSED' WHERE call_id = ? AND state = 'RINGING'",
          row.id,
        );
        await run(
          db,
          "UPDATE call_members SET state = 'LEFT' WHERE call_id = ? AND state = 'JOINED'",
          row.id,
        );
        await logGroupCallEvent(db, row.id, "MISSED");
        const full = await one<CallRow>(db, "SELECT * FROM calls WHERE id = ?", row.id);
        if (full) {
          ctx.waitUntil(
            notifyMissedGroupCall(
              env,
              db,
              full,
              rung.map((m) => m.user_id),
            ),
          );
        }
        ctx.waitUntil(
          broadcastCallEvent(env, row.id, { type: "state", callId: row.id, status: "MISSED" }),
        );
      }
      continue;
    }
    // Conditional UPDATE + row count: this endpoint is polled by every client,
    // so two simultaneous polls used to each insert their own "Missed call"
    // bubble for the same call.
    const changed = await run(
      db,
      "UPDATE calls SET status = 'MISSED', ended_at = ? WHERE id = ? AND status = 'RINGING'",
      nowIso(),
      row.id,
    );
    if (changed > 0) {
      reaped++;
      await logCallEvent(db, row.caller_id, row.callee_id, row.kind, "MISSED");
      ctx.waitUntil(notifyMissedCall(env, db, row));
    }
  }
  return reaped;
}

/**
 * Missed-call push to the callee (Call back / Message deep links). Shared by
 * the stale-ring reaper and — owner round 31 item 24 — the caller's own
 * hang-up on an unanswered ring, which used to end the row as a plain ENDED
 * call: no push, no "Missed voice call" bubble, no red row in the callee's
 * call history, i.e. the common "missed call notification ashe na" case.
 *
 * Delivery rule (same as messages):
 *   - NO live socket (swiped-away / killed / frozen) => system notification
 *     payload (guaranteed card). A high-priority data-only missed-call
 *     message is NOT delivered on MIUI & similar once the process is gone;
 *     the system card has no actions on a dead process, but silence is worse.
 *   - Live socket (process alive, background) => DATA-ONLY so
 *     onMessageReceived draws our OWN rich card (Call back / Message).
 * The payload rides the app's dedicated missed-call channel — the incoming-
 * call channel it used before RINGS (alarm stream, DND bypass), so a missed
 * call card sounded like a second call.
 */
async function notifyMissedCall(
  env: Env,
  db: D1Database,
  row: { id: string; caller_id: string; callee_id: string; kind: string },
) {
  const caller = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", row.caller_id);
  const name = caller?.display_name ?? "KuchuPuchu";
  const body = row.kind === "VIDEO" ? "Missed video call" : "Missed voice call";
  // r69: the chat is muted for CALLS — the ring was withheld, so a "Missed
  // call" card would be the same intrusion arriving late. The call still sits
  // in the callee's Calls tab (the row is written either way).
  if (row.callee_id) {
    const muteRow = await one<{ muted_call: number | null }>(
      db,
      "SELECT muted_call FROM members WHERE conv_id = ? AND user_id = ?",
      pairId(row.caller_id, row.callee_id),
      row.callee_id,
    );
    if (muteRow?.muted_call === 1) return;
  }
  const live = await pokeUserConversation(
    env,
    row.callee_id,
    pairId(row.caller_id, row.callee_id),
    nowIso(),
  );
  await pushToUser(
    env,
    db,
    row.callee_id,
    {
      type: "missed_call",
      callId: row.id,
      kind: row.kind,
      fromName: name,
      kp_callback: row.caller_id,
      kp_chat: pairId(row.caller_id, row.callee_id),
    },
    live <= 0
      ? { title: `Missed call · ${name}`, body, channel: MISSED_CALL_CHANNEL, tag: callTag(row.id) }
      : undefined,
  );
  // Slice H web doorbell: the same best-effort knock for browsers, generic
  // payload, and only when no socket is live (an open tab's Calls poll paints
  // its own red row). The caller's NAME stays out of it — the phone needs the
  // name for its tray card, but the web notification opens the app and lets
  // the authenticated API say who called.
  if (live <= 0) {
    await webPushToUser(env, db, row.callee_id, "kp.call", WEB_PUSH_TTL_CALL_S);
  }
}

/* ---------------- system messages + call log ---------------- */

async function systemMessage(db: D1Database, convId: string, body: string) {
  const mid = id();
  const created = nowIso();
  await run(
    db,
    "INSERT INTO messages (id, conv_id, sender_id, kind, body, created_at) VALUES (?, ?, '', 'SYSTEM', ?, ?)",
    mid,
    convId,
    body,
    created,
  );
  await run(
    db,
    "UPDATE conversations SET last_message = ?, last_message_at = ? WHERE id = ?",
    body,
    created,
    convId,
  );
  return mid;
}

async function logCallEvent(
  db: D1Database,
  caller: string,
  callee: string,
  kind: string,
  status: string,
  seconds = 0,
) {
  const convId = pairId(caller, callee);
  const exists = await one<{ id: string }>(db, "SELECT id FROM conversations WHERE id = ?", convId);
  if (!exists) return;
  const video = kind === "VIDEO";
  const clock = seconds > 0 ? ` · ${clockLabel(seconds)}` : "";
  const label =
    status === "ENDED"
      ? `${video ? "Video" : "Voice"} call${clock}`
      : status === "DECLINED"
        ? `Declined ${video ? "video" : "voice"} call`
        : `Missed ${video ? "video" : "voice"} call`;
  const mid = id();
  const created = nowIso();
  await run(
    db,
    "INSERT INTO messages (id, conv_id, sender_id, kind, body, meta_json, created_at) VALUES (?, ?, ?, 'CALL', ?, ?, ?)",
    mid,
    convId,
    caller,
    label,
    JSON.stringify({ callKind: kind, status, seconds }),
    created,
  );
  await run(
    db,
    "UPDATE conversations SET last_message = ?, last_message_at = ? WHERE id = ?",
    label,
    created,
    convId,
  );
}

function clockLabel(seconds: number) {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/* ---------------- group calls (owner round 32, item 5b) ---------------- */

type CallMemberRow = {
  user_id: string;
  state: string;
  joined_at: string | null;
};

/** A group call is a `calls` row whose callee_id is empty; conv_id is the group. */
const isGroupCall = (row: { callee_id: string }) => row.callee_id === "";

async function callMembers(db: D1Database, callId: string) {
  return all<CallMemberRow>(
    db,
    "SELECT user_id, state, joined_at FROM call_members WHERE call_id = ? ORDER BY created_at ASC",
    callId,
  );
}

/** May `uid` touch this call's signalling? 1:1 → caller/callee; group → invited member. */
async function callParticipant(db: D1Database, row: CallRow, uid: string) {
  if (row.caller_id === uid || row.callee_id === uid) return true;
  if (!isGroupCall(row)) return false;
  return !!(await one(
    db,
    "SELECT user_id FROM call_members WHERE call_id = ? AND user_id = ?",
    row.id,
    uid,
  ));
}

/**
 * The CALL bubble for a group call lands in the GROUP chat (a 1:1 call's
 * goes to the pair chat via logCallEvent). Sender = the member who started
 * it, so it renders on their right like any other outgoing call log.
 */
async function logGroupCallEvent(db: D1Database, callId: string, status: string) {
  const row = await one<CallRow>(db, "SELECT * FROM calls WHERE id = ?", callId);
  if (!row || !row.conv_id) return;
  const seconds =
    status === "ENDED" && row.started_at
      ? Math.max(
          0,
          Math.round((Date.parse(row.ended_at ?? nowIso()) - Date.parse(row.started_at)) / 1000),
        )
      : 0;
  const video = row.kind === "VIDEO";
  const clock = seconds > 0 ? ` · ${clockLabel(seconds)}` : "";
  const label =
    status === "ENDED"
      ? `Group ${video ? "video" : "voice"} call${clock}`
      : `Missed group ${video ? "video" : "voice"} call`;
  const mid = id();
  const created = nowIso();
  await run(
    db,
    "INSERT INTO messages (id, conv_id, sender_id, kind, body, meta_json, created_at) VALUES (?, ?, ?, 'CALL', ?, ?, ?)",
    mid,
    row.conv_id,
    row.caller_id,
    label,
    JSON.stringify({ callKind: row.kind, status, seconds, group: true }),
    created,
  );
  await run(
    db,
    "UPDATE conversations SET last_message = ?, last_message_at = ? WHERE id = ?",
    label,
    created,
    row.conv_id,
  );
}

/**
 * Ring one group member: the same two paths a 1:1 ring uses (the user room
 * relay for a live process, FCM data + a payload card for a dead one), under
 * the same 700 ms still-RINGING gate. `fromName` is the STARTER (the card
 * reads "Rabbi is calling"), `groupName`/`convId` tell the app it is a group.
 */
async function ringGroupMember(
  env: Env,
  db: D1Database,
  callId: string,
  kind: string,
  convId: string,
  starter: UserRow,
  groupName: string,
  memberId: string,
) {
  // r69: same rule as the 1:1 ring — a member who muted this chat's CALLS is
  // not rung (neither the relay nor the push).
  const mutedRow = await one<{ muted_call: number | null }>(
    db,
    "SELECT muted_call FROM members WHERE conv_id = ? AND user_id = ?",
    convId,
    memberId,
  );
  if (mutedRow?.muted_call === 1) return;
  await broadcastRoomEvent(env, `user:${memberId}`, {
    type: "call",
    callId,
    kind,
    fromId: starter.id,
    fromName: starter.display_name,
    fromRealm: realmOf(starter),
    group: true,
    groupName,
    convId,
  });
  const live = await pokeUserConversation(env, memberId, convId, nowIso());
  await pushToUser(
    env,
    db,
    memberId,
    {
      type: "call",
      callId,
      kind,
      fromName: starter.display_name,
      fromId: starter.id,
      fromRealm: realmOf(starter),
      group: "1",
      groupName,
      convId,
      kp_call: callId,
    },
    live <= 0
      ? {
          title: `${starter.display_name} is calling`,
          body:
            kind === "VIDEO"
              ? `Group video call · ${groupName}`
              : `Group voice call · ${groupName}`,
          channel: "kp_calls_v5",
          tag: callTag(callId),
        }
      : undefined,
  );
}

/**
 * Missed GROUP call: every member who was still ringing gets the same
 * missed_call push a 1:1 callee gets (same tag as the ring card, so the OS
 * replaces a stuck "X is calling" card). `kp_callback` is the GROUP chat —
 * Call back starts a new group call there.
 */
async function notifyMissedGroupCall(env: Env, db: D1Database, row: CallRow, members: string[]) {
  if (!row.conv_id || !members.length) return;
  const convId = row.conv_id;
  const starter = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", row.caller_id);
  const conv = await one<{ title: string | null }>(
    db,
    "SELECT title FROM conversations WHERE id = ?",
    convId,
  );
  const name = starter?.display_name ?? "KuchuPuchu";
  const groupName = conv?.title || "Group";
  const body = row.kind === "VIDEO" ? "Missed group video call" : "Missed group voice call";
  await Promise.all(
    members.map(async (m) => {
      const live = await pokeUserConversation(env, m, convId, nowIso());
      await pushToUser(
        env,
        db,
        m,
        {
          type: "missed_call",
          callId: row.id,
          kind: row.kind,
          fromName: name,
          group: "1",
          groupName,
          kp_callback: convId,
          kp_chat: convId,
        },
        live <= 0
          ? {
              title: `Missed call · ${groupName}`,
              body,
              channel: MISSED_CALL_CHANNEL,
              tag: callTag(row.id),
            }
          : undefined,
      );
    }),
  );
}

/** Serves an inline dataUrl (data:image/...;base64,xxx) as real bytes. */
/** Serves an inline dataUrl (data:image/...;base64,xxx) as real bytes. */
/**
 * Serves a `media` column, which holds either an inline data URL (legacy rows
 * and anything the client still posts that way) or an R2 object key (every
 * upload made through POST /api/files). The two media routes disagreed about
 * this: the message route only understood data URLs, so any message whose
 * media was an R2 key answered 400 "Bad media." - the photo was sitting in the
 * bucket but could not be fetched.
 */
async function storedMediaResponse(
  env: Env,
  media: string,
  fallbackType: string,
  filename = "media",
): Promise<Response> {
  if (media.startsWith("data:")) return dataUrlResponse(media, filename);
  if (!env.MEDIA) fail(501, "File storage is not configured yet.");
  const object = await env.MEDIA.get(media);
  if (!object) fail(404, "Media not found.");
  const stored = safeMediaType(object.httpMetadata?.contentType);
  const type = stored === "application/octet-stream" ? fallbackType : stored;
  const headers = new Headers();
  headers.set("content-type", type);
  headers.set("x-content-type-options", "nosniff");
  headers.set("content-disposition", `attachment; filename="${filename}"`);
  headers.set("cache-control", "private, max-age=604800");
  headers.set("access-control-allow-origin", "*");
  return new Response(object.body, { headers });
}

function dataUrlResponse(dataUrl: string, filename = "media"): Response {
  if (!isSafeDataUrl(dataUrl)) fail(400, "Bad media.", "BAD_MEDIA");
  const match = dataUrl.match(/^data:([^;]+);base64,(.*)$/s);
  if (!match) fail(400, "Bad media.", "BAD_MEDIA");
  let decoded: string | null = null;
  try {
    decoded = atob(match[2]!);
  } catch {
    /* handled below */
  }
  if (decoded === null) fail(400, "Bad media.", "BAD_MEDIA");
  const bytes = Uint8Array.from(decoded, (c) => c.charCodeAt(0));
  // The mime type is attacker-controlled text, so it is run through the same
  // allowlist as uploads and the payload is always a download, never inline
  // markup on the API origin.
  return new Response(bytes, {
    headers: mediaHeaders(safeMediaType(match[1]), `attachment; filename="${filename}"`),
  });
}

/* ---------------- main handler ---------------- */

/* Slice J cutover: the same-origin CSP the React shell already declares via
 * <meta>, plus frame-ancestors — the one directive a meta tag cannot carry,
 * which is exactly why the worker stamps it as a response header on HTML
 * documents (docs/web-hardening.md §5, docs/web-cutover.md). */
const SHELL_CSP =
  "default-src 'self'; script-src 'self' https://accounts.google.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws: wss: https://accounts.google.com; frame-src https://accounts.google.com; frame-ancestors 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'";

/**
 * Phase R3: the ONE directive that changes when the student panel embeds the
 * shell — `frame-ancestors` gains the allowlisted origins and nothing else.
 * The allowlist is a worker secret (PANEL_ORIGINS), so a deployment without it
 * serves the byte-identical CSP above and the shell stays un-frameable.
 */
function shellCsp(env: Env): string {
  const origins = panelOrigins(env);
  if (origins.length === 0) return SHELL_CSP;
  return SHELL_CSP.replace(
    "frame-ancestors 'self';",
    `frame-ancestors 'self' ${origins.join(" ")};`,
  );
}

async function serveShellAsset(env: Env, request: Request): Promise<Response> {
  // Binding-free preview uploads never route asset paths through the worker
  // (their run_worker_first stays api/ws), so a missing binding here means a
  // misrouted request — answer 404, never crash.
  if (!env.ASSETS) return json({ error: { code: "NOT_FOUND", message: "Not found." } }, 404);
  const response = await env.ASSETS.fetch(request);
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  if ((headers.get("content-type") ?? "").includes("text/html")) {
    headers.set("Content-Security-Policy", shellCsp(env));
  }
  // The worker script must revalidate on every browser update check — a
  // cached sw.js is exactly how the legacy empty-list bug stayed alive for
  // existing installs (idea carried over from the first slice-J attempt's
  // _headers file, now stamped here).
  if (new URL(request.url).pathname === "/sw.js") {
    headers.set("Cache-Control", "no-store");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function federatedCoreProxy(request: Request, env: Env): Promise<Response | null> {
  const configured = String(env.FEDERATED_CORE_ORIGIN ?? "").trim();
  if (!configured) return null;
  let origin: URL;
  try {
    origin = new URL(configured);
  } catch {
    return json(
      { error: { code: "FEDERATED_CORE_CONFIG", message: "Core routing is unavailable." } },
      503,
    );
  }
  if (
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/"
  ) {
    return json(
      { error: { code: "FEDERATED_CORE_CONFIG", message: "Core routing is unavailable." } },
      503,
    );
  }
  const incoming = new URL(request.url);
  // A deployment accidentally pointing at itself must fail closed rather than
  // burning CPU in an edge-to-edge redirect/proxy loop.
  if (incoming.origin === origin.origin) {
    return json(
      { error: { code: "FEDERATED_CORE_LOOP", message: "Core routing is unavailable." } },
      508,
    );
  }
  const target = new URL(incoming.pathname + incoming.search, origin);
  const headers = new Headers(request.headers);
  headers.set("x-kp-edge-origin", incoming.origin);
  headers.set("x-kp-edge-proxy", "v1");
  // Preserve Authorization, conditional/range headers, request bodies, and
  // WebSocket upgrade semantics. The target URL changes the Host safely.
  const init = {
    method: request.method,
    headers,
    body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    redirect: "manual" as RequestRedirect,
    // Required by standards-based runtimes for a streaming request body;
    // Cloudflare also accepts it and keeps multi-gigabyte uploads streaming.
    duplex: "half" as const,
  } as RequestInit & { duplex: "half" };
  return fetch(new Request(target.toString(), init));
}

/**
 * Report THIS deployment's relay capability on a proxied health answer.
 *
 * The capabilities block is presence booleans only. After the cutover the
 * live host proxies /api/health to the core, which holds no TURN keys and
 * answers turn:false - while this deployment mints the relay for every
 * signed-in caller. The proxied answer would send the owner looking for a
 * fault that is not there, so the relay flag is taken from here and the rest
 * of the block stays the core's.
 */
async function withLocalTurnCapability(response: Response, env: Env): Promise<Response> {
  try {
    const body = (await response.json()) as { capabilities?: Record<string, unknown> } | null;
    if (!body || typeof body !== "object" || !body.capabilities) return response;
    body.capabilities.turn = dedicatedTurnConfigured(env);
    return json(body, response.status);
  } catch {
    // A health answer that is not the expected JSON is passed through as it
    // came - the merge is a convenience, never a reason to fail the probe.
    return response;
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const requestUrl = new URL(request.url);
    // This private route deliberately runs before the read-only fence and edge
    // proxy: after cutover the frozen KP project remains the FCM credential
    // holder, while the VX authority owns all message/history writes.
    if (requestUrl.pathname === "/api/internal/federation/push" && request.method === "POST") {
      const configured = String(env.FEDERATION_PUSH_KEY ?? "").trim();
      const presented = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
      if (!configured || !presented || !constantTimeTextEqual(configured, presented))
        return json({ error: { code: "UNAUTHENTICATED", message: "Not authorized." } }, 401);
      const payload = (await request.json().catch(() => null)) as {
        userId?: unknown;
        data?: unknown;
        note?: unknown;
        deviceTokens?: unknown;
      } | null;
      const userId = typeof payload?.userId === "string" ? payload.userId : "";
      if (
        !/^[A-Za-z0-9_-]{1,128}$/.test(userId) ||
        !payload?.data ||
        typeof payload.data !== "object"
      )
        return json({ error: { code: "BAD_PUSH_RELAY", message: "Invalid relay payload." } }, 400);
      const data: Record<string, string> = {};
      for (const [key, value] of Object.entries(payload.data as Record<string, unknown>)) {
        if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key) || typeof value !== "string" || value.length > 4000)
          return json(
            { error: { code: "BAD_PUSH_RELAY", message: "Invalid relay payload." } },
            400,
          );
        data[key] = value;
      }
      let note: { title: string; body: string; channel: string; tag?: string } | undefined;
      if (payload.note && typeof payload.note === "object") {
        const candidate = payload.note as Record<string, unknown>;
        if (
          typeof candidate.title !== "string" ||
          typeof candidate.body !== "string" ||
          typeof candidate.channel !== "string" ||
          candidate.title.length > 200 ||
          candidate.body.length > 1000 ||
          candidate.channel.length > 100 ||
          (candidate.tag !== undefined &&
            (typeof candidate.tag !== "string" || candidate.tag.length > 200))
        )
          return json(
            { error: { code: "BAD_PUSH_RELAY", message: "Invalid relay payload." } },
            400,
          );
        note = {
          title: candidate.title,
          body: candidate.body,
          channel: candidate.channel,
          ...(typeof candidate.tag === "string" ? { tag: candidate.tag } : {}),
        };
      }
      // Only this server-authenticated route can supply device tokens. Empty means
      // no authority devices: NEVER fall back to stale edge-owned registrations.
      let deviceTokens: string[] | undefined;
      if (payload.deviceTokens !== undefined) {
        if (
          !Array.isArray(payload.deviceTokens) ||
          payload.deviceTokens.length > 100 ||
          payload.deviceTokens.some(
            (token) =>
              typeof token !== "string" ||
              token.length < 10 ||
              token.length > 4096 ||
              /\s/.test(token),
          )
        )
          return json(
            { error: { code: "BAD_PUSH_RELAY", message: "Invalid relay payload." } },
            400,
          );
        deviceTokens = [...new Set(payload.deviceTokens as string[])];
      }
      const accepted = await pushToUser(env, env.DB, userId, data, note, deviceTokens);
      return json({ accepted });
    }
    // Server-to-server, like the push relay above: the website's core finds a
    // KuchuPuchu account and has a link code put into its chat.
    const linkOtpMatch = /^\/api\/internal\/link-otp\/(lookup|deliver)$/.exec(requestUrl.pathname);
    if (linkOtpMatch && request.method === "POST") {
      const configured = String(env.KP_LINK_SERVICE_KEY ?? "").trim();
      if (!configured)
        return json(
          { error: { code: "LINK_OTP_OFF", message: "Link codes are not configured." } },
          503,
        );
      const presented = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
      if (!presented || !constantTimeTextEqual(configured, presented))
        return json({ error: { code: "UNAUTHENTICATED", message: "Not authorized." } }, 401);
      const payload = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      return linkOtpInternal(env, ctx, linkOtpMatch[1]!, payload);
    }
    const migrationReadOnly = String(env.MIGRATION_READ_ONLY ?? "").trim() === "1";
    if (migrationReadOnly && !["GET", "HEAD", "OPTIONS"].includes(request.method)) {
      return json(
        {
          error: {
            code: "MIGRATION_READ_ONLY",
            message:
              "Messaging is briefly read-only while history is synchronized. Try again shortly.",
          },
        },
        503,
        { "retry-after": "60" },
      );
    }
    // The dedicated relay answers on the edge itself. The core that owns the
    // sessions does not hold the TURN keys, so a proxied /api/config/ice comes
    // back empty - and an empty relay is exactly the "dedicated relay is not
    // configured" refusal the dialer shows. The edge asks the core who the
    // caller is (requireUserOrAuthority) and mints the relay credential with
    // its own keys.
    const edgePath = new URL(request.url).pathname;
    // Three things stay on the edge instead of being handed to the core:
    //  1. /api/config/ice - the core holds no TURN keys, so only the edge can
    //     mint a relay credential for the dialer.
    //  2. /download/apk - the release pipeline drops the newest signed APK in
    //     THIS deployment's own R2 bucket, while the core's bucket still held
    //     an older build; the in-app update button kept serving that stale
    //     APK because the request was proxied to the core.
    //  3. /api/calls* - the core refuses to open a call while its relay is
    //     unconfigured ("the dedicated relay is not configured"). A call must
    //     live in ONE database for its whole life (create, answer, ice, peer,
    //     end), so while the core cannot open one the edge keeps the whole
    //     call protocol here, in the edge's own database. Dropping the
    //     /api/calls clause from this list hands the call protocol back to
    //     the core. FEDERATED_CALLS=1 now opts the KP edge into that shared
    //     authority, once the core has its own relay; no user/DB copies are
    //     made and the edge's existing relay stays local.
    //  4. /api/users/card/<handle> - the PUBLIC share-card identity behind
    //     https://kuchupuchu.web.app/@handle (owner 2026-10-21). The core
    //     only answers for sessions, and a share link lands with strangers
    //     who have none; this route is session-free by design, so it answers
    //     from the edge's own user rows - otherwise it would proxy into the
    //     core's 401 wall and the landing could never show the photo/name.
    const edgeRelayRoute = edgePath === "/api/config/ice";
    const edgeOwnsApk = edgePath === "/download/apk";
    const edgeOwnsCalls = edgePath.startsWith("/api/calls") && env.FEDERATED_CALLS !== "1";
    const edgeOwnsShareCard = /^\/api\/users\/card\/[a-z0-9_]{3,30}$/.test(edgePath);
    const federated =
      edgeRelayRoute || edgeOwnsApk || edgeOwnsCalls || edgeOwnsShareCard
        ? null
        : await federatedCoreProxy(request, env);
    if (federated) {
      if (requestUrl.pathname === "/api/health" && federated.ok)
        return withLocalTurnCapability(federated, env);
      return federated;
    }
    if (request.method === "OPTIONS") return json({ ok: true });
    // Slice J cutover: run_worker_first = ["/*"], so every request lands here
    // first. /api/* and /ws/* keep their full REST/socket path through
    // handle(); every other path is the built React PWA from the ASSETS
    // binding, stamped with the server-side security headers above.
    const { pathname } = new URL(request.url);
    // /download/apk is a public non-/api route: keep it on the worker so the
    // R2 stream in handle() answers it instead of the shell fallback.
    if (
      !pathname.startsWith("/api/") &&
      !pathname.startsWith("/ws/") &&
      pathname !== "/download/apk"
    ) {
      return serveShellAsset(env, request);
    }
    try {
      return await handle(request, env, ctx);
    } catch (err) {
      if (err instanceof ApiError) {
        return json(
          { error: { code: err.code, message: err.message } },
          err.status,
          err.retryAfter ? { "retry-after": err.retryAfter } : undefined,
        );
      }
      // Never echo the underlying message: it routinely contained SQLite text
      // ("no such table: members") which leaked schema details to any client.
      const stack = err instanceof Error ? (err.stack ?? err.message) : String(err);
      console.error("worker error", stack);
      // Keep the stack so the exact failure can be pulled later via
      // /api/debug/errors — client banners alone never named the cause.
      await logWorkerError(env, stack);
      // "D1 has exceeded its row-read limit" is not something a client can retry
      // its way out of — the quota is per UTC day, and every immediate retry spent
      // more reads on the failing path (that is how yesterday's last hour went from
      // slow to everything-500 and STAYED there). 503 + Retry-After is the honest
      // answer, and Api.inCooldown() is how the app's pollers honour it.
      //
      // A schema walk that stopped at a quota refusal counts as the same thing:
      // the table the statement wanted was never created, so the write fails with
      // "no such table" — which is the same refusal wearing a different hat. The
      // client must back off, not retry, and 503 + Retry-After says exactly that.
      const quota = /free tier|row read limit|read limit/i.test(stack) || schemaQuotaBlocked;
      return json(
        {
          error: {
            code: quota ? "BUSY" : "CLOUD",
            message: quota
              ? "Service is busy right now. Try again in a minute."
              : "Something went wrong. Try again.",
          },
        },
        quota ? 503 : 500,
        quota ? { "retry-after": "45" } : undefined,
      );
    }
  },
  // One-minute cron: reap stale RINGING calls so a call that nobody polls
  // (both phones backgrounded) still flips to MISSED and the missed-call push
  // fires. Without this the callee's "X is calling" card hangs indefinitely.
  // Mirrors the reaper inside GET /api/calls/active.
  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    // During the final snapshot window no background expiry/reaper may race the
    // export. Once this deployment is the KP edge proxy, the Vintox authority
    // owns cron mutation permanently; the frozen legacy D1 is never touched.
    if (String(env.MIGRATION_READ_ONLY ?? "").trim() === "1") return;
    // The edge proxies to the core: the core owns the cron mutation and the
    // frozen legacy D1 stays untouched here. The calls the edge owns are
    // reaped by the same reaper inside GET /api/calls/active, which every
    // client polls while a call is up.
    if (String(env.FEDERATED_CORE_ORIGIN ?? "").trim()) return;
    try {
      // Ensure the additive OTP columns/indexes exist in a cold scheduled isolate,
      // then erase expired codes even when both login clients have closed.
      await ensureSchema(env.DB);
      const expiredLoginRequests = await expireLoginRequests(env.DB, env, ctx);
      const reaped = await reapStaleCalls(env, env.DB, ctx);
      // Owner round 32 (item 18): due "send later" rows (own try, see the helper).
      let dispatched = 0;
      try {
        dispatched = await dispatchScheduledMessages(env, ctx);
      } catch (sErr) {
        console.error(
          "cron_schedule_error",
          JSON.stringify({ err: sErr instanceof Error ? sErr.message : String(sErr) }),
        );
      }
      // §52 daily rollups, hourly (the gate is a function so it can be tested
      // without waiting for an hour). Its own failure must not stop the pruning below
      // or vice versa, so it is measured inside its own try.
      let metrics = 0;
      let lat: { count: number; sumMs: number; errors: number } | null = null;
      const mNow = new Date();
      if (shouldRollupMetrics(mNow)) {
        // Inside the gate on purpose. `ensureSchema` runs on every request but is
        // memoized per isolate, so a deployed-and-idle worker (nobody has the app
        // open) had no `metrics_*` tables for the rollup to write to: it logged
        // cron_metrics_error and lost the hour. The cron fires every minute, so
        // ensuring unconditionally would pay ~20 schema statements per cold isolate
        // for a job that runs 24 times a day — 480 statements/day instead of 5 760.
        await ensureSchema(env.DB);
        try {
          metrics = await rollupMetrics(env.DB, mNow);
          // §52's latency line rides the same hourly gate for the same reason: a
          // per-minute probe would be 4 320 requests a day against our own origin.
          // M6: in-process handle() + D1 ping, not egress.
          lat = await probeBackendLatency(env.DB, env.SELF_ORIGIN, mNow, async (url, init) => {
            await one(env.DB, "SELECT 1 AS ok");
            return handle(new Request(url, { method: "GET", signal: init?.signal }), env, ctx);
          });
        } catch (mErr) {
          console.error(
            "cron_metrics_error",
            JSON.stringify({ err: mErr instanceof Error ? mErr.message : String(mErr) }),
          );
        }
      }
      // Age-based cleanup is once a day (`pruneAgedRows`, marker-row gated), and
      // the tables it deletes from are indexed. Placed after the hourly gate on
      // purpose: the gate runs `ensureSchema`, so on a deployed-and-idle worker
      // the tables and indexes exist before the first prune touches them.
      // Its own try: a failed prune (quota, maintenance) must never skip the rollups
      // or the latency probe, and vice versa.
      let pruned = 0;
      let statuses = 0;
      let staleUploads = 0;
      let devs = 0;
      let pruneRan = false;
      try {
        const done = await pruneAgedRows(env.DB, new Date());
        if (done) {
          pruneRan = true;
          pruned = done.errorLog;
          devs = done.devices;
        }
      } catch (pErr) {
        console.error(
          "cron_prune_error",
          JSON.stringify({ err: pErr instanceof Error ? pErr.message : String(pErr) }),
        );
      }

      console.log(
        "cron_reap",
        JSON.stringify({
          reaped,
          expiredLoginRequests,
          pruneRan,
          pruned,
          devices: devs,
          statuses,
          staleUploads,
          metrics,
          lat,
          dispatched,
        }),
      );
      // Vanish rows have a one-minute shared deadline. Sweep them after the
      // fixed-shape reap log so this bounded cleanup cannot push its contract
      // outside test 27's source window. The minute cron is the offline fallback;
      // open clients also call /expire at the exact deadline.
      ctx.waitUntil(sweepExpiredVanishMessages(env, env.DB).catch(() => 0));
      if (pruneRan) {
        try {
          await sweepUnattachedFiles(env, env.DB);
        } catch (uErr) {
          console.error(
            "cron_unattached_files_error",
            JSON.stringify({ err: uErr instanceof Error ? uErr.message : String(uErr) }),
          );
        }
      }
      // v163 (owner): "status 24h por server thekei permanently delete" — the
      // sweep existed but only ran when somebody LISTED statuses, so a quiet
      // account's expired photos sat in D1 + R2 until the next open. It runs
      // on every tick now, whether anyone is using the app or not (and takes
      // abandoned multipart uploads with it). Its own try, at the very end:
      // a failure here must not touch the reap / prune / rollup above.
      try {
        statuses = await sweepExpiredStatuses(env, env.DB);
        staleUploads = await sweepStaleUploads(env, env.DB);
        if (statuses || staleUploads) {
          console.log("cron_status_sweep", JSON.stringify({ statuses, staleUploads }));
        }
      } catch (sErr) {
        console.error(
          "cron_status_sweep_error",
          JSON.stringify({ err: sErr instanceof Error ? sErr.message : String(sErr) }),
        );
      }
      // M2: rate_limits holds only the live minute-window; drop older ones.
      try {
        await run(
          env.DB,
          "DELETE FROM rate_limits WHERE window < ?",
          Math.floor(Date.now() / 60_000) - 1,
        );
      } catch (rlErr) {
        console.error(
          "cron_ratelimit_prune_error",
          JSON.stringify({ err: rlErr instanceof Error ? rlErr.message : String(rlErr) }),
        );
      }
    } catch (err) {
      console.error(
        "cron_reap_error",
        JSON.stringify({ err: err instanceof Error ? err.message : String(err) }),
      );
    }
  },
};

async function handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const db = env.DB;
  await ensureSchema(db);

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, "") || "/";
  const method = request.method.toUpperCase();
  let body: Json = {};
  // v163: only the TWO routes that carry raw bytes keep the request body
  // unread so they can stream it — `/api/files` (the whole file in one
  // request) and `/api/files/mpu/part` (one chunk straight into R2). Every
  // other route parses JSON as before, which now includes the multipart
  // session's own start / complete / abort: their payload is a few JSON fields,
  // and while the old blanket `/api/files` skip applied to them they always saw
  // `{}` — i.e. "File is empty." on every chunked upload, and a silent no-op
  // abort. (Caught by test 33 driving the real routes.)
  const rawBytes = (path === "/api/files" && method === "POST") || path === "/api/files/mpu/part";
  if (method !== "GET" && method !== "HEAD" && !rawBytes) {
    const text = await request.text();
    if (text) {
      try {
        body = JSON.parse(text) as Json;
      } catch {
        body = {};
      }
    }
  }

  /* ---------- public ---------- */

  // Public APK download for the Web landing page / mobile gate. The release
  // pipeline drops the newest signed APK at this bucket key; no auth because
  // the offer lives on the pre-login welcome screen.
  if (path === "/download/apk" && (method === "GET" || method === "HEAD")) {
    if (!env.MEDIA) fail(503, "Media storage is not configured.");
    const headFn = (
      env.MEDIA as unknown as { head?: (key: string) => Promise<{ size?: number } | null> }
    ).head;
    if (method === "HEAD") {
      const meta = headFn
        ? await headFn.call(env.MEDIA, "apk/kuchupuchu-latest.apk")
        : await env.MEDIA.get("apk/kuchupuchu-latest.apk");
      if (!meta) fail(404, "The latest APK is not uploaded yet.");
      const size =
        (meta as { size?: number }).size ?? (meta as { body?: Uint8Array }).body?.byteLength;
      return new Response(null, {
        headers: {
          "content-type": "application/vnd.android.package-archive",
          "content-disposition": 'attachment; filename="kuchupuchu-latest.apk"',
          "cache-control": "public, max-age=600",
          "access-control-allow-origin": "*",
          ...(typeof size === "number" ? { "content-length": String(size) } : {}),
        },
      });
    }
    const object = await env.MEDIA.get("apk/kuchupuchu-latest.apk");
    if (!object) fail(404, "The latest APK is not uploaded yet.");
    const size =
      (object as unknown as { size?: number }).size ??
      (object as unknown as { body?: Uint8Array }).body?.byteLength;
    return new Response(object.body, {
      headers: {
        "content-type": "application/vnd.android.package-archive",
        "content-disposition": 'attachment; filename="kuchupuchu-latest.apk"',
        "cache-control": "public, max-age=600",
        "access-control-allow-origin": "*",
        ...(typeof size === "number" ? { "content-length": String(size) } : {}),
      },
    });
  }

  // Round 124: read-only probe of WHICH script serves the AI lanes and the
  // truthiness of its two brains (booleans only, no values). The edge proxies
  // this like any /api route → the CORE answers (where the AI bot replies
  // actually run); the worker.dev hostnames answer directly per script.
  if (path === "/api/ai/diag" && method === "GET") {
    return json({
      ok: true,
      self: env.KP_SELF || "?",
      gemini: !!env.GEMINI_API_KEY,
      workersAi: !!env.AI,
      time: nowIso(),
    });
  }

  if (path === "/api/health") {
    // Presence booleans only — never a value, never a token. "push: false" is the
    // whole diagnosis for a "no notifications" report; without it the answer lived
    // only in logs nobody reads from a phone.
    return json({
      ok: true,
      service: "KuchuPuchu",
      version: "3.0",
      time: nowIso(),
      capabilities: {
        push:
          (!!env.FCM_CONFIG && !!env.FCM_CREDENTIALS) ||
          (!!env.KP_PUSH_ORIGIN && !!env.FEDERATION_PUSH_KEY),
        turn: dedicatedTurnConfigured(env),
        realtime: !!env.CHAT_ROOM && !!env.CALL_SIGNAL,
        media: !!env.MEDIA,
        // Phase R3: is the shell embeddable by the student panel at all?
        panelEmbed: panelOrigins(env).length > 0,
      },
    });
  }

  /* Phase R3 (plan §13.3/§13.15): the student panel embeds this shell as an
   * iframe and hands it the core session it minted for the signed-in student.
   * The shell may not guess who is allowed to do that, so it asks here. Public
   * and value-free by design: it names the allowed parent origins (which the
   * browser can already see in the CSP header) and never a key or a token. */
  if (path === "/api/panel/handoff" && method === "GET") {
    const origins = panelOrigins(env);
    return json({ enabled: origins.length > 0, origins });
  }

  if (path === "/api/config/firebase" && method === "GET") {
    // googleWebClientId: for Credential Manager's GetGoogleIdOption on the
    // login screen (phone-auth Google binding). Null when the worker has no
    // GOOGLE_WEB_CLIENT_ID secret — the app then shows a clear "not
    // configured" error instead of a broken Google button.
    return json({
      firebase: fcmPublicConfig(env),
      googleWebClientId: env.GOOGLE_WEB_CLIENT_ID || null,
    });
  }

  // Dedicated TURN relay config for the dialer. Clients may use public STUN
  // for direct candidates, but they refuse to place/answer calls when this
  // endpoint cannot provide an authenticated first-party relay.
  //
  // Cloudflare Realtime TURN (the product once named "Calls"): set secrets
  // TURN_KEY_ID + TURN_API_TOKEN (a CF API token with Realtime Edit). Each
  // credential is minted by rtc.live.cloudflare.com and cached until near
  // expiry, so app polls cost at most one upstream call per TTL window.
  if (path === "/api/config/ice" && method === "GET") {
    // Relay credentials are secrets even when a static provider is used. Never
    // expose them to anonymous scanners; authenticated clients already send
    // their ordinary bearer session through ApiClient.
    //
    // The gate falls back to SESSION_AUTHORITY_URL: a mirror deployment holds
    // the relay keys but not the sessions the app signs in with, so it asks
    // the authority who the caller is instead of refusing a signed-in client.
    await requireUserOrAuthority(db, request, env, ctx);
    const keyId = env.TURN_KEY_ID;
    const apiToken = env.TURN_API_TOKEN;
    if (keyId && apiToken) {
      let cached = turnCredCache;
      if (!cached || cached.expiresAt < Date.now() + 5 * 60_000) {
        try {
          const mint = await fetch(
            `https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/generate-ice-servers`,
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${apiToken}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ ttl: 86400 }),
            },
          );
          if (mint.ok) {
            const data = (await mint.json()) as {
              iceServers?: { urls: string[]; username?: string; credential?: string }[];
            };
            const all = data.iceServers ?? [];
            const turn = all.find((entry) => entry.username && entry.credential);
            const turnUrls = all
              .flatMap((entry) => entry.urls ?? [])
              .filter((url) => /^turns?:/i.test(url));
            if (turn && turnUrls.length) {
              cached = {
                server: {
                  urls: turnUrls,
                  username: turn.username!,
                  credential: turn.credential!,
                },
                expiresAt: Date.now() + 86_000_000,
              };
              turnCredCache = cached;
            }
          } else {
            console.log("turn_mint_error", JSON.stringify({ status: mint.status }));
          }
        } catch (error) {
          console.log(
            "turn_mint_exception",
            JSON.stringify({ error: error instanceof Error ? error.name : "unknown" }),
          );
        }
      }
      if (cached && cached.expiresAt > Date.now() + 5 * 60_000)
        return json({ ice: { ...cached.server, expiresAt: cached.expiresAt } });
    }
    const urls = String(env.TURN_URLS || "")
      .split(",")
      .map((s) => s.trim())
      .filter((value) => /^turns?:/i.test(value));
    const username = String(env.TURN_USERNAME || "").trim();
    const credential = String(env.TURN_CREDENTIAL || "").trim();
    if (!urls.length || !username || !credential) return json({ ice: null });
    return json({ ice: { urls, username, credential, expiresAt: 0 } });
  }

  /* ---------- phone auth (OTP-less) ----------
   *
   * One screen, one number, no OTP (see PHONE_AUTH_PLAN.md). All of these are
   * public except approve/decline/change: the client's SIM check is a signal,
   * the decisions below are the server's. Every state-changing path runs as
   * ONE atomic D1 batch so a half-completed device transfer cannot exist.
   */

  /* ---- VintoxBd website bridge (phase R2, plan §13.2 token exchange) ----
   *
   * Laravel owns website accounts; it never sends a password here. It signs a
   * short-lived assertion (HMAC-SHA256, key = LARAVEL_BRIDGE_KEY) and this route
   * turns it into a VX-origin account plus an ordinary bearer session. The
   * account is created once (keyed by `sub`); every later exchange reuses it.
   * Without the key the route is 503 — fail-closed.
   */
  if (path === "/api/auth/realm/exchange" && method === "POST") {
    const key = await bridgeKey(env);
    if (!key) fail(503, "The website bridge is not configured.", "BRIDGE_OFF");
    const claims = await verifyBridgeAssertion(key!, String(body.assertion ?? ""));
    if (!claims) fail(401, "That website assertion is invalid or expired.", "BAD_ASSERTION");
    await rateLimitGlobal(db, `vxexchange:${claims.sub}`, 30);
    const sub = claims.sub;
    let row = await one<UserRow>(db, "SELECT * FROM users WHERE bridge_subject = ?", sub);
    if (row && realmOf(row) !== "vx")
      fail(409, "That website account is bound to a non-website identity.", "REALM_MISMATCH");
    // §13.14: a bridge assertion may name the communication identity it means.
    // It must agree with the account this `sub` resolves to — a site that
    // stored the wrong id is told so instead of silently getting a different
    // person's session.
    if (claims.communicationId && row && claims.communicationId !== row.id)
      fail(409, "That communication identity is not this website account.", "IDENTITY_MISMATCH");
    if (claims.originRealm && claims.originRealm !== "vx")
      fail(409, "That assertion names a realm this bridge cannot sign for.", "REALM_MISMATCH");
    const requested = claims.handle === undefined ? null : handleFrom(claims.handle);
    if (!row) {
      if (!requested)
        fail(400, "The website account requested an invalid username.", "INVALID_HANDLE");
      const refusal = await handleRefusal(db, requested, "vx", null);
      if (refusal) fail(409, HANDLE_REFUSAL_MESSAGES[refusal], `HANDLE_${refusal.toUpperCase()}`);
      const userId = id();
      const created = nowIso();
      const displayName =
        String(claims.displayName ?? "")
          .trim()
          .slice(0, 40) || requested;
      await run(
        db,
        `INSERT INTO users
           (id, email, password_hash, username, display_name, avatar_url, about,
            created_at, last_active_at, auth_status, origin_realm, bridge_subject, qr_code)
         VALUES (?, ?, '!', ?, ?, NULL, NULL, ?, ?, 'ACTIVE', 'vx', ?, ?)`,
        userId,
        `${sub}${VX_EMAIL_SUFFIX}`,
        requested,
        displayName,
        created,
        created,
        sub,
        freshQrCode(),
      );
      row = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", userId);
      await run(
        db,
        `INSERT INTO realm_audit (id, at, realm, actor_id, subject_id, action, detail_json)
         VALUES (?, ?, 'vx', NULL, ?, 'vx.account.created', ?)`,
        id(),
        nowIso(),
        userId,
        JSON.stringify({ bridgeSubject: sub, handle: requested }),
      );
    } else if (claims.displayName) {
      const displayName = String(claims.displayName).trim().slice(0, 40);
      if (displayName && displayName !== row.display_name) {
        await run(db, "UPDATE users SET display_name = ? WHERE id = ?", displayName, row.id);
        row = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", row.id);
      }
    }
    if (!row) fail(500, "The website account could not be provisioned.", "BRIDGE_FAILED");
    // The authenticated website remains the photo source for its own VX account.
    // Optional keeps older bridge clients compatible; absent never erases a photo.
    if (claims.avatarUrl !== undefined && (row!.avatar_url || null) !== claims.avatarUrl) {
      await run(
        db,
        "UPDATE users SET avatar_url = ?, avatar_version = avatar_version + 1 WHERE id = ?",
        claims.avatarUrl,
        row!.id,
      );
      row = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", row!.id);
    }
    const deviceId =
      String(body.deviceId ?? "")
        .slice(0, 64)
        .trim() || `web-${sub.slice(0, 24)}`;
    const session = await sessionStmt(db, row!.id, deviceId);
    await session.stmt.run();
    await run(db, "UPDATE users SET last_active_at = ? WHERE id = ?", nowIso(), row!.id);
    // §13.14: the website stores the mapping; hand it the normalized identity
    // summary keys it needs (the opaque communication id + the realm) instead
    // of making it read them out of the user shape.
    return json({
      token: session.token,
      user: userSelf(row!, true),
      realm: "vx",
      communicationId: row!.id,
      origin_realm: "vx",
      originRealm: "vx",
    });
  }

  /**
   * The Android app's identity bridge (plan §13.13).
   *
   * The app IS KuchuPuchu: it signs in against the legacy API and holds a
   * legacy session. Realm, links and classroom entitlements live HERE, so the
   * app needs ordinary core credentials for the KP-realm account that
   * corresponds to the legacy one. It presents its legacy session token; the
   * core asks the legacy API who that is (read-only, `KP_LEGACY_ORIGIN`),
   * provisions the account ONCE keyed by the legacy user id (`kp_subject`) and
   * mints an ordinary bearer session. A second exchange reuses the same
   * account — never a second one, never a merge with any other identity, and
   * never a handle change.
   */
  if (path === "/api/auth/app/exchange" && method === "POST") {
    const origin = String(env.KP_LEGACY_ORIGIN ?? "")
      .trim()
      .replace(/\/+$/, "");
    if (!origin) fail(503, "The app identity bridge is not configured.", "APP_BRIDGE_OFF");
    const presented = String(body.token ?? "").trim();
    rateLimit(`apex:${clientIp(request)}`, 20, 10);
    if (presented.length < 16 || presented.length > 200)
      fail(401, "That app session is invalid or expired.", "BAD_APP_SESSION");
    await rateLimitGlobal(db, `gapex:${clientIp(request)}`, 40);
    const legacy = await legacyIdentity(origin, presented);
    if (!legacy) fail(401, "That app session is invalid or expired.", "BAD_APP_SESSION");
    await rateLimitGlobal(db, `gapexs:${await sha256Hex(legacy!.id)}`, 30);
    const subject = legacy!.id;
    let row = await one<UserRow>(db, "SELECT * FROM users WHERE kp_subject = ?", subject);
    if (row && realmOf(row) !== "kp")
      fail(409, "That app account is bound to a non-app identity.", "REALM_MISMATCH");
    if (!row) {
      const handle = await appHandle(db, legacy!.username, subject);
      const userId = id();
      const created = nowIso();
      const displayName = legacy!.displayName.slice(0, 40) || handle;
      await run(
        db,
        `INSERT INTO users
           (id, email, password_hash, username, display_name, avatar_url, about,
            created_at, last_active_at, auth_status, origin_realm, kp_subject, qr_code)
         VALUES (?, ?, '!', ?, ?, NULL, NULL, ?, ?, 'ACTIVE', 'kp', ?, ?)`,
        userId,
        `${await sha256Hex(subject)}${APP_EMAIL_SUFFIX}`,
        handle,
        displayName,
        created,
        created,
        subject,
        freshQrCode(),
      );
      row = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", userId);
      await run(
        db,
        `INSERT INTO realm_audit (id, at, realm, actor_id, subject_id, action, detail_json)
         VALUES (?, ?, 'kp', NULL, ?, 'kp.account.created', ?)`,
        id(),
        nowIso(),
        userId,
        JSON.stringify({ appSubject: subject, handle }),
      );
    }
    if (!row) fail(500, "The app account could not be provisioned.", "APP_BRIDGE_FAILED");
    const deviceId =
      String(body.deviceId ?? "")
        .slice(0, 64)
        .trim() || `app-${(await sha256Hex(subject)).slice(0, 24)}`;
    const session = await sessionStmt(db, row!.id, deviceId);
    await session.stmt.run();
    await run(db, "UPDATE users SET last_active_at = ? WHERE id = ?", nowIso(), row!.id);
    await run(
      db,
      `INSERT INTO realm_audit (id, at, realm, actor_id, subject_id, action, detail_json)
       VALUES (?, ?, 'kp', ?, ?, 'kp.session.minted', ?)`,
      id(),
      nowIso(),
      row!.id,
      row!.id,
      JSON.stringify({ deviceId }),
    );
    return json({ token: session.token, user: userSelf(row!, true), realm: "kp" });
  }

  if (path === "/api/auth/verify-phone" && method === "POST") {
    rateLimit(`pv:${clientIp(request)}`, 15, 10);
    await rateLimitGlobal(db, `gpv:${clientIp(request)}`, 30);
    const phone = normalizePhone(body.phone);
    const sim = parseSimResult(body.sim);
    const deviceId = parseDeviceId(body.deviceId);
    const platform = parseAuthPlatform(body.platform, deviceId);
    // M1: per-phone global cap - a botnet rotating IPs still shares one
    // budget per targeted number.
    await rateLimitGlobal(db, `gppv:${phone}`, 20);
    const deviceName =
      String(body.deviceName || "")
        .trim()
        .slice(0, 64) || null;
    if (sim === "MISMATCH") {
      // A real, exposed, DIFFERENT number: the strongest negative signal the
      // platform can give without an OTP. Always blocked, never graceful.
      await audit(db, "PHONE_MISMATCH", null, deviceId, { phone: maskPhone(phone) });
      fail(403, "The number doesn't match the SIM detected on this device.", "PHONE_MISMATCH");
    }
    const attestMethod = sim === "MATCH" ? "SIM_MATCH" : "DEVICE_ONLY";
    const verifiedAt = sim === "MATCH" ? nowIso() : null;

    let user = await one<UserRow>(db, "SELECT * FROM users WHERE phone_e164 = ?", phone);

    // Pending-signup takeover: an abandoned PENDING claim (google never
    // bound) loses to a fresh claim that carries SIM proof. Without this, a
    // device-only squatter could hold a number hostage for 24h.
    if (
      user &&
      user.auth_status === "PENDING" &&
      !user.google_subject &&
      attestMethod === "SIM_MATCH"
    ) {
      await run(db, "DELETE FROM auth_devices WHERE user_id = ?", user.id);
      await run(db, "DELETE FROM users WHERE id = ?", user.id);
      user = null;
    }

    if (!user) {
      // New number → PENDING account. Nothing is usable yet: no session, no
      // google binding, auth_status stays PENDING until /google/bind.
      const userId = id();
      const created = nowIso();
      const base = slugFrom(`user${userId.slice(0, 6)}`);
      let username = base;
      // Handles are unique per realm (phase R2), so a signup only competes
      // with KP-origin accounts — the namespace the new row is being born into.
      for (let attempt = 0; attempt < 8; attempt++) {
        if (
          !(await one(
            db,
            "SELECT id FROM users WHERE username = ? AND origin_realm = 'kp'",
            username,
          ))
        )
          break;
        username = `${base}_${Math.floor(Math.random() * 1_000_000)}`;
      }
      if (
        await one(db, "SELECT id FROM users WHERE username = ? AND origin_realm = 'kp'", username)
      )
        username = `${base}_${userId.slice(0, 8)}`;
      await run(
        db,
        `INSERT INTO users
           (id, email, password_hash, username, display_name, avatar_url, about,
            created_at, last_active_at, phone_e164, phone_verified_at,
            phone_verification_method, auth_status, qr_code)
         VALUES (?, ?, '', ?, ?, NULL, NULL, ?, ?, ?, ?, ?, 'PENDING', ?)`,
        userId,
        phoneEmail(phone),
        username,
        "KuchuPuchu user",
        created,
        created,
        phone,
        verifiedAt,
        attestMethod,
        freshQrCode(),
      );
      await audit(db, "PHONE_SIGNUP_STARTED", userId, deviceId, {
        phone: maskPhone(phone),
        method: attestMethod,
      });
      return json({ status: "ACCOUNT_CREATED", phone, method: attestMethod }, 201);
    }

    if (user.auth_status === "PENDING")
      // Signup started earlier (maybe on this install) and never finished.
      return json({ status: "BIND_REQUIRED", phone, method: attestMethod });

    // ---- existing ACTIVE account ----
    if (user.auth_status !== "ACTIVE") fail(403, "This account is not available.", "ACCOUNT_STATE");

    const activeDevices = await all<{ device_id: string; platform: string }>(
      db,
      `SELECT a.device_id, a.platform
         FROM auth_devices a
        WHERE a.user_id = ? AND a.status = 'ACTIVE'
          AND EXISTS (
            SELECT 1 FROM sessions s
             WHERE s.user_id = a.user_id AND s.device_id = a.device_id AND s.expires_at > ?
          )`,
      user.id,
      nowIso(),
    );
    const sameDeviceLive = activeDevices.some(
      (d) => d.device_id === deviceId && d.platform === platform,
    );

    if (activeDevices.length === 0 || sameDeviceLive) {
      // H2 option 2 (2026-10-12, owner decision): a GOOGLE-BOUND account with
      // no signed-in device anywhere must not trust self-attested SIM alone —
      // anyone who knows the number could claim a logged-out account. The
      // bound Google proof is mandatory on this path; clients answer
      // GOOGLE_REQUIRED by signing in with Google and retrying with
      // `googleIdToken`. The same install returning with a live session keeps
      // the fast path (possession of that device is the proof), and UNBOUND
      // accounts keep the SIM-only reinstall UX unchanged.
      if (user.google_subject && !sameDeviceLive) {
        const googleToken = String(body.googleIdToken ?? "").trim();
        if (!googleToken) return json({ status: "GOOGLE_REQUIRED", phone, method: attestMethod });
        const google = await verifyGoogleIdToken(env, googleToken);
        if (google.sub !== user.google_subject)
          fail(403, "That Google account is not linked to this number.", "GOOGLE_MISMATCH");
      }
      // No signed-in client exists, or this exact install is returning. Replace
      // only this platform's slot; a signed-in client on the other platform is
      // never evicted by a direct login.
      const { token, stmt } = await sessionStmt(db, user.id, deviceId);
      await db.batch([
        ...deviceTransferStmts(db, user.id, deviceId, deviceName, clientWhere(request), platform),
        db.prepare("UPDATE users SET last_active_at = ? WHERE id = ?").bind(nowIso(), user.id),
        stmt,
      ]);
      ctx.waitUntil(sweepSessions(db));
      await audit(db, "LOGIN", user.id, deviceId, {
        phone: maskPhone(phone),
        method: attestMethod,
        platform,
      });
      return json({ status: "SESSION", token, user: userSelf(user, true) });
    }

    // ---- different device: any currently signed-in client can approve (§14) ----
    // Android reachability still uses its fresh FCM heartbeat. Web has no FCM
    // registration, so a live Web session is itself an eligible approver.
    const pushRows = await all<{
      platform: string | null;
      device_id: string | null;
      last_seen_at: string | null;
    }>(db, "SELECT platform, device_id, last_seen_at FROM devices WHERE user_id = ?", user.id);
    const androidPushRows = pushRows.filter(
      (r) =>
        String(r.platform || "").toLowerCase() === "android" ||
        (!r.platform && (!r.device_id || !r.device_id.startsWith("web-"))),
    );
    const stamps = androidPushRows
      .map((r) => (r.last_seen_at ? Date.parse(r.last_seen_at) : 0))
      .filter((t) => t > 0);
    const androidPushFresh =
      androidPushRows.length > 0 &&
      stamps.length > 0 &&
      Math.max(...stamps) >= Date.now() - 14 * 86_400_000;
    const liveWeb = activeDevices.some((d) => d.platform === "WEB");
    const liveAndroid = activeDevices.some((d) => d.platform === "ANDROID");
    const deviceGone = !liveWeb && !(liveAndroid && androidPushFresh);

    const requestId = id();
    const expiresAt = new Date(Date.now() + LOGIN_REQUEST_TTL_MS).toISOString();
    const otpSecret = loginOtpSecret(env);
    const otp = otpSecret ? createLoginOtp() : null;
    const otpHash = otp && otpSecret ? await loginOtpVerifier(otpSecret, requestId, otp) : null;
    const requestCreatedAt = nowIso();
    await db.batch([
      db
        .prepare(
          `UPDATE login_requests SET status = 'CANCELLED', resolved_at = ?, otp_hash = NULL
            WHERE user_id = ? AND status IN ('PENDING', 'APPROVED')`,
        )
        .bind(requestCreatedAt, user.id),
      db
        .prepare(
          `INSERT INTO login_requests
             (id, user_id, new_device_id, new_device_name, new_device_platform,
              otp_hash, otp_attempts, status, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, 'PENDING', ?, ?)`,
        )
        // NOTE: binds `requestId`, the SAME id the response returns — the
        // polling device only ever learns this one.
        .bind(
          requestId,
          user.id,
          deviceId,
          deviceName,
          platform,
          otpHash,
          requestCreatedAt,
          expiresAt,
        ),
      db
        .prepare(
          `UPDATE messages SET meta_json = json_set(json_remove(meta_json, '$.otp', '$.otpLocked'), '$.status', 'CANCELLED')
            WHERE kind = 'LOGIN_APPROVAL'
              AND json_extract(meta_json, '$.requestId') IN (
                SELECT id FROM login_requests WHERE user_id = ? AND status = 'CANCELLED' AND resolved_at = ?
              )`,
        )
        .bind(user.id, requestCreatedAt),
    ]);
    await audit(db, "LOGIN_REQUESTED", user.id, deviceId, { phone: maskPhone(phone) });
    // The approval itself arrives as a chat message from the official
    // "KuchuPuchu" account (owner design): normal message push, tap opens the
    // conversation, Accept/Decline live on the message card. FCM stays a
    // doorbell; the worker decides (§19).
    ctx.waitUntil(
      sendApprovalMessage(env, db, ctx, user.id, requestId, deviceName, expiresAt, otp, request),
    );
    return json({
      status: "APPROVAL_REQUIRED",
      requestId,
      expiresAt,
      phone,
      deviceGone,
      otpAvailable: !!otp,
    });
  }

  if (path === "/api/auth/google/bind" && method === "POST") {
    rateLimit(`gb:${clientIp(request)}`, 10, 5);
    await rateLimitGlobal(db, `ggb:${clientIp(request)}`, 20);
    const phone = normalizePhone(body.phone);
    const deviceId = parseDeviceId(body.deviceId);
    const platform = parseAuthPlatform(body.platform, deviceId);
    const displayName =
      String(body.displayName || "")
        .trim()
        .slice(0, 40) || null;
    const google = await verifyGoogleIdToken(env, body.idToken);

    const pending = await one<UserRow>(db, "SELECT * FROM users WHERE phone_e164 = ?", phone);
    if (!pending || pending.auth_status !== "PENDING")
      fail(400, "Start with your phone number first.", "NO_PENDING_SIGNUP");

    // One Google subject ↔ one account (§9), enforced by a unique index and
    // checked here for a friendly message.
    if (
      await one(
        db,
        "SELECT id FROM users WHERE google_subject = ? AND id != ?",
        google.sub,
        pending.id,
      )
    )
      fail(
        409,
        "This Google account is already linked to another KuchuPuchu account.",
        "GOOGLE_TAKEN",
      );

    // Legacy migration: an email/password account whose email IS this verified
    // Google email keeps its chats — the phone binds onto THAT account and the
    // empty pending row goes away. Only when the legacy account has no phone
    // yet (a re-bind with a different number must not silently hijack it).
    const legacy =
      google.email && !pending.google_subject
        ? await one<UserRow>(
            db,
            `SELECT * FROM users WHERE email = ? AND google_subject IS NULL
              AND auth_status = 'ACTIVE' AND phone_e164 IS NULL`,
            google.email,
          )
        : null;

    const target = legacy ?? pending;
    // The pending row carries a random username (nothing human was known at
    // verify-phone time); a display name at bind time is the first chance to
    // give the account a real one. Legacy keeps its own.
    let newUsername: string | null = null;
    if (!legacy && displayName) {
      const base = slugFrom(displayName);
      newUsername = base;
      for (let attempt = 0; attempt < 8; attempt++) {
        if (
          !(await one(
            db,
            "SELECT id FROM users WHERE username = ? AND id != ?",
            newUsername,
            pending.id,
          ))
        )
          break;
        newUsername = `${base}_${Math.floor(Math.random() * 1_000_000)}`;
      }
    }
    const { token, stmt } = await sessionStmt(db, target.id, deviceId);
    await db.batch([
      // Migration order matters: the pending row still OWNS phone_e164, and
      // SQLite enforces the UNIQUE index per statement — the legacy UPDATE
      // can only claim the number after the pending row is gone.
      ...(legacy
        ? [
            db.prepare("DELETE FROM auth_devices WHERE user_id = ?").bind(pending.id),
            db.prepare("DELETE FROM users WHERE id = ?").bind(pending.id),
          ]
        : []),
      db
        .prepare(
          `UPDATE users SET phone_e164 = ?, google_subject = ?, google_email = ?,
             auth_status = 'ACTIVE',
             display_name = COALESCE(?, display_name),
             username = COALESCE(?, username),
             phone_verified_at = COALESCE(phone_verified_at, ?),
             phone_verification_method = COALESCE(?, phone_verification_method)
           WHERE id = ?`,
        )
        .bind(
          phone,
          google.sub,
          google.email || null,
          displayName,
          newUsername,
          pending.phone_verified_at,
          pending.phone_verification_method,
          target.id,
        ),
      ...deviceTransferStmts(
        db,
        target.id,
        deviceId,
        displayName ?? (platform === "WEB" ? "Web browser" : "Android"),
        clientWhere(request),
        platform,
      ),
      stmt,
    ]);
    ctx.waitUntil(sweepSessions(db));
    await audit(db, "GOOGLE_BOUND", target.id, deviceId, { legacy: !!legacy });
    await audit(db, "DEVICE_REGISTERED", target.id, deviceId, {});
    const row = (await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", target.id))!;
    return json({ status: "SESSION", token, user: userSelf(row, true) });
  }

  if (path === "/api/auth/login/poll" && method === "POST") {
    // The waiting NEW device polls. Knowledge of the unguessable requestId +
    // the matching deviceId is the capability; the session is minted here,
    // exactly once, when the old device has approved.
    rateLimit(`lp:${clientIp(request)}`, 120, 60);
    await rateLimitGlobal(db, `glp:${clientIp(request)}`, 300);
    const requestId = String(body.requestId || "")
      .trim()
      .slice(0, 64);
    const deviceId = parseDeviceId(body.deviceId);
    if (!requestId) fail(400, "Missing request id.");
    const row = await one<{
      id: string;
      user_id: string;
      new_device_id: string;
      new_device_name: string | null;
      new_device_platform: string;
      status: string;
      expires_at: string;
    }>(db, "SELECT * FROM login_requests WHERE id = ?", requestId);
    if (!row || row.new_device_id !== deviceId) return json({ status: "UNKNOWN" });

    if (row.status === "PENDING") {
      if (Date.parse(row.expires_at) < Date.now()) {
        // Lazy expiry: never auto-approve after timeout (§17).
        const expiredAt = nowIso();
        const expiredRows = (await db.batch([
          db
            .prepare(
              `UPDATE login_requests SET status = 'EXPIRED', resolved_at = ?, otp_hash = NULL
                WHERE id = ? AND status = 'PENDING' AND expires_at <= ?`,
            )
            .bind(expiredAt, requestId, expiredAt),
          approvalCardStatusStmt(db, requestId, "EXPIRED", "EXPIRED"),
        ])) as { meta: { changes: number } }[];
        const expired = expiredRows[0]?.meta.changes ?? 0;
        if (expired) await resolveApprovalMessage(db, requestId, "EXPIRED", env, ctx);
        const latest = await one<{ status: string; expires_at: string }>(
          db,
          "SELECT status, expires_at FROM login_requests WHERE id = ?",
          requestId,
        );
        return json({
          status: latest?.status === "PENDING" ? "PENDING" : latest?.status || "UNKNOWN",
        });
      }
      return json({ status: "PENDING", expiresAt: row.expires_at });
    }
    if (row.status === "APPROVED") {
      if (Date.parse(row.expires_at) < Date.now()) {
        const expiredAt = nowIso();
        const expiredRows = (await db.batch([
          db
            .prepare(
              `UPDATE login_requests SET status = 'EXPIRED', resolved_at = ?, otp_hash = NULL
                WHERE id = ? AND status = 'APPROVED' AND expires_at <= ?`,
            )
            .bind(expiredAt, requestId, expiredAt),
          approvalCardStatusStmt(db, requestId, "EXPIRED", "EXPIRED"),
        ])) as { meta: { changes: number } }[];
        const expired = expiredRows[0]?.meta.changes ?? 0;
        if (expired) await resolveApprovalMessage(db, requestId, "EXPIRED", env, ctx);
        return json({ status: expired ? "EXPIRED" : "UNKNOWN" });
      }
      const user = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", row.user_id);
      if (!user || user.auth_status !== "ACTIVE") return json({ status: "DECLINED" });
      const platform = parseAuthPlatform(row.new_device_platform, deviceId);
      const token = await claimLoginSession(db, env, ctx, request, {
        requestId,
        userId: user.id,
        deviceId,
        deviceName: row.new_device_name,
        platform,
        expectedStatus: "APPROVED",
        method: "APPROVAL",
      });
      if (!token) return json({ status: "UNKNOWN" });
      return json({ status: "SESSION", token, user: userSelf(user, true) });
    }
    // DECLINED | CANCELLED | EXPIRED | CLAIMED (claimed = someone else
    // finished this request; treat as unknown rather than an error)
    return json({ status: row.status === "CLAIMED" ? "UNKNOWN" : row.status });
  }

  if (path === "/api/auth/login/otp" && method === "POST") {
    // The requesting device can prove possession of the six-digit code shown
    // only inside the signed-in approval card. Five bad guesses lock this
    // request; the independent approval action remains an alternative.
    rateLimit(`lotp:${clientIp(request)}`, 20, 60);
    await rateLimitGlobal(db, `glotp:${clientIp(request)}`, 60);
    const requestId = String(body.requestId || "")
      .trim()
      .slice(0, 64);
    const deviceId = parseDeviceId(body.deviceId);
    const otp = String(body.otp || "").trim();
    if (!requestId) fail(400, "Missing request id.");
    if (!/^\d{6}$/.test(otp)) return json({ status: "INVALID_CODE", attemptsRemaining: 5 });

    const row = await one<{
      id: string;
      user_id: string;
      new_device_id: string;
      new_device_name: string | null;
      new_device_platform: string;
      otp_hash: string | null;
      otp_attempts: number;
      status: string;
      expires_at: string;
    }>(db, "SELECT * FROM login_requests WHERE id = ?", requestId);
    if (!row || row.new_device_id !== deviceId) return json({ status: "UNKNOWN" });
    if (row.status === "OTP_LOCKED" || (row.status === "PENDING" && row.otp_attempts >= 5))
      return json({ status: "OTP_LOCKED" });
    if (row.status !== "PENDING" || !row.otp_hash)
      return json({
        status: row.status === "CLAIMED" ? "UNKNOWN" : row.status || "OTP_UNAVAILABLE",
      });

    if (Date.parse(row.expires_at) <= Date.now()) {
      const expiredAt = nowIso();
      const expiredRows = (await db.batch([
        db
          .prepare(
            `UPDATE login_requests SET status = 'EXPIRED', resolved_at = ?, otp_hash = NULL
              WHERE id = ? AND new_device_id = ? AND status = 'PENDING' AND expires_at <= ?`,
          )
          .bind(expiredAt, requestId, deviceId, expiredAt),
        approvalCardStatusStmt(db, requestId, "EXPIRED", "EXPIRED"),
      ])) as { meta: { changes: number } }[];
      const expired = expiredRows[0]?.meta.changes ?? 0;
      if (expired) await resolveApprovalMessage(db, requestId, "EXPIRED", env, ctx);
      return json({ status: "EXPIRED" });
    }

    const otpSecret = loginOtpSecret(env);
    if (!otpSecret) return json({ status: "OTP_UNAVAILABLE" });
    const candidate = await loginOtpVerifier(otpSecret, requestId, otp);
    if (!constantTimeTextEqual(candidate, row.otp_hash)) {
      const at = nowIso();
      const attemptRows = (await db.batch([
        db
          .prepare(
            `UPDATE login_requests
                SET otp_attempts = otp_attempts + 1,
                    otp_hash = CASE WHEN otp_attempts + 1 >= 5 THEN NULL ELSE otp_hash END
              WHERE id = ? AND new_device_id = ? AND status = 'PENDING'
                AND expires_at > ? AND otp_hash = ? AND otp_attempts < 5`,
          )
          .bind(requestId, deviceId, at, row.otp_hash),
        approvalCardOtpLockStmt(db, requestId),
      ])) as { meta: { changes: number } }[];
      const changed = attemptRows[0]?.meta.changes ?? 0;
      const latest = await one<{ status: string; otp_attempts: number }>(
        db,
        "SELECT status, otp_attempts FROM login_requests WHERE id = ?",
        requestId,
      );
      if (latest?.status === "PENDING" && latest.otp_attempts >= 5) {
        await broadcastApprovalCardUpdate(env, db, ctx, requestId);
        return json({ status: "OTP_LOCKED" });
      }
      if (!changed) return json({ status: latest?.status || "UNKNOWN" });
      return json({
        status: "INVALID_CODE",
        attemptsRemaining: Math.max(0, 5 - (latest?.otp_attempts ?? 0)),
      });
    }

    const user = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", row.user_id);
    if (!user || user.auth_status !== "ACTIVE") return json({ status: "UNKNOWN" });
    const platform = parseAuthPlatform(row.new_device_platform, deviceId);
    const token = await claimLoginSession(db, env, ctx, request, {
      requestId,
      userId: user.id,
      deviceId,
      deviceName: row.new_device_name,
      platform,
      expectedStatus: "PENDING",
      otpHash: row.otp_hash,
      method: "OTP",
    });
    if (!token) {
      const latest = await one<{ status: string }>(
        db,
        "SELECT status FROM login_requests WHERE id = ?",
        requestId,
      );
      return json({
        status: latest?.status === "CLAIMED" ? "UNKNOWN" : latest?.status || "UNKNOWN",
      });
    }
    return json({ status: "SESSION", token, user: userSelf(user, true) });
  }

  if (path === "/api/auth/login/cancel" && method === "POST") {
    rateLimit(`lc:${clientIp(request)}`, 15, 10);
    await rateLimitGlobal(db, `glc:${clientIp(request)}`, 30);
    const requestId = String(body.requestId || "")
      .trim()
      .slice(0, 64);
    const deviceId = parseDeviceId(body.deviceId);
    if (!requestId) fail(400, "Missing request id.");
    const cancelledAt = nowIso();
    const cancelledRows = (await db.batch([
      db
        .prepare(
          `UPDATE login_requests SET status = 'CANCELLED', resolved_at = ?, otp_hash = NULL
            WHERE id = ? AND new_device_id = ? AND status IN ('PENDING', 'APPROVED')`,
        )
        .bind(cancelledAt, requestId, deviceId),
      approvalCardStatusStmt(db, requestId, "CANCELLED", "CANCELLED"),
    ])) as { meta: { changes: number } }[];
    const cancelled = cancelledRows[0]?.meta.changes ?? 0;
    if (cancelled) await resolveApprovalMessage(db, requestId, "CANCELLED", env, ctx);
    return json({ ok: true });
  }

  /* ---------- account recovery ---------- */

  if (path === "/api/auth/recovery/lookup" && method === "POST") {
    // Step 1 of the (owner-redesigned) recovery flow: the app asks whether
    // the typed number even has an account before showing the "Verify It's
    // You" Google step. Existence only — nothing else about the account —
    // and tightly rate-limited: phone enumeration stays as (un)profitable
    // as it already is through verify-phone's status codes.
    rateLimit(`rlookup:${clientIp(request)}`, 10, 5);
    await rateLimitGlobal(db, `grlookup:${clientIp(request)}`, 20);
    const phone = normalizePhone(body.phone);
    await rateLimitGlobal(db, `gprlookup:${phone}`, 10);
    const user = await one<{ id: string }>(
      db,
      "SELECT id FROM users WHERE phone_e164 = ? AND auth_status = 'ACTIVE'",
      phone,
    );
    // M1: every existence probe leaves a trail (who/when, number masked).
    await audit(db, "RECOVERY_LOOKUP", user?.id ?? null, null, {
      phone: maskPhone(phone),
      exists: !!user,
    });
    return json({ exists: !!user });
  }

  if (path === "/api/auth/recovery/start" && method === "POST") {
    // §21: the old device is gone, so the ONLY acceptable proof is the Google
    // identity bound to the account. The entered phone just finds the account.
    rateLimit(`rs:${clientIp(request)}`, 5, 2);
    await rateLimitGlobal(db, `grs:${clientIp(request)}`, 10);
    const phone = normalizePhone(body.phone);
    const deviceId = parseDeviceId(body.deviceId);
    const platform = parseAuthPlatform(body.platform, deviceId);
    rateLimit(`rsp:${phone}`, 5, 2);
    await rateLimitGlobal(db, `grsp:${phone}`, 10);
    const user = await one<UserRow>(db, "SELECT * FROM users WHERE phone_e164 = ?", phone);
    if (!user || user.auth_status !== "ACTIVE" || !user.google_subject)
      fail(404, "No recoverable account was found for that number.", "NO_RECOVERY_TARGET");
    const google = await verifyGoogleIdToken(env, body.idToken);
    if (google.sub !== user.google_subject) {
      // Any Gmail is not enough — only the previously bound subject (§22).
      await audit(db, "RECOVERY_DENIED", user.id, null, { phone: maskPhone(phone) });
      // M1 (audit 2026-09-21): identical answer to "no such account" above -
      // distinct codes let any Google account sort numbers into registered /
      // unregistered. The precise reason stays in the RECOVERY_DENIED row.
      fail(404, "No recoverable account was found for that number.", "NO_RECOVERY_TARGET");
    }
    const requestId = id();
    const expiresAt = new Date(Date.now() + RECOVERY_REQUEST_TTL_MS).toISOString();
    await db.batch([
      db
        .prepare(
          `UPDATE recovery_requests SET status = 'EXPIRED', completed_at = ?
            WHERE user_id = ? AND status = 'PENDING'`,
        )
        .bind(nowIso(), user.id),
      db
        .prepare(
          `INSERT INTO recovery_requests
             (id, user_id, new_device_id, google_subject, new_device_platform, status, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
        )
        // Binds `requestId` — the SAME id the response returns.
        .bind(requestId, user.id, deviceId, google.sub, platform, nowIso(), expiresAt),
    ]);
    await audit(db, "RECOVERY_STARTED", user.id, deviceId, { platform });
    return json({ requestId, expiresAt });
  }

  if (path === "/api/auth/recovery/complete" && method === "POST") {
    rateLimit(`rc:${clientIp(request)}`, 10, 5);
    await rateLimitGlobal(db, `grc:${clientIp(request)}`, 20);
    const requestId = String(body.requestId || "")
      .trim()
      .slice(0, 64);
    const deviceId = parseDeviceId(body.deviceId);
    if (!requestId) fail(400, "Missing request id.");
    const row = await one<{
      id: string;
      user_id: string;
      new_device_id: string;
      new_device_platform: string;
      google_subject: string;
      status: string;
      expires_at: string;
    }>(db, "SELECT * FROM recovery_requests WHERE id = ?", requestId);
    if (!row || row.new_device_id !== deviceId || row.status !== "PENDING")
      fail(404, "This recovery request is no longer valid.", "RECOVERY_INVALID");
    if (Date.parse(row.expires_at) < Date.now()) {
      await run(
        db,
        `UPDATE recovery_requests SET status = 'EXPIRED', completed_at = ?
          WHERE id = ? AND status = 'PENDING' AND expires_at <= ?`,
        nowIso(),
        requestId,
        nowIso(),
      );
      fail(410, "The recovery request expired. Please start again.", "RECOVERY_EXPIRED");
    }
    const platform = parseAuthPlatform(row.new_device_platform, deviceId);
    const user = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", row.user_id);
    if (!user || user.google_subject !== row.google_subject)
      fail(404, "This recovery request is no longer valid.", "RECOVERY_INVALID");
    // The one-time Google proof is claimed in the same transaction as the
    // target-platform transfer and session insert. A losing concurrent
    // completion cannot revoke devices or leave a bearer row behind.
    const claimId = id();
    const guard: ClaimGuard = {
      table: "recovery_requests",
      requestId,
      claimId,
      status: "COMPLETED",
    };
    const { token, stmt } = await sessionStmt(db, user.id, deviceId, guard);
    const done = (await db.batch([
      db
        .prepare(
          `UPDATE recovery_requests SET status = 'COMPLETED', claim_id = ?, completed_at = ?
            WHERE id = ? AND status = 'PENDING' AND expires_at > ?`,
        )
        .bind(claimId, nowIso(), requestId, nowIso()),
      ...deviceTransferStmts(db, user.id, deviceId, null, clientWhere(request), platform, guard),
      stmt,
    ])) as { meta: { changes: number } }[];
    if (!done[0]?.meta.changes)
      fail(409, "This recovery request was already used.", "RECOVERY_USED");
    await audit(db, "RECOVERY_COMPLETED", user.id, deviceId, { platform });
    return json({ token, user: userSelf(user, true) });
  }

  if (path === "/api/auth/logout" && method === "POST") {
    const token = bearerToken(request);
    // A push token is itself a capability; it can still be unregistered after
    // the bearer was revoked. Session/device revocation below is always scoped
    // to the device_id stored with that bearer, never a caller-supplied ID.
    const pushToken = String(body.pushToken || "")
      .trim()
      .slice(0, 512);
    if (pushToken) await run(db, "DELETE FROM devices WHERE token = ?", pushToken);
    if (token) {
      const hash = await sha256Hex(token);
      const session = await one<{ user_id: string; device_id: string | null }>(
        db,
        "SELECT user_id, device_id FROM sessions WHERE token_hash = ?",
        hash,
      );
      await run(db, "DELETE FROM sessions WHERE token_hash = ?", hash);
      const deviceId = session?.device_id || null;
      if (session && deviceId) {
        await run(
          db,
          "DELETE FROM devices WHERE user_id = ? AND device_id = ?",
          session.user_id,
          deviceId,
        );
        await run(
          db,
          `UPDATE auth_devices SET status = 'REVOKED', revoked_at = ?
            WHERE user_id = ? AND device_id = ? AND status = 'ACTIVE'`,
          nowIso(),
          session.user_id,
          deviceId,
        );
      }
      if (session) await audit(db, "LOGOUT", session.user_id, deviceId, {});
    }
    return json({ ok: true });
  }

  /* ---------- QR web login (phase R9) ----------
   * The Web shows a QR code before any phone number is entered. A phone
   * scans it (an ordinary authenticated request) and confirms; this browser
   * — still unauthenticated — claims the resulting session on its own next
   * poll, exactly like the new-device-login approval flow does for
   * login_requests. No approval tap on the phone: the deliberate act of
   * opening the scanner and pointing it at this one code IS the consent. */
  if (path === "/api/auth/qr/start" && method === "POST") {
    rateLimit(`qrs:${clientIp(request)}`, 30, 20);
    await rateLimitGlobal(db, `gqrs:${clientIp(request)}`, 90);
    const token = id();
    const createdAt = nowIso();
    const expiresAt = new Date(Date.now() + QR_LOGIN_TTL_MS).toISOString();
    await run(
      db,
      `INSERT INTO web_login_sessions (token, status, created_at, expires_at)
       VALUES (?, 'PENDING', ?, ?)`,
      token,
      createdAt,
      expiresAt,
    );
    return json({ token, expiresAt }, 201);
  }

  const qrStatusMatch = path.match(/^\/api\/auth\/qr\/([A-Za-z0-9_-]{1,64})\/status$/);
  if (qrStatusMatch && method === "GET") {
    rateLimit(`qrp:${clientIp(request)}`, 180, 120);
    await rateLimitGlobal(db, `gqrp:${clientIp(request)}`, 600);
    const token = qrStatusMatch[1]!;
    const row = await one<{ status: string; expires_at: string }>(
      db,
      "SELECT status, expires_at FROM web_login_sessions WHERE token = ?",
      token,
    );
    if (!row) return json({ status: "UNKNOWN" });
    if (row.status === "PENDING" || row.status === "SCANNED") {
      if (Date.parse(row.expires_at) < Date.now()) {
        await run(
          db,
          `UPDATE web_login_sessions SET status = 'EXPIRED' WHERE token = ? AND status = ?`,
          token,
          row.status,
        );
        return json({ status: "EXPIRED" });
      }
      return json({ status: row.status, expiresAt: row.expires_at });
    }
    if (row.status === "CONFIRMED") {
      const claim = await claimQrLogin(db, request, token);
      if (!claim) return json({ status: "EXPIRED" });
      return json({
        status: "SESSION",
        token: claim.sessionToken,
        user: userSelf(claim.user, true),
      });
    }
    // CLAIMED (a racing poll already finished it) | EXPIRED | DENIED.
    return json({ status: row.status === "CLAIMED" ? "UNKNOWN" : row.status });
  }

  // Public share-card lookup for the https://kuchupuchu.web.app/@handle
  // landing page (owner 2026-10-21: "link open korle app er logo er jaigai
  // oi user er profile picture dekhabe"). A logged-out visitor only gets the
  // card identity — name, handle, badge bits — and the photo just when the
  // owner left avatar privacy at the "everyone" default. Presence, ids and
  // every private field stay behind the session wall. The live host is a
  // federated edge: this route is explicitly excluded from the core proxy
  // (edgeOwnsShareCard above) — it answers HERE, from the edge's own user
  // rows, because a share-link stranger has no core session at all.
  const userCardMatch = path.match(/^\/api\/users\/card\/([a-z0-9_]{3,30})$/);
  if (userCardMatch && method === "GET") {
    await rateLimitGlobal(db, `usercard:${clientIp(request)}`, 120);
    const row = await one<UserRow>(db, "SELECT * FROM users WHERE username = ?", userCardMatch[1]!);
    if (!row || Number(row.private_profile ?? 0) !== 0) return json({ user: null });
    return json({
      user: {
        displayName: row.display_name,
        username: row.username,
        verified: !!row.verified,
        moderator: !!row.moderator,
        avatarUrl: privAllows(row.priv_avatar, PRIVACY_DEFAULTS.avatar, {}) ? row.avatar_url : null,
      },
    });
  }

  /* ---------- authenticated ---------- */

  // The call routes answer for a session this deployment may not know: after
  // the slice-J cutover the live sessions live in the core's database and the
  // edge's own copy is frozen. The core is the authority - it says who the
  // caller is, and the edge borrows that identity to write the call row.
  // Every other route keeps its own strict lookup.
  let me: UserRow & { session_expires_at: string; session_device_id: string | null };
  try {
    me = await requireUser(db, request, env, ctx);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401 || !path.startsWith("/api/calls"))
      throw error;
    const authority = await authorityUser(env, request);
    if (!authority) throw error;
    me = authority;
  }
  const uid = me.id;

  const qrConfirmMatch = path.match(/^\/api\/auth\/qr\/([A-Za-z0-9_-]{1,64})\/confirm$/);
  if (qrConfirmMatch && method === "POST") {
    // The scanning phone is already signed in; opening the scanner and
    // pointing it at the Web's one-shot code is the whole consent — no
    // second "approve this login?" tap (owner decision). Confirming only
    // records WHO is confirmed; claimQrLogin mints the actual session when
    // the waiting browser polls, so the session's IP/city/country is the
    // browser's own, not this phone's.
    await rateLimitGlobal(db, `qrconfirm:${uid}`, 20);
    const token = qrConfirmMatch[1]!;
    const confirmedAt = nowIso();
    const changes = await run(
      db,
      `UPDATE web_login_sessions SET status = 'CONFIRMED', confirmed_user_id = ?, confirmed_at = ?
        WHERE token = ? AND status = 'PENDING' AND expires_at > ?`,
      uid,
      confirmedAt,
      token,
      confirmedAt,
    );
    if (!changes)
      fail(410, "This QR code has expired. Scan the code shown on the screen again.", "QR_EXPIRED");
    await audit(db, "QR_LOGIN_CONFIRMED", uid, null, {});
    return json({ ok: true });
  }

  // §37 token refresh, in the only shape that is safe with a single opaque bearer:
  // an **active** session slides its own expiry. Not "hand back an expired token and
  // get a new one" — that makes the 90-day expiry advisory and turns any stolen,
  // long-dead token into a permanent one. It sits inside the authenticated section on
  // purpose: `requireUser` has already decided whether this session may exist, so a
  // dead one cannot reach the UPDATE no matter what this route does.
  if (path === "/api/auth/refresh" && method === "POST") {
    rateLimit(`refresh:${uid}`, 10, 6);
    const left = Date.parse(me.session_expires_at) - Date.now();
    // The write is the expensive part, so it happens only near the edge: a client that
    // foregrounds 40 times a day must not pay 40 D1 writes for a 90-day clock.
    if (left > SESSION_TTL_MS / 2)
      return json({ ok: true, expiresAt: me.session_expires_at, extended: false });
    const until = new Date(Date.now() + SESSION_TTL_MS).toISOString();
    await run(
      db,
      "UPDATE sessions SET expires_at = ? WHERE token_hash = ?",
      until,
      await sha256Hex(bearerToken(request)),
    );
    return json({ ok: true, expiresAt: until, extended: true });
  }

  // Owner round 30: Settings → Devices. The authoritative registry
  // (auth_devices) plus, when the install ever registered for push, its app
  // version and freshest heartbeat. `current` is the row this session's
  // bearer was minted on.
  if (path === "/api/auth/devices" && method === "GET") {
    const rows = await all<{
      device_id: string;
      device_name: string | null;
      platform: string;
      status: string;
      created_at: string;
      last_seen_at: string;
      revoked_at: string | null;
      ip: string | null;
      city: string | null;
      country: string | null;
      app_version: string | null;
      push_seen_at: string | null;
    }>(
      db,
      `SELECT a.device_id, a.device_name, a.platform, a.status, a.created_at, a.last_seen_at, a.revoked_at,
              a.ip, a.city, a.country,
              (SELECT d.app_version FROM devices d
                 WHERE d.user_id = a.user_id AND d.device_id = a.device_id
                 ORDER BY d.last_seen_at DESC LIMIT 1) AS app_version,
              (SELECT MAX(d.last_seen_at) FROM devices d
                 WHERE d.user_id = a.user_id AND d.device_id = a.device_id) AS push_seen_at
         FROM auth_devices a
        WHERE a.user_id = ?
        ORDER BY (a.status = 'ACTIVE') DESC, a.last_seen_at DESC
        LIMIT 20`,
      uid,
    );
    const items = rows.map((r) => ({
      deviceId: r.device_id,
      platform: (r.platform || (r.device_id.startsWith("web-") ? "WEB" : "ANDROID")).toUpperCase(),
      name: r.device_name || (r.platform === "WEB" ? "Web browser" : "Android"),
      active: r.status === "ACTIVE",
      current: !!me.session_device_id && r.device_id === me.session_device_id,
      appVersion: r.app_version,
      firstSeenAt: r.created_at,
      signedInAt: r.created_at,
      lastSeenAt:
        r.push_seen_at && r.push_seen_at > r.last_seen_at ? r.push_seen_at : r.last_seen_at,
      revokedAt: r.revoked_at,
      // Owner round 32 item 4: where the device last came from.
      ip: r.ip,
      place: [r.city, r.country].filter(Boolean).join(", ") || null,
    }));
    return json({ items });
  }

  /* ---------- phone auth: current-device approval + phone change ---------- */

  // Round 126 (owner 2026-10-23 r8 item 3: "new login alert er system a
  // approval system remove kore daw — just otp system rakho"): the
  // old-device Accept/Decline decision is GONE. A new-device sign-in now
  // completes ONE way only — the six-digit code that shows up (and only
  // ever shows up) inside the signed-in device's security card. These two
  // routes stay mounted as explicit 403s instead of vanishing, so an older
  // installed APK reads a clear reason instead of "route not found".
  if (path === "/api/auth/login/approve" && method === "POST") {
    fail(
      403,
      "Sign-in approval was removed. Enter the code from your signed-in device on the new device instead.",
      "APPROVAL_REMOVED",
    );
  }

  if (path === "/api/auth/login/decline" && method === "POST") {
    fail(
      403,
      "Sign-in approval was removed. Enter the code from your signed-in device on the new device instead.",
      "APPROVAL_REMOVED",
    );
  }

  if (path === "/api/auth/phone/change" && method === "POST") {
    // §23. Strict here on purpose: a number change re-points the account's
    // login identity, so the grace policy does NOT apply — the new number
    // must literally be present on this device's SIM (MATCH), or no change.
    rateLimit(`pc:${uid}`, 5, 2);
    const phone = normalizePhone(body.phone);
    const sim = parseSimResult(body.sim);
    if (sim !== "MATCH")
      fail(
        400,
        "We couldn't verify the new number on this device's SIM, so the number wasn't changed.",
        "MATCH_REQUIRED",
      );
    if (await one(db, "SELECT id FROM users WHERE phone_e164 = ? AND id != ?", phone, uid))
      fail(409, "That number is already linked to another account.", "PHONE_TAKEN");
    await run(
      db,
      `UPDATE users SET phone_e164 = ?, phone_verification_method = 'SIM_MATCH',
         phone_verified_at = ?,
         email = CASE WHEN email LIKE ? THEN ? ELSE email END
       WHERE id = ?`,
      phone,
      nowIso(),
      `%${PHONE_EMAIL_SUFFIX}`,
      phoneEmail(phone),
      uid,
    );
    await audit(db, "PHONE_CHANGED", uid, null, { phone: maskPhone(phone) });
    const row = (await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", uid))!;
    return json({ user: userSelf(row, true) });
  }

  /* ---------- realtime WebSocket upgrades (ChatRoom fan-out) ---------- */

  // One socket per open chat screen. Membership is verified HERE, before the
  // upgrade is forwarded to the Durable Object — the DO trusts the worker,
  // never the client. Auth rides the Authorization header (OkHttp sends it
  // on WS opens, unlike browsers).
  const wsChatMatch = path.match(/^\/ws\/chat\/([^/]+)$/);
  if (wsChatMatch && method === "GET" && env.CHAT_ROOM) {
    const convId = wsChatMatch[1]!;
    await requireMember(db, convId, uid);
    const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(convId));
    return stub.fetch(
      new Request("https://chat-room/connect", {
        headers: { upgrade: "websocket", "x-kp-user": uid },
      }),
    );
  }

  // Per-user chat-list channel: badges, previews, ordering updates.
  if (path === "/ws/user" && method === "GET" && env.CHAT_ROOM) {
    // Owner round 32 (item 28): this device is reachable again — everything
    // that was waiting for it counts as delivered, and its senders hear so.
    ctx.waitUntil(markInboxDelivered(env, db, ctx, uid).catch(() => 0));
    const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(`user:${uid}`));
    return stub.fetch(
      new Request("https://chat-room/connect", {
        headers: { upgrade: "websocket", "x-kp-user": uid },
      }),
    );
  }

  // VPS-free classroom signalling. Laravel remains the authority: opening the
  // socket first exercises its room-token endpoint, which checks link,
  // enrolment, role, revocation and the live class window. The Durable Object
  // carries only offer/answer/ICE; audio and video remain device-to-device.
  const wsClassroomMatch = path.match(/^\/ws\/classroom\/(\d{1,20})$/);
  if (wsClassroomMatch && method === "GET" && env.CLASSROOM_SIGNAL) {
    await rateLimitGlobal(db, `classroom-socket:${uid}`, 20);
    const identity = await classroomIdentity(db, me);
    if (!identity)
      fail(
        403,
        "Link and approve the VintoxBd account that owns your enrolment.",
        "CLASSROOM_LINK_REQUIRED",
      );
    await classroomUpstream(
      env,
      identity!,
      "POST",
      `/internal/classroom/v1/classes/${wsClassroomMatch[1]}/room-token`,
    );
    const roomId = `classroom:${wsClassroomMatch[1]}`;
    const stub = env.CLASSROOM_SIGNAL.get(env.CLASSROOM_SIGNAL.idFromName(roomId));
    return stub.fetch(
      new Request("https://classroom-signal/connect", {
        headers: { upgrade: "websocket", "x-kp-user": uid },
      }),
    );
  }

  // Per-call signalling channel (Step 3): state changes, ICE, renegotiation.
  // Only the two call participants may hold a socket to it.
  const wsCallMatch = path.match(/^\/ws\/call\/([^/]+)$/);
  if (wsCallMatch && method === "GET" && env.CALL_SIGNAL) {
    const callId = wsCallMatch[1]!;
    const row = await one<CallRow>(db, "SELECT * FROM calls WHERE id = ?", callId);
    if (!row) fail(404, "Call not found.");
    // Owner round 32 (item 5b): a group call's room admits every invited member.
    if (!(await callParticipant(db, row, uid))) fail(403, "Not your call.", "FORBIDDEN");
    const stub = env.CALL_SIGNAL.get(env.CALL_SIGNAL.idFromName(callId));
    return stub.fetch(
      new Request("https://call-signal/connect", {
        headers: { upgrade: "websocket", "x-kp-user": uid },
      }),
    );
  }

  // Socket tickets (plan §7.2): a browser swaps its header-authenticated
  // session for a 60-second, single-use ticket and opens `/ws/*` with THAT —
  // the long-lived token never travels in a URL again. Rate-limited like the
  // other per-user writes; the spend ledger lives in `ws_tickets`.
  if (path === "/api/ws/ticket" && method === "POST") {
    rateLimit(`wsticket:${uid}`, 30, 30);
    const ticket = await issueWsTicket(env, uid);
    if (!ticket) fail(503, "Ticket sign-in is not configured.", "NO_TICKET_KEY");
    return json({ ticket, expiresIn: WS_TICKET_TTL_MS / 1000 });
  }

  if (path === "/api/me" && method === "GET") return json({ user: userSelf(me, true) });

  // Owner round 22: username availability for the edit screen — same rules
  // the PATCH itself enforces, so the tick mark never lies.
  if (path === "/api/users/username-available" && method === "GET") {
    // Phase R2: availability is PER REALM (plan §13.3) — the same handle may be
    // free in VX while a KP account holds it. `realm` may be requested
    // explicitly (the directory shows both networks); it decides only which
    // namespace is checked, never which realm an account gets.
    const realmParam = url.searchParams.get("realm");
    const realm: OriginRealm = isRealm(realmParam) ? realmParam : realmOf(me);
    const handle = handleFrom(url.searchParams.get("u"));
    if (!handle) return json({ available: false, reason: "invalid", realm });
    const refusal = await handleRefusal(db, handle, realm, uid);
    return json({ available: !refusal, reason: refusal ?? "free", realm, handle });
  }

  if (path === "/api/me" && method === "PATCH") {
    const sets: string[] = [];
    const values: unknown[] = [];
    if (body.displayName !== undefined) {
      const name = String(body.displayName).trim().slice(0, 40);
      if (!name) fail(400, "Name can't be empty.");
      sets.push("display_name = ?");
      values.push(name);
    }
    if (body.about !== undefined) {
      sets.push("about = ?");
      values.push(String(body.about).slice(0, BIO_MAX_LENGTH));
    }
    if (body.username !== undefined) {
      // Phase R2: the caller's OWN realm decides the namespace (immutable —
      // a body field can never move an account between realms), and the shared
      // policy helper decides validity.
      const handle = handleFrom(body.username);
      const refusal = handle ? await handleRefusal(db, handle, realmOf(me), uid) : "invalid";
      if (refusal) fail(400, HANDLE_REFUSAL_MESSAGES[refusal]);
      sets.push("username = ?");
      values.push(handle);
    }
    if (body.avatarUrl !== undefined) {
      const avatar = String(body.avatarUrl || "");
      // data:text/html used to be accepted here and then served back verbatim by
      // the media endpoints — a stored XSS on the API origin.
      if (avatar && !isSafeDataUrl(avatar)) fail(400, "Bad avatar.", "BAD_MEDIA");
      // Avatars render at ~54dp; a 200KB data-URI inlined into every hot poll
      // was pure bandwidth/parse cost. 60KB still looks crisp at avatar size.
      if (avatar.length > 80_000) fail(400, "Avatar too large — pick a smaller image.");
      sets.push("avatar_url = ?");
      values.push(avatar || null);
      // Bump the cache token so every client refreshes this avatar once.
      sets.push("avatar_version = avatar_version + 1");
    }
    // Owner round 30: privacy. Levels are validated, booleans coerced.
    const levelFields: [string, string][] = [
      ["privPhone", "priv_phone"],
      ["privAvatar", "priv_avatar"],
      ["privMessages", "priv_messages"],
      ["privLastSeen", "priv_last_seen"],
      ["privGroups", "priv_groups"],
      ["privStatus", "priv_status"],
    ];
    for (const [field, column] of levelFields) {
      if (body[field] === undefined) continue;
      const level = String(body[field]);
      if (!PRIVACY_LEVELS.has(level)) fail(400, "Bad privacy value.", "BAD_PRIVACY");
      sets.push(`${column} = ?`);
      values.push(level);
    }
    if (body.homeNavOrder !== undefined) {
      const order = normalizeHomeNavOrder(body.homeNavOrder);
      if (!order) fail(400, "Bad home-tab order.", "BAD_HOME_NAV_ORDER");
      sets.push("home_nav_order = ?");
      values.push(JSON.stringify(order));
    }
    if (body.privateProfile !== undefined) {
      sets.push("private_profile = ?");
      values.push(body.privateProfile ? 1 : 0);
    }
    // Owner round 32 (item 31): the badge to show. Only a badge the account
    // holds (or "none" / null = all) is accepted.
    if (body.badge !== undefined) {
      const choice = body.badge === null || body.badge === "" ? null : String(body.badge);
      if (choice !== null && !BADGE_CHOICES.has(choice)) fail(400, "Bad badge.", "BAD_BADGE");
      if ((choice === "verified" && !me.verified) || (choice === "moderator" && !me.moderator))
        fail(400, "You don't hold that badge.", "BAD_BADGE");
      sets.push("badge = ?");
      values.push(choice);
    }
    // E2EE (owner round 64): the account publishes its public message key.
    // Shape-checked only (base64, bounded) — the worker treats it as an
    // opaque string; the phones do the cryptography.
    if (body.e2eePublicKey !== undefined) {
      const key = String(body.e2eePublicKey || "").slice(0, 512);
      if (key && !/^[A-Za-z0-9+/=]{16,512}$/.test(key)) fail(400, "Bad key.", "BAD_E2EE_KEY");
      sets.push("e2ee_public_key = ?");
      values.push(key || null);
    }
    if (sets.length) {
      values.push(uid);
      await run(db, `UPDATE users SET ${sets.join(", ")} WHERE id = ?`, ...values);
    }
    const row = (await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", uid))!;
    // Owner round 31 (item 18): a name / username / about / picture change
    // reaches every screen of every peer live. One "profile" frame per
    // peer's user channel (chat list, open chat header, profile page all
    // listen); the peers are everyone sharing a conversation with this user.
    const identityChanged =
      body.displayName !== undefined ||
      body.username !== undefined ||
      body.about !== undefined ||
      body.avatarUrl !== undefined ||
      // E2EE (owner round 64): a key change (reinstall) must reach peers so
      // their saved copy of the user — and their safety code — refresh.
      body.e2eePublicKey !== undefined;
    if (identityChanged) ctx.waitUntil(fanOutProfileChange(env, db, uid));
    else if (body.homeNavOrder !== undefined)
      ctx.waitUntil(
        broadcastRoomEvent(env, `user:${uid}`, {
          type: "profile",
          userId: uid,
          self: true,
          at: nowIso(),
        }),
      );
    return json({ user: userSelf(row, true) });
  }

  /* ---------- r76-12: roaming E2EE identity backup ---------- */
  if (path === "/api/e2ee/backup" && method === "GET") {
    const row = await one<Record<string, unknown>>(
      db,
      "SELECT e2ee_backup FROM users WHERE id = ?",
      uid,
    );
    return json({ backup: (row?.e2ee_backup as string) ?? null });
  }
  if (path === "/api/e2ee/backup" && method === "PUT") {
    const b = String(body.backup ?? "");
    const parts = b.startsWith("KP2.") ? b.slice(4).split(".") : [];
    const [salt = "", iv = "", ciphertext = ""] = parts;
    const isKp2Blob =
      b.length <= 4096 &&
      parts.length === 3 &&
      /^[A-Za-z0-9+/]{22}==$/.test(salt) &&
      /^[A-Za-z0-9+/]{16}$/.test(iv) &&
      ciphertext.length >= 32 &&
      ciphertext.length % 4 === 0 &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(ciphertext);
    // Never accept the legacy base64 {private, public} blob on a write. Old
    // rows remain readable for explicit client-side migration, but all new
    // backups must be AES-GCM ciphertext under a user passphrase.
    if (b && !isKp2Blob) fail(400, "Backup must be passphrase-locked.", "BAD_E2EE_BACKUP");
    await run(db, "UPDATE users SET e2ee_backup = ? WHERE id = ?", b || null, uid);
    return json({ ok: true });
  }

  /* ---------- KuchuPuchu AI ---------- */

  if (path === "/api/ai/welcome" && method === "POST") {
    // The client calls this once right after its FIRST login lands in the app
    // (idempotent: an account that already has its welcome gets a cheap
    // no-op). Driving it from the client keeps signup/login itself free of
    // the extra conversation + broadcast pokes, which every other flow that
    // mints a session would otherwise pay for.
    await sendAiWelcome(env, db, ctx, uid, me.display_name);
    return json({ ok: true });
  }

  if (path === "/api/devices" && method === "POST") {
    const token = String(body.token || "")
      .trim()
      .slice(0, 512);
    if (!token) fail(400, "Missing push token.");
    const deviceId = String(body.deviceId || "")
      .trim()
      .slice(0, 64);
    const platform = String(body.platform || "")
      .trim()
      .slice(0, 24);
    const appVersion = String(body.appVersion || "")
      .trim()
      .slice(0, 32);
    const at = nowIso();
    // Re-registering the same install refreshes last_seen_at, which is what makes
    // the cron's stale-device prune safe: an app that is still installed says so
    // on every start and on every boot.
    await run(
      db,
      `INSERT OR REPLACE INTO devices
         (token, user_id, updated_at, device_id, platform, app_version, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      token,
      uid,
      at,
      deviceId || null,
      platform || null,
      appVersion || null,
      at,
    );
    return json({ ok: true });
  }
  if (path === "/api/devices" && method === "DELETE") {
    // Targeted on purpose. The old blanket `WHERE user_id = ?` deleted every
    // device for the account, so "log out of this phone" switched off push on the
    // tablet too — §16: never assume one account has one device.
    const wantToken = (url.searchParams.get("token") || "").trim().slice(0, 512);
    const wantDevice = (url.searchParams.get("deviceId") || "").trim().slice(0, 64);
    const res = wantDevice
      ? await db
          .prepare("DELETE FROM devices WHERE user_id = ? AND device_id = ?")
          .bind(uid, wantDevice)
          .run()
      : wantToken
        ? await db
            .prepare("DELETE FROM devices WHERE user_id = ? AND token = ?")
            .bind(uid, wantToken)
            .run()
        : await db.prepare("DELETE FROM devices WHERE user_id = ?").bind(uid).run();
    return json({ ok: true, removed: res?.meta?.changes ?? 0 });
  }

  /* ---------- users & discovery ---------- */

  // Owner round 28: phone-book match. The app sends the numbers from the
  // phone's contacts (already E.164, deduplicated) and learns which of them
  // are KuchuPuchu accounts — nothing is stored server-side: the numbers are
  // looked up in one IN() per chunk and forgotten (no contacts table, no
  // audit of who has whom). Blocked users (either direction) stay invisible,
  // PENDING signups are not accounts yet. Capped at 2000 numbers per call.
  if (path === "/api/contacts/match" && method === "POST") {
    rateLimit(`cm:${uid}`, 20, 10);
    const raw = Array.isArray(body.phones) ? (body.phones as unknown[]) : [];
    const phones = [
      ...new Set(
        raw
          .map((p) => String(p ?? "").replace(/[^0-9+]/g, ""))
          .filter((p) => /^\+[1-9]\d{7,14}$/.test(p)),
      ),
    ].slice(0, 2000);
    const found: UserRow[] = [];
    for (const group of chunked(phones, 80)) {
      found.push(
        ...(await all<UserRow>(
          db,
          `SELECT * FROM users WHERE phone_e164 IN (${inSql(group.length)})
             AND auth_status = 'ACTIVE' AND id != ?`,
          ...group,
          uid,
        )),
      );
    }
    const blocked = new Set<string>();
    for (const group of chunked(found.map((r) => r.id))) {
      const hit = await all<{ owner_id: string; target_id: string }>(
        db,
        `SELECT owner_id, target_id FROM blocks
          WHERE (owner_id = ? AND target_id IN (${inSql(group.length)}))
             OR (target_id = ? AND owner_id IN (${inSql(group.length)}))`,
        uid,
        ...group,
        uid,
        ...group,
      );
      for (const b of hit) blocked.add(b.owner_id === uid ? b.target_id : b.owner_id);
    }
    // The number comes back because the caller SUPPLIED it (it is in their
    // phone book) — the phone privacy level governs discovery, not an echo.
    const matchContacts = await contactSet(
      db,
      uid,
      found.map((r) => r.id),
    );
    return json({
      users: found
        .filter((row) => !blocked.has(row.id))
        .map((row) => ({
          ...userFrom(row, onlineNow(row), true, viewFor(matchContacts, row.id, uid)),
          phone: row.phone_e164,
        })),
    });
  }

  /* ---- classroom entitlement and managed groups (phase R7) ---- */

  if (path === "/api/classroom/v1/classes" && method === "GET") {
    await rateLimitGlobal(db, `classroom-list:${uid}`, 60);
    const identity = await classroomIdentity(db, me);
    if (!identity)
      fail(
        403,
        "Link and approve the VintoxBd account that owns your enrolment.",
        "CLASSROOM_LINK_REQUIRED",
      );
    const upstream = await classroomUpstream(
      env,
      identity!,
      "GET",
      "/internal/classroom/v1/classes",
    );
    await syncManagedClassrooms(db, identity!, upstream);
    return json(upstream, 200, { "cache-control": "private, no-store" });
  }

  if (path === "/api/classroom/v1/notifications" && method === "POST") {
    await rateLimitGlobal(db, `classroom-notification:${uid}`, 30);
    if (realmOf(me) !== "vx" || !me.bridge_subject)
      fail(
        403,
        "Only a bridged VintoxBd identity may relay class notifications.",
        "CLASSROOM_VX_REQUIRED",
      );

    const notificationId = String(body.notificationId ?? "").trim();
    const classId = String(body.classId ?? "").trim();
    const eventType = String(body.eventType ?? "").trim();
    const title = String(body.title ?? "").trim();
    const message = String(body.body ?? "").trim();
    if (!/^\d{1,20}$/.test(notificationId) || !/^\d{1,20}$/.test(classId))
      fail(400, "Invalid class notification identity.", "BAD_CLASS_NOTIFICATION");
    if (
      ![
        "class_reminder_2h",
        "class_reminder_1h",
        "class_reminder_15m",
        "class_live",
        "class_done",
      ].includes(eventType)
    )
      fail(400, "Unknown class notification event.", "BAD_CLASS_NOTIFICATION");
    if (!title || title.length > 120 || !message || message.length > 600)
      fail(400, "Invalid class notification copy.", "BAD_CLASS_NOTIFICATION");

    const key = await bridgeKey(env);
    const signed = key
      ? ((await verifyBridgeAssertion(key, String(body.assertion ?? ""))) as
          (BridgeClaims & Record<string, unknown>) | null)
      : null;
    const now = Date.now();
    if (
      !signed ||
      signed.sub !== me.bridge_subject ||
      signed.communicationId !== uid ||
      signed.originRealm !== "vx" ||
      signed.purpose !== "class-notification" ||
      signed.notificationId !== notificationId ||
      signed.classId !== classId ||
      signed.eventType !== eventType ||
      signed.title !== title ||
      signed.body !== message ||
      typeof signed.iat !== "number" ||
      typeof signed.exp !== "number" ||
      signed.iat < now - 65_000 ||
      signed.exp > signed.iat + 60_000 ||
      typeof signed.nonce !== "string" ||
      !/^[A-Za-z0-9_-]{20,80}$/.test(signed.nonce)
    )
      fail(401, "Invalid class notification authority.", "BAD_CLASS_NOTIFICATION_ASSERTION");

    const link = await linkRowFor(db, uid);
    if (!link)
      return json({ accepted: false, reason: "not_linked" }, 200, { "cache-control": "no-store" });
    const otherId = link.a_user_id === uid ? link.b_user_id : link.a_user_id;
    const kp = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", otherId);
    if (!kp || realmOf(kp) !== "kp")
      return json({ accepted: false, reason: "no_kp_recipient" }, 200, {
        "cache-control": "no-store",
      });

    const sourceId = `${uid}:${notificationId}`;
    const existing = await one<{ state: string; attempted_at: string }>(
      db,
      "SELECT state, attempted_at FROM classroom_notification_deliveries WHERE source_id = ?",
      sourceId,
    );
    if (existing?.state === "delivered")
      return json({ accepted: true, deduplicated: true }, 200, { "cache-control": "no-store" });
    if (existing && Date.parse(existing.attempted_at) > Date.now() - 120_000)
      return json({ accepted: false, reason: "in_progress" }, 202, { "cache-control": "no-store" });

    const attemptedAt = nowIso();
    await run(
      db,
      `INSERT INTO classroom_notification_deliveries
         (source_id, kp_user_id, class_id, event_type, state, attempted_at, delivered_at)
       VALUES (?, ?, ?, ?, 'pending', ?, NULL)
       ON CONFLICT(source_id) DO UPDATE SET
         kp_user_id = excluded.kp_user_id,
         class_id = excluded.class_id,
         event_type = excluded.event_type,
         state = 'pending',
         attempted_at = excluded.attempted_at,
         delivered_at = NULL`,
      sourceId,
      kp.id,
      classId,
      eventType,
      attemptedAt,
    );
    const accepted = await pushToUser(
      env,
      db,
      kp.id,
      {
        type: "classroom",
        classId,
        eventType,
        title,
        body: message,
      },
      {
        title,
        body: message,
        channel: "kp_classes_v1",
        tag: `class-${classId}`,
      },
    );
    if (accepted) {
      await run(
        db,
        "UPDATE classroom_notification_deliveries SET state = 'delivered', delivered_at = ? WHERE source_id = ?",
        nowIso(),
        sourceId,
      );
    } else {
      await run(db, "DELETE FROM classroom_notification_deliveries WHERE source_id = ?", sourceId);
    }
    return json({ accepted }, accepted ? 200 : 202, { "cache-control": "no-store" });
  }

  const classroomDetail = path.match(/^\/api\/classroom\/v1\/classes\/(\d{1,20})$/);
  if (classroomDetail && method === "GET") {
    await rateLimitGlobal(db, `classroom-detail:${uid}`, 120);
    const identity = await classroomIdentity(db, me);
    if (!identity)
      fail(
        403,
        "Link and approve the VintoxBd account that owns your enrolment.",
        "CLASSROOM_LINK_REQUIRED",
      );
    const upstream = await classroomUpstream(
      env,
      identity!,
      "GET",
      `/internal/classroom/v1/classes/${classroomDetail[1]}`,
    );
    return json(upstream, 200, { "cache-control": "private, no-store" });
  }

  const classroomRoomToken = path.match(/^\/api\/classroom\/v1\/classes\/(\d{1,20})\/room-token$/);
  if (classroomRoomToken && method === "POST") {
    await rateLimitGlobal(db, `classroom-token:${uid}`, 20);
    const identity = await classroomIdentity(db, me);
    if (!identity)
      fail(
        403,
        "Link and approve the VintoxBd account that owns your enrolment.",
        "CLASSROOM_LINK_REQUIRED",
      );
    const upstream = await classroomUpstream(
      env,
      identity!,
      "POST",
      `/internal/classroom/v1/classes/${classroomRoomToken[1]}/room-token`,
    );
    const socketTicket = await issueWsTicket(env, uid);
    if (!socketTicket)
      fail(503, "Classroom socket authentication is not configured.", "NO_TICKET_KEY");
    const requestUrl = new URL(request.url);
    const socketProtocol = requestUrl.protocol === "https:" ? "wss:" : "ws:";
    const authority = upstream as Record<string, unknown>;
    const role = String(authority.role ?? authority.participantRole ?? "student").toLowerCase();
    return json(
      {
        transport: "p2p-mesh",
        url: `${socketProtocol}//${requestUrl.host}/ws/classroom/${classroomRoomToken[1]}`,
        ticket: socketTicket,
        participantId: uid,
        instructor: role === "instructor" || role === "teacher" || authority.canPublish === true,
        maxParticipants: 6,
        turnFallback: false,
      },
      200,
      { "cache-control": "private, no-store" },
    );
  }

  const classroomAttendance = path.match(/^\/api\/classroom\/v1\/classes\/(\d{1,20})\/attendance$/);
  if (classroomAttendance && method === "POST") {
    await rateLimitGlobal(db, `classroom-attendance:${uid}`, 90);
    const event =
      body.event === "leave" ? "leave" : body.event === "heartbeat" ? "heartbeat" : null;
    if (!event) fail(400, "Unknown attendance event.", "BAD_ATTENDANCE_EVENT");
    const identity = await classroomIdentity(db, me);
    if (!identity)
      fail(
        403,
        "Link and approve the VintoxBd account that owns your enrolment.",
        "CLASSROOM_LINK_REQUIRED",
      );
    const upstream = await classroomUpstream(
      env,
      identity!,
      "POST",
      `/internal/classroom/v1/classes/${classroomAttendance[1]}/attendance`,
      { event },
    );
    return json(upstream, 200, { "cache-control": "private, no-store" });
  }

  const classroomState = path.match(/^\/api\/classroom\/v1\/classes\/(\d{1,20})\/state$/);
  if (classroomState && method === "GET") {
    await rateLimitGlobal(db, `classroom-state:${uid}`, 120);
    const identity = await classroomIdentity(db, me);
    if (!identity)
      fail(
        403,
        "Link and approve the VintoxBd account that owns your enrolment.",
        "CLASSROOM_LINK_REQUIRED",
      );
    const upstream = await classroomUpstream(
      env,
      identity!,
      "GET",
      `/internal/classroom/v1/classes/${classroomState[1]}/state`,
    );
    return json(upstream, 200, { "cache-control": "private, no-store" });
  }

  const classroomMaterial = path.match(
    /^\/api\/classroom\/v1\/classes\/(\d{1,20})\/materials\/(\d{1,20})$/,
  );
  if (classroomMaterial && method === "GET") {
    await rateLimitGlobal(db, `classroom-material:${uid}`, 30);
    const identity = await classroomIdentity(db, me);
    if (!identity)
      fail(
        403,
        "Link and approve the VintoxBd account that owns your enrolment.",
        "CLASSROOM_LINK_REQUIRED",
      );
    return classroomBinaryUpstream(
      env,
      identity!,
      `/internal/classroom/v1/classes/${classroomMaterial[1]}/materials/${classroomMaterial[2]}`,
    );
  }

  const classroomRecording = path.match(/^\/api\/classroom\/v1\/classes\/(\d{1,20})\/recording$/);
  if (classroomRecording && method === "GET") {
    await rateLimitGlobal(db, `classroom-recording:${uid}`, 20);
    const identity = await classroomIdentity(db, me);
    if (!identity)
      fail(
        403,
        "Link and approve the VintoxBd account that owns your enrolment.",
        "CLASSROOM_LINK_REQUIRED",
      );
    return classroomBinaryUpstream(
      env,
      identity!,
      `/internal/classroom/v1/classes/${classroomRecording[1]}/recording`,
    );
  }

  const classroomRecordingStart = path.match(
    /^\/api\/classroom\/v1\/classes\/(\d{1,20})\/recording\/uploads$/,
  );
  if (classroomRecordingStart && method === "POST") {
    await rateLimitGlobal(db, `classroom-recording-start:${uid}`, 8);
    const contentType = String(body.contentType ?? "");
    const size = Number(body.size);
    if (
      !["video/webm", "video/mp4"].includes(contentType) ||
      !Number.isSafeInteger(size) ||
      size < 1
    )
      fail(400, "Invalid recording metadata.", "BAD_RECORDING");
    const identity = await classroomIdentity(db, me);
    if (!identity) fail(403, "An approved VintoxBd link is required.", "CLASSROOM_LINK_REQUIRED");
    const upstream = await classroomUpstream(
      env,
      identity,
      "POST",
      `/internal/classroom/v1/classes/${classroomRecordingStart[1]}/recording/uploads`,
      { contentType, size },
    );
    return json(upstream, 201, { "cache-control": "private, no-store" });
  }

  const classroomRecordingPart = path.match(
    /^\/api\/classroom\/v1\/classes\/(\d{1,20})\/recording\/uploads\/([0-9a-f-]{36})\/part$/i,
  );
  if (classroomRecordingPart && method === "POST") {
    await rateLimitGlobal(db, `classroom-recording-part:${uid}`, 120);
    const partNumber = Number(body.partNumber);
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 1000)
      fail(400, "Invalid recording part.", "BAD_RECORDING_PART");
    const identity = await classroomIdentity(db, me);
    if (!identity) fail(403, "An approved VintoxBd link is required.", "CLASSROOM_LINK_REQUIRED");
    const upstream = await classroomUpstream(
      env,
      identity,
      "POST",
      `/internal/classroom/v1/classes/${classroomRecordingPart[1]}/recording/uploads/${classroomRecordingPart[2]}/part`,
      { partNumber },
    );
    return json(upstream, 200, { "cache-control": "private, no-store" });
  }

  const classroomRecordingComplete = path.match(
    /^\/api\/classroom\/v1\/classes\/(\d{1,20})\/recording\/uploads\/([0-9a-f-]{36})\/complete$/i,
  );
  if (classroomRecordingComplete && method === "POST") {
    await rateLimitGlobal(db, `classroom-recording-complete:${uid}`, 8);
    const parts = Array.isArray(body.parts) ? body.parts : [];
    if (parts.length < 1 || parts.length > 1000)
      fail(400, "Invalid recording completion.", "BAD_RECORDING_PARTS");
    const identity = await classroomIdentity(db, me);
    if (!identity) fail(403, "An approved VintoxBd link is required.", "CLASSROOM_LINK_REQUIRED");
    const upstream = await classroomUpstream(
      env,
      identity,
      "POST",
      `/internal/classroom/v1/classes/${classroomRecordingComplete[1]}/recording/uploads/${classroomRecordingComplete[2]}/complete`,
      { parts },
    );
    return json(upstream, 200, { "cache-control": "private, no-store" });
  }

  const classroomRecordingAbort = path.match(
    /^\/api\/classroom\/v1\/classes\/(\d{1,20})\/recording\/uploads\/([0-9a-f-]{36})$/i,
  );
  if (classroomRecordingAbort && method === "DELETE") {
    await rateLimitGlobal(db, `classroom-recording-abort:${uid}`, 8);
    const identity = await classroomIdentity(db, me);
    if (!identity) fail(403, "An approved VintoxBd link is required.", "CLASSROOM_LINK_REQUIRED");
    const upstream = await classroomUpstream(
      env,
      identity,
      "DELETE",
      `/internal/classroom/v1/classes/${classroomRecordingAbort[1]}/recording/uploads/${classroomRecordingAbort[2]}`,
    );
    return json(upstream, 200, { "cache-control": "private, no-store" });
  }

  const classroomQuestion = path.match(/^\/api\/classroom\/v1\/classes\/(\d{1,20})\/questions$/);
  if (classroomQuestion && method === "POST") {
    await rateLimitGlobal(db, `classroom-question:${uid}`, 20);
    const question = String(body.question ?? "").trim();
    if (!question || question.length > 1000)
      fail(400, "Write a question of at most 1000 characters.", "BAD_QUESTION");
    const identity = await classroomIdentity(db, me);
    if (!identity)
      fail(
        403,
        "Link and approve the VintoxBd account that owns your enrolment.",
        "CLASSROOM_LINK_REQUIRED",
      );
    const upstream = await classroomUpstream(
      env,
      identity!,
      "POST",
      `/internal/classroom/v1/classes/${classroomQuestion[1]}/questions`,
      { question },
    );
    return json(upstream, 200, { "cache-control": "private, no-store" });
  }

  const classroomHand = path.match(/^\/api\/classroom\/v1\/classes\/(\d{1,20})\/raise-hand$/);
  if (classroomHand && method === "POST") {
    await rateLimitGlobal(db, `classroom-hand:${uid}`, 20);
    const identity = await classroomIdentity(db, me);
    if (!identity)
      fail(
        403,
        "Link and approve the VintoxBd account that owns your enrolment.",
        "CLASSROOM_LINK_REQUIRED",
      );
    const upstream = await classroomUpstream(
      env,
      identity!,
      "POST",
      `/internal/classroom/v1/classes/${classroomHand[1]}/raise-hand`,
      {},
    );
    return json(upstream, 200, { "cache-control": "private, no-store" });
  }

  const classroomChat = path.match(/^\/api\/classroom\/v1\/classes\/(\d{1,20})\/chat$/);
  if (classroomChat && method === "POST") {
    await rateLimitGlobal(db, `classroom-chat:${uid}`, 60);
    const message = String(body.body ?? "").trim();
    if (!message || message.length > 1000)
      fail(400, "Write a message of at most 1000 characters.", "BAD_CLASS_MESSAGE");
    const identity = await classroomIdentity(db, me);
    if (!identity)
      fail(
        403,
        "Link and approve the VintoxBd account that owns your enrolment.",
        "CLASSROOM_LINK_REQUIRED",
      );
    const upstream = await classroomUpstream(
      env,
      identity!,
      "POST",
      `/internal/classroom/v1/classes/${classroomChat[1]}/chat`,
      { body: message },
    );
    return json(upstream, 200, { "cache-control": "private, no-store" });
  }

  const classroomPoll = path.match(
    /^\/api\/classroom\/v1\/classes\/(\d{1,20})\/polls\/(\d{1,20})\/vote$/,
  );
  if (classroomPoll && method === "POST") {
    await rateLimitGlobal(db, `classroom-poll:${uid}`, 20);
    const option =
      typeof body.option === "number" && Number.isInteger(body.option) ? body.option : -1;
    if (option < 0 || option > 100) fail(400, "Choose a valid poll option.", "BAD_POLL_OPTION");
    const identity = await classroomIdentity(db, me);
    if (!identity)
      fail(
        403,
        "Link and approve the VintoxBd account that owns your enrolment.",
        "CLASSROOM_LINK_REQUIRED",
      );
    const upstream = await classroomUpstream(
      env,
      identity!,
      "POST",
      `/internal/classroom/v1/classes/${classroomPoll[1]}/polls/${classroomPoll[2]}/vote`,
      { option },
    );
    return json(upstream, 200, { "cache-control": "private, no-store" });
  }

  const classroomQuiz = path.match(
    /^\/api\/classroom\/v1\/classes\/(\d{1,20})\/quizzes\/(\d{1,20})\/submit$/,
  );
  if (classroomQuiz && method === "POST") {
    await rateLimitGlobal(db, `classroom-quiz:${uid}`, 10);
    const submitted = body.answers;
    if (!submitted || typeof submitted !== "object" || Array.isArray(submitted))
      fail(400, "Quiz answers are invalid.", "BAD_QUIZ_ANSWERS");
    const entries = Object.entries(submitted as Json);
    if (
      entries.length > 100 ||
      entries.some(
        ([key, value]) =>
          !/^\d{1,20}$/.test(key) ||
          typeof value !== "number" ||
          !Number.isInteger(value) ||
          value < 0 ||
          value > 100,
      )
    )
      fail(400, "Quiz answers are invalid.", "BAD_QUIZ_ANSWERS");
    const identity = await classroomIdentity(db, me);
    if (!identity)
      fail(
        403,
        "Link and approve the VintoxBd account that owns your enrolment.",
        "CLASSROOM_LINK_REQUIRED",
      );
    const upstream = await classroomUpstream(
      env,
      identity!,
      "POST",
      `/internal/classroom/v1/classes/${classroomQuiz[1]}/quizzes/${classroomQuiz[2]}/submit`,
      { answers: Object.fromEntries(entries) },
    );
    return json(upstream, 200, { "cache-control": "private, no-store" });
  }

  /* ---- account linking (phase R2, plan §13.2) ---- */

  if (path === "/api/links" && method === "GET") {
    return json({ links: await linkList(db, uid), realm: realmOf(me) });
  }

  if (path === "/api/links/approvals" && method === "POST") {
    const key = await linkApprovalKey(env);
    if (!key) fail(503, "Account linking is not configured.", "LINKING_OFF");
    const mine = realmOf(me);
    const wanted =
      body.targetRealm === undefined ? (mine === "kp" ? "vx" : "kp") : body.targetRealm;
    if (!isRealm(wanted)) fail(400, "Unknown target realm.", "BAD_REALM");
    if (wanted === mine)
      fail(
        400,
        "Both accounts are in the same realm — linking is for a website account and an app account.",
        "SAME_REALM",
      );
    await rateLimitGlobal(db, `linkinit:${uid}`, 10);
    if (await linkRowFor(db, uid)) fail(409, "This account is already linked.", "ALREADY_LINKED");
    // One open ceremony per account: a second code would be a second truth.
    const open = await one<{ id: string }>(
      db,
      "SELECT id FROM link_approvals WHERE initiator_id = ? AND status = 'PENDING' AND expires_at > ? LIMIT 1",
      uid,
      nowIso(),
    );
    if (open) fail(409, "An approval is already waiting.", "APPROVAL_OPEN");
    const approvalId = id();
    const code = randomLinkCode();
    const codeHash = await sha256Hex(code);
    const created = nowIso();
    const expiresAt = new Date(Date.now() + LINK_APPROVAL_TTL_MS).toISOString();
    const signature = await linkSignature(
      key!,
      linkSignaturePayload({
        id: approvalId,
        code_hash: codeHash,
        initiator_id: uid,
        initiator_realm: mine,
        target_realm: wanted,
        expires_at: expiresAt,
      }),
    );
    await run(
      db,
      `INSERT INTO link_approvals
         (id, code_hash, initiator_id, initiator_realm, target_realm, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
      approvalId,
      codeHash,
      uid,
      mine,
      wanted,
      created,
      expiresAt,
    );
    await run(
      db,
      `INSERT INTO realm_audit (id, at, realm, actor_id, subject_id, action, detail_json)
       VALUES (?, ?, ?, ?, ?, 'link.approval.initiated', ?)`,
      id(),
      created,
      mine,
      uid,
      uid,
      JSON.stringify({ approvalId, targetRealm: wanted }),
    );
    return json({
      approval: {
        id: approvalId,
        code,
        signature,
        realm: mine,
        targetRealm: wanted,
        expiresAt,
        permissions: LINK_PERMISSIONS,
        // The consent screen lives on the website; this worker has no /link page.
        deepLink: `https://vintoxbd.online/link/${approvalId}?signature=${encodeURIComponent(signature)}`,
      },
    });
  }

  // Owner 2026-10-30 ("Try Another way"): no QR handy? The website names
  // the KuchuPuchu account (phone number or username), a 4-digit code is
  // delivered into that account's app, and entering it on the website is
  // the app-side approval. Only a VX-realm initiator may start one, and
  // only for a KP-realm account that is not linked yet.
  if (path === "/api/links/otp/start" && method === "POST") {
    if (realmOf(me) !== "vx") fail(403, "Start this from the VintoxBd website.", "WRONG_REALM");
    await rateLimitGlobal(db, `linkotp:${uid}`, 5);
    if (await linkRowFor(db, uid)) fail(409, "This account is already linked.", "ALREADY_LINKED");
    const byPhone = typeof body.phone === "string" && body.phone.trim() !== "";
    const byName = typeof body.username === "string" && body.username.trim() !== "";
    if (byPhone === byName) fail(400, "Give a phone number or a username.", "BAD_TARGET");
    let target: UserRow | null = null;
    if (byPhone) {
      const phone = normalizePhone(body.phone);
      target = await one<UserRow>(db, "SELECT * FROM users WHERE phone_e164 = ?", phone);
    } else {
      const handle = String(body.username).trim().replace(/^@/, "").toLowerCase();
      if (!/^[a-z0-9_]{3,30}$/.test(handle))
        fail(400, "That username doesn't look right.", "BAD_TARGET");
      target = await one<UserRow>(db, "SELECT * FROM users WHERE username = ?", handle);
    }
    if (!target || realmOf(target!) !== "kp")
      fail(404, "No KuchuPuchu account matches that. Check it and try again.", "NOT_FOUND");
    if (target!.id === uid) fail(400, "That's your own website account.", "BAD_TARGET");
    if (await linkRowFor(db, target!.id))
      fail(409, "That KuchuPuchu account is already linked.", "ALREADY_LINKED");
    // One live code per initiator: a fresh start retires the old ones.
    await run(
      db,
      "UPDATE link_otps SET status = 'EXPIRED' WHERE initiator_id = ? AND status IN ('PENDING', 'VERIFIED')",
      uid,
    );
    const otpId = id();
    const code = randomLinkOtp();
    const created = nowIso();
    const expiresAt = new Date(Date.now() + LINK_OTP_TTL_MS).toISOString();
    await run(
      db,
      `INSERT INTO link_otps (id, initiator_id, kp_user_id, code_hash, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, 'PENDING', ?, ?)`,
      otpId,
      uid,
      target!.id,
      await sha256Hex(`${otpId}:${code}`),
      created,
      expiresAt,
    );
    await run(
      db,
      `INSERT INTO realm_audit (id, at, realm, actor_id, subject_id, action, detail_json)
       VALUES (?, ?, ?, ?, ?, 'link.otp.started', ?)`,
      id(),
      created,
      "vx",
      uid,
      target!.id,
      JSON.stringify({ otpId, by: byPhone ? "phone" : "username" }),
    );
    // Origin details for the OTP card come from the website (the real
    // browser), not from this request — the BFF's own IP/device would be
    // the server's. Strings are capped so a crafted value can't bloat meta.
    const origin = {
      device: typeof body.device === "string" ? body.device.slice(0, 120) || null : null,
      ip: typeof body.ip === "string" ? body.ip.slice(0, 64) || null : null,
      place: typeof body.place === "string" ? body.place.slice(0, 120) || null : null,
    };
    ctx.waitUntil(
      sendLinkOtpMessage(
        env,
        db,
        ctx,
        target!.id,
        me.display_name || "A VintoxBd user",
        code,
        otpId,
        expiresAt,
        origin,
      ),
    );
    return json({ otpId, expiresAt });
  }

  if (path === "/api/links/otp/verify" && method === "POST") {
    if (realmOf(me) !== "vx") fail(403, "Finish this on the VintoxBd website.", "WRONG_REALM");
    await rateLimitGlobal(db, `linkotpverify:${uid}`, 20);
    const otpId = String(body.otpId ?? "");
    const code = String(body.code ?? "").trim();
    if (!otpId || !/^\d{4}$/.test(code)) fail(400, "Enter the 4-digit code.", "BAD_CODE");
    const row = await one<LinkOtpRow>(db, "SELECT * FROM link_otps WHERE id = ?", otpId);
    if (!row || row!.initiator_id !== uid) fail(404, "No such code request.", "NOT_FOUND");
    if (row!.status === "USED") fail(409, "That code already finished a link.", "APPROVAL_DECIDED");
    if (row!.status === "VERIFIED") {
      const kpUser = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", row!.kp_user_id);
      return json({ verified: true, user: kpUser ? userFrom(kpUser, false, false) : null });
    }
    if (Date.parse(row!.expires_at) <= Date.now()) {
      await run(db, "UPDATE link_otps SET status = 'EXPIRED' WHERE id = ?", otpId);
      fail(410, "That code expired. Ask for a new one.", "EXPIRED");
    }
    if (row!.attempts >= 5) {
      await run(db, "UPDATE link_otps SET status = 'EXPIRED' WHERE id = ?", otpId);
      fail(429, "Too many wrong codes. Ask for a new one.", "OTP_LOCKED");
    }
    const match = await sha256Hex(`${otpId}:${code}`);
    if (!constantTimeTextEqual(match, row!.code_hash)) {
      await run(db, "UPDATE link_otps SET attempts = attempts + 1 WHERE id = ?", otpId);
      fail(400, "That code doesn't match. Check the app and try again.", "BAD_CODE");
    }
    await run(
      db,
      "UPDATE link_otps SET status = 'VERIFIED', verified_at = ? WHERE id = ? AND status = 'PENDING'",
      nowIso(),
      otpId,
    );
    const kpUser = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", row!.kp_user_id);
    if (!kpUser) fail(404, "That KuchuPuchu account no longer exists.", "NOT_FOUND");
    // The consent screen's cast: the KP account, pictured and named.
    return json({ verified: true, user: userFrom(kpUser!, false, false) });
  }

  if (path === "/api/links/otp/complete" && method === "POST") {
    if (realmOf(me) !== "vx") fail(403, "Finish this on the VintoxBd website.", "WRONG_REALM");
    await rateLimitGlobal(db, `linkotp:${uid}`, 5);
    const otpId = String(body.otpId ?? "");
    if (!otpId) fail(400, "Missing code request.", "BAD_CODE");
    const row = await one<LinkOtpRow>(db, "SELECT * FROM link_otps WHERE id = ?", otpId);
    if (!row || row!.initiator_id !== uid) fail(404, "No such code request.", "NOT_FOUND");
    if (row!.status === "USED") fail(409, "That code already finished a link.", "APPROVAL_DECIDED");
    if (row!.status !== "VERIFIED") fail(409, "Enter the code from the app first.", "NOT_VERIFIED");
    if (Date.parse(row!.expires_at) <= Date.now())
      fail(410, "That code expired. Ask for a new one.", "EXPIRED");
    // The code stands in for the app-side approval, so the pairing rules
    // are the approval's own: neither side may already be linked.
    if (await linkRowFor(db, uid)) fail(409, "This account is already linked.", "ALREADY_LINKED");
    if (await linkRowFor(db, row!.kp_user_id))
      fail(409, "That KuchuPuchu account is already linked.", "ALREADY_LINKED");
    const kpUser = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", row!.kp_user_id);
    if (!kpUser) fail(404, "That KuchuPuchu account no longer exists.", "NOT_FOUND");
    const decidedAt = nowIso();
    const linkId = id();
    const aFirst = uid < row!.kp_user_id;
    await db.batch([
      db
        .prepare(
          "UPDATE link_otps SET status = 'USED', used_at = ? WHERE id = ? AND status = 'VERIFIED'",
        )
        .bind(decidedAt, otpId),
      db
        .prepare(
          `INSERT INTO identity_links
             (id, pair_key, a_user_id, b_user_id, a_realm, b_realm, status, created_at)
           SELECT ?, ?, ?, ?, ?, ?, 'ACTIVE', ?
            WHERE EXISTS (SELECT 1 FROM link_otps WHERE id = ? AND status = 'USED' AND used_at = ?)`,
        )
        .bind(
          linkId,
          linkPairKey(uid, row!.kp_user_id),
          ...(aFirst ? [uid, row!.kp_user_id, "vx", "kp"] : [row!.kp_user_id, uid, "kp", "vx"]),
          decidedAt,
          otpId,
          decidedAt,
        ),
    ]);
    const created = await one<IdentityLinkRow>(
      db,
      "SELECT * FROM identity_links WHERE pair_key = ?",
      linkPairKey(uid, row!.kp_user_id),
    );
    if (!created) fail(409, "That code was already used.", "APPROVAL_DECIDED");
    await run(
      db,
      "UPDATE users SET linked = 1 WHERE id IN (?, ?)",
      created!.a_user_id,
      created!.b_user_id,
    );
    await run(
      db,
      `INSERT INTO realm_audit (id, at, realm, actor_id, subject_id, action, detail_json)
       VALUES (?, ?, ?, ?, ?, 'link.otp.completed', ?)`,
      id(),
      decidedAt,
      "vx",
      uid,
      row!.kp_user_id,
      JSON.stringify({ otpId, linkId }),
    );
    return json({
      link: {
        id: linkId,
        createdAt: decidedAt,
        counterpart: identityOf(kpUser!),
        permissions: LINK_PERMISSIONS.map((p) => p.key),
      },
    });
  }

  const linkApprovalRead = path.match(/^\/api\/links\/approvals\/([^/]+)$/);
  if (linkApprovalRead && method === "GET") {
    const row = await one<LinkApprovalRow>(
      db,
      "SELECT * FROM link_approvals WHERE id = ?",
      linkApprovalRead[1]!,
    );
    if (!row || row.initiator_id !== uid) fail(404, "No such approval.", "NOT_FOUND");
    const status = linkStatusOf(row!);
    return json({
      approval: {
        id: row!.id,
        status,
        realm: row!.initiator_realm,
        targetRealm: row!.target_realm,
        expiresAt: row!.expires_at,
      },
      link: status === "APPROVED" ? ((await linkList(db, uid))[0] ?? null) : null,
    });
  }

  if (path === "/api/links/approvals/lookup" && method === "POST") {
    // Possession of the code (or the signed deep link) is the whole credential,
    // so guessing is capped twice: per caller and per approval row.
    await rateLimitGlobal(db, `linklookup:${uid}`, 20);
    const row = await resolveApproval(db, env, body);
    if (!row) fail(404, "That approval code is not valid.", "NOT_FOUND");
    const status = linkStatusOf(row!);
    if (status !== "PENDING")
      fail(409, `That approval is ${status.toLowerCase()}.`, "APPROVAL_DECIDED");
    const mine = realmOf(me);
    if (row!.initiator_id === uid)
      fail(403, "Approve from the other account, not the one that started it.", "WRONG_SIDE");
    if (row!.target_realm !== mine)
      fail(403, "Sign in on that realm to approve this request.", "WRONG_REALM");
    const initiator = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", row!.initiator_id);
    if (!initiator) fail(404, "The requesting account no longer exists.", "NOT_FOUND");
    return json({
      approval: {
        id: row!.id,
        status,
        expiresAt: row!.expires_at,
        permissions: LINK_PERMISSIONS,
        initiator: identityOf(initiator!),
        approver: identityOf(me),
      },
    });
  }

  const linkDecision = path.match(/^\/api\/links\/approvals\/([^/]+)\/(approve|deny)$/);
  if (linkDecision && method === "POST") {
    const approvalId = linkDecision[1]!;
    const decision = linkDecision[2]!;
    const row = await one<LinkApprovalRow>(
      db,
      "SELECT * FROM link_approvals WHERE id = ?",
      approvalId,
    );
    if (!row) fail(404, "No such approval.", "NOT_FOUND");
    const status = linkStatusOf(row!);
    if (status !== "PENDING")
      fail(409, `That approval is ${status.toLowerCase()}.`, "APPROVAL_DECIDED");
    const mine = realmOf(me);
    if (row!.initiator_id === uid)
      fail(403, "Only the other account can decide this request.", "WRONG_SIDE");
    if (row!.target_realm !== mine)
      fail(403, "Sign in on that realm to decide this request.", "WRONG_REALM");
    const viaCode = await resolveApproval(db, env, body);
    if (!viaCode || viaCode.id !== row!.id)
      fail(403, "That code does not belong to this request.", "BAD_CODE");
    const initiator = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", row!.initiator_id);
    if (!initiator) fail(404, "The requesting account no longer exists.", "NOT_FOUND");
    const decidedAt = nowIso();
    if (decision === "deny") {
      await run(
        db,
        "UPDATE link_approvals SET status = 'DENIED', decided_at = ?, approved_by = ? WHERE id = ? AND status = 'PENDING'",
        decidedAt,
        uid,
        row!.id,
      );
      await run(
        db,
        `INSERT INTO realm_audit (id, at, realm, actor_id, subject_id, action, detail_json)
         VALUES (?, ?, ?, ?, ?, 'link.approval.denied', ?)`,
        id(),
        decidedAt,
        mine,
        uid,
        row!.initiator_id,
        JSON.stringify({ approvalId: row!.id }),
      );
      return json({ approval: { id: row!.id, status: "DENIED" } });
    }
    // Approve — the plan's "explicit approve": a plain POST without confirm
    // must NOT link two accounts.
    if (body.confirm !== true)
      fail(400, "Confirm the two accounts before approving.", "CONFIRM_REQUIRED");
    if (await linkRowFor(db, uid)) fail(409, "This account is already linked.", "ALREADY_LINKED");
    if (await linkRowFor(db, row!.initiator_id))
      fail(409, "The other account is already linked.", "ALREADY_LINKED");
    const linkId = id();
    const aFirst = uid < row!.initiator_id;
    await db.batch([
      db
        .prepare(
          `UPDATE link_approvals SET status = 'APPROVED', decided_at = ?, approved_by = ?
            WHERE id = ? AND status = 'PENDING'`,
        )
        .bind(decidedAt, uid, row!.id),
      db
        .prepare(
          // The guard re-reads the row the UPDATE just claimed (the repo's
          // claimGuard pattern): a batch that lost the race inserts nothing.
          `INSERT INTO identity_links
             (id, pair_key, a_user_id, b_user_id, a_realm, b_realm, status, created_at)
           SELECT ?, ?, ?, ?, ?, ?, 'ACTIVE', ?
            WHERE EXISTS (SELECT 1 FROM link_approvals
                           WHERE id = ? AND status = 'APPROVED'
                             AND approved_by = ? AND decided_at = ?)`,
        )
        .bind(
          linkId,
          linkPairKey(uid, row!.initiator_id),
          ...(aFirst
            ? [uid, row!.initiator_id, mine, row!.initiator_realm]
            : [row!.initiator_id, uid, row!.initiator_realm, mine]),
          decidedAt,
          row!.id,
          uid,
          decidedAt,
        ),
    ]);
    const created = await one<IdentityLinkRow>(
      db,
      "SELECT * FROM identity_links WHERE pair_key = ?",
      linkPairKey(uid, row!.initiator_id),
    );
    if (!created) fail(409, "That approval was already decided.", "APPROVAL_DECIDED");
    // §13.14: both sides are linked from this instant — the flag is part of
    // every identity summary they appear in.
    await run(
      db,
      "UPDATE users SET linked = 1 WHERE id IN (?, ?)",
      created.a_user_id,
      created.b_user_id,
    );
    await run(
      db,
      `INSERT INTO realm_audit (id, at, realm, actor_id, subject_id, action, detail_json)
       VALUES (?, ?, ?, ?, ?, 'link.approved', ?)`,
      id(),
      decidedAt,
      mine,
      uid,
      row!.initiator_id,
      JSON.stringify({
        linkId,
        initiator: { id: row!.initiator_id, realm: row!.initiator_realm },
        approver: { id: uid, realm: mine },
      }),
    );
    return json({
      link: {
        id: linkId,
        createdAt: decidedAt,
        counterpart: identityOf(initiator!),
        permissions: LINK_PERMISSIONS.map((p) => p.key),
      },
      approval: { id: row!.id, status: "APPROVED" },
    });
  }

  const linkRevoke = path.match(/^\/api\/links\/([^/]+)\/revoke$/);
  if (linkRevoke && method === "POST") {
    const link = await one<IdentityLinkRow>(
      db,
      "SELECT * FROM identity_links WHERE id = ?",
      linkRevoke[1]!,
    );
    if (!link || (link.a_user_id !== uid && link.b_user_id !== uid))
      fail(404, "No such link.", "NOT_FOUND");
    if (link!.status !== "ACTIVE") fail(409, "That link is already revoked.", "ALREADY_REVOKED");
    const revokedAt = nowIso();
    await run(
      db,
      "UPDATE identity_links SET status = 'REVOKED', revoked_at = ?, revoked_by = ? WHERE id = ? AND status = 'ACTIVE'",
      revokedAt,
      uid,
      link!.id,
    );
    // §13.14: with no ACTIVE link the summary must say so, on both sides —
    // the other client learns it from this the moment it reads either account.
    await run(db, "UPDATE users SET linked = 0 WHERE id IN (?, ?)", link.a_user_id, link.b_user_id);
    await run(
      db,
      `INSERT INTO realm_audit (id, at, realm, actor_id, subject_id, action, detail_json)
       VALUES (?, ?, ?, ?, ?, 'link.revoked', ?)`,
      id(),
      revokedAt,
      realmOf(me),
      uid,
      link!.a_user_id === uid ? link!.b_user_id : link!.a_user_id,
      JSON.stringify({ linkId: link!.id }),
    );
    return json({ link: { id: link!.id, status: "REVOKED", revokedAt } });
  }

  if (path === "/api/users" && method === "GET") {
    const q = (url.searchParams.get("q") || "").trim().toLowerCase().replace(/^@/, "");
    // Phase R2: one directory, two realms, with an All/KP/VX filter that never
    // hides the badge (every row carries `origin_realm`). Default is All.
    const realmParam = url.searchParams.get("realm");
    const realmFilter: OriginRealm | "all" = isRealm(realmParam) ? realmParam : "all";
    const realmSql = realmFilter === "all" ? "" : " AND origin_realm = ?";
    const realmBinds: unknown[] = realmFilter === "all" ? [] : [realmFilter];
    // Enumeration protection (plan §13.3): a per-account cap in front of the
    // global limiter, because the directory is the one route a scraper can
    // sweep cheaply.
    await rateLimitGlobal(db, `dir:${uid}`, 60);
    // Owner round 30: a private profile is not discoverable by anyone.
    const rows = q
      ? await all<UserRow>(
          db,
          `SELECT * FROM users WHERE (${instrLike("username")} OR ${instrLike("display_name")}) AND id != ? AND COALESCE(private_profile, 0) = 0${realmSql} ORDER BY last_active_at DESC LIMIT 20`,
          instrTerm(q),
          instrTerm(q),
          uid,
          ...realmBinds,
        )
      : await all<UserRow>(
          db,
          `SELECT * FROM users WHERE id != ? AND COALESCE(private_profile, 0) = 0${realmSql} ORDER BY last_active_at DESC LIMIT 20`,
          uid,
          ...realmBinds,
        );
    // Block filtering in one two-sided query instead of a blockedBetween()
    // round trip per row — the new-chat screen was 2+N for a 20-user page.
    const blocked = new Set<string>();
    for (const group of chunked(rows.map((r) => r.id))) {
      const hit = await all<{ owner_id: string; target_id: string }>(
        db,
        `SELECT owner_id, target_id FROM blocks
          WHERE (owner_id = ? AND target_id IN (${inSql(group.length)}))
             OR (target_id = ? AND owner_id IN (${inSql(group.length)}))`,
        uid,
        ...group,
        uid,
        ...group,
      );
      for (const b of hit) blocked.add(b.owner_id === uid ? b.target_id : b.owner_id);
    }
    const contacts = await contactSet(
      db,
      uid,
      rows.map((r) => r.id),
    );
    const list = rows
      .filter((row) => !blocked.has(row.id))
      // Light: discovery pages render rows of 54dp avatars — the data-URI
      // for every result is fetched once per avatarRef by the client.
      .map((row) => userFrom(row, onlineNow(row), true, viewFor(contacts, row.id, uid)));
    return json({ users: list, realm: realmFilter });
  }

  // Avatar bytes keyed by the user id; the data-URI only (the list endpoints
  // send a tiny avatarRef instead). ETag/If-None-Match plus a long CDN lifetime
  // make this one fetch per avatar *change* — not per poll.
  // Owner round 31: the group picture, members only, same ETag/cache shape as
  // a user avatar so the client's per-version cache handles both.
  const groupAvatarMatch = path.match(/^\/api\/conversations\/([^/]+)\/avatar$/);
  if (groupAvatarMatch && method === "GET") {
    const gid = groupAvatarMatch[1]!;
    await requireMember(db, gid, uid);
    const row = await one<{ avatar_url: string | null; avatar_version: number | null }>(
      db,
      "SELECT avatar_url, avatar_version FROM conversations WHERE id = ?",
      gid,
    );
    const version = row?.avatar_version ?? 0;
    const etag = `"gav-${gid.slice(0, 8)}-v${version}"`;
    if (request.headers.get("if-none-match") === etag) {
      return new Response(null, {
        status: 304,
        headers: { etag, "access-control-allow-origin": "*" },
      });
    }
    return new Response(
      JSON.stringify({
        avatarUrl: row?.avatar_url || null,
        avatarRef: row?.avatar_url ? `g:${gid}@v${version}` : null,
      }),
      {
        headers: {
          "content-type": "application/json",
          etag,
          "cache-control": row?.avatar_url ? "private, max-age=86400" : "private, max-age=300",
          "access-control-allow-origin": "*",
        },
      },
    );
  }

  const avatarMatch = path.match(/^\/api\/users\/([^/]+)\/avatar$/);
  if (avatarMatch && method === "GET") {
    const row = await one<{
      avatar_url: string | null;
      avatar_version: number | null;
      priv_avatar: string | null;
    }>(
      db,
      "SELECT avatar_url, avatar_version, priv_avatar FROM users WHERE id = ?",
      avatarMatch[1]!,
    );
    // The profile route scrubs the blob when blocked; this is the same blob, so
    // it has to refuse too — otherwise the guard is one URL away.
    if (await blockedBetween(db, uid, avatarMatch[1]!)) fail(404, "Not found.", "NOT_FOUND");
    // Owner round 30: same for a photo the owner limited to contacts / nobody.
    if (
      row &&
      avatarMatch[1] !== uid &&
      !privAllows(
        row.priv_avatar,
        PRIVACY_DEFAULTS.avatar,
        (await isContact(db, uid, avatarMatch[1]!)) ? CONTACT_VIEW : {},
      )
    )
      fail(404, "Not found.", "NOT_FOUND");
    const version = row?.avatar_version ?? 0;
    const etag = `"av-${avatarMatch[1]!.slice(0, 8)}-v${version}"`;
    if (request.headers.get("if-none-match") === etag) {
      return new Response(null, {
        status: 304,
        headers: { etag, "access-control-allow-origin": "*" },
      });
    }
    if (!row?.avatar_url)
      return new Response(JSON.stringify({ avatarUrl: null, avatarRef: null }), {
        headers: {
          "content-type": "application/json",
          etag,
          "cache-control": "private, max-age=300",
          "access-control-allow-origin": "*",
        },
      });
    return new Response(
      JSON.stringify({ avatarUrl: row.avatar_url, avatarRef: `${avatarMatch[1]}@v${version}` }),
      {
        headers: {
          "content-type": "application/json",
          etag,
          // data-URIs are immutable per version; let the client keep them.
          "cache-control": "private, max-age=86400",
          "access-control-allow-origin": "*",
        },
      },
    );
  }

  const userNameMatch = path.match(/^\/api\/users\/username\/([a-z0-9_]+)$/);
  if (userNameMatch && method === "GET") {
    const row = await one<UserRow>(db, "SELECT * FROM users WHERE username = ?", userNameMatch[1]!);
    if (!row) fail(404, "User not found.");
    // Owner round 30: a private profile cannot be looked up by name either.
    if (row.id !== uid && Number(row.private_profile ?? 0) !== 0) fail(404, "User not found.");
    if (await blockedBetween(db, uid, row.id)) fail(403, "You can't reach this user.", "BLOCKED");
    const view =
      row.id === uid ? SELF_VIEW : (await isContact(db, uid, row.id)) ? CONTACT_VIEW : {};
    return json({ user: userFrom(row, onlineNow(row), false, view) });
  }

  // Phase R9: resolve a scanned QR share code to the profile it belongs to.
  // Unlike the username route this does NOT gate on private_profile — a
  // private profile still opts out of SEARCH, but sharing your own code (or
  // scanning someone else's) is an explicit act each side chose, same spirit
  // as a direct phone-number contact add.
  const userQrMatch = path.match(/^\/api\/users\/by-qr\/([a-f0-9]{1,64})$/);
  if (userQrMatch && method === "GET") {
    await rateLimitGlobal(db, `userqr:${uid}`, 60);
    const row = await one<UserRow>(db, "SELECT * FROM users WHERE qr_code = ?", userQrMatch[1]!);
    if (!row) fail(404, "This QR code doesn't match a KuchuPuchu account.", "NOT_FOUND");
    if (await blockedBetween(db, uid, row.id)) fail(403, "You can't reach this user.", "BLOCKED");
    const view =
      row.id === uid ? SELF_VIEW : (await isContact(db, uid, row.id)) ? CONTACT_VIEW : {};
    return json({ user: userFrom(row, onlineNow(row), false, view) });
  }

  if (path === "/api/users/me/qr-code/reset" && method === "POST") {
    // A leaked screenshot of your own code should not be a standing risk:
    // this invalidates it and mints a fresh one (the old code 404s from then
    // on, same shape as "Reset QR code" in other messengers).
    await rateLimitGlobal(db, `qrreset:${uid}`, 10);
    const code = freshQrCode();
    await run(db, "UPDATE users SET qr_code = ? WHERE id = ?", code, uid);
    return json({ qrCode: code });
  }

  const userMatch = path.match(/^\/api\/users\/([^/]+)$/);
  if (userMatch && method === "GET") {
    const row = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", userMatch[1]!);
    if (!row) fail(404, "User not found.");
    // Blocked in either direction used to hand the full profile — including the
    // 200 KB avatar data-URI — across the wall, while the username route already
    // refused. A hard 403 here would be worse though: this screen is the only
    // place Unblock exists, so 403-ing it would trap someone in their own block
    // list. So: the identity stays (that is what a blocked list needs to show),
    // everything private stops at the wall, and `blocked` is finally a server
    // answer instead of a client guess — which is what made the button read
    // "Block" for users already blocked, and re-POST on tap.
    if (await blockedBetween(db, uid, row.id)) {
      return json({
        user: {
          // §13.14: identity survives the wall (see buildConvDetail).
          ...identitySummary(row, null),
          displayName: row.display_name,
          about: null,
          online: false,
          lastActiveAt: null,
          avatarUrl: null,
          avatarRef: null,
          blocked: true,
        },
      });
    }
    const view =
      row.id === uid ? SELF_VIEW : (await isContact(db, uid, row.id)) ? CONTACT_VIEW : {};
    const shaped = { ...userFrom(row, onlineNow(row), false, view), blocked: false };
    // Owner round 32 (item 38): across a pending message request the profile
    // shows no last seen / online either (the prompt gates it, not privacy).
    if (row.id !== uid && (await requestPendingBetween(db, uid, row.id))) {
      shaped.online = false;
      shaped.lastActiveAt = null;
    }
    return json({ user: shaped });
  }

  // Profile lookups embedded by the search/chats screens were full
  // userFrom() rows including the data-URI avatar; keep those hot lists light.

  /* ---------- blocks ---------- */

  if (path === "/api/blocks" && method === "POST") {
    const target = String(body.userId || "");
    if (!target || target === uid) fail(400, "Bad user.");
    // The system accounts can't be blocked — they deliver security notices.
    if (target === OFFICIAL_BOT_ID || target === AI_BOT_ID)
      fail(403, "You can't block an official account.", "BOT_ACCOUNT");
    // Owner round 32 (item 25): the owner's account is unblockable through
    // EVERY path — the profile button was the only guard before, so a raw
    // POST (or any other screen) could still write the row.
    const ownerRow = await one<{ id: string }>(
      db,
      "SELECT id FROM users WHERE id = ? AND username = 'rabbihossainltd' LIMIT 1",
      target,
    );
    if (ownerRow) fail(403, "This account can't be blocked.", "OWNER_ACCOUNT");
    // §13.14: the snapshot is written from the two rows as they are NOW, so
    // the moderation record carries the realms of the event, not of a later
    // read. A target with no row keeps the route's old behaviour (the row is
    // still written; there is simply no realm to record beyond the default).
    const blockTargetRow = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", target);
    await run(
      db,
      `INSERT OR IGNORE INTO blocks (owner_id, target_id, created_at, owner_realm, target_realm)
       VALUES (?, ?, ?, ?, ?)`,
      uid,
      target,
      nowIso(),
      realmOf(me),
      blockTargetRow ? realmOf(blockTargetRow) : null,
    );
    // Owner round 34 (item 15): the wall lands INSTANTLY on both sides —
    // the same conv poke the request-accept uses, so open chats re-read
    // the detail (composer off, header dark) without a reopen. A stale
    // request card from an earlier block dies with the new one.
    const wallConv = pairId(uid, target);
    if (await one(db, "SELECT id FROM conversations WHERE id = ?", wallConv)) {
      ctx.waitUntil(clearAskCards(env, db, wallConv, target));
      const at = nowIso();
      ctx.waitUntil(
        Promise.all([
          broadcastRoomEvent(env, `user:${uid}`, { type: "conv", conversationId: wallConv, at }),
          broadcastRoomEvent(env, `user:${target}`, { type: "conv", conversationId: wallConv, at }),
        ]),
      );
    }
    return json({ ok: true });
  }
  const blockMatch = path.match(/^\/api\/blocks\/([^/]+)$/);
  if (blockMatch && method === "DELETE") {
    const freed = blockMatch[1]!;
    await run(db, "DELETE FROM blocks WHERE owner_id = ? AND target_id = ?", uid, freed);
    // Owner round 34 (item 15): the spent request dies with the block, so
    // a LATER block starts clean (one request PER BLOCK, not per pair) —
    // and both sides repaint instantly, like the block itself.
    await run(
      db,
      "DELETE FROM unblock_requests WHERE blocker_id = ? AND requester_id = ?",
      uid,
      freed,
    );
    const freedConv = pairId(uid, freed);
    if (await one(db, "SELECT id FROM conversations WHERE id = ?", freedConv)) {
      ctx.waitUntil(clearAskCards(env, db, freedConv, freed));
      const at = nowIso();
      ctx.waitUntil(
        Promise.all([
          broadcastRoomEvent(env, `user:${uid}`, { type: "conv", conversationId: freedConv, at }),
          broadcastRoomEvent(env, `user:${freed}`, { type: "conv", conversationId: freedConv, at }),
        ]),
      );
    }
    return json({ ok: true });
  }
  // Owner round 34 (item 15): the blocked side's one "please unblock me"
  // per block. It lands as an UNBLOCK_ASK card in the pair chat (created
  // if the two never had one), the blocker's unread ticks up, both sides
  // repaint. Socket-only delivery, deliberately no push: blocking someone
  // means their words don't ping you — the card waits in the chat.
  if (path === "/api/blocks/request" && method === "POST") {
    rateLimit(`unblockreq:${uid}`, 10, 5);
    const target = String(body.userId || "");
    if (!target || target === uid) fail(400, "Bad user.");
    const wall = await one(
      db,
      "SELECT owner_id FROM blocks WHERE owner_id = ? AND target_id = ?",
      target,
      uid,
    );
    if (!wall) fail(400, "There is no block to lift.");
    const prior = await one(
      db,
      "SELECT blocker_id FROM unblock_requests WHERE blocker_id = ? AND requester_id = ?",
      target,
      uid,
    );
    if (prior) fail(409, "You already asked for this block.", "ALREADY_ASKED");
    const askedAt = nowIso();
    try {
      await run(
        db,
        "INSERT INTO unblock_requests (blocker_id, requester_id, status, created_at) VALUES (?, ?, 'PENDING', ?)",
        target,
        uid,
        askedAt,
      );
    } catch {
      fail(409, "You already asked for this block.", "ALREADY_ASKED");
    }
    const convId = pairId(uid, target);
    if (!(await one(db, "SELECT id FROM conversations WHERE id = ?", convId))) {
      await run(
        db,
        "INSERT INTO conversations (id, kind, created_at, hidden_json) VALUES (?, 'SOLO', ?, '{}')",
        convId,
        askedAt,
      );
      for (const member of [uid, target])
        await run(
          db,
          "INSERT INTO members (conv_id, user_id, joined_at) VALUES (?, ?, ?)",
          convId,
          member,
          askedAt,
        );
    }
    const mid = id();
    const askBody = "Unblock request";
    await run(
      db,
      "INSERT INTO messages (id, conv_id, sender_id, kind, body, created_at) VALUES (?, ?, ?, 'UNBLOCK_ASK', ?, ?)",
      mid,
      convId,
      uid,
      askBody,
      askedAt,
    );
    await run(
      db,
      "UPDATE conversations SET last_message_at = ?, last_message = ? WHERE id = ?",
      askedAt,
      askBody,
      convId,
    );
    await run(
      db,
      "UPDATE members SET unread = unread + 1 WHERE conv_id = ? AND user_id = ?",
      convId,
      target,
    );
    const askRow = await one<MsgRow>(
      db,
      "SELECT *, rowid AS rowid FROM messages WHERE id = ?",
      mid,
    );
    ctx.waitUntil(afterMessageChanged(env, db, convId, askRow ? msgFrom(askRow) : null));
    // afterMessageChanged skips the sender's own rooms — but the
    // requester's composer must flip to the spent state too (its Request
    // button is gone after this one ask).
    ctx.waitUntil(
      broadcastRoomEvent(env, `user:${uid}`, { type: "conv", conversationId: convId, at: askedAt }),
    );
    return json({ ok: true, asked: true });
  }
  // Owner round 34 (item 15): the blocker answers Ignore — the request is
  // spent (the row STAYS, so no second ask for this block) and the card
  // vanishes from the thread without a tombstone.
  if (path === "/api/blocks/request/ignore" && method === "POST") {
    rateLimit(`unblockignore:${uid}`, 20, 10);
    const requester = String(body.userId || "");
    if (!requester || requester === uid) fail(400, "Bad user.");
    const wall = await one(
      db,
      "SELECT owner_id FROM blocks WHERE owner_id = ? AND target_id = ?",
      uid,
      requester,
    );
    if (!wall) fail(403, "Only the blocker answers this.", "FORBIDDEN");
    await run(
      db,
      "UPDATE unblock_requests SET status = 'IGNORED' WHERE blocker_id = ? AND requester_id = ?",
      uid,
      requester,
    );
    const ignoreConv = pairId(uid, requester);
    if (await one(db, "SELECT id FROM conversations WHERE id = ?", ignoreConv)) {
      ctx.waitUntil(clearAskCards(env, db, ignoreConv, requester));
      const at = nowIso();
      ctx.waitUntil(
        Promise.all([
          broadcastRoomEvent(env, `user:${uid}`, { type: "conv", conversationId: ignoreConv, at }),
          broadcastRoomEvent(env, `user:${requester}`, {
            type: "conv",
            conversationId: ignoreConv,
            at,
          }),
        ]),
      );
    }
    return json({ ok: true });
  }

  if (path === "/api/blocks" && method === "GET") {
    const rows = await all<{ target_id: string; target_realm: string | null }>(
      db,
      "SELECT target_id, target_realm FROM blocks WHERE owner_id = ? ORDER BY created_at DESC",
      uid,
    );
    // Owner round 32 (item 7): the Blocklist screen reads this — one IN()
    // per chunk instead of a SELECT per blocked user, light shape (avatarRef,
    // no inline data URL) like the chat list.
    const users = await usersById(
      db,
      rows.map((r) => r.target_id),
    );
    const list = [];
    for (const row of rows) {
      const user = users.get(row.target_id);
      if (!user) continue;
      list.push({
        ...userFrom(user, false, true),
        // §13.14: the moderation snapshot — the realm this account had when
        // the block was written. The live summary above already carries the
        // realm (it is immutable); the snapshot is what an export or a dispute
        // reads, so it ships with the row instead of being recomputed.
        realm_at_event: row.target_realm ?? realmOf(user),
      });
    }
    return json({ users: list });
  }

  // Owner round 32 (item 6): "Report" from a profile ⋮. One row in error_log
  // (the same table the client breadcrumbs use — no new table, no new read
  // path), throttled per reporter; the reporter gets a plain ok.
  if (path === "/api/reports" && method === "POST") {
    rateLimit(`report:${uid}`, 10, 5);
    const target = String(body.userId || "").slice(0, 64);
    if (!target || target === uid) fail(400, "Bad user.");
    const reason = String(body.reason || "").slice(0, 60);
    const exists = await one<{ id: string }>(db, "SELECT id FROM users WHERE id = ?", target);
    if (!exists) fail(404, "User not found.");
    // r71-17 (owner item 17): @Rabbihossainltd is exempt from the security
    // rules — nobody can block him (the POST /api/blocks wall) and nobody can
    // report him. The profile hides the row; this is the wall behind it, so a
    // raw POST is refused too.
    const ownerTarget = await one<{ id: string }>(
      db,
      "SELECT id FROM users WHERE id = ? AND username = 'rabbihossainltd' LIMIT 1",
      target,
    );
    if (ownerTarget) fail(403, "This account can't be reported.", "OWNER_ACCOUNT");
    await run(
      db,
      "INSERT INTO error_log (id, stack, created_at) VALUES (?, ?, ?)",
      crypto.randomUUID(),
      `REPORT[${uid.slice(0, 8)}] -> ${target.slice(0, 8)} :: ${reason || "no reason"}`,
      nowIso(),
    );
    // §13.14: a moderation event keeps the realm of both sides AT EVENT TIME.
    // The target's realm is read from its own row (never from the request
    // body), so a report can neither invent nor hide the other side's origin.
    const targetRow = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", target);
    await run(
      db,
      `INSERT INTO realm_audit (id, at, realm, actor_id, subject_id, action, detail_json)
       VALUES (?, ?, ?, ?, ?, 'moderation.report', ?)`,
      id(),
      nowIso(),
      realmOf(me),
      uid,
      target,
      JSON.stringify({
        reporterRealm: realmOf(me),
        targetRealm: targetRow ? realmOf(targetRow) : null,
        reason: reason || null,
      }),
    );
    return json({ ok: true });
  }

  // Owner round 32 (item 32): a link in a chat renders as a clickable link
  // with a preview card. The card comes from here (Open Graph title /
  // description / image of the page), fetched by the worker and cached, so
  // the phone never touches the link's host until the user taps it.
  if (path === "/api/link-preview" && method === "GET") {
    rateLimit(`lnk:${uid}`, 60, 30);
    const target = linkTarget(url.searchParams.get("url") || "", url.host);
    if (!target) fail(400, "Bad link.", "BAD_LINK");
    return json(await linkPreview(target), 200, {
      "cache-control": "private, max-age=3600",
    });
  }

  // The card's picture, relayed by the worker (2 MB cap, image/* only, edge
  // cached a day) — the page's host sees Cloudflare, not the reader.
  if (path === "/api/link-image" && method === "GET") {
    rateLimit(`lnki:${uid}`, 120, 60);
    const target = linkTarget(url.searchParams.get("url") || "", url.host);
    if (!target || target.protocol !== "https:") fail(400, "Bad link.", "BAD_LINK");
    let upstream: Response;
    try {
      upstream = await fetch(target.href, {
        redirect: "follow",
        signal: AbortSignal.timeout(LINK_PREVIEW_TIMEOUT_MS),
        headers: { accept: "image/*", "user-agent": "Mozilla/5.0 (compatible; KuchuPuchuBot/1.0)" },
        cf: { cacheEverything: true, cacheTtl: 86_400 },
      } as RequestInit);
    } catch {
      fail(502, "Picture unavailable.", "LINK_IMAGE");
    }
    const type = (upstream.headers.get("content-type") || "").toLowerCase().split(";")[0]!.trim();
    if (!upstream.ok || !type.startsWith("image/") || type === "image/svg+xml") {
      await upstream.body?.cancel().catch(() => {});
      fail(415, "Not a picture.", "LINK_IMAGE");
    }
    const bytes = await readCapped(upstream, LINK_IMAGE_MAX_BYTES);
    if (!bytes) fail(413, "Picture too large.", "LINK_IMAGE");
    return new Response(bytes, {
      status: 200,
      headers: {
        "content-type": type,
        "content-length": String(bytes.byteLength),
        "cache-control": "private, max-age=86400",
        "x-content-type-options": "nosniff",
        "access-control-allow-origin": "*",
      },
    });
  }

  /* ---------- conversations ---------- */

  if (path === "/api/conversations" && method === "POST") {
    const other = String(body.userId || "");
    if (!other || other === uid) fail(400, "Bad user.");
    // The group route checks this; the 1:1 one did not, so a made-up id
    // minted a conversation plus a member row that no one can ever read — and
    // `userFrom(null)` downstream is exactly the kind of ghost that shows up as
    // an empty chat card forever.
    const target = await one<{ id: string; priv_messages: string | null }>(
      db,
      "SELECT id, priv_messages FROM users WHERE id = ?",
      other,
    );
    if (!target) fail(404, "User not found.");
    if (await blockedBetween(db, uid, other)) fail(403, "You can't reach this user.", "BLOCKED");
    const convId = pairId(uid, other);
    if (!(await one(db, "SELECT id FROM conversations WHERE id = ?", convId))) {
      // Owner round 30: "Who can send me messages". A new 1:1 chat is the
      // moment a stranger becomes a contact, so the gate lives here: contacts
      // -only refuses anyone without an existing chat, nobody refuses all.
      if (!privAllows(target.priv_messages, PRIVACY_DEFAULTS.messages, {}))
        fail(403, "This user isn't accepting new messages.", "MSG_PRIVACY");
      const created = nowIso();
      // Owner round 32 (item 38): a first chat opened from username search
      // with someone outside the opener's phone book (the client says so —
      // it is the only side that has the phone book) is a message REQUEST:
      // the other side sees Accept / Block first, and calls / shared media /
      // last seen wait for Accept (or for a reply, which accepts). System
      // accounts never become requests.
      const request =
        body.request === true && other !== OFFICIAL_BOT_ID && other !== AI_BOT_ID ? uid : null;
      await run(
        db,
        "INSERT INTO conversations (id, kind, created_at, hidden_json, request_from) VALUES (?, 'SOLO', ?, '{}', ?)",
        convId,
        created,
        request,
      );
      await run(
        db,
        "INSERT INTO members (conv_id, user_id, joined_at) VALUES (?, ?, ?)",
        convId,
        uid,
        created,
      );
      await run(
        db,
        "INSERT INTO members (conv_id, user_id, joined_at) VALUES (?, ?, ?)",
        convId,
        other,
        created,
      );
    } else {
      const hidden = parseJson<Record<string, number>>(await hiddenJson(db, convId), {});
      delete hidden[uid];
      await run(
        db,
        "UPDATE conversations SET hidden_json = ? WHERE id = ?",
        JSON.stringify(hidden),
        convId,
      );
    }
    const conv = await conversationDetail(db, convId, uid);
    return json({ conversation: conv });
  }

  if (path === "/api/conversations/group" && method === "POST") {
    const title =
      String(body.title || "")
        .trim()
        .slice(0, 50) || "New group";
    const requested = Array.isArray(body.memberIds)
      ? [...new Set((body.memberIds as unknown[]).map(String).filter((x) => x && x !== uid))].slice(
          0,
          50,
        )
      : [];
    if (!requested.length) fail(400, "Pick at least one member.");
    // Ids used to go straight into `members` unchecked, so a group could be
    // created around accounts that do not exist (leaving rows that render as
    // blank members) and around people who had blocked the creator.
    const memberIds: string[] = [];
    for (const candidate of requested) {
      // System accounts live in 1:1 chats only (owner rule): they deliver
      // security notices / AI help, not group chatter.
      if (candidate === OFFICIAL_BOT_ID || candidate === AI_BOT_ID) continue;
      const row = await one<{ id: string; priv_groups: string | null }>(
        db,
        "SELECT id, priv_groups FROM users WHERE id = ?",
        candidate,
      );
      if (!row) continue;
      if (await blockedBetween(db, uid, candidate)) continue;
      // Owner round 30: "Who can add me to groups" — skipped, like a block.
      if (
        !privAllows(
          row.priv_groups,
          PRIVACY_DEFAULTS.groups,
          (await isContact(db, uid, candidate)) ? CONTACT_VIEW : {},
        )
      )
        continue;
      memberIds.push(candidate);
    }
    if (!memberIds.length) fail(400, "None of those players can be added.", "NO_MEMBERS");
    const convId = id();
    const created = nowIso();
    await run(
      db,
      "INSERT INTO conversations (id, kind, title, owner_id, created_at, hidden_json) VALUES (?, 'GROUP', ?, ?, ?, '{}')",
      convId,
      title,
      uid,
      created,
    );
    await run(
      db,
      "INSERT INTO members (conv_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)",
      convId,
      uid,
      created,
    );
    for (const memberId of memberIds) {
      await run(
        db,
        "INSERT OR IGNORE INTO members (conv_id, user_id, joined_at) VALUES (?, ?, ?)",
        convId,
        memberId,
        created,
      );
    }
    await systemMessage(db, convId, `${me.display_name} created "${title}"`);
    const conv = await conversationDetail(db, convId, uid);
    return json({ conversation: conv }, 201);
  }

  if (path === "/api/conversations" && method === "GET") {
    // Owner round 32 (item 28): the list poll is the first thing a returning
    // app does (before its socket is up) — a reachable recipient means every
    // message waiting for it is delivered. Off the response path; the
    // partial index makes the no-backlog case a near-free probe.
    ctx.waitUntil(markInboxDelivered(env, db, ctx, uid).catch(() => 0));
    const rows = await all<{ id: string }>(
      db,
      "SELECT c.id FROM conversations c JOIN members m ON m.conv_id = c.id WHERE m.user_id = ? ORDER BY COALESCE(c.last_message_at, c.created_at) DESC",
      uid,
    );
    // One statement each for the conversations, their members and those
    // members' user rows. This used to call conversationDetail() per chat,
    // which fetched its own conversation, members and every member's user row
    // inside the loop - 1 + 5N round trips, so five chats cost 29 statements
    // and a busy user paid for it on every 2.5s poll.
    const ids = rows.map((r) => r.id);
    const convs = new Map<string, ConvRow>();
    const membersByConv = new Map<string, ConvMemberRow[]>();
    const userIds: string[] = [];
    for (const group of chunked(ids)) {
      for (const c of await all<ConvRow>(
        db,
        `SELECT ${CONV_COLS} FROM conversations WHERE id IN (${inSql(group.length)})`,
        ...group,
      )) {
        convs.set(c.id, c);
      }
      for (const m of await all<ConvMemberRow>(
        db,
        `SELECT ${MEMBER_COLS},
                (SELECT nickname FROM conversation_nicknames n
                  WHERE n.conv_id = members.conv_id AND n.user_id = members.user_id) AS nickname
           FROM members WHERE conv_id IN (${inSql(group.length)})`,
        ...group,
      )) {
        const bucket = membersByConv.get(m.conv_id!);
        if (bucket) bucket.push(m);
        else membersByConv.set(m.conv_id!, [m]);
        userIds.push(m.user_id);
      }
    }
    const users = await usersById(db, userIds);

    // The newest-rowid probe exists ONLY for the "delete chat" watermark, and a
    // watermark only ever exists on a SOLO chat somebody deleted. It used to be a
    // correlated subquery in the conversation SELECT, so SQLite walked that chat's
    // whole index range on EVERY list poll, for EVERY chat the user has: the read
    // cost per tick was ~ the total message count of the account. With a 2s
    // fallback poll that is 43k ticks a day — which is how an 8.6 MB database
    // burned 11M row reads and hit D1's free-tier cap (2026-09-01: 75k queries,
    // 11M rows read, every endpoint 500 for the last hour). Now it runs once, and
    // only for the handful of conversations that actually carry a numeric mark.
    const marks = new Map<string, ReturnType<typeof watermarkFor>>();
    for (const c of convs.values()) {
      marks.set(
        c.id,
        c.kind === "SOLO"
          ? watermarkFor(parseJson<HiddenMap>(c.hidden_json ?? "{}", {}), uid)
          : null,
      );
    }
    const needMax = [...convs.values()]
      .filter((c) => (marks.get(c.id)?.row ?? -1) >= 0)
      .map((c) => c.id);
    for (const group of chunked(needMax)) {
      for (const r of await all<{ conv_id: string; max_row: number }>(
        db,
        `SELECT conv_id, MAX(rowid) AS max_row FROM messages WHERE conv_id IN (${inSql(group.length)}) GROUP BY conv_id`,
        ...group,
      )) {
        const c = convs.get(r.conv_id!);
        if (c) c.max_row = r.max_row;
      }
    }
    // Owner round 32 (item 28): the newest message's sender + delivered_at per
    // chat — the row's own-message tick needs it. ONE statement, and per chat
    // exactly one reverse seek on idx_messages_conv + one row (the correlated
    // ORDER BY … LIMIT 1). NOT a GROUP BY/MAX() over the chats' messages: that
    // walks every row of every chat on every poll — the read pattern that
    // burned 11M row reads and hit D1's cap on 2026-09-01.
    // r66: seek the recorded preview timestamp exactly; an empty/reset chat
    // must not scan a history of deleted rows or resurrect its old content.
    if (ids.length) {
      for (const r of await all<ConvPreviewRow>(
        db,
        CONV_LIST_PREVIEW_QUERY,
        JSON.stringify(ids.map((id) => ({ id, at: convs.get(id)?.last_message_at ?? null }))),
        uid,
      )) {
        const c = convs.get(r.conv_id);
        if (c) {
          c.last_message_sender_id = r.sender_id;
          c.last_message_delivered_at = r.delivered_at;
          c.preview_row = r;
        }
      }
    }
    // Owner round 34 (item 15): every account on either side of a block
    // with the caller — one statement for the whole list, so the 1:1 rows
    // wall their other-user shapes (last seen / online dot / picture / bio).
    const wallIds = new Set<string>();
    for (const b of await all<{ owner_id: string; target_id: string }>(
      db,
      "SELECT owner_id, target_id FROM blocks WHERE owner_id = ? OR target_id = ?",
      uid,
      uid,
    ))
      wallIds.add(b.owner_id === uid ? b.target_id : b.owner_id);
    const list = [];
    for (const row of rows) {
      const conv = convs.get(row.id);
      if (!conv) continue;
      // hidden_json[uid] is the epoch-ms at which this member deleted the chat.
      // It stays hidden until a message newer than that arrives. The old test
      // only hid chats that had *never* had a message, so deleting any real
      // conversation was a no-op and the row came straight back.
      // hidden_json is only ever written for SOLO chats - deleting a group
      // makes the member leave it instead.
      const mark = marks.get(conv.id) ?? null;
      if (mark && conv.kind === "SOLO") {
        if (mark.row >= 0) {
          if (Number(conv.max_row || 0) <= mark.row) continue;
        } else {
          const lastAt = conv.last_message_at ? Date.parse(conv.last_message_at) : 0;
          // <= would keep a same-millisecond reply hidden (data-loss bug the
          // round-13 time watermark made reachable); equal counts as newer.
          if (!lastAt || lastAt < Date.parse(mark.at)) continue;
        }
      }
      list.push(
        buildConvDetail(conv, membersByConv.get(conv.id) ?? [], users, uid, true, { ids: wallIds }),
      );
    }
    // Freshness marker: everything the client renders (order fields, unread,
    // preview, mute, hidden-state) folded into one hash. Unchanged marker =>
    // skip the payload entirely on the client.
    // title + other member's identity are in the hash too: a group rename or
    // a contact changing their name/avatar must reach marker-gated clients.
    // (Presence/online is deliberately excluded - it flips too often and
    // would turn every poll back into a full fetch.)
    const marker = hashSig(
      JSON.stringify([
        list.map((c: Record<string, unknown>) => [
          c.id,
          c.lastMessageAt,
          c.lastMessage,
          // r66: an edited ciphertext must refresh even when its safe stored
          // preview is unchanged. Only phones decrypt this carrier.
          c.lastMessagePreview,
          c.unreadPreviewKind,
          // r32-28: a delivery / read stamp on the newest message changes the
          // row's tick, so it must move the marker too.
          c.lastMessageDeliveredAt,
          (
            c.members as
              Array<{ lastReadAt?: string | null; user?: { nickname?: string } }> | undefined
          )?.map((m) => [m.lastReadAt ?? null, m.user?.nickname ?? ""]),
          c.unread,
          // r32-38: Accept flips the row from a request to a chat.
          c.requestFrom,
          c.muted,
          c.hidden,
          c.hiddenKey,
          c.title,
          c.other
            ? [
                (c.other as Record<string, unknown>).displayName,
                // avatarUrl is null in the light list shape; the avatar cache
                // token is what must change here when a contact swaps photos.
                (c.other as Record<string, unknown>).avatarRef ??
                  (c.other as Record<string, unknown>).avatarUrl,
                // E2EE (owner round 64): a key change (reinstall) must move
                // the marker so marker-gated lists re-fetch the new key.
                (c.other as Record<string, unknown>).e2eePublicKey ?? null,
              ]
            : null,
        ]),
      ]),
    );
    const clientMarker = url.searchParams.get("marker");
    if (clientMarker && clientMarker === marker) return json({ marker, unchanged: true });
    return json({ items: list, marker });
  }

  const nicknameMatch = path.match(/^\/api\/conversations\/([^/]+)\/nicknames\/([^/]+)$/);
  if (nicknameMatch && (method === "PUT" || method === "DELETE")) {
    const convId = nicknameMatch[1]!;
    const targetId = nicknameMatch[2]!;
    await requireMember(db, convId, uid);
    const target = await one<{ user_id: string }>(
      db,
      "SELECT user_id FROM members WHERE conv_id = ? AND user_id = ?",
      convId,
      targetId,
    );
    if (!target) fail(404, "Member not found in this conversation.", "NOT_MEMBER");
    rateLimit(`nickname:${uid}`, 30, 60);
    const nickname =
      method === "DELETE"
        ? ""
        : String(body.nickname ?? "")
            .trim()
            .replace(/[\u0000-\u001f\u007f]/g, "")
            .slice(0, 40);
    if (nickname) {
      await run(
        db,
        `INSERT INTO conversation_nicknames (conv_id, user_id, nickname, setter_id, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (conv_id, user_id) DO UPDATE SET
           nickname = excluded.nickname, setter_id = excluded.setter_id, updated_at = excluded.updated_at`,
        convId,
        targetId,
        nickname,
        uid,
        nowIso(),
      );
    } else {
      await run(
        db,
        "DELETE FROM conversation_nicknames WHERE conv_id = ? AND user_id = ?",
        convId,
        targetId,
      );
    }
    ctx.waitUntil(fanOutConversationChange(env, db, convId));
    return json({
      ok: true,
      userId: targetId,
      nickname: nickname || null,
      conversation: await conversationDetail(db, convId, uid),
    });
  }

  const convMatch = path.match(/^\/api\/conversations\/([^/]+)$/);
  if (convMatch && method === "GET") {
    const convId = convMatch[1]!;
    const { conv: detailRow } = await requireMember(db, convId, uid);
    const conv = await conversationDetail(db, convId, uid);
    // r68-7: the list skips a chat this member deleted; this route now says so
    // too, instead of letting the app's single-conversation merge resurrect it
    // (the poke that follows a delete lands here).
    const hiddenByMe = await convHiddenFor(db, detailRow, uid);
    return json({ conversation: conv, hiddenByMe });
  }
  if (convMatch && method === "PATCH") {
    const convId = convMatch[1]!;
    const { conv } = await requireMember(db, convId, uid);
    // The disappearing timer deletes messages for *everyone* in the chat, so in
    // a group only the owner may change it (or the theme). Any member being
    // able to set it meant any member could wipe the whole group's history.
    const changesSharedSettings =
      body.disappearSeconds !== undefined ||
      body.theme !== undefined ||
      body.title !== undefined ||
      body.avatarUrl !== undefined ||
      body.privateGroup !== undefined;
    if (conv.kind === "GROUP" && changesSharedSettings && conv.owner_id !== uid) {
      fail(403, "Only the group owner can change these settings.", "FORBIDDEN");
    }
    // Owner round 31: group name + picture (groups only, owner only — the
    // gate above). Same data-URI safety + size rules as a profile photo.
    if (body.title !== undefined) {
      if (conv.kind !== "GROUP") fail(400, "Only groups have a name.");
      const title = String(body.title || "")
        .trim()
        .slice(0, 50);
      if (!title) fail(400, "Group name required.");
      await run(db, "UPDATE conversations SET title = ? WHERE id = ?", title, convId);
      await systemMessage(db, convId, `${me.display_name} renamed the group to "${title}"`);
    }
    if (body.avatarUrl !== undefined) {
      if (conv.kind !== "GROUP") fail(400, "Only groups have a picture.");
      const avatar = String(body.avatarUrl || "");
      if (avatar && !isSafeDataUrl(avatar)) fail(400, "Bad avatar.", "BAD_MEDIA");
      if (avatar.length > 80_000) fail(400, "Avatar too large — pick a smaller image.");
      await run(
        db,
        "UPDATE conversations SET avatar_url = ?, avatar_version = avatar_version + 1 WHERE id = ?",
        avatar || null,
        convId,
      );
      await systemMessage(
        db,
        convId,
        avatar
          ? `${me.display_name} changed the group picture`
          : `${me.display_name} removed the group picture`,
      );
    }
    if (body.disappearSeconds !== undefined) {
      const sec = Math.max(0, Number(body.disappearSeconds) || 0);
      // Stamp the moment the timer is turned on. The reaper used to delete
      // every message older than the TTL with no lower bound, so switching on a
      // 24h timer destroyed the chat's entire existing history for both people
      // instead of only applying to what was sent afterwards.
      await run(
        db,
        "UPDATE conversations SET disappear_seconds = ?, disappear_since = ? WHERE id = ?",
        sec,
        sec > 0 ? nowIso() : null,
        convId,
      );
    }
    if (body.theme !== undefined) {
      const theme = String(body.theme || "default").slice(0, 20);
      await run(db, "UPDATE conversations SET theme = ? WHERE id = ?", theme, convId);
    }
    // Owner round 32 (item 5): the "Private group" switch (groups, admin only —
    // the gate above). ON closes the shared-media gallery, call recording and
    // new-member additions for everyone; a system line tells the room.
    if (body.privateGroup !== undefined) {
      if (conv.kind !== "GROUP") fail(400, "Only groups can be private.");
      const on = body.privateGroup === true || body.privateGroup === 1 || body.privateGroup === "1";
      if (on !== conv.private_group) {
        await run(
          db,
          "UPDATE conversations SET private_group = ? WHERE id = ?",
          on ? 1 : 0,
          convId,
        );
        await systemMessage(
          db,
          convId,
          on
            ? `${me.display_name} made this a private group`
            : `${me.display_name} made this group open again`,
        );
      }
    }
    ctx.waitUntil(fanOutConversationChange(env, db, convId));
    return json({ conversation: await conversationDetail(db, convId, uid) });
  }

  // Owner round 16: message reactions. Body { emoji }: setting the same
  // emoji again REMOVES it (toggle). Stored in the message's meta under
  // reactions[userId]; the updated row is broadcast so every open chat
  // repaints live.
  const reactMatch = path.match(/^\/api\/messages\/([^/]+)\/react$/);
  if (reactMatch && method === "POST") {
    const msgId = reactMatch[1]!;
    const row = await one<MsgRow>(db, "SELECT *, rowid AS rowid FROM messages WHERE id = ?", msgId);
    if (!row) fail(404, "Message not found.");
    // Round 27: an unsent message is gone (owner rule) — the app hides the
    // bubble, but the API still took reactions on the row and the recipient's
    // list then showed an emoji on nothing.
    if (row.kind === "DELETED") fail(404, "Message not found.");
    await requireMember(db, row.conv_id, uid);
    const emoji = String(body.emoji || "")
      .trim()
      .slice(0, 8);
    let meta: Record<string, unknown> = {};
    if (row.meta_json) {
      meta = (JSON.parse(row.meta_json) as Record<string, unknown>) ?? {};
    }
    const reactions = (meta.reactions as Record<string, string>) ?? {};
    const current = reactions[uid] ?? "";
    if (!emoji) {
      delete reactions[uid];
    } else if (current === emoji) {
      delete reactions[uid];
    } else {
      reactions[uid] = emoji;
    }
    meta.reactions = reactions;
    await run(db, "UPDATE messages SET meta_json = ? WHERE id = ?", JSON.stringify(meta), msgId);
    const updated = msgFrom({ ...row, meta_json: JSON.stringify(meta) });
    ctx.waitUntil(
      broadcastRoomEvent(env, row.conv_id, {
        type: "message",
        conversationId: row.conv_id,
        message: updated,
      }),
    );
    return json({ message: updated });
  }

  const convSearch = path.match(/^\/api\/conversations\/([^/]+)\/messages\/search$/);
  if (convSearch && method === "GET") {
    const convId = convSearch[1]!;
    await requireMember(db, convId, uid);
    const q = (url.searchParams.get("q") || "").trim().toLowerCase();
    if (q.length < 2) return json({ items: [] });
    const rows = await all<MsgRow>(
      db,
      `SELECT * FROM messages WHERE conv_id = ? AND kind IN ('TEXT','IMAGE','FILE')
         AND (json_extract(meta_json, '$.vanishExpiresAt') IS NULL OR json_extract(meta_json, '$.vanishExpiresAt') > ?)
         AND LOWER(IFNULL(body,'')) LIKE ?${ESCAPED_LIKE}
       ORDER BY created_at DESC, rowid DESC LIMIT 40`,
      convId,
      nowIso(),
      likeTerm(q),
    );
    return json({ items: rows.map((row) => msgFrom(row)) });
  }

  const convMedia = path.match(/^\/api\/conversations\/([^/]+)\/media$/);
  if (convMedia && method === "GET") {
    const convId = convMedia[1]!;
    const { conv: mediaConv } = await requireMember(db, convId, uid);
    // Owner round 32 (item 5): a private group has no shared-media gallery.
    if (mediaConv.private_group) fail(403, "This group is private.", "PRIVATE_GROUP");
    // Owner round 32 (item 38): the media gallery waits for Accept.
    if (
      await one(
        db,
        "SELECT id FROM conversations WHERE id = ? AND request_from IS NOT NULL",
        convId,
      )
    )
      fail(403, "Accept the message request first.", "REQUEST_PENDING");
    // r68-7: "media, links and docs" reads rows, so a chat cleared for me ALONE
    // must not show what I deleted. Same watermark test as the history route.
    const mediaMark = watermarkFor(parseJson<HiddenMap>(mediaConv.hidden_json ?? "{}", {}), uid);
    const rows = await all<MsgRow>(
      db,
      `SELECT * FROM messages WHERE conv_id = ?
        AND (json_extract(meta_json, '$.vanishExpiresAt') IS NULL OR json_extract(meta_json, '$.vanishExpiresAt') > ?)${
          mediaMark ? (mediaMark.row >= 0 ? " AND rowid > ?" : " AND created_at >= ?") : ""
        } ORDER BY created_at DESC LIMIT 400`,
      convId,
      nowIso(),
      ...(mediaMark ? [mediaMark.row >= 0 ? mediaMark.row : mediaMark.at] : []),
    );
    const images: ReturnType<typeof msgFrom>[] = [];
    // Owner round 33 (item 20): videos are shared media too — their own
    // list (the photo grid and the profile strip draw them with a play
    // glyph); a video picked as a Document stays a document.
    const videos: ReturnType<typeof msgFrom>[] = [];
    const docs: ReturnType<typeof msgFrom>[] = [];
    const links: ReturnType<typeof msgFrom>[] = [];
    const urlRe = /https?:\/\/[^\s]+/gi;
    for (const row of rows) {
      const m = msgFrom(row);
      // Owner round 32 (item 17): a view-once photo / video is not part of
      // the shared media — not before its opening, not after.
      if (m.viewOnce) continue;
      if (row.kind === "IMAGE" || m.hasImage) images.push(m);
      else if (
        row.kind === "FILE" &&
        String(m.fileType || "").startsWith("video/") &&
        m.meta?.document !== true
      )
        videos.push(m);
      else if (row.kind === "FILE") docs.push(m);
      else if (row.body && urlRe.test(row.body)) {
        urlRe.lastIndex = 0;
        links.push(m);
      }
    }
    return json({ images, videos, docs, links });
  }

  const memberAddMatch = path.match(/^\/api\/conversations\/([^/]+)\/members$/);
  if (memberAddMatch && method === "POST") {
    const convId = memberAddMatch[1]!;
    const { conv } = await requireMember(db, convId, uid);
    if (conv.kind !== "GROUP") fail(400, "Only groups can add members.");
    // Matches the rule the remove endpoint already enforced ("Only the group
    // owner can remove others"); before this any member could add anyone.
    if (conv.owner_id !== uid) fail(403, "Only the group owner can add members.", "FORBIDDEN");
    // Owner round 32 (item 5): a private group takes no new members — the
    // admin switches it off first.
    if (conv.private_group) fail(403, "This group is private.", "PRIVATE_GROUP");
    const target = String(body.userId || "");
    if (!target) fail(400, "Bad user.");
    const targetUser = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", target);
    if (!targetUser) fail(404, "User not found.");
    // System accounts live in 1:1 chats only (owner rule).
    if (target === OFFICIAL_BOT_ID || target === AI_BOT_ID)
      fail(400, "Official accounts can't be added to groups.", "BOT_ACCOUNT");
    if (await blockedBetween(db, uid, target)) fail(403, "You can't add this player.", "BLOCKED");
    // Owner round 30: "Who can add me to groups".
    if (
      !privAllows(
        targetUser.priv_groups,
        PRIVACY_DEFAULTS.groups,
        (await isContact(db, uid, target)) ? CONTACT_VIEW : {},
      )
    )
      fail(403, "This user can't be added to groups.", "GROUP_PRIVACY");
    await run(
      db,
      "INSERT OR IGNORE INTO members (conv_id, user_id, joined_at) VALUES (?, ?, ?)",
      convId,
      target,
      nowIso(),
    );
    await systemMessage(db, convId, `${me.display_name} added ${targetUser.display_name}`);
    return json({ ok: true });
  }

  const memberRemoveMatch = path.match(/^\/api\/conversations\/([^/]+)\/members\/([^/]+)$/);
  if (memberRemoveMatch && method === "DELETE") {
    const convId = memberRemoveMatch[1]!;
    const targetId = memberRemoveMatch[2]!;
    const { conv } = await requireMember(db, convId, uid);
    if (conv.kind !== "GROUP") fail(400, "Only groups can remove members.");
    if (conv.owner_id !== uid && targetId !== uid)
      fail(403, "Only the group owner can remove others.");
    const targetUser = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", targetId);
    await run(db, "DELETE FROM members WHERE conv_id = ? AND user_id = ?", convId, targetId);
    // Owner round 31: the admin leaving hands the group to the longest-standing
    // member (a group must always have an admin who can manage it).
    if (targetId === uid && conv.owner_id === uid) {
      const heir = await one<{ user_id: string }>(
        db,
        "SELECT user_id FROM members WHERE conv_id = ? ORDER BY joined_at ASC, rowid ASC LIMIT 1",
        convId,
      );
      if (heir) {
        await run(db, "UPDATE conversations SET owner_id = ? WHERE id = ?", heir.user_id, convId);
        await run(
          db,
          "UPDATE members SET role = 'owner' WHERE conv_id = ? AND user_id = ?",
          convId,
          heir.user_id,
        );
      }
    }
    if (targetUser) {
      await systemMessage(
        db,
        convId,
        targetId === uid
          ? `${targetUser.display_name} left`
          : `${me.display_name} removed ${targetUser.display_name}`,
      );
    }
    return json({ ok: true });
  }

  const readMatch = path.match(/^\/api\/conversations\/([^/]+)\/read$/);
  if (readMatch && method === "POST") {
    const { conv: readConv, member: readMember } = await requireMember(db, readMatch[1]!, uid);
    const at = nowIso();
    const previousReadAt = readMember.last_read_at;
    await run(
      db,
      "UPDATE members SET last_read_at = ?, unread = 0 WHERE conv_id = ? AND user_id = ?",
      at,
      readMatch[1]!,
      uid,
    );
    // The first recipient to read starts the ONE shared timer. Later readers
    // cannot extend it because the conditional update only sees rows with no
    // vanishExpiresAt. The partial index keeps this read cheap in old chats.
    let vanishStarted = 0;
    const pendingWhere = previousReadAt ? " AND created_at >= ?" : "";
    while (true) {
      const pendingVanish = await all<MsgRow>(
        db,
        `SELECT * FROM messages
          WHERE conv_id = ? AND kind = 'TEXT' AND sender_id != ?
            AND json_extract(meta_json, '$.vanish') = 1
            AND json_extract(meta_json, '$.vanishExpiresAt') IS NULL${pendingWhere}
          ORDER BY created_at, rowid LIMIT 100`,
        readMatch[1]!,
        uid,
        ...(previousReadAt ? [previousReadAt] : []),
      );
      if (!pendingVanish.length) break;
      for (const group of chunked(pendingVanish.map((row) => row.id))) {
        const expiresAt = new Date(Date.parse(at) + 60_000).toISOString();
        await run(
          db,
          `UPDATE messages
              SET meta_json = json_set(meta_json, '$.vanishStartedAt', ?, '$.vanishExpiresAt', ?)
            WHERE id IN (${inSql(group.length)})
              AND json_extract(meta_json, '$.vanish') = 1
              AND json_extract(meta_json, '$.vanishExpiresAt') IS NULL`,
          at,
          expiresAt,
          ...group,
        );
        const updated = await all<MsgRow>(
          db,
          `SELECT * FROM messages WHERE id IN (${inSql(group.length)})
            AND json_extract(meta_json, '$.vanishExpiresAt') = ?`,
          ...group,
          expiresAt,
        );
        vanishStarted += updated.length;
        for (const message of updated) {
          ctx.waitUntil(
            broadcastRoomEvent(env, readMatch[1]!, {
              type: "message",
              conversationId: readMatch[1]!,
              message: msgFrom(message),
            }),
          );
        }
      }
      if (pendingVanish.length < 100) break;
    }
    // Receipts are conversation-local. In groups, each member controls only
    // their own receipt; direct chats keep the mutual-privacy rule (either side
    // Off hides receipts both ways).
    if (!readReceiptsOnForChat(readConv)) return json({ ok: true, vanishStarted });
    if (readConv.kind === "SOLO") {
      const peer = await one<{ priv_read_receipts: number | null }>(
        db,
        "SELECT priv_read_receipts FROM members WHERE conv_id = ? AND user_id != ? LIMIT 1",
        readMatch[1]!,
        uid,
      );
      if (!readReceiptsOnForChat({ priv_read_receipts: peer?.priv_read_receipts }))
        return json({ ok: true, vanishStarted });
    }
    // Realtime: the sender's ticks flip blue the moment this lands, not on
    // their next poll. (WS only — the poll fallback still reads it from the
    // messages endpoint.)
    ctx.waitUntil(
      broadcastRoomEvent(env, readMatch[1]!, {
        type: "read",
        conversationId: readMatch[1]!,
        userId: uid,
        at,
      }),
    );
    return json({ ok: true, vanishStarted });
  }

  // Owner round 31 (item 26): "Hide chat" — a per-member flag like mute. A
  // hidden chat leaves the main list (owner round 33, item 6: it comes back
  // only through its secret key typed in Search) and gets NO message push
  // from this server, so it stays silent even while the app process is dead.
  const hideMatch = path.match(/^\/api\/conversations\/([^/]+)\/hide$/);
  if (hideMatch && method === "POST") {
    const convId = hideMatch[1]!;
    await requireMember(db, convId, uid);
    const hidden = body.hidden ? 1 : 0;
    // Owner round 33 (item 6): a hide carries the key's hash (opaque here —
    // the app hashes; the key never reaches the server); an unhide clears it.
    const rawKey = body.key;
    const key =
      hidden === 1 && typeof rawKey === "string" && rawKey.trim()
        ? rawKey.trim().slice(0, 128)
        : null;
    await run(
      db,
      "UPDATE members SET hidden = ?, hidden_key = ? WHERE conv_id = ? AND user_id = ?",
      hidden,
      key,
      convId,
      uid,
    );
    // The account's other devices re-sync their lists (no `msg` flag: no tone).
    ctx.waitUntil(
      broadcastRoomEvent(env, `user:${uid}`, {
        type: "conv",
        conversationId: convId,
        at: nowIso(),
      }),
    );
    return json({ ok: true, hidden: hidden === 1 });
  }

  // Owner round 32 (item 38): the recipient of a message request accepts it.
  // Only the member who did NOT open the chat can; idempotent afterwards.
  // Block is the other answer — POST /api/blocks, which already hides the
  // chat behind the block wall on both sides.
  const acceptMatch = path.match(/^\/api\/conversations\/([^/]+)\/accept$/);
  if (acceptMatch && method === "POST") {
    const convId = acceptMatch[1]!;
    const { conv } = await requireMember(db, convId, uid);
    if (conv.kind !== "SOLO") fail(400, "Only a direct chat can be accepted.");
    const row = await one<{ request_from: string | null }>(
      db,
      "SELECT request_from FROM conversations WHERE id = ?",
      convId,
    );
    if (row?.request_from && row.request_from === uid)
      fail(403, "The other person accepts this request.", "FORBIDDEN");
    if (row?.request_from) {
      await run(db, "UPDATE conversations SET request_from = NULL WHERE id = ?", convId);
      const at = nowIso();
      // Both sides repaint: the opener's chat gains calls / media / last
      // seen, the acceptor's list row drops the prompt.
      ctx.waitUntil(
        Promise.all([
          broadcastRoomEvent(env, `user:${uid}`, { type: "conv", conversationId: convId, at }),
          broadcastRoomEvent(env, `user:${row.request_from}`, {
            type: "conv",
            conversationId: convId,
            at,
          }),
        ]),
      );
    }
    return json({ ok: true, conversation: await conversationDetail(db, convId, uid) });
  }

  const muteMatch = path.match(/^\/api\/conversations\/([^/]+)\/mute$/);
  if (muteMatch && method === "POST") {
    await requireMember(db, muteMatch[1]!, uid);
    // r69: two aspects. `call` / `msg` set one half each (what the new two-row
    // chooser sends); a bare `muted` still sets BOTH — that is what an older
    // installed app and the chat-list row's own toggle send.
    const before = await one<{ muted_call: number | null; muted_msg: number | null }>(
      db,
      "SELECT muted_call, muted_msg FROM members WHERE conv_id = ? AND user_id = ?",
      muteMatch[1]!,
      uid,
    );
    let call = before?.muted_call === 1;
    let msg = before?.muted_msg === 1;
    if (typeof body.call === "boolean") call = body.call;
    if (typeof body.msg === "boolean") msg = body.msg;
    if (typeof body.call !== "boolean" && typeof body.msg !== "boolean") {
      call = body.muted === true;
      msg = body.muted === true;
    }
    await run(
      db,
      "UPDATE members SET muted = ?, muted_call = ?, muted_msg = ? WHERE conv_id = ? AND user_id = ?",
      call || msg ? 1 : 0,
      call ? 1 : 0,
      msg ? 1 : 0,
      muteMatch[1]!,
      uid,
    );
    return json({ ok: true, muted: call || msg, mutedCall: call, mutedMsg: msg });
  }

  // r71-18 (owner item 18): the chat's ⋮ → "Chat privacy". One partial update:
  // whatever the sheet sends arrives together, and a name the sheet did not
  // mention keeps its stored value (an older app only sends `save`, say).
  const privacyMatch = path.match(/^\/api\/conversations\/([^/]+)\/privacy$/);
  if (privacyMatch && method === "POST") {
    const convId = privacyMatch[1]!;
    await requireMember(db, convId, uid);
    const before = await one<{
      priv_shot: number | null;
      priv_rec: number | null;
      priv_save: number | null;
      priv_allow_shot: number | null;
      priv_allow_rec: number | null;
      priv_read_receipts: number | null;
    }>(
      db,
      "SELECT priv_shot, priv_rec, priv_save, priv_allow_shot, priv_allow_rec, priv_read_receipts FROM members WHERE conv_id = ? AND user_id = ?",
      convId,
      uid,
    );
    const shot = typeof body.shot === "boolean" ? body.shot : Number(before?.priv_shot ?? 0) === 1;
    const rec = typeof body.rec === "boolean" ? body.rec : Number(before?.priv_rec ?? 0) === 1;
    const save = typeof body.save === "boolean" ? body.save : Number(before?.priv_save ?? 1) === 1;
    // r76-18: the Allow switches; an older app that never sends them keeps
    // whatever was stored (or NULL = profile defaults).
    const allowShot =
      typeof body.allowShot === "boolean"
        ? body.allowShot
        : before?.priv_allow_shot != null
          ? Number(before.priv_allow_shot) === 1
          : null;
    const allowRec =
      typeof body.allowRec === "boolean"
        ? body.allowRec
        : before?.priv_allow_rec != null
          ? Number(before.priv_allow_rec) === 1
          : null;
    let readReceipts =
      before?.priv_read_receipts == null ? true : Number(before.priv_read_receipts) === 1;
    if (Object.prototype.hasOwnProperty.call(body, "readReceipts")) {
      if (typeof body.readReceipts !== "boolean")
        fail(400, "Bad read-receipts value.", "BAD_PRIVACY");
      readReceipts = body.readReceipts;
    } else if (Object.prototype.hasOwnProperty.call(body, "readReceiptsOverride")) {
      // Older clients used a nullable override; NULL now resets to the
      // per-chat default, never to an account-wide preference.
      if (body.readReceiptsOverride !== null && typeof body.readReceiptsOverride !== "boolean")
        fail(400, "Bad read-receipts value.", "BAD_PRIVACY");
      readReceipts =
        body.readReceiptsOverride === null ? true : (body.readReceiptsOverride as boolean);
    }
    await run(
      db,
      "UPDATE members SET priv_shot = ?, priv_rec = ?, priv_save = ?, priv_allow_shot = ?, priv_allow_rec = ?, priv_read_receipts = ? WHERE conv_id = ? AND user_id = ?",
      shot ? 1 : 0,
      rec ? 1 : 0,
      save ? 1 : 0,
      allowShot == null ? null : allowShot ? 1 : 0,
      allowRec == null ? null : allowRec ? 1 : 0,
      readReceipts ? 1 : 0,
      convId,
      uid,
    );
    // The peer may be looking at this chat's header/media right now — a chat
    // poke makes both sides re-read the conversation (the save gate is read
    // from it, so it must move without waiting for a poll).
    ctx.waitUntil(fanOutConversationChange(env, db, convId));
    return json({
      ok: true,
      privacy: {
        shot,
        rec,
        save,
        allowShot: allowShot ?? true,
        allowRec: allowRec ?? false,
        readReceipts,
      },
    });
  }

  // r71-18: a device reports a capture of the chat IT is showing — its own
  // screenshot (Android 14's ScreenCaptureCallback) or its own screen recording
  // (Android 15's screen-recording state) — and only the members who asked to
  // be told about that kind get the alert. The alert is a real row in the
  // thread (a SYSTEM chip, the same shape group events use) plus a push, so it
  // lands whether the other phone is in the chat, on the list, or closed.
  const captureMatch = path.match(/^\/api\/conversations\/([^/]+)\/capture$/);
  if (captureMatch && method === "POST") {
    const convId = captureMatch[1]!;
    const { conv } = await requireMember(db, convId, uid);
    const kind = body.kind === "rec" ? "rec" : body.kind === "shot" ? "shot" : null;
    if (!kind) fail(400, "kind must be 'shot' or 'rec'.", "BAD_KIND");
    const others = await all<{
      user_id: string;
      priv_shot: number | null;
      priv_rec: number | null;
    }>(
      db,
      "SELECT user_id, priv_shot, priv_rec FROM members WHERE conv_id = ? AND user_id != ?",
      convId,
      uid,
    );
    const listeners = others.filter((m) =>
      kind === "rec" ? Number(m.priv_rec ?? 0) === 1 : Number(m.priv_shot ?? 0) === 1,
    );
    if (!listeners.length) return json({ ok: true, alerted: 0 });
    const phrase =
      kind === "rec" ? "started a screen recording of this chat" : "took a screenshot of this chat";
    // One alert per kind per chat per 20 seconds: four quick screenshots are
    // one event, not four chips (and never a push storm).
    const last = await one<{ created_at: string }>(
      db,
      "SELECT created_at FROM messages WHERE conv_id = ? AND kind = 'SYSTEM' AND body LIKE ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
      convId,
      `%${phrase}`,
    );
    if (last && Date.now() - Date.parse(last.created_at) < 20_000) {
      return json({ ok: true, alerted: 0, throttled: true });
    }
    const mid = await systemMessage(db, convId, `${me.display_name} ${phrase}`);
    // r77-2 (owner: "kono notification sound ba notification e thakbe na just
    // chat a dekhabe"): NO push for a capture alert — the row + the room
    // frame below are the whole delivery, so the alert lives only inside the
    // chat (nothing in the shade, no sound), exactly as asked.
    ctx.waitUntil(
      afterMessageChanged(env, db, convId, { id: mid, senderId: "", kind: "SYSTEM", alert: kind }),
    );
    return json({ ok: true, alerted: listeners.length, messageId: mid });
  }

  if (convMatch && method === "DELETE") {
    const convId = convMatch[1]!;
    const { conv } = await requireMember(db, convId, uid);
    if (conv.kind === "GROUP") {
      await run(db, "DELETE FROM members WHERE conv_id = ? AND user_id = ?", convId, uid);
      await systemMessage(db, convId, `${me.display_name} left`);
      return json({ ok: true, forEveryone: false });
    }
    // r68-7 (owner: "ekhon theke full chat delete korte gele emon popup asbe
    // user jodi check box ta tick kore delete kore duijoner thekei chat delete
    // hoye jabe shob permanently tick na korle just tar kache thekei delete
    // Hobe je koreche"). The checkbox is the whole decision, and it is made by
    // the CALLER: `forEveryone` ticked = the rows go and the chat hides for
    // both members; unticked = only MY copy goes, the other side keeps every
    // message exactly as it was, and only my watermark moves.
    const forEveryone = body.forEveryone === true;
    const hidden = parseJson<HiddenMap>(await hiddenJson(db, convId), {});
    // TIME watermark, not rowid: the rows are deleted in the ticked case and a
    // fresh insert can REUSE a lower rowid than the one we captured — which
    // would keep the reopened chat invisible to its own deleter. {row: -1}
    // switches every consumer (list, history, search, media) to the
    // created_at comparison.
    const at = nowIso();
    const memberIds = (await membersOf(db, convId)).map((m) => m.user_id);
    hidden[uid] = { row: -1, at };
    if (forEveryone) {
      for (const memberId of memberIds) if (memberId !== uid) hidden[memberId] = { row: -1, at };
      // Permanently, for both: the rows go (and the objects behind them with
      // the orphan sweep), the shared preview is cleared and nobody's counter
      // still counts a message that no longer exists.
      const mediaKeys = (
        await all<{ media: string | null }>(
          db,
          "SELECT media FROM messages WHERE conv_id = ? AND media IS NOT NULL AND media != ''",
          convId,
        )
      ).map((r) => r.media as string);
      await run(db, "DELETE FROM messages WHERE conv_id = ?", convId);
      await run(
        db,
        "UPDATE conversations SET hidden_json = ?, last_message = NULL, last_message_at = NULL WHERE id = ?",
        JSON.stringify(hidden),
        convId,
      );
      await run(db, "UPDATE members SET unread = 0 WHERE conv_id = ?", convId);
      if (mediaKeys.length)
        ctx.waitUntil(collectOrphanedMedia(env, db, mediaKeys).then(() => undefined));
      // The other side may have this chat open: its thread must empty instead
      // of limping on with rows that are gone (the frame is new — the app's
      // chat screen refetches on `cleared`), and both lists re-read.
      ctx.waitUntil(broadcastRoomEvent(env, convId, { type: "cleared", conversationId: convId }));
      for (const memberId of memberIds) {
        ctx.waitUntil(
          broadcastRoomEvent(env, `user:${memberId}`, {
            type: "conv",
            conversationId: convId,
            cleared: 1,
          }),
        );
      }
    } else {
      // Mine only. The rows stay (the other side is untouched, and its list
      // row keeps its preview); my watermark is what hides them from MY
      // history, list, search and media gallery, and a newer message brings
      // the chat back with only what arrived after it.
      await run(
        db,
        "UPDATE conversations SET hidden_json = ? WHERE id = ?",
        JSON.stringify(hidden),
        convId,
      );
      await run(db, "UPDATE members SET unread = 0 WHERE conv_id = ? AND user_id = ?", convId, uid);
      ctx.waitUntil(
        broadcastRoomEvent(env, `user:${uid}`, {
          type: "conv",
          conversationId: convId,
          cleared: 1,
        }),
      );
    }
    return json({ ok: true, forEveryone });
  }

  // Owner round 7 (2026-09-04, fixed round 8): AI-chat "New chat" /
  // "Incognito" — archives the current session (so History can show it) and
  // clears the conversation so the bot starts fresh. NOTE: this route needs
  // its OWN regex — `convMatch` is anchored with `$` to the conversation id
  // and never matched ".../reset", which is why the first version 404'd and
  // the menu items did nothing.
  const convResetMatch = path.match(/^\/api\/conversations\/([^/]+)\/reset$/);
  if (convResetMatch && method === "POST") {
    const convId = convResetMatch[1]!;
    const { conv } = await requireMember(db, convId, uid);
    const other =
      conv.kind === "GROUP"
        ? null
        : await one<{ id: string }>(
            db,
            `SELECT id FROM users WHERE id =
               (SELECT user_id FROM members WHERE conv_id = ? AND user_id != ? LIMIT 1)`,
            convId,
            uid,
          );
    if (!other || (other.id !== AI_BOT_ID && other.id !== OFFICIAL_BOT_ID))
      fail(403, "Only bot chats can be reset.");
    // Archive the outgoing session for the in-app History list, then clear.
    const sessionId = id();
    await run(
      db,
      `INSERT INTO ai_sessions (id, user_id, conv_id, created_at, ended_at, msg_count)
       SELECT ?, ?, ?, COALESCE(MIN(created_at), ?), ?, COUNT(*)
         FROM messages WHERE conv_id = ?`,
      sessionId,
      uid,
      convId,
      nowIso(),
      nowIso(),
      convId,
    );
    await run(
      db,
      `INSERT INTO ai_session_msgs (session_id, seq, sender_id, kind, body, created_at)
       SELECT ?, ROW_NUMBER() OVER (ORDER BY rowid), sender_id, kind, body, created_at
         FROM messages WHERE conv_id = ?`,
      sessionId,
      convId,
    );
    await run(db, "DELETE FROM messages WHERE conv_id = ?", convId);
    await run(
      db,
      "UPDATE conversations SET last_message = NULL, last_message_at = NULL WHERE id = ?",
      convId,
    );
    return json({ ok: true });
  }

  // Owner round 11 (2026-09-05): "Close incognito mode" — archive whatever
  // the incognito run produced, then move the most recent PREVIOUS session
  // back into the live conversation (the user lands where they were).
  const convRestoreMatch = path.match(/^\/api\/conversations\/([^/]+)\/restore-latest$/);
  if (convRestoreMatch && method === "POST") {
    const convId = convRestoreMatch[1]!;
    const { conv } = await requireMember(db, convId, uid);
    const other =
      conv.kind === "GROUP"
        ? null
        : await one<{ id: string }>(
            db,
            `SELECT id FROM users WHERE id =
               (SELECT user_id FROM members WHERE conv_id = ? AND user_id != ? LIMIT 1)`,
            convId,
            uid,
          );
    if (!other || (other.id !== AI_BOT_ID && other.id !== OFFICIAL_BOT_ID))
      fail(403, "Only bot chats can be restored.");
    // 1. Archive the incognito run (if it produced anything).
    const cur = await one<{ n: number }>(
      db,
      "SELECT COUNT(*) AS n FROM messages WHERE conv_id = ?",
      convId,
    );
    const archiveId = id();
    if ((cur?.n ?? 0) > 0) {
      await run(
        db,
        `INSERT INTO ai_sessions (id, user_id, conv_id, created_at, ended_at, msg_count)
         SELECT ?, ?, ?, COALESCE(MIN(created_at), ?), ?, COUNT(*)
           FROM messages WHERE conv_id = ?`,
        archiveId,
        uid,
        convId,
        nowIso(),
        nowIso(),
        convId,
      );
      await run(
        db,
        `INSERT INTO ai_session_msgs (session_id, seq, sender_id, kind, body, created_at)
         SELECT ?, ROW_NUMBER() OVER (ORDER BY rowid), sender_id, kind, body, created_at
           FROM messages WHERE conv_id = ?`,
        archiveId,
        convId,
      );
      await run(db, "DELETE FROM messages WHERE conv_id = ?", convId);
    }
    // 2. The newest session that is NOT the archive we just made.
    const prev = await one<{ id: string }>(
      db,
      "SELECT id FROM ai_sessions WHERE user_id = ? AND conv_id = ? AND id != ? ORDER BY ended_at DESC LIMIT 1",
      uid,
      convId,
      archiveId,
    );
    let restored = 0;
    if (prev) {
      const rows = await all<{
        sender_id: string;
        kind: string;
        body: string | null;
        created_at: string;
      }>(
        db,
        "SELECT sender_id, kind, body, created_at FROM ai_session_msgs WHERE session_id = ? ORDER BY seq",
        prev.id,
      );
      for (const m of rows) {
        await run(
          db,
          `INSERT INTO messages (id, conv_id, sender_id, kind, body, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          id(),
          convId,
          m.sender_id,
          m.kind,
          m.body,
          m.created_at,
        );
        restored++;
      }
      await run(db, "DELETE FROM ai_session_msgs WHERE session_id = ?", prev.id);
      await run(db, "DELETE FROM ai_sessions WHERE id = ?", prev.id);
    }
    await run(
      db,
      `UPDATE conversations SET last_message = NULL, last_message_at = NULL WHERE id = ?`,
      convId,
    );
    return json({ ok: true, restored });
  }

  // Owner round 8 (2026-09-04): AI session History — the archived sessions
  // of the signed-in user, newest first.
  if (path === "/api/ai/sessions" && method === "GET") {
    const rows = await all<{
      id: string;
      created_at: string;
      ended_at: string;
      msg_count: number;
    }>(
      db,
      "SELECT id, created_at, ended_at, msg_count FROM ai_sessions WHERE user_id = ? ORDER BY ended_at DESC LIMIT 50",
      uid,
    );
    return json({
      sessions: rows.map((r) => ({
        id: r.id,
        startedAt: r.created_at,
        endedAt: r.ended_at,
        messages: r.msg_count,
      })),
    });
  }
  const aiSessionMatch = path.match(/^\/api\/ai\/sessions\/([^/]+)$/);
  if (aiSessionMatch && method === "GET") {
    const sess = await one<{ id: string; user_id: string }>(
      db,
      "SELECT id, user_id FROM ai_sessions WHERE id = ?",
      aiSessionMatch[1]!,
    );
    if (!sess || sess.user_id !== uid) fail(404, "Session not found.");
    const msgs = await all<{
      sender_id: string;
      kind: string;
      body: string | null;
      created_at: string;
    }>(
      db,
      "SELECT sender_id, kind, body, created_at FROM ai_session_msgs WHERE session_id = ? ORDER BY seq",
      sess.id,
    );
    return json({
      messages: msgs.map((m) => ({
        senderId: m.sender_id,
        kind: m.kind,
        body: m.body,
        createdAt: m.created_at,
      })),
    });
  }

  // A/B push tester: shape A = notification payload (system-drawn card, no
  // actions possible), shape B = data-only (our own notification draws
  // Reply/Like — but only if the OS wakes/hands it to the app process).
  // This decides the whole push architecture with EVIDENCE, not guesses.
  if (path === "/api/debug/push" && method === "POST") {
    if (!env.DEBUG_KEY || url.searchParams.get("key") !== env.DEBUG_KEY)
      fail(404, "Not found.", "NOT_FOUND");
    const shape = url.searchParams.get("shape") === "B" ? "B" : "A";
    const target = String(body.userId || "");
    if (!target) fail(400, "userId required.");
    const auth = await fcmAccessToken(env);
    if (!auth) fail(501, "FCM not configured.");
    const rows = await all<{ token: string }>(
      db,
      "SELECT token FROM devices WHERE user_id = ?",
      target,
    );
    const label = shape === "A" ? "TEST-A payload-card" : "TEST-B data-only-actions";
    const results: Array<{ token: string; status: number; err?: string }> = [];
    await Promise.all(
      rows.map(async (row) => {
        const msg: Record<string, unknown> = {
          token: row.token,
          android: { priority: "HIGH", ttl: "3600s" },
          data: {
            type: "message",
            convoId: String(body.convoId || ""),
            fromName: label,
            body: `${label} — ${nowIso().slice(11, 19)}`,
            kp_chat: String(body.convoId || ""),
          },
        };
        if (shape === "A") {
          (msg as { android: { notification?: unknown } }).android.notification = {
            title: label,
            body: `${label} — ${nowIso().slice(11, 19)}`,
            channel_id: "kp_messages_v2",
          };
        }
        try {
          const res = await fetch(
            `https://fcm.googleapis.com/v1/projects/${auth.projectId}/messages:send`,
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${auth.token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ message: msg }),
            },
          );
          results.push({
            token: row.token.slice(0, 12),
            status: res.status,
            err:
              res.status >= 400
                ? JSON.stringify(await res.json().catch(() => null)).slice(0, 200)
                : undefined,
          });
        } catch (e) {
          results.push({ token: row.token.slice(0, 12), status: 0, err: String(e).slice(0, 120) });
        }
      }),
    );
    return json({ devices: rows.length, shape, results });
  }

  // Delivery ack for data-only pushes. The R31 payload-fallback table this
  // used to clean up has had NO writers since the R32 revert, so the per-ack
  // DELETE was a wasted D1 write on every single push receive. Kept as a
  // no-op endpoint: older app builds still POST it.
  if (path === "/api/push/ack" && method === "POST") {
    return json({ ok: true });
  }

  /* ---------- Web Push subscription registry (slice H) ----------
   * A SEPARATE registry from `devices` (the phone's FCM tokens). The parity
   * plan (§7.4) is explicit: a phone's FCM route is never reused as a web
   * subscription. The payload this registry feeds is generic — see
   * webPushToUser — so subscribing here hands the server a doorbell, not the
   * right to read anything.
   */

  if (path === "/api/push/web" && method === "GET") {
    // Capability + the VAPID public key the browser hands to PushManager.
    // Deliberately says nothing about OTHER users; `subscriptions` is only
    // ever the caller's own rows.
    const keys = await vapidKeys(env);
    const mine = await all<WebPushSubRow>(
      db,
      "SELECT * FROM web_push_subs WHERE user_id = ? ORDER BY created_at DESC",
      uid,
    );
    return json({
      supported: keys !== null,
      publicKey: keys ? base64UrlEncode(keys.publicKeyRaw) : null,
      subscriptions: mine.map((sub) => ({
        endpoint: sub.endpoint,
        createdAt: sub.created_at,
      })),
    });
  }

  if (path === "/api/push/web" && method === "POST") {
    rateLimit(`webpush:${uid}`, 20, 5);
    if (!env.VAPID_PRIVATE_KEY) fail(503, "Web Push is not configured on this server.");
    const endpoint = String(body.endpoint ?? "");
    const p256dh = String(body.p256dh ?? "");
    const auth = String(body.auth ?? "");
    if (!/^https:\/\//.test(endpoint) || endpoint.length > 2048)
      fail(400, "A Web Push subscription needs a valid https endpoint.", "BAD_ENDPOINT");
    const sub: Pick<WebPushSubRow, "p256dh" | "auth"> = { p256dh, auth };
    if (!(await encryptWebPush(sub, new TextEncoder().encode("probe")))) {
      fail(400, "A Web Push subscription needs valid p256dh and auth keys.", "BAD_KEYS");
    }
    // Enforce the per-user browser cap BEFORE the insert: evict the oldest so
    // a user who signs into nine browsers keeps the newest eight, not a pile.
    const count = await one<{ n: number }>(
      db,
      "SELECT COUNT(*) AS n FROM web_push_subs WHERE user_id = ?",
      uid,
    );
    if ((count?.n ?? 0) >= WEB_PUSH_SUB_LIMIT) {
      await run(
        db,
        `DELETE FROM web_push_subs WHERE endpoint IN (
           SELECT endpoint FROM web_push_subs WHERE user_id = ?
           ORDER BY created_at ASC LIMIT ?
         )`,
        uid,
        (count?.n ?? 0) - WEB_PUSH_SUB_LIMIT + 1,
      );
    }
    // Re-subscribing the SAME endpoint (PushManager renews keys on a browser
    // update) must replace the old row, not duplicate it — endpoint is the PK.
    await run(
      db,
      `INSERT INTO web_push_subs (endpoint, user_id, p256dh, auth, created_at, failures)
       VALUES (?, ?, ?, ?, ?, 0)
       ON CONFLICT(endpoint) DO UPDATE SET
         p256dh = excluded.p256dh, auth = excluded.auth,
         created_at = excluded.created_at, failures = 0`,
      endpoint,
      uid,
      p256dh,
      auth,
      nowIso(),
    );
    return json({ ok: true }, 201);
  }

  if (path === "/api/push/web" && method === "DELETE") {
    const endpoint = String(body.endpoint ?? "");
    if (!endpoint) fail(400, "Which subscription to remove?", "BAD_ENDPOINT");
    const removed = await run(
      db,
      "DELETE FROM web_push_subs WHERE endpoint = ? AND user_id = ?",
      endpoint,
      uid,
    );
    if (removed === 0) fail(404, "That subscription is not registered here.", "NOT_FOUND");
    return json({ ok: true });
  }

  // Client breadcrumbs: the app reports doc-open/push-receive stages so
  // "kichui hoi na" becomes exact evidence instead of a guess.
  if (path === "/api/debug/clientlog" && method === "POST") {
    // Already inside the authenticated section: `uid` is the caller.
    // Every 500 in the API inserts a row here too, so an unthrottled client log
    // was an unbounded write primitive — one logged-in account could grow
    // `error_log` as fast as it could loop.
    rateLimit(`clog:${uid}`, 30, 10);
    const stage = String(body.stage || "").slice(0, 60);
    const detail = String(body.detail || "").slice(0, 500);
    if (stage) {
      await run(
        db,
        "INSERT INTO error_log (id, stack, created_at) VALUES (?, ?, ?)",
        crypto.randomUUID(),
        `CLIENT[${uid.slice(0, 8)}] ${stage} :: ${detail}`,
        nowIso(),
      );
    }
    return json({ ok: true });
  }

  const debugMatch = path.match(/^\/api\/debug\/errors$/);
  if (debugMatch && method === "GET") {
    if (!env.DEBUG_KEY || url.searchParams.get("key") !== env.DEBUG_KEY)
      fail(404, "Not found.", "NOT_FOUND");
    const rows = await all<{ id: string; stack: string; created_at: string }>(
      db,
      "SELECT id, stack, created_at FROM error_log ORDER BY rowid DESC LIMIT 20",
    );
    return json({ items: rows });
  }

  /* ---------- messages ---------- */

  const typingMatch = path.match(/^\/api\/conversations\/([^/]+)\/typing$/);
  if (typingMatch && method === "POST") {
    const convId = typingMatch[1]!;
    await requireMember(db, convId, uid);
    // Round 27: a block silences the typing dots too. Messages and calls were
    // already refused across a block, but this ping went through — the
    // blocker's chat header still lit up "typing…" for the person they had
    // blocked. Swallowed (200, no write, no broadcast) rather than 403: the
    // client fires this on a keystroke timer and must not surface an error.
    // One statement, scoped to this conversation's members.
    const blockedHere = await one(
      db,
      `SELECT b.owner_id FROM blocks b
        JOIN members m ON m.conv_id = ? AND m.user_id != ?
       WHERE (b.owner_id = ? AND b.target_id = m.user_id)
          OR (b.target_id = ? AND b.owner_id = m.user_id)
       LIMIT 1`,
      convId,
      uid,
      uid,
      uid,
    );
    if (blockedHere) return json({ ok: true });
    const at = nowIso();
    // r55 (owner item 7): the ping carries WHAT the sender is doing — "text"
    // (the default) or "voice" while they record a voice note. The other
    // side's chat swaps the typing dots for a pulsing microphone. The
    // typing.kind column has existed since the indicator shipped; the POST
    // simply never wrote it.
    const rawKind = body.kind;
    // r56 item 2: clearing typing when cancelled / finished.
    if (rawKind === "clear" || rawKind === "none") {
      await run(db, "DELETE FROM typing WHERE conv_id = ? AND user_id = ?", convId, uid);
      ctx.waitUntil(
        broadcastRoomEvent(env, convId, {
          type: "typing",
          conversationId: convId,
          userId: uid,
          at: "",
          kind: null,
        }),
      );
      return json({ ok: true });
    }
    const kind =
      typeof rawKind === "string" && rawKind.length > 0 && rawKind.length <= 16 ? rawKind : "text";
    await run(
      db,
      `INSERT INTO typing (conv_id, user_id, at, kind) VALUES (?, ?, ?, ?)
       ON CONFLICT (conv_id, user_id) DO UPDATE SET at = excluded.at, kind = excluded.kind`,
      convId,
      uid,
      at,
      kind,
    );
    // Realtime typing indicator: the other side's "typing…" header lights up
    // instantly instead of on its next poll tick.
    ctx.waitUntil(
      broadcastRoomEvent(env, convId, {
        type: "typing",
        conversationId: convId,
        userId: uid,
        at,
        kind,
      }),
    );
    // Cheap lazy expiry: pings older than a minute are dead weight.
    if (Date.now() > nextTypingSweep) {
      nextTypingSweep = Date.now() + 30_000;
      ctx.waitUntil(
        run(
          db,
          "DELETE FROM typing WHERE at < ?",
          new Date(Date.now() - 60_000).toISOString(),
        ).then(() => undefined),
      );
    }
    return json({ ok: true });
  }

  const msgMatch = path.match(/^\/api\/conversations\/([^/]+)\/messages$/);
  if (msgMatch && method === "GET") {
    const convId = msgMatch[1]!;
    // requireMember now carries the disappear settings and the delete
    // watermarks in its single JOIN — two dedicated SELECTs used to run here
    // on every poll tick before the page query even started.
    const { conv } = await requireMember(db, convId, uid);
    const ttl = Number(conv.disappear_seconds || 0);
    const disappearSince = conv.disappear_since || null;
    // Nothing expires before the timer was switched on, so history predating it
    // survives. The rows are filtered out of the response below rather than
    // relying on the DELETE having run, and the DELETE itself is throttled: it
    // used to write to the messages table on every single read of the chat.
    const expiry = ttl > 0 ? new Date(Date.now() - ttl * 1000).toISOString() : null;
    if (expiry) {
      if (Date.now() > nextExpirySweep) {
        nextExpirySweep = Date.now() + 60_000;
        ctx.waitUntil(
          run(
            db,
            `DELETE FROM messages WHERE conv_id = ? AND created_at < ?${disappearSince ? " AND created_at >= ?" : ""}`,
            convId,
            expiry,
            ...(disappearSince ? [disappearSince] : []),
          ).then(() => undefined),
        );
      }
    }
    // Messages the member deleted for themselves stay deleted. Without this a
    // chat that reappeared after a new message came back with its whole
    // history, which is not what "delete chat" means.
    const mark = watermarkFor(parseJson<HiddenMap>(conv.hidden_json ?? "{}", {}), uid);
    // created_at >= (not >): with round 13's real-delete TIME watermark, a
    // message written in the same millisecond as the delete must survive.
    const sinceClause = mark ? (mark.row >= 0 ? "AND rowid > ?" : "AND created_at >= ?") : "";
    const sinceArgs = mark ? [mark.row >= 0 ? mark.row : mark.at] : [];
    // Live means "not expired yet" OR "sent before the timer was armed". The
    // second arm is what keeps existing history alive: a message only counts as
    // expiring if it was written after the timer went on. Rows from before the
    // disappear_since column existed have no stamp and fall back to the plain
    // TTL cut.
    const liveClause = expiry
      ? disappearSince
        ? "AND (created_at >= ? OR created_at < ?)"
        : "AND created_at >= ?"
      : "";
    const liveArgs = expiry ? (disappearSince ? [expiry, disappearSince] : [expiry]) : [];
    const vanishClause =
      "AND (json_extract(meta_json, '$.vanishExpiresAt') IS NULL OR json_extract(meta_json, '$.vanishExpiresAt') > ?)";
    const vanishArgs = [nowIso()];
    // §39 cursor: `created_at` alone is ambiguous (ms resolution), so the client
    // pages back with (createdAt, rowid) and `PAGE + 1` rows are read to learn
    // whether anything older exists. A COUNT(*) probe would cost the same read on
    // the hottest route in the app, and a page-full test converges anyway.
    const beforeRaw = url.searchParams.get("before");
    // A cursor the client made up (or that survived a code change) must not be
    // compared as TEXT: `created_at < 'not-a-date'` is true for every real row, so
    // a garbage cursor used to silently return the NEWEST page and the client
    // would re-add rows it already had. Reject it; the app resets paging on a 400.
    const before =
      beforeRaw && beforeRaw.length <= 40 && Number.isFinite(Date.parse(beforeRaw))
        ? beforeRaw
        : null;
    if (beforeRaw && before === null) fail(400, "Malformed pagination cursor.", "BAD_CURSOR");
    // created_at is millisecond-resolution text, so several messages routinely
    // share one value. Without a rowid tiebreaker both the ORDER BY and the
    // `created_at < ?` cursor were ambiguous and paging back silently dropped
    // every message that shared the boundary timestamp.
    const PAGE = 50;
    const rows = before
      ? await all<MsgRow & { kp_rowid?: number }>(
          db,
          `SELECT *, rowid AS kp_rowid FROM messages WHERE conv_id = ? ${sinceClause} ${liveClause} ${vanishClause}
             AND (created_at < ? OR (created_at = ? AND rowid < ?))
           ORDER BY created_at DESC, rowid DESC LIMIT ${PAGE + 1}`,
          convId,
          ...sinceArgs,
          ...liveArgs,
          ...vanishArgs,
          before,
          before,
          Number(url.searchParams.get("beforeRowid") || 0) || Number.MAX_SAFE_INTEGER,
        )
      : await all<MsgRow & { kp_rowid?: number }>(
          db,
          `SELECT *, rowid AS kp_rowid FROM messages WHERE conv_id = ? ${sinceClause} ${liveClause} ${vanishClause}
           ORDER BY created_at DESC, rowid DESC LIMIT ${PAGE + 1}`,
          convId,
          ...sinceArgs,
          ...liveArgs,
          ...vanishArgs,
        );
    const hasMore = rows.length > PAGE;
    if (hasMore) rows.pop();
    // Captured NOW, while `rows` is still DESC: `items` below is built with
    // rows.reverse(), which mutates the array in place — reading rows[last] after
    // that hands back the NEWEST row, i.e. a cursor that pages forward forever.
    const oldestRow = rows[rows.length - 1];
    // Sender names in ONE round trip (chunked IN), not one SELECT per distinct
    // sender. A 50-message group page used to issue up to 50 extra D1 round
    // trips — every one of them edge→primary latency on the caller.
    const names = new Map<string, string>();
    // §13.14: the same round trip also carries each sender's realm, so a page
    // of history is badge-true even for a sender who has since left the chat —
    // the name and the realm are one cache-safe snapshot, never a guess.
    const realms = new Map<string, string>();
    for (const group of chunked([...new Set(rows.map((r) => r.sender_id).filter(Boolean))])) {
      const sent = await all<{
        id: string;
        display_name: string;
        origin_realm: string | null;
        nickname: string | null;
      }>(
        db,
        `SELECT users.id, users.display_name, users.origin_realm,
                (SELECT nickname FROM conversation_nicknames n
                  WHERE n.conv_id = ? AND n.user_id = users.id) AS nickname
           FROM users WHERE users.id IN (${inSql(group.length)})`,
        convId,
        ...group,
      );
      for (const u of sent) {
        names.set(u.id, u.nickname || u.display_name);
        // realmOf() reads exactly the column this query already selected.
        realms.set(u.id, realmOf(u));
      }
    }
    const items = rows.reverse().map((row) => ({
      ...msgFrom(row),
      senderName: names.get(row.sender_id),
      // The per-message snapshot is the truth of that moment; the live map is
      // only the fallback for messages older than the column (§13.14).
      senderRealm: row.sender_realm ?? realms.get(row.sender_id),
    }));
    // Delivery receipts: the fetching member has now received every message
    // in this page that someone else sent (only mark the ones still pending).
    const inboxIds = rows
      .filter((r) => r.sender_id && r.sender_id !== uid && !r.delivered_at)
      .map((r) => r.id);
    if (inboxIds.length) {
      const deliveredAt = nowIso();
      await run(
        db,
        `UPDATE messages SET delivered_at = ? WHERE id IN (${inboxIds.map(() => "?").join(",")})`,
        deliveredAt,
        ...inboxIds,
      );
      // The rows were read BEFORE that UPDATE, so the in-memory page still says
      // `deliveredAt: null` while the database now says otherwise. The freshness
      // marker below is hashed from this same page — so the marker handed to the
      // client was the pre-delivery one, and the very next poll (the common case,
      // right after a message arrives) could never answer `unchanged`: a full
      // refetch of 50 messages plus the delivery UPDATE, every time, for every
      // chat. Reflect the write here so the marker describes what was served.
      for (const item of items) {
        if (inboxIds.includes(String(item.id))) item.deliveredAt = deliveredAt;
      }
      // An offline recipient has just pulled these messages. Notify every
      // affected sender immediately; otherwise a sender whose room socket is
      // healthy never polls and their tick remains stuck on "sent".
      const senderIds = [
        ...new Set(
          rows
            .filter((r) => inboxIds.includes(r.id) && r.sender_id && r.sender_id !== uid)
            .map((r) => r.sender_id),
        ),
      ];
      ctx.waitUntil(
        broadcastRoomEvent(env, convId, {
          type: "delivered",
          conversationId: convId,
          messageIds: inboxIds,
          senderIds,
          at: deliveredAt,
        }),
      );
      for (const senderId of senderIds) {
        ctx.waitUntil(pokeUserReceipt(env, senderId, convId, deliveredAt));
      }
    }
    // Group `readAt` is an all-members aggregate, so it is withheld whenever
    // any participant (including the requester) has receipts disabled. The
    // detailed member list still shows each opted-in member independently.
    const readRow = await one<{ r: string | null; unreadMembers: number; receipts: number }>(
      db,
      `SELECT MIN(m.last_read_at) AS r,
              SUM(CASE WHEN m.last_read_at IS NULL THEN 1 ELSE 0 END) AS unreadMembers,
              MIN(COALESCE(m.priv_read_receipts, 1)) AS receipts
       FROM members m
       WHERE m.conv_id = ? AND m.user_id != ?`,
      convId,
      uid,
    );
    const receiptsHidden =
      !readReceiptsOnForChat({ priv_read_receipts: conv.priv_read_receipts }) ||
      Number(readRow?.receipts ?? 1) === 0;
    const readAt =
      readRow && !receiptsHidden && Number(readRow.unreadMembers || 0) === 0 ? readRow.r : null;
    // Typing indicator: the OTHER members' freshest ping, if any. The client
    // treats it as typing while it is younger than ~6s.
    const typingRow = await one<{ user_id: string; at: string; kind: string | null }>(
      db,
      "SELECT user_id, at, kind FROM typing WHERE conv_id = ? AND user_id != ? ORDER BY at DESC LIMIT 1",
      convId,
      uid,
    );
    // r56 item 2: stale typing check — if the typing user already sent a message strictly after typingRow.at, it is stale
    const typingIsStale =
      !typingRow ||
      rows.some(
        (r) =>
          r.sender_id === typingRow.user_id && Date.parse(r.created_at) > Date.parse(typingRow.at),
      );
    const typingAt =
      !typingIsStale && typingRow && Date.now() - Date.parse(typingRow.at) < 6_000
        ? typingRow.at
        : null;
    // Owner round 42 (item 3): what the AI is making. Ungated by design — a
    // 25 s image gen outlives the 6 s typing lease, and the app binds the
    // kind to its own generating state, not the clock.
    const typingKind = !typingIsStale ? (typingRow?.kind ?? null) : null;
    // r77-10 (owner: "screenshot block on kori tobe opponent taw screenshot
    // nite parche - app reopen na kora porjonto privacy apply hoi na, shob
    // privacy tei same problem"): an open chat learns a privacy flip from the
    // room event, but a phone whose room socket is down never re-reads the
    // detail until reopen - the poll runs unconditionally every second, so it
    // now ALSO carries the same privacy truth convFrom computes (identical
    // NULL/profile defaults), and the marker seals it: a flip busts
    // `unchanged` and lands within a tick, socket or no socket.
    const readReceiptSettings = {
      readReceipts: readReceiptsOnForChat({ priv_read_receipts: conv.priv_read_receipts }),
    };
    let priv: Record<string, unknown> = { ...readReceiptSettings };
    if (conv.kind === "GROUP") {
      priv = { ...priv, privateGroup: Number(conv.private_group ?? 0) === 1 };
    } else {
      const privRows = await all<{
        user_id: string;
        priv_shot: number | null;
        priv_rec: number | null;
        priv_save: number | null;
        priv_allow_shot: number | null;
        priv_allow_rec: number | null;
        private_profile: number | null;
      }>(
        db,
        `SELECT m.user_id, m.priv_shot, m.priv_rec, m.priv_save, m.priv_allow_shot, m.priv_allow_rec, u.private_profile
           FROM members m JOIN users u ON u.id = m.user_id
          WHERE m.conv_id = ?`,
        convId,
      );
      const meRow = privRows.find((r) => r.user_id === uid) ?? null;
      const otherRow = privRows.find((r) => r.user_id !== uid) ?? null;
      const myPrivate = Number(meRow?.private_profile ?? 0) === 1;
      const peerPrivate = Number(otherRow?.private_profile ?? 0) === 1;
      priv = {
        ...priv,
        peerSave: otherRow ? Number(otherRow.priv_save ?? (peerPrivate ? 0 : 1)) === 1 : true,
        peerShotOk: otherRow
          ? Number(otherRow.priv_allow_shot ?? (peerPrivate ? 0 : 1)) === 1
          : true,
        peerRecOk: otherRow ? Number(otherRow.priv_allow_rec ?? 0) === 1 : true,
        meShot: Number(meRow?.priv_shot ?? 0) === 1,
        meRec: Number(meRow?.priv_rec ?? 0) === 1,
        meSave: Number(meRow?.priv_save ?? (myPrivate ? 0 : 1)) === 1,
        meAllowShot: Number(meRow?.priv_allow_shot ?? (myPrivate ? 0 : 1)) === 1,
        meAllowRec: Number(meRow?.priv_allow_rec ?? 0) === 1,
        peerPrivate,
      };
    }
    // Freshness marker: page contents (id/text/edited/delivery per row) +
    // read + typing + privacy (r77-10), so every field the client consumes
    // participates in the check - including repeat edits of the same row.
    const marker = hashSig(
      JSON.stringify([
        items.map((m) => [
          m.id,
          m.body,
          m.edited,
          m.deliveredAt,
          m.viewedAt,
          m.meta?.vanishExpiresAt ?? null,
        ]),
        readAt,
        typingAt,
        typingKind,
        priv,
      ]),
    );
    const clientMarker = url.searchParams.get("marker");
    if (clientMarker && clientMarker === marker) return json({ marker, unchanged: true });
    return json({
      items,
      readAt: readAt ?? null,
      typingAt,
      typingKind,
      marker,
      priv,
      // The next cursor back. `kp_rowid` stays here, deliberately NOT inside the
      // items: an internal rowid has no business in a message payload (the client
      // has no use for it, and it would advertise insertion order of every row).
      oldest: oldestRow
        ? { at: oldestRow.created_at, rowid: Number(oldestRow.kp_rowid || 0) }
        : null,
      hasMore,
    });
  }

  if (msgMatch && method === "POST") {
    const convId = msgMatch[1]!;
    // Owner round 33 (item 4): a send used to be eight D1 round trips in a
    // row (membership, member list, blocks, dedupe, insert, preview, unread
    // — plus the reply / upload lookups), and from Bangladesh every one of
    // them is a hop to the Singapore primary. The independent reads now
    // travel together and the writes land in one batch: four trip-times
    // instead of eight to twelve. The block check joins `blocks` against the
    // member rows directly (either direction, LIMIT 1), so it no longer
    // waits for the member ids. Nothing about the checks' precedence moved:
    // requireMember is the only one of the three that can refuse, and the
    // rest are decided in the same order as before once all three land.
    const [{ conv }, members, hit] = await Promise.all([
      requireMember(db, convId, uid),
      membersOf(db, convId),
      one(
        db,
        `SELECT b.owner_id FROM members m
           JOIN blocks b ON (b.owner_id = ? AND b.target_id = m.user_id)
                         OR (b.target_id = ? AND b.owner_id = m.user_id)
          WHERE m.conv_id = ? AND m.user_id != ?
          LIMIT 1`,
        uid,
        uid,
        convId,
        uid,
      ),
    ]);
    const aiMember =
      conv.kind === "SOLO" ? members.find((member) => member.user_id === AI_BOT_ID) : undefined;
    const isAiConversation = aiMember !== undefined;
    const aiReadReceiptEnabled =
      isAiConversation && readReceiptsOnForChat(conv) && readReceiptsOnForChat(aiMember);
    // Owner round 32 (item 38): the recipient of a message request writing
    // back IS the acceptance (no prompt tap needed). The opener's open chat
    // re-reads the detail (a conv frame without `msg`) and gains calls /
    // media / last seen.
    if (conv.kind === "SOLO" && conv.request_from && conv.request_from !== uid) {
      await run(db, "UPDATE conversations SET request_from = NULL WHERE id = ?", convId);
      const opener = conv.request_from;
      ctx.waitUntil(
        broadcastRoomEvent(env, `user:${opener}`, {
          type: "conv",
          conversationId: convId,
          at: nowIso(),
        }),
      );
    }
    // The official notification account is one-way (owner rule): nobody can
    // reply into it, in-app or via the API.
    if (conv.kind === "SOLO" && members.some((m) => m.user_id === OFFICIAL_BOT_ID))
      fail(403, "This account doesn't accept replies.", "NO_REPLIES");
    // Owner round 30: "Who can send me messages" = No one — an existing 1:1
    // chat stops accepting too (the two are contacts, so only this level bites).
    if (
      conv.kind === "SOLO" &&
      members.some(
        (m) =>
          m.user_id !== uid && privLevel(m.priv_messages, PRIVACY_DEFAULTS.messages) === "nobody",
      )
    )
      fail(403, "This user isn't accepting messages.", "MSG_PRIVACY");
    // Block check for the whole member list in ONE statement (either
    // direction) — read alongside the membership above, decided here.
    if (hit) fail(403, "You can't reach this player.", "BLOCKED");
    // Owner round 32 (item 18): hold Send → a time. The checks above (member,
    // request, one-way account, privacy, blocks) ran for the scheduling too;
    // the body itself is validated by the very same route when the cron
    // replays it, so nothing is trusted twice and nothing is trusted less.
    if (typeof body.sendAt === "string" && body.sendAt) {
      const when = scheduleTime(body.sendAt);
      if (!when) fail(400, "Pick a time within the next 30 days.", "BAD_SEND_AT");
      const { sendAt, ...payload } = body;
      // Validate length NOW, not after parking a body the send route must refuse.
      const scheduledBody = String(payload.body || "");
      if (scheduledBody.trim()) checkedMessageBody(scheduledBody);
      if (!String(payload.body || "").trim() && !payload.imageData && !payload.fileKey)
        fail(400, "Write a message.");
      const sid = id();
      const createdAt = nowIso();
      await run(
        db,
        "INSERT INTO scheduled_messages (id, conv_id, sender_id, body_json, send_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        sid,
        convId,
        uid,
        JSON.stringify(payload),
        when,
        createdAt,
      );
      return json(
        {
          scheduled: scheduledFrom({
            id: sid,
            conv_id: convId,
            sender_id: uid,
            body_json: JSON.stringify(payload),
            send_at: when,
            created_at: createdAt,
          }),
        },
        202,
      );
    }
    // E2EE (owner round 64): a sealed envelope (KP1. + base64) stretches past
    // the plaintext cap, so only envelopes get the wider headroom.
    const rawBody = String(body.body || "").trim();
    const text = checkedMessageBody(rawBody);
    // Whitelisted on purpose: SYSTEM and CALL bubbles are written by the server
    // only. Accepting an arbitrary client kind let anyone forge "Alice paid 500
    // coins" notices and fake call-log entries in someone else's chat.
    const requestedKind = String(body.kind || "TEXT").toUpperCase();
    const kind = ALLOWED_MESSAGE_KINDS.has(requestedKind) ? requestedKind : "TEXT";
    // Owner round 13: swipe-to-reply — replyTo must reference a message in
    // THIS conversation, else it is dropped (never trusted blind). Round 27:
    // ... and must not be an unsent row — a quote of a vanished message
    // would render an empty reply header. Looked up below, with the others.
    const rawReplyTo = String(body.replyTo || "").slice(0, 64);
    const imageData =
      typeof body.imageData === "string" && isSafeDataUrl(body.imageData) ? body.imageData : null;
    if (typeof body.imageData === "string" && body.imageData.startsWith("data:") && !imageData) {
      fail(400, "Unsupported image format.", "BAD_MEDIA");
    }
    const declaredKey =
      typeof body.fileKey === "string" && FILE_KEY_RE.test(body.fileKey) ? body.fileKey : null;
    // r76-18 (owner item 6): "gif hisabe jai ar download hoye na jai direct
    // server thekei jai" — a GIF sent by URL: the worker fetches it from the
    // allowlisted CDN, stores it in the bucket, and it rides the normal
    // fileKey path from there. No bytes ever touch the sender's phone.
    let fetchedKey: string | null = null;
    // r76-29 (owner: "gif ... preview ta slow keno?"): the CDN url the bytes
    // came from - stored in meta so the SENDER's own bubble can render from
    // its already-warm Coil cache instead of round-tripping the R2 copy.
    let fetchedSrc = "";
    if (kind === "FILE" && !declaredKey && !imageData && typeof body.fetchUrl === "string") {
      if (!env.MEDIA) fail(501, "File storage is not configured yet.");
      rateLimit(`gif:${uid}`, 30, 60);
      const gifUrl = safeGifUrl(body.fetchUrl);
      if (!gifUrl) fail(400, "Unsupported GIF source.", "BAD_GIF_URL");
      const gifRes = await fetch(gifUrl, { redirect: "follow" }).catch(() => null);
      if (!gifRes || !gifRes.ok) fail(502, "Could not fetch the GIF.", "GIF_FETCH");
      const gifType = (gifRes.headers.get("content-type") || "")
        .split(";")[0]!
        .trim()
        .toLowerCase();
      if (gifType !== "image/gif") fail(415, "That link is not a GIF.", "NOT_GIF");
      const gifBytes = await gifRes.arrayBuffer();
      if (gifBytes.byteLength === 0 || gifBytes.byteLength > 8_000_000)
        fail(413, "GIF too large.", "GIF_SIZE");
      fetchedKey = `gif/${uid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.gif`;
      fetchedSrc = gifUrl;
      await env.MEDIA.put(fetchedKey, gifBytes, { httpMetadata: { contentType: "image/gif" } });
    }
    const fileKey = declaredKey ?? fetchedKey;
    if (imageData && imageData.length > 450_000)
      fail(400, "Photo too large — pick a smaller image.");
    if (kind === "STICKER" && !text) fail(400, "Pick a sticker.");
    if (kind === "STICKER" && text.length > 16) fail(400, "Bad sticker.");
    if (!text && !imageData && !fileKey) fail(400, "Write a message.");
    const created = nowIso();
    const clientId =
      typeof body.clientId === "string" && body.clientId.trim()
        ? body.clientId.trim().slice(0, 64)
        : null;
    // Owner round 33 (item 4): the lookups a send may need are independent
    // of each other, so they go out together (one trip-time, not three):
    // the reply target; the idempotency probe — a retried POST (timeout
    // after the row already landed, Outbox flush after a kill) used to
    // insert a SECOND row carrying the same clientId, and the app keys its
    // list items by clientId, so that duplicate crashed the chat on open
    // ("Key was already used"); it is an exact indexed lookup (client_id
    // column) because the earlier meta_json LIKE probe blew up on real
    // conversations ("LIKE or GLOB pattern too complex" — every send in a
    // busy chat a 500); and, owner round 32 (item 17), the ownership of an
    // uploaded key — a key that belongs to someone else's view-once message
    // is not forwardable: the recipient gets one opening, not a reference
    // they can re-post into another chat (one indexed seek on
    // idx_messages_media, only on uploads).
    const [replyTarget, dup, refs] = await Promise.all([
      rawReplyTo
        ? one<{ id: string }>(
            db,
            "SELECT id FROM messages WHERE id = ? AND conv_id = ? AND kind != 'DELETED' LIMIT 1",
            rawReplyTo,
            convId,
          )
        : null,
      clientId
        ? one<MsgRow>(
            db,
            "SELECT * FROM messages WHERE conv_id = ? AND sender_id = ? AND client_id = ? LIMIT 1",
            convId,
            uid,
            clientId,
          )
        : null,
      fileKey
        ? all<{ sender_id: string; meta_json: string | null }>(
            db,
            "SELECT sender_id, meta_json FROM messages WHERE media = ? LIMIT 8",
            fileKey,
          )
        : [],
    ]);
    if (dup) return json({ message: msgFrom(dup), duplicate: true }, 200);
    const replyTo: string | null = replyTarget ? rawReplyTo : null;
    const foreignOnce = refs.some(
      (r) =>
        r.sender_id !== uid && parseJson<{ viewOnce?: unknown }>(r.meta_json, {}).viewOnce === true,
    );
    if (foreignOnce) fail(403, "This was sent as view once.", "VIEW_ONCE");
    const mid = id();
    const incomingMeta = (body.meta as Record<string, unknown> | undefined) ?? {};
    const silent = kind === "TEXT" && incomingMeta.silent === true;
    const dims = imageDims(kind, imageData ?? fileKey, incomingMeta);
    // v163: the poster the sender measured off the clip (see the media rules).
    // Opaque key, shape-checked, never trusted as a URL.
    const thumbKey = thumbKeyOf(kind, imageData ?? fileKey, incomingMeta);
    // Owner round 31 (item 29): photos sent together share ONE album id, so
    // every device folds them into a single grouped bubble. Each photo stays
    // its own row (unsend / forward / react per photo keep working); the id
    // is opaque client text, pinned to the `alb_` shape and a short length.
    const album = albumId(kind, imageData ?? fileKey, String(body.fileType || ""), incomingMeta);
    // Owner round 32 (item 17): a view-once photo / video. It never joins an
    // album (one tap = one opening). E3f: it PUBLISHES its dimensions — the
    // bubble blurs the pixels past recognition, so two numbers leak nothing,
    // and stripping them laid every server copy of the row out at the fake
    // placeholder box until the thumb decoded (~1 s of wrong ratio after send).
    const viewOnce = viewOnceFlag(
      kind,
      imageData ?? fileKey,
      String(body.fileType || ""),
      incomingMeta,
    );
    const metaObj: Record<string, unknown> = {
      ...(kind === "FILE" && fileKey
        ? {
            name: String(body.fileName || "file").slice(0, 120),
            type: String(body.fileType || "application/octet-stream").slice(0, 100),
            size: Number(body.fileSize || 0),
            voice: incomingMeta.voice === true,
            seconds: Math.max(0, Math.min(600, Number(incomingMeta.seconds || 0))),
            // Owner round 31 (item 16): picked through "Document" — render as
            // a file row even when the bytes are a photo / video / audio.
            ...(incomingMeta.document === true ? { document: true } : {}),
            // Owner round 31 (item 27): the recorder's waveform (bars 0..100)
            // is stored with a voice note so every device draws the same wave.
            ...voiceWaveform(incomingMeta),
          }
        : {}),
      ...(Object.keys(dims).length ? dims : {}),
      ...(fetchedSrc ? { src: fetchedSrc } : {}),
      ...(album && !viewOnce ? { album } : {}),
      ...(viewOnce ? { viewOnce: true } : {}),
      ...(kind === "TEXT" && incomingMeta.silent === true ? { silent: true } : {}),
      ...(kind === "TEXT" && incomingMeta.magic === true ? { magic: true } : {}),
      ...(kind === "TEXT" && incomingMeta.vanish === true ? { vanish: true } : {}),
      ...(await statusQuote(db, kind, incomingMeta)),
    };
    const mentionedUserIds =
      conv.kind === "GROUP" && kind === "TEXT" && !text.startsWith(E2EE_PREFIX)
        ? members
            .filter(
              (member) =>
                member.user_id !== uid &&
                !!member.username &&
                mentionsUsername(text, member.username),
            )
            .map((member) => member.user_id)
        : [];
    if (mentionedUserIds.length) metaObj.mentions = mentionedUserIds;
    if (clientId) metaObj.clientId = clientId;
    const meta = Object.keys(metaObj).length ? JSON.stringify(metaObj) : null;
    // Owner round 32 (item 35): the preview is derived from the stored shape
    // (previewOf, the same function the delete path uses), so a photo sent as
    // an upload reads "Photo" in the chat list AND in the push — it used to be
    // the upload's file name ("photo.jpg") because this branch only knew the
    // inline-data path.
    const storedKind = imageData ? "IMAGE" : fileKey ? "FILE" : kind;
    // r67-2: the sealed 1:1 body, if this row is one (previewOf already knows).
    const sealedBody = text.startsWith(E2EE_PREFIX) ? text : null;
    const preview = previewOf({
      id: mid,
      conv_id: convId,
      sender_id: uid,
      kind: storedKind,
      body: text,
      media: imageData ?? fileKey ?? null,
      meta_json: meta,
      created_at: created,
    });
    // Owner round 33 (item 4): ONE batch for everything the send writes —
    // the row, the upload's binding, the chat preview and the unread bumps
    // — instead of one awaited statement each.
    //   - The INSERT carries its own dedupe guard: two identical POSTs racing
    //     past the probe above (idx_messages_dedupe is a plain index, so
    //     nothing else refuses the second row) let exactly one land; the
    //     preview / unread statements are conditional on that row, so the
    //     loser moves nothing and answers with the winner's row (below).
    //   - Bind the uploaded object to this conversation so GET /api/files/:key
    //     can authorize every other member. Without this the authz check
    //     would reject the recipient, who is not the uploader.
    //   - A new message has to un-hide the conversation for everyone, but it
    //     must not erase the other members' delete watermarks: those are
    //     what keep the history they deleted away when the chat reappears.
    //     Only the sender's own entry is cleared — they just wrote into it,
    //     so it is obviously visible again.
    //   - One statement bumps unread for every other member (the per-member
    //     UPDATE loop was one D1 round trip per recipient on every send).
    const written = (await db.batch([
      db
        .prepare(
          `INSERT INTO messages (id, conv_id, sender_id, sender_realm, kind, body, media, meta_json, created_at, client_id, reply_to, delivered_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
            WHERE NOT EXISTS (SELECT 1 FROM messages WHERE conv_id = ? AND sender_id = ? AND client_id = ?)`,
        )
        .bind(
          mid,
          convId,
          uid,
          // §13.14: the sender's realm travels WITH the message. Read here from
          // the sender's own row — a client cannot stamp a realm on its message.
          realmOf(me),
          storedKind,
          text,
          imageData ?? fileKey ?? null,
          meta,
          created,
          clientId,
          replyTo,
          isAiConversation ? created : null,
          convId,
          uid,
          clientId,
        ),
      ...(fileKey
        ? [
            db
              .prepare(
                "UPDATE files SET conv_id = ? WHERE key = ? AND owner_id = ? AND conv_id IS NULL",
              )
              .bind(convId, fileKey, uid),
          ]
        : []),
      // v163 (owner's thumbnail rule): a clip travels with a poster JPEG
      // (meta.thumbKey). It is bound to this conversation in the same batch as
      // the clip itself — without this the OTHER side is refused with 403 when
      // it fetches the poster (the object is the sender's, and no message row
      // carries it as its media), i.e. the bubble would fall back to the very
      // blank tile the poster exists to replace.
      ...(thumbKey
        ? [
            db
              .prepare(
                "UPDATE files SET conv_id = ? WHERE key = ? AND owner_id = ? AND conv_id IS NULL",
              )
              .bind(convId, thumbKey, uid),
          ]
        : []),
      db
        .prepare(
          `UPDATE conversations
              SET last_message = ?, last_message_at = ?, hidden_json = json_remove(hidden_json, ?)
            WHERE id = ? AND EXISTS (SELECT 1 FROM messages WHERE id = ?)`,
        )
        .bind(preview.slice(0, 120), created, `$."${uid}"`, convId, mid),
      db
        .prepare(
          "UPDATE members SET unread = unread + 1 WHERE conv_id = ? AND user_id != ? AND EXISTS (SELECT 1 FROM messages WHERE id = ?)",
        )
        .bind(convId, uid, mid),
      ...(isAiConversation
        ? [
            db
              .prepare(
                `UPDATE members
                    SET last_read_at = CASE WHEN ? = 1 THEN ? ELSE last_read_at END,
                        unread = 0
                  WHERE conv_id = ? AND user_id = ?
                    AND EXISTS (SELECT 1 FROM messages WHERE id = ?)`,
              )
              .bind(aiReadReceiptEnabled ? 1 : 0, created, convId, AI_BOT_ID, mid),
          ]
        : []),
      // r56 item 2: clear typing on message send so recipients never see fake typing after send
      db.prepare("DELETE FROM typing WHERE conv_id = ? AND user_id = ?").bind(convId, uid),
    ])) as { meta?: { changes?: number } }[];
    if ((written[0]?.meta?.changes ?? 1) === 0) {
      // The race lost to a twin (never a second row, never a 500): hand back
      // the row that did land, marked as the duplicate it is.
      const winner = clientId
        ? await one<MsgRow>(
            db,
            "SELECT * FROM messages WHERE conv_id = ? AND sender_id = ? AND client_id = ? LIMIT 1",
            convId,
            uid,
            clientId,
          )
        : null;
      if (!winner) throw new Error("message insert landed nowhere");
      return json({ message: msgFrom(winner), duplicate: true }, 200);
    }
    // The response row is exactly what we just wrote (a fresh insert has no
    // delivered_at), so re-SELECTing it cost one more round trip per send.
    const message = msgFrom({
      id: mid,
      conv_id: convId,
      sender_id: uid,
      kind: storedKind,
      body: text,
      media: imageData ?? fileKey ?? null,
      meta_json: meta,
      created_at: created,
      delivered_at: isAiConversation ? created : null,
      reply_to: replyTo,
      // §13.14: the frame and the response both hand the sender's realm to a
      // client that has not loaded the member snapshot yet. Read from the
      // sender's own row — the stored column is written from the same value.
      sender_realm: realmOf(me),
    } as MsgRow);
    // Realtime: anyone with this chat open hears about the message the
    // instant it lands; everyone else's chat list gets a light poke. FCM
    // (below) still wakes fully backgrounded apps — WS is the foreground path.
    ctx.waitUntil(
      broadcastRoomEvent(env, convId, {
        type: "message",
        conversationId: convId,
        message,
        // §13.14: the frame names the sender both by immutable id (in the
        // message) and by realm, so a client that has not loaded the member
        // snapshot yet still badges the right way.
        senderRealm: realmOf(me),
      }),
    );
    if (isAiConversation) {
      ctx.waitUntil(
        broadcastRoomEvent(env, convId, {
          type: "delivered",
          conversationId: convId,
          messageIds: [mid],
          senderIds: [uid],
          at: created,
        }),
      );
    }
    if (aiReadReceiptEnabled) {
      ctx.waitUntil(
        broadcastRoomEvent(env, convId, {
          type: "read",
          conversationId: convId,
          userId: AI_BOT_ID,
          at: created,
        }),
      );
    }
    // r56 item 2: clear typing realtime frame on send
    ctx.waitUntil(
      broadcastRoomEvent(env, convId, {
        type: "typing",
        conversationId: convId,
        userId: uid,
        at: "",
        kind: null,
      }),
    );
    // Owner round 32 (item 35): a photo's push names where the picture lives
    // (the same authorized path the chat itself loads, fetched with the
    // recipient's session), so the recipient's card can carry the thumbnail.
    // Documents that happen to be images stay file rows: no picture.
    // Owner round 32 (item 17): a view-once photo shows nothing before its
    // one opening — the push card gets no picture either.
    const pictureUrl =
      message.hasImage && !message.viewOnce
        ? message.fileKey
          ? `/api/files/${message.fileKey}`
          : message.mediaUrl
        : undefined;
    // Push: every other member gets a high-priority message. Sealed bodies and
    // photos must be handled by the receiving app (local decrypt / authorized
    // thumbnail fetch), so those pushes are data-only even when no socket is
    // open. Plain previews and view-once labels may use the safe system fallback.
    for (const memberId of members) {
      if (memberId.user_id === uid) continue;
      ctx.waitUntil(
        (async () => {
          const live = await pokeUserConversation(
            env,
            memberId.user_id,
            convId,
            created,
            uid,
            silent,
          );
          // Owner round 31 (item 26): a chat this member HID is silent — no
          // push at all (not even the tray-card fallback for a dead process).
          // The list poke above still lands so the hidden screen stays current.
          if (Number(memberId.hidden ?? 0) === 1) return;
          const mentioned = mentionedUserIds.includes(memberId.user_id);
          await pushMessageToMember(memberId, live, mentioned, silent);
        })(),
      );
    }
    // Hoisted below so the poke + the push stay one fire-and-forget unit.
    async function pushMessageToMember(
      memberId: (typeof members)[number],
      live: number,
      mentioned = false,
      silent = false,
    ) {
      // E2EE and photo messages must be data-only: if a system notification
      // payload is present while the app is backgrounded, Play services draws
      // it without calling onMessageReceived, so the phone cannot decrypt the
      // text or fetch the authorized picture. The high-priority data handler
      // does both locally, then posts the rich card with Reply / Like / Read.
      // Plain messages and view-once labels keep the safe idle fallback because
      // they need no hidden content or media to be rendered on-device.
      // ("from" is a reserved FCM key — hence fromName.)
      // `muted`: the recipient's per-conversation mute. The push still goes
      // out (the badge/list must update) but the client routes it to a
      // silent channel — previously nobody checked the flag, so a muted
      // chat still rang with a full heads-up.
      // `mid`: the message id, so the client's notification card carries a
      // stable, recomputable id. The Reply/Like/Mark-as-read actions cancel
      // THAT exact card; the old random high bits made nm.cancel() miss the
      // card ~127/128 of the time.
      //
      // MUST be awaited (it was a bare `pushToUser(...).then(...)` dangling
      // promise before). The outer ctx.waitUntil() only tracks the promise it
      // is handed — an un-awaited promise created inside an async function is
      // NOT part of it, so the runtime could (and did, in live tests) end the
      // worker's work before the FCM fetch promise settled. Consequences, all
      // invisible from the server side:
      //   - the FCM v1 send was fired but its RESPONSE was often never read,
      //   - fcm_error telemetry never appeared in wrangler tail even when the
      //     send failed (dead/INVALID_ARGUMENT tokens logged nothing),
      //   - UNREGISTERED-token pruning in pushToUser() could be skipped,
      //     leaving dead device rows forever,
      //   - the delivered_at write in the .then() never ran for the push path.
      // From the phone this reads exactly as "background e message push ashe
      // na": FCM accepts and 200s what the worker fires, so nothing looks
      // wrong server-side, but the sends themselves were racing teardown.
      // r86-4 (owner r86 #4: delivered tick "aro fast possible hole kore
      // daw"): the stamp no longer sits behind FCM's roundtrip. A recipient
      // with any registered device gets the tray card in essentially every
      // case, so the tick flips the moment the send loop reaches them; FCM's
      // own acceptance only backstops a recipient with no device row at all.
      const stampDelivered = async () => {
        const at = nowIso();
        const changed = await run(
          db,
          "UPDATE messages SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL",
          at,
          mid,
        );
        if (changed > 0) {
          ctx.waitUntil(
            broadcastRoomEvent(env, convId, {
              type: "delivered",
              conversationId: convId,
              messageIds: [mid],
              senderIds: [uid],
              at,
            }),
          );
          ctx.waitUntil(pokeUserReceipt(env, uid, convId, at));
        }
      };
      // r86-4: the device flag rode the membersOf read (a correlated EXISTS
      // on idx_devices_user) - ZERO extra D1 round trips on the send path
      // (the send-cost pins count every trip).
      const hasDevice = live > 0 || (memberId.has_device ?? 0) > 0;
      let stamped = false;
      if (hasDevice) {
        await stampDelivered();
        stamped = true;
      }
      // /silent has already updated the message, unread count, list poke and
      // live room above. A live device counts as delivered, but no shade card,
      // Web Push, heads-up or app sound is produced.
      if (silent) return;
      const needsDeviceRendering = (!!sealedBody && !message.viewOnce) || !!pictureUrl;
      const fallbackNote = needsDeviceRendering
        ? undefined
        : recipientAlert(
            memberId,
            preview,
            mentioned ? `${me.display_name} mentioned you` : me.display_name,
            live,
          );
      // Numeric launcher badges are driven by notifications on Android. Carry
      // the authoritative post-increment unread-message total so both our app
      // handler and a Play-services fallback can set the same count.
      const unreadTotalRow =
        (memberId.has_device ?? 0) > 0
          ? await one<{ unread_total: number }>(
              db,
              "SELECT COALESCE(SUM(unread), 0) AS unread_total FROM members WHERE user_id = ?",
              memberId.user_id,
            )
          : null;
      const unreadTotal = Math.max(0, Number(unreadTotalRow?.unread_total ?? 0));
      const pushed = await pushToUser(
        env,
        db,
        memberId.user_id,
        {
          type: "message",
          convoId: convId,
          mid,
          kind: conv.kind,
          fromName: me.display_name,
          // §13.14: the origin rides the push because the CARD is drawn from
          // this payload — and it is read from the sender's own row here, so a
          // client cannot put a realm of its choosing on another account.
          kp_from_realm: realmOf(me),
          kp_from_username: me.username,
          // Android resolves the sender's photo through the recipient-authenticated
          // avatar endpoint, which enforces private-avatar and block rules. Never put
          // a raw avatar blob in the FCM payload.
          fromId: uid,
          body: preview.slice(0, 120),
          ...(unreadTotalRow ? { unreadTotal: String(unreadTotal) } : {}),
          kp_chat: convId,
          // r69: the MESSAGE half silences a message card — a chat muted for
          // calls only keeps its message tone (owner: "jeta korbe otay mute
          // hobe"). `members.muted` stays the OR of both for icons/lists.
          muted: memberId.muted_msg === 1 && !mentioned ? "1" : "0",
          ...(mentioned ? { mention: "1" } : {}),
          ...(pictureUrl ? { kp_media: pictureUrl } : {}),
          // r67-2 (owner: "massage phone a asha matroi decrypt hoye jabe"): a
          // sealed 1:1 body is opaque to the server, so the phone must open it
          // the moment the push lands. kp_e2ee says "this is sealed — open it,
          // don't print it", and kp_env carries the envelope itself when it
          // fits the FCM data budget (a data message is capped at 4 KB); a
          // longer message skips kp_env and the app fetches its own row, which
          // is what keeps this from ever truncating ciphertext.
          // r72-20 (owner item 20: "notification ei text show hoye jacche"): a
          // VIEW-ONCE row is never handed to the card — no envelope, no e2ee
          // marker — because the phone printed what it opened. Its label
          // ("Message · View once" / "Photo · View once") is the whole card, and
          // kp_once says so explicitly for a client that reads the marker.
          ...(sealedBody && !message.viewOnce ? { kp_e2ee: "1" } : {}),
          ...(sealedBody && !message.viewOnce && sealedBody.length <= E2EE_PUSH_ENV_MAX
            ? { kp_env: sealedBody }
            : {}),
          ...(message.viewOnce ? { kp_once: "1" } : {}),
        },
        fallbackNote,
      );
      // Slice H web doorbell: browsers with NO live socket normally need the
      // push, since an open tab already got the WS frame. A group mention is
      // the exception: even a muted chat must alert its target, and a connected
      // background tab may not be visible to its reader. The payload stays
      // generic (never a preview or name); silent/hidden chats remain withheld.
      if (live <= 0 || mentioned) {
        await webPushToUser(
          env,
          db,
          memberId.user_id,
          "kp.msg",
          WEB_PUSH_TTL_MESSAGE_S,
          memberId.muted_msg === 1 && !mentioned,
          mentioned,
        );
      }
      // N4 -> r84-4 (owner r84 #4: "massage delivered double tick er system a
      // problem ache opponent all open na korle double tick hoi na mane user
      // background a notification peleo delivered dekhai na"): for the owner
      // the tray card IS the delivery signal - a backgrounded phone that got
      // the notification has the message. FCM accepting the push for any of
      // the recipient's devices now stamps the row delivered the same moment
      // the live-socket path does, and the sender is told at once (room
      // "delivered" frame + list poke), so the tick flips without the
      // recipient ever opening the app.
      if ((live > 0 || pushed) && !stamped) await stampDelivered();
    }
    // KuchuPuchu AI answers in its chat (owner feature): the reply generates
    // in the background so the send itself stays instant.
    // Owner round 42 (item 3): the send also classifies image-vs-text with
    // the reply's own predicates, so the app shows the image-creating
    // animation instead of typing dots. The kind rides the typing row
    // (polls + reopen healing) and the response, for whoever reads it.
    let aiKind: string | undefined;
    if (isAiConversation) {
      aiKind = await classifyAiKind(
        db,
        convId,
        uid,
        mid,
        storedKind,
        text,
        imageData ?? fileKey ?? null,
        meta,
      );
      await run(
        db,
        `INSERT INTO typing (conv_id, user_id, at, kind) VALUES (?, ?, ?, ?)
         ON CONFLICT (conv_id, user_id) DO UPDATE SET at = excluded.at, kind = excluded.kind`,
        convId,
        AI_BOT_ID,
        nowIso(),
        aiKind,
      );
      ctx.waitUntil(sendAiReply(env, db, ctx, convId, uid));
    }
    return json({ message, ...(aiKind ? { aiKind } : {}) }, 201);
  }

  // Owner round 32 (item 18): the caller's own pending "send later" rows of
  // one chat — the composer lists them under a clock chip; nobody else's.
  const scheduledListMatch = path.match(/^\/api\/conversations\/([^/]+)\/scheduled$/);
  if (scheduledListMatch && method === "GET") {
    const convId = scheduledListMatch[1]!;
    await requireMember(db, convId, uid);
    const rows = await all<ScheduledRow>(
      db,
      "SELECT * FROM scheduled_messages WHERE sender_id = ? AND conv_id = ? AND status = 'PENDING' ORDER BY send_at ASC LIMIT 50",
      uid,
      convId,
    );
    return json({ items: rows.map(scheduledFrom) });
  }
  const scheduledMatch = path.match(/^\/api\/scheduled\/([^/]+)$/);
  if (scheduledMatch && method === "DELETE") {
    const row = await one<ScheduledRow>(
      db,
      "SELECT * FROM scheduled_messages WHERE id = ? AND sender_id = ?",
      scheduledMatch[1]!,
      uid,
    );
    if (!row) fail(404, "Not found.");
    // Only a row nobody has claimed yet can be cancelled — a SENDING row is
    // already on its way through the send path.
    const gone = await run(
      db,
      "DELETE FROM scheduled_messages WHERE id = ? AND status = 'PENDING'",
      row.id,
    );
    if (!gone) fail(409, "Already sent.", "ALREADY_SENT");
    // An upload parked for later has no message row yet; if nothing else
    // references it the object goes with the cancellation.
    const key = String(parseJson<{ fileKey?: unknown }>(row.body_json, {}).fileKey || "");
    if (key) await collectOrphanedMedia(env, db, [key]);
    return json({ ok: true });
  }

  const msgDeleteMatch = path.match(/^\/api\/messages\/([^/]+)$/);
  if (msgDeleteMatch && method === "PATCH") {
    // Edit: sender only, text only, within one minute of sending.
    const msg = await one<MsgRow>(
      db,
      "SELECT *, rowid AS rowid FROM messages WHERE id = ?",
      msgDeleteMatch[1]!,
    );
    if (!msg) fail(404, "Message not found.");
    if (msg.sender_id !== uid) fail(403, "You can only edit your own messages.");
    if (msg.kind !== "TEXT") fail(400, "Only text messages can be edited.");
    if (Date.now() - Date.parse(msg.created_at) > 60_000)
      fail(400, "You can no longer edit this message.");
    // E2EE (owner round 64): an edited sealed message is re-sealed on the
    // phone and comes back as an envelope — same headroom as the send path.
    const rawEdit = String(body.body ?? "");
    const text = checkedMessageBody(rawEdit);
    if (!text.trim()) fail(400, "Message can't be empty.");
    const meta = parseJson<Record<string, unknown>>(msg.meta_json, {});
    meta.edited = true;
    await run(
      db,
      "UPDATE messages SET body = ?, meta_json = ? WHERE id = ?",
      text,
      JSON.stringify(meta),
      msg.id,
    );
    const fresh = (await one<MsgRow>(
      db,
      "SELECT *, rowid AS rowid FROM messages WHERE id = ?",
      msg.id,
    ))!;
    // An edit used to rewrite only the message row: the chat list kept showing
    // the pre-edit text forever (its preview is a denormalised column), and the
    // other side's open chat only caught up on its next poll.
    await syncPreviewAfterEdit(db, msg, text);
    ctx.waitUntil(afterMessageChanged(env, db, msg.conv_id, msgFrom(fresh)));
    return json({ message: msgFrom(fresh) });
  }
  if (msgDeleteMatch && method === "DELETE") {
    const row = await one<MsgRow>(
      db,
      "SELECT *, rowid AS rowid FROM messages WHERE id = ?",
      msgDeleteMatch[1]!,
    );
    if (!row) fail(404, "Message not found.");
    if (row.sender_id !== uid) {
      // r68-8 (owner: "1:1 chat a user tar massage delete korte geleo ei popup
      // abar opponent er massage delete korte geleo ei popup mane se opponent
      // er massage o delete korte parbe everyone"). In a PERSONAL chat either
      // side may delete either message for everyone — the same popup serves
      // both cases, so the server has to allow the other half too. Groups keep
      // the old rule (your own messages only; the tombstone in a group chat
      // would be a moderator-free delete of someone else's words), and the two
      // bot accounts stay out of it: their transcripts are the product.
      const { conv: delConv } = await requireMember(db, row.conv_id, uid);
      const botPresent =
        delConv.kind !== "SOLO" ||
        (await one<{ id: string }>(
          db,
          "SELECT user_id AS id FROM members WHERE conv_id = ? AND user_id IN (?, ?) LIMIT 1",
          row.conv_id,
          AI_BOT_ID,
          OFFICIAL_BOT_ID,
        )) !== null;
      if (botPresent) fail(403, "You can only delete your own messages.");
    }
    // v163 (owner): delete-for-everyone is PERMANENT now. The soft tombstone
    // stayed in D1 forever (body/media/meta blanked, kind='DELETED'), which is
    // exactly the row the owner asked to be rid of — and it kept the media key
    // alive in the files table. The row goes, the object goes, and the app
    // still gets its dust: the broadcast below carries the same shape the old
    // UPDATE used to produce, built from the row we just read.
    const tombstone = {
      ...row,
      kind: "DELETED",
      body: null,
      media: null,
      meta_json: null,
    } as MsgRow;
    await run(db, "DELETE FROM messages WHERE id = ?", row.id);
    await syncPreviewAfterDelete(db, row);
    // Round 27: the object behind an unsent photo/video/file goes with it
    // (unless another row still references the key).
    if (row.media) ctx.waitUntil(collectOrphanedMedia(env, db, [row.media]).then(() => undefined));
    // Reuse the frame the client already knows how to paint: a "message" event
    // carrying the tombstone replaces the bubble by id (see ChatScreen's fast
    // paint), so a deleted message disappears on the other devices without a new
    // event type to teach the app about.
    ctx.waitUntil(afterMessageChanged(env, db, row.conv_id, msgFrom(tombstone)));
    return json({ ok: true });
  }

  /* ---------- files (R2) ---------- */

  if (path === "/api/files" && method === "POST") {
    if (!env.MEDIA) fail(501, "File storage is not configured yet.");
    rateLimit(`upload:${uid}`, 120, 60);
    // Size is measured from the bytes we actually received. Reading the
    // client-supplied content-length header let an uploader claim 10 bytes and
    // stream 3 MB straight into the bucket.
    const data = await request.arrayBuffer();
    if (data.byteLength === 0) fail(400, "File is empty.");
    const type = safeMediaType(url.searchParams.get("type"));
    // v163: the single-request route is the SMALL path (voice notes, pictures
    // already inside the app's own caps). Anything bigger — up to the owner's
    // 100 MB image / 2 GB video / 5 GB document ceilings — arrives through the
    // multipart route below, one chunk per request.
    if (data.byteLength > SINGLE_UPLOAD_MAX_BYTES) {
      fail(413, "Use the chunked upload for files this large.", "USE_MULTIPART");
    }
    const singleLimit = mediaLimitFor(type, url.searchParams.get("name") || "file");
    if (data.byteLength > singleLimit) fail(413, "File too large.", "TOO_LARGE");
    const ext =
      (url.searchParams.get("name") || "file")
        .split(".")
        .pop()
        ?.toLowerCase()
        .replace(/[^a-z0-9]/g, "")
        .slice(0, 10) || "bin";
    const key = `f/${id()}.${ext}`;
    await env.MEDIA.put(key, data, { httpMetadata: { contentType: type } });
    await run(
      db,
      "INSERT OR REPLACE INTO files (key, owner_id, conv_id, created_at) VALUES (?, ?, NULL, ?)",
      key,
      uid,
      nowIso(),
    );
    return json({ fileKey: key, size: data.byteLength }, 201);
  }

  /* ---------- multipart uploads (the owner's large-file rules) ----------
   * One request cannot carry 2 GB, and a Worker cannot buffer it either, so a
   * big send is split by the CLIENT: start -> N part requests -> complete.
   * R2 keeps the parts; the `uploads` row keeps the session (upload id + the
   * parts' etags) between requests. Every part request streams `request.body`
   * straight into R2 — nothing is ever held whole.
   */

  if (path === "/api/files/mpu/start" && method === "POST") {
    if (!env.MEDIA) fail(501, "File storage is not configured yet.");
    rateLimit(`upload:${uid}`, 120, 60);
    const name = String((body as { name?: unknown }).name || "file");
    const type = safeMediaType(String((body as { type?: unknown }).type || ""));
    const size = Number((body as { size?: unknown }).size || 0);
    if (!Number.isFinite(size) || size <= 0) fail(400, "File is empty.");
    const limit = mediaLimitFor(type, name);
    if (size > limit) {
      fail(413, `${describeLimit(limit)} is the most this kind of file can be.`, "TOO_LARGE");
    }
    const ext =
      name
        .split(".")
        .pop()
        ?.toLowerCase()
        .replace(/[^a-z0-9]/g, "")
        .slice(0, 10) || "bin";
    const key = `f/${id()}.${ext}`;
    const started = await mpu(env).createMultipartUpload(key, {
      httpMetadata: { contentType: type },
    });
    const uploadId = id();
    await run(
      db,
      "INSERT INTO uploads (id, owner_id, key, upload_id, size, type, name, parts_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      uploadId,
      uid,
      key,
      started.uploadId,
      size,
      type,
      name,
      "[]",
      nowIso(),
    );
    return json({ uploadId, partSize: UPLOAD_PART_BYTES, key }, 201);
  }

  if (path === "/api/files/mpu/part" && (method === "PUT" || method === "POST")) {
    if (!env.MEDIA) fail(501, "File storage is not configured yet.");
    const uploadId = url.searchParams.get("uploadId") || "";
    const n = Number(url.searchParams.get("n") || 0);
    if (!uploadId || !Number.isInteger(n) || n < 1 || n > 10_000) fail(400, "Bad part.");
    const up = await one<{
      owner_id: string;
      key: string;
      upload_id: string;
      parts_json: string | null;
    }>(db, "SELECT owner_id, key, upload_id, parts_json FROM uploads WHERE id = ?", uploadId);
    if (!up) fail(404, "That upload is not open.");
    if (up.owner_id !== uid) fail(403, "Not your upload.");
    if (n > 1 && !url.searchParams.get("uploadId")) fail(400, "Bad part.");
    if (!request.body) fail(400, "Empty part.");
    // Streams straight through — a 8 MB part never becomes a 8 MB array here.
    const part = await mpu(env)
      .resumeMultipartUpload(up.key, up.upload_id)
      .uploadPart(n, request.body);
    const parts = parseJson<{ n: number; etag: string }[]>(up.parts_json, []);
    const kept = parts.filter((p) => p.n !== part.partNumber);
    kept.push({ n: part.partNumber, etag: part.etag });
    kept.sort((a, b) => a.n - b.n);
    await run(db, "UPDATE uploads SET parts_json = ? WHERE id = ?", JSON.stringify(kept), uploadId);
    return json({ ok: true, n: part.partNumber, etag: part.etag, parts: kept.length });
  }

  if (path === "/api/files/mpu/complete" && method === "POST") {
    if (!env.MEDIA) fail(501, "File storage is not configured yet.");
    const uploadId = String((body as { uploadId?: unknown }).uploadId || "");
    const up = await one<{
      owner_id: string;
      key: string;
      upload_id: string;
      size: number;
      type: string | null;
      parts_json: string | null;
    }>(
      db,
      "SELECT owner_id, key, upload_id, size, type, parts_json FROM uploads WHERE id = ?",
      uploadId,
    );
    if (!up) fail(404, "That upload is not open.");
    if (up.owner_id !== uid) fail(403, "Not your upload.");
    const parts = parseJson<{ n: number; etag: string }[]>(up.parts_json, []);
    if (!parts.length) fail(400, "No parts arrived.");
    const done = await mpu(env)
      .resumeMultipartUpload(up.key, up.upload_id)
      .complete(parts.map((p) => ({ partNumber: p.n, etag: p.etag })));
    await run(db, "DELETE FROM uploads WHERE id = ?", uploadId);
    await run(
      db,
      "INSERT OR REPLACE INTO files (key, owner_id, conv_id, created_at) VALUES (?, ?, NULL, ?)",
      up.key,
      uid,
      nowIso(),
    );
    return json({ fileKey: up.key, size: done.size ?? up.size }, 201);
  }

  if (path === "/api/files/mpu/abort" && method === "POST") {
    const uploadId = String((body as { uploadId?: unknown }).uploadId || "");
    const up = await one<{ owner_id: string; key: string; upload_id: string }>(
      db,
      "SELECT owner_id, key, upload_id FROM uploads WHERE id = ?",
      uploadId,
    );
    if (up && up.owner_id === uid && env.MEDIA) {
      await mpu(env)
        .resumeMultipartUpload(up.key, up.upload_id)
        .abort()
        .catch(() => undefined);
    }
    await run(db, "DELETE FROM uploads WHERE id = ?", uploadId);
    return json({ ok: true });
  }

  const fileGetMatch = path.match(/^\/api\/files\/(.+)$/);
  if (fileGetMatch && method === "GET") {
    if (!env.MEDIA) fail(501, "File storage is not configured yet.");
    const key = decodeURIComponent(fileGetMatch[1]!);
    // Authorization: the uploader, or a member of a conversation that actually
    // references this key. Before this any signed-in user who knew (or guessed)
    // a key could download anyone else's file.
    const meta = await one<{ owner_id: string; conv_id: string | null }>(
      db,
      "SELECT owner_id, conv_id FROM files WHERE key = ?",
      key,
    );
    // "Is this key referenced by a message in one of my conversations?" —
    // the rule for objects that predate the files table, and (owner round
    // 32, item 37) for a FORWARDED file: forwarding reuses the same key in a
    // second chat, but files.conv_id stays bound to the first one, so the
    // forward's recipient was refused with 403 and saw a broken photo /
    // voice note / document. One indexed seek (idx_messages_media), only on
    // the miss path.
    const referenced = async () =>
      !!(await one<{ conv_id: string }>(
        db,
        `SELECT m.conv_id FROM messages m
         JOIN members mem ON mem.conv_id = m.conv_id AND mem.user_id = ?
         WHERE m.media = ? LIMIT 1`,
        uid,
        key,
      ));
    if (meta) {
      const allowed =
        meta.owner_id === uid ||
        (!!meta.conv_id &&
          !!(await one(
            db,
            "SELECT user_id FROM members WHERE conv_id = ? AND user_id = ?",
            meta.conv_id,
            uid,
          ))) ||
        (await referenced());
      if (!allowed) fail(403, "File not found.", "FORBIDDEN");
    } else if (!(await referenced())) {
      fail(403, "File not found.", "FORBIDDEN");
    }
    const object = await env.MEDIA.get(key);
    if (!object) fail(404, "File not found.");
    const contentType = safeMediaType(object.httpMetadata?.contentType);
    return new Response(object.body, {
      headers: mediaHeaders(contentType, `attachment; filename="${key.split("/").pop()}"`),
    });
  }

  /* ---------- statuses (24h stories) ---------- */

  if (path === "/api/statuses" && method === "POST") {
    // VIDEO used to be folded into TEXT here, so a video status was stored as a
    // text post with an orphaned blob attached and the client's video player was
    // unreachable dead code.
    const requested = String(body.kind || "TEXT").toUpperCase();
    const kind = ALLOWED_STATUS_KINDS.has(requested) ? requested : "TEXT";
    const text = String(body.text || "").slice(0, 500);
    const bgStyle = String(body.bgStyle || "amber").slice(0, 20);
    const imageData =
      typeof body.imageData === "string" && isSafeDataUrl(body.imageData) ? body.imageData : null;
    if (typeof body.imageData === "string" && body.imageData.startsWith("data:") && !imageData) {
      fail(400, "Unsupported media format.", "BAD_MEDIA");
    }
    const fileKey =
      typeof body.fileKey === "string" && FILE_KEY_RE.test(body.fileKey) ? body.fileKey : null;
    if (imageData && imageData.length > 450_000)
      fail(400, "Photo too large — pick a smaller image.");
    if ((kind === "IMAGE" || kind === "VIDEO") && !imageData && !fileKey) {
      fail(400, kind === "VIDEO" ? "Pick a video for the status." : "Pick a photo for the status.");
    }
    if (kind === "TEXT" && !text) fail(400, "Write something for the status.");
    const seconds = kind === "VIDEO" ? Math.max(0, Math.min(120, Number(body.seconds || 0))) : 0;
    const sid = id();
    const created = nowIso();
    const expiresAt = new Date(Date.now() + 864e5).toISOString();
    await run(
      db,
      "INSERT INTO statuses (id, user_id, kind, text, bg_style, media, meta_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      sid,
      uid,
      kind,
      text || null,
      bgStyle,
      imageData ?? fileKey ?? null,
      seconds ? JSON.stringify({ seconds, fileKey: !!fileKey }) : null,
      created,
      expiresAt,
    );
    if (fileKey) {
      // Statuses are visible to contacts, not to one conversation; mark the
      // object as owned so its author can always re-read it.
      await run(db, "UPDATE files SET conv_id = NULL WHERE key = ? AND owner_id = ?", fileKey, uid);
    }
    return json(
      {
        status: {
          id: sid,
          kind,
          text,
          bgStyle,
          hasMedia: !!(imageData ?? fileKey),
          seconds,
          createdAt: created,
          expiresAt,
        },
      },
      201,
    );
  }

  if (path === "/api/statuses" && method === "GET") {
    // Expired rows are filtered below and reaped at most once a minute per
    // isolate. This used to be an unconditional DELETE on every single read, so
    // one client's poll wrote to the whole statuses table for everybody.
    if (Date.now() > nextStatusSweep) {
      nextStatusSweep = Date.now() + 60_000;
      ctx.waitUntil(sweepExpiredStatuses(env, db).then(() => undefined));
    }
    // ONE statement per concern, for every contact at once.
    //
    // This handler used to run `membersOf()` for every conversation the caller is
    // in, then three more statements (statuses, user, status_views) for every
    // contact. At 75 conversations / 162 users that is several HUNDRED D1
    // statements per status poll — and the status bar polls. That is what
    // exhausted the account's free-tier daily row-read limit on 2026-09-01 and
    // made every endpoint answer "Something went wrong." for the last hour of the
    // UTC day; the queries were never slow, they were just enormous in number.
    // The response shape is byte-for-byte what it was, so no client changes.
    const now = nowIso();
    const out: Array<Record<string, unknown>> = [];
    const mine = await all<StatusRow>(
      db,
      "SELECT * FROM statuses WHERE user_id = ? ORDER BY created_at ASC",
      uid,
    );
    // Round 27: a block hides statuses in BOTH directions. This query had no
    // blocks filter at all — a contact you blocked still saw every status you
    // posted (and could react to it, see /react below). Same two-sided shape
    // as blockedBetween(), folded into the one statement so the poll stays at
    // one row-read pass.
    const others = await all<StatusRow>(
      db,
      `SELECT s.* FROM statuses s
        WHERE s.expires_at > ?
          AND s.user_id IN (
            SELECT m2.user_id FROM members m1
              JOIN members m2 ON m2.conv_id = m1.conv_id
             WHERE m1.user_id = ? AND m2.user_id <> ?
          )
          AND s.user_id NOT IN (
            SELECT target_id FROM blocks WHERE owner_id = ?
            UNION
            SELECT owner_id FROM blocks WHERE target_id = ?
          )
        ORDER BY s.user_id, s.created_at ASC`,
      now,
      uid,
      uid,
      uid,
      uid,
    );
    // Only the current user's own statuses need total viewer counts. For
    // contact statuses we need just this viewer's seen bit. Scanning views for
    // every active status in the whole service made each 12s feed poll pay for
    // unrelated users' traffic; bound both reads to IDs already in this feed.
    const viewersByStatus = new Map<string, number>();
    const iViewed = new Set<string>();
    for (const group of chunked(mine.map((row) => row.id))) {
      for (const view of await all<{ status_id: string; viewer_id: string }>(
        db,
        `SELECT status_id, viewer_id FROM status_views WHERE status_id IN (${inSql(group.length)})`,
        ...group,
      )) {
        viewersByStatus.set(view.status_id, (viewersByStatus.get(view.status_id) ?? 0) + 1);
      }
    }
    for (const group of chunked(others.map((row) => row.id))) {
      for (const view of await all<{ status_id: string }>(
        db,
        `SELECT status_id FROM status_views
          WHERE viewer_id = ? AND status_id IN (${inSql(group.length)})`,
        uid,
        ...group,
      )) {
        iViewed.add(view.status_id);
      }
    }
    const shape = (row: StatusRow) => ({
      id: row.id,
      kind: row.kind,
      text: row.text,
      bgStyle: row.bg_style,
      hasMedia: !!row.media,
      seconds: parseJson<{ seconds?: number }>(row.meta_json, {}).seconds ?? 0,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    });
    if (mine.length) {
      out.push({
        user: userFrom(me, true, false, SELF_VIEW),
        mine: true,
        statuses: mine.map((row) => ({ ...shape(row), viewers: viewersByStatus.get(row.id) ?? 0 })),
      });
    }
    const byContact = new Map<string, StatusRow[]>();
    for (const row of others) {
      const list = byContact.get(row.user_id) ?? [];
      list.push(row);
      byContact.set(row.user_id, list);
    }
    const users = await usersById(db, [...byContact.keys()]);
    const soloContacts = await contactSet(db, uid, [...byContact.keys()]);
    for (const [contactId, rows] of byContact) {
      const userRow = users.get(contactId);
      if (!userRow) continue;
      // Owner round 32 (item 20): the author's status privacy, from the rows
      // this poll already holds (no extra statement).
      if (!statusVisibleTo(userRow, soloContacts.has(contactId))) continue;
      out.push({
        user: userFrom(userRow, onlineNow(userRow), false, viewFor(soloContacts, contactId, uid)),
        mine: false,
        allViewed: rows.every((r) => iViewed.has(r.id)),
        statuses: rows.map(shape),
      });
    }
    return json({ items: out });
  }

  const statusViewMatch = path.match(/^\/api\/statuses\/([^/]+)\/view$/);
  if (statusViewMatch && method === "POST") {
    const sid = statusViewMatch[1]!;
    const row = await one<{ user_id: string }>(
      db,
      "SELECT user_id FROM statuses WHERE id = ?",
      sid,
    );
    // Round 27: silently ignored (not 403) for a non-contact/blocked caller —
    // the client fires this ping optimistically and must not surface an error.
    if (row && row.user_id !== uid && (await canSeeStatusOf(db, uid, row.user_id))) {
      await run(
        db,
        "INSERT OR IGNORE INTO status_views (status_id, viewer_id, viewed_at) VALUES (?, ?, ?)",
        sid,
        uid,
        nowIso(),
      );
    }
    return json({ ok: true });
  }

  // Owner round 25: react to a status with an emoji. Records the reaction on
  // the viewer's own view row — the status owner sees it beside their name in
  // the viewer list. Deliberately does NOT create any chat/inbox message.
  const statusReactMatch = path.match(/^\/api\/statuses\/([^/]+)\/react$/);
  if (statusReactMatch && method === "POST") {
    const sid = statusReactMatch[1]!;
    const emoji = String(body.emoji || "")
      .trim()
      .slice(0, 16);
    if (!emoji) fail(400, "Pick a reaction.");
    // Round 27: emoji ONLY. Any 16 chars used to be stored verbatim and echoed
    // into the owner's viewer list (`<script>alert(1)` went straight through).
    // One grapheme made of emoji / modifier / ZWJ / variation-selector code
    // points — the same family the message reaction bar sends.
    if (
      !/^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Emoji_Component}|\u200d|\ufe0f)+$/u.test(
        emoji,
      ) ||
      // digits/#/* are Emoji_Component (keycap bases) — a real pictograph or flag must be present
      !/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(emoji)
    )
      fail(400, "Pick a reaction.", "BAD_REACTION");
    const row = await one<{ user_id: string }>(
      db,
      "SELECT user_id FROM statuses WHERE id = ?",
      sid,
    );
    if (!row) fail(404, "Status not found.");
    if (row.user_id === uid) fail(400, "Can't react to your own status.");
    if (!(await canSeeStatusOf(db, uid, row.user_id))) fail(403, "Not allowed.", "BLOCKED");
    // A reaction also counts as a view.
    await run(
      db,
      `INSERT INTO status_views (status_id, viewer_id, viewed_at, reaction)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(status_id, viewer_id) DO UPDATE SET reaction = excluded.reaction`,
      sid,
      uid,
      nowIso(),
      emoji,
    );
    return json({ ok: true });
  }

  const statusViewsMatch = path.match(/^\/api\/statuses\/([^/]+)\/viewers$/);
  if (statusViewsMatch && method === "GET") {
    const sid = statusViewsMatch[1]!;
    const row = await one<{ user_id: string }>(
      db,
      "SELECT user_id FROM statuses WHERE id = ?",
      sid,
    );
    if (!row) fail(404, "Status not found.");
    if (row.user_id !== uid) fail(403, "Not your status.");
    const views = await all<{ viewer_id: string; viewed_at: string; reaction: string | null }>(
      db,
      "SELECT viewer_id, viewed_at, reaction FROM status_views WHERE status_id = ? ORDER BY viewed_at DESC",
      sid,
    );
    // Round 27: one IN (...) fetch for every viewer instead of a SELECT per
    // row — a popular status was 1 + N statements every time the sheet opened
    // (the same class of read-budget leak that hit the account on 09-01).
    const viewerUsers = await usersById(
      db,
      views.map((v) => v.viewer_id),
    );
    const list = [];
    for (const view of views) {
      const user = viewerUsers.get(view.viewer_id);
      if (user) {
        list.push({
          // Viewers are contacts by construction (canSeeStatusOf).
          user: userFrom(user, onlineNow(user), false, CONTACT_VIEW),
          viewedAt: view.viewed_at,
          reaction: view.reaction ?? "",
        });
      }
    }
    return json({ viewers: list });
  }

  const statusMediaMatch = path.match(/^\/api\/statuses\/([^/]+)\/media$/);
  if (statusMediaMatch && method === "GET") {
    const row = await one<StatusRow>(
      db,
      "SELECT * FROM statuses WHERE id = ?",
      statusMediaMatch[1]!,
    );
    if (!row || !row.media) fail(404, "Media not found.");
    if (!(await canSeeStatusOf(db, uid, row.user_id))) fail(403, "Not allowed.");
    return storedMediaResponse(env, row.media, row.kind === "VIDEO" ? "video/mp4" : "image/jpeg");
  }

  const msgMediaMatch = path.match(/^\/api\/messages\/([^/]+)\/media$/);
  if (msgMediaMatch && method === "GET") {
    const row = await one<MsgRow>(
      db,
      "SELECT *, rowid AS rowid FROM messages WHERE id = ?",
      msgMediaMatch[1]!,
    );
    if (!row || !row.media) fail(404, "Media not found.");
    await requireMember(db, row.conv_id, uid);
    // H3 (audit 2026-09-21): a view-once opening is spent by the fetch
    // itself. Fetch-free + spend-on-/view let a modified client pull the
    // bytes any number of times and never report the opening. The sender's
    // own preview (r61) still streams free; only a non-sender spends. Row
    // first (conditional - a lost race is 410), bytes stream straight from
    // the open R2 handle, the object is collected after the response
    // completes, and every open chat gets the same VANISHED frame POST
    // /view has always sent (plus the sender's list poke).
    const onceMeta = parseJson<Record<string, unknown>>(row.meta_json, {});
    if (onceMeta.viewOnce === true && row.sender_id !== uid) {
      let object = null;
      if (!row.media.startsWith("data:")) {
        if (!env.MEDIA) fail(501, "File storage is not configured yet.");
        object = await env.MEDIA.get(row.media);
        if (!object) {
          // Bytes already gone but the row survived (a partial failure or a
          // hand-deleted object): converge the state and 404. No broadcast -
          // the row simply disappears on every client's next poll.
          await run(db, "DELETE FROM messages WHERE id = ?", row.id);
          await syncPreviewAfterDelete(db, row);
          fail(404, "Media not found.");
        }
      }
      const cleared = await run(
        db,
        "DELETE FROM messages WHERE id = ? AND kind != 'DELETED'",
        row.id,
      );
      if (!cleared) fail(410, "This was already opened.", "VIEWED");
      await syncPreviewAfterDelete(db, row);
      ctx.waitUntil(
        afterMessageChanged(env, db, row.conv_id, {
          id: row.id,
          senderId: row.sender_id,
          kind: "VANISHED",
        }),
      );
      ctx.waitUntil(
        broadcastRoomEvent(env, `user:${row.sender_id}`, {
          type: "conv",
          conversationId: row.conv_id,
        }),
      );
      if (!object) return dataUrlResponse(row.media, "media");
      ctx.waitUntil(collectOrphanedMedia(env, db, [row.media]).then(() => undefined));
      const stored = safeMediaType(object.httpMetadata?.contentType);
      const type =
        stored === "application/octet-stream"
          ? row.kind === "VIDEO"
            ? "video/mp4"
            : "image/jpeg"
          : stored;
      const headers = new Headers();
      headers.set("content-type", type);
      headers.set("x-content-type-options", "nosniff");
      headers.set("content-disposition", 'attachment; filename="media"');
      headers.set("cache-control", "no-store");
      headers.set("access-control-allow-origin", "*");
      return new Response(object.body, { headers });
    }
    return storedMediaResponse(env, row.media, row.kind === "VIDEO" ? "video/mp4" : "image/jpeg");
  }

  // Owner round 34 (item 16a): the single opening of a view-once message. The
  // recipient's viewer calls this the moment it has the bytes on screen: the
  // row is DELETED for everyone (sender included) — no "Opened" shell is left
  // behind — the object is collected from the bucket, the preview + unread
  // recompute, and every open chat gets the VANISHED frame that plays the
  // vanish show and drops the row. Only a member other than the sender can
  // spend it; the delete is conditional, so two devices racing the same
  // opening cannot both win (the loser sees 410; taps after the vanish see
  // 404 — the row is gone).
  const msgExpireMatch = path.match(/^\/api\/messages\/([^/]+)\/expire$/);
  if (msgExpireMatch && method === "POST") {
    const row = await one<MsgRow>(
      db,
      "SELECT *, rowid AS rowid FROM messages WHERE id = ?",
      msgExpireMatch[1]!,
    );
    if (!row || row.kind === "DELETED") fail(404, "Message not found.");
    await requireMember(db, row.conv_id, uid);
    const meta = parseJson<Record<string, unknown>>(row.meta_json, {});
    if (meta.vanish !== true) fail(400, "Not a vanish message.", "NOT_VANISH");
    const expiresAt = typeof meta.vanishExpiresAt === "string" ? meta.vanishExpiresAt : "";
    if (!expiresAt) fail(409, "The vanish timer has not started.", "NOT_STARTED");
    if (Date.parse(expiresAt) > Date.now()) return json({ ok: true, expired: false, expiresAt });
    const expired = await expireVanishMessage(env, db, row);
    return json({ ok: true, expired });
  }

  const msgViewMatch = path.match(/^\/api\/messages\/([^/]+)\/view$/);
  if (msgViewMatch && method === "POST") {
    const row = await one<MsgRow>(
      db,
      "SELECT *, rowid AS rowid FROM messages WHERE id = ?",
      msgViewMatch[1]!,
    );
    if (!row || row.kind === "DELETED") fail(404, "Message not found.");
    await requireMember(db, row.conv_id, uid);
    const meta = parseJson<Record<string, unknown>>(row.meta_json, {});
    if (meta.viewOnce !== true) fail(400, "Not a view-once message.", "NOT_VIEW_ONCE");
    if (row.sender_id === uid) fail(403, "You sent this.", "OWN_MESSAGE");
    const cleared = await run(
      db,
      "DELETE FROM messages WHERE id = ? AND kind != 'DELETED'",
      row.id,
    );
    if (!cleared) fail(410, "This was already opened.", "VIEWED");
    // Awaited, not waitUntil: "gone" must be true by the time this answers —
    // no window in which a second device could still fetch the key.
    if (row.media) await collectOrphanedMedia(env, db, [row.media]);
    await syncPreviewAfterDelete(db, row);
    ctx.waitUntil(
      afterMessageChanged(env, db, row.conv_id, {
        id: row.id,
        senderId: row.sender_id,
        kind: "VANISHED",
      }),
    );
    // afterMessageChanged skips the sender's own rooms — but the sender's
    // LIST must drop the stale preview too, not just their open chat (which
    // the room frame above already covers).
    ctx.waitUntil(
      broadcastRoomEvent(env, `user:${row.sender_id}`, {
        type: "conv",
        conversationId: row.conv_id,
      }),
    );
    return json({ ok: true, vanished: true });
  }

  // N3r: tap-to-replay an emoji row's animation for everyone watching the
  // chat. Dampened to one fan-out per message per 3 s (a tap-happy thumb
  // must not storm the room); the animation itself is client-side.
  const msgFxMatch = path.match(/^\/api\/messages\/([^/]+)\/fx$/);
  if (msgFxMatch && method === "POST") {
    // r67-4 (owner: "tap tap bar korle ... ekhon full animation complete hole
    // abar hoi rapid tap korleo ... opponent o same dekhbe same to same"): the
    // old 3 s per-row dampener meant a tap-tap-tap thumb fanned out ONCE — the
    // far phone saw a single pass while the tapping phone stuttered. Every tap
    // now fans out, so both phones run the same taps. The storm protection is
    // the per-user token bucket (80 taps of burst, 180/min refill = 3 taps a
    // second sustained), which bounds what one account can broadcast without
    // ever swallowing a human thumb.
    rateLimit(`fx:${uid}`, 80, 180);
    const row = await one<MsgRow>(
      db,
      "SELECT *, rowid AS rowid FROM messages WHERE id = ?",
      msgFxMatch[1]!,
    );
    if (!row || row.kind === "DELETED") fail(404, "Message not found.");
    await requireMember(db, row.conv_id, uid);
    if (row.kind !== "TEXT" && row.kind !== "STICKER")
      fail(400, "Only emoji rows replay.", "NOT_EMOJI");
    const now = Date.now();
    // r70-4: the tapper's own half of "both users are on the chat screen".
    // The app posts `onChat` (its foreground flag + its nav route at the moment
    // of the tap); the frame carries it as `fromChat` so the receiving phone
    // can require BOTH halves before it replays the dance and buzzes. A body
    // that carries no flag (an older build) relays as `true` — the client keeps
    // the behaviour it had.
    const fromChat = typeof body.onChat === "boolean" ? body.onChat : true;
    ctx.waitUntil(
      broadcastRoomEvent(env, row.conv_id, {
        type: "emoji_fx",
        conversationId: row.conv_id,
        mid: row.id,
        fromChat,
        // r90-1 (owner r90 #1: "emojis double animate hoi ... tap korle
        // double animate hoi"): the room echo reaches the tapper's own socket
        // too - the frame now names who tapped, so a phone can skip its OWN
        // tap (the local replay already played) and only the other side
        // mirrors. An older build that never reads this field keeps the
        // behaviour it had.
        senderId: uid,
        at: nowIso(),
      }),
    );
    return json({ ok: true, replay: true });
  }

  const statusMatch = path.match(/^\/api\/statuses\/([^/]+)$/);
  if (statusMatch && method === "DELETE") {
    const gone = await one<{ media: string | null }>(
      db,
      "SELECT media FROM statuses WHERE id = ? AND user_id = ?",
      statusMatch[1]!,
      uid,
    );
    await run(db, "DELETE FROM statuses WHERE id = ? AND user_id = ?", statusMatch[1]!, uid);
    // Round 27: view rows of a deleted status are dead weight; the media
    // object is collected once nothing else references it.
    await run(db, "DELETE FROM status_views WHERE status_id = ?", statusMatch[1]!);
    if (gone?.media)
      ctx.waitUntil(collectOrphanedMedia(env, db, [gone.media]).then(() => undefined));
    return json({ ok: true });
  }

  /* ---------- calls ---------- */

  if (path === "/api/calls" && method === "POST") {
    if (!dedicatedTurnConfigured(env))
      fail(
        503,
        "Calling is temporarily unavailable because the dedicated relay is not configured.",
        "CALL_RELAY_UNAVAILABLE",
      );
    const other = String(body.userId || "");
    const kind = body.kind === "VIDEO" ? "VIDEO" : "AUDIO";
    if (!other || other === uid) fail(400, "Bad user.");
    if (!(await one<{ id: string }>(db, "SELECT id FROM users WHERE id = ?", other)))
      fail(404, "User not found.");
    // System accounts are not callable (owner rule — the app hides the
    // buttons; the API refuses on principle).
    if (other === OFFICIAL_BOT_ID || other === AI_BOT_ID)
      fail(403, "This account can't be called.", "BOT_ACCOUNT");
    if (await blockedBetween(db, uid, other)) fail(403, "You can't call this user.", "BLOCKED");
    // Owner round 30: a call opens the 1:1 chat, so it obeys the same
    // "who can message me" gate as a new chat would.
    {
      const callee = await one<{ priv_messages: string | null }>(
        db,
        "SELECT priv_messages FROM users WHERE id = ?",
        other,
      );
      const level = privLevel(callee?.priv_messages, PRIVACY_DEFAULTS.messages);
      if (level === "nobody" || (level === "contacts" && !(await isContact(db, uid, other))))
        fail(403, "This user isn't accepting calls.", "MSG_PRIVACY");
    }
    // Owner round 32 (item 38): no calls across a message request that has
    // not been accepted — in either direction.
    if (await requestPendingBetween(db, uid, other))
      fail(403, "Accept the message request first.", "REQUEST_PENDING");
    // Owner round 12 (2026-09-05): the callee is already on another call →
    // the caller sees "Line busy" instantly instead of endless ringing.
    // NOTE the pair-exclusion: an orphaned ACTIVE call between THESE two
    // users (crash, dead battery) must not block a redial — a fresh call
    // between the same pair supersedes it. Only a call with a THIRD user
    // counts as "busy".
    const calleeBusy = await one<{ id: string }>(
      db,
      `SELECT id FROM calls
        WHERE (callee_id = ? OR caller_id = ?) AND status IN ('RINGING', 'ACTIVE')
          AND NOT (caller_id IN (?, ?) AND callee_id IN (?, ?))
          AND julianday(created_at) > julianday('now', '-2 hours')
        LIMIT 1`,
      other,
      other,
      uid,
      other,
      uid,
      other,
    );
    if (calleeBusy) fail(486, "Line busy — on another call right now.", "LINE_BUSY");
    const convId = pairId(uid, other);
    if (!(await one(db, "SELECT id FROM conversations WHERE id = ?", convId))) {
      const createdConv = nowIso();
      await run(
        db,
        "INSERT INTO conversations (id, kind, created_at, hidden_json) VALUES (?, 'SOLO', ?, '{}')",
        convId,
        createdConv,
      );
      await run(
        db,
        "INSERT INTO members (conv_id, user_id, joined_at) VALUES (?, ?, ?)",
        convId,
        uid,
        createdConv,
      );
      await run(
        db,
        "INSERT INTO members (conv_id, user_id, joined_at) VALUES (?, ?, ?)",
        convId,
        other,
        createdConv,
      );
    }
    const callId = id();
    const created = nowIso();
    await run(
      db,
      "INSERT INTO calls (id, conv_id, caller_id, callee_id, kind, status, offer_sdp, created_at) VALUES (?, ?, ?, ?, ?, 'RINGING', ?, ?)",
      callId,
      pairId(uid, other),
      uid,
      other,
      kind,
      String(body.offerSdp ?? "") || null,
      created,
    );
    // Delay ~1.8s, then only push while STILL RINGING: cutting a call
    // before it ever rang used to let the in-flight push ring the other
    // phone anyway ("call cut korleo call chole gelo").
    ctx.waitUntil(
      (async () => {
        // Round 23: was 1.8s — that delay sat ON the callee's first hint of
        // the call (WS relay AND the fallback system notification alike).
        // 700ms still catches near-instant cancels (the anti-phantom gate)
        // while cutting the ring's worst-case latency by more than a second.
        await new Promise((r) => setTimeout(r, 700));
        const fresh = await one<{ status: string }>(
          db,
          "SELECT status FROM calls WHERE id = ?",
          callId,
        );
        if (!fresh || fresh.status !== "RINGING") return;
        // r69 (owner: "mute chat thakleo notification ashe call ashe"): a chat
        // muted for CALLS never rings this phone — no relay, no push. The call
        // row stays RINGING, so the caller keeps seeing "Ringing…" and the call
        // times out exactly like an unanswered one.
        const calleeRow = await one<{ muted_call: number | null }>(
          db,
          "SELECT muted_call FROM members WHERE conv_id = ? AND user_id = ?",
          pairId(uid, other),
          other,
        );
        if (calleeRow?.muted_call === 1) return;
        // Instant foreground path: the callee's always-on user channel rings
        // them the same moment FCM fires, under the SAME still-RINGING gate.
        await broadcastRoomEvent(env, `user:${other}`, {
          type: "call",
          callId,
          kind,
          fromId: uid,
          fromName: me.display_name,
          fromRealm: realmOf(me),
        });
        // Delivery rule (same as messages / missed calls):
        //   - NO live socket (swiped-away / killed / frozen) => system
        //     notification payload, so an incoming call is never silent on
        //     MIUI & similar where a high-priority data-only message is not
        //     delivered once the process is gone. Tapping the card launches
        //     MainActivity (kp_call extra) straight to the ringing screen.
        //   - Live socket (process alive) => DATA-ONLY. The engine's poll
        //     already raises its OWN full-screen ring (CallNotify.incoming +
        //     fullScreenIntent + Accept/Decline) — a payload here would only
        //     duplicate it and could outlive a cancellation on a live process.
        const live = await pokeUserConversation(env, other, pairId(uid, other), nowIso());
        const pushedCall = await pushToUser(
          env,
          db,
          other,
          {
            type: "call",
            callId,
            kind,
            fromName: me.display_name,
            fromId: uid,
            fromRealm: realmOf(me),
            // r69: the pair conversation this ring belongs to — the callee's
            // app checks its CALL mute against it before making a sound (the
            // server already withholds this push for a call-muted member; this
            // covers a push that was in flight when the mute was tapped).
            kp_chat: pairId(uid, other),
            // delivered as a launch-intent extra when the system notification
            // is tapped -> MainActivity jumps straight to the ringing screen
            kp_call: callId,
          },
          live <= 0
            ? {
                title: `${me.display_name} is calling`,
                body: kind === "VIDEO" ? "Incoming video call" : "Incoming voice call",
                channel: "kp_calls_v5",
                tag: callTag(callId),
              }
            : undefined,
        );
        // r84-5: FCM accepting the ring push means the callee's phone is
        // about to show the call - record it so the caller's screen flips
        // from "Calling…" to "Ringing…" without the callee opening the app
        // (the caller's /active poll picks reached_at up on its next tick).
        if (pushedCall) {
          await run(
            db,
            "UPDATE calls SET reached_at = ? WHERE id = ? AND reached_at IS NULL",
            nowIso(),
            callId,
          );
        }
        // Slice H web doorbell for a RINGING call: best-effort by definition
        // (plan §3: no full-screen takeover from a browser) — the notification
        // opens the Calls tab, and its payload is generic: the caller's name is
        // FCM-card fuel for the phone, never web-push cargo. A live socket
        // means the browser tab rings itself through the /active poll, so the
        // knock only goes out without one.
        if (live <= 0) {
          await webPushToUser(env, db, other, "kp.call", WEB_PUSH_TTL_CALL_S);
        }
      })(),
    );
    // Realtime: the caller's own devices flip to the ringing screen without
    // waiting for a poll. The CALLEE is not pinged here — their instant path
    // is the delayed, still-RINGING-checked relay inside the waitUntil block
    // below, which carries the same anti-phantom gate as the FCM push.
    ctx.waitUntil(
      broadcastCallEvent(env, callId, {
        type: "call",
        callId,
        status: "RINGING",
        kind,
        callerId: uid,
        calleeId: other,
      }),
    );
    const otherUser = await one<UserRow>(db, "SELECT * FROM users WHERE id = ?", other);
    return json(
      {
        call: {
          id: callId,
          kind,
          status: "RINGING",
          callerId: uid,
          calleeId: other,
          offerSdp: body.offerSdp ?? null,
          incoming: false,
          other: otherUser ? userFrom(otherUser, onlineNow(otherUser), false, CONTACT_VIEW) : null,
        },
      },
      201,
    );
  }

  // Owner round 32 (item 5b): start a GROUP call. One row (callee_id = '')
  // per call, one call_members row per member; every other member rings
  // exactly like a 1:1 callee (relay + FCM, 700 ms anti-phantom gate).
  // Media is a mesh — the starter has no offer yet; each pair negotiates
  // through /peer when the second side joins.
  if (path === "/api/calls/group" && method === "POST") {
    if (!dedicatedTurnConfigured(env))
      fail(
        503,
        "Calling is temporarily unavailable because the dedicated relay is not configured.",
        "CALL_RELAY_UNAVAILABLE",
      );
    const convId = String(body.conversationId || "");
    const kind = body.kind === "VIDEO" ? "VIDEO" : "AUDIO";
    if (!convId) fail(400, "Bad conversation.");
    const { conv } = await requireMember(db, convId, uid);
    if (conv.kind !== "GROUP") fail(400, "Only groups can be called this way.");
    const running = await one<CallRow>(
      db,
      "SELECT * FROM calls WHERE conv_id = ? AND callee_id = '' AND status IN ('RINGING', 'ACTIVE') AND julianday(created_at) > julianday('now', '-2 hours') ORDER BY created_at DESC LIMIT 1",
      convId,
    );
    if (running) {
      // A call is already going in this group: join it instead of a second ring.
      return json({ call: await groupCallFrom(db, running, uid), existing: true });
    }
    const members = (await membersOf(db, convId)).map((m) => m.user_id).filter((m) => m !== uid);
    const invited: string[] = [];
    for (const m of members) {
      if (m === OFFICIAL_BOT_ID || m === AI_BOT_ID) continue;
      if (await blockedBetween(db, uid, m)) continue;
      invited.push(m);
    }
    if (!invited.length) fail(400, "No one to call.", "NO_MEMBERS");
    const callId = id();
    const created = nowIso();
    await run(
      db,
      "INSERT INTO calls (id, conv_id, caller_id, callee_id, kind, status, created_at) VALUES (?, ?, ?, '', ?, 'RINGING', ?)",
      callId,
      convId,
      uid,
      kind,
      created,
    );
    await db.batch([
      db
        .prepare(
          "INSERT INTO call_members (call_id, user_id, state, joined_at, created_at) VALUES (?, ?, 'JOINED', ?, ?)",
        )
        .bind(callId, uid, created, created),
      ...invited.map((m) =>
        db
          .prepare(
            "INSERT INTO call_members (call_id, user_id, state, created_at) VALUES (?, ?, 'RINGING', ?)",
          )
          .bind(callId, m, created),
      ),
    ]);
    const groupName = conv.title || "Group";
    ctx.waitUntil(
      (async () => {
        await new Promise((r) => setTimeout(r, 700));
        const fresh = await one<{ status: string }>(
          db,
          "SELECT status FROM calls WHERE id = ?",
          callId,
        );
        if (!fresh || fresh.status !== "RINGING") return;
        await Promise.all(
          invited.map((m) => ringGroupMember(env, db, callId, kind, convId, me, groupName, m)),
        );
      })(),
    );
    ctx.waitUntil(
      broadcastCallEvent(env, callId, {
        type: "call",
        callId,
        status: "RINGING",
        kind,
        callerId: uid,
      }),
    );
    const started = (await one<CallRow>(db, "SELECT * FROM calls WHERE id = ?", callId))!;
    return json({ call: await groupCallFrom(db, started, uid) }, 201);
  }

  // Owner round 32 (item 5b): a rung member picks up. The call goes ACTIVE
  // on the first join; later joins just add a member. The joiner then
  // offers to every member already JOINED (the app does that via /peer).
  const joinMatch = path.match(/^\/api\/calls\/([^/]+)\/join$/);
  if (joinMatch && method === "POST") {
    const callId = joinMatch[1]!;
    const row = await one<CallRow>(db, "SELECT * FROM calls WHERE id = ?", callId);
    if (!row) fail(404, "Call not found.");
    if (!isGroupCall(row)) fail(400, "Not a group call.");
    if (!(await callParticipant(db, row, uid))) fail(403, "Not your call.", "FORBIDDEN");
    if (row.status !== "RINGING" && row.status !== "ACTIVE") {
      return json({ call: await groupCallFrom(db, row, uid) });
    }
    const at = nowIso();
    await run(
      db,
      "UPDATE call_members SET state = 'JOINED', joined_at = ? WHERE call_id = ? AND user_id = ? AND state != 'JOINED'",
      at,
      callId,
      uid,
    );
    const flipped = await run(
      db,
      "UPDATE calls SET status = 'ACTIVE', started_at = ? WHERE id = ? AND status = 'RINGING'",
      at,
      callId,
    );
    const fresh = (await one<CallRow>(db, "SELECT * FROM calls WHERE id = ?", callId))!;
    ctx.waitUntil(
      broadcastCallEvent(env, callId, {
        type: "call",
        callId,
        status: fresh.status,
        joined: uid,
      }),
    );
    if (flipped > 0) {
      ctx.waitUntil(
        pushToUser(env, db, row.caller_id, { type: "call_answer", callId, kind: row.kind }),
      );
    }
    return json({ call: await groupCallFrom(db, fresh, uid) });
  }

  // Owner round 32 (item 5b): per-pair SDP for the mesh. POST { to, sdp,
  // answer? } stores an offer (from → to) or the answer to the offer that
  // came the other way; GET returns every pair row that involves me.
  const peerMatch = path.match(/^\/api\/calls\/([^/]+)\/peer$/);
  if (peerMatch) {
    const callId = peerMatch[1]!;
    const row = await one<CallRow>(db, "SELECT * FROM calls WHERE id = ?", callId);
    if (!row) fail(404, "Call not found.");
    if (!isGroupCall(row)) fail(400, "Not a group call.");
    if (!(await callParticipant(db, row, uid))) fail(403, "Not your call.", "FORBIDDEN");
    if (method === "POST") {
      const to = String(body.to || "");
      const sdp = String(body.sdp ?? "");
      if (!to || to === uid) fail(400, "Bad peer.");
      if (!sdp) fail(400, "Missing sdp.");
      if (!(await callParticipant(db, row, to))) fail(404, "Peer not on this call.");
      const at = nowIso();
      if (body.answer === true) {
        // Answering THEIR offer: the row is keyed (them → me).
        const changed = await run(
          db,
          "UPDATE call_peers SET answer_sdp = ?, updated_at = ? WHERE call_id = ? AND from_id = ? AND to_id = ?",
          sdp.slice(0, 60_000),
          at,
          callId,
          to,
          uid,
        );
        if (changed === 0) fail(409, "No offer to answer.", "NO_OFFER");
      } else {
        await run(
          db,
          "INSERT INTO call_peers (call_id, from_id, to_id, offer_sdp, answer_sdp, updated_at) VALUES (?, ?, ?, ?, NULL, ?) ON CONFLICT(call_id, from_id, to_id) DO UPDATE SET offer_sdp = excluded.offer_sdp, answer_sdp = NULL, updated_at = excluded.updated_at",
          callId,
          uid,
          to,
          sdp.slice(0, 60_000),
          at,
        );
      }
      ctx.waitUntil(
        broadcastCallEvent(env, callId, {
          type: "peer",
          callId,
          from: uid,
          to,
          answer: body.answer === true,
        }),
      );
      return json({ ok: true }, 201);
    }
    if (method === "GET") {
      const rows = await all<{
        from_id: string;
        to_id: string;
        offer_sdp: string | null;
        answer_sdp: string | null;
        updated_at: string;
      }>(
        db,
        "SELECT from_id, to_id, offer_sdp, answer_sdp, updated_at FROM call_peers WHERE call_id = ? AND (from_id = ? OR to_id = ?) ORDER BY updated_at ASC",
        callId,
        uid,
        uid,
      );
      return json({
        items: rows.map((r) => ({
          from: r.from_id,
          to: r.to_id,
          offerSdp: r.offer_sdp,
          answerSdp: r.answer_sdp,
          updatedAt: r.updated_at,
        })),
      });
    }
  }

  // Only a live, authenticated CALLEE signal socket confirms receipt. A
  // caller's own socket, online presence or push acceptance does not count.
  const reachedMatch = path.match(/^\/api\/calls\/([^/]+)\/reachability$/);
  if (reachedMatch && method === "GET") {
    const row = await one<CallRow>(db, "SELECT * FROM calls WHERE id = ?", reachedMatch[1]!);
    if (!row) fail(404, "Call not found.");
    if (!(await callParticipant(db, row, uid))) fail(403, "Not your call.", "FORBIDDEN");
    if (!env.CALL_SIGNAL || !row.callee_id || row.status !== "RINGING")
      return json({ received: false });
    const stub = env.CALL_SIGNAL.get(env.CALL_SIGNAL.idFromName(row.id));
    const live = await stub.fetch(
      new Request(`https://call-signal/live?user=${encodeURIComponent(row.callee_id)}`),
    );
    const presence = (await live.json()) as { live?: number };
    return json({ received: Number(presence.live || 0) > 0 });
  }

  if (path === "/api/calls/active" && method === "GET") {
    // Reap stale RINGING calls + fire their missed-call pushes. Also runs as a
    // one-minute cron (see the `scheduled` handler) so the transition happens
    // even when BOTH phones are backgrounded and nobody polls — the stuck
    // "X is calling" card bug.
    await reapStaleCallsIfDue(env, db, ctx);
    const rows = await all<CallRow>(
      db,
      "SELECT * FROM calls WHERE (caller_id = ? OR callee_id = ?) AND status IN ('RINGING', 'ACTIVE') ORDER BY created_at DESC",
      uid,
      uid,
    );
    // Owner round 32 (item 5b): group calls I am invited to / on. A member
    // who LEFT (or declined) is done with that call — it stays off their list
    // even while the others talk on.
    const groupRows = await all<CallRow & { my_state: string }>(
      db,
      "SELECT c.*, m.state AS my_state FROM calls c JOIN call_members m ON m.call_id = c.id WHERE m.user_id = ? AND c.status IN ('RINGING', 'ACTIVE') AND m.state IN ('RINGING', 'JOINED') ORDER BY c.created_at DESC",
      uid,
    );
    const othersById = await usersById(
      db,
      rows.map((row) => (row.caller_id === uid ? row.callee_id : row.caller_id)),
    );
    const items: unknown[] = [];
    for (const row of groupRows) {
      if (
        row.status === "RINGING" &&
        row.caller_id !== uid &&
        Date.now() - Date.parse(row.created_at) < PHANTOM_RING_MS
      ) {
        continue;
      }
      items.push(await groupCallFrom(db, row, uid));
    }
    for (const row of rows) {
      if (isGroupCall(row)) continue;
      // Anti-phantom grace: a RINGING call younger than 1.6s is invisible to
      // the CALLEE. The push carries the same gate, so a call cancelled
      // before it ever rang cannot ring the other phone from EITHER path
      // (FCM payload or the callee's own /active poll).
      if (
        row.status === "RINGING" &&
        row.callee_id === uid &&
        Date.now() - Date.parse(row.created_at) < PHANTOM_RING_MS
      ) {
        continue;
      }
      const otherId = row.caller_id === uid ? row.callee_id : row.caller_id;
      items.push(callFrom(row, uid, othersById.get(otherId) ?? null));
    }
    return json({ items });
  }

  if (path === "/api/calls/history" && method === "GET") {
    const rows = (
      await all<CallRow>(
        db,
        "SELECT * FROM calls WHERE (caller_id = ? OR callee_id = ?) AND status IN ('ENDED', 'DECLINED', 'MISSED') ORDER BY created_at DESC LIMIT 100",
        uid,
        uid,
      )
    ).filter((row) => !isGroupCall(row));
    // Owner round 32 (item 5b): finished group calls I was part of ride the
    // same list (light rows: group name + picture, no per-member users).
    const groupRows = await all<CallRow & { my_state: string }>(
      db,
      "SELECT c.*, m.state AS my_state FROM calls c JOIN call_members m ON m.call_id = c.id WHERE m.user_id = ? AND c.status IN ('ENDED', 'MISSED') ORDER BY c.created_at DESC LIMIT 100",
      uid,
    );
    // One batched usersById() instead of a per-row SELECT — the Calls tab was
    // 2+N round trips, so a 100-call history read as ~8s from South Asia.
    const others = await usersById(
      db,
      rows.map((row) => (row.caller_id === uid ? row.callee_id : row.caller_id)),
    );
    const callConversationIds = [...rows, ...groupRows]
      .map((row) => row.conv_id)
      .filter((value): value is string => !!value);
    const hiddenConversationIds = new Set<string>();
    for (const group of chunked([...new Set(callConversationIds)])) {
      const hidden = await all<{ conv_id: string }>(
        db,
        `SELECT conv_id FROM members WHERE user_id = ? AND hidden = 1 AND conv_id IN (${inSql(group.length)})`,
        uid,
        ...group,
      );
      hidden.forEach((row) => hiddenConversationIds.add(row.conv_id));
    }
    const items: Array<{ createdAt: string; hidden?: boolean }> = rows.map((row) => ({
      ...callHistoryFrom(
        row,
        uid,
        others.get(row.caller_id === uid ? row.callee_id : row.caller_id) ?? null,
      ),
      hidden: !!row.conv_id && hiddenConversationIds.has(row.conv_id),
    }));
    for (const row of groupRows) {
      items.push({
        ...(await groupCallFrom(db, row, uid, true)),
        hidden: !!row.conv_id && hiddenConversationIds.has(row.conv_id),
      });
    }
    items.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    return json({ items: items.slice(0, 100) });
  }

  const answerMatch = path.match(/^\/api\/calls\/([^/]+)\/answer$/);
  if (answerMatch && method === "POST") {
    const callId = answerMatch[1]!;
    const row = await one<CallRow>(db, "SELECT * FROM calls WHERE id = ?", callId);
    if (!row) fail(404, "Call not found.");
    if (row.callee_id !== uid) fail(403, "Not your call to answer.");
    if (row.status !== "RINGING")
      return json({ call: callFrom(row, uid, await otherUser(db, row, uid)) });
    await run(
      db,
      "UPDATE calls SET status = 'ACTIVE', answer_sdp = ?, started_at = ? WHERE id = ?",
      String(body.answerSdp ?? "") || null,
      nowIso(),
      callId,
    );
    const fresh = (await one<CallRow>(db, "SELECT * FROM calls WHERE id = ?", callId))!;
    // Tell the CALLER instantly that the call was picked up — without this the
    // caller's phone sat on "Ringing…" for the whole poll interval, reading as
    // a stuck call even though the callee had answered.
    ctx.waitUntil(
      pushToUser(env, db, row.caller_id, {
        type: "call_answer",
        callId,
        kind: row.kind,
      }),
    );
    // Realtime: both live sockets hear ANSWERED the instant the row flips.
    ctx.waitUntil(broadcastCallEvent(env, callId, { type: "call", callId, status: "ACTIVE" }));
    return json({ call: callFrom(fresh, uid, await otherUser(db, fresh, uid)) });
  }

  const declineMatch = path.match(/^\/api\/calls\/([^/]+)\/decline$/);
  if (declineMatch && method === "POST") {
    const callId = declineMatch[1]!;
    const row = await one<CallRow>(db, "SELECT * FROM calls WHERE id = ?", callId);
    if (!row) fail(404, "Call not found.");
    // Owner round 32 (item 5b): declining a GROUP ring is personal — this
    // member drops out (state DECLINED); the call itself keeps ringing the
    // others and ends only when nobody is left (see /end).
    if (isGroupCall(row)) {
      if (row.status === "RINGING" || row.status === "ACTIVE") {
        await run(
          db,
          "UPDATE call_members SET state = 'DECLINED' WHERE call_id = ? AND user_id = ? AND state = 'RINGING'",
          callId,
          uid,
        );
        await settleGroupCall(env, db, ctx, callId);
        ctx.waitUntil(
          broadcastCallEvent(env, callId, { type: "call", callId, status: row.status, left: uid }),
        );
      }
      return json({ ok: true });
    }
    if (row.status === "RINGING" && row.callee_id === uid) {
      await run(
        db,
        "UPDATE calls SET status = 'DECLINED', ended_at = ? WHERE id = ?",
        nowIso(),
        callId,
      );
      await logCallEvent(db, row.caller_id, row.callee_id, row.kind, "DECLINED");
      ctx.waitUntil(broadcastCallEvent(env, callId, { type: "call", callId, status: "DECLINED" }));
    }
    return json({ ok: true });
  }

  const endMatch = path.match(/^\/api\/calls\/([^/]+)\/end$/);
  if (endMatch && method === "POST") {
    const callId = endMatch[1]!;
    const row = await one<CallRow>(db, "SELECT * FROM calls WHERE id = ?", callId);
    if (!row) fail(404, "Call not found.");
    // Only the two people on the call may end it. /ice and /decline already had
    // this check; /end did not, so any signed-in user could hang up on anyone.
    if (!(await callParticipant(db, row, uid))) fail(403, "Not your call.", "FORBIDDEN");
    // Owner round 32 (item 5b): on a GROUP call "end" means LEAVE. The row
    // ends when fewer than two members remain (or when the starter gives up
    // before anyone joined — a missed group call for everyone rung).
    if (isGroupCall(row)) {
      if (row.status === "ACTIVE" || row.status === "RINGING") {
        await run(
          db,
          "UPDATE call_members SET state = 'LEFT' WHERE call_id = ? AND user_id = ? AND state IN ('RINGING', 'JOINED')",
          callId,
          uid,
        );
        const ended = await settleGroupCall(env, db, ctx, callId);
        if (!ended) {
          ctx.waitUntil(
            broadcastCallEvent(env, callId, {
              type: "call",
              callId,
              status: row.status,
              left: uid,
            }),
          );
        }
      }
      return json({ ok: true });
    }
    if (row.status === "ACTIVE" || row.status === "RINGING") {
      const seconds = Math.max(
        0,
        Math.round(
          ((row.started_at ? Date.parse(row.started_at) : Date.parse(row.created_at)) -
            Date.now()) /
            -1000,
        ),
      );
      // Owner round 31 (item 24): the CALLER hanging up on a still-ringing
      // call is a MISSED call for the callee — the same outcome as the 60 s
      // reaper, just sooner. It used to land as ENDED: no missed-call push, no
      // "Missed voice call" bubble, a plain "Voice call" row in the callee's
      // history — the everyday "missed call notification ashe na". A ring cut
      // inside the anti-phantom window never showed on the callee's phone, so
      // that one still ends quietly. The callee ending its own ring goes
      // through /decline (Telecom + engine), so /end from the callee stays ENDED.
      const gaveUp =
        row.status === "RINGING" &&
        row.caller_id === uid &&
        Date.now() - Date.parse(row.created_at) >= PHANTOM_RING_MS;
      const nextStatus = gaveUp ? "MISSED" : "ENDED";
      // Guarded on the current status so two clients ending at once cannot both
      // write an "ENDED" call-log bubble.
      const changed = await run(
        db,
        "UPDATE calls SET status = ?, ended_at = ? WHERE id = ? AND status IN ('ACTIVE','RINGING')",
        nextStatus,
        nowIso(),
        callId,
      );
      if (changed > 0) {
        ctx.waitUntil(
          broadcastCallEvent(env, callId, { type: "call", callId, status: nextStatus }),
        );
      }
      if (changed > 0 && nextStatus === "MISSED") {
        await logCallEvent(db, row.caller_id, row.callee_id, row.kind, "MISSED");
        ctx.waitUntil(notifyMissedCall(env, db, row));
      }
      if (changed > 0 && row.started_at) {
        await logCallEvent(db, row.caller_id, row.callee_id, row.kind, "ENDED", seconds);
      }
    }
    return json({ ok: true });
  }

  const iceMatch = path.match(/^\/api\/calls\/([^/]+)\/ice$/);
  if (iceMatch) {
    const callId = iceMatch[1]!;
    const row = await one<CallRow>(db, "SELECT * FROM calls WHERE id = ?", callId);
    if (!row) fail(404, "Call not found.");
    if (!(await callParticipant(db, row, uid))) fail(403, "Not your call.");
    if (method === "POST") {
      // The app sends { candidate: { candidate, sdpMid, sdpMLineIndex } } —
      // store the whole object so nothing is lost (stringifying an object
      // here used to save "[object Object]" and break every call).
      const raw = (body.candidate ?? {}) as Record<string, unknown>;
      const candidate =
        typeof body.candidate === "string" ? body.candidate : String(raw.candidate ?? "");
      if (!candidate || candidate === "[object Object]") fail(400, "Missing candidate.");
      const payload =
        typeof body.candidate === "string"
          ? JSON.stringify({ candidate: body.candidate })
          : JSON.stringify({
              candidate,
              sdpMid: raw.sdpMid ?? null,
              sdpMLineIndex: raw.sdpMLineIndex ?? 0,
            });
      const iceAt = nowIso();
      // Owner round 32 (item 5b): on a group call a candidate is for ONE
      // peer (body.to); a 1:1 call has only one other side (NULL target).
      const target = isGroupCall(row) ? String(body.to || "") : "";
      if (isGroupCall(row) && !target) fail(400, "Missing peer.");
      await run(
        db,
        "INSERT INTO call_ice (call_id, sender_id, candidate_json, created_at, target_id) VALUES (?, ?, ?, ?, ?)",
        callId,
        uid,
        payload.slice(0, 4000),
        iceAt,
        target || null,
      );
      // Realtime: the peer applies this candidate immediately instead of on
      // its next ICE poll. Payload shape == one GET /ice item.
      ctx.waitUntil(
        broadcastCallEvent(env, callId, {
          type: "ice",
          callId,
          from: uid,
          to: target || null,
          candidate: parseJson<Record<string, unknown>>(payload, {}),
          createdAt: iceAt,
        }),
      );
      return json({ ok: true }, 201);
    }
    if (method === "GET") {
      const since = url.searchParams.get("since") || "";
      const afterRaw = url.searchParams.get("after");
      const afterRowid = afterRaw === null ? null : Number(afterRaw);
      if (afterRaw !== null && !/^\d+$/.test(afterRaw)) fail(400, "Invalid ICE cursor.");
      if (afterRowid !== null && (!Number.isSafeInteger(afterRowid) || afterRowid < 0)) {
        fail(400, "Invalid ICE cursor.");
      }
      // A group member reads only the candidates addressed to them; the 1:1
      // shape (everything the other side sent) is unchanged. `after` is the
      // stable, monotonic rowid; unlike a timestamp it cannot skip candidates
      // created in the same millisecond.
      const forMe = isGroupCall(row) ? " AND target_id = ?" : "";
      const forMeBind = isGroupCall(row) ? [uid] : [];
      // Return a call-wide high-water mark as well as visible rows. A 1:1
      // receiver does not see its own outgoing rows, and group peers do not see
      // rows for other recipients; the high-water mark lets them skip those
      // safely instead of re-reading the filtered rowids on every poll.
      const watermark = await one<{ cursor: number | null }>(
        db,
        "SELECT MAX(rowid) AS cursor FROM call_ice WHERE call_id = ?",
        callId,
      );
      const cursorClause =
        afterRowid !== null ? " AND rowid > ?" : since ? " AND created_at > ?" : "";
      const cursorBind = afterRowid !== null ? [afterRowid] : since ? [since] : [];
      const rows = await all<{
        rowid: number;
        sender_id: string;
        candidate_json: string;
        created_at: string;
      }>(
        db,
        `SELECT rowid AS rowid, sender_id, candidate_json, created_at FROM call_ice WHERE call_id = ? AND sender_id != ?${forMe}${cursorClause} ORDER BY rowid ASC`,
        callId,
        uid,
        ...forMeBind,
        ...cursorBind,
      );
      const items = rows.map((r) => ({
        id: `${r.created_at}:${r.rowid}`,
        cursor: r.rowid,
        from: r.sender_id,
        candidate: parseJson<Record<string, unknown>>(r.candidate_json, {}),
        createdAt: r.created_at,
      }));
      return json({ items, cursor: watermark?.cursor ?? 0, now: nowIso() });
    }
  }

  // Mid-call renegotiation (screen share / camera on a voice call):
  // one side posts a fresh offer, the other answers. Data-only pushes
  // nudge both live clients to poll immediately.
  const reofferMatch = path.match(/^\/api\/calls\/([^/]+)\/reoffer$/);
  if (reofferMatch && method === "POST") {
    const callId = reofferMatch[1]!;
    const row = await one<CallRow>(db, "SELECT * FROM calls WHERE id = ?", callId);
    if (!row) fail(404, "Call not found.");
    if (row.caller_id !== uid && row.callee_id !== uid) fail(403, "Not your call.", "FORBIDDEN");
    const sdp = String(body.sdp ?? "");
    if (!sdp) fail(400, "Missing sdp.");
    await run(
      db,
      "UPDATE calls SET reoffer_sdp = ?, reoffer_from = ?, reanswer_sdp = NULL WHERE id = ?",
      sdp.slice(0, 60_000),
      uid,
      callId,
    );
    const other = row.caller_id === uid ? row.callee_id : row.caller_id;
    ctx.waitUntil(pushToUser(env, db, other, { type: "reoffer", callId }));
    ctx.waitUntil(broadcastCallEvent(env, callId, { type: "reoffer", callId }));
    return json({ ok: true }, 201);
  }

  const reanswerMatch = path.match(/^\/api\/calls\/([^/]+)\/reanswer$/);
  if (reanswerMatch && method === "POST") {
    const callId = reanswerMatch[1]!;
    const row = await one<CallRow>(db, "SELECT * FROM calls WHERE id = ?", callId);
    if (!row) fail(404, "Call not found.");
    if (row.caller_id !== uid && row.callee_id !== uid) fail(403, "Not your call.", "FORBIDDEN");
    const sdp = String(body.sdp ?? "");
    if (!sdp) fail(400, "Missing sdp.");
    await run(db, "UPDATE calls SET reanswer_sdp = ? WHERE id = ?", sdp.slice(0, 60_000), callId);
    const other = row.caller_id === uid ? row.callee_id : row.caller_id;
    ctx.waitUntil(pushToUser(env, db, other, { type: "reanswer", callId }));
    ctx.waitUntil(broadcastCallEvent(env, callId, { type: "reanswer", callId }));
    return json({ ok: true }, 201);
  }

  // Owner round 31 item 19: live media flags. A phone that switches its camera
  // on or starts/stops a screen share says so here; the row remembers it per
  // user and the call room gets a `media` frame, so the OTHER phone can tell a
  // screen share (small preview card on the voice screen) from a camera
  // (both sides switch to the video-call UI). A camera switched on also
  // converts the CALL: `kind` becomes VIDEO on the row, which is what both
  // phones' polls, the ongoing notification and the call log read — before,
  // the conversion lived only in one phone's memory and the next poll undid
  // it. A screen share never changes the kind: an audio call stays audio.
  const mediaMatch = path.match(/^\/api\/calls\/([^/]+)\/media$/);
  if (mediaMatch && method === "POST") {
    const callId = mediaMatch[1]!;
    const row = await one<CallRow>(db, "SELECT * FROM calls WHERE id = ?", callId);
    if (!row) fail(404, "Call not found.");
    if (!(await callParticipant(db, row, uid))) fail(403, "Not your call.", "FORBIDDEN");
    const media = parseJson<Record<string, { camera?: boolean; screen?: boolean }>>(
      row.media_json ?? null,
      {},
    );
    const mine = { ...(media[uid] ?? {}) };
    if (typeof body.camera === "boolean") mine.camera = body.camera;
    if (typeof body.screen === "boolean") mine.screen = body.screen;
    media[uid] = mine;
    const kind = mine.camera === true ? "VIDEO" : row.kind;
    await run(
      db,
      "UPDATE calls SET media_json = ?, kind = ? WHERE id = ?",
      JSON.stringify(media),
      kind,
      callId,
    );
    const frame = {
      type: "media",
      callId,
      userId: uid,
      camera: mine.camera === true,
      screen: mine.screen === true,
      kind,
    };
    ctx.waitUntil(broadcastCallEvent(env, callId, frame));
    return json({ ok: true, media, kind });
  }

  /* ---------- search ---------- */

  if (path === "/api/search" && method === "GET") {
    const q = (url.searchParams.get("q") || "").trim().toLowerCase().replace(/^@/, "");
    if (q.length < 2) return json({ users: [], messages: [], chats: [] });
    // Owner round 30: private profiles are not searchable by anyone.
    const userRows = await all<UserRow>(
      db,
      `SELECT * FROM users WHERE (${instrLike("username")} OR ${instrLike("display_name")}) AND id != ? AND COALESCE(private_profile, 0) = 0 LIMIT 10`,
      instrTerm(q),
      instrTerm(q),
      uid,
    );
    const searchContacts = await contactSet(
      db,
      uid,
      userRows.map((r) => r.id),
    );
    const users = [];
    for (const row of userRows) {
      if (!(await blockedBetween(db, uid, row.id)))
        users.push(userFrom(row, onlineNow(row), false, viewFor(searchContacts, row.id, uid)));
    }
    const msgRows = await all<
      MsgRow & { title: string | null; kind_c: string; hidden_json?: string | null }
    >(
      db,
      `SELECT m.*, c.title, c.hidden_json FROM messages m
       JOIN members mem ON mem.conv_id = m.conv_id AND mem.user_id = ? AND COALESCE(mem.hidden, 0) = 0
       JOIN conversations c ON c.id = m.conv_id
       WHERE m.kind IN ('TEXT','IMAGE','FILE') AND LOWER(m.body) LIKE ?${ESCAPED_LIKE}
       ORDER BY m.created_at DESC, m.rowid DESC LIMIT 20`,
      uid,
      likeTerm(q),
    ).then((rows) =>
      // r68-7: a chat cleared for me alone (unticked checkbox) must not come
      // back through search — round 13 fixed exactly this leak when deleting a
      // chat wiped the rows, and the mine-only path keeps them. The watermark
      // is the caller's own, so only this member's results change.
      rows.filter((r) => {
        if (!r.hidden_json) return true;
        const mark = watermarkFor(parseJson<HiddenMap>(r.hidden_json, {}), uid);
        if (!mark) return true;
        return mark.row >= 0 ? true : r.created_at >= mark.at;
      }),
    );
    // Batched conversation/members/users lookups (the list route's pattern)
    // instead of conversationDetail() — 3 queries — per matched chat.
    const convIdList = [...new Set(msgRows.map((row) => row.conv_id))];
    const convs = new Map<string, ConvRow>();
    const membersByConv = new Map<string, ConvMemberRow[]>();
    const userIds: string[] = [];
    for (const group of chunked(convIdList)) {
      for (const c of await all<ConvRow>(
        db,
        `SELECT ${CONV_COLS} FROM conversations WHERE id IN (${inSql(group.length)})`,
        ...group,
      ))
        convs.set(c.id, c);
      for (const m of await all<ConvMemberRow>(
        db,
        `SELECT ${MEMBER_COLS},
                (SELECT nickname FROM conversation_nicknames n
                  WHERE n.conv_id = members.conv_id AND n.user_id = members.user_id) AS nickname
           FROM members WHERE conv_id IN (${inSql(group.length)})`,
        ...group,
      )) {
        const bucket = membersByConv.get(m.conv_id!);
        if (bucket) bucket.push(m);
        else membersByConv.set(m.conv_id!, [m]);
        userIds.push(m.user_id);
      }
    }
    // Owner round 34 (item 15): the matched chats wall their other-user
    // shapes too — history stays searchable, presence does not leak.
    const wallIds = new Set<string>();
    for (const b of await all<{ owner_id: string; target_id: string }>(
      db,
      "SELECT owner_id, target_id FROM blocks WHERE owner_id = ? OR target_id = ?",
      uid,
      uid,
    ))
      wallIds.add(b.owner_id === uid ? b.target_id : b.owner_id);
    const chatUsers = await usersById(db, userIds);
    const chats = convIdList
      .filter((id) => convs.has(id))
      .map((id) =>
        buildConvDetail(convs.get(id)!, membersByConv.get(id) ?? [], chatUsers, uid, false, {
          ids: wallIds,
        }),
      );
    return json({
      users,
      chats,
      messages: msgRows.map((row) => ({
        ...msgFrom(row),
        convoId: row.conv_id,
        convTitle: row.title,
      })),
    });
  }

  fail(404, "Not found.");
}

/* ---------------- row mappers ---------------- */

type MsgRow = {
  id: string;
  conv_id: string;
  sender_id: string;
  /** Plan §13.14: the sender's realm at send time (null on legacy rows). */
  sender_realm?: string | null;
  kind: string;
  body: string | null;
  media: string | null;
  meta_json: string | null;
  created_at: string;
  delivered_at?: string | null;
  reply_to?: string | null;
  rowid?: number;
};

type ScheduledRow = {
  id: string;
  conv_id: string;
  sender_id: string;
  body_json: string;
  send_at: string;
  created_at: string;
  status?: string;
  attempts?: number;
};

/** Owner round 32 (item 18): a "send later" time — ISO, at least a minute
 *  ahead (rounded down to the minute the cron will see) and within 30 days.
 *  Anything else is rejected, never clamped. Returns the normalised ISO. */
const SCHEDULE_MIN_MS = 60_000;
const SCHEDULE_MAX_MS = 30 * 86_400_000;
/** Per-isolate secret the cron's internal replay carries — a client can never
 *  know it, so the identity header is worthless from outside. Minted on first
 *  use, inside a handler: the Workers runtime forbids random values (and any
 *  I/O) at module scope, and the deploy validator rejects the script. */
let scheduleNonce = "";
function SCHEDULE_NONCE(): string {
  if (!scheduleNonce) scheduleNonce = crypto.randomUUID();
  return scheduleNonce;
}
function scheduleTime(raw: string): string | null {
  const t = Date.parse(String(raw));
  if (!Number.isFinite(t)) return null;
  const at = Math.floor(t / 60_000) * 60_000;
  const now = Date.now();
  // The cron sees minutes: a time that rounds to the current minute (or an
  // earlier one) is "now", and "now" is a plain send, not a scheduled one.
  if (at < now + SCHEDULE_MIN_MS - 59_999 || at > now + SCHEDULE_MAX_MS) return null;
  return new Date(at).toISOString();
}

/** What the composer shows for a parked message: its own preview shape (the
 *  same words the chat list would use) plus the time. The stored body never
 *  leaves the server whole — `imageData` in particular stays put. */
function scheduledFrom(row: ScheduledRow) {
  const b = parseJson<Record<string, unknown>>(row.body_json, {});
  const kind = String(b.kind || "TEXT").toUpperCase();
  const meta = (b.meta as Record<string, unknown> | undefined) ?? {};
  const fileType = String(b.fileType || "");
  const preview = previewOf({
    id: row.id,
    conv_id: row.conv_id,
    sender_id: row.sender_id,
    kind: b.imageData ? "IMAGE" : b.fileKey ? "FILE" : kind,
    body: String(b.body || ""),
    media: b.fileKey ? String(b.fileKey) : b.imageData ? "data:" : null,
    meta_json: JSON.stringify({
      ...(b.fileKey ? { name: String(b.fileName || "file"), type: fileType } : {}),
      ...(meta.voice === true ? { voice: true } : {}),
      ...(meta.document === true ? { document: true } : {}),
      ...(meta.viewOnce === true ? { viewOnce: true } : {}),
    }),
    created_at: row.created_at,
  });
  return {
    id: row.id,
    conversationId: row.conv_id,
    sendAt: row.send_at,
    createdAt: row.created_at,
    kind: b.imageData ? "IMAGE" : b.fileKey ? "FILE" : kind,
    body: kind === "TEXT" || kind === "STICKER" ? String(b.body || "").slice(0, 400) : "",
    preview: preview.slice(0, 120),
    clientId: typeof b.clientId === "string" ? b.clientId : null,
  };
}

/** Owner round 32 (item 18): the cron's half — due rows go out through the
 *  ordinary POST /messages path (an in-worker request carrying the sender's
 *  identity), so preview / unread / WS frame / push / AI reply are exactly the
 *  normal ones. A row is CLAIMED first (conditional UPDATE) so two isolates
 *  never send it twice; a 4xx answer drops it (the chat is gone, the sender
 *  was blocked, the upload vanished), anything else waits for the next tick,
 *  ten times at most. Runs every tick inside its own try in `scheduled()` — a
 *  failure here must not skip the rollups / prunes, or vice versa — and is
 *  index-served (idx_scheduled_due), so a quiet tick costs one seek. */
async function dispatchScheduledMessages(env: Env, ctx: ExecutionContext): Promise<number> {
  const db = env.DB;
  const due = await all<ScheduledRow>(
    db,
    "SELECT * FROM scheduled_messages WHERE status = 'PENDING' AND send_at <= ? ORDER BY send_at ASC LIMIT 20",
    nowIso(),
  );
  let sent = 0;
  for (const row of due) {
    const claimed = await run(
      db,
      "UPDATE scheduled_messages SET status = 'SENDING', attempts = attempts + 1 WHERE id = ? AND status = 'PENDING'",
      row.id,
    );
    if (!claimed) continue;
    let status = 0;
    try {
      const res = await handle(
        new Request(`https://scheduled.internal/api/conversations/${row.conv_id}/messages`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-kp-scheduled": row.sender_id,
            "x-kp-scheduled-nonce": SCHEDULE_NONCE(),
          },
          body: row.body_json,
        }),
        env,
        ctx,
      );
      status = res.status;
    } catch (err) {
      status = err instanceof ApiError ? err.status : 0;
    }
    if (status >= 200 && status < 300) {
      await run(db, "DELETE FROM scheduled_messages WHERE id = ?", row.id);
      sent++;
    } else if ((status >= 400 && status < 500) || Number(row.attempts ?? 0) + 1 >= 10) {
      await run(db, "DELETE FROM scheduled_messages WHERE id = ?", row.id);
    } else {
      await run(db, "UPDATE scheduled_messages SET status = 'PENDING' WHERE id = ?", row.id);
    }
  }
  return sent;
}

/** Owner round 31 (item 29): the shared album id of a multi-photo send.
 *  Only on an IMAGE / image FILE row, only the `alb_<base36/hex>` shape,
 *  at most 40 chars — anything else is dropped (never trusted as-is). */
const ALBUM_ID_RE = /^alb_[A-Za-z0-9_-]{4,36}$/;
function albumId(
  kind: string,
  hasMedia: unknown,
  fileType: string,
  meta: Record<string, unknown>,
): string | null {
  if (kind !== "IMAGE" && !(kind === "FILE" && fileType.startsWith("image/"))) return null;
  if (!hasMedia) return null;
  if (meta.document === true || meta.voice === true) return null;
  const raw = typeof meta.album === "string" ? meta.album : "";
  return ALBUM_ID_RE.test(raw) ? raw : null;
}

/**
 * Owner round 32 (item 17): "View once" — the sender's `meta.viewOnce: true`
 * on a PHOTO or VIDEO message (an inline IMAGE, or an image / video FILE not
 * sent as a document). Anything else (a text, a voice note, a document, a
 * sticker) never carries the flag. The recipient opens it exactly once
 * (POST /api/messages/:id/view), after which the media object is gone for
 * good and the row keeps only `meta.viewOnce` + `meta.viewedAt`.
 */
function viewOnceFlag(
  kind: string,
  hasMedia: unknown,
  fileType: string,
  meta: Record<string, unknown>,
): boolean {
  if (meta.viewOnce !== true) return false;
  if (meta.document === true) return false;
  // r71-20 (owner: "text er khetre o hobe ... double tap korle text ta blur
  // hoye jabe, tap korle reveal hobe, 5 second por delete"): a TEXT row may be
  // view-once too — it arrives veiled, one tap reveals it for five seconds and
  // then it is gone for BOTH sides. Nothing to fetch, so no media is needed.
  if (kind === "TEXT") return meta.voice !== true;
  if (!hasMedia) return false;
  // r71-19b (owner: "lock hoye gele ... double tap korle voice ta view once
  // hisebe jabe ... ekbar play hobe"): a VOICE note may be view-once too — it
  // plays exactly once and is then gone for everyone, the same one-opening
  // rule the photo and the video already follow. A document never is.
  if (meta.voice === true) return kind === "FILE" && fileType.startsWith("audio/");
  return (
    kind === "IMAGE" ||
    (kind === "FILE" && (fileType.startsWith("image/") || fileType.startsWith("video/")))
  );
}

/** A view-once message whose single opening already happened (media gone). */
function viewOnceSpent(meta: { viewOnce?: unknown; viewedAt?: unknown }): boolean {
  return meta.viewOnce === true && typeof meta.viewedAt === "string" && meta.viewedAt.length > 0;
}

/** Owner round 31 (item 27): a voice note's bars. Only with `voice: true`,
 *  integers clamped to 0..100, at most VOICE_WAVEFORM_MAX of them — anything
 *  else (a document, a string, a 10k-entry array) is dropped, not stored. */
const VOICE_WAVEFORM_MAX = 64;
function voiceWaveform(
  meta: Record<string, unknown>,
): { waveform: number[] } | Record<string, never> {
  if (meta.voice !== true || !Array.isArray(meta.waveform) || meta.waveform.length === 0) return {};
  const waveform = meta.waveform.slice(0, VOICE_WAVEFORM_MAX).map((v) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
  });
  return { waveform };
}

/**
 * Owner round 32 (item 21): a reply to a STATUS carries what it answers —
 * `meta.status = { id, kind, text }` — so the bubble can draw a small quote
 * (thumbnail for a photo / video status, the caption for a text one) instead of
 * the "> null" prefix the old client-built body produced. Only on a TEXT
 * message, only for a status that exists, and the shape is rebuilt server-side
 * from the row (the client's copy of kind / text is never trusted). The status
 * id stays valid as a media reference for as long as the status lives; after
 * it expires the quote degrades to its kind label.
 */
async function statusQuote(
  db: D1Database,
  kind: string,
  meta: Record<string, unknown>,
): Promise<{ status: { id: string; kind: string; text: string } } | Record<string, never>> {
  if (kind !== "TEXT") return {};
  const raw = meta.status as { id?: unknown } | undefined;
  const id = typeof raw?.id === "string" ? raw.id.slice(0, 64) : "";
  if (!id) return {};
  const row = await one<{ id: string; kind: string; text: string | null }>(
    db,
    "SELECT id, kind, text FROM statuses WHERE id = ?",
    id,
  );
  if (!row) return {};
  return { status: { id: row.id, kind: row.kind, text: String(row.text || "").slice(0, 80) } };
}

/**
 * Pixel size of an uploaded image, as told by the sender.
 *
 * Why it exists: the chat bubble must be laid out at the photo's real aspect
 * ratio on its FIRST frame. Without it the bubble starts at the generic
 * placeholder size and snaps when the pixels arrive — and that resize cascades
 * layout through the whole LazyColumn exactly while the user is doing their first
 * scroll after a cold start (the "first scroll lags, the second one is smooth"
 * report). The ratio is 8 bytes of metadata that removes a re-layout storm.
 *
 * It is display metadata from an untrusted client, so both numbers are clamped
 * and the pair is dropped unless it is usable — a bad value must never be able to
 * blow up a layout.
 */
function imageDims(
  kind: string,
  hasMedia: unknown,
  meta: Record<string, unknown>,
): { w: number; h: number } | Record<string, never> {
  if (kind !== "IMAGE" && kind !== "FILE") return {};
  if (!hasMedia) return {};
  const w = Math.floor(Number(meta.w));
  const h = Math.floor(Number(meta.h));
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1 || w > 20000 || h > 20000)
    return {};
  return { w, h };
}

/**
 * v163: a video / photo upload may carry a small poster JPEG made from its own
 * first frame (`meta.thumbKey`, uploaded through the ordinary /api/files
 * route). It is what the receiving bubble draws before it has a single byte of
 * the clip, so the key is validated like every other upload key and dropped
 * unless it is usable — a bad value must never reach a message row.
 */
function thumbKeyOf(
  kind: string,
  hasMedia: unknown,
  meta: Record<string, unknown>,
): string | undefined {
  if (kind !== "FILE" || !hasMedia) return undefined;
  const key = typeof meta.thumbKey === "string" ? meta.thumbKey.trim() : "";
  if (!key || key.length > 200) return undefined;
  if (!/^f\/[A-Za-z0-9._-]+$/.test(key)) return undefined;
  return key;
}

function msgFrom(row: MsgRow) {
  const meta = parseJson<{
    name?: string;
    type?: string;
    size?: number;
    clientId?: string;
    voice?: boolean;
    seconds?: number;
    waveform?: number[];
    album?: string;
    edited?: boolean;
    document?: boolean;
    w?: number;
    h?: number;
    status?: { id: string; kind: string; text: string } | string;
    expiresAt?: string;
    otp?: string;
    otpLocked?: number;
    viewOnce?: boolean;
    silent?: boolean;
    magic?: boolean;
    vanish?: boolean;
    vanishStartedAt?: string;
    vanishExpiresAt?: string;
    mentions?: string[];
    viewedAt?: string;
    viewedBy?: string;
  }>(row.meta_json, {});
  // Never return an expired plaintext login code, even in the minute before
  // the scheduled cleanup has erased it from the stored approval card.
  if (
    row.kind === "LOGIN_APPROVAL" &&
    meta.status === "PENDING" &&
    meta.expiresAt &&
    Date.parse(meta.expiresAt) <= Date.now()
  ) {
    delete meta.otp;
    delete meta.otpLocked;
    meta.status = "EXPIRED";
  }
  const imageFile =
    row.kind === "FILE" && String(meta.type || "").startsWith("image/") && meta.document !== true;
  // Owner round 32 (item 17): once a view-once message has been opened its
  // object is deleted and the row stops advertising media at all — no
  // mediaUrl, no fileKey, hasImage false — so no client path (bubble,
  // gallery, forward, notification) can reach for a picture that is gone.
  const spent = viewOnceSpent(meta);
  return {
    id: row.id,
    senderId: row.sender_id,
    // §13.14: the sender's realm as of this message when we have it; clients
    // fall back to the member snapshot for rows older than the column.
    senderRealm: row.sender_realm ?? undefined,
    kind: row.kind,
    body: row.body,
    replyTo: row.reply_to || undefined,
    hasImage: !spent && ((row.kind === "IMAGE" && !!row.media) || imageFile),
    mediaUrl:
      row.kind === "IMAGE" && row.media && !spent ? `/api/messages/${row.id}/media` : undefined,
    // Set only when the sender supplied usable dimensions (see imageDims). The
    // client seeds its ratio cache from these, so even the very first view of a
    // photo on a brand-new device reserves the right box.
    mediaW: meta.w,
    mediaH: meta.h,
    fileKey: row.kind === "FILE" && !spent ? row.media : undefined,
    fileName: meta.name,
    fileType: meta.type,
    fileSize: meta.size,
    meta: Object.keys(meta).length ? meta : undefined,
    clientId: meta.clientId,
    deliveredAt: row.delivered_at ? row.delivered_at : undefined,
    createdAt: row.created_at,
    edited: !!meta.edited,
    // Owner round 32 (item 17): view-once state — `viewOnce` marks the
    // message, `viewedAt` (+ who) is set by the single opening. The sender's
    // bubble reads "Opened" from it; the recipient's reads "Photo · View once"
    // until they tap, then "Opened".
    viewOnce: meta.viewOnce === true ? true : undefined,
    viewedAt: spent ? meta.viewedAt : undefined,
    viewedBy: spent ? meta.viewedBy : undefined,
  };
}

type StatusRow = {
  id: string;
  user_id: string;
  kind: string;
  text: string | null;
  bg_style: string | null;
  media: string | null;
  meta_json: string | null;
  created_at: string;
  expires_at: string;
};

type CallRow = {
  id: string;
  conv_id: string | null;
  caller_id: string;
  callee_id: string;
  kind: string;
  status: string;
  offer_sdp: string | null;
  answer_sdp: string | null;
  started_at: string | null;
  reoffer_sdp?: string | null;
  reoffer_from?: string | null;
  reanswer_sdp?: string | null;
  media_json?: string | null;
  ended_at: string | null;
  created_at: string;
  reached_at?: string | null;
};

function callFrom(row: CallRow, uid: string, other: UserRow | null, light = false) {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    incoming: row.callee_id === uid,
    // r69: the pair conversation this call belongs to. The callee's app checks
    // its CALL mute against it — the engine's poll of /active is a second road
    // to a ring besides the relay + push.
    conversationId: row.conv_id,
    callerId: row.caller_id,
    calleeId: row.callee_id,
    offerSdp: row.offer_sdp,
    answerSdp: row.answer_sdp,
    reofferSdp: row.reoffer_sdp ?? undefined,
    reofferFrom: row.reoffer_from ?? undefined,
    reanswerSdp: row.reanswer_sdp ?? undefined,
    // Owner round 31 item 19: what each side is sending right now —
    // { [userId]: { camera: boolean, screen: boolean } }. The other phone
    // reads its peer's entry to tell a screen share from a camera.
    media: parseJson<Record<string, unknown>>(row.media_json ?? null, {}),
    startedAt: row.started_at,
    endedAt: row.ended_at,
    createdAt: row.created_at,
    // r84-5: online OR push-reached - the caller's "Ringing…" text no longer
    // waits for the callee's app to be open (CallScreens' otherOnline).
    other: other
      ? userFrom(other, onlineNow(other) || row.reached_at != null, light, CONTACT_VIEW)
      : null,
  };
}

// History rows are display-only. SDP belongs to the live signalling routes;
// returning four large SDP documents for each of up to 100 rows made this
// endpoint ~19x larger and dominated Calls-tab startup on mobile networks.
// `other` is also LIGHT (avatarUrl:null + avatarRef, no 200KB data-URI per
// row), so a 100-call history is a tiny payload and the client renders each
// avatar from its persistent per-version cache instead of re-transferring and
// re-parsing hundreds of KB (the "call history laggy / avatar reloads on
// scroll" bug). Live /api/calls/active + start-call responses keep the full
// shape (light=false).
function callHistoryFrom(row: CallRow, uid: string, other: UserRow | null) {
  const { offerSdp, answerSdp, reofferSdp, reofferFrom, reanswerSdp, media, ...history } = callFrom(
    row,
    uid,
    other,
    true,
  );
  return history;
}

/**
 * Owner round 32 (item 5b): the wire shape of a GROUP call. Same keys the
 * app's CallUi reads for a 1:1 call (id/kind/status/incoming/callerId/
 * startedAt/…) plus `group: true`, the group's `title` + `avatarRef`, and
 * `participants` — every member with their state, so the call screens can
 * draw who is on and the mesh knows whom to offer to. `other` is the
 * STARTER (the ring card / Telecom line shows their name); calleeId = "".
 */
async function groupCallFrom(db: D1Database, row: CallRow, uid: string, light = false) {
  const members = await callMembers(db, row.id);
  const conv = row.conv_id
    ? await one<{
        title: string | null;
        avatar_url: string | null;
        avatar_version: number | null;
        private_group: number | null;
      }>(
        db,
        "SELECT title, avatar_url, avatar_version, private_group FROM conversations WHERE id = ?",
        row.conv_id,
      )
    : null;
  const users = light
    ? new Map<string, UserRow>()
    : await usersById(
        db,
        members.map((m) => m.user_id),
      );
  const mine = members.find((m) => m.user_id === uid);
  const starter = users.get(row.caller_id) ?? null;
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    group: true,
    conversationId: row.conv_id,
    title: conv?.title || "Group",
    avatarRef:
      conv?.avatar_url && row.conv_id ? `g:${row.conv_id}@v${conv.avatar_version ?? 0}` : null,
    // A private group's call is capture-blocked on every phone (item 5a rule).
    privateGroup: Number(conv?.private_group ?? 0) === 1,
    incoming: row.caller_id !== uid,
    callerId: row.caller_id,
    calleeId: "",
    myState: mine?.state ?? null,
    participants: members.map((m) => ({
      id: m.user_id,
      state: m.state,
      joinedAt: m.joined_at,
      user: light
        ? null
        : (() => {
            const u = users.get(m.user_id);
            return u ? userFrom(u, onlineNow(u), true, CONTACT_VIEW) : null;
          })(),
    })),
    media: parseJson<Record<string, unknown>>(row.media_json ?? null, {}),
    startedAt: row.started_at,
    endedAt: row.ended_at,
    createdAt: row.created_at,
    other: starter ? userFrom(starter, onlineNow(starter), true, CONTACT_VIEW) : null,
  };
}

/**
 * After a member leaves / declines: end the row when fewer than two members
 * are still on it. A ring nobody answered that the starter cancelled is a
 * MISSED group call (bubble + state for the rung members); a call that had
 * started ends normally with its duration. Returns true when the row ended.
 */
async function settleGroupCall(env: Env, db: D1Database, ctx: ExecutionContext, callId: string) {
  const row = await one<CallRow>(db, "SELECT * FROM calls WHERE id = ?", callId);
  if (!row || (row.status !== "RINGING" && row.status !== "ACTIVE")) return false;
  const members = await callMembers(db, callId);
  const joined = members.filter((m) => m.state === "JOINED").length;
  const ringing = members.filter((m) => m.state === "RINGING").length;
  // Someone still talking with someone, or the starter still waiting on a
  // ring: the call goes on.
  if (joined >= 2 || (joined >= 1 && ringing > 0)) return false;
  const gaveUp = !row.started_at;
  const next = gaveUp ? "MISSED" : "ENDED";
  const changed = await run(
    db,
    "UPDATE calls SET status = ?, ended_at = ? WHERE id = ? AND status IN ('RINGING', 'ACTIVE')",
    next,
    nowIso(),
    callId,
  );
  if (changed === 0) return false;
  await run(
    db,
    "UPDATE call_members SET state = ? WHERE call_id = ? AND state IN ('RINGING', 'JOINED')",
    gaveUp ? "MISSED" : "LEFT",
    callId,
  );
  // A ring cut inside the anti-phantom window never showed anywhere: no
  // bubble, no missed-call card.
  if (!gaveUp || Date.now() - Date.parse(row.created_at) >= PHANTOM_RING_MS) {
    await logGroupCallEvent(db, callId, next);
    if (gaveUp) {
      ctx.waitUntil(
        notifyMissedGroupCall(
          env,
          db,
          row,
          members.filter((m) => m.state === "RINGING").map((m) => m.user_id),
        ),
      );
    }
  }
  ctx.waitUntil(broadcastCallEvent(env, callId, { type: "call", callId, status: next }));
  return true;
}

async function hiddenJson(db: D1Database, convId: string) {
  const row = await one<{ hidden_json: string }>(
    db,
    "SELECT hidden_json FROM conversations WHERE id = ?",
    convId,
  );
  return row?.hidden_json ?? "{}";
}

type ConvRow = {
  id: string;
  kind: string;
  title: string | null;
  owner_id: string | null;
  created_at: string;
  last_message_at: string | null;
  last_message: string | null;
  /** Owner round 32 (item 28): delivered_at of the newest message (filled by
   *  the list route, not a column) — the list row's own-message tick. */
  last_message_delivered_at?: string | null;
  last_message_sender_id?: string | null;
  /** r66: per-request opaque preview; not a database column. */
  preview_row?: ConvPreviewRow | null;
  disappear_seconds: number | null;
  theme: string | null;
  hidden_json?: string | null;
  avatar_url?: string | null;
  avatar_version?: number | null;
  /** Owner round 32 (item 38): who opened this 1:1 chat unasked; NULL = accepted. */
  request_from?: string | null;
  /** Owner round 32 (item 5): 1 = private group (no gallery / recording / adds). */
  private_group?: number | null;
  /** Newest messages rowid in the conversation; only the list query selects it. */
  max_row?: number | null;
};

/**
 * Where a member's "delete chat" cut off.
 *
 * Older rows stored a bare epoch-ms number, and comparing message timestamps
 * against it lost messages: `created_at` is only millisecond-resolution, so a
 * message written in the same millisecond as the delete fell on the wrong side
 * of `created_at > watermark` and disappeared. `row` is the messages rowid the
 * chat was deleted at, which is strictly monotonic, so `rowid > row` has no
 * boundary to get wrong. Legacy numeric watermarks are still honoured by
 * timestamp, since they cannot be converted.
 */
type Watermark = { row: number; at: string };
type HiddenMap = Record<string, Watermark | number>;

/** The watermark for one member, or null when the chat was never deleted. */
/**
 * Cheap change-marker for polling: clients send back the last marker they
 * saw and get `unchanged: true` instead of the full payload when nothing
 * moved. Computed from data the handler already has in memory.
 */
function hashSig(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // The 32-bit digest alone was a real (if rare) way to make a poll answer
  // `unchanged: true` after a genuine edit: two different payloads could hash
  // identically. Length is free to include and cannot collide with a different
  // payload of a different size, which covers the realistic case.
  return `${(h >>> 0).toString(36)}.${input.length.toString(36)}`;
}

function watermarkFor(hidden: HiddenMap, uid: string): Watermark | null {
  const raw = hidden[uid];
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "number") return raw > 0 ? { row: -1, at: new Date(raw).toISOString() } : null;
  return typeof raw.row === "number" ? raw : null;
}

/**
 * r68-7: is this chat deleted FOR THIS MEMBER right now?
 *
 * The list route has always known how to answer (and skips such a row), but the
 * DETAIL route had no idea — and the app merges the one conversation it fetches
 * back into its list on every `conv` poke, so a just-deleted chat could be put
 * straight back by the app itself. One rule, both callers; a newer message (or a
 * later reply) makes the answer false, which is exactly how the chat comes back.
 */
async function convHiddenFor(
  db: D1Database,
  conv: { id: string; kind: string; hidden_json?: string | null; last_message_at?: string | null },
  uid: string,
): Promise<boolean> {
  if (conv.kind !== "SOLO") return false;
  const mark = watermarkFor(parseJson<HiddenMap>(conv.hidden_json ?? "{}", {}), uid);
  if (!mark) return false;
  if (mark.row >= 0) {
    const row = await one<{ max_row: number | null }>(
      db,
      "SELECT MAX(rowid) AS max_row FROM messages WHERE conv_id = ?",
      conv.id,
    );
    return Number(row?.max_row ?? 0) <= mark.row;
  }
  const lastAt = conv.last_message_at ? Date.parse(conv.last_message_at) : 0;
  // <= would keep a same-millisecond reply hidden (the round-13 data-loss bug);
  // equal counts as newer.
  return !lastAt || lastAt < Date.parse(mark.at);
}

type ConvMemberRow = {
  conv_id?: string;
  user_id: string;
  nickname?: string | null;
  role: string;
  muted: number;
  // r69: which half of the mute the member chose (see the mute route).
  muted_call?: number | null;
  muted_msg?: number | null;
  unread: number;
  last_read_at: string | null;
  hidden?: number | null;
  hidden_key?: string | null;
  // r71-18: the chat-privacy switches (see the schema comment).
  priv_shot?: number | null;
  priv_rec?: number | null;
  priv_save?: number | null;
  // r76-18: the Allow Screenshot / Allow Screen Record switches (NULL =
  // the member's profile defaults).
  priv_allow_shot?: number | null;
  priv_allow_rec?: number | null;
  priv_read_receipts?: number | null;
};

const CONV_COLS =
  "id, kind, title, owner_id, created_at, last_message_at, last_message, disappear_seconds, theme, hidden_json, avatar_url, avatar_version, request_from, private_group";
const MEMBER_COLS =
  "conv_id, user_id, role, muted, unread, last_read_at, hidden, hidden_key, muted_call, muted_msg, priv_shot, priv_rec, priv_save, priv_allow_shot, priv_allow_rec, priv_read_receipts";

/** r66: preview uses the existing newest-row query, never one fetch per chat. */
type ConvPreviewRow = Pick<
  MsgRow,
  "id" | "conv_id" | "sender_id" | "kind" | "body" | "meta_json" | "created_at" | "delivered_at"
> & {
  msg_row: number;
  unread_sample: string | null;
};
const CONV_PREVIEW_COLS =
  "m.id, m.rowid AS msg_row, m.conv_id, m.sender_id, m.delivered_at, m.kind, m.body, m.meta_json, m.created_at";
// Only unread chats sample metadata, at most the newest 32 rows. Never walk
// an entire history to label a backlog: incomplete/mixed samples say messages.
// Both list and realtime detail use this in their ALREADY-existing statement.
export const UNREAD_PREVIEW_SAMPLE = `CASE WHEN viewer_member.unread BETWEEN 1 AND 32 THEN (
  SELECT json_group_array(json_object('kind', recent.kind, 'meta_json', recent.meta_json))
  FROM (
    SELECT kind, meta_json FROM messages
    WHERE conv_id = m.conv_id
      AND sender_id != viewer_member.user_id
      AND kind != 'DELETED'
      AND created_at > COALESCE(viewer_member.last_read_at, '')
    ORDER BY created_at DESC, rowid DESC LIMIT 32
  ) recent
) ELSE NULL END`;

/**
 * The list route supplies at most 44 conversation ids through json_each. Keep
 * that virtual table as the outer loop: a plain JOIN lets SQLite reorder to
 * members → messages by conv_id and scan every message in each chat just to
 * test one rowid. CROSS JOIN is a deliberate optimizer barrier; D1's plan must
 * be `SEARCH m USING INTEGER PRIMARY KEY (rowid=?)` for each requested preview.
 */
export const CONV_LIST_PREVIEW_QUERY = `SELECT ${CONV_PREVIEW_COLS}, ${UNREAD_PREVIEW_SAMPLE} AS unread_sample
  FROM json_each(?) j
  CROSS JOIN messages m ON m.rowid = (
    SELECT rowid FROM messages
    WHERE conv_id = json_extract(j.value, '$.id')
      AND created_at = json_extract(j.value, '$.at') AND kind != 'DELETED'
    ORDER BY rowid DESC LIMIT 1
  )
  JOIN members viewer_member ON viewer_member.conv_id = m.conv_id AND viewer_member.user_id = ?`;

function previewCategory(row: Pick<MsgRow, "kind" | "meta_json">): string {
  const meta = parseJson<Record<string, unknown>>(row.meta_json, {});
  if (row.kind === "IMAGE") return "photo";
  if (row.kind === "VIDEO") return "video";
  if (row.kind === "AUDIO") return "voice";
  if (row.kind === "STICKER") return "sticker";
  if (row.kind === "CONTACT") return "contact";
  if (row.kind === "LOCATION") return "location";
  if (row.kind === "CALL") return "call";
  if (row.kind === "FILE") {
    if (meta.voice === true) return "voice";
    if (meta.document !== true) {
      const mime = String(meta.type || "");
      if (mime.startsWith("image/")) return "photo";
      if (mime.startsWith("video/")) return "video";
      if (mime.startsWith("audio/")) return "voice";
    }
    return "document";
  }
  return "message";
}

function unreadPreviewKind(conv: ConvRow, unread: number): string {
  if (unread <= 0 || unread > 32) return "message";
  const sample = parseJson<Array<Pick<MsgRow, "kind" | "meta_json">>>(
    conv.preview_row?.unread_sample,
    [],
  );
  if (!Array.isArray(sample) || sample.length !== unread) return "message";
  const kinds = new Set(sample.map(previewCategory));
  return kinds.size === 1 ? [...kinds][0]! : "message";
}

function conversationPreview(conv: ConvRow, uid: string) {
  const row = conv.preview_row;
  if (!row || row.kind === "DELETED") return null;
  const cut =
    conv.kind === "SOLO" ? watermarkFor(parseJson<HiddenMap>(conv.hidden_json, {}), uid) : null;
  if (
    cut &&
    (cut.row >= 0 ? row.msg_row <= cut.row : Date.parse(row.created_at) < Date.parse(cut.at))
  )
    return null;
  if (
    Number(conv.disappear_seconds) > 0 &&
    Date.parse(row.created_at) + Number(conv.disappear_seconds) * 1000 <= Date.now()
  )
    return null;
  const meta = parseJson<Record<string, unknown>>(row.meta_json, {});
  if (typeof meta.vanishExpiresAt === "string" && Date.parse(meta.vanishExpiresAt) <= Date.now())
    return null;
  if (viewOnceSpent(meta)) return null;
  const once = meta.viewOnce === true;
  return {
    id: row.id,
    kind: row.kind,
    category: previewCategory(row),
    createdAt: row.created_at,
    // An intact envelope can be opened locally. View-once never exposes a
    // caption or file pointer here, even to the sender.
    body: once
      ? null
      : row.body?.startsWith(E2EE_PREFIX)
        ? row.body
        : stripBoldMarkers(row.body || "").slice(0, 120),
    viewOnce: once,
  };
}

/** Placeholder list for an IN(...) clause. */
const inSql = (n: number) => Array.from({ length: n }, () => "?").join(",");

/**
 * Keeps an IN(...) clause inside D1's bound-parameter limit.
 *
 * D1 enforces a hard cap of 100 bound parameters per statement (SQLite's
 * default is 999, but D1 lowered it). Two-sided block-check queries use
 * 2 + 2n binds, so n=44 is the safe ceiling (2 + 2*44 = 90, leaving
 * 10 slots of headroom). One-sided IN queries can use up to ~90.
 *
 * The old default of 200 meant a group with 51+ members or a user with
 * 101+ conversations hit `7500 too many SQL variables` on every hot
 * route — and CI never caught it because the test harness uses
 * better-sqlite3 (limit 999).
 */
function chunked<T>(items: T[], size = 44): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Every user referenced by a set of member rows, in one pass. */
/** Only the newest row owns the chat-list preview, so a guarded rewrite here
 *  can never clobber a message that arrived after the one being edited. */
async function syncPreviewAfterEdit(db: D1Database, msg: MsgRow, body: string) {
  const conv = await one<{ last_message_at: string | null }>(
    db,
    "SELECT last_message_at FROM conversations WHERE id = ?",
    msg.conv_id,
  );
  if (!conv || conv.last_message_at !== msg.created_at) return;
  await run(
    db,
    "UPDATE conversations SET last_message = ? WHERE id = ?",
    // The NEW text — the caller still holds the pre-edit row, so reading
    // `msg.body` here would rewrite the preview with exactly what was there.
    // E2EE (owner round 64): a re-sealed body keeps the neutral preview label,
    // never a byte of the envelope.
    previewOf({ ...msg, body }),
    msg.conv_id,
  );
}

/**
 * Round 27: an unsent message VANISHES (owner rule) — so the chat list must
 * not keep advertising it. Two things used to stick:
 *  - the badge: `members.unread` was bumped on send and never taken back, so
 *    "sent 2, unsent both" left the recipient with a 2 on a chat that opens
 *    empty;
 *  - the preview: the literal "Message deleted" stayed as the row's text.
 * Now every member who has not read past the row gives the count back (floor
 * 0), and when the row was the newest one the preview + order fall back to
 * the previous visible message — or clear entirely when nothing is left.
 */
async function syncPreviewAfterDelete(db: D1Database, row: MsgRow) {
  await run(
    db,
    `UPDATE members SET unread = MAX(unread - 1, 0)
      WHERE conv_id = ? AND user_id != ? AND (last_read_at IS NULL OR last_read_at < ?)`,
    row.conv_id,
    row.sender_id,
    row.created_at,
  );
  const now = nowIso();
  const newest = await one<{ created_at: string; rowid: number }>(
    db,
    `SELECT created_at, rowid FROM messages
      WHERE conv_id = ? AND kind != 'DELETED'
        AND (json_extract(meta_json, '$.vanishExpiresAt') IS NULL
             OR json_extract(meta_json, '$.vanishExpiresAt') > ?)
      ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    row.conv_id,
    now,
  );
  const deletedRowid = Number(row.rowid ?? 0);
  // Deleting an older row must not roll the chat preview backwards. Timestamps
  // are millisecond-resolution, so rowid is the required same-time tie-breaker.
  if (
    newest &&
    (newest.created_at > row.created_at ||
      (newest.created_at === row.created_at && (deletedRowid === 0 || newest.rowid > deletedRowid)))
  )
    return;

  const prev = await one<MsgRow & { rowid: number }>(
    db,
    `SELECT *, rowid AS rowid FROM messages
      WHERE conv_id = ? AND kind != 'DELETED'
        AND (created_at < ? OR (created_at = ? AND rowid < ?))
        AND (json_extract(meta_json, '$.vanishExpiresAt') IS NULL
             OR json_extract(meta_json, '$.vanishExpiresAt') > ?)
      ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    row.conv_id,
    row.created_at,
    row.created_at,
    deletedRowid || Number.MAX_SAFE_INTEGER,
    now,
  );
  // Guard the write against a new send racing the recomputation. If a newer
  // visible row appeared after the SELECT, leave its own preview untouched.
  await run(
    db,
    `UPDATE conversations
        SET last_message = ?, last_message_at = ?
      WHERE id = ? AND NOT EXISTS (
        SELECT 1 FROM messages
         WHERE conv_id = ? AND kind != 'DELETED'
           AND (json_extract(meta_json, '$.vanishExpiresAt') IS NULL
                OR json_extract(meta_json, '$.vanishExpiresAt') > ?)
           AND (created_at > ? OR (created_at = ? AND rowid > ?))
      )`,
    prev ? previewOf(prev) : null,
    prev ? prev.created_at : null,
    row.conv_id,
    row.conv_id,
    now,
    prev?.created_at ?? "",
    prev?.created_at ?? "",
    Number(prev?.rowid ?? 0),
  );
}

async function expireVanishMessage(env: Env, db: D1Database, row: MsgRow): Promise<boolean> {
  const now = nowIso();
  const deleted = await run(
    db,
    `DELETE FROM messages WHERE id = ? AND kind = 'TEXT'
      AND json_extract(meta_json, '$.vanish') = 1
      AND json_extract(meta_json, '$.vanishExpiresAt') <= ?`,
    row.id,
    now,
  );
  if (!deleted) return false;
  await syncPreviewAfterDelete(db, row);
  const marker = { id: row.id, senderId: row.sender_id, kind: "VANISHED" };
  await Promise.all([
    afterMessageChanged(env, db, row.conv_id, marker),
    broadcastRoomEvent(env, `user:${row.sender_id}`, {
      type: "conv",
      conversationId: row.conv_id,
    }),
  ]);
  return true;
}

async function sweepExpiredVanishMessages(env: Env, db: D1Database): Promise<number> {
  const rows = await all<MsgRow>(
    db,
    `SELECT *, rowid AS rowid FROM messages
      WHERE kind = 'TEXT' AND json_extract(meta_json, '$.vanish') = 1
        AND json_extract(meta_json, '$.vanishExpiresAt') <= ?
      ORDER BY json_extract(meta_json, '$.vanishExpiresAt'), rowid LIMIT 200`,
    nowIso(),
  );
  let removed = 0;
  for (const row of rows) {
    if (await expireVanishMessage(env, db, row)) removed++;
  }
  return removed;
}

/**
 * Round 27: R2 garbage collection. Nothing in the worker ever called
 * `MEDIA.delete` — an unsent photo, a deleted status and every one of the
 * 24h-expired video statuses (25 MB each) stayed in the bucket forever.
 *
 * A key may be referenced from more than one row (forwarded file, the same
 * upload attached twice), so an object is removed only when NO live message
 * and NO status still points at it. Data-URL media (`data:`) is inline in the
 * row and has nothing to collect. Best-effort: a failed delete is a leak, not
 * an error for the user — callers run this inside `ctx.waitUntil`.
 */
/**
 * R2 multipart (v163). The binding supports it — createMultipartUpload /
 * resumeMultipartUpload / uploadPart / complete / abort — but the pinned
 * workers-types build predates those declarations, so they are described here
 * instead of being left out of the app.
 */
interface R2MultipartUploadLike {
  uploadId: string;
  uploadPart(
    partNumber: number,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string,
  ): Promise<{ partNumber: number; etag: string }>;
  complete(parts: Array<{ partNumber: number; etag: string }>): Promise<{ size?: number }>;
  abort(): Promise<void>;
}
interface R2MultipartCapable {
  createMultipartUpload(
    key: string,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<R2MultipartUploadLike>;
  resumeMultipartUpload(key: string, uploadId: string): R2MultipartUploadLike;
}

/** The bucket, seen as the multipart-capable binding. */
function mpu(env: Env): R2MultipartCapable {
  return env.MEDIA as unknown as R2MultipartCapable;
}

/** A byte count the user can read in a refusal ("2 GB is the most…"). */
function describeLimit(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${Math.round(bytes / (1024 * 1024 * 1024))} GB`;
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

/**
 * v163: multipart sessions that were abandoned (app killed mid-upload, network
 * gone for good) hold R2 parts forever. A day is far longer than any real
 * upload; the row and the parts both go.
 */
async function sweepStaleUploads(env: Env, db: D1Database): Promise<number> {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const rows = await all<{ id: string; key: string; upload_id: string }>(
    db,
    "SELECT id, key, upload_id FROM uploads WHERE created_at < ? LIMIT 50",
    cutoff,
  );
  if (!rows.length) return 0;
  for (const r of rows) {
    if (env.MEDIA) {
      await mpu(env)
        .resumeMultipartUpload(r.key, r.upload_id)
        .abort()
        .catch(() => undefined);
    }
    await run(db, "DELETE FROM uploads WHERE id = ?", r.id);
  }
  return rows.length;
}

async function collectOrphanedMedia(env: Env, db: D1Database, keys: Array<string | null>) {
  const bucket = env.MEDIA;
  const candidates = [...new Set(keys.filter((k): k is string => !!k && !k.startsWith("data:")))];
  let removed = 0;
  for (const key of candidates) {
    try {
      const inMessages = await one(db, "SELECT 1 AS x FROM messages WHERE media = ? LIMIT 1", key);
      if (inMessages) continue;
      const inStatuses = await one(db, "SELECT 1 AS x FROM statuses WHERE media = ? LIMIT 1", key);
      if (inStatuses) continue;
      if (bucket) await bucket.delete(key);
      await run(db, "DELETE FROM files WHERE key = ?", key);
      removed++;
    } catch {
      // leave it for the next pass
    }
  }
  return removed;
}

/**
 * Daily sweep of single-POST `files` rows (`conv_id IS NULL`) that were never
 * attached to a message or status after 24 hours.
 */
export async function sweepUnattachedFiles(
  env: Env,
  db: D1Database,
  now = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - 86_400_000).toISOString();
  const rows = await all<{ key: string }>(
    db,
    "SELECT key FROM files WHERE conv_id IS NULL AND created_at < ? LIMIT 100",
    cutoff,
  );
  if (!rows.length) return 0;
  return collectOrphanedMedia(
    env,
    db,
    rows.map((r) => r.key),
  );
}

/**
 * Round 27: expired statuses used to be a bare `DELETE FROM statuses`, which
 * left their view rows and — for photo/video statuses — the R2 object behind
 * forever. Collect the keys first, then drop rows + views, then GC the bucket.
 * Bounded per pass (the sweep runs at most once a minute per isolate).
 */
async function sweepExpiredStatuses(env: Env, db: D1Database): Promise<number> {
  const now = nowIso();
  const expired = await all<{ id: string; media: string | null }>(
    db,
    "SELECT id, media FROM statuses WHERE expires_at < ? LIMIT 200",
    now,
  );
  if (!expired.length) return 0;
  for (const group of chunked(expired.map((s) => s.id))) {
    await run(db, `DELETE FROM status_views WHERE status_id IN (${inSql(group.length)})`, ...group);
    await run(db, `DELETE FROM statuses WHERE id IN (${inSql(group.length)})`, ...group);
  }
  await collectOrphanedMedia(
    env,
    db,
    expired.map((s) => s.media),
  );
  return expired.length;
}

function mentionsUsername(body: string, username: string): boolean {
  if (!body || !username) return false;
  // A URL path/query can contain `@username`; it is not a chat mention and
  // must not bypass a muted group through the mention-alert exception.
  const withoutUrls = body.replace(/(?:https?:\/\/|www\.)[^\s<>"']+/gi, " ");
  const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9_])@${escaped}(?![A-Za-z0-9_])`, "i").test(withoutUrls);
}

/** Remove supported bold markers from safe previews; clients format the full body. */
function stripBoldMarkers(body: string): string {
  return body.replace(/\*{1,2}([^*\n]+?)\*{1,2}/g, "$1");
}

/** Chat-list preview text for a stored row — mirrors what the send path writes. */
function previewOf(row: MsgRow): string {
  // E2EE (owner round 64): a sealed body is an opaque envelope — server-side
  // previews stay neutral; only the receiving device can open it.
  const e2ee = !!row.body && row.body.startsWith(E2EE_PREFIX);
  const meta = parseJson<{
    name?: string;
    type?: string;
    voice?: boolean;
    document?: boolean;
    viewOnce?: boolean;
  }>(row.meta_json, {});
  // Owner round 32 (item 17): a view-once photo / video says so in the chat
  // list and in the push — never a caption, never a thumbnail.
  const once = meta.viewOnce === true ? " · View once" : "";
  // r71-20: a view-once TEXT never shows its body — the chat list and the push
  // say "Message · View once" instead (a list preview would reveal it without
  // the tap the whole feature is built on).
  if (once && row.kind === "TEXT") return `Message${once}`;
  switch (row.kind) {
    case "STICKER":
      return "Sticker";
    case "IMAGE":
      return once ? `Photo${once}` : e2ee ? "Photo" : stripBoldMarkers(row.body || "Photo");
    case "VIDEO":
      return e2ee ? "Video" : stripBoldMarkers(row.body || "Video");
    case "FILE": {
      if (row.body && !once && !e2ee) return stripBoldMarkers(row.body);
      // r71-19b: a view-once voice note says so, exactly like the photo /
      // video previews — the chat list and the push never leak its content.
      if (meta.voice) return `Voice message${once}`;
      // Owner round 32 (item 35): media picked as media reads as what it is;
      // only a Document keeps its file name (the bubble draws it as a file row).
      const type = String(meta.type || "");
      if (meta.document !== true) {
        // r76-26 (owner: "ami jokhon gif pathai ... opponent er notification
        // a Photo lekha ase ... GIF dekhabe"): a GIF moves - it is not a still
        // photo - so the push (and every preview built from this word) says
        // GIF. Must stay above the generic image/ branch.
        if (type === "image/gif") return `GIF${once}`;
        if (type.startsWith("image/")) return `Photo${once}`;
        if (type.startsWith("video/")) return `Video${once}`;
        if (type.startsWith("audio/")) return `Voice message${once}`;
      }
      // Owner round 33 (item 12): a document reads "Document" in the chat
      // list and in the push — never its file name (the bubble shows that).
      return "Document";
    }
    case "CALL":
      return row.body || "Call";
    default:
      return e2ee ? E2EE_PREVIEW : stripBoldMarkers(row.body || "Message").slice(0, 120);
  }
}

/** Owner round 31 (item 18): profile fan-out — every user who shares a
 *  conversation with `uid` gets one {type:"profile", userId} frame on their
 *  user channel. Best-effort; the poll paths still catch up. */
async function fanOutProfileChange(env: Env, db: D1Database, uid: string) {
  try {
    const peers = await all<{ user_id: string }>(
      db,
      `SELECT DISTINCT m2.user_id FROM members m1
         JOIN members m2 ON m2.conv_id = m1.conv_id AND m2.user_id != m1.user_id
        WHERE m1.user_id = ? LIMIT 500`,
      uid,
    );
    // The user's own other devices refresh too.
    await broadcastRoomEvent(env, `user:${uid}`, { type: "profile", userId: uid, self: true });
    for (const p of peers) {
      await broadcastRoomEvent(env, `user:${p.user_id}`, { type: "profile", userId: uid });
    }
  } catch {
    /* best-effort */
  }
}

/** Owner round 31 (item 18): a group's name / picture / theme / timer changed —
 *  every member's list + open chat learns immediately. */
async function fanOutConversationChange(env: Env, db: D1Database, convId: string) {
  try {
    await broadcastRoomEvent(env, convId, { type: "conv", conversationId: convId });
    for (const m of await membersOf(db, convId)) {
      const id = (m as { user_id: string }).user_id;
      await broadcastRoomEvent(env, `user:${id}`, { type: "conv", conversationId: convId });
    }
  } catch {
    /* best-effort */
  }
}

/** Edit/delete fan-out: the room for the open chat, `user:<id>` for everyone's
 *  chat LIST (a client on the list screen is not joined to any chat room, so a
 *  room broadcast alone leaves the stale preview until the next foreground). */
/** Owner round 34 (item 15): one requester's UNBLOCK_ASK cards, gone without
 *  a tombstone. The rows are hard-deleted (the request itself lives in
 *  unblock_requests, not in the thread) and each id goes out as a DELETED
 *  frame so open chats drop the card instead of tombstoning it (ChatScreen
 *  checks the previous kind first). Preview + unread are recomputed the
 *  same way a delete recomputes them. */
async function clearAskCards(env: Env, db: D1Database, convId: string, requesterId: string) {
  const rows = await all<MsgRow>(
    db,
    "SELECT *, rowid AS rowid FROM messages WHERE conv_id = ? AND kind = 'UNBLOCK_ASK' AND sender_id = ?",
    convId,
    requesterId,
  );
  if (!rows.length) return;
  await run(
    db,
    "DELETE FROM messages WHERE conv_id = ? AND kind = 'UNBLOCK_ASK' AND sender_id = ?",
    convId,
    requesterId,
  );
  for (const row of rows) {
    await syncPreviewAfterDelete(db, row);
    await afterMessageChanged(env, db, convId, {
      id: row.id,
      senderId: row.sender_id,
      kind: "DELETED",
    });
  }
}

async function afterMessageChanged(env: Env, db: D1Database, convId: string, message: unknown) {
  await broadcastRoomEvent(env, convId, { type: "message", conversationId: convId, message });
  try {
    for (const m of await membersOf(db, convId)) {
      const id = (m as { user_id: string }).user_id;
      if (id !== String((message as { senderId?: string })?.senderId ?? "")) {
        await broadcastRoomEvent(env, `user:${id}`, { type: "conv", conversationId: convId });
      }
    }
  } catch {
    // list poke is best-effort: the poll path still catches up
  }
}

async function usersById(db: D1Database, userIds: string[]) {
  const map = new Map<string, UserRow>();
  for (const group of chunked([...new Set(userIds.filter(Boolean))])) {
    for (const u of await all<UserRow>(
      db,
      `SELECT * FROM users WHERE id IN (${inSql(group.length)})`,
      ...group,
    )) {
      map.set(u.id, u);
    }
  }
  return map;
}

function buildConvDetail(
  conv: ConvRow,
  memberRows: ConvMemberRow[],
  users: Map<string, UserRow>,
  uid: string,
  // The chat LIST is the hottest endpoint in the app (polled every 2s with
  // the socket down) — there avatars go as a tiny avatarRef and the client
  // fetches each data-URI once per version from /api/users/:id/avatar.
  // Opening a conversation is a one-off call, so it keeps the full shape.
  light = false,
  // Owner round 34 (item 15): the block wall. `ids` walls the 1:1 member
  // shapes (see below); the directional flags ride the detail so the app
  // can tell "I blocked them" from "they blocked me" + whether this
  // side already spent its one Request Unblock for the current block.
  block: { ids?: Set<string>; byMe?: boolean; me?: boolean; asked?: boolean } = {},
) {
  const members = [];
  let other = null;
  let meMuted = false;
  // r69: the two halves of the mute (see the mute route) — they ride the row
  // so the app can draw the glyph, hide the call buttons and open its chooser
  // on the right state.
  let meMutedCall = false;
  let meMutedMsg = false;
  let meHidden = false;
  let meHiddenKey: string | null = null;
  // r71-18: my own three switches, plus — for a 1:1 chat — whether THEY allow
  // me to save what they send here (their `priv_save`).
  let meShot = false;
  let meRec = false;
  let meSave = true;
  let meAllowShot = true;
  let meAllowRec = false;
  let otherSave: boolean | null = null;
  let otherAllowShot = true;
  let otherAllowRec = true;
  let unread = 0;
  // Direct-chat receipts retain mutual privacy. Groups expose read times per
  // member: a member who opted out has their own timestamp hidden, while other
  // opted-in members remain visible to everyone.
  const solo = conv.kind === "SOLO";
  const meMember = memberRows.find((row) => row.user_id === uid);
  const meReceipts = readReceiptsOnForChat(meMember);
  for (const row of memberRows) {
    const user = users.get(row.user_id);
    if (!user) continue;
    // Owner round 32 (item 38): a pending request is a stranger's chat — no
    // contacts-only fields (last seen, number, picture) until Accept.
    const view: Viewer =
      row.user_id === uid ? SELF_VIEW : solo && !conv.request_from ? CONTACT_VIEW : {};
    const shaped = userFrom(user, onlineNow(user), light, view);
    // Owner round 32 (item 38): last seen / online wait for Accept — at
    // every privacy level, both directions.
    if (solo && conv.request_from && row.user_id !== uid) {
      shaped.online = false;
      shaped.lastActiveAt = null;
    }
    // Owner round 34 (item 15): a block walls the 1:1 shapes the same way
    // /api/users/:id already walls the profile — identity only, no last
    // seen / online / bio / picture. The list and the detail both flow
    // through here, so the header, the list row and its online dot all go
    // dark together. Groups are untouched: a block is between two people.
    const walled = solo && row.user_id !== uid && !!block.ids?.has(row.user_id);
    const memberUser = {
      ...(walled
        ? {
            // §13.14: the wall hides private fields (last seen, bio, picture),
            // never IDENTITY — origin realm, roles and the link flag are the
            // facts a badge is drawn from, so they survive the block. The
            // camelCase alias the shipped clients read rides along.
            ...identitySummary(user, null),
            displayName: user.display_name,
            about: null,
            online: false,
            lastActiveAt: null,
            avatarUrl: null,
            avatarRef: null,
            blocked: true,
          }
        : shaped),
      ...(row.nickname && !walled
        ? { nickname: row.nickname, displayName: row.nickname }
        : { nickname: "" }),
    };
    const memberReceipts = readReceiptsOnForChat(row);
    members.push({
      user: memberUser,
      role: row.role,
      lastReadAt:
        row.user_id !== uid && (solo ? !meReceipts || !memberReceipts : !memberReceipts)
          ? null
          : row.last_read_at,
    });
    if (row.user_id !== uid && solo) other = memberUser;
    if (row.user_id !== uid && solo) {
      const peerPrivate = Number(users.get(row.user_id)?.private_profile ?? 0) === 1;
      otherSave = Number(row.priv_save ?? (peerPrivate ? 0 : 1)) === 1;
      // r76-18: the peer's Allow switches, profile-defaulted — my phone
      // blocks capture when either is off (every Android version).
      otherAllowShot = Number(row.priv_allow_shot ?? (peerPrivate ? 0 : 1)) === 1;
      otherAllowRec = Number(row.priv_allow_rec ?? 0) === 1;
    }
    if (row.user_id === uid) {
      meMuted = row.muted === 1;
      // r69: both halves ride the row (the header's glyph, the hidden call
      // buttons and the chooser's own state read them).
      meMutedCall = (row.muted_call ?? 0) === 1;
      meMutedMsg = (row.muted_msg ?? 0) === 1;
      meHidden = Number(row.hidden ?? 0) === 1;
      meHiddenKey = meHidden ? (row.hidden_key ?? null) : null;
      const myPrivate = Number(users.get(uid)?.private_profile ?? 0) === 1;
      meShot = Number(row.priv_shot ?? 0) === 1;
      meRec = Number(row.priv_rec ?? 0) === 1;
      meSave = Number(row.priv_save ?? (myPrivate ? 0 : 1)) === 1;
      // r76-18 defaults (owner): private profile -> allow shot/rec/save off;
      // public -> shot on, rec off, save on.
      meAllowShot = Number(row.priv_allow_shot ?? (myPrivate ? 0 : 1)) === 1;
      meAllowRec = Number(row.priv_allow_rec ?? 0) === 1;
      unread = row.unread;
    }
  }
  return {
    id: conv.id,
    kind: conv.kind,
    title: conv.title,
    ownerId: conv.owner_id,
    createdAt: conv.created_at,
    lastMessageAt: conv.last_message_at,
    lastMessage:
      conv.preview_row &&
      parseJson<Record<string, unknown>>(conv.preview_row.meta_json, {}).vanishExpiresAt &&
      Date.parse(
        String(parseJson<Record<string, unknown>>(conv.preview_row.meta_json, {}).vanishExpiresAt),
      ) <= Date.now()
        ? ""
        : conv.last_message,
    lastMessagePreview: conversationPreview(conv, uid),
    unreadPreviewKind: unreadPreviewKind(conv, unread),
    // Owner round 32 (item 38): a 1:1 chat a stranger opened. `requestFrom`
    // is the opener; the OTHER member sees the Accept / Block prompt
    // (`requestPending` is that member's flag), the opener a "request sent"
    // state. Null / false once accepted.
    requestFrom: solo ? (conv.request_from ?? null) : null,
    requestPending: solo && !!conv.request_from && conv.request_from !== uid,
    // Owner round 34 (item 15): the block wall, directional — the app
    // kills the composer on either side, and only the blocked side gets
    // the one Request Unblock button (`unblockAsked` = already spent).
    blockedByMe: solo && !!block.byMe,
    blockedMe: solo && !!block.me,
    unblockAsked: solo && !!block.asked,
    // Owner round 32 (item 28): the newest message's sender + delivery stamp,
    // so a list row can draw sent / delivered / read for the caller's own last
    // message without opening the chat (the list is the screen a sender is
    // usually on when the recipient comes back online).
    lastMessageSenderId: conv.last_message_sender_id ?? null,
    lastMessageDeliveredAt: conv.last_message_delivered_at ?? null,
    other,
    members,
    muted: meMuted,
    mutedCall: meMutedCall,
    mutedMsg: meMutedMsg,
    // r71-18: the ⋮ → "Chat privacy" switches. `privacy` is MINE (what the
    // sheet draws); `peerSave` is whether the other side lets me save the media
    // they send here — what my Save buttons read.
    privacy: {
      shot: meShot,
      rec: meRec,
      save: meSave,
      allowShot: meAllowShot,
      allowRec: meAllowRec,
      readReceipts: meReceipts,
    },
    peerSave: solo ? (otherSave ?? true) : true,
    // r76-18: the peer's Allow switches — my phone sets FLAG_SECURE on
    // this chat when they disallow screenshots or recording (any Android
    // version; the old 15-only record gate is gone).
    peerShotOk: solo ? otherAllowShot : true,
    peerRecOk: solo ? otherAllowRec : true,
    // Owner round 31 (item 26): the caller hid this chat (their flag only).
    hidden: meHidden,
    // Owner round 33 (item 6): the hash of the key that reveals it (theirs only).
    hiddenKey: meHiddenKey,
    unread,
    isGroup: conv.kind === "GROUP",
    // Owner round 31: group picture. Token `g:<convId>@v<n>` — the "g:" prefix
    // routes the client's cache fill to /api/conversations/:id/avatar.
    avatarRef:
      conv.kind === "GROUP" && conv.avatar_url ? `g:${conv.id}@v${conv.avatar_version ?? 0}` : null,
    avatarUrl: conv.kind === "GROUP" && !light ? conv.avatar_url || null : null,
    // Owner round 32 (item 5): the admin's "Private group" switch — the app
    // hides Group Media / Add Members / call recording while it is on.
    privateGroup: conv.kind === "GROUP" && Number(conv.private_group ?? 0) === 1,
    // The caller's own role — the client shows admin actions from this.
    myRole:
      memberRows.find((m) => m.user_id === uid)?.role ||
      (conv.owner_id === uid ? "owner" : "member"),
    disappearSeconds: Number(conv.disappear_seconds || 0),
    // Owner round 20: chats that never picked a theme are DARK BLUE now —
    // "default" stays the explicit classic-cream choice.
    theme: conv.theme || "darkblue",
  };
}

async function conversationDetail(db: D1Database, convId: string, uid: string) {
  const conv = await one<ConvRow>(
    db,
    `SELECT ${CONV_COLS} FROM conversations WHERE id = ?`,
    convId,
  );
  if (!conv) fail(404, "Conversation not found.");
  const memberRows = await all<ConvMemberRow>(
    db,
    `SELECT ${MEMBER_COLS},
            (SELECT nickname FROM conversation_nicknames n
              WHERE n.conv_id = members.conv_id AND n.user_id = members.user_id) AS nickname
       FROM members WHERE conv_id = ?`,
    convId,
  );
  // Owner round 32 (item 28): the single-chat detail is what the list merges
  // in on a poke — it must carry the same newest-message stamp as the list
  // route, or the merge would blank the row's tick.
  const newest = await one<ConvPreviewRow>(
    db,
    `SELECT ${CONV_PREVIEW_COLS}, ${UNREAD_PREVIEW_SAMPLE} AS unread_sample
       FROM messages m
       JOIN members viewer_member ON viewer_member.conv_id = m.conv_id AND viewer_member.user_id = ?
       WHERE m.conv_id = ? AND m.created_at = ? AND m.kind != 'DELETED'
       ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1`,
    uid,
    convId,
    conv.last_message_at,
  );
  conv.last_message_sender_id = newest?.sender_id ?? null;
  conv.last_message_delivered_at = newest?.delivered_at ?? null;
  conv.preview_row = newest;
  // Owner round 34 (item 15): the wall flags for this 1:1 chat — one
  // blocks lookup, both directions — plus whether this side already
  // spent its one Request Unblock for the current block.
  const soloOther =
    conv.kind === "SOLO" ? (memberRows.find((m) => m.user_id !== uid)?.user_id ?? null) : null;
  let byMe = false;
  let me = false;
  let asked = false;
  const wallIds = new Set<string>();
  if (soloOther) {
    for (const b of await all<{ owner_id: string }>(
      db,
      "SELECT owner_id FROM blocks WHERE (owner_id = ? AND target_id = ?) OR (owner_id = ? AND target_id = ?)",
      uid,
      soloOther,
      soloOther,
      uid,
    )) {
      wallIds.add(soloOther);
      if (b.owner_id === uid) byMe = true;
      else me = true;
    }
    if (me)
      asked = !!(await one(
        db,
        "SELECT blocker_id FROM unblock_requests WHERE blocker_id = ? AND requester_id = ?",
        soloOther,
        uid,
      ));
  }
  return buildConvDetail(
    conv,
    memberRows,
    await usersById(
      db,
      memberRows.map((m) => m.user_id),
    ),
    uid,
    false,
    { ids: wallIds, byMe, me, asked },
  );
}

async function otherUser(db: D1Database, call: CallRow, uid: string) {
  const otherId = call.caller_id === uid ? call.callee_id : call.caller_id;
  return one<UserRow>(db, "SELECT * FROM users WHERE id = ?", otherId);
}
