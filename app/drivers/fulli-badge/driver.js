'use strict';

const Homey = require('homey');
const errlog = require('../../lib/errlog');
const { getClient, describe } = require('../../lib/fulli-account');

class FulliBadgeDriver extends Homey.Driver {
  async onPairListDevices() {
    const api = getClient(this.homey);
    if (!api) throw new Error(this.homey.__('fulli.not_configured'));

    let badges;
    try {
      badges = await api.getBadges();
    } catch (err) {
      errlog.add('Fulli pairing', err);
      throw new Error(describe(this.homey, err));
    }
    return badges.map((badge) => ({
      name: this.homey.__('fulli.badge'),
      data: { id: badge.number },
      // Nothing says which vehicle the current plate belongs to; it is shown in
      // the settings, where the other one has to be typed anyway.
      settings: { plate_motorbike: badge.plate },
    }));
  }
}

module.exports = FulliBadgeDriver;
