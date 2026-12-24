'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const bcrypt = require('bcryptjs');
const { Library } = require('../src/library');
const { Htpasswd } = require('../src/htpasswd');
const { startApi } = require('../src/api');
const { WebSocketServer } = require('ws');

const AUTH = `Basic ${Buffer.from('user:secret').toString('base64')}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function setup(extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rlb-api-'));
  const htFile = path.join(root, 'htpasswd');
  fs.writeFileSync(htFile, `user:${bcrypt.hashSync('secret', 4)}\n`);
  const cams = path.join(root, 'cams');
  const dir = path.join(cams, 'floodlight', '2026-12-19');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Camera_00_20261219065411.mp4'), '0123456789');
  fs.writeFileSync(path.join(dir, 'Camera_00_20261219065414.jpg'), 'JPEGDATA');
  const library = new Library({ root: cams, settleMs: 0 });
  library.poll(true);
  library.primed = true;
  const api = await startApi({
    port: 0, htpasswd: new Htpasswd(htFile), library, version: 'test', ...extra,
  });
  const base = `http://127.0.0.1:${api.port}`;
  return { api, base, library, dir, cams };
}

test('health is open, everything else needs a login', async () => {
  const { api, base } = await setup();
  assert.equal((await fetch(`${base}/health`)).status, 200);
  assert.equal((await fetch(`${base}/api/cameras`)).status, 401);
  assert.equal((await fetch(`${base}/api/cameras`, { headers: { Authorization: 'Basic eDp5' } })).status, 401);
  const page = await fetch(`${base}/`, { redirect: 'manual' });
  assert.equal(page.status, 303);
  assert.equal(page.headers.get('location'), '/login');
  await api.close();
});

test('cameras and events', async () => {
  const { api, base } = await setup();
  const cameras = await (await fetch(`${base}/api/cameras`, { headers: { Authorization: AUTH } })).json();
  assert.equal(cameras.cameras.length, 1);
  assert.equal(cameras.cameras[0].id, 'floodlight');
  assert.equal(cameras.cameras[0].live, false);
  assert.match(cameras.cameras[0].snapshot, /\.jpg$/);
  const events = await (await fetch(`${base}/api/cameras/floodlight/events?limit=5`, { headers: { Authorization: AUTH } })).json();
  assert.equal(events.events.length, 1);
  assert.match(events.events[0].photo, /^\/media\/floodlight\/2026-12-19\/Camera_00_20261219065414\.jpg$/);
  assert.match(events.events[0].video, /\.mp4$/);
  assert.equal((await fetch(`${base}/api/cameras/nope/events`, { headers: { Authorization: AUTH } })).status, 404);
  await api.close();
});

