// キッズギャラリー 家族共有API（Cloudflare Workers + D1 + R2）
// 無料枠に収めるため、1回のリクエストで使う D1 の問い合わせ数を少なく保っている。

const MAX_BLOB = 12 * 1024 * 1024;          // 写真・声1ファイルの上限（12MB）
const MAX_VIDEO = 55 * 1024 * 1024;         // 動画1本の上限（アプリ側は50MB。少し余裕を持たせる）
const QUOTA = 9 * 1024 * 1024 * 1024;       // R2無料枠（10GB）を超えないための上限（9GB）
const INVITE_TTL = 3 * 24 * 3600 * 1000;    // 招待コードの有効期間（3日）
const DEVICE_INVITE_TTL = 30 * 60 * 1000;   // 「端末を追加」コードの有効期間（30分）
const MAX_DEVICES = 10;                     // 1人がつなげられる端末の数
const SEEN_EVERY = 3600 * 1000;             // 「最後に使った時刻」の更新は1時間に1回まで（書き込みを減らす）
const KINDS = new Set(['children', 'items', 'boxes']);
const BLOB_TYPES = /^(image\/(jpeg|png|webp)|audio\/[\w.+-]+|video\/(mp4|quicktime|webm|3gpp2?|x-m4v|x-matroska|ogg))(;.*)?$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});

const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const sha256 = async s => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
const randomToken = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const randomCode = () => {
  const r = crypto.getRandomValues(new Uint8Array(8));
  return [...r].map(b => CODE_CHARS[b % CODE_CHARS.length]).join('');
};
function safeEqual(a, b) {
  a = String(a); b = String(b);
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}

