// bicho — two light sensors (LDR) play a synth voice, and seven LEDs follow
// the sound: more light = louder and higher.
//
// Everything about how it reacts is a setting: changed from the bicho page in
// the dashboard, kept in flash, published retained on .../config.

// ── device identity ─────────────────────────────────────────────────────
#define DEVICE_TYPE "bicho"
#define SCRIPT_NAME "bichito_vertical"
#define CAPS_PUBLISHES "[\"raw1\",\"raw2\",\"light1\",\"light2\",\"amp\",\"hz\",\"leds\",\"test\"]"
#define CAPS_SUBSCRIBES "[\"IDENTIFY\",\"CONFIG\",\"TEST\",\"RESET\"]"

// the config doesn't fit in the default 512-byte MQTT buffer
#define MQTT_BUFFER_SIZE 1024

const char* ZONE = "entrance";

#include "../device_base.h"
#include <Preferences.h>
#include <driver/i2s.h>
#include <math.h>

// ── pins ────────────────────────────────────────────────────────────────
const int LDR_PIN_1 = 2;
const int LDR_PIN_2 = 4;
const int I2S_BCLK  = 0;
const int I2S_LRC   = 1;
const int I2S_DOUT  = 3;

// Three of these pins have another job while the board starts:
//   GPIO9      BOOT pin: if its LED pulls it low at power-up, the board waits
//              to be flashed instead of running
//   GPIO20/21  the UART's RX/TX: the LED on 21 can flicker with the boot log
const int NUM_LEDS = 7;
const int ledPins[NUM_LEDS] = {5, 6, 7, 9, 10, 20, 21};

// ── settings ────────────────────────────────────────────────────────────
// All plain ints, listed once in SETTINGS below: loading, saving, publishing,
// CONFIG and RESET all go through that table. To add one, put it in Config
// and in the table (and on the page: BichoPage.jsx has the same ranges).
enum { MIX_MAX, MIX_AVERAGE, MIX_SPLIT };
enum { LED_BAR, LED_ALL, LED_ON_ALWAYS, LED_OFF_ALWAYS };

struct Config {
  // sensors: `dark` and `bright` are the raw readings (0..4095) that count as
  // no light and full light. dark > bright is fine: the sensor is wired the
  // other way round.
  int on1, dark1, bright1;
  int on2, dark2, bright2;
  int mix;       // MIX_MAX: the brighter one plays, MIX_AVERAGE: both together,
                 // MIX_SPLIT: sensor 1 = pitch, sensor 2 = loudness
  int smooth;    // ms, evens out the light readings
  int thr;       // % of light below which it's silent

  // voice
  int mute;
  int vol;       // % of full scale
  int curve;     // loudness = light ^ (curve / 100)
  int fade;      // ms, how fast the loudness follows
  int scale;     // see SCALES
  int root;      // lowest note, MIDI number (45 = A2, 110 Hz)
  int oct;       // octaves from the darkest to the brightest note
  int glide;     // ms, slide from one note to the next
  int harm;      // harmonics: 1 = pure sine, 6 = brightest
  int echo;      // % of echo in the mix
  int echofb;    // % of the echo fed back into itself
  int echoms;    // ms between repeats

  int led;       // LED_BAR: level meter, LED_ALL: all on while it sounds, ...
};
Config cfg;

