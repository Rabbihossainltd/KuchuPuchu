// The website's core cannot see the app's chats, so it asks THIS API (which
// holds them) to find a KuchuPuchu account and to put a 4-digit link code into
// that account's chat:
//   POST /api/internal/link-otp/lookup   { phone | username } -> the KP account
//   POST /api/internal/link-otp/deliver  { kpUserId, code, otpId, ... } -> LINK_OTP card
// Both are server-to-server, keyed by KP_LINK_SERVICE_KEY, and only ever answer
// for the KuchuPuchu realm (the same handle can exist on the website too).

import { makeCtx, makeD1, makeR2 } from "../d1shim.mjs";
import { installGoogleStub, makeReg, phoneFrom } from "../helpers/phoneauth.mjs";

installGoogleStub();

const WORKER = new URL("../../src/worker/index.ts", import.meta.url).href;
const worker = (await import(`${WORKER}?linkotp`)).default;

const KEY = "test-service-key-0123456789abcdef";
const db = makeD1();
const ctx = makeCtx();
const lines = [];
const check = (name, cond, detail = "") =>
  lines.push(
    `  ${cond ? "OK     " : "BROKEN "}  ${name}${!cond && detail ? `  -> ${detail}` : ""}`,
  );

let ipSeq = 0;
const call = async (env, method, path, body, token, headers = {}) => {
  const h = { "content-type": "application/json", ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (path.startsWith("/api/auth/"))
    h["cf-connecting-ip"] = `203.71.${(ipSeq >> 8) & 255}.${(ipSeq++ % 250) + 1}`;
  const init = { method, headers: h };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await worker.fetch(new Request(`https://kp.test${path}`, init), env, ctx);
  const text = await res.text();
  await ctx.drain();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { _raw: text.slice(0, 160) };
  }
  return { status: res.status, json };
};

const env = {
  DB: db,
  MEDIA: makeR2(),
  GOOGLE_WEB_CLIENT_ID: "kp-test-web-client",
  KP_LINK_SERVICE_KEY: KEY,
};
const reg = makeReg((m, p, b, t) => call(env, m, p, b, t));
const kp = await reg("otp-kp@x.com", "Otp Kp");
const phone = phoneFrom("otp-kp@x.com");
await call(env, "PATCH", "/api/me", { username: "rabbi_kp" }, kp.token);

// A website account that happens to hold the same handle in the VX realm.
db._db
  .prepare(
    `INSERT INTO users (id, email, password_hash, username, display_name, created_at, last_active_at, auth_status, origin_realm, qr_code)
     VALUES ('vx-same', 'vx-same@vx.invalid', '!', 'rabbi_kp', 'Website Rabbi', datetime('now'), datetime('now'), 'ACTIVE', 'vx', 'qrvxsame')`,
  )
  .run();

const svc = (path, body, key = KEY) =>
  call(env, "POST", `/api/internal/link-otp/${path}`, body, undefined, {
    authorization: `Bearer ${key}`,
  });

// ------------------------------------------------------------------ the key
const noKeyEnv = { ...env, KP_LINK_SERVICE_KEY: undefined };
const off = await call(noKeyEnv, "POST", "/api/internal/link-otp/lookup", { phone }, undefined, {
  authorization: `Bearer ${KEY}`,
});
const wrong = await svc("lookup", { phone }, "not-the-key");
const missing = await call(env, "POST", "/api/internal/link-otp/lookup", { phone });
check(
  "without a configured key it is 503, with a wrong or missing key it is 401",
  off.status === 503 && wrong.status === 401 && missing.status === 401,
  JSON.stringify([off.status, wrong.status, missing.status]),
);

// ----------------------------------------------------------------- lookup
const byPhone = await svc("lookup", { phone });
const byLocal = await svc("lookup", { phone: phone.replace("+880", "0") });
const byName = await svc("lookup", { username: "@Rabbi_KP" });
check(
  "lookup finds the KuchuPuchu account by phone (E.164 or local form) and by username",
  byPhone.status === 200 &&
    byPhone.json.user?.id === kp.user.id &&
    byLocal.json.user?.id === kp.user.id &&
    byName.json.user?.id === kp.user.id &&
    byName.json.user?.username === "rabbi_kp" &&
    byName.json.user?.displayName === "Otp Kp",
  JSON.stringify([byPhone.json, byLocal.json, byName.json]),
);
check(
  "a username shared with a website account still answers with the KuchuPuchu one",
  byName.json.user?.id !== "vx-same",
);
const none = await svc("lookup", { username: "nobody_here" });
const nonePhone = await svc("lookup", { phone: "+8801999999999" });
const junkPhone = await svc("lookup", { phone: "12" });
const both = await svc("lookup", { phone, username: "rabbi_kp" });
check(
  "unknown account / phone is 404, a junk number is 404, naming both is 400",
  none.status === 404 &&
    nonePhone.status === 404 &&
    junkPhone.status === 404 &&
    both.status === 400,
  JSON.stringify([none.status, nonePhone.status, junkPhone.status, both.status]),
);

// ---------------------------------------------------------------- deliver
const expiresAt = new Date(Date.now() + 600_000).toISOString();
const sent = await svc("deliver", {
  kpUserId: kp.user.id,
  code: "4827",
  otpId: "otp-test-1",
  vxName: "Website Rabbi",
  expiresAt,
  origin: { device: "Chrome on Android", ip: "203.0.113.9", place: "Dhaka" },
});
const card = db._db
  .prepare("SELECT kind, body, meta_json FROM messages WHERE kind = 'LINK_OTP'")
  .get();
const meta = card ? JSON.parse(card.meta_json) : {};
check(
  "deliver puts a LINK_OTP card with the code, who asked and from where into the account's chat",
  sent.status === 200 &&
    sent.json.delivered === true &&
    meta.otp === "4827" &&
    meta.otpId === "otp-test-1" &&
    meta.vxName === "Website Rabbi" &&
    meta.device === "Chrome on Android" &&
    !String(card?.body).includes("4827"),
  JSON.stringify({ sent: sent.json, card }),
);
const badCode = await svc("deliver", {
  kpUserId: kp.user.id,
  code: "12ab",
  otpId: "x1",
  expiresAt,
});
const ghost = await svc("deliver", {
  kpUserId: "no-such-user",
  code: "1234",
  otpId: "x2",
  expiresAt,
});
const vxTarget = await svc("deliver", {
  kpUserId: "vx-same",
  code: "1234",
  otpId: "x3",
  expiresAt,
});
check(
  "a bad code, an unknown account and a website-realm account are all refused",
  badCode.status === 400 && ghost.status === 404 && vxTarget.status === 404,
  JSON.stringify([badCode.status, ghost.status, vxTarget.status]),
);

console.log(lines.join("\n"));
const broken = lines.filter((l) => l.includes("BROKEN")).length;
console.log(`\n${lines.length - broken}/${lines.length} ok`);
process.exit(broken ? 1 : 0);