function corsHeaders(req, env) {
  const origin = req.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  const h = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
  if (allowed.includes(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}

export default {
  async fetch(req, env, ctx) {
    const cors = corsHeaders(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    let res;
    try {
      res = await route(req, env, new URL(req.url), ctx);
    } catch (e) {
      if (e instanceof HttpError) res = json({ error: e.message }, e.status);
      else { console.error(e); res = json({ error: 'サーバーでエラーが起きました' }, 500); }
    }
    res = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  },
};

async function readJson(req, limit = 2 * 1024 * 1024) {
  const text = await req.text();
  if (text.length > limit) fail(413, 'データが大きすぎます');
  try { return JSON.parse(text); } catch { return fail(400, '形式が正しくありません'); }
}

const cleanName = (s, fallback) => String(s || '').trim().slice(0, 40) || fallback;

// 端末の登録。メンバー側の token_hash は「端末へ移した」印にして、端末の表だけで本人確認する
const deviceStmt = (env, id, memberId, name, token_hash, now) => env.DB.prepare(
  'INSERT OR IGNORE INTO devices (id, member_id, name, token_hash, created, last_seen) VALUES (?, ?, ?, ?, ?, ?)'
).bind(id, memberId, name, token_hash, now, now);

async function auth(req, env) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.get('Authorization') || '');
  if (!m) fail(401, 'ログインが必要です');
  const h = await sha256(m[1]);
  // 端末の表に合言葉があればその端末。なければ、端末機能ができる前の古い合言葉（メンバーに直接ついているもの）
  const row = await env.DB.prepare(
    `SELECT m.id, m.name, m.role, m.family_id, f.name AS family_name, d.id AS device_id, d.last_seen
     FROM members m JOIN families f ON f.id = m.family_id
     LEFT JOIN devices d ON d.member_id = m.id AND d.token_hash = ? AND d.revoked = 0
     WHERE m.revoked = 0 AND (d.id IS NOT NULL OR m.token_hash = ?)`
  ).bind(h, h).first();
  if (!row) fail(401, 'この端末は家族から外されています');
  const now = Date.now();
  if (!row.device_id) {
    // 古い合言葉を、はじめて使ったとき：端末の表に引っ越す（以後は端末として扱う）
    await env.DB.batch([
      deviceStmt(env, crypto.randomUUID(), row.id, 'はじめの端末', h, now),
      env.DB.prepare("UPDATE members SET token_hash = 'moved:' || id WHERE id = ? AND token_hash = ?").bind(row.id, h),
    ]);
    row.device_id = (await env.DB.prepare('SELECT id FROM devices WHERE token_hash = ?').bind(h).first())?.id;
  } else if (now - row.last_seen > SEEN_EVERY) {
    await env.DB.prepare('UPDATE devices SET last_seen = ? WHERE id = ?').bind(now, row.device_id).run();
  }
  return row;
}

async function route(req, env, url, ctx) {
  const p = url.pathname, method = req.method;
  if (p === '/' || p === '/api/health') return json({ ok: true, name: 'kids-gallery-api' });
  if (!p.startsWith('/api/')) fail(404, 'not found');

  if (p === '/api/family' && method === 'POST') return createFamily(req, env);
  if (p === '/api/join' && method === 'POST') return joinFamily(req, env);
  if (p === '/api/device-join' && method === 'POST') return joinDevice(req, env);
  if (p === '/api/push/key' && method === 'GET') return json({ publicKey: env.VAPID_PUBLIC_KEY || '' });

  const me = await auth(req, env);
  if (p === '/api/family' && method === 'GET') return familyInfo(env, me);
  if (p === '/api/invite' && method === 'POST') return createInvite(env, me);
  if (p === '/api/device-invite' && method === 'POST') return createDeviceInvite(env, me);
  if (p === '/api/sync' && method === 'GET') return pullDocs(env, me, url);
  if (p === '/api/sync' && method === 'POST') return pushDocs(req, env, me, ctx);
  if (p === '/api/family/rename' && method === 'POST') return renameFamily(req, env, me);
  if (p === '/api/claim-owner' && method === 'POST') return claimOwner(req, env, me);
  if (p === '/api/push/subscribe' && method === 'POST') return pushSubscribe(req, env, me);
  if (p === '/api/push/unsubscribe' && method === 'POST') return pushUnsubscribe(req, env, me);

  let m = /^\/api\/members\/([\w-]+)$/.exec(p);
  if (m && method === 'DELETE') return removeMember(env, me, m[1]);
  m = /^\/api\/members\/([\w-]+)\/merge$/.exec(p);
  if (m && method === 'POST') return mergeMember(req, env, me, m[1]);
  m = /^\/api\/members\/([\w-]+)\/rename$/.exec(p);
  if (m && method === 'POST') return renameMember(req, env, me, m[1]);
  m = /^\/api\/devices\/([\w-]+)\/rename$/.exec(p);
  if (m && method === 'POST') return renameDevice(req, env, me, m[1]);
  m = /^\/api\/devices\/([\w-]+)$/.exec(p);
  if (m && method === 'DELETE') return removeDevice(env, me, m[1]);
  m = /^\/api\/blob\/([\w-]+)$/.exec(p);
  if (m) {
    if (!ID_RE.test(m[1])) fail(400, 'idが正しくありません');
    if (method === 'PUT') return putBlob(req, env, me, m[1]);
    if (method === 'GET') return getBlob(env, me, m[1]);
  }
  return fail(404, 'not found');
}

// ---------- 家族の作成・参加 ----------
async function createFamily(req, env) {
  const b = await readJson(req);
  if (!env.SETUP_KEY || !safeEqual(b.setupKey || '', env.SETUP_KEY)) fail(403, '設定キーが違います');
  const familyName = String(b.familyName || '').trim().slice(0, 40);
  const memberName = String(b.memberName || '').trim().slice(0, 40);
  if (!familyName || !memberName) fail(400, '家族の名前とあなたの呼び名を入れてください');
  const fid = crypto.randomUUID(), mid = crypto.randomUUID(), token = randomToken(), now = Date.now();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO families (id, name, created) VALUES (?, ?, ?)').bind(fid, familyName, now),
    env.DB.prepare('INSERT INTO members (id, family_id, name, role, token_hash, created) VALUES (?, ?, ?, ?, ?, ?)').bind(mid, fid, memberName, 'owner', 'moved:' + mid, now),
    deviceStmt(env, crypto.randomUUID(), mid, cleanName(b.deviceName, 'はじめの端末'), await sha256(token), now),
    env.DB.prepare('INSERT INTO revs (family_id, rev) VALUES (?, 0)').bind(fid),
  ]);
  return json({ token, family: { id: fid, name: familyName }, me: { id: mid, name: memberName, role: 'owner' } });
}

