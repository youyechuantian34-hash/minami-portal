const webpush = require("web-push");
const crypto = require("crypto");

const SUPABASE_URL = "https://hsogdrmlonuxtknbwkuu.supabase.co";
const SUPABASE_KEY = "sb_publishable_H6ZG7ir86f_3QVaVW4wBBQ_mncFYtKg";

const ROOM_NAMES = { shift: "メッセージ", zatsudan: "雑談", gyomu: "業務連絡", kibou: "希望休", roster: "勤務表" };
const COURSE_NAMES = { 1: "木沢", 2: "相生", 3: "日和佐", 4: "牟岐西", 5: "牟岐東", 6: "由岐", 7: "木頭" };
const LOG_ROOM = "handover-instant-log";

function sbHeaders(extra) {
  return Object.assign({
    apikey: SUPABASE_KEY,
    Authorization: "Bearer " + SUPABASE_KEY,
  }, extra || {});
}

async function sbGet(path) {
  const r = await fetch(SUPABASE_URL + "/rest/v1/" + path, { headers: sbHeaders() });
  if (!r.ok) throw new Error("supabase GET " + path.split("?")[0] + " failed: " + r.status);
  return r.json();
}

/* ---------- 日付判定（朝7:30通知 handover_morning_run.py と同じ規則） ---------- */
const FW_DIGITS = { "０": "0", "１": "1", "２": "2", "３": "3", "４": "4", "５": "5", "６": "6", "７": "7", "８": "8", "９": "9" };
function normalizeDigits(s) {
  return String(s || "").replace(/[０-９]/g, (c) => FW_DIGITS[c]);
}
// 明後日/明日/あした/今日/本日、M月D日、M/D、「29日に」のような日だけの表記。
// 日だけの表記は「○日に・○日は・○日から・○日の・○日、・○日。・○日 」の形のみ
// （「○日まで」「3日間」「3日後」「毎日」「休日」は日付として扱わない）。
const DATE_RE = /(明々後日|明後日|明日|あした|今日|本日|(\d{1,2})月(\d{1,2})日|(\d{1,2})[\/／](\d{1,2})|(?<![\d月\/／])(\d{1,2})日(?=に|は|から|の|、|。|\s|$))/;

