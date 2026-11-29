// ── leds_net.h · the "device" half of esp32S3_leds (core 0) ────────────
// Sketch-local on purpose: ../device_base.h is shared by every device and
// stays as it is (it blocks while it connects, which is fine on a C3 but
// here would stall the commands).
//
// Everything that isn't drawing light: WiFi, MQTT in the installation's
// usual shape, and the bridge that lets the dashboard page speak the same
// line protocol as the USB serial console.
//
// Included from esp32S3_leds.ino after the LED engine's globals and before
// handleCommand(); everything here runs in deviceTask() on core 0, so the
// LED task on core 1 never waits on the network.
//
// ── network ──────────────────────────────────────────────────────────────
// WiFi only, never blocking: the radio reconnects by itself, and if it
// hasn't joined for WIFI_RETRY_MS it's kicked. MQTT retries every
// MQTT_RETRY_MS once there's an address.
//
// ── MQTT (same topics as device_base.h) ──────────────────────────────────
//   installation/<zone>/<chip>/status      retained, LWT  online|offline
//   installation/<zone>/<chip>/announce    retained       type, caps, fw, hw
//   installation/<zone>/<chip>/config      retained       boards, i2c, look
//                                                         params, LED
//                                                         positions, sensors
//                                                         (republished a
//                                                         moment after any
//                                                         change)
//   installation/<zone>/<chip>/telemetry   every 1 s      mode, boards
//                                                         answering, fps,
//                                                         link, ip, ... and
//                                                         `f` (live frame)
//                                                         while streaming
//   .../cmd/IDENTIFY {duration}            onboard RGB solid blue, 2 s default
//   .../cmd/LINE {line: "set master 0.5"}  any serial-protocol command
//   .../cmd/LINE {lines: [..], id: 42}     several; with `id`, telemetry is
//                                          published right after with
//                                          ack=42, ok=0|1 and `reply` (the
//                                          command's output, OK lines
//                                          dropped). That's how the page
//                                          waits for a command to really be
//                                          done without a reply channel in
//                                          the backend.

#pragma once

#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>

void handleCommand(char* line, Print& out);

// ── config ───────────────────────────────────────────────────────────────
const uint32_t WIFI_RETRY_MS = 20000;      // kick WiFi if it hasn't joined
const uint32_t MQTT_RETRY_MS = 5000;
const uint32_t TELEMETRY_MS = 1000;
const uint32_t CONFIG_MIN_MS = 400;        // config republish, at most this often
const uint32_t MQTT_STREAM_IDLE_MS = 10000;
const size_t MQTT_BUF = 8192;              // the config (256 positions) is ~5 KB

const char* CAPS_PUBLISHES = "[\"mode\",\"online\",\"fps\",\"duty\",\"temp\",\"f\"]";
const char* CAPS_SUBSCRIBES = "[\"IDENTIFY\",\"LINE\"]";

// ── state ────────────────────────────────────────────────────────────────
volatile bool wifiHasIp = false;
bool netUp = false;  // what MQTT goes through: WiFi with an address
bool mqttUp = false;
uint32_t wifiBeganAt = 0, lastMqttTry = 0;
bool mqttTried = false;

// set while a command from MQTT runs, so "stream" knows whose stream it is
bool cmdFromMqtt = false;
bool mqttStreamOn = false;
int mqttStreamFps = 8;
uint32_t lastMqttCmdMs = 0;

volatile uint32_t identifyUntil = 0;  // read by pollStatusLed()

char chipIDStr[20];
char hostName[24];
char topicStatus[80], topicAnnounce[80], topicTelemetry[80], topicConfig[80];
char topicCmdPrefix[80], topicBroadcastPrefix[80];

NetworkClient netClient;
PubSubClient mqtt(netClient);

// last command run over MQTT with an id
long lastAck = 0;
bool lastAckOk = true;
char lastReply[640] = "";

