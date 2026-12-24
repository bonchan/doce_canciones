// ── device identity ─────────────────────────────────────────────────────
#define DEVICE_TYPE "breathe"
#define SCRIPT_NAME "esp32C3_breathe"
#define CAPS_PUBLISHES "[\"inhale\",\"exhale\",\"inhale_b\",\"exhale_b\",\"t\",\"period\",\"running\"]"
#define CAPS_SUBSCRIBES "[\"IDENTIFY\",\"ALTER\",\"UPDATE\",\"CURVE\",\"PAIR\",\"SAVE\",\"REVERT\",\"RESET\",\"PAUSE\",\"RESUME\",\"RATE\",\"DEPTH\",\"MIN\",\"PERIOD\"]"

// The curves travel as JSON in both directions (CURVE command in, retained
// config out) and don't fit in the default 512-byte MQTT buffer. This holds
// the biggest config there is: both pairs, each 2 x 128 samples + 2 x 32
// points (about 3.6 kB).
#define MQTT_BUFFER_SIZE 4096

const char* ZONE = "entrance";

#include "../device_base.h"
#include <Preferences.h>
#include <esp_timer.h>

// ── wiring (four 4-wire PWM fans, driven straight from the C3) ──────────
//   pair A:  GPIO6 -> inhale fan, blue wire (PWM)
//            GPIO5 -> exhale fan, blue wire (PWM)
//   pair B:  GPIO7 -> inhale fan, blue wire (PWM)
//            GPIO10 -> exhale fan, blue wire (PWM)
//   each fan: yellow -> +12V, black -> GND, green (tacho) not connected
//   12V supply GND and ESP32 GND tied together
//
// Not GPIO8: device_base.h blinks the status LED on it, and it has to be
// high for the board to go into flashing mode.
//
// A 4-wire fan pulls its own PWM wire up and reads "not driven" as full
// speed, so while the C3 is off, resetting or being flashed the fans blow at
// 100%. 1 kohm from each blue wire to GND keeps them quiet, and also keeps
// the pin safe with fans that pull up to 5V (the C3's pins are 3.3V only).
const int PIN_INHALE[2] = {6, 7};  // pair A, pair B
const int PIN_EXHALE[2] = {5, 10};
const int PWM_FREQ = 25000;  // 25 kHz, what 4-wire fans expect
const int PWM_BITS = 8;      // duty 0..255

// ── the breath ──────────────────────────────────────────────────────────
// One breath = `periodMs` long, looped forever, the same length for both
// pairs so they never drift apart. Each fan has its own curve:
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

// The page edits each curve as a few control points and turns them into the
// samples above itself. The device never plays the points; it just keeps
// them so the page can reopen the curve exactly as it was drawn.
// t = 0..999 (thousandths of the breath), v = 0..255.
const int MAX_POINTS = 32;

struct Points {
  uint8_t raw[MAX_POINTS * 3];  // per point: t high byte, t low byte, v
  int n;
};

// ── the two pairs ───────────────────────────────────────────────────────
// Each pair has its own two curves plus a few settings that change how they
// are played, without touching the curves themselves:
//   on       false = both fans of the pair stay off
//   swap     the inhale curve goes to the exhale fan and the other way round
//   reverse  the curves are played backwards
//   shift    how late the pair runs, in thousandths of the breath
//   depth    strength of this pair, on top of the global depth
// With `linked`, B ignores its own curves and plays what A plays, including
// A's swap, reverse, shift and depth, and then applies its own on top. So
// "B is A backwards" is linked + reverse on B. `on` is never inherited.
struct Pair {
  Curve in, out;
  Points pin, pout;
  bool on, swap, reverse;
  int shift;    // 0..999
  float depth;  // 0..1
};

Pair pairs[2];  // 0 = A, 1 = B
bool linked = true;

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
int dutyInhale[2] = {0, 0};
int dutyExhale[2] = {0, 0};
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

