// ── device identity ─────────────────────────────────────────────────────
#define DEVICE_TYPE "breathe"
#define SCRIPT_NAME "esp32C3_breathe"
#define CAPS_PUBLISHES "[\"inhale\",\"exhale\",\"t\",\"period\",\"running\"]"
#define CAPS_SUBSCRIBES "[\"IDENTIFY\",\"ALTER\",\"UPDATE\",\"CURVE\",\"SAVE\",\"REVERT\",\"RESET\",\"PAUSE\",\"RESUME\",\"RATE\",\"DEPTH\",\"MIN\",\"PERIOD\"]"

// The curves travel as JSON in both directions (CURVE command in, retained
// config out) and don't fit in the default 512-byte MQTT buffer. This holds
// the biggest CURVE there is: 2 x 128 samples + 2 x 32 points.
#define MQTT_BUFFER_SIZE 2560

const char* ZONE = "entrance";

#include "../device_base.h"
#include <Preferences.h>
#include <esp_timer.h>

// ── wiring (two 4-wire PWM fans, driven straight from the C3) ───────────
//   GPIO6 -> inhale fan, blue wire (PWM)
//   GPIO5 -> exhale fan, blue wire (PWM)
//   each fan: yellow -> +12V, black -> GND, green (tacho) not connected
//   12V supply GND and ESP32 GND tied together
//
// A 4-wire fan pulls its own PWM wire up and reads "not driven" as full
// speed, so while the C3 is off, resetting or being flashed the fans blow at
// 100%. 1 kohm from each blue wire to GND keeps them quiet, and also keeps
// the pin safe with fans that pull up to 5V (the C3's pins are 3.3V only).
const int PIN_INHALE = 6;
const int PIN_EXHALE = 5;
const int PWM_FREQ = 25000;  // 25 kHz, what 4-wire fans expect
const int PWM_BITS = 8;      // duty 0..255

// ── the breath ──────────────────────────────────────────────────────────
// One breath = `periodMs` long, looped forever. Each fan has its own curve:
// n speed samples (0..255) spread evenly over the period. Playback
// interpolates between samples, and the last one blends back into the first
// so the loop has no seam. The curves are drawn on the device's page in the
// dashboard, which sends them live with CURVE while you drag (RAM only) and
// once more with "save" to keep them in flash. What's playing is published
// (retained) on .../config so the page always shows what's on the chip.
const int MAX_SAMPLES = 128;
const int DEFAULT_SAMPLES = 64;

struct Curve {
  uint8_t v[MAX_SAMPLES];
  int n;
};

Curve curveIn, curveOut;

// The page edits each curve as a few control points and turns them into the
// samples above itself. The device never plays the points; it just keeps
// them so the page can reopen the curve exactly as it was drawn.
// t = 0..999 (thousandths of the breath), v = 0..255.
const int MAX_POINTS = 32;

struct Points {
  uint8_t raw[MAX_POINTS * 3];  // per point: t high byte, t low byte, v
  int n;
};

Points pointsIn, pointsOut;
uint32_t periodMs = 8000;

// Below this duty the fans don't turn. Any non-zero curve value is remapped
// into minDuty..255 so low speeds still move air.
int minDuty = 20;

float rate  = 1.0;  // time multiplier: 2.0 = breathes twice as fast
float depth = 1.0;  // speed multiplier: 0.5 = half as strong
bool running = true;

// Are the curves and the period playing now the ones in flash? False after a
// live edit: a restart would bring the old ones back.
bool breathSaved = true;

// ── playback, every TICK_US ─────────────────────────────────────────────
// Runs on the esp_timer task, not in loop(): device_base.h's network retry
// blocks loop() for seconds while wifi is down, and the breath must keep
// going through that instead of freezing at whatever speed it was at.
// Only loop() changes the settings above, so it takes breathMux just to
// write the ones the timer could catch half-written (curves, period).
const uint32_t TICK_US = 10000;

float phaseMs = 0;  // where we are inside the breath, 0..periodMs
int dutyInhale = 0;
int dutyExhale = 0;
int64_t lastTickUs = 0;

