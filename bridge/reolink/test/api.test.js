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
    port: 0, htpasswd: new Htpasswd(htFile), library, version: 'test', rtspTemplate: 'rtsp://nas:8554/{camera}/mainStream', ...extra,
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

test('cameras, events and the rtsp url', async () => {
  const { api, base } = await setup();
  const cameras = await (await fetch(`${base}/api/cameras`, { headers: { Authorization: AUTH } })).json();
  assert.equal(cameras.cameras.length, 1);
  assert.equal(cameras.cameras[0].id, 'floodlight');
  assert.equal(cameras.cameras[0].rtsp, 'rtsp://nas:8554/floodlight/mainStream');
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

test('live view: relays neolink\'s stream behind the login, only for known cameras', async () => {
  // a stand-in for neolink: a JSON meta message, then a binary fragment
  const fake = new WebSocketServer({ port: 0 });
  const paths = [];
  fake.on('connection', (ws, req) => {
    paths.push(decodeURIComponent(req.url));
    ws.send(JSON.stringify({ meta: { mime: 'video/mp4; codecs="avc1.640028"' } }));
    ws.send(Buffer.from([1, 2, 3]), { binary: true });
  });
  const { api, base } = await setup({ neolinkUrl: `http://127.0.0.1:${fake.address().port}` });
  const wsBase = base.replace('http', 'ws');
  assert.equal((await (await fetch(`${base}/api/cameras`, { headers: { Authorization: AUTH } })).json()).cameras[0].live, true);

  // no login, or an unknown camera: refused
  await assert.rejects(() => new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/api/live?camera=floodlight`);
    ws.on('open', resolve);
    ws.on('error', reject);
  }));
  await assert.rejects(() => new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/api/live?camera=../x`, { headers: { Authorization: AUTH } });
    ws.on('open', resolve);
    ws.on('error', reject);
  }));

  const got = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/api/live?camera=floodlight&stream=sub`, { headers: { Authorization: AUTH } });
    const seen = [];
    ws.on('message', (data, isBinary) => {
      seen.push(isBinary ? [...data] : JSON.parse(data.toString()));
      if (seen.length === 2) { ws.close(); resolve(seen); }
    });
    ws.on('error', reject);
  });
  assert.match(got[0].meta.mime, /avc1/);
  assert.deepEqual(got[1], [1, 2, 3]);
  assert.deepEqual(paths, ['/api/stream?path=/floodlight/subStream']);
  fake.close();
  await api.close();
});