// The two fan speeds (0..255) of a pair at t = 0..1 through the breath.
// BreathePage.jsx draws the same thing (fanCurves): keep them in step.
void pairSpeeds(int p, float t, float& in, float& out) {
  const Pair& q = pairs[p];
  t -= q.shift / 1000.0f;
  if (t < 0) t += 1;
  if (q.reverse) t = 1 - t;

  if (p == 1 && linked) {
    pairSpeeds(0, t, in, out);
  } else {
    in = sampleCurve(q.in, t);
    out = sampleCurve(q.out, t);
  }
  if (q.swap) {
    float x = in;
    in = out;
    out = x;
  }
  in *= q.depth;
  out *= q.depth;
}

void onBreathTick(void*) {
  int64_t now = esp_timer_get_time();
  float dt = (now - lastTickUs) / 1000.0f;
  lastTickUs = now;

  int inhale[2] = {0, 0}, exhale[2] = {0, 0};  // paused = all off
  portENTER_CRITICAL(&breathMux);
  if (running) {
    phaseMs = fmodf(phaseMs + dt * rate, (float)periodMs);
    for (int p = 0; p < 2; p++) {
      if (!pairs[p].on) continue;
      float in, out;
      pairSpeeds(p, phaseMs / periodMs, in, out);
      inhale[p] = toDuty(in * depth);
      exhale[p] = toDuty(out * depth);
    }
  }
  for (int p = 0; p < 2; p++) {
    dutyInhale[p] = inhale[p];
    dutyExhale[p] = exhale[p];
  }
  portEXIT_CRITICAL(&breathMux);

  for (int p = 0; p < 2; p++) {
    ledcWrite(PIN_INHALE[p], inhale[p]);
    ledcWrite(PIN_EXHALE[p], exhale[p]);
  }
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

// all of a pair's settings at once, so the fans never play half a change
void setPair(int p, bool on, bool swap, bool reverse, int shift, float strength) {
  Pair& q = pairs[p];
  shift = constrain(shift, 0, 999);
  strength = constrain(strength, 0.0f, 1.0f);
  portENTER_CRITICAL(&breathMux);
  q.on = on;
  q.swap = swap;
  q.reverse = reverse;
  q.shift = shift;
  q.depth = strength;
  portEXIT_CRITICAL(&breathMux);
}

void setRate(float x)  { rate = constrain(x, 0.1f, 10.0f); }
void setDepth(float x) { depth = constrain(x, 0.0f, 1.0f); }
void setMinDuty(int x) { minDuty = constrain(x, 0, 254); }

// ── defaults ────────────────────────────────────────────────────────────
// Inhale in the first 40% of the breath, exhale from 50% to 90%. B does the
// same as A.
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
  // the same two bumps as points, for the page
  const int tIn[5]  = {0, 100, 200, 300, 400};
  const int vIn[5]  = {0, 155, 220, 155, 0};
  const int tOut[5] = {500, 600, 700, 800, 900};
  const int vOut[5] = {0, 141, 200, 141, 0};
  for (int p = 0; p < 2; p++) {
    bump(pairs[p].in, 0.0, 0.4, 220);
    bump(pairs[p].out, 0.5, 0.9, 200);
    for (int i = 0; i < 5; i++) {
      setPoint(pairs[p].pin, i, tIn[i], vIn[i]);
      setPoint(pairs[p].pout, i, tOut[i], vOut[i]);
    }
    pairs[p].pin.n = 5;
    pairs[p].pout.n = 5;
    setPair(p, true, false, false, 0, 1.0);
  }
  linked = true;

  setPeriod(8000);
  minDuty = 20;
  rate = 1.0;
  depth = 1.0;
}

