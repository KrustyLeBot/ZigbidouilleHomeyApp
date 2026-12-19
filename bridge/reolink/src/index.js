'use strict';

// reolink-bridge: the local home of what Reolink cameras upload by FTP.
//
//   cameras --FTP--> <CAMERAS_DIR>/<camera>/<date>/*.jpg|*.mp4
//                         |
//                   [library: pairs photo + clip, announces new ones]
//                         |
//             web page (timeline)  +  API / websocket for Homey
//
// The FTP server is a separate container (docker-compose.yml): this one only
// reads the folders, so it can run read-only and with the folders mounted :ro.

const path = require('path');
const log = require('./log');
const { Library } = require('./library');
const { Htpasswd } = require('./htpasswd');
const { startApi } = require('./api');
const { version } = require('../package.json');

const config = {
  httpPort: Number(process.env.HTTP_PORT) || 8686,
  camerasDir: process.env.CAMERAS_DIR || '/cameras',
  htpasswdFile: process.env.HTPASSWD_FILE || '/auth/htpasswd',
  // Where a camera's live stream is, so Homey can offer it ({camera} = the folder name).
  rtspTemplate: (process.env.RTSP_URL_TEMPLATE || '').trim() || null,
  neolinkUrl: (process.env.NEOLINK_URL || '').trim().replace(/\/+$/, '') || null,
};

async function main() {
  const htpasswd = new Htpasswd(config.htpasswdFile);
  if (!htpasswd.hasUsers()) {
    log.error('bridge', `no user in ${config.htpasswdFile}: every request will be refused until one is added`);
  }
  const library = new Library({ root: config.camerasDir });
  library.start();
  const api = await startApi({ port: config.httpPort, htpasswd, library, version, rtspTemplate: config.rtspTemplate, neolinkUrl: config.neolinkUrl });

  log.info('bridge', `reolink-bridge ${version} up, reading ${path.resolve(config.camerasDir)}`);

  const stop = async (signal) => {
    log.info('bridge', `${signal}, stopping`);
    library.stop();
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
