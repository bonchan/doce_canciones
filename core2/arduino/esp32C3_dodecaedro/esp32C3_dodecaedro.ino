// bichito dodecaedro — one light sensor (LDR) plays a speaker, and five
// PL9823 LEDs turn through the rainbow: more light = higher pitch, brighter
// and faster colours. In the dark it goes quiet and glows dimly.
//
// Ported from C01/bichito_dodecaedro.

#include <FastLED.h>

// ── device identity ─────────────────────────────────────────────────────
// Same type as esp32C3_vertical, so it opens the same dashboard page, and the
// telemetry uses that page's names. This one has no settings to change.
#define DEVICE_TYPE "bicho"
#define SCRIPT_NAME "bichito_dodecaedro"
#define CAPS_PUBLISHES "[\"raw1\",\"light1\",\"amp\",\"hz\",\"leds\"]"
#define CAPS_SUBSCRIBES "[\"IDENTIFY\"]"

const char* ZONE = "entrance";

#include "../device_base.h"

// ── pins ────────────────────────────────────────────────────────────────
const int LDR_PIN     = 2;
const int SPEAKER_PIN = 3;
const int DATA_PIN    = 4;

// ── behaviour ───────────────────────────────────────────────────────────
// The sensor reads low with light and high in the dark.
const int ADC_MAX = 4095;

const int HZ_BRIGHT = 2000;
const int HZ_DARK   = 20;
const int HZ_JITTER = 20;   // random wobble around the pitch
const int HZ_SILENT = 100;  // at this pitch or below it doesn't sound

const int BRIGHTNESS_BRIGHT = 255;
const int BRIGHTNESS_DARK   = 25;
const int BRIGHTNESS_SILENT = 15;

const int HUE_SPEED_BRIGHT = 20;  // hue change per step
const int HUE_SPEED_DARK   = 1;
const int HUE_SPREAD       = 50;  // hue difference between one LED and the next

const unsigned long STEP_MS        = 20;  // while it sounds: a new pitch this often
const unsigned long STEP_SILENT_MS = 6;

const int NUM_LEDS = 5;
CRGB leds[NUM_LEDS];

int  raw = ADC_MAX;
int  hz = 0;            // 0 = silent
bool sounding = false;

void playPitch(int freq) {
  // No duration on purpose: tone() with one puts every note in a queue, and
  // the sound ends up seconds behind the light. Like this each call replaces
  // the note before it.
  if (freq > HZ_SILENT) {
    tone(SPEAKER_PIN, freq);
    sounding = true;
    hz = freq;
  } else {
    if (sounding) noTone(SPEAKER_PIN);
    sounding = false;
    hz = 0;
  }
}

// reads the light, updates the sound and the LEDs
void updateBicho() {
  static uint8_t hue = 0;  // wraps around by itself

  raw = analogRead(LDR_PIN);
  playPitch(map(raw, 0, ADC_MAX, HZ_BRIGHT, HZ_DARK) + random(-HZ_JITTER, HZ_JITTER));

  fill_rainbow(leds, NUM_LEDS, hue, HUE_SPREAD);
  if (sounding) {
    FastLED.setBrightness(map(raw, 0, ADC_MAX, BRIGHTNESS_BRIGHT, BRIGHTNESS_DARK));
    hue += map(raw, 0, ADC_MAX, HUE_SPEED_BRIGHT, HUE_SPEED_DARK);
  } else {
    FastLED.setBrightness(BRIGHTNESS_SILENT);
    hue += 1;
  }
  FastLED.show();
}

void setup() {
  pinMode(LDR_PIN, INPUT);

  // before the network, which can take seconds: PL9823s light up on their own
  // when they get power
  FastLED.addLeds<PL9823, DATA_PIN, GRB>(leds, NUM_LEDS);
  FastLED.clear(true);

  setupNetwork();  // Serial + wifi + MQTT connect, LWT, retained status/announce
}

void loop() {
  tickNetwork();
  tickCommands();

  static unsigned long lastStepMs = 0;
  if (millis() - lastStepMs >= (sounding ? STEP_MS : STEP_SILENT_MS)) {
    lastStepMs = millis();
    updateBicho();
  }

  if (millis() - lastTelemetryPub >= PUBLISH_INTERVAL_MS) {
    JsonDocument doc;
    doc["raw1"]      = raw;
    doc["light1"]    = (ADC_MAX - raw) * 100 / ADC_MAX;  // %
    doc["amp"]       = sounding ? 100 : 0;  // the speaker is either on or off
    doc["hz"]        = hz;
    doc["leds"]      = NUM_LEDS;            // always lit, only the brightness changes
    doc["chip_temp"] = temperatureRead();
    publishTelemetry(doc);
  }

  delay(1);
}