portMUX_TYPE breathMux = portMUX_INITIALIZER_UNLOCKED;
esp_timer_handle_t breathTimer;

Preferences prefs;

int toDuty(float speed) {
  if (speed < 1) return 0;
  speed = constrain(speed, 0, 255);
  return minDuty + (int)((255 - minDuty) * speed / 255.0f);
}

// value of a curve at t = 0..1 through the breath (wraps around)
float sampleCurve(const Curve& c, float t) {
  float p = t * c.n;
  int i = (int)p;
  float f = p - i;
  int a = c.v[i % c.n];
  int b = c.v[(i + 1) % c.n];
  return a + (b - a) * f;
}

void onBreathTick(void*) {
  int64_t now = esp_timer_get_time();
  float dt = (now - lastTickUs) / 1000.0f;
  lastTickUs = now;

  int inhale = 0, exhale = 0;  // paused = both off
  portENTER_CRITICAL(&breathMux);
  if (running) {
    phaseMs = fmodf(phaseMs + dt * rate, (float)periodMs);
    float t = phaseMs / periodMs;
    inhale = toDuty(sampleCurve(curveIn, t) * depth);
    exhale = toDuty(sampleCurve(curveOut, t) * depth);
  }
  dutyInhale = inhale;
  dutyExhale = exhale;
  portEXIT_CRITICAL(&breathMux);

  ledcWrite(PIN_INHALE, inhale);
  ledcWrite(PIN_EXHALE, exhale);
}

void startBreath() {
  lastTickUs = esp_timer_get_time();
  esp_timer_create_args_t args = {};
  args.callback = onBreathTick;
  args.name = "breath";
  esp_timer_create(&args, &breathTimer);
  esp_timer_start_periodic(breathTimer, TICK_US);
}

// ── changing the breath ─────────────────────────────────────────────────
void setCurve(Curve& c, const Curve& next) {
  portENTER_CRITICAL(&breathMux);
  c = next;
  portEXIT_CRITICAL(&breathMux);
  breathSaved = false;
}

void setPeriod(long ms) {
  ms = constrain(ms, 500L, 120000L);
  portENTER_CRITICAL(&breathMux);
  periodMs = ms;
  phaseMs = fmodf(phaseMs, (float)periodMs);
  portEXIT_CRITICAL(&breathMux);
  breathSaved = false;
}

void setPoint(Points& p, int i, int t, int v) {
  p.raw[i * 3]     = t >> 8;
  p.raw[i * 3 + 1] = t & 0xFF;
  p.raw[i * 3 + 2] = v;
}

void setRate(float x)  { rate = constrain(x, 0.1f, 10.0f); }
void setDepth(float x) { depth = constrain(x, 0.0f, 1.0f); }
void setMinDuty(int x) { minDuty = constrain(x, 0, 254); }

// ── defaults ────────────────────────────────────────────────────────────
// Inhale in the first 40% of the breath, exhale from 50% to 90%.
void bump(Curve& c, float from, float to, int peak) {
  Curve next;
  next.n = DEFAULT_SAMPLES;
  for (int i = 0; i < next.n; i++) {
    float t = (float)i / next.n;
    float x = (t - from) / (to - from);
    next.v[i] = (x > 0 && x < 1) ? (uint8_t)(peak * sinf(PI * x)) : 0;
  }
  setCurve(c, next);
}

void setDefaults() {
  bump(curveIn, 0.0, 0.4, 220);
  bump(curveOut, 0.5, 0.9, 200);

  // the same two bumps as points, for the page
  const int tIn[5]  = {0, 100, 200, 300, 400};
  const int vIn[5]  = {0, 155, 220, 155, 0};
  const int tOut[5] = {500, 600, 700, 800, 900};
  const int vOut[5] = {0, 141, 200, 141, 0};
  for (int i = 0; i < 5; i++) {
    setPoint(pointsIn, i, tIn[i], vIn[i]);
    setPoint(pointsOut, i, tOut[i], vOut[i]);
  }
  pointsIn.n = 5;
  pointsOut.n = 5;

  setPeriod(8000);
  minDuty = 20;
  rate = 1.0;
  depth = 1.0;
}

