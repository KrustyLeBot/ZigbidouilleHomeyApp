'use strict';

const { ZigBeeDriver } = require('homey-zigbeedriver');

// ShutterDock — our own ESP32-H2 dock pressing the buttons of two shutter
// remotes (firmware in devices/ShutterDock). One node, two Homey devices: the
// root device is shutter 1, the `shutter2` sub-device is shutter 2.
class ShutterDockDriver extends ZigBeeDriver {}

module.exports = ShutterDockDriver;