async function joinFamily(req, env) {
  const b = await readJson(req);
  const code = String(b.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const memberName = String(b.memberName || '').trim().slice(0, 40);
  if (code.length !== 8 || !memberName) fail(400, '招待コードと呼び名を入れてください');
  const mid = crypto.randomUUID(), token = randomToken(), now = Date.now();
  // コードは1回きり。使えた人だけが家族に入れる
  const used = await env.DB.prepare(
    'UPDATE invites SET used_by = ? WHERE code = ? AND used_by IS NULL AND expires > ? RETURNING family_id'
  ).bind(mid, code, now).first();
  if (!used) fail(403, '招待コードが違うか、期限切れ・使用済みです');
  await env.DB.batch([
    env.DB.prepare('INSERT INTO members (id, family_id, name, role, token_hash, created) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(mid, used.family_id, memberName, 'member', 'moved:' + mid, now),
    deviceStmt(env, crypto.randomUUID(), mid, cleanName(b.deviceName, 'はじめの端末'), await sha256(token), now),
  ]);
  const fam = await env.DB.prepare('SELECT id, name FROM families WHERE id = ?').bind(used.family_id).first();
  return json({ token, family: fam, me: { id: mid, name: memberName, role: 'member' } });
}

// 同じ人の、別の端末をつなぐ（新しいメンバーはつくらない）
async function joinDevice(req, env) {
  const b = await readJson(req);
  const code = String(b.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length !== 8) fail(400, '端末追加コード（8文字）を入れてください');
  const did = crypto.randomUUID(), token = randomToken(), now = Date.now();
  // コードは1回きり。使えた端末だけがつながる
  const used = await env.DB.prepare(
    'UPDATE device_invites SET used_by = ? WHERE code = ? AND used_by IS NULL AND expires > ? RETURNING member_id'
  ).bind(did, code, now).first();
  if (!used) fail(403, 'コードが違うか、期限切れ・使用済みです');
  const who = await env.DB.prepare(
    'SELECT m.id, m.name, m.role, f.id AS fid, f.name AS fname FROM members m JOIN families f ON f.id = m.family_id WHERE m.id = ? AND m.revoked = 0'
  ).bind(used.member_id).first();
  if (!who) fail(403, 'このメンバーは家族から外されています');
  await deviceStmt(env, did, who.id, cleanName(b.deviceName, '新しい端末'), await sha256(token), now).run();
  return json({ token, family: { id: who.fid, name: who.fname }, me: { id: who.id, name: who.name, role: who.role }, device: { id: did } });
}

async function familyInfo(env, me) {
  const [members, usage, devices] = await env.DB.batch([
    env.DB.prepare('SELECT id, name, role, created FROM members WHERE family_id = ? AND revoked = 0 ORDER BY created').bind(me.family_id),
    env.DB.prepare('SELECT COALESCE(SUM(size), 0) AS bytes, COUNT(*) AS files FROM blobs WHERE family_id = ?').bind(me.family_id),
    env.DB.prepare('SELECT id, name, created, last_seen FROM devices WHERE member_id = ? AND revoked = 0 ORDER BY created').bind(me.id),
  ]);
  return json({
    family: { id: me.family_id, name: me.family_name },
    me: { id: me.id, name: me.name, role: me.role, deviceId: me.device_id },
    members: members.results,
    devices: devices.results,
    usage: { bytes: usage.results[0].bytes, files: usage.results[0].files, limit: QUOTA },
  });
}

async function createInvite(env, me) {
  const code = randomCode(), now = Date.now();
  await env.DB.prepare('INSERT INTO invites (code, family_id, created, expires) VALUES (?, ?, ?, ?)')
    .bind(code, me.family_id, now, now + INVITE_TTL).run();
  return json({ code, expires: now + INVITE_TTL });
}

// 「端末を追加」コード：すでにつながっている端末から出す。受け取った端末は、同じ人としてつながる
async function createDeviceInvite(env, me) {
  const n = (await env.DB.prepare('SELECT COUNT(*) AS n FROM devices WHERE member_id = ? AND revoked = 0').bind(me.id).first()).n;
  if (n >= MAX_DEVICES) fail(400, `つなげられる端末は${MAX_DEVICES}台までです。使わない端末を外してください`);
  const code = randomCode(), now = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM device_invites WHERE expires < ?').bind(now - 24 * 3600 * 1000),
    env.DB.prepare('INSERT INTO device_invites (code, member_id, family_id, created, expires) VALUES (?, ?, ?, ?, ?)')
      .bind(code, me.id, me.family_id, now, now + DEVICE_INVITE_TTL),
  ]);
  return json({ code, expires: now + DEVICE_INVITE_TTL });
}