// one message waiting to be handled; PubSubClient hands over at most one
// per loop(), and its payload points into its own buffer, which publishing
// would overwrite, so it's copied out and handled after loop() returns
char pendCap[24];
char pendBuf[MQTT_BUF];
size_t pendLen = 0;
bool pendHas = false;

// ── helpers ──────────────────────────────────────────────────────────────
// Collects what a command prints, for the `reply` field.
class BufPrint : public Print {
 public:
  BufPrint(char* b, size_t cap) : buf(b), cap(cap) { buf[0] = 0; }
  size_t write(uint8_t c) override {
    if (len + 1 < cap) {
      buf[len++] = (char)c;
      buf[len] = 0;
    }
    return 1;
  }
  size_t write(const uint8_t* p, size_t n) override {
    for (size_t i = 0; i < n; i++) write(p[i]);
    return n;
  }
  char* buf;
  size_t cap, len = 0;
};

// Appends to a fixed buffer, remembers if it ever ran out.
struct Out {
  char* b;
  size_t cap, len = 0;
  bool full = false;
  Out(char* b, size_t cap) : b(b), cap(cap) { b[0] = 0; }
  void f(const char* fmt, ...) __attribute__((format(printf, 2, 3))) {
    if (full) return;
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(b + len, cap - len, fmt, ap);
    va_end(ap);
    if (n < 0 || (size_t)n >= cap - len) {
      full = true;
      b[len] = 0;
    } else {
      len += n;
    }
  }
  void str(const char* s) {  // JSON string, quoted and escaped
    f("\"");
    for (; *s && !full; s++) {
      char c = *s;
      if (c == '"' || c == '\\') f("\\%c", c);
      else if (c == '\n') f("\\n");
      else if ((uint8_t)c < 0x20) f(" ");
      else f("%c", c);
    }
    f("\"");
  }
};

static uint32_t fnv(const char* s, size_t n) {
  uint32_t h = 2166136261u;
  for (size_t i = 0; i < n; i++) h = (h ^ (uint8_t)s[i]) * 16777619u;
  return h;
}

static void netLog(const char* fmt, ...) {
  char buf[160];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(buf, sizeof(buf), fmt, ap);
  va_end(ap);
  Serial.printf("LOG %s\n", buf);
}

String netIp() {
  return netUp ? WiFi.localIP().toString() : String("-");
}

// ── events (run on the system event task: flags only) ───────────────────
void onNetEvent(arduino_event_id_t ev) {
  switch (ev) {
    case ARDUINO_EVENT_WIFI_STA_GOT_IP: wifiHasIp = true; break;
    case ARDUINO_EVENT_WIFI_STA_LOST_IP:
    case ARDUINO_EVENT_WIFI_STA_DISCONNECTED:
    case ARDUINO_EVENT_WIFI_STA_STOP: wifiHasIp = false; break;
    default: break;
  }
}

// ── WiFi ─────────────────────────────────────────────────────────────────
void wifiStart() {
  WiFi.setHostname(hostName);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  WiFi.setTxPower(WIFI_POWER_8_5dBm);  // same as the other devices
  wifiBeganAt = millis();
  netLog("wifi: joining %s", WIFI_SSID);
}

// ── announce / config / telemetry ────────────────────────────────────────
void publishAnnounce() {
  char buf[512];
  Out o(buf, sizeof(buf));
  o.f("{\"type\":\"%s\",\"fw\":\"%s\",\"sn\":\"%s\",\"capabilities\":{\"publishes\":%s,\"subscribes\":%s},",
      DEVICE_TYPE, FW_VERSION, SCRIPT_NAME, CAPS_PUBLISHES, CAPS_SUBSCRIBES);
  o.f("\"chip\":\"%s\",\"host\":\"%s\",\"per\":%d,\"max_modules\":%d,\"max_sensors\":%d,\"sda\":%d,\"scl\":%d}",
      ESP.getChipModel(), hostName, LEDS_PER_MODULE, MAX_MODULES, MAX_SENSORS, PIN_SDA, PIN_SCL);
  mqtt.publish(topicAnnounce, buf, true);
}

