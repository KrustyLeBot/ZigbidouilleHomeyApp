'use strict';

// The clip library: what the cameras uploaded by FTP, read straight from the
// disk. Nothing is imported or copied, the folders ARE the database.
//
//   <root>/<camera>/<YYYY-MM-DD or YYYY/MM/DD>/<name>_<channel>_<YYYYMMDDhhmmss>.jpg|mp4
//
// A camera is a folder of the root (its name is the camera's id: set the same
// name as the FTP "remote directory" in the camera). The Reolink cameras
// upload a JPG first, then the MP4 a few seconds later, both stamped with the
// camera's own clock: those stamps are only used to pair the two files, the
// event time shown is the time the file reached the disk (the camera's clock is
// often in the wrong zone, and it drifts with no internet).
//
// A file counts only once its size stopped growing (an upload in progress is
// never announced). Files already there at start-up are not announced either:
// only what arrives afterwards fires an event.

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const log = require('./log');

const FILE_RE = /^.*_(\d{14})\.(jpe?g|mp4)$/i;
const DATE_DIR_RE = /^(\d{4}-\d{2}-\d{2}|\d{4}|\d{2})$/; // 2026-12-19, or the 2026/12/19 nesting some firmware makes
const MAX_DEPTH = 4; // <camera>/<date>/<file>, or <camera>/<year>/<month>/<day>/<file>
const PAIR_BEFORE_S = 90; // the MP4's stamp is up to this long before its JPG's
const PAIR_AFTER_S = 10; // ...or this long after
const RECENT_DAYS = 3; // date folders older than this are only re-listed on a full scan

function stampSeconds(stamp) {
  // The camera's wall clock read as if it were UTC: only differences matter.
  const n = (a, b) => Number(stamp.slice(a, b));
  return Date.UTC(n(0, 4), n(4, 6) - 1, n(6, 8), n(8, 10), n(10, 12), n(12, 14)) / 1000;
}

const MEDIA_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', mp4: 'video/mp4' };

class Library extends EventEmitter {
  constructor({ root, settleMs = 2000, now = () => Date.now() }) {
    super();
    this.root = path.resolve(root);
    this.settleMs = settleMs;
    this.now = now;
    this.files = new Map(); // relative path -> { rel, camera, stamp, kind, size, mtimeMs, ready }
    this.dirs = new Map(); // directory -> { mtimeMs, files: Set<rel>, subdirs: string[] }
    this.events = new Map(); // camera -> Map(id -> event)
    this.known = new Set(); // cameras neolink knows: listed even before (or without) any upload
    this.primed = false;
    this.timer = null;
    this.lastFull = 0;
  }

  // --- scanning -------------------------------------------------------------