// ── persistence ─────────────────────────────────────────────────────────
// The breath (curves, points, period) and the playback settings (rate,
// depth, min duty, the pairs' settings) are saved apart: letting go of a
// slider on the page must not also save a curve someone is still trying out.
//
// Pair A keeps the key names from when there was only one pair, so a breath
// saved back then is still there.
struct PairKeys {
  const char *in, *out, *pin, *pout, *on, *swap, *reverse, *shift, *depth;
};
const PairKeys KEYS[2] = {
  {"in",  "out",  "pin",  "pout",  "on1", "swap1", "rev1", "shift1", "depth1"},
  {"in2", "out2", "pin2", "pout2", "on2", "swap2", "rev2", "shift2", "depth2"},
};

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
  for (int p = 0; p < 2; p++) {
    const PairKeys& k = KEYS[p];
    Pair& q = pairs[p];
    loadCurve(k.in, k.pin, q.in, q.pin);
    loadCurve(k.out, k.pout, q.out, q.pout);
    setPair(p, prefs.getBool(k.on, q.on), prefs.getBool(k.swap, q.swap), prefs.getBool(k.reverse, q.reverse),
            prefs.getInt(k.shift, q.shift), prefs.getFloat(k.depth, q.depth));
  }
  linked = prefs.getBool("link", linked);
  setPeriod(prefs.getUInt("period", periodMs));
  setMinDuty(prefs.getUChar("min", minDuty));
  setRate(prefs.getFloat("rate", rate));
  setDepth(prefs.getFloat("depth", depth));
  breathSaved = true;
}

void savePoints(const char* key, const Points& p) {
  // putBytes with 0 length fails, so empty point lists are removed instead
  if (p.n) prefs.putBytes(key, p.raw, p.n * 3);
  else     prefs.remove(key);
}

void saveBreath() {
  for (int p = 0; p < 2; p++) {
    prefs.putBytes(KEYS[p].in, pairs[p].in.v, pairs[p].in.n);
    prefs.putBytes(KEYS[p].out, pairs[p].out.v, pairs[p].out.n);
    savePoints(KEYS[p].pin, pairs[p].pin);
    savePoints(KEYS[p].pout, pairs[p].pout);
  }
  prefs.putUInt("period", periodMs);
  breathSaved = true;
}

void savePlayback() {
  prefs.putUChar("min", minDuty);
  prefs.putFloat("rate", rate);
  prefs.putFloat("depth", depth);
  for (int p = 0; p < 2; p++) {
    prefs.putBool(KEYS[p].on, pairs[p].on);
    prefs.putBool(KEYS[p].swap, pairs[p].swap);
    prefs.putBool(KEYS[p].reverse, pairs[p].reverse);
    prefs.putInt(KEYS[p].shift, pairs[p].shift);
    prefs.putFloat(KEYS[p].depth, pairs[p].depth);
  }
  prefs.putBool("link", linked);
}

// ── config topic (retained) ─────────────────────────────────────────────
// installation/<zone>/<chip>/config — shows up as node.config on the page.
//   {"period":8000, "min":20, "rate":1.0, "depth":1.0, "running":true,
//    "saved":true, "a":{pair}, "b":{pair}}
//   pair = {"on":true, "swap":false, "reverse":false, "shift":0, "depth":1.0,
//           "in":[...], "out":[...], "pin":[[t,v],...], "pout":[...]}
//          b also has "link"; its curves are its own even while it's linked
// It's what's playing; "saved" says whether the breath is also in flash.
//
// Live edits arrive several times a second, so they're only published once
// they've been quiet for CONFIG_QUIET_MS.
const unsigned long CONFIG_QUIET_MS = 250;
bool configDue = false;
unsigned long lastLiveMs = 0;

void addCurve(JsonObject obj, const char* key, const Curve& c) {
  JsonArray arr = obj[key].to<JsonArray>();
  for (int i = 0; i < c.n; i++) arr.add(c.v[i]);
}

