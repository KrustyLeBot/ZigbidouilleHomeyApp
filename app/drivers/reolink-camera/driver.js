'use strict';

const Homey = require('homey');
const bridge = require('../../lib/reolink-bridge');

class ReolinkCameraDriver extends Homey.Driver {
  // Pairing is a picker over the cameras the bridge knows: a camera is a folder
  // that has received at least one file by FTP. The bridge address and login
  // are set once in the app settings (Settings -> Reolink), same pattern as
  // Petlibro and Somfy.
  async onPairListDevices() {
    const { cameras } = await bridge.request(this.homey, '/api/cameras');
    if (!cameras.length) throw new Error(this.homey.__('reolink.no_camera'));
    return cameras.map((c) => ({
      name: c.id,
      data: { id: c.id },
    }));
  }
}

module.exports = ReolinkCameraDriver;
