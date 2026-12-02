// ── device identity ─────────────────────────────────────────────────────
#define DEVICE_TYPE "polargraph"
#define SCRIPT_NAME "esp32_polargraph"
#define MQTT_BUFFER_SIZE 2048  // the settings (.../config) don't fit in the default 512
#define CAPS_PUBLISHES "[\"mode\",\"st\",\"x\",\"y\"]"
#define CAPS_SUBSCRIBES "[\"IDENTIFY\",\"ALTER\",\"MODE\",\"START\",\"ESTOP\",\"RESET\",\"HALT\",\"HOME\",\"ZERO\",\"OFF\",\"JOG\",\"MOVE_ABS\",\"MOVE_REL\",\"PEN\",\"FEED\",\"DRAW\",\"SET\",\"SET_BOTTOM\",\"QUEUE_ADD\",\"TIME\"]"

const char *ZONE = "entrance";

// ── what it does ────────────────────────────────────────────────────────
// A pen hanging from two motors that draws today's path of the sun, over and over, all day, by itself.
// It works out the line, the dead zone and the dates on its own: no WiFi or backend needed once it knows
// what day it is.
//
//   polar_config.h    the settings
//   polar_geometry.h  cord lengths <-> position, and the dead zone (start reading here)
//   polar_sun.h       where the sun is, and that line placed on the wall
//   polar_motion.h    motors, endstops, pen, homing, following a path
//   polar_live.h      modes (stop / test / sim / live), what it's doing, commands
//   this file         wiring, the two cores, MQTT
//
// ── wiring (ESP32 devkit) ───────────────────────────────────────────────
//   left motor   ULN2003 IN1..IN4 = 32 33 25 26      endstop 27
//   right motor  ULN2003 IN1..IN4 = 19 18  5 17      endstop 16
//   pen servo    13
//   emergency button (optional) 4, to GND: pressed = emergency stop. Leave it unconnected if there's none.
//   The endstops are normally closed, to GND: a cut wire counts as pressed.
//   Motor pins and endstops are in setPins(), polar_live.h.
//
// ── two cores ───────────────────────────────────────────────────────────
// Core 1 (loop) moves things and never waits. Core 0 (netTask) has the WiFi and MQTT, which can block for
// seconds when they're down (see device_base.h): it only passes commands on, and publishes.
//
// ── MQTT, besides the usual ─────────────────────────────────────────────
//   .../config     retained   every setting, see PARAMS in polar_config.h
//   .../telemetry  every 1 s, 0.5 s while moving, and when something changes:
//       mode, st, es (emergency stop), kn (knows where it is), x, y, pen, lend, rend (endstops),
//       pr (0..1 of the line), n (lines today), wait (s to the next line, to open, or whatever it's
//       waiting for), ot (working out of hours because of START), rs (done with a line, going to where it
//       waits), pv (PROTOCOL), err, dl, dr (mm off at
//       the last homing), rel (mm the switches needed to let go), k (mm per degree), ks (k is from
//       the settings it has now), busy, t (its clock, 0
//       if it doesn't know), guess, vt (the dry run's clock), qlen, qclr, qacc (points, see drawing.py),
//       gx, gy (where a MOVE_ABS is going, null when it's there), mo (current in the motors), rst (why
//       it started, see startReason), was (what it was doing before), rb (restarts since it was powered
//       on), temp, wifi_rssi, millis
//   .../cmd/
//       MODE {m: stop|test|sim|live}
//       START                 in live: now, without waiting (even out of hours). {on: false}: the hours again
//       ESTOP, RESET          stops at once / lets it work again
//       HALT                  stops what it's doing (and LIVE)
//       SET {key: value, ...}
//       TIME {t: unix seconds}
//     only in test:
//       HOME                  touch the endstops
//       ZERO                  "both cords are at their radius right now", without touching anything
//       OFF                   motors without current, and forgets where it is
//       JOG {l, r}            1 winds, -1 lets out, 0 still. Stops if it isn't repeated within 0.6 s
//       MOVE_ABS {x, y}       another one on the way changes where it's going
//       MOVE_REL {x, y}
//       PEN {down: bool} or {pos: 0..180}
//       FEED {side: l|r, mm}  that much cord out (+) or in (-)
//       DRAW {what: sun|frame|square|cross, size, pen: bool}
//       SET_BOTTOM            the bottom is where the pen is now
//       QUEUE_ADD {points: [[x, y], ...]}   text, from the backend

#include <esp_system.h>
#include "../device_base.h"
#include "polar_live.h"

