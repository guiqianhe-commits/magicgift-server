// Magicgift 独立联机服务器（不依托 Muse）
// Node >= 18；本地文件存储零依赖，Neon 存储需 pg 驱动（package.json）。
// 数据存单个 JSON 文件（DATA_DIR/db.json），写入走临时文件+重命名防损坏。
// 底层规则：本服务器不接收、不存储用户图片，不溶图、不开源用户内容；
// 聊天/房间只存文字。导出/分享原图必须用户在客户端明确勾选（客户端职责）。
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 8787);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
// ===== Neon 持久存储（2027-01-01 准备，先不部署，等千鹤注册好再启用）=====
// Render 免费档无持久磁盘，重新部署/重启就清账号。设了 DATABASE_URL（Neon 免费
// Postgres 连接串）后，整份 db JSON 存 Neon 的 magicgift_kv 表一行，服务器怎么
// 更新重启账号/好友/聊天都在；没设时照旧存本地文件，本地测试不受影响。
// 连接串只放 Render 环境变量，绝不写进代码/仓库。启用步骤见 NEON-迁移说明.md。
const DATABASE_URL = process.env.DATABASE_URL || '';
let pgPool = null;
if (DATABASE_URL) {
  try { const { Pool } = require('pg'); pgPool = new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 3 }); }
  catch (e) { console.error('pg 驱动没装好，退回本地文件存储：', e.message); }
}
if (!pgPool) fs.mkdirSync(DATA_DIR, { recursive: true });

let db = { users: {}, tokens: {}, rooms: {}, messages: [], checkins: {}, postcards: [], games: [], pairThemes: {}, groupCheckins: {}, ocProjects: {}, feedback: [] };
if (!pgPool) { try { db = Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (_) {} }
let saveTimer = null, pgSaving = false, pgDirty = false;
async function pgSaveNow() {
  if (pgSaving) { pgDirty = true; return; }
  pgSaving = true;
  try {
    await pgPool.query(
      'INSERT INTO magicgift_kv (id, data, updated_at) VALUES (1, $1::jsonb, now()) ' +
      'ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()',
      [JSON.stringify(db)]);
  } catch (e) { console.error('保存到 Neon 失败', e.message); }
  pgSaving = false;
  if (pgDirty) { pgDirty = false; pgSaveNow(); }
}
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (pgPool) { pgSaveNow(); return; }
    try {
      const tmp = DB_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db));
      fs.renameSync(tmp, DB_FILE);
    } catch (e) { console.error('保存数据失败', e.message); }
  }, 50);
}
async function initStorage() {
  if (!pgPool) return 'file';
  await pgPool.query('CREATE TABLE IF NOT EXISTS magicgift_kv (id int PRIMARY KEY, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())');
  const r = await pgPool.query('SELECT data FROM magicgift_kv WHERE id = 1');
  if (r.rows.length && r.rows[0].data) db = Object.assign(db, r.rows[0].data);
  else await pgSaveNow(); // 首次启用：把当前（空）库写入，之后以 Neon 为准
  return 'neon';
}

// ---------- 工具 ----------
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newFriendCode() {
  let code;
  do {
    code = 'F-' + Array.from({ length: 6 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');
  } while (Object.values(db.users).some((u) => u.friendCode === code));
  return code;
}
function newRoomCode() {
  let code;
  do {
    code = 'MG-' + Array.from({ length: 6 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');
  } while (Object.values(db.rooms).some((r) => r.roomCode === code));
  return code;
}
function hashPassword(password, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return salt + ':' + hash;
}
function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const candidate = crypto.scryptSync(String(password), salt, 64);
  return crypto.timingSafeEqual(candidate, Buffer.from(hash, 'hex'));
}
const normCode = (c) => String(c || '').trim().toUpperCase().replace(/^F-?/, 'F-');
const userByCode = (code) => Object.values(db.users).find((u) => u.friendCode === normCode(code));
const presenceOf=(u)=>{const online=!!u.lastSeenAt&&Date.now()-u.lastSeenAt<90000&&u.status!=='invisible';
 return {online,status:online?(u.status||'online'):'offline',statusText:u.statusText||'',lastSeenAt:u.lastSeenAt||0};};
function publicUser(u) {
  return { username: u.username, nickname: u.nickname, friendCode: u.friendCode,
    hasEntryPassword: !!u.entryPasswordHash, createdAt: u.createdAt,
    avatar:u.avatar||'',city:u.city||'',shareWeather:!!u.shareWeather,
    weather:u.weather||null,...presenceOf(u) };
}
function friendBrief(u,me){
 const unread=db.messages.filter(m=>m.from===u.username&&m.to===me.username&&!m.readAt).length;
 return {username:u.username,nickname:u.nickname,friendCode:u.friendCode,avatar:u.avatar||'',
  unread,...presenceOf(u),
  city:u.shareWeather?(u.city||''):'',weather:u.shareWeather?(u.weather||null):null};
}
const typingMap=new Map(); // username-> {to,at} 内存态，不落盘
function issueToken(username) {
  const token = crypto.randomBytes(32).toString('hex');
  db.tokens[token] = { username, createdAt: Date.now() };
  save();
  return token;
}
// 找回限流：同一 IP 10 分钟最多 10 次
const recoverAttempts = new Map();
function recoverRateLimited(ip) {
  const now = Date.now();
  const list = (recoverAttempts.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  list.push(now);
  recoverAttempts.set(ip, list);
  return list.length > 10;
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'X-Content-Type-Options':'nosniff','Cache-Control':'no-store','Referrer-Policy':'no-referrer',
  });
  res.end(body);
}
const fail = (res, status, message, extra) => send(res, status, Object.assign({ ok: false, message }, extra));
function readBody(req) {
  return new Promise((resolve) => {
    let raw = '', tooBig = false, done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    req.on('data', (c) => {
      if (tooBig) return;
      raw += c;
      if (raw.length > 3e6) { tooBig = true; raw = ''; }
    });
    req.on('end', () => {
      if (tooBig) return finish({});
      try { finish(JSON.parse(raw || '{}')); } catch (_) { finish({}); }
    });
    req.on('error', () => finish({}));
  });
}
// Render 等托管在反向代理后面，socket 地址是代理的、全站共用，
// 限流按它算会全站互相锁；优先取 X-Forwarded-For 第一个真实 IP
function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xff || req.socket.remoteAddress || '?';
}
function authUser(req) {
  const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization || '');
  if (!m) return null;
  const session = db.tokens[m[1]];
  return session ? db.users[session.username] || null : null;
}
const today = () => new Date().toISOString().slice(0, 10);

// APP 自动检查更新：团团维护新版时改 app-version.json（版本号/更新说明/下载地址）
// 并随服务器一起重新部署；也可用环境变量临时覆盖。客户端打开时查 /app-version。
function appVersionInfo() {
  let info = { latestVersion: '1.0.13', notes: '', downloadUrl: '', publishedAt: '' };
  try { info = Object.assign(info, JSON.parse(fs.readFileSync(path.join(__dirname, 'app-version.json'), 'utf8'))); } catch (_) {}
  if (process.env.APP_LATEST_VERSION) info.latestVersion = process.env.APP_LATEST_VERSION;
  if (process.env.APP_UPDATE_NOTES) info.notes = process.env.APP_UPDATE_NOTES;
  if (process.env.APP_DOWNLOAD_URL) info.downloadUrl = process.env.APP_DOWNLOAD_URL;
  if (process.env.APP_DOWNLOAD_SHA256) info.sha256 = process.env.APP_DOWNLOAD_SHA256;
  if (process.env.APP_DOWNLOAD_SIZE) info.size = Number(process.env.APP_DOWNLOAD_SIZE);
  return info;
}

const EFFECT_POOL = ['星星雨', '爱心泡泡', '彩虹桥', '雪花飘飘', '烟花绽放', '萤火虫', '樱花雨', '金币雨'];
function grantEffect(user) {
  const name = EFFECT_POOL[crypto.randomInt(EFFECT_POOL.length)];
  const found = (user.effects || (user.effects = [])).find((e) => e.name === name);
  if (found) found.count += 1; else user.effects.push({ id: crypto.randomUUID(), name, count: 1 });
  return name;
}
const pairKey = (a, b) => [a, b].sort().join('|');