// ── persistence ─────────────────────────────────────────────────────────
// The breath (curves, points, period) and the playback settings (rate,
// depth, min duty) are saved apart: letting go of a slider on the page must
// not also save a curve someone is still trying out.
void loadCurve(const char* key, const char* pointsKey, Curve& c, Points& p) {
  size_t n = prefs.getBytesLength(key);
  if (n < 2 || n > MAX_SAMPLES) return;  // never saved: the default stays, points too
  Curve next;
  prefs.getBytes(key, next.v, n);
  next.n = n;
  setCurve(c, next);

  p.n = 0;  // a saved curve without points: the page makes some up from the samples
  size_t m = prefs.getBytesLength(pointsKey);
  if (m > 0 && m % 3 == 0 && m <= sizeof(p.raw)) {
    prefs.getBytes(pointsKey, p.raw, m);
    p.n = m / 3;
  }
}

void loadSettings() {
  setDefaults();
  loadCurve("in", "pin", curveIn, pointsIn);
  loadCurve("out", "pout", curveOut, pointsOut);
  setPeriod(prefs.getUInt("period", periodMs));
  setMinDuty(prefs.getUChar("min", minDuty));
  setRate(prefs.getFloat("rate", rate));
  setDepth(prefs.getFloat("depth", depth));
  breathSaved = true;
}

void saveBreath() {
  prefs.putBytes("in", curveIn.v, curveIn.n);
  prefs.putBytes("out", curveOut.v, curveOut.n);
  // putBytes with 0 length fails, so empty point lists are removed instead
  if (pointsIn.n)  prefs.putBytes("pin", pointsIn.raw, pointsIn.n * 3);   else prefs.remove("pin");
  if (pointsOut.n) prefs.putBytes("pout", pointsOut.raw, pointsOut.n * 3); else prefs.remove("pout");
  prefs.putUInt("period", periodMs);
  breathSaved = true;
}

void savePlayback() {
  prefs.putUChar("min", minDuty);
  prefs.putFloat("rate", rate);
  prefs.putFloat("depth", depth);
}

// ── config topic (retained) ─────────────────────────────────────────────
// installation/<zone>/<chip>/config — shows up as node.config on the page.
//   {"period":8000, "min":20, "rate":1.0, "depth":1.0, "running":true,
//    "saved":true, "in":[...], "out":[...], "pin":[[t,v],...], "pout":[...]}
// It's what's playing; "saved" says whether the breath is also in flash.
//
// Live edits arrive several times a second, so they're only published once
// they've been quiet for CONFIG_QUIET_MS.
const unsigned long CONFIG_QUIET_MS = 250;
bool configDue = false;
unsigned long lastLiveMs = 0;

void addPoints(JsonDocument& doc, const char* key, const Points& p) {
  JsonArray arr = doc[key].to<JsonArray>();
  for (int i = 0; i < p.n; i++) {
    JsonArray pt = arr.add<JsonArray>();
    pt.add((p.raw[i * 3] << 8) | p.raw[i * 3 + 1]);
    pt.add(p.raw[i * 3 + 2]);
  }
}

void publishConfig() {
  configDue = false;
  if (!mqttClient.connected()) return;  // onConnected() will publish it

  JsonDocument doc;
  doc["period"]  = periodMs;
  doc["min"]     = minDuty;
  doc["rate"]    = rate;
  doc["depth"]   = depth;
  doc["running"] = running;
  doc["saved"]   = breathSaved;
  JsonArray a = doc["in"].to<JsonArray>();
  for (int i = 0; i < curveIn.n; i++) a.add(curveIn.v[i]);
  JsonArray b = doc["out"].to<JsonArray>();
  for (int i = 0; i < curveOut.n; i++) b.add(curveOut.v[i]);
  addPoints(doc, "pin", pointsIn);
  addPoints(doc, "pout", pointsOut);

  static char buf[MQTT_BUFFER_SIZE - 128];
  size_t n = serializeJson(doc, buf, sizeof(buf));
  if (n >= sizeof(buf) - 1) {
    Serial.println("WARNING: config too big to publish");
    return;
  }

  char topic[96];
  snprintf(topic, sizeof(topic), "%.*sconfig", (int)(strlen(topicStatus) - strlen("status")), topicStatus);
  mqttClient.publish(topic, (const uint8_t*)buf, n, true);  // retained
}