// Goes up when commands, telemetry or settings change: the page compares it with its own and says which
// one is old. Same number in PolargraphPage.jsx.
const int PROTOCOL = 6;

const int SERVO_PIN = 13;
const int ESTOP_PIN = 4;

const uint32_t TELEMETRY_MS = 1000;
const uint32_t TELEMETRY_MOVING_MS = 500;
const uint32_t CONFIG_MIN_MS = 400;   // settings are published and saved once they've been still this long

// ── why it started ──────────────────────────────────────────────────────
// A restart nobody asked for looks like this from outside: the pen goes up, the motors lose their current
// and it goes offline. This is to know that it happened, why, and what it was doing. It's kept in the RTC
// memory, that survives a restart but not a power cut.
const uint32_t RTC_MAGIC = 0x504F4C41;
RTC_NOINIT_ATTR uint32_t rtcMagic;
RTC_NOINIT_ATTR uint32_t rtcDoing;     // a State
RTC_NOINIT_ATTR uint32_t rtcRestarts;
const char *startWhy = "power";
const char *startWas = "";

void startReason() {
  esp_reset_reason_t why = esp_reset_reason();
  switch (why) {
    case ESP_RST_POWERON: startWhy = "power"; break;       // switched on, the EN button, or just flashed
    case ESP_RST_BROWNOUT: startWhy = "brownout"; break;   // the 3.3 V dropped
    case ESP_RST_PANIC: startWhy = "crash"; break;
    case ESP_RST_INT_WDT:
    case ESP_RST_TASK_WDT:
    case ESP_RST_WDT: startWhy = "watchdog"; break;
    default: startWhy = "other"; break;
  }
  if (why == ESP_RST_POWERON || rtcMagic != RTC_MAGIC || rtcDoing > ST_ESTOP) {
    rtcRestarts = why == ESP_RST_POWERON ? 0 : 1;
  } else {
    rtcRestarts++;
    startWas = STATE_NAMES[rtcDoing];
  }
  rtcMagic = RTC_MAGIC;
  rtcDoing = ST_IDLE;
  Serial.printf("started: %s, it was: %s, restarts: %u\n", startWhy, startWas, (unsigned)rtcRestarts);
}

QueueHandle_t commands;
volatile bool estopAsked = false;
volatile bool configAsked = false;    // publish the settings
bool bootHome = false;
char topicConfig[80];

// ── core 0: network ─────────────────────────────────────────────────────
void sendCmd(Op op, int32_t i = 0, float a = 0, float b = 0) {
  Cmd c = {op, i, a, b};
  xQueueSend(commands, &c, pdMS_TO_TICKS(50));
}

int indexOf(const char *text, const char *const *names, int n) {
  for (int i = 0; i < n; i++) {
    if (strcmp(text, names[i]) == 0) return i;
  }
  return -1;
}

void onCommand(const char *cmd, JsonObject params) {
  if (strcmp(cmd, "ESTOP") == 0) {
    estopAsked = true;  // ahead of any command still waiting
  } else if (strcmp(cmd, "RESET") == 0) {
    sendCmd(OP_RESET);
  } else if (strcmp(cmd, "MODE") == 0) {
    int m = indexOf(params["m"] | "", MODE_NAMES, 4);
    if (m >= 0) sendCmd(OP_MODE, m);
  } else if (strcmp(cmd, "START") == 0) {
    sendCmd(OP_START, (params["on"] | true) ? 1 : 0);
  } else if (strcmp(cmd, "HALT") == 0) {
    sendCmd(OP_HALT);
  } else if (strcmp(cmd, "HOME") == 0) {
    sendCmd(OP_HOME);
  } else if (strcmp(cmd, "ZERO") == 0) {
    sendCmd(OP_ZERO);
  } else if (strcmp(cmd, "OFF") == 0) {
    sendCmd(OP_OFF);
  } else if (strcmp(cmd, "JOG") == 0) {
    sendCmd(OP_JOG, 0, params["l"] | 0.0f, params["r"] | 0.0f);
  } else if (strcmp(cmd, "MOVE_ABS") == 0 || strcmp(cmd, "MOVE_REL") == 0) {
    if (!params["x"].is<float>() || !params["y"].is<float>()) return;
    sendCmd(OP_MOVE, strcmp(cmd, "MOVE_REL") == 0 ? MOVE_REL : 0, params["x"].as<float>(), params["y"].as<float>());
  } else if (strcmp(cmd, "PEN") == 0) {
    if (params["pos"].is<int>()) sendCmd(OP_PENPOS, params["pos"].as<int>());
    else sendCmd(OP_PEN, (params["down"] | false) ? 1 : 0);
  } else if (strcmp(cmd, "FEED") == 0) {
    const char *side = params["side"] | "";
    float mm = params["mm"] | 0.0f;
    if ((side[0] == 'l' || side[0] == 'r') && fabsf(mm) <= 2000) sendCmd(OP_FEED, side[0] == 'l' ? 0 : 1, mm);
  } else if (strcmp(cmd, "DRAW") == 0) {
    int what = indexOf(params["what"] | "", SHAPE_NAMES, 4);
    if (what >= 0) sendCmd(OP_DRAW, what, params["size"] | 200.0f, (params["pen"] | false) ? 1 : 0);
  } else if (strcmp(cmd, "SET") == 0) {
    for (JsonPair kv : params) {
      int i = paramIndex(kv.key().c_str());
      if (i >= 0 && kv.value().is<float>()) sendCmd(OP_SET, i, kv.value().as<float>());
    }
  } else if (strcmp(cmd, "SET_BOTTOM") == 0) {
    sendCmd(OP_BOTTOM);
  } else if (strcmp(cmd, "QUEUE_ADD") == 0) {
    for (JsonVariant p : params["points"].as<JsonArray>()) {
      JsonArray xy = p.as<JsonArray>();
      if (xy.size() >= 2) sendCmd(OP_POINT, 0, xy[0].as<float>(), xy[1].as<float>());
    }
  } else if (strcmp(cmd, "TIME") == 0) {
    long t = params["t"] | 0L;
    if (t > CLOCK_VALID) {
      clockSet(t);
      clockGuess = false;
    }
  }
}

