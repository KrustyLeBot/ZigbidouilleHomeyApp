// ShutterDock: drives two radio shutter remotes from Zigbee, by pressing their buttons.
// Board: ESP32-H2, one optocoupler per remote button. Wiring and flashing: see README.md.
//
// Arduino IDE, "esp32 by Espressif Systems" 4.0.0 (3.3.12 works too). Tools menu:
//   Board:            ESP32H2 Dev Module
//   USB CDC On Boot:  Enabled
//   Flash Size:       4MB (32Mb)
//   Partition Scheme: Zigbee ZCZR 4MB with spiffs
//   Zigbee Mode:      Zigbee ZCZR (coordinator/router)
#ifndef ZIGBEE_MODE_ZCZR
#error "Select Tools > Zigbee Mode > Zigbee ZCZR (coordinator/router)"
#endif
#include "Zigbee.h"

// Must match the driver in app/app.json: Homey recognises the dock by these two strings only.
constexpr char MANUFACTURER[] = "Zigbidouille";
constexpr char MODEL[] = "ShutterDock";

// One output per remote button. If a shutter moves the wrong way, swap its two wires, not these.
// Avoided on the ESP32-H2: strapping pins (2, 3, 8, 9, 25), JTAG (2 to 5), UART0 (23, 24: the boot
// log would press a button) and USB (26, 27).
constexpr uint8_t SHUTTER1_UP = 10;
constexpr uint8_t SHUTTER1_DOWN = 11;
constexpr uint8_t SHUTTER2_UP = 12;
constexpr uint8_t SHUTTER2_DOWN = 22;
constexpr uint8_t PINS[] = {SHUTTER1_UP, SHUTTER1_DOWN, SHUTTER2_UP, SHUTTER2_DOWN};

constexpr uint32_t PRESS_MS = 400;  // how long a button is held
constexpr uint32_t GAP_MS = 600;    // pause between two presses: the remotes' radios would collide
constexpr uint32_t RESET_HOLD_MS = 5000;

// Two standard Zigbee window coverings, on endpoints 1 and 2. The remotes give no feedback, so no
// position is ever reported. "Stop" is left unhandled: a remote stops a moving shutter by pressing
// the same button again, but that press would start a shutter that is already still.
ZigbeeWindowCovering shutter1(1);
ZigbeeWindowCovering shutter2(2);

// Pins to press, in order. Filled by the Zigbee task, emptied in loop() one press at a time, so
// Up and Down of a remote are never held together (that is its pairing gesture).
QueueHandle_t presses;

void queuePress(uint8_t pin) {
  xQueueSend(presses, &pin, 0);
}

bool startZigbee() {
  shutter1.onOpen([] { queuePress(SHUTTER1_UP); });
  shutter1.onClose([] { queuePress(SHUTTER1_DOWN); });
  shutter2.onOpen([] { queuePress(SHUTTER2_UP); });
  shutter2.onClose([] { queuePress(SHUTTER2_DOWN); });

  // Core 4 takes the role before the endpoints are set up, core 3 with begin().
#if ESP_ARDUINO_VERSION_MAJOR >= 4
  if (!Zigbee.role(ZIGBEE_ROUTER)) return false;
#endif
  for (ZigbeeWindowCovering *shutter : {&shutter1, &shutter2}) {
    shutter->setManufacturerAndModel(MANUFACTURER, MODEL);
    shutter->setPowerSource(ZB_POWER_SOURCE_MAINS);
    shutter->setCoveringType(ROLLERSHADE_EXTERIOR);
    if (!Zigbee.addEndpoint(shutter)) return false;
  }
#if ESP_ARDUINO_VERSION_MAJOR >= 4
  return Zigbee.begin();
#else
  return Zigbee.begin(ZIGBEE_ROUTER);
#endif
}

// On-board light: blinks until paired, lit while a button is pressed, off otherwise.
void showLight(bool on) {
#ifdef RGB_BUILTIN
  static int shown = -1;
  if (shown == on) return;
  shown = on;
  rgbLedWrite(RGB_BUILTIN, 0, 0, on ? 20 : 0);
#endif
}

// Presses the queued buttons one by one. Returns true while a button is held.
bool runPresses(uint32_t now) {
  static uint8_t pin;
  static bool held = false;
  static uint32_t changedAt = 0;

  if (held && now - changedAt >= PRESS_MS) {
    digitalWrite(pin, LOW);
    held = false;
    changedAt = now;
  } else if (!held && now - changedAt >= GAP_MS && xQueueReceive(presses, &pin, 0) == pdTRUE) {
    digitalWrite(pin, HIGH);
    held = true;
    changedAt = now;
    Serial.printf("Pressing GPIO%u: shutter %d %s\n", pin, pin == SHUTTER1_UP || pin == SHUTTER1_DOWN ? 1 : 2,
                  pin == SHUTTER1_UP || pin == SHUTTER2_UP ? "up" : "down");
  }
  return held;
}

// Returns true while on a network. Repeats the message while unpaired, so it shows even if the
// serial monitor is opened late.
bool checkNetwork(uint32_t now) {
  static bool wasConnected = false;
  static uint32_t toldAt = 0;
  const bool connected = Zigbee.connected();
  if (connected != wasConnected) {
    wasConnected = connected;
    Serial.println(connected ? "Connected to the Zigbee network" : "Zigbee network lost");
  } else if (!connected && now - toldAt >= 5000) {
    toldAt = now;
    Serial.println("Not paired yet: add a ShutterDock in Homey");
  }
  return connected;
}

// BOOT held for 5 s: leave the network and pair again.
void checkBootButton(uint32_t now, bool held) {
  static uint32_t since = 0;
  if (digitalRead(BOOT_PIN) == HIGH) {
    since = 0;
  } else if (!since) {
    since = now;
  } else if (now - since >= RESET_HOLD_MS && !held) {
    Serial.println("Leaving the network, restarting");
    Zigbee.factoryReset();
  }
}

void setup() {
  // First thing: no button may be held while the network comes up.
  for (uint8_t pin : PINS) {
    digitalWrite(pin, LOW);
    pinMode(pin, OUTPUT);
    digitalWrite(pin, LOW);
  }
  pinMode(BOOT_PIN, INPUT_PULLUP);
  Serial.begin(115200);

  presses = xQueueCreate(8, sizeof(uint8_t));
  if (!presses || !startZigbee()) {
    Serial.println("Zigbee failed to start, restarting");
    delay(1000);
    ESP.restart();
  }
  Serial.println("Zigbee started");
}

void loop() {
  const uint32_t now = millis();
  const bool held = runPresses(now);
  const bool connected = checkNetwork(now);
  showLight(held || (!connected && (now / 500) % 2));
  checkBootButton(now, held);
  delay(5);
}
