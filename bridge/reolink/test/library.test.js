'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Library } = require('../src/library');

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rlb-'));
}

function put(root, rel, content = 'x', mtime = new Date()) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  fs.utimesSync(file, mtime, mtime);
}

const name = (stamp, ext) => `Garden Cam_00_${stamp}.${ext}`;

test('pairs a photo with its clip and lists newest first', () => {
  const root = tmpRoot();
  put(root, `floodlight/2026-12-19/${name('20261219065411', 'mp4')}`, 'video', new Date(Date.now() - 60000));
  put(root, `floodlight/2026-12-19/${name('20261219065414', 'jpg')}`, 'photo', new Date(Date.now() - 65000));
  put(root, `floodlight/2026-12-19/${name('20261219065645', 'mp4')}`, 'video2', new Date(Date.now() - 20000));
  put(root, `floodlight/2026-12-19/${name('20261219065647', 'jpg')}`, 'photo2', new Date(Date.now() - 25000));
  const lib = new Library({ root, settleMs: 0 });
  lib.poll(true);
  const events = lib.list('floodlight');
  assert.equal(events.length, 2);
  assert.ok(events[0].time > events[1].time);
  assert.match(events[0].photo, /065647\.jpg$/);
  assert.match(events[0].video, /065645\.mp4$/);
  assert.match(events[1].video, /065411\.mp4$/);
  assert.deepEqual(lib.cameras().map((c) => [c.id, c.events]), [['floodlight', 2]]);
});

test('files present at start-up are not announced, later ones are, photo first then clip', () => {
  const root = tmpRoot();
  put(root, `cam/2026-12-19/${name('20261219060000', 'jpg')}`);
  const lib = new Library({ root, settleMs: 0 });
  const seen = [];
  lib.on('event', (e) => seen.push(`${e.phase}:${e.event.id}`));
  lib.poll(true);
  lib.primed = true;
  assert.deepEqual(seen, []);

  put(root, `cam/2026-12-19/${name('20261219070000', 'jpg')}`);
  lib.poll(false); // seen, size recorded
  assert.deepEqual(seen, []);
  lib.poll(false); // stable: announced
  assert.deepEqual(seen, ['photo:cam/20261219070000']);

  put(root, `cam/2026-12-19/${name('20261219065958', 'mp4')}`, 'clip');
  lib.poll(false);
  lib.poll(false);
  assert.deepEqual(seen, ['photo:cam/20261219070000', 'clip:cam/20261219070000']);
  assert.ok(lib.list('cam')[0].video);
});

test('a file still growing is not announced', () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, 'cam'));
  const lib = new Library({ root, settleMs: 0 });
  lib.poll(true);
  lib.primed = true; // what start() does once the first scan is done
  const seen = [];
  lib.on('event', (e) => seen.push(e.phase));
  const file = path.join(root, 'cam', '2026-12-19', name('20261219080000', 'mp4'));
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, 'a');
  lib.poll(false);
  fs.appendFileSync(file, 'bb');
  lib.poll(false);
  assert.deepEqual(seen, []);
  lib.poll(false);
  assert.deepEqual(seen, ['clip']);
});

test('ignores other files and hidden folders; media only serves known files', () => {
  const root = tmpRoot();
  put(root, 'cam/2026-12-19/test.txt');
  put(root, 'cam/2026-12-19/notes.jpg'); // no camera stamp
  put(root, '.hidden/2026-12-19/' + name('20261219090000', 'jpg'));
  put(root, 'cam/2026-12-19/' + name('20261219090000', 'jpg'), 'img');
  fs.writeFileSync(path.join(root, 'secret.mp4'), 'no');
  const lib = new Library({ root, settleMs: 0 });
  lib.poll(true);
  assert.deepEqual(lib.cameras().map((c) => c.id), ['cam']);
  const rel = 'cam/2026-12-19/' + name('20261219090000', 'jpg');
  assert.equal(lib.media(rel).type, 'image/jpeg');
  assert.equal(lib.media('secret.mp4'), null);
  assert.equal(lib.media('cam/../secret.mp4'), null);
  assert.equal(lib.media('cam/2026-12-19/test.txt'), null);
});

test('a removed file leaves the timeline', () => {
  const root = tmpRoot();
  const rel = 'cam/2026-12-19/' + name('20261219100000', 'jpg');
  put(root, rel);
  const lib = new Library({ root, settleMs: 0 });
  lib.poll(true);
  assert.equal(lib.list('cam').length, 1);
  fs.rmSync(path.join(root, rel));
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(root, 'cam/2026-12-19'), future, future); // a deletion moves the folder's mtime
  lib.poll(false);
  assert.equal(lib.list('cam').length, 0);
});

test('pagination: before and limit', () => {
  const root = tmpRoot();
  for (let i = 0; i < 5; i++) {
    put(root, `cam/2026-12-19/${name(`2026121911000${i}`, 'jpg')}`, 'x', new Date(1700000000000 + i * 1000));
  }
  const lib = new Library({ root, settleMs: 0, now: () => 1700000100000 });
  lib.poll(true);
  const first = lib.list('cam', { limit: 2 });
  assert.equal(first.length, 2);
  const next = lib.list('cam', { before: first[1].time, limit: 10 });
  assert.equal(next.length, 3);
  assert.ok(next.every((e) => e.time < first[1].time));
  assert.equal(lib.list('nope'), null);
});

test('finds files in a year/month/day nesting', () => {
  const root = tmpRoot();
  put(root, `Garden/2026/12/19/${name('20261219073212', 'mp4')}`, 'video');
  put(root, `Garden/2026/12/19/${name('20261219073215', 'jpg')}`, 'photo');
  const lib = new Library({ root, settleMs: 0 });
  lib.poll(true);
  const events = lib.list('Garden');
  assert.equal(events.length, 1);
  assert.match(events[0].video, /073212\.mp4$/);
});

test('a camera neolink knows is listed with no folder, and keeps its clips once it uploads', () => {
  const root = tmpRoot();
  put(root, `floodlight/2026-12-19/${name('20261219060000', 'jpg')}`);
  const lib = new Library({ root, settleMs: 0 });
  lib.poll(true);
  lib.setKnown(['floodlight', 'ArgusChat']);
  assert.deepEqual(lib.cameras().map((c) => [c.id, c.events]), [['ArgusChat', 0], ['floodlight', 1]]);
  assert.equal(lib.camera('ArgusChat').latest, null);
  assert.deepEqual(lib.list('ArgusChat'), []);
  assert.equal(lib.list('nope'), null);
  put(root, `ArgusChat/2026-12-19/${name('20261219070000', 'jpg')}`);
  lib.poll(false);
  lib.poll(false); // size stable: counted
  assert.deepEqual(lib.cameras().map((c) => [c.id, c.events]), [['ArgusChat', 1], ['floodlight', 1]]);
  lib.setKnown([]);
  assert.deepEqual(lib.cameras().map((c) => c.id), ['ArgusChat', 'floodlight']); // folders stay
});
