// ── polar_sun.h · the line of the day ──────────────────────────────────────
// Where the sun is (NOAA's formulas, ~0.02° off at most), from sunrise to sunset, placed on the wall so
// that it stays out of the dead zone. Same formulas as frontend/src/lib/polargraph.js.
//
// The size: the horizon is the bottom, and it's `k` mm per degree. k is the biggest that keeps every
// point reachable, for every day of the year (fit 0: same scale all year, so days can be compared) or
// only for today (fit 1). Then cfg.scale makes it smaller.
#pragma once

#include "polar_geometry.h"

const double RAD = 3.14159265358979323846 / 180.0;
const int FIT_N = 96;      // pieces in the lines only used to find the size
const int FIT_YEAR = 2026;

struct SunPos {
  double az, el, eot, dec;  // degrees (0 = north, 90 = east), eot in minutes
};

SunPos sunPos(double t, double lat, double lon) {
  double T = (t / 86400.0 + 2440587.5 - 2451545.0) / 36525.0;
  double L0 = (280.46646 + T * (36000.76983 + T * 0.0003032)) * RAD;
  double M = (357.52911 + T * (35999.05029 - 0.0001537 * T)) * RAD;
  double e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);
  double C = (sin(M) * (1.914602 - T * (0.004817 + 0.000014 * T)) + sin(2 * M) * (0.019993 - 0.000101 * T) + sin(3 * M) * 0.000289) * RAD;
  double om = (125.04 - 1934.136 * T) * RAD;
  double lam = L0 + C - (0.00569 + 0.00478 * sin(om)) * RAD;
  double ep = (23.43929 - 0.0130042 * T + 0.00256 * cos(om)) * RAD;
  double dec = asin(sin(ep) * sin(lam));
  double y = tan(ep / 2) * tan(ep / 2);
  SunPos s;
  s.eot = (4.0 / RAD) * (y * sin(2 * L0) - 2 * e * sin(M) + 4 * e * y * sin(M) * cos(2 * L0) - 0.5 * y * y * sin(4 * L0) - 1.25 * e * e * sin(2 * M));
  double minutes = fmod(fmod(t, 86400.0) / 60.0 + s.eot + 4.0 * lon, 1440.0);
  if (minutes < 0) minutes += 1440.0;
  double ha = (minutes / 4.0 - 180.0) * RAD;
  double la = lat * RAD;
  s.el = asin(sin(la) * sin(dec) + cos(la) * cos(dec) * cos(ha)) / RAD;
  s.az = atan2(sin(ha), cos(ha) * sin(la) - tan(dec) * cos(la)) / RAD + 180.0;
  s.dec = dec / RAD;
  return s;
}

// Days since 1970 of a calendar date.
long dayNumber(int y, int m, int d) {
  y -= m <= 2;
  long era = (y >= 0 ? y : y - 399) / 400;
  long yoe = y - era * 400;
  long doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
  long doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  return era * 146097 + doe - 719468;
}

// The day it is now at the installation.
long todayNumber(double now) {
  return (long)floor((now + cfg.tz * 3600.0) / 86400.0);
}

struct SunDay {
  bool up;           // false: the sun doesn't rise that day
  double rise, set;  // unix seconds
  double centre;     // azimuth straight ahead: north or south
};

// Between a moment it's up and one it's down, when does it cross the horizon?
double sunCrossing(double upAt, double downAt) {
  if (sunPos(downAt, cfg.lat, cfg.lon).el > 0) return downAt;  // midnight sun: the whole day
  for (int i = 0; i < 24; i++) {
    double m = (upAt + downAt) / 2;
    if (sunPos(m, cfg.lat, cfg.lon).el > 0) upAt = m;
    else downAt = m;
  }
  return upAt;
}

SunDay sunDay(long day) {
  SunDay d;
  double noon = day * 86400.0 - cfg.tz * 3600.0 + 43200.0 + (cfg.tz * 15.0 - cfg.lon) * 240.0;
  noon -= sunPos(noon, cfg.lat, cfg.lon).eot * 60.0;
  SunPos n = sunPos(noon, cfg.lat, cfg.lon);
  d.up = n.el > 0;
  if (!d.up) return d;
  d.rise = sunCrossing(noon, noon - 43200.0);
  d.set = sunCrossing(noon, noon + 43200.0);
  d.centre = cfg.face == 1 ? 0 : cfg.face == 2 ? 180 : n.dec > cfg.lat ? 0 : 180;
  return d;
}

// Point i of n of that day, relative to straight ahead (+ = to your right).
void sunPoint(const SunDay &d, int i, int n, float &az, float &el) {
  SunPos s = sunPos(d.rise + (d.set - d.rise) * i / n, cfg.lat, cfg.lon);
  az = fmod(s.az - d.centre + 540.0, 360.0) - 180.0;
  el = s.el > 0 ? s.el : 0;
}

// Onto the wall.
void sunPlace(float k, float az, float el, float &x, float &y) {
  x = cfg.cx + k * az * (cfg.mir > 0.5f ? -1 : 1);
  y = cfg.bottom - k * cfg.asp * el;
}

// The most mm per degree that keeps these points reachable. Starts from `k`, the most the points checked
// before allow, so going through several days is just calling it again.
float fitDay(const SunDay &d, float k) {
  static float az[FIT_N + 1], el[FIT_N + 1];
  for (int i = 0; i <= FIT_N; i++) sunPoint(d, i, FIT_N, az[i], el[i]);
  float lo = 0, hi = k;
  for (int it = 0; it <= 24; it++) {
    float m = it == 0 ? hi : (lo + hi) / 2;  // maybe it fits as it is
    bool ok = true;
    for (int i = 0; i <= FIT_N && ok; i++) {
      float x, y;
      sunPlace(m, az[i], el[i], x, y);
      ok = reachable(x, y, 0);
    }
    if (ok && it == 0) return hi;
    if (ok) lo = m;
    else hi = m;
  }
  return lo;
}

// mm per degree for that day's line. Takes about half a second for the whole year, so it's only worked
// out again when the day, a setting or the clearance (homing can change it) does.
float sunScale(long day, uint32_t version) {
  static long lastDay = -1;
  static uint32_t lastVersion = 0xFFFFFFFF;
  static float lastK = 0, lastClr = -1;
  if (lastVersion == version && lastClr == geo.clr && (cfg.fit < 0.5f || lastDay == day)) return lastK;
  float k = 60;
  if (cfg.fit > 0.5f) {
    k = fitDay(sunDay(day), k);
  } else {
    for (int m = 1; m <= 12; m++) {
      SunDay d = sunDay(dayNumber(FIT_YEAR, m, 21));  // both solstices are the 21st
      if (d.up) k = fitDay(d, k);
    }
  }
  lastDay = day;
  lastVersion = version;
  lastClr = geo.clr;
  lastK = k * cfg.scale;
  return lastK;
}