void onConnected() { configAsked = true; }

void publishConfig() {
  JsonDocument doc;
  configToJson(doc);
  String text;
  serializeJson(doc, text);
  mqttClient.publish(topicConfig, text.c_str(), true);
}

float tenth(float v) { return roundf(v * 10) / 10; }

void publishState() {
  JsonDocument doc;
  doc["mode"] = MODE_NAMES[mode];
  doc["st"] = STATE_NAMES[state];
  doc["es"] = estop ? 1 : 0;
  doc["kn"] = known ? 1 : 0;
  if (known && geo.ok) {
    float x, y;
    posXY(x, y);
    doc["x"] = tenth(x);
    doc["y"] = tenth(y);
  } else {
    doc["x"] = nullptr;
    doc["y"] = nullptr;
  }
  if (state == ST_MOVE && moveAbs) {
    doc["gx"] = tenth(moveX);
    doc["gy"] = tenth(moveY);
  } else {
    doc["gx"] = nullptr;
    doc["gy"] = nullptr;
  }
  doc["mo"] = axisL.powered || axisR.powered ? 1 : 0;
  doc["pen"] = penDown ? 1 : 0;
  doc["lend"] = (bool)axisL.pressed;
  doc["rend"] = (bool)axisR.pressed;
  doc["pr"] = roundf(progress() * 1000) / 1000;
  doc["n"] = (uint32_t)linesDone;
  bool timed = state == ST_WAIT || state == ST_START || state == ST_CLOCK;
  long left = timed ? (long)((waitUntil - vnow) / 1000000) : state == ST_CLOSED ? secondsToOpen(wallSnap) : 0L;
  doc["wait"] = left > 0 ? left : 0L;
  doc["ot"] = overtime ? 1 : 0;
  doc["rs"] = resting ? 1 : 0;
  doc["pv"] = PROTOCOL;
  doc["err"] = (const char *)errText;
  doc["dl"] = tenth(driftL);
  doc["dr"] = tenth(driftR);
  doc["rel"] = tenth(releaseMm);
  doc["k"] = roundf(lineK * 100) / 100;
  doc["ks"] = lineVersion == cfgVersion && lineClr == geo.clr ? 1 : 0;
  doc["busy"] = moving() ? 1 : 0;
  doc["t"] = clockOk() ? (long)time(nullptr) : 0L;
  doc["guess"] = clockGuess ? 1 : 0;
  doc["vt"] = dry ? (uint32_t)wallSnap : (uint32_t)0;
  doc["qlen"] = (int)ringLen;
  doc["qclr"] = ringClears;
  doc["qacc"] = pointsTaken;
  doc["rst"] = startWhy;
  doc["was"] = startWas;
  doc["rb"] = rtcRestarts;
  doc["temp"] = (int)temperatureRead();
  doc["wifi_rssi"] = WiFi.RSSI();
  doc["millis"] = millis();
  doc["status_led"] = ledActive ? 1 : 0;
  char buf[768];
  size_t n = serializeJson(doc, buf);
  if (n < sizeof(buf)) mqttClient.publish(topicTelemetry, buf);
}

