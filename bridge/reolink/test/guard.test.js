'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Guard, resolve } = require('../src/guard');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeLibrary(ids = ['Floodlight']) {
  const latest = { id: 'Floodlight/1', camera: 'Floodlight', time: 1000, photo: 'Floodlight/a.jpg', video: 'Floodlight/a.mp4' };
  return {
    cameras: () => ids.map((id) => ({ id, events: 1, latest: id === 'Floodlight' ? latest : null })),
    camera(id) { return this.cameras().find((c) => c.id === id) || null; },
  };
}

function fakeNeolink({ privacy = false } = {}) {
  const calls = [];
  const cams = new Map();
  const cam = (c) => { if (!cams.has(c)) cams.set(c, { pir: true, privacy: false, battery: 80, up: true }); return cams.get(c); };
  return {
    calls, cam,
    async setPir(c, enabled) { calls.push(`pir ${c} ${enabled}`); cam(c).pir = enabled; return { enabled }; },
    async setPrivacy(c, on) {
      calls.push(`privacy ${c} ${on}`);
      if (!privacy) throw Object.assign(new Error('privacy mode is not supported by this camera'), { status: 404 });
      cam(c).privacy = on;
      return { on };
    },
    async health(c) {
      calls.push(`health ${c}`);
      if (!cam(c).up) throw Object.assign(new Error('la caméra ne s’est pas réveillée à temps'), { status: 503 });
      return { battery: cam(c).battery, charging: false, features: { pir: true, privacy, battery: true } };
    },
  };
}

const notes = (guard) => {
  const out = [];
  guard.on('notification', (n) => out.push(n));
  return out;
};

test('resolve: always, never, per level, unmanaged', () => {
  assert.equal(resolve('always', 'disarmed'), true);
  assert.equal(resolve('never', 'armed'), false);
  assert.equal(resolve({ disarmed: false, night: true, armed: true }, 'night'), true);
  assert.equal(resolve({ disarmed: false, night: true, armed: true }, null), null);
  assert.equal(resolve(undefined, 'armed'), null);
});

test('a level change switches the PIR as the profile says, once', async () => {
  const neolink = fakeNeolink();
  const guard = new Guard({ library: fakeLibrary(), neolink });
  const pirs = [];
  guard.on('pir', (c, v) => pirs.push(v.enabled));
  const profiles = { Floodlight: { notify: { disarmed: false, night: true, armed: true }, pir: { disarmed: false, night: true, armed: true } } };
  assert.equal(guard.update({ level: 'disarmed', profiles }), null);
  await guard.queue;
  assert.deepEqual(neolink.calls, ['pir Floodlight false']);
  assert.deepEqual(pirs, [false]);
  // the app sends the same thing again on every reconnection: the camera is not woken
  guard.update({ level: 'disarmed', profiles });
  await guard.queue;
  assert.equal(neolink.calls.length, 1);
  guard.update({ level: 'armed' });
  await guard.queue;
  assert.deepEqual(neolink.calls, ['pir Floodlight false', 'pir Floodlight true']);
});

test('privacy: left before the PIR is switched, entered after; a camera without it is left alone', async () => {
  const neolink = fakeNeolink({ privacy: true });
  const guard = new Guard({ library: fakeLibrary(), neolink });
  const profiles = { Floodlight: { pir: { disarmed: false, night: false, armed: true }, privacy: { disarmed: true, night: true, armed: false } } };
  guard.update({ level: 'disarmed', profiles });
  await guard.queue;
  assert.deepEqual(neolink.calls, ['pir Floodlight false', 'privacy Floodlight true']);
  guard.update({ level: 'armed' });
  await guard.queue;
  assert.deepEqual(neolink.calls.slice(2), ['privacy Floodlight false', 'pir Floodlight true']);

  const plain = fakeNeolink({ privacy: false });
  const g2 = new Guard({ library: fakeLibrary(), neolink: plain });
  g2.update({ level: 'disarmed', profiles });
  await g2.queue;
  assert.deepEqual(plain.calls, ['pir Floodlight false', 'privacy Floodlight true']);
  assert.equal(g2.applied.get('Floodlight').error, null);
  g2.update({ level: 'night' });
  await g2.queue;
  assert.equal(plain.calls.length, 2, 'privacy is no longer tried once the camera said it has none');
});

test('a hand switch is remembered, so the next level change still applies', async () => {
  const neolink = fakeNeolink();
  const guard = new Guard({ library: fakeLibrary(), neolink });
  const profiles = { Floodlight: { pir: { disarmed: false, night: true, armed: true } } };
  guard.update({ level: 'armed', profiles });
  await guard.queue;
  guard.notePir('Floodlight', false); // switched off from the live view
  guard.update({ level: 'night' });
  await guard.queue;
  assert.deepEqual(neolink.calls, ['pir Floodlight true', 'pir Floodlight true']);
});

