'use strict';

// What the bridge does for the alarm app (Cerbere), all on the LAN:
//
// - health: every 3 hours it wakes each camera, reads its battery, and
//   raises ONE notification when a camera stops answering or its battery runs
//   low (and one when it is back), never one per check;
// - profiles: each camera says, per alarm level (disarmed / night / armed),
//   whether its detections notify, whether its PIR is on, and whether it sits
//   in privacy mode. The app sends the profiles and every change of alarm
//   level; the bridge then switches the cameras itself (they are on its LAN)
//   and filters the detection notifications;
// - notifications: what the app shows, as `notification` messages on the
//   event websocket, plus a short backlog the app reads after a reconnection.
//
// Kept on disk when a writable folder is mounted (STATE_FILE, /data/guard.json):
// the level, the profiles, the last notification seq and the open health
// alerts, so a restart neither forgets the profiles nor alerts twice. Without
// it everything lives in memory, and the app sends its copy back on its next
// connection (profilesAt null).

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const log = require('./log');

const LEVELS = ['disarmed', 'night', 'armed'];
const SETTINGS = ['notify', 'pir', 'privacy'];
const HOUR = 3600000;

// A setting: "always", "never", or one boolean per level. Missing: not managed
// (the bridge leaves that switch of the camera alone).
function parseSetting(v) {
  if (v === 'always' || v === 'never') return v;
  if (v && typeof v === 'object') {
    const out = {};
    for (const level of LEVELS) {
      if (typeof v[level] !== 'boolean') return undefined;
      out[level] = v[level];
    }
    return out;
  }
  return undefined;
}

// What a setting asks for at `level`: true / false, or null (not managed).
function resolve(setting, level) {
  if (setting === 'always') return true;
  if (setting === 'never') return false;
  if (setting && level) return setting[level];
  return null;
}

class Guard extends EventEmitter {
  constructor({
    library, neolink = null, now = () => Date.now(), stateFile = null,
    healthEveryMs = 3 * HOUR, firstCheckMs = 2 * 60000, recheckMs = 5 * 60000,
    retryMs = 10 * 60000, lowBattery = 20, batteryHysteresis = 5, backlog = 100,
  }) {
    super();
    this.library = library;
    this.neolink = neolink;
    this.now = now;
    this.opts = { healthEveryMs, firstCheckMs, recheckMs, retryMs, lowBattery, batteryHysteresis, backlog };
    this.level = null; // unknown until the app says
    this.levelAt = null;
    this.profiles = new Map(); // camera -> { notify, pir, privacy }
    this.profilesAt = null; // null: none received since start-up (the app then sends its copy back)
    this.health = new Map(); // camera -> { reachable, lastContact, checkedAt, error, battery, charging, features, alerts }
    this.applied = new Map(); // camera -> { pir, privacy, at, error } (what the camera holds after our last switch)
    this.notifications = []; // newest last
    this.seq = now(); // keeps growing across restarts, so an app's "after" stays meaningful
    this.timers = new Set();
    this.checking = null;
    this.queue = Promise.resolve();
    this.generation = 0;
    this.stateFile = stateFile;
    this.load();
  }

  // --- persistence -------------------------------------------------------------

  load() {
    if (!this.stateFile) return;
    let data;
    try {
      data = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') log.warn('guard', `cannot read ${this.stateFile}: ${err.message}`);
      return;
    }
    if (data.version !== 1) return;
    if (LEVELS.includes(data.level)) { this.level = data.level; this.levelAt = data.levelAt || null; }
    if (data.profiles && typeof data.profiles === 'object') {
      const file = this.stateFile;
      this.stateFile = null; // no write while reading
      this.update({ profiles: data.profiles });
      this.stateFile = file;
      this.profilesAt = data.profilesAt || this.now();
    }
    if (Number.isFinite(data.seq) && data.seq > this.seq) this.seq = data.seq;
    for (const [camera, h] of Object.entries(data.health || {})) {
      const mine = this.healthOf(camera);
      mine.lastContact = h.lastContact || null;
      mine.alerts = { unreachable: Boolean(h.unreachable), battery: Boolean(h.battery) };
      if (h.unreachable) mine.reachable = false;
    }
    log.info('guard', `state read from ${this.stateFile}: level ${this.level || 'unknown'}, ${this.profiles.size} profile(s)`);
  }