// Everything the page edits and the device keeps: boards, I2C clock, look
// parameters [name, value, min, max], LED positions [x, y, placed] in
// thousandths (one per LED of the configured boards) and sensors
// [n, x, y, pin, active low] in thousandths.
static char configBuf[MQTT_BUF - 256];

size_t buildConfig() {
  Out o(configBuf, sizeof(configBuf));
  int n;
  {
    Locker l;
    n = numModules * LEDS_PER_MODULE;
    o.f("{\"modules\":%d,\"i2c\":%lu,\"params\":[", (int)numModules, (unsigned long)i2cHz);
    for (int p = 0; p < P_COUNT; p++)
      o.f("%s[\"%s\",%.4g,%.4g,%.4g]", p ? "," : "", params[p].name, params[p].value, params[p].mn, params[p].mx);
    o.f("],\"pos\":[");
    for (int i = 0; i < n; i++)
      o.f("%s[%ld,%ld,%d]", i ? "," : "", lroundf(lx[i] * 1000), lroundf(ly[i] * 1000), placed[i] ? 1 : 0);
    o.f("],\"sensors\":[");
    bool first = true;
    for (int j = 0; j < MAX_SENSORS; j++) {
      const Sensor& s = sensors[j];
      if (!s.used) continue;
      o.f("%s[%d,%ld,%ld,%d,%d]", first ? "" : ",", j, lroundf(s.x * 1000), lroundf(s.y * 1000), s.pin, s.activeLow ? 1 : 0);
      first = false;
    }
    o.f("]}");
  }
  if (o.full) {
    netLog("config too big for its buffer, not published");
    return 0;
  }
  return o.len;
}

uint32_t configHash = 0, lastConfigMs = 0;

void publishConfigIfChanged(uint32_t now, bool force) {
  if (!force && now - lastConfigMs < CONFIG_MIN_MS) return;
  lastConfigMs = now;
  size_t len = buildConfig();
  if (!len) return;
  uint32_t h = fnv(configBuf, len);
  if (!force && h == configHash) return;
  if (mqtt.publish(topicConfig, (const uint8_t*)configBuf, len, true)) configHash = h;
}

uint32_t lastTelemetryMs = 0;

// Chip die temperature, °C. Read at most once a second: telemetry goes out
// up to 15 times a second while the page streams.
float chipTemp() {
  static float t = NAN;
  static uint32_t at = 0;
  uint32_t now = millis();
  if (isnan(t) || now - at >= 1000) {
    t = temperatureRead();
    at = now;
  }
  return t;
}

void publishTelemetry(uint32_t now, bool force) {
  if (mqttStreamOn && (int32_t)(now - lastMqttCmdMs) > (int32_t)MQTT_STREAM_IDLE_MS) mqttStreamOn = false;
  uint32_t every = mqttStreamOn ? 1000u / mqttStreamFps : TELEMETRY_MS;
  if (!force && now - lastTelemetryMs < every) return;
  lastTelemetryMs = now;

  uint32_t down = 0;
  for (int j = 0; j < MAX_SENSORS; j++)
    if (sensors[j].used && sensorRt[j].pressed) down |= 1u << j;

  static char buf[3072];
  Out o(buf, sizeof(buf));
  o.f("{\"mode\":\"%s\",\"modules\":%d,\"online\":%lu,\"fps\":%.1f,\"duty\":%.3f,\"excite\":%.2f,\"ripples\":%d,"
      "\"calib\":%d,\"dirty\":%d,\"down\":%lu,\"ip\":\"%s\",",
      MODE_NAMES[mode], (int)numModules, (unsigned long)onlineMask, (float)fpsMeasured, (float)dutyAvg, excite,
      nActive, (int)calibLed, dirty ? 1 : 0, (unsigned long)down, netIp().c_str());
  o.f("\"wifi_rssi\":%d,", (int)WiFi.RSSI());
  o.f("\"temp\":%.1f,\"cpu_mhz\":%lu,", chipTemp(), (unsigned long)getCpuFrequencyMhz());
  o.f("\"heap\":%lu,\"millis\":%lu,\"ack\":%ld,\"ok\":%d,\"reply\":",
      (unsigned long)ESP.getFreeHeap(), (unsigned long)now, lastAck, lastAckOk ? 1 : 0);
  o.str(lastReply);
  if (mqttStreamOn) {
    // f: two hex digits per LED, perceived brightness (same as serial F)
    static const char HEX_DIGITS[] = "0123456789abcdef";
    int n = numModules * LEDS_PER_MODULE;
    o.f(",\"f\":\"");
    for (int i = 0; i < n && !o.full; i++) {
      uint8_t v = preview[i];
      o.f("%c%c", HEX_DIGITS[v >> 4], HEX_DIGITS[v & 15]);
    }
    o.f("\"");
  }
  o.f("}");
  if (o.full) return;
  mqtt.publish(topicTelemetry, (const uint8_t*)buf, o.len, false);
}