struct Setting {
  const char* key;  // same name in flash, in CONFIG and in .../config
  int* value;
  int def, min, max;
};
const Setting SETTINGS[] = {
  {"on1",     &cfg.on1,     1,    0, 1},
  {"dark1",   &cfg.dark1,   2200, 0, 4095},
  {"bright1", &cfg.bright1, 3600, 0, 4095},
  {"on2",     &cfg.on2,     1,    0, 1},
  {"dark2",   &cfg.dark2,   50,   0, 4095},
  {"bright2", &cfg.bright2, 4095, 0, 4095},
  {"mix",     &cfg.mix,     MIX_MAX, 0, 2},
  {"smooth",  &cfg.smooth,  0,    0, 3000},
  {"thr",     &cfg.thr,     20,   0, 95},
  {"mute",    &cfg.mute,    0,    0, 1},
  {"vol",     &cfg.vol,     18,   0, 100},
  {"curve",   &cfg.curve,   200,  30, 400},
  {"fade",    &cfg.fade,    23,   5, 3000},
  {"scale",   &cfg.scale,   0,    0, 5},
  {"root",    &cfg.root,    45,   33, 69},
  {"oct",     &cfg.oct,     3,    1, 4},
  {"glide",   &cfg.glide,   30,   1, 3000},
  {"harm",    &cfg.harm,    6,    1, 6},
  {"echo",    &cfg.echo,    25,   0, 100},
  {"echofb",  &cfg.echofb,  40,   0, 90},
  {"echoms",  &cfg.echoms,  93,   10, 370},
  {"led",     &cfg.led,     LED_BAR, 0, 3},
};

Preferences prefs;

void setDefaults() {
  for (const Setting& s : SETTINGS) *s.value = s.def;
}

void loadSettings() {
  prefs.begin("bicho", false);
  for (const Setting& s : SETTINGS) {
    int v = prefs.getInt(s.key, s.def);
    *s.value = constrain(v, s.min, s.max);
  }
}

// writes only what changed, the flash wears out
void saveSettings() {
  for (const Setting& s : SETTINGS) {
    if (prefs.getInt(s.key, s.def) != *s.value) prefs.putInt(s.key, *s.value);
  }
}

// ── notes ───────────────────────────────────────────────────────────────
// Semitones above the root within one octave. The last scale is empty: the
// pitch slides freely, without steps.
struct Scale {
  int n;
  int steps[12];
};
const Scale SCALES[] = {
  {5,  {0, 3, 5, 7, 10}},                         // 0 minor pentatonic
  {5,  {0, 2, 4, 7, 9}},                          // 1 major pentatonic
  {7,  {0, 2, 3, 5, 7, 8, 10}},                   // 2 minor
  {7,  {0, 2, 4, 5, 7, 9, 11}},                   // 3 major
  {12, {0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11}},   // 4 chromatic
  {0,  {}},                                       // 5 free
};

// frequency for x = 0..1, from the root up to the same note `oct` octaves up
float noteHz(float x) {
  static int idx = 0;
  const Scale& s = SCALES[cfg.scale];
  int octaves = cfg.oct;
  float semis;
  if (s.n == 0) {
    semis = x * octaves * 12;
  } else {
    // Keep the note until the light is clearly past the halfway point to the
    // next one, or it would tremble between the two.
    float p = x * s.n * octaves;
    if (fabsf(p - idx) > 0.6f) idx = (int)(p + 0.5f);
    semis = 12 * (idx / s.n) + s.steps[idx % s.n];
  }
  return 440.0f * powf(2.0f, (cfg.root + semis - 69) / 12.0f);
}

// ── audio ───────────────────────────────────────────────────────────────
// Its own task: device_base.h blocks loop() for seconds while it looks for
// the wifi, and the bicho must keep playing through that. The task is the
// only one touching the sensors, the I2S and the LEDs. loop() changes `cfg`,
// one int at a time, and reads the values below for telemetry.
//
// The C3 has no hardware floats, so those are used once per block and the
// per-sample work is all integer (Q15: 32767 = 1.0).
const int SAMPLE_RATE = 22050;
const int BLOCK = 128;
const float BLOCK_MS = BLOCK * 1000.0f / SAMPLE_RATE;

const int TABLE_BITS = 8;
const int TABLE_SIZE = 1 << TABLE_BITS;
int16_t sineTable[TABLE_SIZE + 1];

