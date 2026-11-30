// ── polar_geometry.h · cords <-> position ──────────────────────────────────
// mm, seen from the front. (0, 0) is the pen when BOTH endstops are pressed ("home"), +x right, +y down.
//
// Each motor has a second spool on its axis that pulls the thing that presses its endstop, so an endstop
// means "this cord is as short as it gets": the radius of that motor (rl, rr). The pen can't enter the
// circle of that radius around each motor. The two circles cross at home, and what's left to draw on is
// the space below them, a cone with its tip at home:
//
//        (L)-----------------(R)       motors
//          \       home     /
//   dead    '.      /\    .'   dead
//             `-..-'  `..'
//            drawable below
//
// The gondola hangs from two points `w` apart and is taken as always level, so sliding both motors in by
// w/2 turns it into a single point hanging from two cords. The pen is `h` below those points, which only
// moves everything down.
//
// Cords are straight lines from axis to gondola. The thickness of the cord and how it wraps on the spool
// are left out on purpose: it never winds twice the same way.
//
// Same formulas as frontend/src/lib/polargraph.js.
#pragma once

#include "polar_config.h"

struct Geo {
  bool ok;
  float De;          // motor distance once slid in
  float x0, y0;      // home, from the left motor
  float xmin, xmax;  // sides
  float clr;         // clearance really used: cfg.clr, or more if the switches need more to let go
};

Geo geo;
float releaseMm = 0;  // what the switches needed to let go, measured when homing

void geoUpdate() {
  geo.ok = false;
  // in steps of 5 mm: each homing measures the switches a bit different, and the line can't change size for that
  geo.clr = fmaxf(cfg.clr, releaseMm > 0 ? ceilf((releaseMm + 3) / 5) * 5 : 0.0f);
  geo.De = cfg.D - cfg.w;
  if (geo.De < 10) return;
  geo.x0 = (cfg.rl * cfg.rl - cfg.rr * cfg.rr + geo.De * geo.De) / (2 * geo.De);
  float y2 = cfg.rl * cfg.rl - geo.x0 * geo.x0;
  if (!(y2 >= 25)) return;  // the circles don't cross: with these radii the cords can't reach the gondola
  geo.y0 = sqrtf(y2);
  geo.xmin = -geo.x0 - cfg.w / 2 + cfg.side;
  geo.xmax = geo.De - geo.x0 + cfg.w / 2 - cfg.side;
  geo.ok = geo.xmin < geo.xmax;
}

void toCords(float x, float y, float &l, float &r) {
  l = hypotf(geo.x0 + x, geo.y0 + y);
  r = hypotf(geo.De - geo.x0 - x, geo.y0 + y);
}

void toXY(float l, float r, float &x, float &y) {
  float X = (l * l - r * r + geo.De * geo.De) / (2 * geo.De);
  float y2 = l * l - X * X;
  x = X - geo.x0;
  y = (y2 > 0 ? sqrtf(y2) : 0) - geo.y0;
}

// No cord gets shorter than its radius plus the clearance. A move that would cross the dead zone slides
// along the edge of the circle instead.
void clampCords(float &l, float &r) {
  l = fmaxf(l, cfg.rl + geo.clr);
  r = fmaxf(r, cfg.rr + geo.clr);
}

// Can the pen draw here? tol: mm of slack against the clearance.
bool reachable(float x, float y, float tol) {
  if (!geo.ok || x < geo.xmin - 0.5f || x > geo.xmax + 0.5f || y > cfg.bottom + 0.5f || y < -geo.y0 + 20) return false;
  float l, r;
  toCords(x, y, l, r);
  return l >= cfg.rl + geo.clr - tol && r >= cfg.rr + geo.clr - tol;
}