void addPoints(JsonObject obj, const char* key, const Points& p) {
  JsonArray arr = obj[key].to<JsonArray>();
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
  for (int p = 0; p < 2; p++) {
    const Pair& q = pairs[p];
    JsonObject obj = doc[p == 0 ? "a" : "b"].to<JsonObject>();
    if (p == 1) obj["link"] = linked;
    obj["on"]      = q.on;
    obj["swap"]    = q.swap;
    obj["reverse"] = q.reverse;
    obj["shift"]   = q.shift;
    obj["depth"]   = q.depth;
    addCurve(obj, "in", q.in);
    addCurve(obj, "out", q.out);
    addPoints(obj, "pin", q.pin);
    addPoints(obj, "pout", q.pout);
  }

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
//   CURVE  {"pair":"a", "period":8000, "in":[0..255,...], "out":[0..255,...],
//           "pin":[[t,v],...], "pout":[[t,v],...], "save":false}
//          any subset; pair is "a" (default) or "b"; 2..128 samples per
//          curve, up to 32 points. Sending samples without their points
//          clears the stored points (they'd no longer match). "save" keeps
//          the curves of both pairs.
//   PAIR   {"pair":"b", "on":true, "swap":false, "reverse":false,
//           "shift":0..999, "depth":0..1, "link":true}
//          any subset, see "the two pairs" above; link is only for b
//   PERIOD {"value":8000}  500..120000 ms
//   RATE   {"value":1.5}   0.1..10
//   DEPTH  {"value":0.7}   0..1
//   MIN    {"value":20}    0..254
//          These six take effect at once but only in RAM, so they can be
//          sent while dragging without wearing the flash. Add "save":true to
//          keep them after a restart.
//   SAVE {}    keep everything that's playing now
//   REVERT {}  back to what's saved
//   RESET {}   back to the defaults, and saves them
//   PAUSE {}   RESUME {}   not saved: it always starts up breathing
int readPair(JsonObject params) {
  const char* name = params["pair"] | "a";
  return (name[0] == 'b' || name[0] == 'B') ? 1 : 0;
}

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
    Pair& q = pairs[readPair(params)];
    if (readCurve(params["in"], q.in)) {
      if (!readPoints(params["pin"], q.pin)) q.pin.n = 0;
    }
    if (readCurve(params["out"], q.out)) {
      if (!readPoints(params["pout"], q.pout)) q.pout.n = 0;
    }
    if (params["period"].is<int>()) setPeriod(params["period"].as<int>());
    if (save) saveBreath();
    live = !save;
  } else if (strcmp(cmd, "PAIR") == 0) {
    int p = readPair(params);
    const Pair& q = pairs[p];
    setPair(p, params["on"] | q.on, params["swap"] | q.swap, params["reverse"] | q.reverse,
            params["shift"] | q.shift, params["depth"] | q.depth);
    if (p == 1) linked = params["link"] | linked;
    if (save) savePlayback();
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
    for (int p = 0; p < 2; p++) {
      const Pair& q = pairs[p];
      Serial.printf("pair %c  %s%s%s%s  shift %d  depth %.2f\n", p == 0 ? 'A' : 'B',
                    q.on ? "on" : "off", q.swap ? "  swap" : "", q.reverse ? "  reverse" : "",
                    (p == 1 && linked) ? "  plays A's curves" : "", q.shift, q.depth);
      printCurve("in: ", q.in);
      printCurve("out:", q.out);
    }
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
  for (int p = 0; p < 2; p++) {
    ledcAttach(PIN_INHALE[p], PWM_FREQ, PWM_BITS);
    ledcAttach(PIN_EXHALE[p], PWM_FREQ, PWM_BITS);
    ledcWrite(PIN_INHALE[p], 0);
    ledcWrite(PIN_EXHALE[p], 0);
  }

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
  int inhaleA = dutyInhale[0], exhaleA = dutyExhale[0];
  int inhaleB = dutyInhale[1], exhaleB = dutyExhale[1];
  int t = (int)phaseMs;
  portEXIT_CRITICAL(&breathMux);

  JsonDocument doc;
  doc["chip_temp"] = temperatureRead();
  doc["inhale"]    = inhaleA;
  doc["exhale"]    = exhaleA;
  doc["inhale_b"]  = inhaleB;
  doc["exhale_b"]  = exhaleB;
  doc["t"]         = t;
  doc["period"]    = periodMs;
  doc["running"]   = running ? 1 : 0;
  publishTelemetry(doc);

  delay(1);
}