// harmonics 1..6, roughly 1/n
const int NUM_HARMONICS = 6;
const float HARM_AMP[NUM_HARMONICS] = {1.0f, 0.50f, 0.33f, 0.25f, 0.20f, 0.16f};

const int ECHO_LEN = 8192;  // samples, a power of two; 371 ms
int16_t echoBuf[ECHO_LEN];

volatile int   raw1 = 0, raw2 = 0;            // ADC, 0..4095
volatile float light1 = 0, light2 = 0;        // calibrated, 0..1
volatile float ampNow = 0;                    // loudness, 0..1, before volume and mute
volatile float hzNow = 110;
volatile int   ledsLit = 0;

// TEST: this light instead of the sensors', until testUntil
volatile bool     testing = false;
volatile float    testLight = 0;
volatile uint32_t testUntil = 0;

bool i2sOk = false;

void setupI2S() {
  i2s_config_t conf = {
    .mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_TX),
    .sample_rate = SAMPLE_RATE,
    .bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT,
    .channel_format = I2S_CHANNEL_FMT_ONLY_LEFT,
    .communication_format = I2S_COMM_FORMAT_STAND_I2S,
    .intr_alloc_flags = ESP_INTR_FLAG_LEVEL1,
    .dma_buf_count = 8,
    .dma_buf_len = 64,
    .use_apll = false,
    .tx_desc_auto_clear = true,
  };
  i2s_pin_config_t pins = {
    .mck_io_num = I2S_PIN_NO_CHANGE,  // left out it means GPIO0, which is BCLK
    .bck_io_num = I2S_BCLK,
    .ws_io_num = I2S_LRC,
    .data_out_num = I2S_DOUT,
    .data_in_num = I2S_PIN_NO_CHANGE,
  };
  i2sOk = i2s_driver_install(I2S_NUM_0, &conf, 0, NULL) == ESP_OK
       && i2s_set_pin(I2S_NUM_0, &pins) == ESP_OK;
}

void setupLeds() {
  for (int i = 0; i < NUM_LEDS; i++) {
    pinMode(ledPins[i], OUTPUT);
    digitalWrite(ledPins[i], LOW);
  }
}

int readLdr(int pin) {
  int sum = 0;
  for (int i = 0; i < 4; i++) sum += analogRead(pin);
  return sum / 4;
}

float calibrated(int raw, int dark, int bright) {
  if (bright == dark) return 0;
  float x = (float)(raw - dark) / (bright - dark);
  return constrain(x, 0.0f, 1.0f);
}

// how much of the way to its target a value moves in one block
float follow(int ms) {
  return ms > 0 ? 1.0f - expf(-BLOCK_MS / ms) : 1.0f;
}

int16_t clip(int32_t x) {
  return x > 32767 ? 32767 : x < -32768 ? -32768 : x;
}

// light above the threshold, 0..1
float overThreshold(float light) {
  float thr = cfg.thr / 100.0f;
  return light > thr ? (light - thr) / (1.0f - thr) : 0.0f;
}

// reads the sensors, returns the light (0..1) for the pitch and the loudness
void readLight(float& pitch, float& loud) {
  raw1 = readLdr(LDR_PIN_1);
  raw2 = readLdr(LDR_PIN_2);
  float k = follow(cfg.smooth);
  light1 = light1 + (calibrated(raw1, cfg.dark1, cfg.bright1) - light1) * k;
  light2 = light2 + (calibrated(raw2, cfg.dark2, cfg.bright2) - light2) * k;

  if (testing && (int32_t)(testUntil - millis()) <= 0) testing = false;
  if (testing) {
    pitch = loud = testLight;
    return;
  }

  // a sensor that's off counts as dark
  float a = cfg.on1 ? light1 : 0.0f;
  float b = cfg.on2 ? light2 : 0.0f;
  if (cfg.mix == MIX_SPLIT) {
    pitch = a;
    loud = b;
  } else if (cfg.mix == MIX_AVERAGE && cfg.on1 && cfg.on2) {
    pitch = loud = (a + b) / 2;
  } else {
    pitch = loud = max(a, b);
  }
}

