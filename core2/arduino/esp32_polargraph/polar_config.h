// ── polar_config.h · settings ──────────────────────────────────────────────
// Everything that can be set from the page, all in one table. Kept in flash as JSON text, so adding or
// removing a setting in a later version doesn't lose the rest. Published (retained) on .../config.
//
// Same keys, limits and defaults as PARAMS in frontend/src/lib/polargraph.js.
//
// Only loop() (core 1) changes cfg. The network task (core 0) reads it to publish and save it.
#pragma once

#include <Arduino.h>
#include <ArduinoJson.h>
#include <Preferences.h>

struct Config {
  // body, mm
  float D;         // between the two motor axes
  float w;         // between the two points the cords are tied to
  float h;         // pen tip below those points
  float rl, rr;    // the radii: length of each cord, spool to gondola, with its endstop pressed
  // area, mm
  float bottom;    // lowest the pen may go, down from home. Only a limit, not part of the geometry
  float side;      // how far from the vertical under each motor
  float clr;       // how far from the dead zone
  // motors
  float spl, spr;  // steps per mm of cord: 4096 / (π × spool diameter), 65.19 is 20 mm
  float dirl, dirr, swap;
  float rate;      // steps/s, never more than this while drawing
  float jog;       // steps/s by hand
  float acc;       // mm/s²
  // pen
  float up, down, penms;
  // sun
  float lat, lon, tz, face, mir, fit, scale, asp, cx;
  // live
  float speed, travel;
  float wait;         // minutes between lines, counted from when it gets to where it waits
  float park;         // where it waits: 0 where the line ended, 1 up at home, 2 where the next one starts
  float hours;        // 1: only works between open and close (minutes of the day), 0: always
  float open, close;
  float late;         // a line half done at closing time: 0 finish it, 1 leave it there
  float rehome, simx, boot;
  float keep;         // motors when still: 0 no current, so they don't heat, 1 powered, holding
  // the paper, mm: only drawn on the page, as a reference. Kept here so every page shows the same one
  float paper;        // 1 shown
  float pw, ph;       // width, height. Centred between the motors
  float pt;           // its top, down from the line between the motor axes
};

Config cfg;

struct Param {
  const char *key;
  float Config::*field;
  float lo, hi, def;
  bool body;  // changes where everything is: refused while something moves
};

const Param PARAMS[] = {
  {"D", &Config::D, 200, 8000, 1700, true},
  {"w", &Config::w, 0, 1000, 100, true},
  {"h", &Config::h, -500, 500, 100, true},
  {"rl", &Config::rl, 50, 8000, 838, true},
  {"rr", &Config::rr, 50, 8000, 838, true},
  {"bottom", &Config::bottom, 50, 6000, 1000, true},
  {"side", &Config::side, 0, 3000, 150, true},
  {"clr", &Config::clr, 0, 300, 15, true},
  {"spl", &Config::spl, 1, 1000, 65.19, true},
  {"spr", &Config::spr, 1, 1000, 65.19, true},
  {"dirl", &Config::dirl, -1, 1, 1, true},
  {"dirr", &Config::dirr, -1, 1, 1, true},
  {"swap", &Config::swap, 0, 1, 0, true},
  {"rate", &Config::rate, 50, 2000, 800, false},
  {"jog", &Config::jog, 50, 2000, 600, false},
  {"acc", &Config::acc, 1, 500, 15, false},
  {"up", &Config::up, 0, 180, 50, false},
  {"down", &Config::down, 0, 180, 180, false},
  {"penms", &Config::penms, 0, 5000, 400, false},
  {"lat", &Config::lat, -90, 90, -38.9516, false},
  {"lon", &Config::lon, -180, 180, -68.0591, false},
  {"tz", &Config::tz, -12, 14, -3, false},
  {"face", &Config::face, 0, 2, 0, false},
  {"mir", &Config::mir, 0, 1, 0, false},
  {"fit", &Config::fit, 0, 1, 0, false},
  {"scale", &Config::scale, 0.1, 1, 1, false},
  {"asp", &Config::asp, 0.3, 5, 1, false},
  {"cx", &Config::cx, -3000, 3000, 0, false},
  {"speed", &Config::speed, 0.5, 100, 8, false},
  {"travel", &Config::travel, 0.5, 100, 10, false},
  {"wait", &Config::wait, 0, 720, 5, false},
  {"park", &Config::park, 0, 2, 1, false},
  {"hours", &Config::hours, 0, 1, 1, false},
  {"open", &Config::open, 0, 1439, 600, false},
  {"close", &Config::close, 0, 1439, 1200, false},
  {"late", &Config::late, 0, 1, 0, false},
  {"rehome", &Config::rehome, 0, 100, 1, false},
  {"simx", &Config::simx, 1, 300, 30, false},
  {"boot", &Config::boot, 0, 1, 1, false},
  {"keep", &Config::keep, 0, 1, 0, false},
  {"paper", &Config::paper, 0, 1, 1, false},
  {"pw", &Config::pw, 10, 8000, 1000, false},
  {"ph", &Config::ph, 10, 8000, 700, false},
  {"pt", &Config::pt, 0, 8000, 500, false},
};
const int NPARAMS = sizeof(PARAMS) / sizeof(PARAMS[0]);

volatile bool cfgDirty = false;  // changed: save and publish (the network task does both)

int paramIndex(const char *key) {
  for (int i = 0; i < NPARAMS; i++) {
    if (strcmp(PARAMS[i].key, key) == 0) return i;
  }
  return -1;
}

// false if the value is out of range (and then nothing changes)
bool paramSet(int i, float v) {
  const Param &p = PARAMS[i];
  if (!(v >= p.lo && v <= p.hi)) return false;  // also refuses NaN
  if (p.field == &Config::dirl || p.field == &Config::dirr) v = v < 0 ? -1 : 1;
  cfg.*(p.field) = v;
  return true;
}

void configToJson(JsonDocument &doc) {
  for (int i = 0; i < NPARAMS; i++) {
    // through double and 4 decimals, so 65.19 doesn't come out as 65.190002
    doc[PARAMS[i].key] = round((double)(cfg.*(PARAMS[i].field)) * 10000.0) / 10000.0;
  }
}

void configLoad() {
  for (int i = 0; i < NPARAMS; i++) cfg.*(PARAMS[i].field) = PARAMS[i].def;
  Preferences prefs;
  if (!prefs.begin("polargraph", true)) return;  // nothing saved yet
  String text = prefs.getString("cfg", "");
  prefs.end();
  JsonDocument doc;
  if (text.length() == 0 || deserializeJson(doc, text)) return;
  for (JsonPair kv : doc.as<JsonObject>()) {
    int i = paramIndex(kv.key().c_str());
    if (i >= 0) paramSet(i, kv.value().as<float>());
  }
}

void configSave() {
  JsonDocument doc;
  configToJson(doc);
  String text;
  serializeJson(doc, text);
  Preferences prefs;
  prefs.begin("polargraph", false);
  prefs.putString("cfg", text);
  prefs.end();
}