test('detections notify per profile and level', () => {
  const guard = new Guard({ library: fakeLibrary(['Floodlight', 'Chats']), neolink: null });
  const out = notes(guard);
  const event = (camera) => ({ id: `${camera}/1`, camera, time: 5, photo: 'x.jpg', video: null });
  // nothing known: notify (missing a detection is worse)
  guard.onEvent('photo', event('Floodlight'), true);
  assert.equal(out.length, 1);
  guard.update({
    level: 'disarmed',
    profiles: { Floodlight: { notify: { disarmed: false, night: true, armed: true } }, Chats: { notify: 'never' } },
  });
  guard.onEvent('photo', event('Floodlight'), true);
  guard.onEvent('photo', event('Chats'), true);
  assert.equal(out.length, 1);
  guard.update({ level: 'armed' });
  guard.onEvent('photo', event('Floodlight'), true);
  guard.onEvent('clip', event('Floodlight'), false); // the clip of the same event: no second notification
  guard.onEvent('photo', event('Chats'), true);
  assert.equal(out.length, 2);
  assert.equal(out[1].kind, 'motion');
  assert.equal(out[1].event.camera, 'Floodlight');
  assert.ok(out[1].seq > out[0].seq);
  assert.deepEqual(guard.since(out[0].seq).map((n) => n.seq), [out[1].seq]);
});

test('bad bodies are refused', () => {
  const guard = new Guard({ library: fakeLibrary(), neolink: null });
  assert.match(guard.update({ level: 'away' }), /level/);
  assert.match(guard.update({ profiles: { Floodlight: { pir: 'sometimes' } } }), /Floodlight\.pir/);
  assert.match(guard.update({ profiles: { Floodlight: { pir: { disarmed: true } } } }), /Floodlight\.pir/);
  assert.equal(guard.level, null);
});

test('health: unreachable only after a second failed try, one alert, then back', async () => {
  const neolink = fakeNeolink();
  const guard = new Guard({ library: fakeLibrary(), neolink, recheckMs: 20 });
  const out = notes(guard);
  neolink.cam('Floodlight').up = false;
  await guard.checkAll();
  assert.equal(out.length, 0, 'the first failure is only a retry');
  await sleep(60);
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, 'unreachable');
  await guard.check('Floodlight');
  assert.equal(out.length, 1, 'still down: no second alert');
  neolink.cam('Floodlight').up = true;
  await guard.check('Floodlight');
  assert.equal(out.length, 2);
  assert.equal(out[1].kind, 'reachable');
  assert.equal(guard.cameraState('Floodlight').health.reachable, true);
  guard.stop();
});

test('health: low battery alerts once, again only after a recharge', async () => {
  const neolink = fakeNeolink();
  const guard = new Guard({ library: fakeLibrary(), neolink, lowBattery: 20 });
  const out = notes(guard);
  neolink.cam('Floodlight').battery = 19;
  await guard.check('Floodlight');
  await guard.check('Floodlight');
  assert.deepEqual(out.map((n) => n.kind), ['battery']);
  neolink.cam('Floodlight').battery = 22; // under the hysteresis: still the same episode
  await guard.check('Floodlight');
  neolink.cam('Floodlight').battery = 18;
  await guard.check('Floodlight');
  assert.equal(out.length, 1);
  neolink.cam('Floodlight').battery = 60;
  await guard.check('Floodlight');
  neolink.cam('Floodlight').battery = 15;
  await guard.check('Floodlight');
  assert.deepEqual(out.map((n) => n.kind), ['battery', 'battery']);
  assert.deepEqual(guard.cameraState('Floodlight').features, { pir: true, privacy: false, battery: true });
});

test('test notification carries the latest event', () => {
  const guard = new Guard({ library: fakeLibrary(), neolink: null });
  const n = guard.test('Floodlight');
  assert.equal(n.kind, 'test');
  assert.equal(n.event.video, 'Floodlight/a.mp4');
  assert.equal(guard.test('nope'), null);
});

test('state survives a restart when a state file is given', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rlb-state-')), 'guard.json');
  const a = new Guard({ library: fakeLibrary(), neolink: null, stateFile: file });
  a.update({ level: 'night', profiles: { Floodlight: { notify: 'always', pir: { disarmed: false, night: true, armed: true } } } });
  const n = a.test('Floodlight');
  const b = new Guard({ library: fakeLibrary(), neolink: null, stateFile: file });
  assert.equal(b.level, 'night');
  assert.ok(b.profilesAt);
  assert.equal(b.profiles.get('Floodlight').notify, 'always');
  assert.ok(b.seq >= n.seq);
  // no state file: memory only, the app restores
  assert.equal(new Guard({ library: fakeLibrary(), neolink: null }).profilesAt, null);
});
