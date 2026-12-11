// ── device identity ─────────────────────────────────────────────────────
#define DEVICE_TYPE "sensor.pir"
#define SCRIPT_NAME "esp32C3_pir"
#define CAPS_PUBLISHES "[\"motion\",\"constant\",\"state\",\"raw\",\"for_ms\",\"ago_ms\",\"trig\"]"
#define CAPS_SUBSCRIBES "[\"IDENTIFY\",\"ALTER\",\"UPDATE\",\"CONFIG\"]"

const char* ZONE = "fitofonias";

#include "../device_base.h"
#include <Preferences.h>
#include <driver/gpio.h>

// ── what it does ────────────────────────────────────────────────────────
// Reads an HC-SR501 PIR and tells the installation whether there is
// movement. The sensor's own hold/retrigger behaviour (time pot + jumper) is
// replaced by code here, so it can be tuned from the device page:
//
//   clear     nothing seen for "hold" seconds
//   movement  the sensor fired, or fired less than "hold" seconds ago
//   constant  movement that has gone on, without a clear in between, for
//             "constant" seconds or more
//
// and three states where it always reports NO movement:
//
//   warmup    first 60 s after power-up, the HC-SR501 fires at random
//   lost      nothing is driving the signal wire: sensor unplugged
//   stuck     signal has stayed high for longer than "stuck" seconds, which
//             a working sensor doesn't do (0 turns this check off)
//
// motion = 1 in movement/constant, 0 in everything else. That's the one
// field anything reacting to this device needs to read.
//
// ── wiring (ESP32-C3 SuperMini) ─────────────────────────────────────────
//   HC-SR501 VCC -> 5V   (it needs 4.5..20 V, 3V3 is not enough)
//   HC-SR501 GND -> GND
//   HC-SR501 OUT -> GPIO3   (its output is 3.3 V, safe for the C3)
// No external resistor: the internal pull-down keeps an unplugged wire LOW
// (= no movement), and an external pull-down would stop the unplugged check
// from noticing (it would still read no movement, just not say "lost").
//
// ── setting the sensor itself ───────────────────────────────────────────
//   jumper     L (single trigger): the code does the retriggering
//   time pot   fully counter-clockwise (shortest pulse, ~3 s)
//   sens pot   to taste, that's range (~3..7 m), not timing
// After each pulse the sensor is blind for ~2.5 s, so with the jumper on L
// continuous movement arrives as pulses with short gaps. Keep "hold" above
// ~3 s or those gaps show up as brief clears. With the jumper on H it works
// too, but a long crowd can then hold the line high past "stuck".
//
// Keep the sensor a hand or more away from the C3's antenna: wifi bursts
// close to an HC-SR501 make it fire on its own.

const int PIR_PIN = 3;

const unsigned long WARMUP_MS      = 60000;  // HC-SR501 settling time after power-up
const unsigned long SAMPLE_MS      = 10;     // pin read period
const int           DEBOUNCE_READS = 3;      // equal reads in a row to accept a change
const unsigned long PROBE_MS       = 500;    // unplugged check period (only while LOW)
const int           PROBE_READS    = 3;      // equal probes in a row to change present/lost
const unsigned long PROBE_US       = 100;    // settle time for the probe's pull switch

// Mirror the sensor pin on the status LED while the network is up, handy
// when aiming the sensor and turning its sensitivity pot.
const bool MIRROR_LED = false;

// ── settings (saved in flash, published retained on .../config) ─────────
const uint32_t HOLD_MAX_S     = 600;
const uint32_t CONSTANT_MIN_S = 1;
const uint32_t CONSTANT_MAX_S = 3600;
const uint32_t STUCK_MIN_S    = 10;    // when on; 0 = off
const uint32_t STUCK_MAX_S    = 7200;

uint32_t holdS     = 5;
uint32_t constantS = 30;
uint32_t stuckS    = 600;

Preferences prefs;

// ── sensor state ────────────────────────────────────────────────────────
enum PirState { ST_WARMUP, ST_LOST, ST_STUCK, ST_CLEAR, ST_MOVEMENT, ST_CONSTANT };
const char* STATE_NAMES[] = {"warmup", "lost", "stuck", "clear", "movement", "constant"};

bool raw = false;               // debounced pin level
int rawRun = 0;                 // reads in a row that disagree with raw
unsigned long rawSince = 0;     // when raw last changed
uint32_t triggers = 0;          // rising edges since boot (after warmup)

bool present = true;            // something is driving the wire
int probeRun = 0;               // probes in a row that disagree with present
unsigned long lastProbe = 0;

