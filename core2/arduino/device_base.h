#ifndef DEVICE_BASE_H
#define DEVICE_BASE_H

#include <WiFi.h>
#include <HTTPClient.h>
#include <HTTPUpdate.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include "config.h"

constexpr const char* FW_VERSION = "0.0.5";

// Each .ino should #define these before #include "device_base.h":
//   #define DEVICE_TYPE     "sensor.ldr"
//   #define SCRIPT_NAME     "bichito_dodecaedro"
//   #define CAPS_PUBLISHES  "[\"light_level\"]"
//   #define CAPS_SUBSCRIBES "[\"IDENTIFY\",\"ALTER\"]"
// Capabilities are just announce metadata (for the brain's registry / any
// dashboard) — they don't enforce anything on-device, keep them in sync
// with what the sketch actually does by hand.
#ifndef DEVICE_TYPE
#define DEVICE_TYPE "unknown"
#endif
#ifndef SCRIPT_NAME
#define SCRIPT_NAME "unnamed"
#endif
#ifndef CAPS_PUBLISHES
#define CAPS_PUBLISHES "[]"
#endif
#ifndef CAPS_SUBSCRIBES
#define CAPS_SUBSCRIBES "[\"IDENTIFY\",\"ALTER\"]"
#endif

// Sketches that send/receive bigger payloads (e.g. esp32C3_breathe's curves)
// can #define MQTT_BUFFER_SIZE before including this file.
#ifndef MQTT_BUFFER_SIZE
#define MQTT_BUFFER_SIZE 512
#endif

// ── timing ───────────────────────────────────────────────────────────────
static unsigned long lastTelemetryPub = 0;
static unsigned long lastRetryMs      = 0;
#define RETRY_INTERVAL_MS    10000UL  // between MQTT connection attempts
#define WIFI_ATTEMPT_MS      8000UL   // how long one wifi attempt gets
#define WIFI_PAUSE_MS        2000UL   // between a failed wifi attempt and the next
#define PUBLISH_INTERVAL_MS  1000UL

// ── LED pin ──────────────────────────────────────────────────────────────
#if defined(CONFIG_IDF_TARGET_ESP32C3)
  #define LED_PIN 8
  #define LED_ON  LOW
  #define LED_OFF HIGH
#else
  #define LED_PIN 2
  #define LED_ON  HIGH
  #define LED_OFF LOW
#endif

// ── command state ────────────────────────────────────────────────────────
static bool ledActive         = false;
static unsigned long ledUntil = 0;

static bool alteredActive         = false;
static unsigned long alteredUntil = 0;

// ── globals ──────────────────────────────────────────────────────────────
WiFiClient   espClient;
PubSubClient mqttClient(espClient);

char chipIDStr[20];

// installation/<zone>/<chip_id>/...
char topicStatus[80];
char topicAnnounce[80];
char topicTelemetry[80];
char topicCmdPrefix[80];        // "installation/<zone>/<chip_id>/cmd/"
char topicBroadcastPrefix[80];  // "installation/broadcast/<DEVICE_TYPE>/cmd/"

bool wifiConnected = false;
bool mqttConnected = false;

// ── tick commands (call in loop BEFORE publishTelemetry) ──────────────────
void tickCommands() {
    if (ledActive && millis() >= ledUntil) {
        digitalWrite(LED_PIN, LED_OFF);
        ledActive = false;
        Serial.println("tickCommands led end");
    }
    if (alteredActive && millis() >= alteredUntil) {
        // digitalWrite(LED_PIN, LED_OFF);
        alteredActive = false;
        Serial.println("tickCommands alter end");
    }
}

// Optional: define this in your sketch to inject extra JSON object members
// into the announce payload — e.g. geometry constants a dashboard page needs
// to scale itself, without hardcoding device-specific field names into this
// shared file. Return raw JSON members WITHOUT surrounding braces, e.g.:
//   const char* announceExtraFields() { return "\"motor_y\":1000.00"; }
// Declared weak with no body here (same pattern as onCommand) so sketches
// that don't need it don't have to define it; guarded by `if
// (announceExtraFields)` before calling since the weak-undefined symbol
// resolves to a null function pointer.
const char* announceExtraFields() __attribute__((weak));