test('media: full file, byte ranges, and nothing outside the library', async () => {
  const { api, base, cams } = await setup();
  fs.writeFileSync(path.join(cams, 'secret.mp4'), 'nope');
  const url = `${base}/media/floodlight/2026-12-19/Camera_00_20261219065411.mp4`;
  const full = await fetch(url, { headers: { Authorization: AUTH } });
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'video/mp4');
  assert.equal(await full.text(), '0123456789');
  const part = await fetch(url, { headers: { Authorization: AUTH, Range: 'bytes=2-4' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 2-4/10');
  assert.equal(await part.text(), '234');
  const tail = await fetch(url, { headers: { Authorization: AUTH, Range: 'bytes=-3' } });
  assert.equal(await tail.text(), '789');
  assert.equal((await fetch(url, { headers: { Authorization: AUTH, Range: 'bytes=50-' } })).status, 416);
  assert.equal((await fetch(`${base}/media/secret.mp4`, { headers: { Authorization: AUTH } })).status, 404);
  assert.equal((await fetch(`${base}/media/..%2Fsecret.mp4`, { headers: { Authorization: AUTH } })).status, 404);
  assert.equal((await fetch(url)).status, 401);
  await api.close();
});

test('browser login: form, cookie, then the page', async () => {
  const { api, base } = await setup();
  const bad = await fetch(`${base}/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'username=user&password=wrong', redirect: 'manual',
  });
  assert.equal(bad.status, 401);
  const ok = await fetch(`${base}/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'username=user&password=secret', redirect: 'manual',
  });
  assert.equal(ok.status, 303);
  const cookie = ok.headers.get('set-cookie').split(';')[0];
  assert.match(ok.headers.get('set-cookie'), /HttpOnly/);
  const page = await fetch(`${base}/`, { headers: { Cookie: cookie } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Caméras/);
  assert.equal((await fetch(`${base}/api/cameras`, { headers: { Cookie: cookie } })).status, 200);
  await api.close();
});

test('websocket announces a new photo, then its clip', async () => {
  const { api, base, library, dir } = await setup();
  const ws = new WebSocket(`${base.replace('http', 'ws')}/api/events`, { headers: { Authorization: AUTH } });
  const messages = [];
  ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  await sleep(50);
  assert.equal(messages[0].type, 'hello');
  assert.equal(messages[0].cameras[0].id, 'floodlight');

  fs.writeFileSync(path.join(dir, 'Camera_00_20261219080005.jpg'), 'newphoto');
  library.poll(false);
  library.poll(false);
  await sleep(50);
  fs.writeFileSync(path.join(dir, 'Camera_00_20261219080002.mp4'), 'newclip');
  library.poll(false);
  library.poll(false);
  await sleep(50);
  const events = messages.filter((m) => m.type === 'event');
  assert.deepEqual(events.map((m) => m.phase), ['photo', 'clip']);
  assert.equal(events[1].event.id, events[0].event.id);
  assert.ok(events[1].event.video);
  ws.close();
  await api.close();
  // a websocket without a login is refused
  const { api: api2, base: base2 } = await setup();
  const refused = new WebSocket(`${base2.replace('http', 'ws')}/api/events`);
  await new Promise((resolve) => refused.on('error', resolve));
  await api2.close();
});

// A stand-in for neolink: fresh install (no admin yet), then sessions by token.
// Its stream sends the JSON init message, the init segment, then a fragment;
// camera "sleepy" never wakes (closes with "stream not ready").
async function fakeNeolink() {
  const http = require('http');
  const state = { admin: null, paths: [], talk: [], posts: [], awake: false, pir: 1 };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const json = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (req.url === '/api/auth/status') return json(200, { enabled: Boolean(state.admin), setupRequired: !state.admin });
      if (req.url === '/api/auth/setup' && req.method === 'POST') { state.admin = JSON.parse(body); return json(200, { token: 'T' }); }
      if (req.url === '/api/auth/login' && req.method === 'POST') {
        const b = JSON.parse(body);
        return state.admin && b.username === state.admin.username && b.password === state.admin.password ? json(200, { token: 'T' }) : json(401, { error: 'wrong' });
      }
      if (req.url.startsWith('/api/cameras/') && req.headers.authorization !== 'Bearer T') return json(401, { error: 'auth' });
      if (req.url === '/api/cameras/floodlight/capabilities') return json(200, { online: true, features: { ptz: true, floodlight: false, spotlight: true, whiteLed: false, talk: true, doorbell: false } });
      if (req.url === '/api/cameras/sleepy/capabilities') return json(200, { online: false });
      if (req.url === '/api/cameras/floodlight/ptzpreset' && req.method === 'GET') return json(200, { presets: [{ id: 1, name: 'Gauche' }] });
      if (req.url === '/api/cameras/floodlight/extras') return json(200, { patrols: [{ id: 0, name: 'Ronde', enabled: true }], guard: { enabled: true, valid: true, timeout: 60 } });
      if (req.url === '/api/cameras/floodlight/led' && req.method === 'GET') return json(200, { state: 'auto', lightState: 'close' });
      if (req.url === '/api/cameras/floodlight/pir') {
        // asleep until a stream is opened, like a battery camera
        if (!state.awake) return json(503, { error: 'camera offline (reconnecting)' });
        if (req.method === 'POST') { state.pir = JSON.parse(body).enabled ? 1 : 0; return json(200, { ok: true }); }
        return json(200, { '@version': '1.1', enable: state.pir, sensitive: 80 });
      }
      if (req.method === 'POST' && req.url.startsWith('/api/cameras/floodlight/')) {
        state.posts.push([req.url.slice('/api/cameras/floodlight'.length), JSON.parse(body)]);
        return json(200, { ok: true });
      }
      if (req.url === '/api/cameras') {
        if (req.headers.authorization !== 'Bearer T') return json(401, { error: 'auth' });
        return json(200, [{ name: 'floodlight', online: true, asleep: false, battery: { percent: 87, charging: false } }]);
      }
      return json(404, {});
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.searchParams.get('token') !== 'T') { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
    if (url.pathname === '/api/talk') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (data, isBinary) => {
          state.talk.push(isBinary ? [...data] : JSON.parse(data.toString()));
          if (state.talk.length === 2) ws.close(1000, 'bye');
        });
      });
      return;
    }
    state.paths.push(url.searchParams.get('path'));
    // the camera answers commands a little after its stream opens, not at once
    if (url.searchParams.get('path').startsWith('/floodlight/')) setTimeout(() => { state.awake = true; }, 300);
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (url.searchParams.get('path').startsWith('/sleepy/')) { setTimeout(() => ws.close(1001, 'stream not ready'), 20); return; }
      ws.send(JSON.stringify({ type: 'init', codec: 'avc1.640028', mime: 'video/mp4; codecs="avc1.640028"' }));
      ws.send(Buffer.from([1, 2, 3]), { binary: true });
      ws.send(Buffer.from([4, 5]), { binary: true });
    });
  });
  await new Promise((r) => server.listen(0, r));
  return { url: `http://127.0.0.1:${server.address().port}`, state, close: () => { wss.close(); server.closeAllConnections(); server.close(); } };
}