  save() {
    if (!this.stateFile) return;
    const health = {};
    for (const [camera, h] of this.health) {
      health[camera] = { lastContact: h.lastContact, unreachable: h.alerts.unreachable, battery: h.alerts.battery };
    }
    const data = {
      version: 1, level: this.level, levelAt: this.levelAt, profilesAt: this.profilesAt, seq: this.seq,
      profiles: Object.fromEntries(this.profiles), health,
    };
    const tmp = `${this.stateFile}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
      fs.renameSync(tmp, this.stateFile);
    } catch (err) {
      if (!this.saveWarned) log.warn('guard', `cannot write ${this.stateFile} (${err.message}): profiles kept in memory only`);
      this.saveWarned = true;
    }
  }

  start() {
    if (!this.neolink) return;
    this.later(() => this.checkAll(), this.opts.firstCheckMs);
    const every = setInterval(() => this.checkAll(), this.opts.healthEveryMs);
    every.unref();
    this.timers.add(every);
  }

  stop() {
    for (const t of this.timers) { clearTimeout(t); clearInterval(t); }
    this.timers.clear();
  }

  later(fn, ms) {
    const t = setTimeout(() => { this.timers.delete(t); fn(); }, ms);
    t.unref();
    this.timers.add(t);
  }

  // --- notifications ---------------------------------------------------------

  notify(fields) {
    this.seq += 1;
    const n = { seq: this.seq, time: this.now(), ...fields };
    this.notifications.push(n);
    this.save();
    if (this.notifications.length > this.opts.backlog) this.notifications.shift();
    log.info(`Camera ${n.camera}`, `notification ${n.kind}: ${n.text}`);
    this.emit('notification', n);
    return n;
  }

  since(after) {
    return this.notifications.filter((n) => n.seq > after);
  }

  // Detections notify when the camera's profile says so at the current level.
  // No profile: notify unless the alarm is known to be disarmed. Level unknown
  // (bridge just restarted, no app connected yet): notify, missing one is worse.
  wantsNotify(camera) {
    const p = this.profiles.get(camera);
    const asked = p ? resolve(p.notify, this.level) : null;
    if (asked !== null) return asked;
    return this.level !== 'disarmed';
  }

  // A photo (or a clip without a photo before it) from the library.
  onEvent(phase, event, isNew) {
    const h = this.healthOf(event.camera);
    h.lastContact = Math.max(h.lastContact || 0, event.time);
    if (h.reachable === false) this.markReachable(event.camera, h);
    if (phase === 'photo') this.retryPending(event.camera); // awake now: a cheap moment to switch it
    if (!(phase === 'photo' || (phase === 'clip' && isNew))) return;
    if (!this.wantsNotify(event.camera)) return;
    this.notify({ kind: 'motion', camera: event.camera, title: event.camera, text: `Mouvement détecté à ${clock(event.time)}`, event });
  }

  // The "test" buttons: each notification the app can receive, marked as a
  // test. `kind`: motion (with the camera's latest event, as a detection),
  // battery, unreachable. Changes nothing in the camera's health.
  test(camera, kind = 'motion') {
    const info = this.library.camera(camera);
    if (!info) return null;
    const h = this.health.get(camera) || {};
    if (kind === 'battery') {
      const pct = Number.isFinite(h.battery) ? h.battery : this.opts.lowBattery;
      return this.notify({ kind: 'battery', test: true, camera, title: 'Batterie faible (test)', text: `${camera} : batterie à ${pct} %.`, battery: pct });
    }
    if (kind === 'unreachable') {
      const since = h.lastContact ? ` Dernier contact : ${dayClock(h.lastContact)}.` : '';
      return this.notify({ kind: 'unreachable', test: true, camera, title: 'Caméra injoignable (test)', text: `${camera} ne répond plus.${since}`, lastContact: h.lastContact || null });
    }
    const event = info.latest || null;
    return this.notify({
      kind: 'test', test: true, camera, title: `${camera} (test)`,
      text: event ? 'Test de détection, avec le dernier clip' : 'Test de détection (aucun clip pour l’instant)',
      event,
    });
  }

  // --- profiles and level ----------------------------------------------------

  // `body`: { level?, profiles?, set? }, each { <camera>: { notify, pir, privacy } }.
  // `profiles` replaces all the previous ones, `set` only the cameras it names
  // (the web page and the app edit one camera at a time). Returns an error
  // message or null.
  update(body) {
    let level = this.level;
    if (body.level !== undefined) {
      if (!LEVELS.includes(body.level)) return `level: ${LEVELS.join('|')}`;
      level = body.level;
    }
    let profiles = null;
    for (const field of ['profiles', 'set']) {
      if (body[field] === undefined) continue;
      if (!body[field] || typeof body[field] !== 'object') return `${field}: { camera: { notify, pir, privacy } }`;
      if (!profiles) profiles = field === 'set' ? new Map(this.profiles) : new Map();
      for (const [camera, p] of Object.entries(body[field])) {
        const out = {};
        for (const key of SETTINGS) {
          if (p == null || p[key] === undefined || p[key] === null) continue;
          const s = parseSetting(p[key]);
          if (s === undefined) return `${camera}.${key}: "always", "never" or { disarmed, night, armed } booleans`;
          out[key] = s;
        }
        profiles.set(camera, out);
      }
    }
    const levelChanged = level !== this.level;
    if (levelChanged) {
      log.info('guard', `alarm level ${this.level || 'unknown'} -> ${level}`);
      this.level = level;
      this.levelAt = this.now();
    }
    const changed = levelChanged || (profiles && JSON.stringify([...profiles]) !== JSON.stringify([...this.profiles]));
    if (profiles) {
      this.profiles = profiles;
      this.profilesAt = this.now();
    }
    this.applyAll();
    if (changed) { this.save(); this.emit('changed'); }
    return null;
  }

  // What each camera should hold now: { pir, privacy }, null = not managed.
  desired(camera) {
    const p = this.profiles.get(camera) || {};
    const privacySupported = (this.health.get(camera) || {}).features;
    let privacy = resolve(p.privacy, this.level);
    if (privacy !== null && privacySupported && privacySupported.privacy === false) privacy = null;
    return { pir: resolve(p.pir, this.level), privacy };
  }

  // Switches every camera whose switches differ from what it should hold. A
  // camera already in that state is not woken: the app sends its profiles on
  // every reconnection.
  applyAll() {
    if (!this.neolink) return;
    this.generation += 1;
    for (const c of this.library.cameras()) this.enqueue(c.id, this.generation);
  }

  enqueue(camera, generation) {
    this.queue = this.queue.then(() => this.apply(camera, generation)).catch(() => {});
    return this.queue;
  }

  needsWork(camera) {
    const want = this.desired(camera);
    const have = this.applied.get(camera) || {};
    return (want.pir !== null && have.pir !== want.pir) || (want.privacy !== null && have.privacy !== want.privacy);
  }

  async apply(camera, generation) {
    if (generation !== this.generation || !this.needsWork(camera)) return;
    const want = this.desired(camera);
    const have = { ...(this.applied.get(camera) || {}) };
    try {
      // privacy mode blacks the camera out: leave it before touching the PIR,
      // enter it after
      if (want.privacy === false && have.privacy !== false) have.privacy = await this.switchPrivacy(camera, false);
      if (want.pir !== null && have.pir !== want.pir) {
        have.pir = (await this.neolink.setPir(camera, want.pir)).enabled;
        this.emit('pir', camera, { enabled: have.pir });
      }
      if (want.privacy === true && have.privacy !== true) have.privacy = await this.switchPrivacy(camera, true);
      this.applied.set(camera, { ...have, at: this.now(), error: null });
      log.info('guard', `${camera}: ${this.level} profile applied (PIR ${fmt(have.pir)}, privacy ${fmt(have.privacy)})`);
    } catch (err) {
      this.applied.set(camera, { ...have, at: this.now(), error: err.message });
      log.warn('guard', `${camera}: could not apply the ${this.level} profile: ${err.message}, retry in ${Math.round(this.opts.retryMs / 60000)} min`);
      this.later(() => this.enqueue(camera, this.generation), this.opts.retryMs);
    }
  }

  async switchPrivacy(camera, on) {
    try {
      return (await this.neolink.setPrivacy(camera, on)).on;
    } catch (err) {
      if (err.status === 404 && !/unknown camera/i.test(err.message)) {
        const h = this.healthOf(camera);
        h.features = { ...(h.features || {}), privacy: false };
        log.info('guard', `${camera}: no privacy mode on this camera, left out of its profile`);
        return null;
      }
      throw err;
    }
  }

  // A PIR read or switched by hand (web page, live view): what the camera holds
  // now. A hand switch stays until the next change of level or profile.
  notePir(camera, enabled) {
    this.applied.set(camera, { ...(this.applied.get(camera) || {}), pir: enabled });
  }

  retryPending(camera) {
    if (this.neolink && this.needsWork(camera)) this.enqueue(camera, this.generation);
  }

  // --- health ------------------------------------------------------------------

  healthOf(camera) {
    if (!this.health.has(camera)) {
      this.health.set(camera, {
        reachable: null, lastContact: null, checkedAt: null, error: null,
        battery: null, charging: null, features: null, alerts: { unreachable: false, battery: false },
      });
    }
    return this.health.get(camera);
  }

  // One pass over every camera, one at a time (each wake costs its battery a
  // little, and neolink a stream). A camera that fails is tried once more a few
  // minutes later before it counts as unreachable.
  checkAll() {
    if (!this.neolink) return Promise.resolve();
    if (this.checking) return this.checking;
    this.checking = (async () => {
      for (const c of this.library.cameras()) await this.check(c.id, { confirm: true });
    })().finally(() => { this.checking = null; });
    return this.checking;
  }

  async check(camera, { confirm = false } = {}) {
    const h = this.healthOf(camera);
    let result;
    try {
      result = await this.neolink.health(camera);
    } catch (err) {
      h.checkedAt = this.now();
      h.error = err.message;
      if (err.status === 404) {
        // not in neolink's config: nothing to wake, nothing to say about it
        log.warn('guard', `${camera}: no health check, ${err.message}`);
        return h;
      }
      if (confirm) {
        log.warn('guard', `${camera}: no answer (${err.message}), trying again in ${Math.round(this.opts.recheckMs / 60000)} min`);
        this.later(() => this.check(camera), this.opts.recheckMs);
        return h;
      }
      h.reachable = false;
      log.warn('guard', `${camera}: unreachable (${err.message})`);
      if (!h.alerts.unreachable) {
        h.alerts.unreachable = true;
        const since = h.lastContact ? ` Dernier contact : ${dayClock(h.lastContact)}.` : '';
        this.notify({ kind: 'unreachable', camera, title: 'Caméra injoignable', text: `${camera} ne répond plus.${since}`, lastContact: h.lastContact });
      }
      return h;
    }
    h.checkedAt = this.now();
    h.lastContact = h.checkedAt;
    h.error = null;
    h.features = result.features || h.features;
    h.battery = result.battery;
    h.charging = result.charging;
    if (h.reachable === false || h.alerts.unreachable) this.markReachable(camera, h);
    h.reachable = true;
    this.checkBattery(camera, h);
    log.info('guard', `${camera}: awake, battery ${h.battery === null ? 'none' : `${h.battery} %`}${h.charging ? ' (charging)' : ''}`);
    this.retryPending(camera); // awake: finish a switch that failed before
    return h;
  }

  markReachable(camera, h) {
    h.reachable = true;
    if (h.alerts.unreachable) {
      h.alerts.unreachable = false;
      this.notify({ kind: 'reachable', camera, title: 'Caméra de nouveau joignable', text: `${camera} répond de nouveau.` });
    }
  }

  checkBattery(camera, h) {
    if (h.battery === null) return;
    const low = this.opts.lowBattery;
    if (!h.alerts.battery && h.battery <= low && !h.charging) {
      h.alerts.battery = true;
      this.notify({ kind: 'battery', camera, title: 'Batterie faible', text: `${camera} : batterie à ${h.battery} %.`, battery: h.battery });
    } else if (h.alerts.battery && (h.battery >= low + this.opts.batteryHysteresis)) {
      h.alerts.battery = false; // recharged: the next drop alerts again
    }
  }

  // --- state for the API -------------------------------------------------------

  cameraState(camera) {
    const h = this.health.get(camera) || null;
    const a = this.applied.get(camera) || null;
    return {
      health: h ? { reachable: h.reachable, lastContact: h.lastContact, checkedAt: h.checkedAt, error: h.error, battery: h.battery, charging: h.charging } : null,
      features: h && h.features ? { pir: h.features.pir ?? null, privacy: h.features.privacy ?? null, battery: h.features.battery ?? null } : null,
      profile: this.profiles.get(camera) || null,
      applied: a,
    };
  }

  state() {
    const cameras = {};
    for (const c of this.library.cameras()) cameras[c.id] = this.cameraState(c.id);
    return {
      level: this.level, levelAt: this.levelAt, profilesAt: this.profilesAt, lowBattery: this.opts.lowBattery,
      healthEveryHours: this.opts.healthEveryMs / HOUR, lastNotification: this.seq, cameras,
    };
  }
}

const ZONE = process.env.TZ || 'Europe/Paris';
const clock = (t) => new Date(t).toLocaleTimeString('fr-FR', { timeZone: ZONE, hour: '2-digit', minute: '2-digit' });
const dayClock = (t) => `${new Date(t).toLocaleDateString('fr-FR', { timeZone: ZONE, day: 'numeric', month: 'long' })} à ${clock(t)}`;
const fmt = (v) => (v === true ? 'on' : v === false ? 'off' : 'unchanged');

module.exports = { Guard, resolve, parseSetting, LEVELS };
