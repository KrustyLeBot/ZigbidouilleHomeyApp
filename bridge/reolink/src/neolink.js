'use strict';

// The bridge's link to neolink (borexola/neolink.net), the sibling container
// that speaks the cameras' own protocol (Baichuan over UDP for battery
// cameras: it wakes a sleeping camera when a viewer opens its stream).
//
// The bridge uses two things from it, and keeps both behind its own login:
//   - the live stream, as fragmented MP4 over a websocket (one JSON "init"
//     message with the MIME type, then the init segment, then one fragment per
//     frame or GOP), relayed to the browser and to the mobile app;
//   - the cameras' state (online, asleep, battery), merged into /api/cameras.
//
// neolink's web API is open until an admin account exists, and the first
// visitor may create it. The bridge creates that admin itself on first contact
// (from the LAN, which neolink requires), with the bridge's own login, and
// then signs in with it, so the API is never left open.

const { WebSocket } = require('ws');
const log = require('./log');

const REQUEST_TIMEOUT = 8000;
const STATUS_TTL = 15000;
// A sleeping battery camera needs a few seconds to wake up and log in.
const WAKE_TIMEOUT = 25000;
const WAKE_RETRY = 1000;

// How a camera's light is switched, as neolink's own Home Assistant bridge does
// it: a floodlight, or a spotlight without a white-LED HTTP API (the Solar
// Floodlight Cam reports spotlight=true, whiteLed=false), goes through the LED
// state's lightState over the camera protocol; a white LED through its HTTP API.
function lightOf(f) {
  if (f.whiteLed) return 'whiteled';
  if (f.floodlight || f.spotlight) return 'floodlight';
  return null;
}

// The PIR settings come back as the camera's XML turned into JSON: the switch
// is an "enable" field (1/0), at the top or one level down.
function findEnable(data) {
  if (!data || typeof data !== 'object') return null;
  if ('enable' in data) return Number(data.enable) === 1 || data.enable === true;
  for (const value of Object.values(data)) {
    if (value && typeof value === 'object' && 'enable' in value) return Number(value.enable) === 1 || value.enable === true;
  }
  return null;
}

