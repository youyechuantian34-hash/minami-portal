const webpush = require("web-push");

const SUPABASE_URL = "https://hsogdrmlonuxtknbwkuu.supabase.co";
const SUPABASE_KEY = "sb_publishable_H6ZG7ir86f_3QVaVW4wBBQ_mncFYtKg";

const ROOM_NAMES = { shift: "メッセージ", zatsudan: "雑談", gyomu: "業務連絡", kibou: "希望休", roster: "勤務表"};

module.exports = async (req, res) => {
if (req.method!== "POST") {
res.status(405).json({ error: "method not allowed"});
return;
}
try {
const { room, authorId, authorName, body, broadcast, adminOnly, onlyIds, mention} = req.body || {};
const headers = {
apikey: SUPABASE_KEY,
Authorization: "Bearer " + SUPABASE_KEY,
};
const r = await fetch(
SUPABASE_URL + "/rest/v1/push_subscriptions?select=employee_id,endpoint,p256dh,auth",
{ headers}
);
if (!r.ok) throw new Error("subscriptions fetch failed: " + r.status);
const subs = await r.json();

let adminIds = null;
if (adminOnly) {
const er = await fetch(
SUPABASE_URL + "/rest/v1/employees?select=id&is_admin=eq.true",
{ headers}
);
if (!er.ok) throw new Error("employees fetch failed: " + er.status);
const emps = await er.json();
adminIds = new Set(emps.map((e) => e.id));
}
const onlySet = Array.isArray(onlyIds) && onlyIds.length ? new Set(onlyIds) : null;

webpush.setVapidDetails(
"mailto:youyechuantian34@gmail.com",
process.env.VAPID_PUBLIC_KEY,
process.env.VAPID_PRIVATE_KEY
);

const roomName = ROOM_NAMES[room] || "ポータル";
const title = (mention ? "メンション｜" : "") + roomName + "｜" + (authorName || "") + "さん";
const payload = JSON.stringify({
title,
body: (body && body.trim()? body.trim(): "写真が投稿されました").slice(0, 90),
url: "/",
});

let sent = 0;
await Promise.all(
subs
.filter((s) => s.employee_id!== authorId && (!adminIds || adminIds.has(s.employee_id)) && (!onlySet || onlySet.has(s.employee_id)))
.map(async (s) => {
try {
await webpush.sendNotification(
{ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth}},
payload
);
sent++;
} catch (e) {
if (e.statusCode === 404 || e.statusCode === 410) {
await fetch(
SUPABASE_URL +
"/rest/v1/push_subscriptions?endpoint=eq." +
encodeURIComponent(s.endpoint),
{ method: "DELETE", headers}
).catch(() => {});
}
}
})
);
res.status(200).json({ sent});
} catch (e) {
res.status(500).json({ error: String((e && e.message) || e)});
}
};