test('controls: read from neolink, commands checked then relayed', async () => {
  const { Neolink } = require('../src/neolink');
  const fake = await fakeNeolink();
  const neolink = new Neolink({ url: fake.url, username: 'user', password: 'pw' });
  const { api, base, cams, library } = await setup({ neolink });
  fs.mkdirSync(path.join(cams, 'sleepy', '2026-12-19'), { recursive: true });
  fs.writeFileSync(path.join(cams, 'sleepy', '2026-12-19', 'Cam_00_20261219070000.jpg'), 'J');
  library.poll(true);
  library.poll(true);
  const json = { Authorization: AUTH, 'Content-Type': 'application/json' };

  const controls = await (await fetch(`${base}/api/cameras/floodlight/controls`, { headers: { Authorization: AUTH } })).json();
  assert.deepEqual(controls, {
    online: true, ptz: true, light: { on: false }, talk: true, doorbell: false,
    presets: [{ id: 1, name: 'Gauche' }], patrols: [{ id: 0, name: 'Ronde' }], guard: { enabled: true, timeout: 60 },
  });
  const asleep = await (await fetch(`${base}/api/cameras/sleepy/controls`, { headers: { Authorization: AUTH } })).json();
  assert.equal(asleep.online, false);

  const post = (what, body, headers = json) => fetch(`${base}/api/cameras/floodlight/${what}`, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal((await post('ptz', { command: 'left' })).status, 200);
  assert.equal((await post('light', { on: true })).status, 200);
  assert.equal((await post('preset', { id: 2, name: ' Droite ', save: true })).status, 200);
  assert.equal((await post('patrol', { id: 0, run: true })).status, 200);
  assert.equal((await post('guard', { action: 'set' })).status, 200);
  // refused before neolink: bad values, not JSON, another site
  assert.equal((await post('ptz', { command: 'spin' })).status, 400);
  assert.equal((await post('guard', { timeout: 5 })).status, 400);
  assert.equal((await post('light', { on: true }, { Authorization: AUTH, 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post('light', { on: true }, { ...json, Origin: 'https://evil.example.com' })).status, 403);
  assert.equal((await post('light', { on: true }, { 'Content-Type': 'application/json' })).status, 401);
  // PIR: read on the camera (woken through a stream), switched, then read back; the list shows the last read
  const before = await (await fetch(`${base}/api/cameras`, { headers: { Authorization: AUTH } })).json();
  assert.equal(before.cameras.find((c) => c.id === 'floodlight').pir, null);
  const pirNow = await (await fetch(`${base}/api/cameras/floodlight/pir`, { headers: { Authorization: AUTH } })).json();
  assert.equal(pirNow.enabled, true);
  assert.ok(pirNow.readAt > 0);
  assert.deepEqual(fake.state.paths, ['/floodlight/subStream']);
  const off = await post('pir', { enabled: false });
  assert.equal(off.status, 200);
  assert.equal((await off.json()).enabled, false);
  assert.equal(fake.state.pir, 0);
  assert.equal((await post('pir', { enabled: 'no' })).status, 400);
  const after = await (await fetch(`${base}/api/cameras`, { headers: { Authorization: AUTH } })).json();
  assert.equal(after.cameras.find((c) => c.id === 'floodlight').pir.enabled, false);

  assert.deepEqual(fake.state.posts, [
    ['/ptz', { command: 'left' }],
    ['/led', { lightState: 'open' }],
    ['/ptzpreset', { id: 2, name: 'Droite', save: true }],
    ['/extras/patrol', { id: 0, run: true }],
    ['/extras/guard', { action: 'set' }],
  ]);
  fake.close();
  await api.close();
});

test('live: neolink admin created, state merged, stream relayed on websocket and http', async () => {
  const { Neolink } = require('../src/neolink');
  const fake = await fakeNeolink();
  const neolink = new Neolink({ url: fake.url, username: 'user', password: 'pw' });
  const { api, base, cams, library } = await setup({ neolink, liveWaitMs: 2000 });
  fs.mkdirSync(path.join(cams, 'sleepy', '2026-12-19'), { recursive: true });
  fs.writeFileSync(path.join(cams, 'sleepy', '2026-12-19', 'Cam_00_20261219070000.jpg'), 'J');
  library.poll(true);
  library.poll(true);
  const wsBase = base.replace('http', 'ws');

  const { cameras } = await (await fetch(`${base}/api/cameras`, { headers: { Authorization: AUTH } })).json();
  assert.deepEqual(fake.state.admin, { username: 'user', password: 'pw' });
  assert.equal(cameras[0].live, true);
  assert.equal(cameras[0].battery, 87);
  assert.equal(cameras[0].online, true);

  // no login, or an unknown camera: refused
  const refused = (url, headers) => assert.rejects(() => new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.on('open', resolve);
    ws.on('error', reject);
  }));
  await refused(`${wsBase}/api/live?camera=floodlight`);
  await refused(`${wsBase}/api/live?camera=../x`, { Authorization: AUTH });

  const got = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/api/live?camera=floodlight&stream=sub`, { headers: { Authorization: AUTH } });
    const seen = [];
    ws.on('message', (data, isBinary) => {
      seen.push(isBinary ? [...data] : JSON.parse(data.toString()));
      if (seen.length === 3) { ws.close(); resolve(seen); }
    });
    ws.on('error', reject);
  });
  assert.equal(got[0].type, 'init');
  assert.deepEqual(got.slice(1), [[1, 2, 3], [4, 5]]);

  // http: the binary part only, as one progressive fMP4 response
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/cameras/floodlight/live.mp4`, { headers: { Authorization: AUTH }, signal: ctrl.signal });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'video/mp4');
  assert.equal(res.headers.get('x-video-codec'), 'avc1.640028');
  assert.equal(res.headers.get('x-audio'), 'none');
  const reader = res.body.getReader();
  let bytes = [];
  while (bytes.length < 5) bytes = bytes.concat([...(await reader.read()).value]);
  assert.deepEqual(bytes, [1, 2, 3, 4, 5]);
  ctrl.abort();

  // a camera that does not wake: 503 with a reason, no video
  const sleepy = await fetch(`${base}/api/cameras/sleepy/live.mp4`, { headers: { Authorization: AUTH } });
  assert.equal(sleepy.status, 503);
  assert.match((await sleepy.json()).error, /stream not ready/);

  assert.deepEqual(fake.state.paths, ['/floodlight/subStream', '/floodlight/mainStream', '/sleepy/mainStream']);

  // talk: what is sent before neolink answers is kept, then relayed in order; neolink's reason comes back
  await refused(`${wsBase}/api/cameras/floodlight/talk`);
  const reason = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/api/cameras/floodlight/talk`, { headers: { Authorization: AUTH } });
    ws.on('open', () => { ws.send(JSON.stringify({ sampleRate: 16000 })); ws.send(Buffer.from([9, 8]), { binary: true }); });
    ws.on('close', (code, why) => resolve([code, why.toString()]));
    ws.on('error', reject);
  });
  assert.deepEqual(fake.state.talk, [{ sampleRate: 16000 }, [9, 8]]);
  assert.deepEqual(reason, [4000, 'bye']);
  fake.close();
  await api.close();
});

test('alarm app: level + profiles, test notification on the event stream, backlog', async () => {
  const { Guard } = require('../src/guard');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rlb-guard-'));
  const cams = path.join(root, 'cams');
  fs.mkdirSync(path.join(cams, 'floodlight', '2026-12-19'), { recursive: true });
  fs.writeFileSync(path.join(cams, 'floodlight', '2026-12-19', 'Camera_00_20261219065414.jpg'), 'JPEGDATA');
  const library = new Library({ root: cams, settleMs: 0 });
  library.poll(true);
  library.primed = true;
  const htFile = path.join(root, 'htpasswd');
  fs.writeFileSync(htFile, `user:${bcrypt.hashSync('secret', 4)}\n`);
  const guard = new Guard({ library });
  const api = await startApi({ port: 0, htpasswd: new Htpasswd(htFile), library, version: 'test', guard });
  const base = `http://127.0.0.1:${api.port}`;
  const post = (p, body, headers = {}) => fetch(`${base}${p}`, {
    method: 'POST', headers: { Authorization: AUTH, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });

  assert.equal((await post('/api/guard', { level: 'away' })).status, 400);
  assert.equal((await post('/api/guard', { level: 'armed' }, { Origin: 'https://evil.example' })).status, 403);
  const ok = await post('/api/guard', { level: 'night', profiles: { floodlight: { notify: 'always', pir: { disarmed: false, night: true, armed: true } } } });
  assert.equal(ok.status, 200);
  const state = await ok.json();
  assert.equal(state.level, 'night');
  assert.deepEqual(state.cameras.floodlight.profile.notify, 'always');

  const ws = new WebSocket(`ws://127.0.0.1:${api.port}/api/events`, { headers: { Authorization: AUTH } });
  const messages = [];
  ws.on('message', (d) => messages.push(JSON.parse(d.toString())));
  await new Promise((r) => ws.once('open', r));
  await sleep(50);
  assert.equal(messages[0].type, 'hello');
  assert.equal(messages[0].level, 'night');
  const before = messages[0].lastNotification;

  const sent = await post('/api/cameras/floodlight/test', {});
  assert.equal(sent.status, 200);
  await sleep(50);
  const note = messages.find((m) => m.type === 'notification');
  assert.equal(note.notification.kind, 'test');
  assert.match(note.notification.event.photo, /^\/media\/floodlight\/.*\.jpg$/);
  assert.equal((await post('/api/cameras/nope/test', {})).status, 404);
  assert.equal((await post('/api/cameras/floodlight/test', { kind: 'fire' })).status, 400);
  const lost = await (await post('/api/cameras/floodlight/test', { kind: 'unreachable' })).json();
  assert.equal(lost.kind, 'unreachable');
  assert.equal(lost.test, true);
  await post('/api/cameras/floodlight/test', { kind: 'battery' });

  const backlog = await (await fetch(`${base}/api/notifications?after=${before}`, { headers: { Authorization: AUTH } })).json();
  assert.equal(backlog.notifications.length, 3);
  assert.equal(backlog.notifications[0].seq, note.notification.seq);
  const cameras = await (await fetch(`${base}/api/cameras`, { headers: { Authorization: AUTH } })).json();
  assert.deepEqual(cameras.cameras[0].profile.notify, 'always');
  ws.close();
  await api.close();
});