// A field anywhere in neolink's XML-turned-JSON (BatteryInfo may be wrapped in a BatteryList).
function findKey(data, key, depth = 0) {
  if (!data || typeof data !== 'object' || depth > 4) return undefined;
  if (key in data) return data[key];
  for (const value of Object.values(data)) {
    const found = findKey(value, key, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

class Neolink {
  constructor({ url, username, password, fetchImpl = fetch }) {
    this.url = url.replace(/\/+$/, '');
    this.username = username || null;
    this.password = password || null;
    this.fetch = fetchImpl;
    this.token = null;
    this.statusCache = null; // { at, cameras: Map }
    this.statusRefresh = null; // the request in flight, shared by concurrent callers
    this.onCameras = null; // (names) => void, after every successful camera listing
  }

  async call(method, path, body, withToken = true) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (withToken && this.token) headers.Authorization = `Bearer ${this.token}`;
    const res = await this.fetch(`${this.url}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    });
    let data = null;
    try {
      data = await res.json();
    } catch (err) {
      // not JSON: the status says enough
    }
    return { status: res.status, data };
  }

  // A valid session token, or null when no account is configured (neolink
  // then has to be left open, LAN-only). Creates the admin on a fresh neolink.
  async session(force = false) {
    if (!this.username) return null;
    if (this.token && !force) return this.token;
    this.token = null;
    const { data: status } = await this.call('GET', '/api/auth/status', undefined, false);
    if (status && status.setupRequired) {
      const setup = await this.call('POST', '/api/auth/setup', { username: this.username, password: this.password }, false);
      if (setup.status >= 300 && setup.status !== 409) {
        throw new Error(`neolink refused to create its admin account: ${(setup.data && setup.data.error) || setup.status}`);
      }
      log.info('neolink', `admin account "${this.username}" created: neolink's web API now needs a login`);
    }
    const login = await this.call('POST', '/api/auth/login', { username: this.username, password: this.password }, false);
    if (login.status !== 200 || !login.data || !login.data.token) {
      throw new Error(`neolink login failed: ${(login.data && login.data.error) || login.status} (BRIDGE_USERNAME / BRIDGE_PASSWORD)`);
    }
    this.token = login.data.token;
    return this.token;
  }

  // GET with the session, signing in again once if the token expired.
  async get(path) {
    await this.session();
    let res = await this.call('GET', path);
    if (res.status === 401 && this.username) {
      await this.session(true);
      res = await this.call('GET', path);
    }
    if (res.status !== 200) throw new Error(`neolink ${path}: HTTP ${res.status}`);
    return res.data;
  }

  // Any call with the session, signing in again once if the token expired.
  // Resolves to { status, data }: neolink's own errors come back as data.error.
  async request(method, path, body) {
    await this.session();
    let res = await this.call(method, path, body);
    if (res.status === 401 && this.username) {
      await this.session(true);
      res = await this.call(method, path, body);
    }
    return res;
  }

  // What can be done on a camera from its live view: pan/tilt (with presets,
  // patrols and the guard position, the place it returns to by itself), its
  // light, two-way talk. Asked when a live view starts (the camera is awake
  // then); a feature neolink cannot read is left out (false / empty), never an
  // error. A light reads { on } (null when its state is unknown).
  async controls(camera) {
    const base = `/api/cameras/${encodeURIComponent(camera)}`;
    const caps = await this.request('GET', `${base}/capabilities`);
    if (caps.status !== 200 || !caps.data) throw new Error(`neolink capabilities: ${(caps.data && caps.data.error) || `HTTP ${caps.status}`}`);
    if (caps.data.online === false) return { online: false, ptz: false, light: null, talk: false, doorbell: false, presets: [], patrols: [], guard: null };
    const f = caps.data.features || {};
    const lightKind = lightOf(f);
    const quiet = (promise) => promise.then((r) => (r.status === 200 ? r.data : null), () => null);
    const [presets, extras, light] = await Promise.all([
      f.ptz ? quiet(this.request('GET', `${base}/ptzpreset`)) : null,
      f.ptz ? quiet(this.request('GET', `${base}/extras`)) : null,
      lightKind === 'floodlight' ? quiet(this.request('GET', `${base}/led`))
        : lightKind === 'whiteled' ? quiet(this.request('GET', `${base}/whiteled`)) : null,
    ]);
    let lightOn = null;
    if (light && lightKind === 'floodlight' && typeof light.lightState === 'string') lightOn = light.lightState === 'open';
    if (light && lightKind === 'whiteled' && typeof light.on === 'boolean') lightOn = light.on;
    return {
      online: true,
      ptz: Boolean(f.ptz),
      light: lightKind ? { on: lightOn } : null,
      lightKind,
      talk: Boolean(f.talk),
      doorbell: Boolean(f.doorbell),
      presets: ((presets && presets.presets) || []).map((p) => ({ id: p.id, name: p.name })),
      patrols: ((extras && extras.patrols) || []).map((p) => ({ id: p.id, name: p.name })),
      guard: extras && extras.guard ? { enabled: Boolean(extras.guard.enabled), timeout: extras.guard.timeout ?? null } : null,
    };
  }

  // Runs `fn` with the camera awake. A battery camera asleep has no session in
  // neolink (its calls answer 503 "camera offline"): opening its sub stream
  // wakes it. neolink may send the stream's first (JSON) message at once from
  // what it remembers, before the camera is really back, so `fn` is tried again
  // every second until it stops answering 503, with the stream held open so the
  // camera stays up. The stream is closed right after: the camera can sleep.
  async awake(camera, fn) {
    const first = await fn();
    if (first.status !== 503) return first;
    const deadline = Date.now() + WAKE_TIMEOUT;
    let ws = null;
    let closed = null; // the reason, once neolink ends the stream
    try {
      ws = await this.openSocket('/api/stream', { path: `/${camera}/subStream` }, camera, null);
      ws.on('close', (code, reason) => { closed = reason.toString() || 'la caméra ne répond pas'; });
      ws.on('error', (err) => { closed = err.message; });
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, WAKE_RETRY));
        const res = await fn();
        if (res.status !== 503) return res;
        if (closed) throw Object.assign(new Error(closed), { status: 503 });
        if (Date.now() > deadline) throw Object.assign(new Error('la caméra ne s’est pas réveillée à temps'), { status: 503 });
      }
    } finally {
      if (ws) ws.terminate();
    }
  }

  // The PIR (motion sensor) switch, read on the camera itself, never from a
  // cache: { enabled }. `wake` false: only if the camera is awake already.
  async pir(camera, { wake = true } = {}) {
    const path = `/api/cameras/${encodeURIComponent(camera)}/pir`;
    const get = () => this.request('GET', path);
    const res = wake ? await this.awake(camera, get) : await get();
    if (res.status !== 200 || !res.data) {
      const err = new Error((res.data && res.data.error) || `neolink HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const enabled = findEnable(res.data);
    if (enabled === null) throw new Error('neolink gave no PIR state');
    return { enabled };
  }

  // Switches the PIR, then reads it back from the camera: the answer is what
  // the camera holds, not what was asked.
  async setPir(camera, enabled) {
    const path = `/api/cameras/${encodeURIComponent(camera)}/pir`;
    const res = await this.awake(camera, () => this.request('POST', path, { enabled }));
    if (res.status !== 200) {
      const err = new Error((res.data && res.data.error) || `neolink HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return this.pir(camera);
  }

  // Privacy mode (the camera goes dark: no video, no detection): { on }.
  // A camera without it answers 404 (neolink's "not supported").
  async privacy(camera) {
    const path = `/api/cameras/${encodeURIComponent(camera)}/privacy`;
    const res = await this.awake(camera, () => this.request('GET', path));
    if (res.status !== 200 || !res.data || typeof res.data.on !== 'boolean') {
      const err = new Error((res.data && res.data.error) || `neolink HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return { on: res.data.on };
  }

  async setPrivacy(camera, on) {
    const path = `/api/cameras/${encodeURIComponent(camera)}/privacy`;
    const res = await this.awake(camera, () => this.request('POST', path, { on }));
    if (res.status !== 200) {
      const err = new Error((res.data && res.data.error) || `neolink HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return this.privacy(camera);
  }

  // The health check: wakes the camera (if it sleeps) and reads its battery and
  // what it can do. Resolves { battery, charging, features } (battery null: the
  // camera has none); rejects with status 503 when it does not wake, 404 when
  // neolink does not know it.
  async health(camera) {
    const base = `/api/cameras/${encodeURIComponent(camera)}`;
    const res = await this.awake(camera, () => this.request('GET', `${base}/battery`));
    let battery = null;
    let charging = null;
    if (res.status === 200) {
      const pct = findKey(res.data, 'batteryPercent');
      battery = Number.isFinite(Number(pct)) ? Number(pct) : null;
      const charge = findKey(res.data, 'chargeStatus');
      charging = typeof charge === 'string' ? charge === 'charging' : null;
    } else if (res.status === 404 && /unknown camera/i.test((res.data && res.data.error) || '')) {
      const err = new Error(`neolink knows no camera "${camera}"`);
      err.status = 404;
      throw err;
    } else if (res.status !== 404) {
      const err = new Error((res.data && res.data.error) || `neolink HTTP ${res.status}`);
      err.status = res.status === 504 ? 503 : res.status;
      throw err;
    }
    let features = null;
    const caps = await this.request('GET', `${base}/capabilities`).catch(() => null);
    if (caps && caps.status === 200 && caps.data && caps.data.features) {
      const f = caps.data.features;
      features = { pir: Boolean(f.pir), privacy: Boolean(f.privacy), battery: Boolean(f.battery) };
    }
    if (battery === null && features && features.battery) {
      // the live read failed but the camera has one: neolink's last pushed reading
      this.statusCache = null;
      const state = (await this.status()).get(camera);
      if (state && state.battery !== null) { battery = state.battery; charging = state.charging; }
    }
    return { battery, charging, features };
  }

  // One camera command. `kind` and `body` were checked by the caller.
  async command(camera, kind, body) {
    const base = `/api/cameras/${encodeURIComponent(camera)}`;
    switch (kind) {
      case 'ptz': return this.request('POST', `${base}/ptz`, body);
      case 'preset': return this.request('POST', `${base}/ptzpreset`, body);
      case 'patrol': return this.request('POST', `${base}/extras/patrol`, body);
      case 'guard': return this.request('POST', `${base}/extras/guard`, body);
      case 'light': {
        // the floodlight is switched through the LED state; a white LED has its own call
        const caps = await this.request('GET', `${base}/capabilities`);
        const kind = lightOf((caps.data && caps.data.features) || {});
        if (kind === 'floodlight') return this.request('POST', `${base}/led`, { lightState: body.on ? 'open' : 'close' });
        if (kind === 'whiteled') return this.request('POST', `${base}/whiteled`, { on: body.on });
        return { status: 404, data: { error: 'this camera has no light' } };
      }
      default: throw new Error(`unknown command ${kind}`);
    }
  }

  // Camera name -> { online, asleep, battery }, cached a few seconds: every
  // page poll asks for it. A neolink that does not answer gives an empty map,
  // never an error: the clip history must not depend on it.
  // Camera state for the page: never makes a page wait on neolink once a first
  // answer is known. A stale cache is returned at once and refreshed behind.
  async status() {
    const cache = this.statusCache;
    if (cache && Date.now() - cache.at < STATUS_TTL) return cache.cameras;
    if (!this.statusRefresh) this.statusRefresh = this.fetchStatus().finally(() => { this.statusRefresh = null; });
    return cache ? cache.cameras : this.statusRefresh;
  }

  async fetchStatus() {
    const cameras = new Map();
    try {
      const list = await this.get('/api/cameras');
      for (const c of Array.isArray(list) ? list : (list && list.cameras) || []) {
        cameras.set(c.name, {
          online: Boolean(c.online),
          asleep: Boolean(c.asleep),
          battery: c.battery && Number.isFinite(c.battery.percent) ? c.battery.percent : null,
          charging: c.battery ? Boolean(c.battery.charging) : null,
          streams: (c.streams || []).map((s) => s.kind),
        });
      }
      if (this.onCameras) this.onCameras([...cameras.keys()]);
    } catch (err) {
      log.warn('neolink', `camera state unavailable: ${err.message}`);
    }
    this.statusCache = { at: Date.now(), cameras };
    return cameras;
  }

  // Opens neolink's live websocket for one camera. `stream` is "mainStream" or
  // "subStream". `onMessage(data, isBinary)` is attached before the socket
  // opens: neolink may send its first message in the same packet as the
  // handshake, which a listener added after 'open' would miss. Rejects if
  // neolink cannot be reached or refuses (404: no such camera in its config).
  openStream(camera, stream, onMessage) {
    return this.openSocket('/api/stream', { path: `/${camera}/${stream}` }, camera, onMessage);
  }

  // Opens neolink's two-way talk websocket (microphone -> camera speaker). The
  // caller sends {"sampleRate": n} first, then 16-bit LE mono PCM. neolink
  // answers 403 while talk is off in its config ("ui": {"talk": true}).
  openTalk(camera, onMessage) {
    return this.openSocket('/api/talk', { camera }, camera, onMessage);
  }

  async openSocket(path, params, camera, onMessage) {
    const attempt = async (force) => {
      const token = await this.session(force);
      const query = new URLSearchParams(params);
      if (token) query.set('token', token);
      const ws = new WebSocket(`${this.url.replace(/^http/i, 'ws')}${path}?${query}`, { handshakeTimeout: REQUEST_TIMEOUT });
      if (onMessage) ws.on('message', onMessage);
      return new Promise((resolve, reject) => {
        ws.once('open', () => resolve(ws));
        ws.once('unexpected-response', (req, res) => {
          ws.terminate();
          const err = new Error(res.statusCode === 404 ? `neolink knows no camera "${camera}" (its config.json name must match the folder)`
            : res.statusCode === 403 && path === '/api/talk' ? 'two-way talk is off in neolink (config.json: "ui": {"talk": true})'
            : `neolink answered HTTP ${res.statusCode}`);
          err.status = res.statusCode;
          reject(err);
        });
        ws.once('error', reject);
      });
    };
    try {
      return await attempt(false);
    } catch (err) {
      if (err.status === 401 && this.username) return attempt(true);
      throw err;
    }
  }
}

module.exports = { Neolink };