// ── commands from MQTT ───────────────────────────────────────────────────
void mqttCallback(char* topic, byte* payload, unsigned int length) {
  const char* cap = nullptr;
  if (!strncmp(topic, topicCmdPrefix, strlen(topicCmdPrefix))) cap = topic + strlen(topicCmdPrefix);
  else if (!strncmp(topic, topicBroadcastPrefix, strlen(topicBroadcastPrefix))) cap = topic + strlen(topicBroadcastPrefix);
  if (!cap || !*cap || pendHas) return;
  if (length >= sizeof(pendBuf)) {
    netLog("command %s too big (%u bytes), dropped", cap, length);
    return;
  }
  strlcpy(pendCap, cap, sizeof(pendCap));
  memcpy(pendBuf, payload, length);
  pendBuf[length] = 0;
  pendLen = length;
  pendHas = true;
}

void runLines(JsonVariantConst v, long id) {
  static char capture[2048];
  BufPrint out(capture, sizeof(capture));
  char line[256];
  auto one = [&](const char* s) {
    if (!s || !*s) return;
    strlcpy(line, s, sizeof(line));
    lastMqttCmdMs = millis();
    cmdFromMqtt = true;
    handleCommand(line, out);
    cmdFromMqtt = false;
  };
  if (v["lines"].is<JsonArrayConst>()) {
    for (JsonVariantConst s : v["lines"].as<JsonArrayConst>()) one(s.as<const char*>());
  } else {
    one(v["line"] | "");
  }
  lastMqttCmdMs = millis();
  if (!id) return;

  // reply = what the commands printed, without the OK lines
  bool ok = true;
  size_t k = 0;
  for (char* p = capture; *p;) {
    char* e = strchr(p, '\n');
    size_t n = e ? (size_t)(e - p) : strlen(p);
    if (!strncmp(p, "ERR ", 4)) ok = false;
    if (strncmp(p, "OK ", 3) && n && k + n + 1 < sizeof(lastReply)) {
      memcpy(lastReply + k, p, n);
      k += n;
      lastReply[k++] = '\n';
    }
    p += n + (e ? 1 : 0);
  }
  lastReply[k] = 0;
  lastAck = id;
  lastAckOk = ok;
  publishTelemetry(millis(), true);
}

void servePending() {
  if (!pendHas) return;
  JsonDocument doc;
  if (pendLen) {
    DeserializationError err = deserializeJson(doc, pendBuf, pendLen);
    if (err) {
      netLog("command %s: bad JSON (%s)", pendCap, err.c_str());
      pendHas = false;
      return;
    }
  }
  pendHas = false;  // doc holds its own copies now
  if (!strcmp(pendCap, "IDENTIFY")) {
    uint32_t d = doc["duration"] | 2000;
    identifyUntil = millis() + constrain(d, 200u, 60000u);
  } else if (!strcmp(pendCap, "LINE")) {
    runLines(doc.as<JsonVariantConst>(), doc["id"] | 0L);
  }
}