// ── announce / status — both retained ──────────────────────────────────
// Retained so a brain that restarts gets the current picture replayed to it
// immediately by the broker, without any device having to do anything.
void publishAnnounce() {
    char extra[128] = "";
    if (announceExtraFields) {
        const char* fields = announceExtraFields();
        if (fields && fields[0]) {
            snprintf(extra, sizeof(extra), ",%s", fields);
        }
    }

    // Sized generously above what today's longest CAPS_PUBLISHES/SUBSCRIBES
    // list needs — snprintf itself is overflow-safe (truncates + always
    // null-terminates), but a truncated announce is invalid JSON on the
    // wire, so warn if a future capability list ever grows past this.
    // Bumped 400->512 (2025: the polargraph sketch's CAPS_PUBLISHES +
    // CAPS_SUBSCRIBES + announceExtraFields() combined were tipping past
    // 400 and getting silently truncated) — short field/capability names
    // are still the real fix for keeping headroom as more get added, this
    // is just extra margin, not a substitute for that.
    char buf[512];
    int n = snprintf(buf, sizeof(buf),
        "{\"type\":\"%s\",\"fw\":\"%s\",\"sn\":\"%s\",\"capabilities\":{\"publishes\":%s,\"subscribes\":%s}%s}",
        DEVICE_TYPE, FW_VERSION, SCRIPT_NAME, CAPS_PUBLISHES, CAPS_SUBSCRIBES, extra);
    if (n < 0 || (size_t)n >= sizeof(buf)) {
        Serial.println("WARNING: announce payload truncated, buf[] too small — increase it in device_base.h");
    }
    mqttClient.publish(topicAnnounce, buf, true);  // retained
}

void publishOnline() {
    mqttClient.publish(topicStatus, "online", true);  // retained
}

// // ── OTA ──────────────────────────────────────────────────────────────────
// void updateFirmware(const char* url) {
//     Serial.print("OTA from: "); Serial.println(url);
//     unsigned long startTime = millis();
//     while (millis() - startTime < 5000) {
//         digitalWrite(LED_PIN, LED_ON); delay(50);
//         digitalWrite(LED_PIN, LED_OFF); delay(50);
//     }
//     digitalWrite(LED_PIN, LED_OFF);

//     // stop MQTT loop interference
//     mqttClient.disconnect();

//     HTTPClient http;
//     http.begin(url);

//     t_httpUpdate_return ret = httpUpdate.update(http);

//     switch (ret) {
//         case HTTP_UPDATE_FAILED:
//             Serial.printf("OTA failed: %s\n", httpUpdate.getLastErrorString().c_str());
//             digitalWrite(LED_PIN, LED_OFF);
//             break;
//         case HTTP_UPDATE_NO_UPDATES:
//             Serial.println("OTA: no update");
//             break;
//         case HTTP_UPDATE_OK:
//             Serial.println("OTA ok — rebooting");
//             // device reboots automatically
//             break;
//     }
// }

// ── built-in capabilities — always run, for every sketch ───────────────────
// Not weak, not meant to be overridden — mqttCallback() below calls this
// unconditionally, so IDENTIFY/ALTER/UPDATE always work regardless of
// whatever a sketch's own onCommand() does (or doesn't) handle.
void handleBaseCommand(const char* cmd, JsonObject params) {
    if (strcmp(cmd, "IDENTIFY") == 0) {
        unsigned long duration = params["duration"] | 2000;
        digitalWrite(LED_PIN, LED_ON);
        ledActive = true;
        ledUntil  = millis() + duration;
    } else if (strcmp(cmd, "ALTER") == 0) {
        unsigned long duration = params["duration"] | 3000;
        alteredActive = true;
        alteredUntil  = millis() + duration;
    // } else if (strcmp(cmd, "UPDATE") == 0) {
    //     const char* url = params["url"] | "";
    //     if (strlen(url) == 0) {
    //         Serial.println("OTA: no url");
    //         return;
    //     }
    //     updateFirmware(url);
    }
}

// ── command handler (optional, define in your .ino) ────────────────────────
// Only define this if your device has capabilities beyond IDENTIFY/ALTER/
// UPDATE — those are always handled by handleBaseCommand() above regardless
// of whether you define onCommand at all, so there's nothing to forward to
// it yourself:
//   void onCommand(const char* capability, JsonObject params) {
//       if (strcmp(capability, "MY_CAPABILITY") == 0) { ... }
//   }
// `capability` is read straight off the topic (installation/.../cmd/<capability>
// or installation/broadcast/<type>/cmd/<capability>) — the payload is just
// the params object, no {"cmd":..., "params":...} wrapper.
//
// Declared weak with NO body here on purpose — device_base.h must never
// provide a definition for this one, or any sketch that defines its own
// hits the exact redefinition error this replaces. If no sketch defines it,
// the weak symbol resolves to a null pointer, which is why the call below is
// guarded with `if (onCommand)`.
void onCommand(const char* cmd, JsonObject params) __attribute__((weak));

// ── optional per-sketch hook: fires after every successful (re)connect ────
// Same weak-symbol pattern as onCommand/announceExtraFields — define this
// in your .ino only if you need to do something on (re)connect beyond what
// device_base.h already does (publish online/announce). E.g. a sketch that
// keeps its own retained state (like esp32C3_organismo's config) can
// republish it here so it survives a broker restart that drops retained
// messages.
void onConnected() __attribute__((weak));

