'use strict';

const { CLUSTER } = require('zigbee-clusters');
const ZigbidouilleDevice = require('../../lib/zigbee-device');

// Up and Down are stateless buttons, not `windowcoverings_state`: the remotes
// give no feedback, so a state would be invented. It would also get in the way
// of stopping a shutter, which is a second press of the same button.
class ShutterDockDevice extends ZigbidouilleDevice {
  async onNodeInit({ zclNode }) {
    await super.onNodeInit({ zclNode });
    this.registerCapabilityListener('shutter_up', () => this.raise());
    this.registerCapabilityListener('shutter_down', () => this.lower());
  }

  raise() {
    return this.press('upOpen');
  }

  lower() {
    return this.press('downClose');
  }

  // Never retried: if only the answer got lost, the shutter is already moving
  // and a second press would stop it.
  async press(command) {
    const endpoint = this.getData().subDeviceId === 'shutter2' ? 2 : 1;
    try {
      await this.zclNode.endpoints[endpoint].clusters[CLUSTER.WINDOW_COVERING.NAME][command]();
      this.debugNote('press', command);
    } catch (err) {
      this.recordError(`${this.getName()}: ${command}`, err);
      throw err;
    }
  }
}

module.exports = ShutterDockDevice;
