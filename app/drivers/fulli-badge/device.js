'use strict';

// A Fulli toll badge: shows the licence plate Fulli has for it, and switches it
// between two vehicles. The website is the truth — the capabilities only ever
// hold what was last read from it, never what was asked for.

const Homey = require('homey');
const errlog = require('../../lib/errlog');
const { normalizePlate } = require('../../lib/fulli-client');
const { getClient, describe } = require('../../lib/fulli-account');

const HOUR = 60 * 60 * 1000;
const DEFAULT_POLL_HOURS = 24;
const VEHICLES = ['motorbike', 'car'];
const PLATE_PATTERN = /^[A-Z0-9]{4,14}$/;

class FulliBadgeDevice extends Homey.Device {
  async onInit() {
    this.registerCapabilityListener('fulli_vehicle', (vehicle) => this.setVehicle(vehicle));
    this.poll();
    this.startPolling();
  }

  startPolling() {
    if (this.pollTimer) this.homey.clearInterval(this.pollTimer);
    const hours = Number(this.getSetting('poll_interval')) || DEFAULT_POLL_HOURS;
    this.pollTimer = this.homey.setInterval(() => this.poll(), hours * HOUR);
  }

  async onSettings({ newSettings }) {
    for (const vehicle of VEHICLES) {
      const plate = normalizePlate(newSettings[`plate_${vehicle}`]);
      if (plate && !PLATE_PATTERN.test(plate)) throw new Error(this.homey.__('fulli.errors.INVALID_PLATE'));
    }
    // getSetting() returns the new values only once this method has returned.
    this.homey.setTimeout(() => {
      this.startPolling();
      this.poll();
    }, 100);
  }

  client() {
    const api = getClient(this.homey);
    if (!api) throw new Error(this.homey.__('fulli.not_configured'));
    return api;
  }

  // The picker and the flow action both land here. Throwing is what makes the
  // picker go back and the flow card fail, so a failed change is never silent.
  async setVehicle(vehicle) {
    const plate = normalizePlate(this.getSetting(`plate_${vehicle}`));
    if (!plate) throw new Error(this.homey.__('fulli.errors.MISSING_PLATE'));
    try {
      const badge = await this.client().setPlate(this.getData().id, plate);
      await this.applyPlate(badge.plate);
      await this.unsetWarning();
    } catch (err) {
      errlog.add(`${this.getName()}: switch to ${vehicle}`, err);
      throw new Error(describe(this.homey, err));
    }
  }

  async poll() {
    try {
      const badge = await this.client().getBadge(this.getData().id);
      await this.applyPlate(badge.plate);
      await this.unsetWarning();
    } catch (err) {
      errlog.add(`${this.getName()}: read the plate`, err);
      await this.setWarning(describe(this.homey, err)).catch(this.error);
    }
  }

  async applyPlate(plate) {
    const previous = this.getCapabilityValue('fulli_plate');
    const vehicle = VEHICLES.find((id) => normalizePlate(this.getSetting(`plate_${id}`)) === plate) || null;
    await this.setCapabilityValue('fulli_plate', plate);
    await this.setCapabilityValue('fulli_vehicle', vehicle);
    if (!previous || previous === plate) return;

    errlog.info(`${this.getName()}: plate changed`, vehicle || 'unknown vehicle');
    await this.homey.flow.getDeviceTriggerCard('fulli_plate_changed')
      .trigger(this, { plate, vehicle: vehicle ? this.homey.__(`fulli.vehicles.${vehicle}`) : '' })
      .catch(this.error);
  }

  async onDeleted() {
    if (this.pollTimer) this.homey.clearInterval(this.pollTimer);
  }
}

module.exports = FulliBadgeDevice;