// ── MQTT callback ────────────────────────────────────────────────────────
void mqttCallback(char* topic, byte* payload, unsigned int length) {
    const char* capability = nullptr;

    if (strncmp(topic, topicCmdPrefix, strlen(topicCmdPrefix)) == 0) {
        capability = topic + strlen(topicCmdPrefix);
    } else if (strncmp(topic, topicBroadcastPrefix, strlen(topicBroadcastPrefix)) == 0) {
        capability = topic + strlen(topicBroadcastPrefix);
    } else {
        return;  // not addressed to us
    }
    if (strlen(capability) == 0) return;

    JsonDocument doc;
    if (length > 0) {
        DeserializationError err = deserializeJson(doc, payload, length);
        if (err) {
            Serial.print("CMD parse error: ");
            Serial.println(err.c_str());
            return;
        }
    }
    JsonObject params = doc.as<JsonObject>();

    Serial.print("CMD: "); Serial.println(capability);
    handleBaseCommand(capability, params);
    if (onCommand) {
        onCommand(capability, params);
    }
}

// ── WiFi ─────────────────────────────────────────────────────────────────
// Starts connecting and returns right away; WiFi.status() says when it's done.
void beginWiFi() {
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD, 0, NULL, true);
    WiFi.setTxPower(WIFI_POWER_8_5dBm);
}

// Waits for the connection — only for setupNetwork(), at boot. Once loop()
// is running use tickWiFi(), which never waits.
bool tryConnectWiFi() {
    if (WiFi.status() == WL_CONNECTED) return true;

    beginWiFi();
    Serial.print("WiFi connecting");

    unsigned long start = millis();
    while (WiFi.status() != WL_CONNECTED) {
        if (millis() - start > WIFI_ATTEMPT_MS) {
            Serial.println(" timeout.");
            WiFi.disconnect(false);
            return false;
        }
        delay(200);
        yield();
        Serial.print(".");
    }
    Serial.println(" ok");
    return true;
}

static bool wifiAttempting         = false;  // an attempt is running in the background
static unsigned long wifiChangedMs = 0;      // when that attempt started, or the last one ended

// Keeps wifi connected without ever waiting for it, so loop() goes on
// running during an outage. Sketches that feed audio from loop() need this:
// if they stop feeding it, the I2S buffer repeats and the speaker buzzes.
// Updates wifiConnected; returns true on the tick the connection comes back.
bool tickWiFi() {
    bool wasConnected = wifiConnected;
    wifiConnected = (WiFi.status() == WL_CONNECTED);

    if (wifiConnected) {
        wifiAttempting = false;
        if (!wasConnected) Serial.println("WiFi ok");
        return !wasConnected;
    }

    if (wasConnected) {
        // Just dropped: the ESP32 core is already reconnecting by itself,
        // so count that as the first attempt instead of interrupting it.
        Serial.println("WiFi lost");
        wifiAttempting = true;
        wifiChangedMs  = millis();
    } else if (wifiAttempting && millis() - wifiChangedMs >= WIFI_ATTEMPT_MS) {
        // Disconnect now and begin again after a pause: calling begin() on a
        // half-made connection would wait up to 1 s for it to close.
        Serial.println("WiFi attempt timed out");
        WiFi.disconnectAsync();
        wifiAttempting = false;
        wifiChangedMs  = millis();
    } else if (!wifiAttempting && millis() - wifiChangedMs >= WIFI_PAUSE_MS) {
        Serial.println("WiFi retrying...");
        beginWiFi();
        wifiAttempting = true;
        wifiChangedMs  = millis();
    }
    return false;
}

// ── MQTT ─────────────────────────────────────────────────────────────────
bool tryConnectMQTT() {
    if (!wifiConnected) return false;
    if (mqttClient.connected()) return true;

    Serial.print("MQTT connecting...");
    // LWT: if this device drops without disconnecting cleanly, the broker
    // publishes "offline" (retained) on topicStatus on its behalf — that's
    // what gives the backend near-instant offline detection instead of
    // having to wait on a polling timeout.
    bool ok = mqttClient.connect(
        chipIDStr, MQTT_USER, MQTT_PASS,
        topicStatus, /*willQos=*/1, /*willRetain=*/true, "offline"
    );

    if (ok) {
        Serial.println(" ok");
        mqttClient.subscribe((String(topicCmdPrefix) + "#").c_str());
        mqttClient.subscribe((String(topicBroadcastPrefix) + "#").c_str());
        publishOnline();    // retained — overwrites any stale "offline" from a previous LWT
        publishAnnounce();  // retained — replayed to the brain even if it restarts later
        if (onConnected) {
            onConnected();  // optional per-sketch hook, e.g. republish other retained state
        }
        return true;
    }

    Serial.print(" failed rc=");
    Serial.println(mqttClient.state());
    return false;
}