// The last mode and date, so LIVE goes on by itself after a power cut.
void saveMode() {
  Preferences prefs;
  prefs.begin("polargraph", false);
  prefs.putUChar("mode", mode == MODE_LIVE ? MODE_LIVE : MODE_STOP);
  prefs.end();
}

void saveDay() {
  static long savedDay = -1;
  if (!clockOk() || clockGuess || dry) return;
  time_t now = time(nullptr);
  long day = todayNumber((double)now);
  if (day == savedDay) return;
  savedDay = day;
  savedEpoch = now;
  Preferences prefs;
  prefs.begin("polargraph", false);
  prefs.putLong64("epoch", (int64_t)now);
  prefs.end();
}

void netTask(void *) {
  setupNetwork();
  snprintf(topicConfig, sizeof(topicConfig), "installation/%s/%s/config", ZONE, chipIDStr);
  configTime(0, 0, "pool.ntp.org");  // if there's internet; if not, the backend tells the time
  configAsked = true;                // setupNetwork() may have connected before topicConfig existed

  uint32_t lastTelemetry = 0, dirtyAt = 0;
  bool dirty = false;
  for (;;) {
    tickNetwork();
    tickCommands();
    uint32_t now = millis();

    if (cfgDirty) {
      cfgDirty = false;
      dirty = true;
      dirtyAt = now;
    }
    if (dirty && now - dirtyAt >= CONFIG_MIN_MS) {
      dirty = false;
      configSave();
      configAsked = true;
    }
    if (modeDirty) {
      modeDirty = false;
      saveMode();
    }
    saveDay();

    if (mqttClient.connected()) {
      if (configAsked) {
        configAsked = false;
        publishConfig();
      }
      uint32_t every = moving() ? TELEMETRY_MOVING_MS : TELEMETRY_MS;
      if (now - lastTelemetry >= every || (telDirty && now - lastTelemetry >= 60)) {
        telDirty = false;
        lastTelemetry = now;
        publishState();
      }
    }
    delay(5);
  }
}

// ── core 1: movement ────────────────────────────────────────────────────
void setup() {
  Serial.begin(115200);
  startReason();
  configLoad();

  // The pen first: if the power went in the middle of a line, it's on the wall right now.
  servo.setPeriodHertz(50);
  servo.attach(SERVO_PIN, 500, 2400);
  penWrite((int)cfg.up);

  pinMode(ESTOP_PIN, INPUT_PULLUP);
  setPins();
  geoUpdate();

  Preferences prefs;
  uint8_t lastMode = MODE_STOP;
  if (prefs.begin("polargraph", true)) {
    lastMode = prefs.getUChar("mode", MODE_STOP);
    savedEpoch = (time_t)prefs.getLong64("epoch", 0);
    prefs.end();
  }

  commands = xQueueCreate(64, sizeof(Cmd));
  xTaskCreatePinnedToCore(netTask, "net", 12288, nullptr, 1, nullptr, 0);

  clockTick();
  penDown = true;  // as far as anyone knows: makes it wait for the pen to come up before moving
  if (lastMode == MODE_LIVE) {
    Serial.println("going on with LIVE");
    setMode(MODE_LIVE);
  } else {
    setMode(MODE_TEST);
    bootHome = cfg.boot > 0.5f;
  }
}

// The button, ignoring noise shorter than 30 ms.
bool estopButton() {
  static uint32_t since = 0;
  if (digitalRead(ESTOP_PIN) == HIGH) {
    since = 0;
    return false;
  }
  uint32_t now = millis() | 1;
  if (since == 0) since = now;
  return now - since > 30;
}

void loop() {
  clockTick();

  if (estopAsked) {
    estopAsked = false;
    xQueueReset(commands);  // nothing asked before it (a RESET, a MODE) may be carried out after it
    doEstop("emergency stop");
  }
  if (!estop && estopButton()) doEstop("emergency button");

  Cmd c;
  for (int i = 0; i < 8 && xQueueReceive(commands, &c, 0) == pdTRUE; i++) handleCmd(c);

  if (bootHome && state == ST_IDLE) {
    bootHome = false;
    if (mode == MODE_TEST && !estop) startHome();
  }

  if (coilsTick()) liveTick();
  if (rtcDoing != (uint32_t)state) rtcDoing = state;

  if (!moving()) delay(1);  // nothing to step: let the core rest
}