void publishConfigSoon() {
  configDue = true;
  lastLiveMs = millis();
}

void tickConfig() {
  if (configDue && millis() - lastLiveMs >= CONFIG_QUIET_MS) publishConfig();
}

// device_base.h calls this after every (re)connect
void onConnected() {
  publishConfig();
}

// ── commands (MQTT) ─────────────────────────────────────────────────────
//   CURVE  {"period":8000, "in":[0..255,...], "out":[0..255,...],
//           "pin":[[t,v],...], "pout":[[t,v],...], "save":false}
//          any subset; 2..128 samples per curve, up to 32 points. Sending
//          samples without their points clears the stored points (they'd no
//          longer match).
//   PERIOD {"value":8000}  500..120000 ms
//   RATE   {"value":1.5}   0.1..10
//   DEPTH  {"value":0.7}   0..1
//   MIN    {"value":20}    0..254
//          These five take effect at once but only in RAM, so they can be
//          sent while dragging without wearing the flash. Add "save":true to
//          keep them after a restart.
//   SAVE {}    keep everything that's playing now
//   REVERT {}  back to what's saved
//   RESET {}   back to the defaults, and saves them
//   PAUSE {}   RESUME {}   not saved: it always starts up breathing
bool readCurve(JsonVariant v, Curve& c) {
  JsonArray arr = v.as<JsonArray>();
  if (arr.isNull()) return false;
  int n = arr.size();
  if (n < 2 || n > MAX_SAMPLES) {
    Serial.printf("CURVE: need 2..%d samples, got %d\n", MAX_SAMPLES, n);
    return false;
  }
  Curve next;
  int i = 0;
  for (JsonVariant x : arr) next.v[i++] = constrain(x.as<int>(), 0, 255);
  next.n = n;
  setCurve(c, next);
  return true;
}

bool readPoints(JsonVariant v, Points& p) {
  JsonArray arr = v.as<JsonArray>();
  if (arr.isNull()) return false;
  if ((int)arr.size() > MAX_POINTS) {
    Serial.printf("CURVE: max %d points, got %d\n", MAX_POINTS, (int)arr.size());
    return false;
  }
  int i = 0;
  for (JsonVariant x : arr) {
    setPoint(p, i, constrain(x[0].as<int>(), 0, 999), constrain(x[1].as<int>(), 0, 255));
    i++;
  }
  p.n = i;
  return true;
}

void onCommand(const char* cmd, JsonObject params) {
  bool save = params["save"] | false;
  bool live = false;  // a RAM-only change, more are probably on their way

  if (strcmp(cmd, "CURVE") == 0) {
    if (readCurve(params["in"], curveIn)) {
      if (!readPoints(params["pin"], pointsIn)) pointsIn.n = 0;
    }
    if (readCurve(params["out"], curveOut)) {
      if (!readPoints(params["pout"], pointsOut)) pointsOut.n = 0;
    }
    if (params["period"].is<int>()) setPeriod(params["period"].as<int>());
    if (save) saveBreath();
    live = !save;
  } else if (strcmp(cmd, "PERIOD") == 0) {
    setPeriod(params["value"] | 8000);
    if (save) saveBreath();
    live = !save;
  } else if (strcmp(cmd, "RATE") == 0) {
    setRate(params["value"] | 1.0f);
    if (save) savePlayback();
    live = !save;
  } else if (strcmp(cmd, "DEPTH") == 0) {
    setDepth(params["value"] | 1.0f);
    if (save) savePlayback();
    live = !save;
  } else if (strcmp(cmd, "MIN") == 0) {
    setMinDuty(params["value"] | 20);
    if (save) savePlayback();
    live = !save;
  } else if (strcmp(cmd, "SAVE") == 0) {
    saveBreath();
    savePlayback();
  } else if (strcmp(cmd, "REVERT") == 0) {
    loadSettings();
  } else if (strcmp(cmd, "RESET") == 0) {
    setDefaults();
    saveBreath();
    savePlayback();
  } else if (strcmp(cmd, "PAUSE") == 0) {
    running = false;
  } else if (strcmp(cmd, "RESUME") == 0) {
    running = true;
  } else {
    return;  // IDENTIFY, ALTER: device_base.h has handled them
  }

  if (live) publishConfigSoon();
  else      publishConfig();
}

