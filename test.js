// 本地实测：起服务器 -> 注册两个账户 -> 互加好友 -> 聊天 -> 房间 -> 签到
// -> 设置进入密码 -> 换设备凭好友码接回（无密码被拒/错密码被拒/对密码接回）
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 18787;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-test-'));
const server = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
  env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let passed = 0, failed = 0;
const check = (name, cond, extra) => {
  console.log(`${cond ? '✅' : '❌'} ${name}${extra ? ' — ' + extra : ''}`);
  cond ? passed++ : failed++;
};
async function call(method, p, body, token) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  await sleep(600);
  try {
    const health = await call('GET', '/health');
    check('服务器健康检查', health.data.ok === true);

    const a = await call('POST', '/api/register', { username: 'qianhe', password: 'test-pass-1', nickname: '千鹤' });
    check('账户A注册', a.data.ok && /^F-[A-Z0-9]{6}$/.test(a.data.user.friendCode), '好友码 ' + a.data.user?.friendCode);
    const b = await call('POST', '/api/register', { username: 'friend1', password: 'test-pass-2', nickname: '朋友' });
    check('账户B注册', b.data.ok && b.data.user.friendCode !== a.data.user.friendCode, '好友码 ' + b.data.user?.friendCode);

    const dup = await call('POST', '/api/register', { username: 'qianhe', password: 'whatever1' });
    check('重复用户名被拒', dup.status === 409);
    const badLogin = await call('POST', '/api/login', { username: 'qianhe', password: 'wrong-pass' });
    check('错密码登录被拒', badLogin.status === 401);
    const login = await call('POST', '/api/login', { username: 'qianhe', password: 'test-pass-1' });
    check('正确登录且好友码不变', login.data.ok && login.data.user.friendCode === a.data.user.friendCode);

    const add = await call('POST', '/api/friends/add', { friendCode: b.data.user.friendCode }, a.data.token);
    check('A凭好友码加B', add.data.ok);
    const bList = await call('GET', '/api/friends', null, b.data.token);
    check('B收到好友申请', bList.data.pendingIn.length === 1);
    const accept = await call('POST', '/api/friends/accept', { friendCode: a.data.user.friendCode }, b.data.token);
    check('B接受申请', accept.data.ok);
    const aList = await call('GET', '/api/friends', null, a.data.token);
    check('A好友列表有B', aList.data.friends.length === 1 && aList.data.friends[0].nickname === '朋友');

    const msg = await call('POST', '/api/chat', { toCode: b.data.user.friendCode, text: '哈喽，联机啦🌚' }, a.data.token);
    check('A给B发消息', msg.data.ok);
    const bChat = await call('GET', '/api/chat?with=' + a.data.user.friendCode, null, b.data.token);
    check('B读到消息', bChat.data.messages.length === 1 && bChat.data.messages[0].text.includes('联机'));

    const room = await call('POST', '/api/rooms', { name: '我们的 OC 小窝' }, a.data.token);
    check('A建房间', room.data.ok && /^MG-[A-Z0-9]{6}$/.test(room.data.room.roomCode), '房间码 ' + room.data.room?.roomCode);
    const join = await call('POST', '/api/rooms/join', { roomCode: room.data.room.roomCode }, b.data.token);
    check('B凭房间码加入', join.data.ok && join.data.room.members.length === 2);
    const oc = await call('POST', '/api/rooms/oc', { roomId: room.data.room.id, oc: { name: '团团', mood: '开心', note: '共同养' } }, b.data.token);
    check('B更新房间OC', oc.data.ok && oc.data.room.oc.name === '团团');

    const ci = await call('POST', '/api/checkin', {}, a.data.token);
    check('A签到', ci.data.ok && ci.data.total === 1);
    const ci2 = await call('POST', '/api/checkin', {}, a.data.token);
    check('A重复签到不重复计数', ci2.data.already === true && ci2.data.total === 1);

    const fav = await call('POST', '/api/favorites', { favorites: [{ title: '参考', url: 'https://example.com' }] }, a.data.token);
    check('收藏同步', fav.data.ok && fav.data.favorites.length === 1);

    // 进入密码：未确认不许设；确认后设置
    const noConfirm = await call('POST', '/api/entry-password', { password: 'enter123' }, a.data.token);
    check('未确认愿意时拒绝设置进入密码', noConfirm.status === 400);
    const setPw = await call('POST', '/api/entry-password', { password: 'enter123', confirm: true }, a.data.token);
    check('自愿确认后设置进入密码', setPw.data.ok && setPw.data.hasEntryPassword);

    // 换设备凭好友码接回
    const noPw = await call('POST', '/api/recover', { friendCode: a.data.user.friendCode });
    check('设了进入密码后光有好友码进不了', noPw.status === 403 && noPw.data.reason === 'needs_password');
    const wrongPw = await call('POST', '/api/recover', { friendCode: a.data.user.friendCode, entryPassword: 'nope' });
    check('进入密码错被拒', wrongPw.data.reason === 'wrong_password');
    const recovered = await call('POST', '/api/recover', { friendCode: a.data.user.friendCode.toLowerCase(), entryPassword: 'enter123' });
    check('换设备凭好友码+进入密码接回', recovered.data.ok && recovered.data.user.username === 'qianhe');
    const rFriends = await call('GET', '/api/friends', null, recovered.data.token);
    const rRooms = await call('GET', '/api/rooms', null, recovered.data.token);
    const rCheckin = await call('GET', '/api/checkin', null, recovered.data.token);
    check('接回后好友/房间/签到都在',
      rFriends.data.friends.length === 1 && rRooms.data.rooms.length === 1 && rCheckin.data.total === 1);
    const notFound = await call('POST', '/api/recover', { friendCode: 'F-ZZZZZZ' });
    check('不存在的好友码中文报错', notFound.status === 404 && /找不到/.test(notFound.data.message));

    // 认领旧好友码（旧码不变原则）
    const claim = await call('POST', '/api/claim-code', { friendCode: 'F-HRFEA8' }, b.data.token);
    check('认领旧好友码', claim.data.ok && claim.data.user.friendCode === 'F-HRFEA8');
    const claimTaken = await call('POST', '/api/claim-code', { friendCode: 'F-HRFEA8' }, a.data.token);
    check('已被占用的码不能认领', claimTaken.status === 409);

    // 聊天界面支撑：备注/戳一戳/群聊/共屏主题/明信片
    const remark = await call('POST', '/api/remarks', { friendCode: 'F-HRFEA8', remark: '小朋友' }, a.data.token);
    check('互相备注', remark.data.ok);
    const poke = await call('POST', '/api/poke', { toCode: 'F-HRFEA8', type: '拍一拍' }, a.data.token);
    check('拍一拍', poke.data.ok && poke.data.message.pokeType === '拍一拍');
    const gmsg = await call('POST', '/api/rooms/message', { roomId: room.data.room.id, text: '群聊哈喽' }, b.data.token);
    const gList = await call('GET', '/api/rooms/messages?roomId=' + room.data.room.id, null, a.data.token);
    check('群聊消息', gmsg.data.ok && gList.data.messages.length === 1);
    const theme = await call('POST', '/api/chat-theme', { withCode: 'F-HRFEA8', theme: '雾蓝星空', background: 'linear-gradient(#dfe6fb,#f3e8f7)' }, a.data.token);
    const themeB = await call('GET', '/api/chat-theme?with=' + a.data.user.friendCode, null, b.data.token);
    check('共屏主题双方一致', theme.data.ok && themeB.data.theme.name === '雾蓝星空');
    const card = await call('POST', '/api/postcards', { toCode: 'F-HRFEA8', text: '给你一张明信片', theme: '星空' }, a.data.token);
    const cards = await call('GET', '/api/postcards', null, b.data.token);
    check('明信片', card.data.ok && cards.data.postcards.length === 1);

    // 小游戏
    const coin = await call('POST', '/api/games', { toCode: 'F-HRFEA8', game: 'coin' }, a.data.token);
    check('投硬币', coin.data.ok && ['正面', '反面'].includes(coin.data.game.result));
    const dice = await call('POST', '/api/games', { toCode: 'F-HRFEA8', game: 'dice' }, a.data.token);
    check('掷骰子', dice.data.ok && dice.data.game.result >= 1 && dice.data.game.result <= 6);
    const rps = await call('POST', '/api/games', { toCode: 'F-HRFEA8', game: 'rps', choice: '石头' }, a.data.token);
    check('石头剪刀布发起（不泄露出招）', rps.data.ok && rps.data.game.fromChoice === undefined);
    const rpsDone = await call('POST', '/api/games/respond', { gameId: rps.data.game.id, choice: '剪刀' }, b.data.token);
    check('石头剪刀布应战判定', rpsDone.data.ok && rpsDone.data.game.result === '发起方胜');

    // 隔空投送：签到盲盒已入包 -> 投送给好友
    const effA = await call('GET', '/api/effects', null, a.data.token);
    check('签到盲盒特效入背包', effA.data.effects.length >= 1, JSON.stringify(effA.data.effects));
    const drop = await call('POST', '/api/effects/airdrop', { toCode: 'F-HRFEA8', effectId: effA.data.effects[0].id }, a.data.token);
    const effB = await call('GET', '/api/effects', null, b.data.token);
    check('隔空投送特效给好友', drop.data.ok && effB.data.effects.length >= 1);
  } catch (err) {
    console.error('测试异常', err); failed++;
  } finally {
    server.kill();
    console.log(`\n结果：${passed} 通过，${failed} 失败`);
    process.exit(failed ? 1 : 0);
  }
})();