// 自分の端末を外す（なくした端末など）。この端末自身を外すこともできる（「共有をやめる」のとき）
async function removeDevice(env, me, id) {
  const r = await env.DB.prepare('UPDATE devices SET revoked = 1 WHERE id = ? AND member_id = ? AND revoked = 0').bind(id, me.id).run();
  if (!r.meta.changes) fail(404, '端末が見つかりません');
  await env.DB.prepare('DELETE FROM push_subs WHERE device_id = ?').bind(id).run();
  return json({ ok: true });
}

async function removeMember(env, me, id) {
  if (me.role !== 'owner') fail(403, '外せるのは、家族をつくった人だけです');
  if (id === me.id) fail(400, '自分自身は外せません');
  const r = await env.DB.prepare('UPDATE members SET revoked = 1 WHERE id = ? AND family_id = ? AND role != ?')
    .bind(id, me.family_id, 'owner').run();
  if (!r.meta.changes) fail(404, 'メンバーが見つかりません');
  await env.DB.prepare('DELETE FROM push_subs WHERE member_id = ?').bind(id).run();
  return json({ ok: true });
}

// 同じ人が2人いるとき（端末を追加する機能ができる前に、端末ごとに参加したため）、1人にまとめる。
// 「まとめる側」の端末は、そのまま「まとめ先」の端末になる（端末の再設定は要らない）。作品は家族のものなので、消えない。
async function mergeMember(req, env, me, fromId) {
  if (me.role !== 'owner') fail(403, 'まとめられるのは、家族をつくった人だけです');
  const b = await readJson(req);
  const toId = String(b.into || '');
  if (!toId || toId === fromId) fail(400, 'まとめ先を選んでください');
  const rows = (await env.DB.prepare(
    'SELECT id, role, token_hash FROM members WHERE family_id = ? AND revoked = 0 AND id IN (?, ?)'
  ).bind(me.family_id, fromId, toId).all()).results;
  const from = rows.find(r => r.id === fromId), to = rows.find(r => r.id === toId);
  if (!from || !to) fail(404, 'メンバーが見つかりません');
  if (from.role === 'owner') fail(400, '家族をつくった人は、ほかの人にまとめられません。まとめ先を「つくった人」にしてください');
  const legacy = r => (String(r.token_hash).startsWith('moved:') ? 0 : 1); // 端末の表に引っ越す前の合言葉
  const n = (await env.DB.prepare('SELECT COUNT(*) AS n FROM devices WHERE member_id IN (?, ?) AND revoked = 0').bind(fromId, toId).first()).n;
  if (n + legacy(from) + legacy(to) > MAX_DEVICES) fail(400, `まとめると端末が${MAX_DEVICES}台をこえます。使わない端末を先に外してください`);
  const now = Date.now();
  await env.DB.batch([
    // 引っ越す前の合言葉は、まとめ先の端末として移す
    env.DB.prepare("INSERT OR IGNORE INTO devices (id, member_id, name, token_hash, created, last_seen) SELECT lower(hex(randomblob(16))), ?, 'まとめる前の端末', token_hash, ?, ? FROM members WHERE id = ? AND token_hash NOT LIKE 'moved:%'")
      .bind(toId, now, now, fromId),
    env.DB.prepare("UPDATE members SET token_hash = 'moved:' || id WHERE id = ?").bind(fromId),
    env.DB.prepare('UPDATE devices SET member_id = ? WHERE member_id = ?').bind(toId, fromId),
    env.DB.prepare('UPDATE push_subs SET member_id = ? WHERE member_id = ?').bind(toId, fromId),
    env.DB.prepare('DELETE FROM device_invites WHERE member_id = ?').bind(fromId),
    env.DB.prepare('UPDATE members SET revoked = 1 WHERE id = ?').bind(fromId),
  ]);
  return json({ ok: true });
}