// ── commands (Serial, newline terminated) — for testing on the bench ────
//   pause | resume | period ms | rate x | depth x | min x | save | revert |
//   reset | show          (rate, depth and min are saved, period needs save)
char serialLine[64];
int serialLen = 0;

void printCurve(const char* name, const Curve& c) {
  Serial.print(name);
  for (int i = 0; i < c.n; i++) { Serial.print(' '); Serial.print(c.v[i]); }
  Serial.println();
}

void handleSerialLine(char* line) {
  if      (strcmp(line, "pause") == 0)        running = false;
  else if (strcmp(line, "resume") == 0)       running = true;
  else if (strncmp(line, "period ", 7) == 0)  setPeriod(atol(line + 7));
  else if (strncmp(line, "rate ", 5) == 0)    { setRate(atof(line + 5)); savePlayback(); }
  else if (strncmp(line, "depth ", 6) == 0)   { setDepth(atof(line + 6)); savePlayback(); }
  else if (strncmp(line, "min ", 4) == 0)     { setMinDuty(atoi(line + 4)); savePlayback(); }
  else if (strcmp(line, "save") == 0)         { saveBreath(); savePlayback(); }
  else if (strcmp(line, "revert") == 0)       loadSettings();
  else if (strcmp(line, "reset") == 0)        { setDefaults(); saveBreath(); savePlayback(); }
  else if (strcmp(line, "show") == 0) {
    Serial.printf("period %lu ms  rate %.2f  depth %.2f  min %d  %s  %s\n",
                  (unsigned long)periodMs, rate, depth, minDuty,
                  running ? "running" : "paused", breathSaved ? "saved" : "NOT SAVED");
    printCurve("in: ", curveIn);
    printCurve("out:", curveOut);
    return;
  }
  else {
    Serial.println("? use: pause | resume | period ms | rate x | depth x | min x | save | revert | reset | show");
    return;
  }
  Serial.println("ok");
  publishConfig();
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
  // drive the PWM wires first thing: undriven, the fans run at full speed
  ledcAttach(PIN_INHALE, PWM_FREQ, PWM_BITS);
  ledcAttach(PIN_EXHALE, PWM_FREQ, PWM_BITS);
  ledcWrite(PIN_INHALE, 0);
  ledcWrite(PIN_EXHALE, 0);

  prefs.begin("breathe", false);
  loadSettings();  // before the breath starts and before the first config publish
  startBreath();   // breathing from the moment it powers up, wifi or not
  setupNetwork();  // Serial + wifi + MQTT connect, LWT, retained status/announce/config
}

void loop() {
  tickNetwork();
  tickCommands();
  tickSerial();
  tickConfig();

  portENTER_CRITICAL(&breathMux);
  int inhale = dutyInhale;
  int exhale = dutyExhale;
  int t = (int)phaseMs;
  portEXIT_CRITICAL(&breathMux);

  JsonDocument doc;
  doc["chip_temp"] = temperatureRead();
  doc["inhale"]    = inhale;
  doc["exhale"]    = exhale;
  doc["t"]         = t;
  doc["period"]    = periodMs;
  doc["running"]   = running ? 1 : 0;
  publishTelemetry(doc);

  delay(1);
}