  start(intervalMs = 2000) {
    this.poll(true);
    this.primed = true;
    this.timer = setInterval(() => {
      try {
        this.poll(false);
      } catch (err) {
        log.error('library', `scan failed: ${err.message}`);
      }
    }, intervalMs);
    this.timer.unref();
    const cameras = this.cameras();
    log.info('library', `${this.files.size} file(s) in ${cameras.length} camera folder(s) under ${this.root}`);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // One pass: list the folders that changed, then re-check the files still
  // growing. `full` re-lists everything, which also catches a file removed
  // behind our back and folders whose mtime was not updated.
  poll(initial = false) {
    const full = initial || this.now() - this.lastFull > 10 * 60 * 1000;
    if (full) this.lastFull = this.now();
    const touched = new Set();
    let entries = [];
    try {
      entries = fs.readdirSync(this.root, { withFileTypes: true });
    } catch (err) {
      log.error('library', `cannot read ${this.root}: ${err.message}`);
    }
    const cameras = new Set();
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'lost+found') continue;
      cameras.add(entry.name);
      this.scanDir(path.join(this.root, entry.name), entry.name, 1, full, initial, touched);
    }
    for (const camera of [...this.events.keys()]) {
      if (!cameras.has(camera)) {
        this.events.delete(camera);
        for (const rel of [...this.files.keys()]) if (rel.startsWith(`${camera}/`)) this.files.delete(rel);
      }
    }
    for (const info of this.files.values()) {
      if (info.ready) continue;
      if (this.settle(info)) touched.add(info.camera);
    }
    for (const camera of touched) this.rebuild(camera);
  }

  scanDir(dir, camera, depth, full, initial, touched) {
    let stat;
    try {
      stat = fs.statSync(dir);
    } catch (err) {
      this.dropDir(dir, touched);
      return;
    }
    const base = path.basename(dir);
    // a dated folder untouched for days is only re-listed when its mtime moves
    const old = DATE_DIR_RE.test(base) && this.now() - stat.mtimeMs > RECENT_DAYS * 86400000;
    const cached = this.dirs.get(dir);
    if (cached && cached.mtimeMs === stat.mtimeMs && !(full && !old)) {
      // unchanged listing: only look further down
      for (const sub of cached.subdirs) if (depth < MAX_DEPTH) this.scanDir(sub, camera, depth + 1, full, initial, touched);
      return;
    }
    let listing;
    try {
      listing = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      log.warn('library', `cannot list ${dir}: ${err.message}`);
      return;
    }
    const seen = new Set();
    const subdirs = [];
    for (const entry of listing) {
      const full_ = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.')) subdirs.push(full_);
        continue;
      }
      const m = FILE_RE.exec(entry.name);
      if (!entry.isFile() || !m) continue;
      const rel = path.relative(this.root, full_).split(path.sep).join('/');
      seen.add(rel);
      if (!this.files.has(rel)) {
        let st;
        try {
          st = fs.statSync(full_);
        } catch (err) {
          continue;
        }
        const kind = /^mp4$/i.test(m[2]) ? 'video' : 'photo';
        // Everything present at start-up is known and complete; later arrivals wait until settled.
        this.files.set(rel, { rel, full: full_, camera, stamp: m[1], kind, size: st.size, mtimeMs: st.mtimeMs, ready: initial });
        if (initial) touched.add(camera);
      }
    }
    const before = cached ? cached.files : new Set();
    for (const rel of before) {
      if (!seen.has(rel) && this.files.delete(rel)) touched.add(camera);
    }
    this.dirs.set(dir, { mtimeMs: stat.mtimeMs, files: seen, subdirs });
    for (const sub of subdirs) if (depth < MAX_DEPTH) this.scanDir(sub, camera, depth + 1, full, initial, touched);
  }

  dropDir(dir, touched) {
    const cached = this.dirs.get(dir);
    if (!cached) return;
    for (const rel of cached.files) {
      const info = this.files.get(rel);
      if (info) touched.add(info.camera);
      this.files.delete(rel);
    }
    for (const sub of cached.subdirs) this.dropDir(sub, touched);
    this.dirs.delete(dir);
  }

  // A file is ready once its size has not changed since the last look and it
  // has not been written for settleMs. Returns true when it just became ready.
  settle(info) {
    // the poll that discovers a file only records it: stability needs two looks
    if (!info.observed) {
      info.observed = true;
      return false;
    }
    let st;
    try {
      st = fs.statSync(info.full);
    } catch (err) {
      return false;
    }
    const stable = st.size === info.size && st.mtimeMs === info.mtimeMs && this.now() - Math.floor(st.mtimeMs) >= this.settleMs;
    info.size = st.size;
    info.mtimeMs = st.mtimeMs;
    if (stable && st.size > 0) {
      info.ready = true;
      return true;
    }
    return false;
  }

  // --- events ---------------------------------------------------------------

  // Pairs each photo with its clip and rebuilds the camera's event list, then
  // announces what is new compared with the previous list.
  rebuild(camera) {
    const ready = [...this.files.values()].filter((f) => f.camera === camera && f.ready);
    const photos = ready.filter((f) => f.kind === 'photo').sort((a, b) => a.stamp.localeCompare(b.stamp));
    const videos = ready.filter((f) => f.kind === 'video');
    const used = new Set();
    const events = new Map();

    for (const photo of photos) {
      const p = stampSeconds(photo.stamp);
      let best = null;
      for (const video of videos) {
        if (used.has(video)) continue;
        const delta = p - stampSeconds(video.stamp); // positive: the clip started before the photo
        if (delta > PAIR_BEFORE_S || delta < -PAIR_AFTER_S) continue;
        if (!best || Math.abs(delta) < Math.abs(best.delta)) best = { video, delta };
      }
      if (best) used.add(best.video);
      events.set(`${camera}/${photo.stamp}`, this.makeEvent(camera, photo.stamp, photo, best && best.video));
    }
    for (const video of videos) {
      if (!used.has(video)) events.set(`${camera}/${video.stamp}`, this.makeEvent(camera, video.stamp, null, video));
    }

    const previous = this.events.get(camera) || new Map();
    this.events.set(camera, events);
    if (!this.primed) return;
    for (const [id, event] of events) {
      const was = previous.get(id);
      if (!was) this.emit('event', { phase: event.photo ? 'photo' : 'clip', event, isNew: true });
      else if (!was.video && event.video) this.emit('event', { phase: 'clip', event, isNew: false });
    }
  }

  makeEvent(camera, stamp, photo, video) {
    return {
      id: `${camera}/${stamp}`,
      camera,
      // when it reached the disk: the photo comes first, a few seconds after the trigger
      time: Math.round((photo || video).mtimeMs),
      photo: photo ? photo.rel : null,
      video: video ? video.rel : null,
      videoSize: video ? video.size : 0,
    };
  }

  // --- queries --------------------------------------------------------------

  // The cameras neolink knows (by the name in its config.json). A camera that
  // only does live (no FTP: a battery Argus left in live-only mode) has no
  // folder, and one with FTP has none until its first upload: both are still
  // cameras, with an empty history. An empty list from a neolink that did not
  // answer must not be passed here: the cameras would vanish meanwhile.
  setKnown(names) {
    const next = new Set([...names].filter((n) => typeof n === 'string' && n && !n.includes('/')));
    const added = [...next].filter((n) => !this.known.has(n) && !this.events.has(n));
    this.known = next;
    if (added.length) log.info('library', `live-only camera(s) from neolink, no upload yet: ${added.join(', ')}`);
  }

  cameras() {
    const out = [];
    for (const [camera, events] of this.events) {
      let latest = null;
      for (const e of events.values()) if (!latest || e.time > latest.time) latest = e;
      out.push({ id: camera, events: events.size, latest });
    }
    for (const camera of this.known) if (!this.events.has(camera)) out.push({ id: camera, events: 0, latest: null });
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  camera(id) {
    return this.cameras().find((c) => c.id === id) || null;
  }

  // Newest first. `before` is an event time in ms: the next page starts under it.
  list(camera, { before = Infinity, limit = 50 } = {}) {
    const events = this.events.get(camera);
    if (!events) return this.known.has(camera) ? [] : null;
    return [...events.values()]
      .filter((e) => e.time < before)
      .sort((a, b) => b.time - a.time || (a.id < b.id ? 1 : -1))
      .slice(0, Math.max(1, Math.min(limit, 200)));
  }

  // The file behind a /media/<relative path> URL, or null. Only the files the
  // library knows: nothing else under the root can be reached, whatever the path says.
  media(rel) {
    const info = this.files.get(rel);
    if (!info || !info.ready) return null;
    return { full: info.full, size: info.size, type: MEDIA_TYPES[path.extname(rel).slice(1).toLowerCase()] || 'application/octet-stream' };
  }
}

module.exports = { Library, stampSeconds };
