// Protocol smoke test against a running host: node scripts/smoke-test.mjs [host:port]
const target = process.argv[2] || '127.0.0.1:38475';
const sleep = ms => new Promise(r => setTimeout(r, ms));
function client(name) {
  const ws = new WebSocket(`ws://${target}/ws`);
  const events = [];
  const c = { ws, events, id: null, send: (event, payload) => ws.send(JSON.stringify({ event, payload })),
    wait: async (event, pred = () => true, ms = 4000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) { const e = events.find(x => x.event === event && pred(x.payload)); if (e) { events.splice(events.indexOf(e), 1); return e.payload; } await sleep(20); }
      throw new Error(`${name}: timeout waiting ${event}`);
    } };
  ws.onmessage = m => { const v = JSON.parse(m.data); if (v.event === 'hello') c.id = v.payload.id; events.push(v); };
  return new Promise((res, rej) => { ws.onopen = () => res(c); ws.onerror = rej; });
}
const check = (cond, msg) => { if (!cond) throw new Error('FAIL ' + msg); console.log('ok  ', msg); };

const a = await client('A'); const b = await client('B');
await a.wait('hello'); await b.wait('hello');
const rooms = await a.wait('rooms-updated');
check(rooms.length === 3 && rooms.every(r => r.persistent), 'three persistent rooms listed');
a.send('create-room', { roomName: 'Test room', displayName: 'Alice', isPrivate: true, password: 'abcd' });
const joined = await a.wait('room-joined');
check(joined.room.ownerId === a.id && joined.room.isPrivate, 'private room created, A is owner');
const roomId = joined.room.id;
b.send('join-room', { roomId, displayName: 'Bob' });
await b.wait('room-password-required');
check(true, 'password required');
b.send('join-room', { roomId, displayName: 'Bob', password: 'wrong' });
await b.wait('room-password-invalid');
check(true, 'wrong password rejected');
b.send('join-room', { roomId, displayName: 'Bob', password: 'abcd' });
const bj = await b.wait('room-joined');
check(bj.peers.length === 1 && bj.peers[0].name === 'Alice', 'B joined and sees A as peer');
const pj = await a.wait('peer-joined');
check(pj.name === 'Bob', 'A notified about B');
a.send('signal', { target: b.id, type: 'offer', data: { description: { type: 'offer', sdp: 'v=0' } } });
const sig = await b.wait('signal');
check(sig.from === a.id && sig.type === 'offer', 'signal relayed');
b.send('chat-message', { text: '  привет  ' });
const chat = await a.wait('room-chat', m => !m.system);
check(chat.text === 'привет' && chat.senderName === 'Bob', 'chat delivered');
b.send('room-command', { action: 'kick', targetId: a.id });
const merr = await b.wait('moderation-error');
check(merr === 'Недостаточно прав', 'member cannot kick');
a.send('room-command', { action: 'grant-admin', targetId: b.id });
const st = await b.wait('room-state', s => s.admins.includes(b.id));
check(st.admins.includes(b.id), 'admin granted');
a.send('room-command', { action: 'set-media-mode', mediaMode: 'relay' });
await a.wait('room-state', s => s.mediaMode === 'relay');
a.send('signal', { target: b.id, type: 'ice-candidate', data: { candidate: 'candidate:1 1 udp 1 1.2.3.4 5 typ host' } });
b.send('take-owner-noop', {});
a.send('signal', { target: b.id, type: 'ice-candidate', data: { candidate: 'candidate:1 1 udp 1 1.2.3.4 5 typ relay raddr 0' } });
const relayed = await b.wait('signal');
check(relayed.data.candidate.includes('typ relay'), 'relay mode drops host candidates');
a.send('game-start', { type: 'artillery', options: { bots: 1 } });
const gs = await a.wait('game-state', g => g && g.data);
check(gs.data.players.length === 3 && gs.data.terrain.length === 641, 'artillery started with 2 humans + 1 bot');
const current = gs.data.currentPlayerId;
const actor = current === a.id ? a : current === b.id ? b : null;
if (actor) {
  actor.send('game-action', { type: 'fire', weapon: 'bazooka', angle: 45, power: 70, targetX: 500 });
  const after = await actor.wait('game-state', g => g?.data?.lastShot);
  check(after.data.lastShot.weapon === 'bazooka', 'human shot simulated');
} else {
  const after = await a.wait('game-state', g => g?.data?.currentAim?.bot || g?.data?.lastShot, 6000);
  check(after, 'bot acted on its turn');
}
a.send('game-stop', {});
await a.wait('game-state', g => g === null);
check(true, 'game stopped');
b.ws.close();
const left = await a.wait('peer-left');
check(left.peerId === b.id, 'peer-left on disconnect');
a.ws.close();
console.log('ALL OK');
process.exit(0);