// ── setup ────────────────────────────────────────────────────────────────
void setupNetwork() {
    Serial.begin(115200);

    uint64_t chipid = ESP.getEfuseMac();
    snprintf(chipIDStr, sizeof(chipIDStr), "%04X%08X", (uint16_t)(chipid >> 32), (uint32_t)chipid);

    snprintf(topicStatus,          sizeof(topicStatus),          "installation/%s/%s/status",    ZONE, chipIDStr);
    snprintf(topicAnnounce,        sizeof(topicAnnounce),        "installation/%s/%s/announce",  ZONE, chipIDStr);
    snprintf(topicTelemetry,       sizeof(topicTelemetry),       "installation/%s/%s/telemetry", ZONE, chipIDStr);
    snprintf(topicCmdPrefix,       sizeof(topicCmdPrefix),       "installation/%s/%s/cmd/", ZONE, chipIDStr);
    snprintf(topicBroadcastPrefix, sizeof(topicBroadcastPrefix), "installation/broadcast/%s/cmd/", DEVICE_TYPE);

    Serial.print("Chip ID: "); Serial.print(chipIDStr);
    Serial.print(" | Zone: "); Serial.print(ZONE);
    Serial.print(" | Type: "); Serial.print(DEVICE_TYPE);
    Serial.print(" | FW: "); Serial.println(FW_VERSION);

    pinMode(LED_PIN, OUTPUT);
    digitalWrite(LED_PIN, LED_OFF);

    mqttClient.setBufferSize(MQTT_BUFFER_SIZE);
    mqttClient.setServer(MQTT_BROKER, MQTT_PORT);
    mqttClient.setCallback(mqttCallback);

    wifiConnected = tryConnectWiFi();
    mqttConnected = tryConnectMQTT();
    lastRetryMs   = millis();
    wifiChangedMs = millis();
}

// ── tick (call in loop()) ───────────────────────────────────────────────
// Never waits for wifi. The MQTT connection still does: a moment when the
// broker answers, some seconds when wifi is up but the broker isn't.
void tickNetwork() {
    static bool wasDown = false;

    bool wifiBack = tickWiFi();
    // With wifi down the old socket can still look open; publishing into it
    // would fill its buffer and then block.
    mqttConnected = wifiConnected && mqttClient.connected();

    if (!wifiConnected) {
        wasDown = true;
        digitalWrite(LED_PIN, (millis() / 200) % 2);
        return;
    }

    if (!mqttConnected) {
        wasDown = true;
        digitalWrite(LED_PIN, (millis() / 500) % 2);
        if (!wifiBack && millis() - lastRetryMs < RETRY_INTERVAL_MS) return;
        mqttConnected = tryConnectMQTT();
        lastRetryMs   = millis();
        if (!mqttConnected) return;
    }

    if (wasDown) {
        wasDown = false;
        digitalWrite(LED_PIN, ledActive ? LED_ON : LED_OFF);  // stop the blinking
    }

    mqttClient.loop();
}

// ── telemetry ────────────────────────────────────────────────────────────
void publishTelemetry(JsonDocument& doc) {
    if (!mqttConnected) return;
    if (millis() - lastTelemetryPub < PUBLISH_INTERVAL_MS) return;

    doc["wifi_rssi"] = WiFi.RSSI();
    doc["millis"] = millis();
    doc["status_led"] = ledActive ? 1 : 0;

    // Sized generously above what today's largest telemetry doc (polargraph:
    // 8 numeric fields + these 3) needs. serializeJson()'s array overload is
    // overflow-safe (never writes past buf, always null-terminates) but will
    // silently produce truncated/invalid JSON if the doc outgrows this —
    // it returns the number of bytes that *would* have been written, so a
    // return >= sizeof(buf) means it happened.
    char buf[320];
    size_t n = serializeJson(doc, buf);
    if (n >= sizeof(buf)) {
        Serial.println("WARNING: telemetry payload truncated, buf[] too small — increase it in device_base.h");
        return;  // don't publish garbage JSON the backend can't parse
    }
    mqttClient.publish(topicTelemetry, buf);  // not retained — changes too fast to be worth it
    delay(1);
    lastTelemetryPub = millis();
}

// ── device-to-device broadcast ──────────────────────────────────────────
// Lets a device trigger every device of a given type directly, without
// going through the brain at all — e.g. an LDR node calling
//   publishBroadcastCommand("actuator.speaker", "play_sound", doc);
// when it reads too much light.
void publishBroadcastCommand(const char* targetType, const char* capability, JsonDocument& paramsDoc) {
    if (!mqttConnected) return;
    char topic[96];
    snprintf(topic, sizeof(topic), "installation/broadcast/%s/cmd/%s", targetType, capability);
    char buf[128];
    serializeJson(paramsDoc, buf);
    mqttClient.publish(topic, buf);
}

#endif