// 商店特效目录（金币兑换，种类做多，发送可多种叠加）
const EFFECT_CATALOG = [
  { name: '星星雨', icon: '⭐', price: 20 }, { name: '爱心泡泡', icon: '💗', price: 20 },
  { name: '彩虹桥', icon: '🌈', price: 35 }, { name: '雪花飘飘', icon: '❄️', price: 25 },
  { name: '烟花绽放', icon: '🎆', price: 50 }, { name: '萤火虫', icon: '✨', price: 30 },
  { name: '樱花雨', icon: '🌸', price: 30 }, { name: '金币雨', icon: '🪙', price: 60 },
  { name: '月亮灯', icon: '🌙', price: 35 }, { name: '太阳花开', icon: '🌻', price: 25 },
  { name: '蝴蝶飞舞', icon: '🦋', price: 40 }, { name: '气球升空', icon: '🎈', price: 25 },
  { name: '流星划过', icon: '☄️', price: 55 }, { name: '极光幕', icon: '🌌', price: 80 },
  { name: '糖果雨', icon: '🍬', price: 30 }, { name: '泡泡浴', icon: '🫧', price: 20 },
  { name: '羽毛飘落', icon: '🪶', price: 35 }, { name: '音符跳动', icon: '🎵', price: 25 },
  { name: '小狗脚印', icon: '🐾', price: 30 }, { name: '猫爪拍拍', icon: '🐱', price: 30 },
  { name: '草莓蛋糕', icon: '🍰', price: 45 }, { name: '珍珠光泽', icon: '🦪', price: 65 },
  { name: '魔法闪粉', icon: '🪄', price: 70 }, { name: '云朵棉花糖', icon: '☁️', price: 25 },
];
function ensureCoins(user) {
  if (typeof user.coins !== 'number') user.coins = 50; // 老用户/新用户欢迎金币
  if (!user.coinLog || user.coinLog.date !== today()) user.coinLog = { date: today(), chat: 0, game: 0 };
  return user.coins;
}
// 得币防刷：聊天每天最多 20、游戏每天最多 15，签到固定 20
function earnCoins(user, amount, kind) {
  ensureCoins(user);
  const caps = { chat: 20, game: 15 };
  if (caps[kind] != null) {
    const room = Math.max(0, caps[kind] - (user.coinLog[kind] || 0));
    amount = Math.min(amount, room);
    user.coinLog[kind] = (user.coinLog[kind] || 0) + amount;
  }
  user.coins += amount;
  return amount;
}
function grantEffectByName(user, name) {
  const found = (user.effects || (user.effects = [])).find((e) => e.name === name);
  if (found) found.count += 1; else user.effects.push({ id: crypto.randomUUID(), name, count: 1 });
}



// ---------- 反馈板块：发送到固定邮箱 ----------
// 固定收件邮箱（千鹤指定）。自动发邮件需配置邮件服务：
// 在 Render 环境变量里设置 RESEND_API_KEY（Resend 邮件服务）和可选 FEEDBACK_FROM
// （已验证域名发件地址，默认 onboarding@resend.dev 仅测试）。
// 未配置时反馈只存服务器并如实返回 emailed:false，客户端会引导用邮件客户端发送，绝不假装已发。
const FEEDBACK_EMAIL = process.env.FEEDBACK_EMAIL || 'yumulin1120@gmail.com';
async function emailFeedback(fb) {
  const key = process.env.RESEND_API_KEY;
  if (!key) return { emailed: false, reason: '邮件服务未配置（服务器缺 RESEND_API_KEY）' };
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: process.env.FEEDBACK_FROM || 'Magicgift 反馈 <onboarding@resend.dev>',
        to: [FEEDBACK_EMAIL],
        subject: '[Magicgift反馈] ' + fb.type,
        text: '类型：' + fb.type + '\n内容：\n' + fb.content +
          '\n\n联系方式：' + (fb.contact || '未填') +
          '\n用户：' + (fb.username || '未登录') +
          '\nAPP版本：' + (fb.appVersion || '未知') +
          '\n时间：' + new Date(fb.at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }),
      }),
    });
    if (!r.ok) return { emailed: false, reason: '邮件服务返回 HTTP ' + r.status };
    return { emailed: true };
  } catch (e) { return { emailed: false, reason: '邮件服务连接失败：' + e.message }; }
}