bool haveHigh = false;          // lastHighMs means something
unsigned long lastHighMs = 0;   // last time the sensor said movement

PirState state = ST_WARMUP;
unsigned long stateSince = 0;
unsigned long movementSince = 0;  // start of the current movement/constant stretch

unsigned long lastSample = 0;

// ── unplugged check ─────────────────────────────────────────────────────
// The HC-SR501 actively drives its output both ways. With the pull flipped
// to UP for a moment, a connected sensor still holds the line LOW, while a
// bare wire floats up to HIGH. Only meaningful while the line reads LOW: a
// HIGH under the pull-down is already proof something is driving it.
// Afterwards the pull goes back DOWN and the line gets the same settle time,
// so the next normal read can't catch a wire the probe left charged.
bool probeDriven() {
  gpio_set_pull_mode((gpio_num_t)PIR_PIN, GPIO_PULLUP_ONLY);
  delayMicroseconds(PROBE_US);
  bool floating = digitalRead(PIR_PIN) == HIGH;
  gpio_set_pull_mode((gpio_num_t)PIR_PIN, GPIO_PULLDOWN_ONLY);
  delayMicroseconds(PROBE_US);
  return !floating;
}

void readSensor(unsigned long now) {
  // presence
  if (raw) {
    present = true;
    probeRun = 0;
  } else if (now - lastProbe >= PROBE_MS) {
    lastProbe = now;
    bool driven = probeDriven();
    if (driven != present) {
      if (++probeRun >= PROBE_READS) {
        present = driven;
        probeRun = 0;
        Serial.println(present ? "PIR: sensor found" : "PIR: sensor lost (nothing on the wire)");
      }
    } else {
      probeRun = 0;
    }
  }

  // debounced level
  bool level = digitalRead(PIR_PIN) == HIGH;
  if (level != raw) {
    if (++rawRun >= DEBOUNCE_READS) {
      raw = level;
      rawRun = 0;
      rawSince = now;
      if (raw && now >= WARMUP_MS) triggers++;
    }
  } else {
    rawRun = 0;
  }
}

// ── state ───────────────────────────────────────────────────────────────
PirState nextState(unsigned long now) {
  if (now < WARMUP_MS) {
    haveHigh = false;  // warmup noise leaves no hold behind
    return ST_WARMUP;
  }
  if (!present) {
    haveHigh = false;
    return ST_LOST;
  }
  bool stuck = raw && stuckS > 0 && now - rawSince >= stuckS * 1000UL;
  if (stuck) {
    haveHigh = false;  // when it finally drops, go straight to clear
    return ST_STUCK;
  }
  if (raw) {
    haveHigh = true;
    lastHighMs = now;
  }
  bool moving = raw || (haveHigh && now - lastHighMs < holdS * 1000UL);
  if (!moving) return ST_CLEAR;

  if (state != ST_MOVEMENT && state != ST_CONSTANT) movementSince = now;
  return now - movementSince >= constantS * 1000UL ? ST_CONSTANT : ST_MOVEMENT;
}

void updateState(unsigned long now) {
  PirState next = nextState(now);
  if (next == state) return;
  Serial.printf("PIR: %s -> %s\n", STATE_NAMES[state], STATE_NAMES[next]);
  state = next;
  stateSince = now;
  lastTelemetryPub = 0;  // device_base.h's rate limit: let this change out right away
}

bool motion() { return state == ST_MOVEMENT || state == ST_CONSTANT; }

// ── persistence ─────────────────────────────────────────────────────────
uint32_t clampStuck(uint32_t s) { return s == 0 ? 0 : constrain(s, STUCK_MIN_S, STUCK_MAX_S); }

void loadSettings() {
  prefs.begin("pir", false);
  holdS     = min(prefs.getUInt("hold", holdS), HOLD_MAX_S);
  constantS = constrain(prefs.getUInt("constant", constantS), CONSTANT_MIN_S, CONSTANT_MAX_S);
  stuckS    = clampStuck(prefs.getUInt("stuck", stuckS));
}

void saveSettings() {
  prefs.putUInt("hold", holdS);
  prefs.putUInt("constant", constantS);
  prefs.putUInt("stuck", stuckS);
}

// ── config topic (retained) ─────────────────────────────────────────────
// installation/<zone>/<chip>/config — shows up as node.config on the page.
//   {"hold_s":5, "constant_s":30, "stuck_s":600, "warmup_s":60}
// warmup_s is fixed, it's there so the page can show it.
void publishConfig() {
  if (!mqttClient.connected()) return;

  JsonDocument doc;
  doc["hold_s"] = holdS;
  doc["constant_s"] = constantS;
  doc["stuck_s"] = stuckS;
  doc["warmup_s"] = WARMUP_MS / 1000;

  char buf[128];
  size_t n = serializeJson(doc, buf, sizeof(buf));

  char topic[96];
  snprintf(topic, sizeof(topic), "%.*sconfig", (int)(strlen(topicStatus) - strlen("status")), topicStatus);
  mqttClient.publish(topic, (const uint8_t*)buf, n, true);  // retained
}