// ---------- 名前の変更 ----------
// 自分の名前は自分で、ほかの人の名前は「つくった人」が変えられる
async function renameMember(req, env, me, id) {
  if (id !== me.id && me.role !== 'owner') fail(403, 'ほかの人の名前を変えられるのは、家族をつくった人だけです');
  const name = String((await readJson(req)).name || '').trim().slice(0, 40);
  if (!name) fail(400, '名前を入れてください');
  const r = await env.DB.prepare('UPDATE members SET name = ? WHERE id = ? AND family_id = ? AND revoked = 0').bind(name, id, me.family_id).run();
  if (!r.meta.changes) fail(404, 'メンバーが見つかりません');
  return json({ ok: true, name });
}
// 自分の端末の名前を変える（「パパのiPhone」など、見分けやすくするため）
async function renameDevice(req, env, me, id) {
  const name = String((await readJson(req)).name || '').trim().slice(0, 40);
  if (!name) fail(400, '名前を入れてください');
  const r = await env.DB.prepare('UPDATE devices SET name = ? WHERE id = ? AND member_id = ? AND revoked = 0').bind(name, id, me.id).run();
  if (!r.meta.changes) fail(404, '端末が見つかりません');
  return json({ ok: true, name });
}
async function renameFamily(req, env, me) {
  if (me.role !== 'owner') fail(403, '家族の名前を変えられるのは、家族をつくった人だけです');
  const name = String((await readJson(req)).name || '').trim().slice(0, 40);
  if (!name) fail(400, '名前を入れてください');
  await env.DB.prepare('UPDATE families SET name = ? WHERE id = ?').bind(name, me.family_id).run();
  return json({ ok: true, name });
}

// 「つくった人」を引き継ぐ：つくった人の端末をなくしたときなどに、設定キーを知っている人が自分を「つくった人」にする。
// 前のつくった人は「参加した人」になる（家族からは外れない）。
async function claimOwner(req, env, me) {
  const b = await readJson(req);
  if (!env.SETUP_KEY || !safeEqual(b.setupKey || '', env.SETUP_KEY)) fail(403, '設定キーが違います');
  if (me.role === 'owner') return json({ ok: true, role: 'owner' });
  await env.DB.batch([
    env.DB.prepare("UPDATE members SET role = 'member' WHERE family_id = ? AND role = 'owner'").bind(me.family_id),
    env.DB.prepare("UPDATE members SET role = 'owner' WHERE id = ?").bind(me.id),
  ]);
  return json({ ok: true, role: 'owner' });
}