// ---------- 路由 ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (p === '/health') return send(res, 200, { ok: true, service: 'magicgift-server', users: Object.keys(db.users).length, persistent: !!(DATABASE_URL || process.env.DATA_DIR), storage: pgPool ? 'neon' : 'file', version: appVersionInfo().latestVersion });
  if ((p === '/app-version' || p === '/api/app-version') && req.method === 'GET') {
    return send(res, 200, Object.assign({ ok: true, service: 'magicgift-server' }, appVersionInfo()));
  }
  if (p === '/' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<h1>Magicgift 联机服务器</h1><p>运行中。用 Magicgift APP 登录注册即可联机。</p>');
  }
  const body = req.method === 'POST' ? await readBody(req) : {};
  const me = authUser(req);
  if(me){me.lastSeenAt=Date.now();save();} // 在线心跳：任何已登录请求都刷新
  const needAuth = () => { if (!me) { fail(res, 401, '请先登录'); return true; } return false; };

  try {

    // 反馈板块：用户选类型填内容，自动发送到固定邮箱；未配邮件服务则存服务器并如实说明
    if ((p === '/api/feedback' || p === '/feedback') && req.method === 'POST') {
      const type = String(body.type || '其他').slice(0, 30);
      const content = String(body.content || '').trim().slice(0, 4000);
      if (!content) return fail(res, 400, '反馈内容不能为空');
      const recent = (db.feedback || []).filter((f) => Date.now() - f.at < 60000 && f.ip === clientIp(req));
      if (recent.length >= 5) return fail(res, 429, '反馈太频繁了，歇一分钟再发');
      const fb = { id: crypto.randomBytes(6).toString('hex'), type, content,
        contact: String(body.contact || '').slice(0, 120),
        username: me ? me.username : '', appVersion: String(body.appVersion || '').slice(0, 20),
        ip: clientIp(req), at: Date.now(), emailed: false };
      db.feedback = db.feedback || []; db.feedback.push(fb); save();
      const r = await emailFeedback(fb);
      fb.emailed = r.emailed; save();
      return send(res, 200, { ok: true, stored: true, emailed: r.emailed, to: FEEDBACK_EMAIL,
        message: r.emailed ? '反馈已发送到 ' + FEEDBACK_EMAIL
          : '反馈已存到服务器，但邮件服务还没配置，暂时没能自动发到邮箱（' + r.reason + '）' });
    }
    // 注册：用户名+密码，生成六位好友码（固定不变）
    if (p === '/api/register' && req.method === 'POST') {
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      if (username.length < 2 || username.length > 24) return fail(res, 400, '用户名要 2–24 个字');
      if (password.length < 6) return fail(res, 400, '密码至少 6 位');
      if (db.users[username]) return fail(res, 409, '这个用户名已经注册过了，直接登录吧');
      const user = {
        username, nickname: String(body.nickname || username).slice(0, 24),
        passwordHash: hashPassword(password), friendCode: newFriendCode(),
        entryPasswordHash: null, friends: [], pendingIn: [], favorites: [], remarks: {}, effects: [], coins: 50, coinLog: null,
        createdAt: Date.now(),
      };
      db.users[username] = user; save();
      return send(res, 200, { ok: true, token: issueToken(username), user: publicUser(user) });
    }
    // 登录
    if (p === '/api/login' && req.method === 'POST') {
      const user = db.users[String(body.username || '').trim()];
      if (!user || !verifyPassword(body.password || '', user.passwordHash)) {
        return fail(res, 401, '用户名或密码不对');
      }
      return send(res, 200, { ok: true, token: issueToken(user.username), user: publicUser(user) });
    }
    // 换设备凭好友码接回空间：设了进入密码时光有好友码进不了
    if (p === '/api/recover' && req.method === 'POST') {
      if (recoverRateLimited(clientIp(req))) {
        return fail(res, 429, '找回尝试太多次了，休息 10 分钟再试');
      }
      const user = userByCode(body.friendCode);
      if (!user) return fail(res, 404, '这个好友码在这台服务器上找不到，检查一下有没有填错', { reason: 'not_found' });
      if (user.entryPasswordHash) {
        if (!body.entryPassword) return fail(res, 403, '这个空间设置了进入密码，请输入进入密码', { reason: 'needs_password' });
        if (!verifyPassword(body.entryPassword, user.entryPasswordHash)) {
          return fail(res, 403, '进入密码不对', { reason: 'wrong_password' });
        }
      }
      return send(res, 200, { ok: true, token: issueToken(user.username), user: publicUser(user) });
    }

    if (p === '/api/me' && req.method === 'GET') {
      if (needAuth()) return;
      return send(res, 200, { ok: true, user: publicUser(me) });
    }
    // 可选自设进入密码：必须 confirm=true（客户端勾选“我愿意设置”），不强迫
    if (p === '/api/entry-password' && req.method === 'POST') {
      if (needAuth()) return;
      if (body.confirm !== true) return fail(res, 400, '请先确认你愿意设置进入密码');
      if (body.password) {
        if (String(body.password).length < 4) return fail(res, 400, '进入密码至少 4 位');
        me.entryPasswordHash = hashPassword(body.password);
      } else {
        me.entryPasswordHash = null; // 传空 = 取消进入密码
      }
      save();
      return send(res, 200, { ok: true, hasEntryPassword: !!me.entryPasswordHash });
    }
    // 认领旧好友码（旧码不变原则）：旧码在本服务器无人使用时可绑定到自己账户
    if (p === '/api/claim-code' && req.method === 'POST') {
      if (needAuth()) return;
      const code = normCode(body.friendCode);
      if (!/^F-[A-Z0-9]{6}$/.test(code)) return fail(res, 400, '好友码格式不对，应为 F- 加六位');
      const holder = userByCode(code);
      if (holder && holder.username !== me.username) return fail(res, 409, '这个好友码已经被别人用了');
      me.friendCode = code; save();
      return send(res, 200, { ok: true, user: publicUser(me) });
    }

    // 个人资料：头像照片（用户主动选才上传，只给好友看）、城市与天气分享（自愿）、在线状态
    if (p === '/api/profile' && req.method === 'POST') {
      if (needAuth()) return;
      if (body.nickname!==undefined) me.nickname=String(body.nickname||me.nickname).slice(0,24)||me.nickname;
      if (body.avatar!==undefined){
        const av=String(body.avatar||'');
        if(av&&(!/^data:image\/(png|jpe?g|webp|gif);base64,/.test(av)||av.length>300000))
          return fail(res,400,'头像图片太大了，换一张小一点的（客户端会自动压缩）');
        me.avatar=av;
      }
      if (body.city!==undefined) me.city=String(body.city||'').slice(0,30);
      if (body.shareWeather!==undefined) me.shareWeather=!!body.shareWeather;
      if (body.weather!==undefined) me.weather=body.weather?{
        city:String(body.weather.city||me.city||'').slice(0,30),
        temp:body.weather.temp==null?null:Number(body.weather.temp),
        cond:String(body.weather.cond||'').slice(0,20),at:Date.now()}:null;
      if (body.status!==undefined&&['online','busy','away','invisible'].includes(body.status)) me.status=body.status;
      if (body.statusText!==undefined) me.statusText=String(body.statusText||'').slice(0,40);
      me.lastSeenAt=Date.now(); save();
      return send(res,200,{ok:true,user:publicUser(me)});
    }
    if (p === '/api/presence' && req.method === 'POST') {
      if (needAuth()) return;
      if (['online','busy','away','invisible'].includes(body.status)) me.status=body.status;
      if (body.statusText!==undefined) me.statusText=String(body.statusText||'').slice(0,40);
      if (body.weather&&me.shareWeather) me.weather={city:String(body.weather.city||me.city||'').slice(0,30),
        temp:body.weather.temp==null?null:Number(body.weather.temp),cond:String(body.weather.cond||'').slice(0,20),at:Date.now()};
      me.lastSeenAt=Date.now(); save();
      return send(res,200,{ok:true,...presenceOf(me)});
    }
    if (p === '/api/typing' && req.method === 'POST') {
      if (needAuth()) return;
      const target=userByCode(body.toCode);
      if(!target||!me.friends.includes(target.username)) return fail(res,403,'先加好友哦');
      typingMap.set(me.username,{to:target.username,at:Date.now()});
      return send(res,200,{ok:true});
    }
    // 好友：凭好友码发申请 -> 对方接受 -> 双向好友
    if (p === '/api/friends/add' && req.method === 'POST') {
      if (needAuth()) return;
      const target = userByCode(body.friendCode);
      if (!target) return fail(res, 404, '找不到这个好友码');
      if (target.username === me.username) return fail(res, 400, '不能加自己哦');
      if (me.friends.includes(target.username)) return fail(res, 409, '已经是好友啦');
      if (!target.pendingIn.includes(me.username)) target.pendingIn.push(me.username);
      save();
      return send(res, 200, { ok: true, message: '好友申请已发送，等对方接受' });
    }
    if (p === '/api/friends/accept' && req.method === 'POST') {
      if (needAuth()) return;
      const from = userByCode(body.friendCode);
      if (!from || !me.pendingIn.includes(from.username)) return fail(res, 404, '没有这个好友申请');
      me.pendingIn = me.pendingIn.filter((u) => u !== from.username);
      if (!me.friends.includes(from.username)) me.friends.push(from.username);
      if (!from.friends.includes(me.username)) from.friends.push(me.username);
      save();
      return send(res, 200, { ok: true, message: '已成为好友' });
    }
    if (p === '/api/friends' && req.method === 'GET') {
      if (needAuth()) return;
      return send(res, 200, { ok: true, me: publicUser(me),
        friends: me.friends.map((n) => db.users[n]).filter(Boolean).map(u=>friendBrief(u,me)),
        pendingIn: me.pendingIn.map((n) => db.users[n]).filter(Boolean).map(u=>friendBrief(u,me)) });
    }

    // 聊天（文字）
    if (p === '/api/chat' && req.method === 'POST') {
      if (needAuth()) return;
      const target = userByCode(body.toCode);
      const text = String(body.text || '').trim().slice(0, 2000);
      if (!target) return fail(res, 404, '找不到对方');
      if (!me.friends.includes(target.username)) return fail(res, 403, '先加好友才能聊天');
      // 发送照片/文件保留：用户主动发送才存，大小受限，不做任何 AI 处理/开源
      let attachment = null;
      if (body.attachment && body.attachment.dataUrl) {
        const dataUrl = String(body.attachment.dataUrl);
        if (dataUrl.length > 900000) return fail(res, 400, '文件太大了，压缩到 600KB 以内再发');
        if (!/^data:(image\/(png|jpe?g|webp|gif)|application\/|text\/)/.test(dataUrl)) return fail(res, 400, '这个文件类型不能发');
        attachment = { name: String(body.attachment.name || '文件').slice(0, 80), dataUrl,
          kind: dataUrl.startsWith('data:image/') ? 'image' : 'file' };
      }
      if (!text && !attachment) return fail(res, 400, '消息不能为空');
      const msg = { id: crypto.randomUUID(), from: me.username, to: target.username,
        text: text || (attachment.kind === 'image' ? '[照片]' : '[文件] ' + attachment.name),
        attachment, at: Date.now() };
      db.messages.push(msg);
      const earned = earnCoins(me, 1, 'chat'); // 发消息得 1 金币，每日上限 20
      save();
      return send(res, 200, { ok: true, message: msg, coins: me.coins, earned });
    }
    if (p === '/api/chat' && req.method === 'GET') {
      if (needAuth()) return;
      const other = userByCode(url.searchParams.get('with'));
      if (!other) return fail(res, 404, '找不到对方');
      const list = db.messages.filter((m) =>
        (m.from === me.username && m.to === other.username) ||
        (m.from === other.username && m.to === me.username)).slice(-200);
      let changed=false;
      list.forEach(m=>{if(m.to===me.username&&!m.readAt){m.readAt=Date.now();changed=true;}});
      if(changed)save();
      const tp=typingMap.get(other.username);
      return send(res, 200, { ok: true, messages: list, friend: friendBrief(other,me),
        typing: !!(tp&&tp.to===me.username&&Date.now()-tp.at<6000) });
    }

    // 房间（共同养 OC 基础：房间码加入、成员、OC 文字设定共享）
    if (p === '/api/rooms' && req.method === 'POST') {
      if (needAuth()) return;
      const invited=(Array.isArray(body.memberCodes)?body.memberCodes:[]).slice(0,50)
        .map(c=>userByCode(c)).filter(u=>u&&me.friends.includes(u.username)).map(u=>u.username);
      const room = {
        id: crypto.randomUUID(), roomCode: newRoomCode(),
        name: String(body.name || '我们的 OC 小窝').slice(0, 30),
        owner: me.username, members: [...new Set([me.username,...invited])],
        oc: { name: '', note: '', mood: '' }, createdAt: Date.now(),
      };
      db.rooms[room.id] = room; save();
      return send(res, 200, { ok: true, room });
    }
    if (p === '/api/rooms/join' && req.method === 'POST') {
      if (needAuth()) return;
      const code = String(body.roomCode || '').trim().toUpperCase();
      const room = Object.values(db.rooms).find((r) => r.roomCode === code);
      if (!room) return fail(res, 404, '找不到这个房间码');
      if (!room.members.includes(me.username)) room.members.push(me.username);
      save();
      return send(res, 200, { ok: true, room });
    }
    if (p === '/api/rooms/invite' && req.method === 'POST') {
      if (needAuth()) return;
      const room=db.rooms[body.roomId];
      if(!room||!room.members.includes(me.username)) return fail(res,404,'找不到这个房间');
      const target=userByCode(body.friendCode);
      if(!target||!me.friends.includes(target.username)) return fail(res,403,'只能拉自己的好友进群');
      if(!room.members.includes(target.username)) room.members.push(target.username);
      save(); return send(res,200,{ok:true,room});
    }
    if (p === '/api/rooms' && req.method === 'GET') {
      if (needAuth()) return;
      const rooms = Object.values(db.rooms).filter((r) => r.members.includes(me.username))
        .map(r=>({...r,messages:undefined,memberDetails:r.members.map(n=>db.users[n]).filter(Boolean)
          .map(u=>({username:u.username,nickname:u.nickname,avatar:u.avatar||'',...presenceOf(u)})),
          unread:(r.messages||[]).filter(m=>m.from!==me.username&&!(m.readBy||[]).includes(me.username)).length}));
      return send(res, 200, { ok: true, rooms });
    }
    if (p === '/api/rooms/oc' && req.method === 'POST') {
      if (needAuth()) return;
      const room = db.rooms[body.roomId];
      if (!room || !room.members.includes(me.username)) return fail(res, 404, '找不到这个房间');
      room.oc = {
        name: String(body.oc?.name || '').slice(0, 30),
        note: String(body.oc?.note || '').slice(0, 500),
        mood: String(body.oc?.mood || '').slice(0, 50),
        updatedBy: me.nickname, updatedAt: Date.now(),
      };
      save();
      return send(res, 200, { ok: true, room });
    }

    // 签到
    if (p === '/api/checkin' && req.method === 'POST') {
      if (needAuth()) return;
      const list = db.checkins[me.username] || (db.checkins[me.username] = []);
      const already = list.includes(today());
      let granted = null;
      let earned = 0;
      if (!already) { list.push(today()); granted = grantEffect(me); earned = earnCoins(me, 20, 'checkin'); }
      save();
      return send(res, 200, { ok: true, already, total: list.length, dates: list.slice(-31), granted, coins: ensureCoins(me), earned });
    }
    if (p === '/api/checkin' && req.method === 'GET') {
      if (needAuth()) return;
      const list = db.checkins[me.username] || [];
      return send(res, 200, { ok: true, today: list.includes(today()), total: list.length, dates: list.slice(-31) });
    }

    // 收藏同步（文字条目：标题+链接，不存图片）
    if (p === '/api/favorites' && req.method === 'POST') {
      if (needAuth()) return;
      if (Array.isArray(body.favorites)) {
        me.favorites = body.favorites.slice(0, 500).map((f) => ({
          title: String(f.title || '').slice(0, 100), url: String(f.url || '').slice(0, 500),
        }));
        save();
      }
      return send(res, 200, { ok: true, favorites: me.favorites });
    }
    if (p === '/api/favorites' && req.method === 'GET') {
      if (needAuth()) return;
      return send(res, 200, { ok: true, favorites: me.favorites });
    }


    // 互相备注
    if (p === '/api/remarks' && req.method === 'POST') {
      if (needAuth()) return;
      const target = userByCode(body.friendCode);
      if (!target) return fail(res, 404, '找不到对方');
      (me.remarks || (me.remarks = {}))[target.username] = String(body.remark || '').slice(0, 20);
      save();
      return send(res, 200, { ok: true, remarks: me.remarks });
    }
    if (p === '/api/remarks' && req.method === 'GET') {
      if (needAuth()) return;
      return send(res, 200, { ok: true, remarks: me.remarks || {} });
    }
    // 弹一弹/震动/戳一戳/双击拍一拍：作为特殊消息进聊天流
    if (p === '/api/poke' && req.method === 'POST') {
      if (needAuth()) return;
      const target = userByCode(body.toCode);
      const types = ['弹一弹', '震动', '戳一戳', '拍一拍'];
      if (!target || !me.friends.includes(target.username)) return fail(res, 403, '先加好友哦');
      const type = types.includes(body.type) ? body.type : '戳一戳';
      const msg = { id: crypto.randomUUID(), from: me.username, to: target.username,
        text: `${me.nickname} ${type}了你`, type: 'poke', pokeType: type, at: Date.now() };
      db.messages.push(msg); save();
      return send(res, 200, { ok: true, message: msg });
    }
    // 群聊消息（房间内）
    if (p === '/api/rooms/message' && req.method === 'POST') {
      if (needAuth()) return;
      const room = db.rooms[body.roomId];
      const text = String(body.text || '').trim().slice(0, 2000);
      if (!room || !room.members.includes(me.username)) return fail(res, 404, '找不到这个房间');
      let attachment=null;
      if(body.attachment&&body.attachment.dataUrl){
        const dataUrl=String(body.attachment.dataUrl);
        if(dataUrl.length>900000) return fail(res,400,'文件太大了，压缩到 600KB 以内再发');
        if(!/^data:(image\/(png|jpe?g|webp|gif)|application\/|text\/)/.test(dataUrl)) return fail(res,400,'这个文件类型不能发');
        attachment={name:String(body.attachment.name||'文件').slice(0,80),dataUrl,kind:dataUrl.startsWith('data:image/')?'image':'file'};
      }
      if(!text&&!attachment) return fail(res,400,'消息不能为空');
      const msg = { id: crypto.randomUUID(), roomId: room.id, from: me.username,
        fromNickname: me.nickname, avatar: me.avatar||'',
        text: text||(attachment.kind==='image'?'[照片]':'[文件] '+attachment.name),
        attachment, readBy:[me.username], at: Date.now() };
      (room.messages || (room.messages = [])).push(msg); save();
      return send(res, 200, { ok: true, message: msg });
    }
    if (p === '/api/rooms/messages' && req.method === 'GET') {
      if (needAuth()) return;
      const room = db.rooms[url.searchParams.get('roomId')];
      if (!room || !room.members.includes(me.username)) return fail(res, 404, '找不到这个房间');
      let changed=false;
      (room.messages||[]).forEach(m=>{m.readBy=m.readBy||[];if(!m.readBy.includes(me.username)){m.readBy.push(me.username);changed=true;}});
      if(changed)save();
      return send(res, 200, { ok: true, messages: (room.messages || []).slice(-200),
        memberDetails: room.members.map(n=>db.users[n]).filter(Boolean)
          .map(u=>({username:u.username,nickname:u.nickname,avatar:u.avatar||'',...presenceOf(u)})) });
    }
    // 聊天背景与共屏主题（两人共享同一主题）
    if (p === '/api/chat-theme' && req.method === 'POST') {
      if (needAuth()) return;
      const target = userByCode(body.withCode);
      if (!target||!me.friends.includes(target.username)) return fail(res, 403, '先加好友哦');
      const bg=String(body.background||'');
      if(bg&&!/^(linear-gradient\(|radial-gradient\(|#[0-9a-fA-F]{3,8}$|data:image\/(png|jpe?g|webp|gif);base64,)/.test(bg))
        return fail(res,400,'壁纸格式不对');
      if(bg.length>900000) return fail(res,400,'壁纸图片太大了，换一张小一点的');
      const theme = { name: String(body.theme || '').slice(0, 30),
        background: bg, setBy: me.nickname, at: Date.now() };
      (db.pairThemes || (db.pairThemes = {}))[pairKey(me.username, target.username)] = theme;
      save();
      return send(res, 200, { ok: true, theme });
    }
    if (p === '/api/chat-theme' && req.method === 'GET') {
      if (needAuth()) return;
      const target = userByCode(url.searchParams.get('with'));
      if (!target||!me.friends.includes(target.username)) return fail(res, 403, '先加好友哦');
      return send(res, 200, { ok: true, theme: (db.pairThemes || {})[pairKey(me.username, target.username)] || null });
    }
    // 明信片
    if (p === '/api/postcards' && req.method === 'POST') {
      if (needAuth()) return;
      const target = userByCode(body.toCode);
      if (!target || !me.friends.includes(target.username)) return fail(res, 403, '先加好友哦');
      const card = { id: crypto.randomUUID(), from: me.username, fromNickname: me.nickname,
        to: target.username, text: String(body.text || '').slice(0, 500),
        theme: String(body.theme || '星空').slice(0, 20), at: Date.now() };
      (db.postcards || (db.postcards = [])).push(card); save();
      return send(res, 200, { ok: true, postcard: card });
    }
    if (p === '/api/postcards' && req.method === 'GET') {
      if (needAuth()) return;
      const list = (db.postcards || []).filter((c) => c.to === me.username || c.from === me.username).slice(-50);
      return send(res, 200, { ok: true, postcards: list });
    }
    // 私聊小游戏：石头剪刀布（挑战/应战）、投硬币、掷骰子（服务器出结果，双方同看）
    if (p === '/api/games' && req.method === 'POST') {
      if (needAuth()) return;
      const target = userByCode(body.toCode);
      if (!target || !me.friends.includes(target.username)) return fail(res, 403, '先加好友哦');
      const game = { id: crypto.randomUUID(), game: body.game, from: me.username,
        to: target.username, at: Date.now(), status: 'pending' };
      if (body.game === 'rps') {
        if (!['石头', '剪刀', '布'].includes(body.choice)) return fail(res, 400, '选石头、剪刀或布');
        game.fromChoice = body.choice;
      } else if (body.game === 'coin') {
        game.result = crypto.randomInt(2) ? '正面' : '反面'; game.status = 'done';
      } else if (body.game === 'dice') {
        game.result = 1 + crypto.randomInt(6); game.status = 'done';
      } else return fail(res, 400, '没有这个游戏');
      (db.games || (db.games = [])).push(game);
      const label = { rps: '石头剪刀布', coin: '投硬币', dice: '掷骰子' }[body.game];
      db.messages.push({ id: crypto.randomUUID(), from: me.username, to: target.username, type: 'game',
        text: game.status === 'done' ? `${me.nickname} ${label}：${game.result}` : `${me.nickname} 发起石头剪刀布，等你出招`,
        gameId: game.id, at: Date.now() });
      const earned = game.status === 'done' ? earnCoins(me, 3, 'game') : 0;
      save();
      return send(res, 200, { ok: true, game: { ...game, fromChoice: undefined }, coins: ensureCoins(me), earned });
    }
    if (p === '/api/games/respond' && req.method === 'POST') {
      if (needAuth()) return;
      const game = (db.games || []).find((g) => g.id === body.gameId);
      if (!game || game.to !== me.username || game.status !== 'pending') return fail(res, 404, '没有这个待应战的游戏');
      if (!['石头', '剪刀', '布'].includes(body.choice)) return fail(res, 400, '选石头、剪刀或布');
      game.toChoice = body.choice; game.status = 'done';
      const beats = { 石头: '剪刀', 剪刀: '布', 布: '石头' };
      game.result = game.fromChoice === game.toChoice ? '平局'
        : beats[game.fromChoice] === game.toChoice ? '发起方胜' : '应战方胜';
      db.messages.push({ id: crypto.randomUUID(), from: me.username, to: game.from, type: 'game',
        text: `石头剪刀布结果：${game.fromChoice} 对 ${game.toChoice}，${game.result}`, gameId: game.id, at: Date.now() });
      earnCoins(me, 3, 'game');
      const fromUser = db.users[game.from];
      if (fromUser) earnCoins(fromUser, 3, 'game');
      save();
      return send(res, 200, { ok: true, game, coins: ensureCoins(me) });
    }
    if (p === '/api/games' && req.method === 'GET') {
      if (needAuth()) return;
      const list = (db.games || []).filter((g) => g.from === me.username || g.to === me.username)
        .slice(-30).map((g) => g.status === 'pending' && g.to === me.username ? { ...g, fromChoice: undefined } : g);
      return send(res, 200, { ok: true, games: list });
    }
    // 隔空投送：特效背包 + 好友间投送（签到盲盒自动入包）
    if (p === '/api/effects' && req.method === 'GET') {
      if (needAuth()) return;
      return send(res, 200, { ok: true, effects: me.effects || [], coins: ensureCoins(me) });
    }
    // 商店：金币兑换隔空投送特效
    if (p === '/api/shop' && req.method === 'GET') {
      if (needAuth()) return;
      return send(res, 200, { ok: true, coins: ensureCoins(me), catalog: EFFECT_CATALOG, effects: me.effects || [],
        earnRules: '发消息+1/条（每天最多20）、签到+20、小游戏+3/局（每天最多15）' });
    }
    if (p === '/api/shop/buy' && req.method === 'POST') {
      if (needAuth()) return;
      const item = EFFECT_CATALOG.find((c) => c.name === body.name);
      if (!item) return fail(res, 404, '商店里没有这个特效');
      ensureCoins(me);
      if (me.coins < item.price) return fail(res, 400, '金币不够，还差 ' + (item.price - me.coins) + ' 个。聊天、签到、小游戏都能得币');
      me.coins -= item.price;
      grantEffectByName(me, item.name);
      save();
      return send(res, 200, { ok: true, coins: me.coins, effects: me.effects, bought: item.name });
    }
    if (p === '/api/effects/airdrop' && req.method === 'POST') {
      if (needAuth()) return;
      const target = userByCode(body.toCode);
      if (!target || !me.friends.includes(target.username)) return fail(res, 403, '先加好友哦');
      // 多种特效重合叠加发送：effectIds 数组（兼容旧单发 effectId）
      const ids = Array.isArray(body.effectIds) && body.effectIds.length ? body.effectIds : [body.effectId];
      if (ids.length > 8) return fail(res, 400, '一次最多叠加 8 种特效');
      const items = [];
      const need = {};
      for (const id of ids) need[id] = (need[id] || 0) + 1;
      for (const [id, n] of Object.entries(need)) {
        const item = (me.effects || []).find((e) => e.id === id && e.count >= n);
        if (!item) return fail(res, 404, '背包里特效不够，刷新看看');
        items.push({ item, n });
      }
      const names = [];
      for (const { item, n } of items) {
        item.count -= n;
        for (let i = 0; i < n; i++) { grantEffectByName(target, item.name); names.push(item.name); }
      }
      db.messages.push({ id: crypto.randomUUID(), from: me.username, to: target.username, type: 'airdrop',
        effects: names,
        text: names.length > 1
          ? `${me.nickname} 隔空投送了叠加特效「${names.join(' + ')}」给你`
          : `${me.nickname} 隔空投送了特效「${names[0]}」给你`, at: Date.now() });
      save();
      return send(res, 200, { ok: true, effects: me.effects, sent: names });
    }



    // 群聊打卡：多人创建群打卡、成员每日打卡、没打卡自动提醒（客户端轮询状态）
    if (p === '/api/rooms/checkin/create' && req.method === 'POST') {
      if (needAuth()) return;
      const room = db.rooms[body.roomId];
      if (!room || !room.members.includes(me.username)) return fail(res, 404, '找不到这个房间');
      db.groupCheckins = db.groupCheckins || {};
      if (!db.groupCheckins[room.id]) {
        db.groupCheckins[room.id] = { title: String(body.title || '每日练习打卡').slice(0, 40),
          createdBy: me.username, createdAt: Date.now(), days: {} };
      }
      save();
      return send(res, 200, { ok: true, groupCheckin: db.groupCheckins[room.id] });
    }
    if (p === '/api/rooms/checkin' && req.method === 'POST') {
      if (needAuth()) return;
      const room = db.rooms[body.roomId];
      if (!room || !room.members.includes(me.username)) return fail(res, 404, '找不到这个房间');
      db.groupCheckins = db.groupCheckins || {};
      const gc = db.groupCheckins[room.id];
      if (!gc) return fail(res, 404, '这个群还没创建打卡，先点创建群打卡');
      const day = gc.days[today()] || (gc.days[today()] = []);
      const already = day.includes(me.username);
      if (!already) { day.push(me.username); earnCoins(me, 5, 'checkin'); }
      save();
      return send(res, 200, { ok: true, checked: day, coins: ensureCoins(me) });
    }
    if (p === '/api/rooms/checkin/status' && req.method === 'GET') {
      if (needAuth()) return;
      const rooms = Object.values(db.rooms).filter((r) => r.members.includes(me.username));
      const list = rooms.map((r) => {
        const gc = (db.groupCheckins || {})[r.id];
        if (!gc) return { roomId: r.id, roomName: r.name, hasCheckin: false };
        const day = gc.days[today()] || [];
        return { roomId: r.id, roomName: r.name, hasCheckin: true, title: gc.title,
          checked: day, unchecked: r.members.filter((m) => !day.includes(m)),
          iChecked: day.includes(me.username),
          members: r.members.map((m) => ({ username: m, nickname: (db.users[m] || {}).nickname || m, checked: day.includes(m) })) };
      });
      return send(res, 200, { ok: true, list });
    }


    // ---------- 出游吧OC：企划/文字游戏（大富翁/狼人杀/角色扮演） ----------
    // 设卡图片只存用户主动上传的一张小图（客户端已压缩），仅企划成员/主持可看；
    // 不溶图、不开源、不作其他用途。企划到期自动解散但保留在「以往企划」里。
    const ocProjects = () => (db.ocProjects = db.ocProjects || {});
    const ocRole = (proj, username) => proj.host === username ? 'host'
      : (proj.coHosts || []).includes(username) ? 'cohost'
      : (proj.members || []).some((m) => m.username === username && m.status === 'approved') ? 'member' : null;
    const ocExpire = (proj) => {
      if (proj.status === 'open' && proj.endsAt && Date.now() > proj.endsAt) { proj.status = 'dissolved'; proj.dissolvedAt = proj.endsAt; save(); }
    };
    // 房间密钥（1.0.12）：主持人通过设卡后发密钥，每人一把、绑定账户、一人一用；
    // 他人输入同一密钥进不了。密钥只回给本人（myMember.roomKey），主持也看不到别人的。
    const ocIssueKey = (proj, m) => {
      if (m.roomKey && !m.keyUsed) return m.roomKey;
      let key;
      do { key = 'KEY-' + Array.from({ length: 8 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join(''); }
      while (Object.values(ocProjects()).some((x) => (x.members || []).some((y) => y.roomKey === key)));
      m.roomKey = key; m.keyUsed = false; m.entered = false; m.keyIssuedAt = Date.now();
      return key;
    };
    // 旧企划（密钥流程上线前创建）已有成员不锁门：补发密钥并视为已进入、已认领
    const ocEnsureLegacy = (proj) => {
      if (proj.keyFlow) return;
      let changed = false;
      (proj.members || []).forEach((m) => {
        if (m.status === 'approved' && !m.roomKey) {
          ocIssueKey(proj, m); m.keyUsed = true; m.entered = true;
          m.identity = m.identity || m.ocName || ''; m.claimed = true; changed = true;
        }
      });
      proj.keyFlow = true;
      if (changed) save();
    };
    const ocView = (proj, viewer) => {
      ocExpire(proj); ocEnsureLegacy(proj);
      const role = ocRole(proj, viewer);
      const now = Date.now();
      const meMember = (proj.members || []).find((m) => m.username === viewer) || null;
      // 没用密钥进房前看不到房间内部（状态/数值/日志/别人设卡）；主持/副主持要审核，可看
      const canSeeRoom = role === 'host' || role === 'cohost' || !!(meMember && meMember.entered);
      return {
        id: proj.id, code: proj.code, name: proj.name, type: proj.type, worldview: proj.worldview,
        background: proj.background, needReview: !!proj.needReview, status: proj.status,
        host: proj.host, coHosts: proj.coHosts || [], myRole: role,
        createdAt: proj.createdAt, endsAt: proj.endsAt || null, days: proj.days || 0,
        announcement: proj.announcement || '',
        state: canSeeRoom ? (proj.state || {}) : {},
        stats: canSeeRoom ? (proj.stats || {}) : {},
        rules: proj.rules || {},
        schedule: proj.schedule || [], timeline: proj.timeline || [],
        checkins: proj.checkins || {}, log: canSeeRoom ? (proj.log || []).slice(-200) : [],
        myMember: meMember ? {
          status: meMember.status, ocName: meMember.ocName || '',
          entered: !!meMember.entered, claimed: !!meMember.claimed,
          identity: meMember.identity || '', identityRole: meMember.identityRole || '',
          roomKey: (!meMember.keyUsed && meMember.status === 'approved') ? (meMember.roomKey || '') : '',
        } : null,
        members: (proj.members || []).map((m) => {
          const revealed = !m.secretRole || (m.revealAt && now >= m.revealAt);
          const canSeeSecret = revealed || role === 'host' || role === 'cohost' || m.username === viewer;
          return {
            username: m.username, nickname: (db.users[m.username] || {}).nickname || m.username,
            ocName: m.ocName, status: m.status, joinedAt: m.joinedAt,
            entered: !!m.entered, claimed: !!m.claimed,
            identity: m.identity || '', identityRole: m.identityRole || '',
            cardText: (canSeeRoom || m.username === viewer) ? (m.cardText || '') : '',
            cardImage: (canSeeRoom || m.username === viewer) ? (m.cardImage || '') : '',
            secretRole: canSeeSecret ? (m.secretRole || '') : '？？？（未到时间线）',
            revealAt: m.revealAt || null, revealed: !!revealed,
          };
        }),
      };
    };
    const ocFind = (body) => {
      const all = ocProjects();
      if (body.id && all[body.id]) return all[body.id];
      const code = String(body.code || '').trim().toUpperCase();
      return Object.values(all).find((x) => x.code === code) || null;
    };
    const ocLog = (proj, text) => { (proj.log = proj.log || []).push({ at: Date.now(), text: String(text).slice(0, 300) }); proj.log = proj.log.slice(-500); };

    if (p === '/api/oc/projects' && req.method === 'POST') {
      if (needAuth()) return;
      const days = Math.max(0, Math.min(365, Number(body.days) || 0));
      const coHosts = (Array.isArray(body.coHosts) ? body.coHosts : []).slice(0, 5)
        .map((c) => { const u = userByCode(c) || db.users[String(c).trim()]; return u ? u.username : null; })
        .filter((x) => x && x !== me.username);
      let code; do { code = 'OC-' + Array.from({ length: 6 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join(''); }
      while (Object.values(ocProjects()).some((x) => x.code === code));
      const proj = {
        id: crypto.randomUUID(), code,
        name: String(body.name || '未命名企划').slice(0, 40),
        type: ['monopoly', 'werewolf', 'roleplay'].includes(body.type) ? body.type : 'roleplay',
        worldview: String(body.worldview || '现代').slice(0, 30),
        background: String(body.background || '').slice(0, 2000),
        needReview: !!body.needReview, host: me.username, coHosts,
        members: [{ username: me.username, ocName: String(body.ocName || '').slice(0, 30), status: 'approved', cardText: '', cardImage: '', joinedAt: Date.now() }],
        status: 'open', days, createdAt: Date.now(),
        endsAt: days ? Date.now() + days * 86400000 : null,
        announcement: '', state: {}, stats: {}, rules: {}, schedule: [], timeline: [], checkins: {}, log: [], keyFlow: true,
      };
      ocIssueKey(proj, proj.members[0]);
      ocLog(proj, me.nickname + ' 创建了企划「' + proj.name + '」（' + proj.worldview + '）');
      ocProjects()[proj.id] = proj; save();
      return send(res, 200, { ok: true, project: ocView(proj, me.username) });
    }
    if (p === '/api/oc/projects' && req.method === 'GET') {
      if (needAuth()) return;
      const mine = Object.values(ocProjects())
        .filter((x) => x.host === me.username || (x.coHosts || []).includes(me.username)
          || (x.members || []).some((m) => m.username === me.username))
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((x) => ocView(x, me.username));
      // 招募大厅：公开招募中（未解散）的企划，只给概要
      const hall = Object.values(ocProjects())
        .filter((x) => { ocExpire(x); return x.status === 'open' && x.recruiting !== false; })
        .sort((a, b) => b.createdAt - a.createdAt).slice(0, 50)
        .map((x) => { ocEnsureLegacy(x);
          const mm = (x.members || []).find((m) => m.username === me.username);
          return { id: x.id, code: x.code, name: x.name, type: x.type, worldview: x.worldview,
          background: String(x.background || '').slice(0, 2000), needReview: !!x.needReview,
          hostName: (db.users[x.host] || {}).nickname || x.host,
          memberCount: (x.members || []).filter((m) => m.status === 'approved').length,
          myStatus: mm ? mm.status : null, myEntered: !!(mm && mm.entered),
          endsAt: x.endsAt || null, createdAt: x.createdAt }; });
      return send(res, 200, { ok: true, projects: mine, hall });
    }
    if (p === '/api/oc/projects/join' && req.method === 'POST') {
      if (needAuth()) return;
      const proj = ocFind(body);
      if (!proj) return fail(res, 404, '找不到这个企划，检查一下企划码');
      ocExpire(proj);
      if (proj.status !== 'open') return fail(res, 400, '这个企划已经解散了，可以在以往企划里回看');
      const img = String(body.cardImage || '');
      if (img && (!img.startsWith('data:image/') || img.length > 900000)) return fail(res, 400, '设卡图片太大了，换一张小一点的（客户端会自动压缩）');
      let m = (proj.members || []).find((x) => x.username === me.username);
      if (!m) {
        m = { username: me.username, joinedAt: Date.now() };
        proj.members.push(m);
      }
      m.ocName = String(body.ocName || m.ocName || '').slice(0, 30);
      m.cardText = String(body.cardText || '').slice(0, 1000);
      if (img) m.cardImage = img;
      if (m.status !== 'approved') {
        m.status = (proj.needReview && proj.host !== me.username && !(proj.coHosts || []).includes(me.username)) ? 'pending' : 'approved';
        if (m.status === 'approved') ocIssueKey(proj, m);
      }
      ocLog(proj, me.nickname + ' 以 OC「' + (m.ocName || '未命名') + '」' + (m.status === 'pending' ? '投递设卡，等待审核' : '加入企划'));
      save();
      return send(res, 200, { ok: true, project: ocView(proj, me.username), status: m.status });
    }
    if (p === '/api/oc/projects/review' && req.method === 'POST') {
      if (needAuth()) return;
      const proj = ocFind(body); if (!proj) return fail(res, 404, '找不到这个企划');
      const role = ocRole(proj, me.username);
      if (role !== 'host' && role !== 'cohost') return fail(res, 403, '只有主持人/副主持可以审核设卡');
      const m = (proj.members || []).find((x) => x.username === body.username);
      if (!m) return fail(res, 404, '找不到这个成员');
      m.status = body.approve ? 'approved' : 'rejected';
      if (body.approve) ocIssueKey(proj, m);
      else { m.roomKey = ''; m.keyUsed = false; m.entered = false; m.claimed = false; }
      ocLog(proj, me.nickname + (body.approve ? ' 通过了 ' : ' 未通过 ') + ((db.users[m.username] || {}).nickname || m.username) + ' 的设卡审核');
      save();
      return send(res, 200, { ok: true, project: ocView(proj, me.username) });
    }
    // 用房间密钥进入：密钥绑定账户一人一用，他人输入同一密钥进不了
    if (p === '/api/oc/projects/enter' && req.method === 'POST') {
      if (needAuth()) return;
      const key = String(body.key || '').trim().toUpperCase();
      if (!key) return fail(res, 400, '先输入房间密钥');
      let proj = null, member = null;
      for (const x of Object.values(ocProjects())) {
        ocEnsureLegacy(x);
        const m = (x.members || []).find((y) => y.roomKey && y.roomKey === key);
        if (m) { proj = x; member = m; break; }
      }
      if (!proj) return fail(res, 404, '密钥不对，检查一下再输入（主持人通过你的设卡后，密钥会出现在「我的企划」里）');
      if (member.username !== me.username) return fail(res, 403, '这把密钥是别人的，一人一用、绑定账户，你输入同一密钥也进不了这个房间');
      ocExpire(proj);
      if (proj.status !== 'open') return fail(res, 400, '这个企划已经解散了，可以在以往企划里回看');
      if (member.status !== 'approved') return fail(res, 403, '你的设卡还没通过主持人审核');
      if (member.keyUsed || member.entered) return fail(res, 400, '这把密钥已经用过了，你已经在房间里啦，从「我的企划」打开就行');
      member.entered = true; member.keyUsed = true; member.enteredAt = Date.now();
      ocLog(proj, me.nickname + ' 用房间密钥进入房间');
      save();
      return send(res, 200, { ok: true, project: ocView(proj, me.username), needClaim: !member.claimed });
    }
    // 进入后认领身份
    if (p === '/api/oc/projects/claim' && req.method === 'POST') {
      if (needAuth()) return;
      const proj = ocFind(body); if (!proj) return fail(res, 404, '找不到这个企划');
      const m = (proj.members || []).find((x) => x.username === me.username);
      if (!m || !m.entered) return fail(res, 403, '先用房间密钥进入房间，再认领身份');
      m.identity = String(body.identity || m.ocName || me.nickname).slice(0, 30);
      m.identityRole = String(body.identityRole || '').slice(0, 30);
      m.claimed = true;
      ocLog(proj, me.nickname + ' 认领身份：「' + m.identity + '」' + (m.identityRole ? '（' + m.identityRole + '）' : ''));
      save();
      return send(res, 200, { ok: true, project: ocView(proj, me.username) });
    }
    if (p === '/api/oc/projects/manage' && req.method === 'POST') {
      if (needAuth()) return;
      const proj = ocFind(body); if (!proj) return fail(res, 404, '找不到这个企划');
      const role = ocRole(proj, me.username);
      if (!role) return fail(res, 403, '你不在这个企划里');
      const act = String(body.action || '');
      if (act === 'rename') {
        if (role !== 'host') return fail(res, 403, '只有主持人可以改企划名字');
        proj.name = String(body.name || proj.name).slice(0, 40);
        ocLog(proj, '主持人把企划改名为「' + proj.name + '」');
      } else if (act === 'announce') {
        if (role !== 'host' && role !== 'cohost') return fail(res, 403, '只有主持人/副主持可以发公告');
        proj.announcement = String(body.text || '').slice(0, 500);
        ocLog(proj, '📢 公告：' + proj.announcement);
      } else if (act === 'recruiting') {
        if (role !== 'host') return fail(res, 403, '只有主持人可以开关招募');
        proj.recruiting = !!body.on;
      } else if (act === 'cohost') {
        if (role !== 'host') return fail(res, 403, '只有主持人可以设副主持');
        const u = userByCode(body.friendCode) || db.users[String(body.username || '').trim()];
        if (!u) return fail(res, 404, '找不到这个用户，填好友码试试');
        proj.coHosts = proj.coHosts || [];
        if (body.remove) proj.coHosts = proj.coHosts.filter((x) => x !== u.username);
        else if (!proj.coHosts.includes(u.username)) proj.coHosts.push(u.username);
        ocLog(proj, u.nickname + (body.remove ? ' 不再是副主持' : ' 成为副主持'));
      } else if (act === 'secret-role') {
        if (role !== 'host' && role !== 'cohost') return fail(res, 403, '只有主持人/副主持可以设隐秘身份');
        const m = (proj.members || []).find((x) => x.username === body.username);
        if (!m) return fail(res, 404, '找不到这个成员');
        m.secretRole = String(body.secretRole || '').slice(0, 60);
        m.revealAt = body.revealAt ? Number(body.revealAt) : null;
        ocLog(proj, '主持人安排了一个后期身份（到时间线才暴露）');
      } else if (act === 'checkin') {
        const day = today();
        proj.checkins = proj.checkins || {};
        const list = proj.checkins[day] || (proj.checkins[day] = []);
        if (!list.includes(me.username)) { list.push(me.username); ocLog(proj, me.nickname + ' 企划签到'); }
      } else if (act === 'schedule') {
        if (role !== 'host' && role !== 'cohost') return fail(res, 403, '只有主持人/副主持可以排期');
        proj.schedule = (Array.isArray(body.schedule) ? body.schedule : []).slice(0, 100)
          .map((x) => ({ date: String(x.date || '').slice(0, 10), ocName: String(x.ocName || '').slice(0, 30), note: String(x.note || '').slice(0, 100) }));
      } else if (act === 'timeline') {
        if (role !== 'host' && role !== 'cohost') return fail(res, 403, '只有主持人/副主持可以改时间线');
        proj.timeline = (Array.isArray(body.timeline) ? body.timeline : []).slice(0, 100)
          .map((x) => ({ date: String(x.date || '').slice(0, 10), title: String(x.title || '').slice(0, 80) }));
      } else if (act === 'rules') {
        // 主持人所定规则 + Excel 节点数值表（触发节点影响血量/幸运等）
        if (role !== 'host' && role !== 'cohost') return fail(res, 403, '只有主持人/副主持可以定游戏规则和节点数值表');
        const r = (body.rules && typeof body.rules === 'object') ? body.rules : {};
        if (JSON.stringify(r).length > 60000) return fail(res, 400, '规则表太大了');
        const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? Math.max(-9999, Math.min(9999, n)) : d; };
        const d = (r.dice && typeof r.dice === 'object') ? r.dice : {};
        proj.rules = {
          dice: { failHp: num(d.failHp, -10), critCoins: num(d.critCoins, 30),
            luckThreshold: num(d.luckThreshold, 50), luckBonus: num(d.luckBonus, 5) },
          nodes: (Array.isArray(r.nodes) ? r.nodes : []).slice(0, 100).map((n) => ({
            tile: String(n.tile == null ? '' : n.tile).slice(0, 30),
            name: String(n.name || '').slice(0, 30), text: String(n.text || '').slice(0, 120),
            hp: num(n.hp, 0), mp: num(n.mp, 0), coins: num(n.coins, 0),
            atk: num(n.atk, 0), def: num(n.def, 0), luck: num(n.luck, 0),
          })),
        };
        ocLog(proj, '主持人更新了游戏规则/节点数值表（' + proj.rules.nodes.length + ' 个节点）');
      } else if (act === 'dissolve') {
        if (role !== 'host') return fail(res, 403, '只有主持人可以解散企划');
        proj.status = 'dissolved'; proj.dissolvedAt = Date.now();
        ocLog(proj, '企划已解散，可在以往企划里回看');
      } else return fail(res, 400, '未知操作');
      save();
      return send(res, 200, { ok: true, project: ocView(proj, me.username) });
    }
    // 游戏动作：掷骰/移动/投票/数值变动/状态同步，统一走这里并写战报日志
    if (p === '/api/oc/projects/action' && req.method === 'POST') {
      if (needAuth()) return;
      const proj = ocFind(body); if (!proj) return fail(res, 404, '找不到这个企划');
      ocExpire(proj);
      if (proj.status !== 'open') return fail(res, 400, '企划已解散，不能再进行游戏');
      const role = ocRole(proj, me.username);
      if (!role) return fail(res, 403, '你不在这个企划里（或设卡还没通过审核）');
      const myM = (proj.members || []).find((m) => m.username === me.username);
      if (body.state || body.logText) {
        if (!myM || !myM.entered) return fail(res, 403, '先在出游吧OC输入你的房间密钥进入房间，再开始游玩');
        if (!myM.claimed) return fail(res, 403, '先进房间认领你的身份，再开始游玩');
      }
      if (body.state && typeof body.state === 'object') {
        const raw = JSON.stringify(body.state);
        if (raw.length > 60000) return fail(res, 400, '游戏状态太大了');
        proj.state = body.state;
      }
      if (body.stats && typeof body.stats === 'object') {
        const raw = JSON.stringify(body.stats);
        if (raw.length > 60000) return fail(res, 400, '数值表太大了');
        if (role === 'host' || role === 'cohost') proj.stats = body.stats;
        else {
          // 普通成员只能改自己的数值（掷骰/事件影响自己），不能改别人
          if (!myM || !myM.entered) return fail(res, 403, '先用房间密钥进入房间');
          proj.stats = proj.stats || {};
          if (body.stats[me.username]) proj.stats[me.username] = body.stats[me.username];
        }
      }
      if (body.logText) ocLog(proj, body.logText);
      save();
      return send(res, 200, { ok: true, project: ocView(proj, me.username) });
    }

    // 隔空投送全局收件：朋友在 APP 任意窗口都能收到并播放
    if (p === '/api/effects/inbox' && req.method === 'GET') {
      if (needAuth()) return;
      const since = Number(url.searchParams.get('since') || 0);
      const events = db.messages
        .filter((m) => m.to === me.username && m.type === 'airdrop' && m.at > since)
        .slice(-20)
        .map((m) => ({ id: m.id, from: m.from, effects: m.effects || [], text: m.text, at: m.at }));
      return send(res, 200, { ok: true, events, coins: ensureCoins(me) });
    }

    return fail(res, 404, '接口不存在');
  } catch (err) {
    console.error(err);
    return fail(res, 500, '服务器出错了，请稍后再试');
  }
});

initStorage().then((storage) => {
  server.listen(PORT, () => console.log(`Magicgift server listening on :${PORT}, storage: ${storage}, users: ${Object.keys(db.users).length}`));
}).catch((e) => { console.error('存储初始化失败，不启动以免覆盖数据：', e.message); process.exit(1); });