function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}
function validDate(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
function fmtDate(y, m, d) {
  return y + "-" + String(m).padStart(2, "0") + "-" + String(d).padStart(2, "0");
}

// 本文の最初の日付表現から対象日（YYYY-MM-DD）を返す。日付が無ければ null。
// postedDateStr は投稿日（JST、YYYY-MM-DD）。
function targetDate(body, postedDateStr) {
  const text = normalizeDigits(body).trim();
  if (!text || text.startsWith("[[reaction:")) return null;
  const m = DATE_RE.exec(text);
  if (!m) return null;
  const tok = m[1];
  if (tok === "明々後日") return addDays(postedDateStr, 3);
  if (tok === "明後日") return addDays(postedDateStr, 2);
  if (tok === "明日" || tok === "あした") return addDays(postedDateStr, 1);
  if (tok === "今日" || tok === "本日") return postedDateStr;
  const [py, pm] = postedDateStr.split("-").map(Number);
  if (m[6] !== undefined) {
    // 日だけの表記: 投稿日から見て最も近い未来のその日
    const day = Number(m[6]);
    if (day < 1 || day > 31) return null;
    let y = py, mo = pm;
    for (let i = 0; i < 3; i++) {
      if (validDate(y, mo, day)) {
        const cand = fmtDate(y, mo, day);
        if (cand >= postedDateStr) return cand;
      }
      mo += 1;
      if (mo > 12) { mo = 1; y += 1; }
    }
    return null;
  }
  const month = Number(m[2] || m[4]);
  const day = Number(m[3] || m[5]);
  if (!validDate(py, month, day)) return null;
  let cand = fmtDate(py, month, day);
  if (cand < postedDateStr) {
    if (!validDate(py + 1, month, day)) return null;
    cand = fmtDate(py + 1, month, day);
  }
  return cand;
}

function jstDateStr(iso) {
  // created_at（UTC ISO）→ JSTの日付 YYYY-MM-DD
  const dt = new Date(iso);
  const jst = new Date(dt.getTime() + 9 * 60 * 60 * 1000);
  return jst.toISOString().slice(0, 10);
}

function parseMentionIds(body, employees, authorId) {
  const ids = [];
  for (const e of employees) {
    if (e.id === authorId) continue;
    const token = "@" + String(e.name || "").replace(/[\s　]/g, "");
    if (token.length > 1 && String(body || "").includes(token)) ids.push(e.id);
  }
  return ids;
}

/* ---------- 引き継ぎ即時プッシュ（投稿者スマホ→このAPI直接） ---------- */
// 二重送信防止: 送信前に chat_messages room='handover-instant-log' へ
// {messageId, room, bodyHash} を記録し、同じキーが既にあれば送らない。
// 写真のみ投稿（本文空）→紙メモ文字起こしで本文が入った後の再通知は
// bodyHash が変わるため別キーとして送れる。
// 旧画面（更新前）のスマホからの投稿はこのAPIを呼ばないため、
// VM側hook（portal-handover-instant）が10分後にログ無し分だけ拾う。
async function handleHandover(messageId, res) {
  const msgs = await sbGet(
    "chat_messages?select=id,created_at,room,author_id,body,is_broadcast&id=eq." +
    encodeURIComponent(messageId)
  );
  if (!msgs.length) {
    res.status(404).json({ error: "message not found" });
    return;
  }
  const msg = msgs[0];
  const room = msg.room || "";
  const courseMatch = /^gyomu-r([1-7])$/.exec(room);
  if (room !== "gyomu" && !courseMatch) {
    res.status(400).json({ error: "not a handover room" });
    return;
  }
  const body = (msg.body || "").trim();
  if (body.startsWith("[[reaction:")) {
    res.status(200).json({ sent: 0, skipped: "reaction" });
    return;
  }

  const bodyHash = crypto.createHash("sha256").update(body).digest("hex").slice(0, 16);
  const logKey = msg.id + ":" + room + ":" + bodyHash;
  const logs = await sbGet(
    "chat_messages?select=id,body&room=eq." + LOG_ROOM + "&order=id.desc&limit=200"
  );
  const already = logs.some((l) => {
    try { return JSON.parse(l.body).key === logKey; } catch (e) { return false; }
  });
  if (already) {
    res.status(200).json({ sent: 0, skipped: "already-sent" });
    return;
  }

  async function insertLog() {
    const logRes = await fetch(SUPABASE_URL + "/rest/v1/chat_messages", {
      method: "POST",
      headers: sbHeaders({ "Content-Type": "application/json", Prefer: "return=minimal" }),
      body: JSON.stringify({
        room: LOG_ROOM,
        author_id: msg.author_id,
        body: JSON.stringify({ key: logKey, messageId: msg.id, room, at: new Date().toISOString() }),
        is_broadcast: false,
        images: [],
      }),
    });
    if (!logRes.ok) throw new Error("log insert failed: " + logRes.status);
  }

  const postedDate = jstDateStr(msg.created_at);
  const target = targetDate(body, postedDate);
  // 対象日が明後日以降なら即時プッシュしない（対象日の朝7:30通知のみ）
  if (target && target > addDays(postedDate, 1)) {
    await insertLog(); // 抑制したことも記録し、フォールバックhookに拾わせない
    res.status(200).json({ sent: 0, skipped: "future-date", target });
    return;
  }

  const employees = await sbGet("employees?select=id,name");
  const empName = {};
  employees.forEach((e) => { empName[e.id] = e.name; });
  const authorName = empName[msg.author_id] || "不明";
  const mentionIds = parseMentionIds(body, employees, msg.author_id);

  let recipientIds = [];
  let label = "全体";
  if (courseMatch) {
    const routeId = Number(courseMatch[1]);
    label = COURSE_NAMES[routeId] || room;
    const tomorrow = addDays(postedDate, 1);
    let assigns = await sbGet(
      "assignments?select=employee_id&date=eq." + tomorrow + "&route_id=eq." + routeId
    );
    if (!assigns.length) {
      assigns = await sbGet(
        "assignments?select=employee_id&date=eq." + postedDate + "&route_id=eq." + routeId
      );
    }
    const capableRows = await sbGet(
      "employee_routes?select=employee_id&route_id=eq." + routeId
    );
    const capable = new Set(capableRows.map((r) => r.employee_id));
    recipientIds = assigns.map((a) => a.employee_id)
      .filter((id) => id !== msg.author_id && capable.has(id));
  } else {
    // 全体（gyomu）: 既存仕様通り全員（投稿者除く）。
    // メンションがある場合はメンション先だけ（既存のnotifyOthersと同じ）。
    recipientIds = mentionIds.length
      ? mentionIds.slice()
      : employees.map((e) => e.id).filter((id) => id !== msg.author_id);
  }
  recipientIds = [...new Set(recipientIds)];

  // メンション先はメンション通知として1通だけ送り、引き継ぎ通知とは重ねない
  const mentionSet = new Set(mentionIds);
  const handoverIds = recipientIds.filter((id) => !mentionSet.has(id));
  // コース別でメンション先が担当者でない場合も、メンション通知は届ける
  const mentionSendIds = courseMatch ? mentionIds : recipientIds.filter((id) => mentionSet.has(id));

  // 送信前にログへ記録（先に記録することで、hook側フォールバックとの二重送信を防ぐ）
  await insertLog();

  const subs = await sbGet("push_subscriptions?select=employee_id,endpoint,p256dh,auth");
  webpush.setVapidDetails(
    "mailto:youyechuantian34@gmail.com",
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );

  async function sendTo(ids, title, text) {
    if (!ids.length) return 0;
    const idSet = new Set(ids);
    const payload = JSON.stringify({ title, body: text.slice(0, 90), url: "/" });
    let sent = 0;
    await Promise.all(
      subs.filter((s) => idSet.has(s.employee_id)).map(async (s) => {
        try {
          await webpush.sendNotification(
            { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
            payload
          );
          sent++;
        } catch (e) {
          if (e.statusCode === 404 || e.statusCode === 410) {
            await fetch(
              SUPABASE_URL + "/rest/v1/push_subscriptions?endpoint=eq." +
              encodeURIComponent(s.endpoint),
              { method: "DELETE", headers: sbHeaders() }
            ).catch(() => {});
          }
        }
      })
    );
    return sent;
  }

  const content = body || "写真が投稿されました";
  let sent = 0;
  sent += await sendTo(
    handoverIds,
    "業務連絡｜引き継ぎさん",
    "【" + label + "】" + authorName + "：" + content
  );
  sent += await sendTo(
    mentionSendIds,
    "メンション｜業務連絡｜" + authorName + "さん",
    content
  );
  res.status(200).json({ sent, recipients: handoverIds, mentions: mentionSendIds, target });
}

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).json({ error: "method not allowed" });
    return;
  }
  try {
    const { room, authorId, authorName, body, broadcast, adminOnly, onlyIds, mention, handover, messageId } = req.body || {};

    if (handover) {
      if (!messageId) {
        res.status(400).json({ error: "messageId required" });
        return;
      }
      await handleHandover(messageId, res);
      return;
    }

    const headers = sbHeaders();
    const r = await fetch(
      SUPABASE_URL + "/rest/v1/push_subscriptions?select=employee_id,endpoint,p256dh,auth",
      { headers }
    );
    if (!r.ok) throw new Error("subscriptions fetch failed: " + r.status);
    const subs = await r.json();

    let adminIds = null;
    if (adminOnly) {
      const er = await fetch(
        SUPABASE_URL + "/rest/v1/employees?select=id&is_admin=eq.true",
        { headers }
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
      body: (body && body.trim() ? body.trim() : "写真が投稿されました").slice(0, 90),
      url: "/",
    });

    let sent = 0;
    await Promise.all(
      subs
        .filter((s) => s.employee_id !== authorId && (!adminIds || adminIds.has(s.employee_id)) && (!onlySet || onlySet.has(s.employee_id)))
        .map(async (s) => {
          try {
            await webpush.sendNotification(
              { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
              payload
            );
            sent++;
          } catch (e) {
            if (e.statusCode === 404 || e.statusCode === 410) {
              await fetch(
                SUPABASE_URL +
                "/rest/v1/push_subscriptions?endpoint=eq." +
                encodeURIComponent(s.endpoint),
                { method: "DELETE", headers }
              ).catch(() => {});
            }
          }
        })
    );
    res.status(200).json({ sent });
  } catch (e) {
    res.status(500).json({ error: String((e && e.message) || e) });
  }
};

// 単体テスト用（Vercelの動作には影響しない）
module.exports._test = { targetDate, addDays, jstDateStr, parseMentionIds };