// device_base.h calls this after every (re)connect
void onConnected() {
  publishConfig();
}

// ── commands (MQTT) ─────────────────────────────────────────────────────
//   CONFIG {"hold_s":5, "constant_s":30, "stuck_s":600}  any subset. Saved.
//     hold_s      0..600   seconds without a trigger before it's clear
//     constant_s  1..3600  seconds of unbroken movement before it's constant
//     stuck_s     0 or 10..7200  signal high this long = fault (0 = off)
void onCommand(const char* cmd, JsonObject params) {
  if (strcmp(cmd, "CONFIG") == 0) {
    if (params["hold_s"].is<float>())     holdS     = constrain((long)params["hold_s"].as<float>(), 0L, (long)HOLD_MAX_S);
    if (params["constant_s"].is<float>()) constantS = constrain((long)params["constant_s"].as<float>(), (long)CONSTANT_MIN_S, (long)CONSTANT_MAX_S);
    if (params["stuck_s"].is<float>())    stuckS    = clampStuck((uint32_t)max(0L, (long)params["stuck_s"].as<float>()));
    saveSettings();
    publishConfig();
  }
}

// ── commands (Serial, newline terminated) — for testing on the bench ────
//   hold <s> | constant <s> | stuck <s> | show
char serialLine[48];
int serialLen = 0;

void handleSerialLine(char* line) {
  long v;
  if (sscanf(line, "hold %ld", &v) == 1)          { holdS = constrain(v, 0L, (long)HOLD_MAX_S); saveSettings(); publishConfig(); }
  else if (sscanf(line, "constant %ld", &v) == 1) { constantS = constrain(v, (long)CONSTANT_MIN_S, (long)CONSTANT_MAX_S); saveSettings(); publishConfig(); }
  else if (sscanf(line, "stuck %ld", &v) == 1)    { stuckS = clampStuck((uint32_t)max(0L, v)); saveSettings(); publishConfig(); }
  else if (strcmp(line, "show") == 0) {
    Serial.printf("%s  raw %d  %s  triggers %lu  hold %lus  constant %lus  stuck %lus\n",
                  STATE_NAMES[state], raw, present ? "present" : "LOST", (unsigned long)triggers,
                  (unsigned long)holdS, (unsigned long)constantS, (unsigned long)stuckS);
  }
  else Serial.println("? use: hold <s> | constant <s> | stuck <s> (0 = off) | show");
}

void tickSerial() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\r') continue;
    if (c == '\n') {
      serialLine[serialLen] = '\0';
      if (serialLen > 0) handleSerialLine(serialLine);
      serialLen = 0;
    } else if (serialLen < (int)sizeof(serialLine) - 1) {
      serialLine[serialLen++] = c;
    }
  }
}

void setup() {
  pinMode(PIR_PIN, INPUT_PULLDOWN);  // unplugged = LOW = no movement
  loadSettings();                    // before the first config publish
  setupNetwork();                    // Serial + wifi + MQTT connect, LWT, retained status/announce/config
}

// Sampling lives in loop(), so it pauses while device_base.h retries wifi
// (up to ~8 s). Nothing can be published then anyway, and the timers run on
// millis(), so the state is right again on the first sample after.
void loop() {
  tickNetwork();
  tickCommands();
  tickSerial();

  unsigned long now = millis();
  if (now - lastSample >= SAMPLE_MS) {
    lastSample = now;
    readSensor(now);
    updateState(now);
  }

  if (MIRROR_LED && wifiConnected && mqttConnected && !ledActive) {
    digitalWrite(LED_PIN, raw ? LED_ON : LED_OFF);
  }

  JsonDocument doc;
  doc["chip_temp"] = temperatureRead();
  doc["motion"] = motion() ? 1 : 0;
  doc["constant"] = state == ST_CONSTANT ? 1 : 0;
  doc["state"] = STATE_NAMES[state];
  doc["raw"] = raw ? 1 : 0;
  doc["for_ms"] = now - stateSince;                        // time in this state
  doc["ago_ms"] = haveHigh ? (long)(now - lastHighMs) : -1;  // since the last trigger, -1 = none
  doc["trig"] = triggers;
  publishTelemetry(doc);

  delay(1);
}