// ── connect / tick ───────────────────────────────────────────────────────
void netBegin() {
  uint64_t chipid = ESP.getEfuseMac();
  snprintf(chipIDStr, sizeof(chipIDStr), "%04X%08X", (uint16_t)(chipid >> 32), (uint32_t)chipid);
  snprintf(hostName, sizeof(hostName), "leds-%s", chipIDStr + strlen(chipIDStr) - 4);
  for (char* p = hostName; *p; p++) *p = tolower(*p);

  snprintf(topicStatus, sizeof(topicStatus), "installation/%s/%s/status", ZONE, chipIDStr);
  snprintf(topicAnnounce, sizeof(topicAnnounce), "installation/%s/%s/announce", ZONE, chipIDStr);
  snprintf(topicTelemetry, sizeof(topicTelemetry), "installation/%s/%s/telemetry", ZONE, chipIDStr);
  snprintf(topicConfig, sizeof(topicConfig), "installation/%s/%s/config", ZONE, chipIDStr);
  snprintf(topicCmdPrefix, sizeof(topicCmdPrefix), "installation/%s/%s/cmd/", ZONE, chipIDStr);
  snprintf(topicBroadcastPrefix, sizeof(topicBroadcastPrefix), "installation/broadcast/%s/cmd/", DEVICE_TYPE);

  WiFi.onEvent(onNetEvent);
  wifiStart();

  mqtt.setBufferSize(MQTT_BUF);
  mqtt.setServer(MQTT_BROKER, MQTT_PORT);
  mqtt.setCallback(mqttCallback);
  mqtt.setKeepAlive(15);
  mqtt.setSocketTimeout(3);
  netLog("device %s · zone %s · host %s", chipIDStr, ZONE, hostName);
}

void netTick() {
  uint32_t now = millis();

  // the radio reconnects by itself; kick it if it's been gone too long
  if (!wifiHasIp && now - wifiBeganAt > WIFI_RETRY_MS) {
    WiFi.disconnect();
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    wifiBeganAt = now;
  }

  bool up = wifiHasIp;
  if (up != netUp) {
    netUp = up;
    if (mqtt.connected()) mqtt.disconnect();
    mqttTried = false;
    if (up) netLog("wifi: %s (%d dBm)", netIp().c_str(), (int)WiFi.RSSI());
    else netLog("wifi: lost");
  }

  if (!netUp) {
    mqttUp = false;
    return;
  }

  if (!mqtt.connected()) {
    if (mqttUp) {
      mqttUp = false;
      netLog("mqtt: lost (rc=%d)", mqtt.state());
    }
    if (mqttTried && now - lastMqttTry < MQTT_RETRY_MS) return;
    mqttTried = true;
    lastMqttTry = now;
    // LWT: the broker says "offline" (retained) for us if we vanish
    if (!mqtt.connect(chipIDStr, MQTT_USER, MQTT_PASS, topicStatus, 1, true, "offline")) {
      netLog("mqtt: %s:%d failed rc=%d", MQTT_BROKER, MQTT_PORT, mqtt.state());
      return;
    }
    char sub[96];
    snprintf(sub, sizeof(sub), "%s#", topicCmdPrefix);
    mqtt.subscribe(sub);
    snprintf(sub, sizeof(sub), "%s#", topicBroadcastPrefix);
    mqtt.subscribe(sub);
    mqtt.publish(topicStatus, "online", true);
    publishAnnounce();
    publishConfigIfChanged(now, true);
    mqttUp = true;
    netLog("mqtt: connected");
  }

  mqtt.loop();
  servePending();
  now = millis();
  publishConfigIfChanged(now, false);
  publishTelemetry(now, false);
}
