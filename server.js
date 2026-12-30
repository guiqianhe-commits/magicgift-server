// Magicgift 独立联机服务器（不依托 Muse）
// 零外部依赖：Node >= 18 内置 http/crypto/fs 即可运行。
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
fs.mkdirSync(DATA_DIR, { recursive: true });

let db = { users: {}, tokens: {}, rooms: {}, messages: [], checkins: {}, postcards: [], games: [], pairThemes: {} };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (_) {}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_FILE);
  }, 50);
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
function publicUser(u) {
  return { username: u.username, nickname: u.nickname, friendCode: u.friendCode,
    hasEntryPassword: !!u.entryPasswordHash, createdAt: u.createdAt };
}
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
  });
  res.end(body);
}
const fail = (res, status, message, extra) => send(res, status, Object.assign({ ok: false, message }, extra));
function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch (_) { resolve({}); } });
  });
}
function authUser(req) {
  const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization || '');
  if (!m) return null;
  const session = db.tokens[m[1]];
  return session ? db.users[session.username] || null : null;
}
const today = () => new Date().toISOString().slice(0, 10);

const EFFECT_POOL = ['星星雨', '爱心泡泡', '彩虹桥', '雪花飘飘', '烟花绽放', '萤火虫', '樱花雨', '金币雨'];
function grantEffect(user) {
  const name = EFFECT_POOL[crypto.randomInt(EFFECT_POOL.length)];
  const found = (user.effects || (user.effects = [])).find((e) => e.name === name);
  if (found) found.count += 1; else user.effects.push({ id: crypto.randomUUID(), name, count: 1 });
  return name;
}
const pairKey = (a, b) => [a, b].sort().join('|');

// ---------- 路由 ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (p === '/health') return send(res, 200, { ok: true, service: 'magicgift-server', users: Object.keys(db.users).length });
  if (p === '/' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<h1>Magicgift 联机服务器</h1><p>运行中。用 Magicgift APP 登录注册即可联机。</p>');
  }
  const body = req.method === 'POST' ? await readBody(req) : {};
  const me = authUser(req);
  const needAuth = () => { if (!me) { fail(res, 401, '请先登录'); return true; } return false; };

  try {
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
        entryPasswordHash: null, friends: [], pendingIn: [], favorites: [], remarks: {}, effects: [],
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
      if (recoverRateLimited(req.socket.remoteAddress || '?')) {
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
      const brief = (u) => ({ username: u.username, nickname: u.nickname, friendCode: u.friendCode });
      return send(res, 200, { ok: true,
        friends: me.friends.map((n) => db.users[n]).filter(Boolean).map(brief),
        pendingIn: me.pendingIn.map((n) => db.users[n]).filter(Boolean).map(brief) });
    }

    // 聊天（文字）
    if (p === '/api/chat' && req.method === 'POST') {
      if (needAuth()) return;
      const target = userByCode(body.toCode);
      const text = String(body.text || '').trim().slice(0, 2000);
      if (!target) return fail(res, 404, '找不到对方');
      if (!me.friends.includes(target.username)) return fail(res, 403, '先加好友才能聊天');
      if (!text) return fail(res, 400, '消息不能为空');
      const msg = { id: crypto.randomUUID(), from: me.username, to: target.username, text, at: Date.now() };
      db.messages.push(msg); save();
      return send(res, 200, { ok: true, message: msg });
    }
    if (p === '/api/chat' && req.method === 'GET') {
      if (needAuth()) return;
      const other = userByCode(url.searchParams.get('with'));
      if (!other) return fail(res, 404, '找不到对方');
      const list = db.messages.filter((m) =>
        (m.from === me.username && m.to === other.username) ||
        (m.from === other.username && m.to === me.username)).slice(-200);
      return send(res, 200, { ok: true, messages: list });
    }

    // 房间（共同养 OC 基础：房间码加入、成员、OC 文字设定共享）
    if (p === '/api/rooms' && req.method === 'POST') {
      if (needAuth()) return;
      const room = {
        id: crypto.randomUUID(), roomCode: newRoomCode(),
        name: String(body.name || '我们的 OC 小窝').slice(0, 30),
        owner: me.username, members: [me.username],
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
    if (p === '/api/rooms' && req.method === 'GET') {
      if (needAuth()) return;
      const rooms = Object.values(db.rooms).filter((r) => r.members.includes(me.username));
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
      if (!already) { list.push(today()); granted = grantEffect(me); }
      save();
      return send(res, 200, { ok: true, already, total: list.length, dates: list.slice(-31), granted });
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
      if (!text) return fail(res, 400, '消息不能为空');
      const msg = { id: crypto.randomUUID(), roomId: room.id, from: me.username,
        fromNickname: me.nickname, text, at: Date.now() };
      (room.messages || (room.messages = [])).push(msg); save();
      return send(res, 200, { ok: true, message: msg });
    }
    if (p === '/api/rooms/messages' && req.method === 'GET') {
      if (needAuth()) return;
      const room = db.rooms[url.searchParams.get('roomId')];
      if (!room || !room.members.includes(me.username)) return fail(res, 404, '找不到这个房间');
      return send(res, 200, { ok: true, messages: (room.messages || []).slice(-200) });
    }
    // 聊天背景与共屏主题（两人共享同一主题）
    if (p === '/api/chat-theme' && req.method === 'POST') {
      if (needAuth()) return;
      const target = userByCode(body.withCode);
      if (!target) return fail(res, 404, '找不到对方');
      const theme = { name: String(body.theme || '').slice(0, 30),
        background: String(body.background || '').slice(0, 100), setBy: me.nickname };
      (db.pairThemes || (db.pairThemes = {}))[pairKey(me.username, target.username)] = theme;
      save();
      return send(res, 200, { ok: true, theme });
    }
    if (p === '/api/chat-theme' && req.method === 'GET') {
      if (needAuth()) return;
      const target = userByCode(url.searchParams.get('with'));
      if (!target) return fail(res, 404, '找不到对方');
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
      save();
      return send(res, 200, { ok: true, game: { ...game, fromChoice: undefined } });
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
      save();
      return send(res, 200, { ok: true, game });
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
      return send(res, 200, { ok: true, effects: me.effects || [] });
    }
    if (p === '/api/effects/airdrop' && req.method === 'POST') {
      if (needAuth()) return;
      const target = userByCode(body.toCode);
      if (!target || !me.friends.includes(target.username)) return fail(res, 403, '先加好友哦');
      const item = (me.effects || []).find((e) => e.id === body.effectId && e.count > 0);
      if (!item) return fail(res, 404, '背包里没有这个特效');
      item.count -= 1;
      const theirs = (target.effects || (target.effects = [])).find((e) => e.name === item.name);
      if (theirs) theirs.count += 1;
      else target.effects.push({ id: crypto.randomUUID(), name: item.name, count: 1 });
      db.messages.push({ id: crypto.randomUUID(), from: me.username, to: target.username, type: 'airdrop',
        text: `${me.nickname} 隔空投送了特效「${item.name}」给你`, at: Date.now() });
      save();
      return send(res, 200, { ok: true, effects: me.effects });
    }

    return fail(res, 404, '接口不存在');
  } catch (err) {
    console.error(err);
    return fail(res, 500, '服务器出错了，请稍后再试');
  }
});

server.listen(PORT, () => console.log(`Magicgift server listening on :${PORT}, data: ${DB_FILE}`));
