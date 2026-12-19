'use strict';

// A Reolink battery/solar camera, seen through reolink-bridge. The camera
// uploads a photo and then a clip by FTP when its PIR fires; the bridge turns
// the files into events and this device turns the events into:
//   - the "Motion detected" flow trigger, carrying the PHOTO as an image token
//     (Homey's own "send a push notification with an image" card takes it, so
//     notifications stay entirely in the user's flows);
//   - alarm_motion, on for a short while;
//   - the tile's camera image: the latest photo.
//   - two views on the camera tile: "Live" (the RTSP stream the bridge's neolink
//     republishes; opening it wakes a sleeping camera) and "Last clip".
// Only the live view talks to the camera, and only when someone opens it.

const Homey = require('homey');
const errlog = require('../../lib/errlog');
const bridge = require('../../lib/reolink-bridge');

// alarm_motion is a pulse: the camera only reports "something moved", never
// "it stopped", so it falls back on its own.
const MOTION_HOLD_MS = 30000;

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
    await this.setupVideos().catch((err) => errlog.add(`${this.getName()}: videos`, err));
  }

  // The camera as the bridge describes it right now (latest event, live URL).
  async fetchCamera() {
    const { cameras } = await bridge.request(this.homey, '/api/cameras');
    return cameras.find((c) => c.id === this.cameraId) || null;
  }

  // Both views are asked for their address each time they are opened: the last
  // clip changes, and the login can change in the app settings.
  async setupVideos() {
    // disableWebRTCProxy: without it Homey seemed to list every view twice, a
    // plain one and a proxied one that did not play (to confirm on the app).
    const live = await this.homey.videos.createVideoRTSP({ disableWebRTCProxy: true });
    live.registerVideoUrlListener(async () => {
      const camera = await this.fetchCamera();
      if (!camera || !camera.rtsp) throw new Error(this.homey.__('reolink.no_live'));
      return { url: bridge.authUrl(this.homey, camera.rtsp) };
    });
    await this.setCameraVideo('live', this.homey.__('reolink.live'), live);

    // An MP4 over HTTP, not a stream: whether Homey's player accepts it is
    // untested, the bridge's web page is the fallback to watch a clip.
    const clip = await this.homey.videos.createVideoRTSP({ disableWebRTCProxy: true });
    clip.registerVideoUrlListener(async () => {
      const camera = await this.fetchCamera();
      if (!camera || !camera.latest || !camera.latest.video) throw new Error(this.homey.__('reolink.no_clip'));
      return { url: bridge.authUrl(this.homey, camera.latest.video) };
    });
    await this.setCameraVideo('clip', this.homey.__('reolink.last_clip'), clip);
  }

  async onBridge(message) {
    if (message.type === 'bridge') {
      if (message.connected) await this.setAvailable().catch(() => {});
      else await this.setUnavailable(this.homey.__('reolink.bridge_unreachable')).catch(() => {});
      return;
    }
    if (!this.getAvailable()) await this.setAvailable().catch(() => {});

    if (message.type === 'camera') {
      // What the bridge already holds: show its latest photo, fire nothing.
      if (message.camera.latest && message.camera.latest.photo) await this.showPhoto(message.camera.latest);
      return;
    }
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

  async showPhoto(event) {
    const image = await this.makeImage(event);
    await this.setPoster(image);
  }

  // The latest photo is the background of both views until their video plays.
  async setPoster(image) {
    await this.setCameraImage('live', this.homey.__('reolink.live'), image);
    await this.setCameraImage('clip', this.homey.__('reolink.last_clip'), image);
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
      const image = await this.makeImage(event);
      tokens.image = image;
      await this.setPoster(image).catch(() => {});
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