void updateLeds() {
  int lit = 0;
  switch (cfg.led) {
    case LED_BAR:       lit = (int)(ampNow * NUM_LEDS + 0.5f); break;
    case LED_ALL:       lit = ampNow > 0.02f ? NUM_LEDS : 0; break;
    case LED_ON_ALWAYS: lit = NUM_LEDS; break;
  }
  for (int i = 0; i < NUM_LEDS; i++) digitalWrite(ledPins[i], i < lit ? HIGH : LOW);
  ledsLit = lit;
}

uint32_t phaseStep(float hz) {
  return (uint32_t)(hz / SAMPLE_RATE * 4294967296.0f);
}

void audioBlock() {
  static float targetHz = 110;
  static uint32_t phase = 0;
  static uint32_t step = phaseStep(110);
  static int32_t gain = 0;  // Q15 << 8
  static int echoPos = 0;
  static int16_t out[BLOCK];

  float pitch, loud;
  readLight(pitch, loud);

  float t = overThreshold(loud);
  float targetAmp = t > 0 ? powf(t, cfg.curve / 100.0f) : 0.0f;
  if (t > 0) targetHz = noteHz(overThreshold(pitch));  // silent: stay on the last note

  // nothing jumps: over the block, pitch and gain move in a straight line
  // from where they were to where they have to be
  hzNow = hzNow + (targetHz - hzNow) * follow(cfg.glide);
  ampNow = ampNow + (targetAmp - ampNow) * follow(cfg.fade);
  int32_t stepInc = ((int64_t)phaseStep(hzNow) - step) / BLOCK;
  int32_t gainEnd = cfg.mute ? 0 : (int32_t)(ampNow * cfg.vol / 100.0f * 32767) << 8;
  int32_t gainInc = (gainEnd - gain) / BLOCK;

  // harmonics that fit below the sample rate's limit, adding up to 1
  int32_t weight[NUM_HARMONICS];
  int harmonics = 0;
  float norm = 0;
  while (harmonics < cfg.harm && (harmonics == 0 || hzNow * (harmonics + 1) < SAMPLE_RATE * 0.45f)) {
    norm += HARM_AMP[harmonics++];
  }
  for (int h = 0; h < harmonics; h++) weight[h] = (int32_t)(HARM_AMP[h] / norm * 32767);

  int32_t wetMix = cfg.echo * 32767 / 100;
  int32_t dryMix = 32767 - wetMix;
  int32_t feedback = cfg.echofb * 32767 / 100;
  int delaySamples = min(cfg.echoms * SAMPLE_RATE / 1000, ECHO_LEN - 1);

  for (int i = 0; i < BLOCK; i++) {
    step += stepInc;
    phase += step;
    gain += gainInc;

    int32_t s = 0;
    for (int h = 0; h < harmonics; h++) {
      uint32_t ph = phase * (h + 1);  // wraps around, as it should
      int idx = ph >> (32 - TABLE_BITS);
      int32_t frac = (ph >> (32 - TABLE_BITS - 15)) & 0x7FFF;
      int32_t a = sineTable[idx];
      int32_t v = a + (((sineTable[idx + 1] - a) * frac) >> 15);
      s += (v * weight[h]) >> 15;
    }
    int32_t dry = (s * (gain >> 8)) >> 15;

    int32_t delayed = echoBuf[(echoPos - delaySamples) & (ECHO_LEN - 1)];
    echoBuf[echoPos] = clip(dry + ((delayed * feedback) >> 15));
    echoPos = (echoPos + 1) & (ECHO_LEN - 1);
    out[i] = clip((dry * dryMix + delayed * wetMix) >> 15);
  }

  if (i2sOk) {
    size_t written;
    i2s_write(I2S_NUM_0, out, sizeof(out), &written, portMAX_DELAY);  // waits: sets the pace
  } else {
    vTaskDelay(pdMS_TO_TICKS(6));
  }
  updateLeds();
}