// ---------- プッシュ通知（家族が作品を追加したときのお知らせ） ----------
async function pushSubscribe(req, env, me) {
  const b = await readJson(req);
  const endpoint = String(b.endpoint || ''), p256dh = String(b.keys?.p256dh || ''), authKey = String(b.keys?.auth || '');
  if (!/^https?:\/\//.test(endpoint) || endpoint.length > 1000 || !p256dh || !authKey) fail(400, '通知の登録内容が正しくありません');
  await env.DB.prepare(
    `INSERT INTO push_subs (endpoint, family_id, member_id, device_id, p256dh, auth, created) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (endpoint) DO UPDATE SET family_id = excluded.family_id, member_id = excluded.member_id, device_id = excluded.device_id, p256dh = excluded.p256dh, auth = excluded.auth`
  ).bind(endpoint, me.family_id, me.id, me.device_id, p256dh, authKey, Date.now()).run();
  return json({ ok: true });
}
async function pushUnsubscribe(req, env, me) {
  const endpoint = String((await readJson(req)).endpoint || '');
  await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ? AND device_id = ?').bind(endpoint, me.device_id).run();
  return json({ ok: true });
}

const TYPE_LABEL = { art: '平面', craft: '立体', shodo: '文字', present: 'プレゼント', photo: 'プチ記念', movie: '動画', word: 'ことば' };
// 新しく追加された作品を、追加した人以外の端末に知らせる
async function notifyNewItems(env, me, items) {
  if (!env.VAPID_PRIVATE_KEY || !env.VAPID_PUBLIC_KEY) return;
  const subs = (await env.DB.prepare('SELECT endpoint, p256dh, auth FROM push_subs WHERE family_id = ? AND member_id != ?')
    .bind(me.family_id, me.id).all()).results;
  if (!subs.length) return;
  let body, url = '#home';
  if (items.length === 1) {
    const d = items[0];
    const what = d.type === 'word'
      ? `ことば「${String(d.word?.text || '').slice(0, 30)}」`
      : `${TYPE_LABEL[d.type] || '作品'}「${String(d.title || TYPE_LABEL[d.type] || '').slice(0, 30)}」`;
    body = `${me.name}が ${what} を保存しました`;
    url = '#item/' + d.id;
  } else {
    body = `${me.name}が ${items.length}点 保存しました`;
  }
  const payload = JSON.stringify({ title: 'キッズギャラリー', body, url, tag: 'kg-new-' + me.family_id });
  const gone = [];
  await Promise.all(subs.map(async sub => {
    try {
      const res = await sendPush(env, sub, payload);
      if (res.status === 404 || res.status === 410) gone.push(sub.endpoint); // 通知の登録が無効になった
    } catch (e) { console.error('push', e); }
  }));
  if (gone.length) await env.DB.prepare(`DELETE FROM push_subs WHERE endpoint IN (${gone.map(() => '?').join(',')})`).bind(...gone).run();
}

// --- Web Push の送信（RFC 8291 の暗号化 aes128gcm ＋ RFC 8292 の VAPID 署名） ---
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const concat = (...arrs) => { const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0)); let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; } return out; };
const te = new TextEncoder();
async function hkdf(salt, ikm, info, bytes) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8));
}
async function vapidAuth(env, endpoint) {
  const pub = unb64u(env.VAPID_PUBLIC_KEY);
  const key = await crypto.subtle.importKey('jwk', {
    kty: 'EC', crv: 'P-256', d: env.VAPID_PRIVATE_KEY, x: b64u(pub.slice(1, 33)), y: b64u(pub.slice(33, 65)), ext: true,
  }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64u(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(te.encode(JSON.stringify({
    aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: env.VAPID_SUBJECT || 'https://shin-shincreate.github.io/kids-gallery/',
  })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(head + '.' + claims));
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${env.VAPID_PUBLIC_KEY}`;
}
async function encryptPayload(p256dh, authSecret, text) {
  const uaPub = unb64u(p256dh), secret = unb64u(authSecret);
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const ikm = await hkdf(secret, shared, concat(te.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, concat(te.encode(text), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // レコードサイズ 4096
  return concat(salt, rs, new Uint8Array([asPub.length]), asPub, cipher);
}
async function sendPush(env, sub, text) {
  return fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await vapidAuth(env, sub.endpoint),
      'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'normal',
    },
    body: await encryptPayload(sub.p256dh, sub.auth, text),
  });
}

// ---------- 同期 ----------
async function pullDocs(env, me, url) {
  const since = Math.max(0, parseInt(url.searchParams.get('since') || '0', 10) || 0);
  const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '200', 10) || 200));
  const [docs, rev] = await env.DB.batch([
    env.DB.prepare('SELECT kind, id, data, updated_at, rev, deleted FROM docs WHERE family_id = ? AND rev > ? ORDER BY rev LIMIT ?').bind(me.family_id, since, limit),
    env.DB.prepare('SELECT rev FROM revs WHERE family_id = ?').bind(me.family_id),
  ]);
  const rows = docs.results;
  const more = rows.length === limit;
  return json({ docs: rows, more, next: rows.length ? rows[rows.length - 1].rev : (rev.results[0]?.rev ?? since) });
}

const blobRefs = data => {
  try {
    const d = typeof data === 'string' ? JSON.parse(data) : data;
    const v = d.video; // 動画の本体は、「家族にも共有する」ものだけがクラウドにある（共有をやめたら、ここから外れて消える）
    return [...(d.photos || []).flatMap(p => [p.full, p.thumb]), d.audio, d.thanksAudio, v?.poster, v?.thumb, v?.share === true ? v.id : null]
      .filter(x => typeof x === 'string' && ID_RE.test(x));
  } catch { return []; }
};

async function pushDocs(req, env, me, ctx) {
  const b = await readJson(req, 4 * 1024 * 1024);
  const docs = Array.isArray(b.docs) ? b.docs : fail(400, '形式が正しくありません');
  if (docs.length > 20) fail(413, '一度に送れるのは20件までです');
  for (const d of docs) {
    if (!KINDS.has(d.kind) || !ID_RE.test(String(d.id)) || !Number.isFinite(d.updatedAt)) fail(400, 'データの形式が正しくありません');
    if (!d.deleted && (typeof d.data !== 'string' || d.data.length > 100000)) fail(400, 'データが大きすぎます');
  }
  if (!docs.length) return json({ ok: true, applied: 0 });

  const fid = me.family_id;
  // 既存の記録をまとめて1回で読む（古い更新を捨てる判定と、不要になった写真の掃除に使う）
  const ph = docs.map(() => '(?, ?)').join(',');
  const binds = docs.flatMap(d => [d.kind, String(d.id)]);
  const existing = (await env.DB.prepare(`SELECT kind, id, data, updated_at, deleted FROM docs WHERE family_id = ? AND (kind, id) IN (VALUES ${ph})`).bind(fid, ...binds).all()).results;
  const ex = new Map(existing.map(r => [r.kind + ':' + r.id, r]));

  const accepted = docs.filter(d => {
    const e = ex.get(d.kind + ':' + d.id);
    return !e || d.updatedAt >= e.updated_at;
  });
  if (!accepted.length) return json({ ok: true, applied: 0 });

  // 版番号をまとめて確保
  const top = (await env.DB.prepare('UPDATE revs SET rev = rev + ? WHERE family_id = ? RETURNING rev').bind(accepted.length, fid).first()).rev;
  const stmts = accepted.map((d, k) => env.DB.prepare(
    `INSERT INTO docs (family_id, kind, id, data, updated_at, rev, deleted) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (family_id, kind, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at, rev = excluded.rev, deleted = excluded.deleted`
  ).bind(fid, d.kind, String(d.id), d.deleted ? null : d.data, d.updatedAt, top - accepted.length + 1 + k, d.deleted ? 1 : 0));

  // 作品から外れた写真・声は、クラウドからも消す（削除された作品の分も）
  const stale = new Set();
  for (const d of accepted) {
    if (d.kind !== 'items') continue;
    const e = ex.get('items:' + d.id);
    if (!e || e.deleted || !e.data) continue;
    const keep = new Set(d.deleted ? [] : blobRefs(d.data));
    for (const r of blobRefs(e.data)) if (!keep.has(r)) stale.add(r);
  }
  if (stale.size) {
    const ids = [...stale];
    stmts.push(env.DB.prepare(`DELETE FROM blobs WHERE family_id = ? AND id IN (${ids.map(() => '?').join(',')})`).bind(fid, ...ids));
  }
  await env.DB.batch(stmts);
  if (stale.size) await env.BLOBS.delete([...stale].map(id => `${fid}/${id}`));
  // 家族にとって新しい作品（はじめて届いた・削除から戻った）だけを知らせる。返事を待たせないよう、裏で送る
  const fresh = accepted.filter(d => d.kind === 'items' && !d.deleted && (!ex.get('items:' + d.id) || ex.get('items:' + d.id).deleted))
    .map(d => { try { return JSON.parse(d.data); } catch { return null; } }).filter(Boolean);
  if (fresh.length) {
    const job = notifyNewItems(env, me, fresh).catch(e => console.error('notify', e));
    if (ctx?.waitUntil) ctx.waitUntil(job); else await job;
  }
  return json({ ok: true, applied: accepted.length });
}

// ---------- 写真・声のファイル ----------
async function putBlob(req, env, me, id) {
  const type = req.headers.get('Content-Type') || '';
  if (!BLOB_TYPES.test(type)) fail(415, 'この種類のファイルは保存できません');
  const isVideo = /^video\//.test(type);
  const len = parseInt(req.headers.get('Content-Length') || '0', 10);
  if (len > (isVideo ? MAX_VIDEO : MAX_BLOB)) fail(413, 'ファイルが大きすぎます');
  const key = `${me.family_id}/${id}`;
  const used = (await env.DB.prepare('SELECT COALESCE(SUM(size), 0) AS bytes FROM blobs WHERE family_id = ? AND id != ?').bind(me.family_id, id).first()).bytes;
  let size;
  if (isVideo) {
    // 動画は大きいので、メモリに載せず、そのまま流し込む（大きさが分かる送り方だけ受け付ける）
    if (!len) fail(411, '動画の大きさが分かりません');
    if (used + len > QUOTA) fail(507, 'クラウドの無料容量がいっぱいです');
    await env.BLOBS.put(key, req.body, { httpMetadata: { contentType: type } });
    size = (await env.BLOBS.head(key))?.size ?? 0;
    if (!size || size > MAX_VIDEO) { await env.BLOBS.delete(key); fail(413, '動画のサイズが正しくありません'); }
  } else {
    const body = await req.arrayBuffer();
    if (!body.byteLength || body.byteLength > MAX_BLOB) fail(413, 'ファイルのサイズが正しくありません');
    if (used + body.byteLength > QUOTA) fail(507, 'クラウドの無料容量がいっぱいです');
    await env.BLOBS.put(key, body, { httpMetadata: { contentType: type } });
    size = body.byteLength;
  }
  await env.DB.prepare('INSERT OR REPLACE INTO blobs (family_id, id, size, created) VALUES (?, ?, ?, ?)')
    .bind(me.family_id, id, size, Date.now()).run();
  return json({ ok: true });
}

async function getBlob(env, me, id) {
  const o = await env.BLOBS.get(`${me.family_id}/${id}`);
  if (!o) fail(404, 'ファイルが見つかりません');
  return new Response(o.body, {
    headers: {
      'Content-Type': o.httpMetadata?.contentType || 'application/octet-stream',
      'Cache-Control': 'private, max-age=31536000, immutable',
    },
  });
}
