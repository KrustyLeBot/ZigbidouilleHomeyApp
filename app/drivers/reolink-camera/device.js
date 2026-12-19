'use strict';

// A Reolink battery/solar camera, seen through reolink-bridge. The camera
// uploads a photo and then a clip by FTP when its PIR fires; the bridge turns
// the files into events and this device turns the events into:
//   - the "Motion detected" flow trigger, carrying the PHOTO as an image token
//     (Homey's own "send a push notification with an image" card takes it, so
//     notifications stay entirely in the user's flows);
//   - alarm_motion, on for a short while.
// The live view and the clip history are on the bridge's web page and in the
// mobile app, not on the Homey tile. The one command sent to the camera (through
// the bridge, which wakes it) is the PIR switch of the flow card.

const Homey = require('homey');
const errlog = require('../../lib/errlog');
const bridge = require('../../lib/reolink-bridge');

// alarm_motion is a pulse: the camera only reports "something moved", never
// "it stopped", so it falls back on its own.
const MOTION_HOLD_MS = 30000;
// Switching the PIR wakes a sleeping battery camera first (up to ~25 s on the bridge).
const PIR_TIMEOUT = 45000;

class ReolinkCameraDevice extends Homey.Device {
  async onInit() {
    this.cameraId = this.getData().id;
    this.motionTimer = null;
    this.lastEventId = null;

    if (!this.hasCapability('alarm_motion')) await this.addCapability('alarm_motion');
    await this.setCapabilityValue('alarm_motion', false).catch(() => {});

    this.handler = (message) => this.onBridge(message).catch((err) => errlog.add(`${this.getName()}: bridge message`, err));
    if (!bridge.isConfigured(this.homey)) {
      await this.setUnavailable(this.homey.__('reolink.not_configured')).catch(() => {});
    }
    bridge.subscribe(this.homey, this.cameraId, this.handler);
  }

  async onBridge(message) {
    if (message.type === 'bridge') {
      if (message.connected) await this.setAvailable().catch(() => {});
      else await this.setUnavailable(this.homey.__('reolink.bridge_unreachable')).catch(() => {});
      return;
    }
    if (!this.getAvailable()) await this.setAvailable().catch(() => {});

    if (message.type === 'camera') return; // what the bridge already holds: nothing to fire
    // The bridge announces an event twice: when its photo lands, then when its
    // clip does. Only the photo is a "motion" (it comes first); a clip with no
    // photo before it is a camera set up without images, so it counts instead.
    if (message.type === 'event') {
      const { event, phase } = message;
      const isNew = event.id !== this.lastEventId;
      if (phase === 'photo' || (phase === 'clip' && isNew)) await this.motion(event);
    }
  }

  // A Homey image that pulls its bytes from the bridge when first asked, with
  // the login the bridge needs (an <img> cannot send it, so nothing outside the
  // app could fetch the photo directly).
  async makeImage(event) {
    const image = await this.homey.images.createImage();
    image.setStream(async (stream) => bridge.download(this.homey, event.photo, stream));
    return image;
  }

  async motion(event) {
    this.lastEventId = event.id;
    const when = new Date(event.time).toLocaleTimeString(this.homey.__('reolink.locale'), {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: this.homey.clock.getTimezone(),
    });
    const tokens = {
      camera: this.getName(),
      time: when,
      message: this.homey.__('reolink.motion_message', { camera: this.getName(), time: when }),
    };
    if (event.photo) {
      tokens.image = await this.makeImage(event);
    }

    await this.setCapabilityValue('alarm_motion', true).catch(() => {});
    if (this.motionTimer) clearTimeout(this.motionTimer);
    this.motionTimer = setTimeout(() => {
      this.motionTimer = null;
      this.setCapabilityValue('alarm_motion', false).catch(() => {});
    }, MOTION_HOLD_MS);

    await this.homey.flow.getDeviceTriggerCard('reolink_motion').trigger(this, tokens, {}).catch((err) => {
      errlog.add(`${this.getName()}: trigger reolink_motion`, err);
    });
  }

  // "Motion detection (PIR) on/off" card: the bridge wakes the camera, switches
  // its PIR and reads it back. Rejects (the flow shows the bridge's reason) if
  // the camera did not end up in the asked state.
  async setPir(enabled) {
    const result = await bridge.request(this.homey, `/api/cameras/${encodeURIComponent(this.cameraId)}/pir`, {
      method: 'POST',
      body: { enabled },
      timeout: PIR_TIMEOUT,
    });
    if (!result || result.enabled !== enabled) throw new Error(this.homey.__('reolink.pir_not_applied'));
    return true;
  }

  async onDeleted() {
    this.release();
  }

  async onUninit() {
    this.release();
  }

  release() {
    if (this.motionTimer) clearTimeout(this.motionTimer);
    this.motionTimer = null;
    if (this.handler) bridge.unsubscribe(this.cameraId, this.handler);
    this.handler = null;
  }
}

module.exports = ReolinkCameraDevice;
