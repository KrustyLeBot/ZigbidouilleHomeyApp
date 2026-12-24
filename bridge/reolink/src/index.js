'use strict';

// reolink-bridge: the local home of what Reolink cameras upload by FTP.
//
//   cameras --FTP--> <CAMERAS_DIR>/<camera>/<date>/*.jpg|*.mp4
//                         |
//                   [library: pairs photo + clip, announces new ones]
//                         |
//             web page (timeline)  +  API / websocket for Homey and apps
//
// Live view: neolink (a sibling container, NEOLINK_URL) speaks the cameras'
// protocol; the bridge relays its stream behind its own login (src/neolink.js).
//
// The FTP server is a separate container (docker-compose.yml): this one only
// reads the folders, so it can run read-only and with the folders mounted :ro.

const fs = require('fs');
const path = require('path');
const log = require('./log');
const { Library } = require('./library');
const { Htpasswd } = require('./htpasswd');
const { startApi } = require('./api');
const { Neolink } = require('./neolink');
const { Guard } = require('./guard');
const { version } = require('../package.json');

const config = {
  httpPort: Number(process.env.HTTP_PORT) || 8686,
  camerasDir: process.env.CAMERAS_DIR || '/cameras',
  htpasswdFile: process.env.HTPASSWD_FILE || '/auth/htpasswd',
  neolinkUrl: (process.env.NEOLINK_URL || '').trim().replace(/\/+$/, '') || null,
  // The one login: the web page, the API (Homey, mobile app) and neolink's
  // admin account all use it. auth/htpasswd can add more users to the bridge.
  username: (process.env.BRIDGE_USERNAME || '').trim() || null,
  password: process.env.BRIDGE_PASSWORD || null,
};

async function main() {
  const htpasswd = new Htpasswd(config.htpasswdFile, { user: config.username, password: config.password });
  if (!htpasswd.hasUsers()) {
    log.error('bridge', `no login: set BRIDGE_USERNAME / BRIDGE_PASSWORD (or users in ${config.htpasswdFile}), every request is refused until then`);
  }
  const library = new Library({ root: config.camerasDir });
  library.start();
  const neolink = config.neolinkUrl
    ? new Neolink({ url: config.neolinkUrl, username: config.username, password: config.password })
    : null;
  if (neolink && !(config.username && config.password)) {
    log.warn('bridge', 'BRIDGE_USERNAME / BRIDGE_PASSWORD not set: neolink\'s web API stays open to the LAN');
  }
  if (neolink) {
    // neolink's cameras are cameras of the bridge too, even with no FTP folder
    // (live only): kept fresh without waiting for a page to ask
    neolink.onCameras = (names) => library.setKnown(names);
    neolink.status().catch(() => {}); // early sign-in, creates neolink's admin if needed
    setInterval(() => neolink.status().catch(() => {}), 5 * 60 * 1000).unref();
  }
  // health checks, alarm profiles and the alarm app's notifications
  // a writable folder for the profiles and the alarm level; absent (read-only container): memory only
  const stateDir = path.dirname(process.env.STATE_FILE || '/data/guard.json');
  const stateFile = fs.existsSync(stateDir) ? (process.env.STATE_FILE || '/data/guard.json') : null;
  if (!stateFile) log.warn('bridge', `${stateDir} is not mounted: the alarm profiles are kept in memory only (the app restores them)`);
  const guard = new Guard({ library, neolink, stateFile, lowBattery: Number(process.env.LOW_BATTERY) || 20 });
  guard.start();
  const api = await startApi({ port: config.httpPort, htpasswd, library, version, neolink, guard });

  log.info('bridge', `reolink-bridge ${version} up, reading ${path.resolve(config.camerasDir)}`);

  const stop = async (signal) => {
    log.info('bridge', `${signal}, stopping`);
    library.stop();
    guard.stop();
    await Promise.race([api.close(), new Promise((r) => setTimeout(r, 3000))]);
    process.exit(0);
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

if (require.main === module) {
  main().catch((err) => {
    log.error('bridge', `fatal: ${err.stack || err.message}`);
    process.exit(1);
  });
}

module.exports = { main };