void audioTask(void*) {
  for (;;) audioBlock();
}

// ── config topic (retained) ─────────────────────────────────────────────
// installation/<zone>/<chip>/config, shows up as node.config on the page:
// every key in SETTINGS. Changes that come while dragging a slider are
// published once they've been quiet for CONFIG_QUIET_MS.
const unsigned long CONFIG_QUIET_MS = 250;
bool configDue = false;
unsigned long lastChangeMs = 0;

void publishConfig() {
  configDue = false;
  if (!mqttClient.connected()) return;  // onConnected() will publish it

  JsonDocument doc;
  for (const Setting& s : SETTINGS) doc[s.key] = *s.value;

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

void tickConfig() {
  if (configDue && millis() - lastChangeMs >= CONFIG_QUIET_MS) publishConfig();
}

// device_base.h calls this after every (re)connect
void onConnected() {
  publishConfig();
}

// ── commands (MQTT) ─────────────────────────────────────────────────────
//   CONFIG {"vol": 30, ...}    any subset of SETTINGS, out of range values are
//                              clamped. Applied at once and saved, unless
//                              "save" is 0: then only until it restarts (or
//                              until the next CONFIG that saves).
//   TEST   {"light": 0..100, "ms": 4000}
//                              play as if there was this much light; ms 0 stops
//   RESET  {}                  every setting back to its default, saved
void onCommand(const char* cmd, JsonObject params) {
  if (strcmp(cmd, "CONFIG") == 0) {
    for (const Setting& s : SETTINGS) {
      if (!params[s.key].is<int>()) continue;
      int v = params[s.key].as<int>();
      *s.value = constrain(v, s.min, s.max);
    }
    if ((params["save"] | 1) != 0) saveSettings();
    configDue = true;
    lastChangeMs = millis();
  } else if (strcmp(cmd, "TEST") == 0) {
    int light = params["light"] | 60;
    int ms = params["ms"] | 4000;
    testLight = constrain(light, 0, 100) / 100.0f;
    testUntil = millis() + constrain(ms, 0, 60000);
    testing = ms > 0;
  } else if (strcmp(cmd, "RESET") == 0) {
    setDefaults();
    saveSettings();
    publishConfig();
  }
}

void setup() {
  loadSettings();
  for (int i = 0; i <= TABLE_SIZE; i++)
    sineTable[i] = (int16_t)lroundf(32767 * sinf(2.0f * (float)M_PI * i / TABLE_SIZE));

  setupLeds();
  setupI2S();
  xTaskCreate(audioTask, "audio", 4096, nullptr, 2, nullptr);  // playing from power-up, wifi or not

  setupNetwork();  // Serial + wifi + MQTT connect, LWT, retained status/announce/config
  setupLeds();     // again: Serial can take GPIO20/21 back
  if (!i2sOk) Serial.println("I2S failed to start: no sound");
}

void loop() {
  tickNetwork();
  tickCommands();
  tickConfig();

  if (millis() - lastTelemetryPub >= PUBLISH_INTERVAL_MS) {
    JsonDocument doc;
    doc["raw1"]      = raw1;
    doc["raw2"]      = raw2;
    doc["light1"]    = (int)(light1 * 100 + 0.5f);  // %, calibrated
    doc["light2"]    = (int)(light2 * 100 + 0.5f);
    doc["amp"]       = (int)(ampNow * 100 + 0.5f);  // %, before volume and mute
    doc["hz"]        = (int)(hzNow + 0.5f);
    doc["leds"]      = ledsLit;
    doc["test"]      = testing ? 1 : 0;
    doc["chip_temp"] = temperatureRead();
    publishTelemetry(doc);
  }

  delay(2);
}
