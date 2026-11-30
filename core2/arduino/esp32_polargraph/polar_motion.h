// ── polar_motion.h · motors, endstops, pen, homing, following a path ───────
// Everything here runs in loop() (core 1) and never blocks: each part has a tick that does what is due
// and returns.
//
// ── motors ────────────────────────────────────────────────────────────────
// Each motor's position is `u`: steps of cord let out since its endstop. 0 = endstop, + = longer cord,
// so the cord is always radius + u / steps per mm. On this rig the + direction of the old AccelStepper
// code WINDS (that's what reached the endstops), so letting out is the other way: see Axis::step().
//
// Both motors move together: a segment (~1 mm of path) is a number of steps for each, interleaved so both
// finish at the same time. Steps are never sent in a burst to catch up after a delay (a motor can't follow
// that and loses them): the segment just takes longer.
//
// ── dry run ───────────────────────────────────────────────────────────────
// With `dry` on, steps are only counted, the pen isn't moved, the endstops are the numbers (pressed when
// u reaches 0) and the clock runs cfg.simx times faster. Everything above doesn't notice.
#pragma once

#include <ESP32Servo.h>
#include <esp_timer.h>
#include "polar_sun.h"

// ── clock ─────────────────────────────────────────────────────────────────
bool dry = false;
int64_t vnow = 0;  // microseconds. The only clock the movement uses

void clockTick() {
  static int64_t last = 0;
  int64_t real = esp_timer_get_time();
  if (last == 0) last = real;
  int64_t passed = real - last;
  last = real;
  vnow += dry ? (int64_t)(passed * cfg.simx) : passed;
}

// Steps to do now for something that steps every `period` µs: 0 or 1, or as many as the fast clock of a
// dry run needs. `due` is when the next one goes.
int stepsDue(int64_t &due, int64_t period) {
  if (vnow < due) return 0;
  if (!dry) {
    due += period;
    if (due <= vnow) due = vnow + period;  // late: don't catch up
    return 1;
  }
  int64_t n = (vnow - due) / period + 1;
  if (n > 5000) n = 5000;
  due += n * period;
  return (int)n;
}

// ── motors ────────────────────────────────────────────────────────────────
// Half steps of a 28BYJ-48 on a ULN2003: bit 0 = IN1 ... bit 3 = IN4. Same order AccelStepper used.
const uint8_t HALF_STEPS[8] = {1, 3, 2, 6, 4, 12, 8, 9};

struct Axis {
  const uint8_t *in;   // IN1..IN4
  uint8_t endPin;      // normally closed to GND: HIGH = pressed (or a cut wire)
  bool isLeft;
  volatile long u = 0;
  volatile bool pressed = false;
  volatile bool powered = false;  // its coils have current
  uint8_t phase = 0;
  bool raw = false;
  int64_t rawAt = 0;

  float spmm() const { return isLeft ? cfg.spl : cfg.spr; }
  float radius() const { return isLeft ? cfg.rl : cfg.rr; }
  float cord() const { return radius() + u / spmm(); }
  long steps(float mm) const { return lroundf(mm * spmm()); }
  long stepsFor(float cordLength) const { return steps(cordLength - radius()); }

  void setup() {
    for (int i = 0; i < 4; i++) {
      pinMode(in[i], OUTPUT);
      digitalWrite(in[i], LOW);
    }
    pinMode(endPin, INPUT_PULLUP);
    powered = false;
  }

  void coils() {
    for (int i = 0; i < 4; i++) digitalWrite(in[i], (HALF_STEPS[phase] >> i) & 1 ? HIGH : LOW);
    powered = true;
  }

  // Gives the coils current again, where they were. true: they had none.
  bool wake() {
    if (powered) return false;
    coils();
    return true;
  }

  // No current: it doesn't heat. It keeps knowing where it is, and wakes up by itself to move.
  void release() {
    if (!powered) return;
    for (int i = 0; i < 4; i++) digitalWrite(in[i], LOW);
    powered = false;
  }

  // +1 lets cord out, -1 winds
  void step(int d) {
    u += d;
    if (dry) return;
    int winds = d < 0 ? 1 : -1;
    int dir = (isLeft ? cfg.dirl : cfg.dirr) < 0 ? -1 : 1;
    phase = (phase + winds * dir) & 7;
    coils();
  }

  // The switch, ignoring changes shorter than 3 ms (motor noise on its wires).
  void poll() {
    if (dry) {
      if (u <= 0) pressed = true;
      else if (u > steps(4)) pressed = false;  // a real one also needs a bit to let go
      return;
    }
    bool now = digitalRead(endPin) == HIGH;
    int64_t t = esp_timer_get_time();
    if (now != raw) {
      raw = now;
      rawAt = t;
    } else if (now != pressed && t - rawAt > 3000) {
      pressed = now;
    }
  }
};

Axis axisL, axisR;

void posXY(float &x, float &y) { toXY(axisL.cord(), axisR.cord(), x, y); }

// ── pen ───────────────────────────────────────────────────────────────────
// Going down it jumps most of the way and eases the last 90°, 10° at a time, so it doesn't hit the wall.
const int PEN_EASE = 90;
const int PEN_STEP = 10;
const int64_t PEN_STEP_US = 100000;
const int64_t PEN_JUMP_US = 150000;

Servo servo;
int penPos = -1;
volatile bool penDown = false;
uint8_t penPhase = 0;  // 0 still, 1 easing down, 2 settling
int64_t penDue = 0;

void penWrite(int pos) {
  penPos = pos;
  if (!dry) servo.write(pos);
}

void penSettle() {
  penPhase = 2;
  penDue = vnow + (int64_t)(cfg.penms * 1000);
}

void penGo(bool down) {
  int up = (int)cfg.up, dn = (int)cfg.down;
  if (!down) {
    bool was = penDown || penPos != up;
    penWrite(up);
    penDown = false;
    if (was) penSettle();
    else if (penPhase == 1) penPhase = 0;  // (if it's settling on its way up, let it finish)
    return;
  }
  if (penDown && penPhase == 0) return;
  int dir = dn > up ? 1 : -1;
  penWrite(dn - dir * min(PEN_EASE, abs(dn - up)));
  penDown = true;
  penPhase = 1;
  penDue = vnow + PEN_JUMP_US;
}

void penRaw(int pos) {
  penWrite(constrain(pos, 0, 180));
  penDown = penPos == (int)cfg.down;
  penSettle();
}

// true once the pen is where it was sent
bool penTick() {
  if (penPhase == 0) return true;
  if (vnow < penDue) return false;
  if (penPhase == 1) {
    int dn = (int)cfg.down;
    if (abs(dn - penPos) <= PEN_STEP) {
      penWrite(dn);
      penSettle();
    } else {
      penWrite(penPos + (dn > penPos ? PEN_STEP : -PEN_STEP));
      penDue = vnow + PEN_STEP_US;
    }
    return false;
  }
  penPhase = 0;
  return true;
}

// ── segments ──────────────────────────────────────────────────────────────
enum Tick : uint8_t { T_RUN, T_DONE, T_HIT };  // T_HIT: an endstop is in the way

struct Segment {
  long n = 0;       // ticks left
  long total = 0;
  long al = 0, ar = 0;  // steps of each motor, without sign
  int dl = 1, dr = 1;   // which way
  long el = 0, er = 0;
  int64_t period = 1000;
  int64_t due = 0;
} seg;

// To these motor positions, in `seconds` or as long as `maxRate` steps/s needs.
void segStart(long tl, long tr, float seconds, float maxRate) {
  long l = tl - axisL.u, r = tr - axisR.u;
  seg.al = labs(l);
  seg.ar = labs(r);
  seg.dl = l < 0 ? -1 : 1;
  seg.dr = r < 0 ? -1 : 1;
  seg.total = seg.n = max(seg.al, seg.ar);
  if (seg.n == 0) return;
  seg.el = seg.er = seg.total / 2;
  seg.period = (int64_t)fmaxf(seconds * 1e6f / seg.n, 1e6f / maxRate);
  if (seg.period < 1) seg.period = 1;
  if (seg.due < vnow) seg.due = vnow;
}

Tick segTick() {
  if (seg.n == 0) return T_DONE;
  int k = stepsDue(seg.due, seg.period);
  while (k-- > 0 && seg.n > 0) {
    seg.el -= seg.al;
    if (seg.el < 0) {
      seg.el += seg.total;
      if (seg.dl < 0 && axisL.pressed) return T_HIT;
      axisL.step(seg.dl);
    }
    seg.er -= seg.ar;
    if (seg.er < 0) {
      seg.er += seg.total;
      if (seg.dr < 0 && axisR.pressed) return T_HIT;
      axisR.step(seg.dr);
    }
    seg.n--;
  }
  return seg.n == 0 ? T_DONE : T_RUN;
}

// ── the points to go through ──────────────────────────────────────────────
const int RING = 512;
float ringX[RING], ringY[RING];
int ringHead = 0;
volatile int ringLen = 0;
uint32_t ringClears = 0;    // times it was emptied by something else than drawing it (see drawing.py)

bool ringPush(float x, float y) {
  if (ringLen >= RING) return false;
  int i = (ringHead + ringLen) % RING;
  ringX[i] = x;
  ringY[i] = y;
  ringLen = ringLen + 1;
  return true;
}

bool ringPop(float &x, float &y) {
  if (ringLen == 0) return false;
  x = ringX[ringHead];
  y = ringY[ringHead];
  ringHead = (ringHead + 1) % RING;
  ringLen = ringLen - 1;
  return true;
}

// ── following them ────────────────────────────────────────────────────────
// In straight lines, speeding up from the start and slowing down to the end and to every sharp corner.
const float SEG_MM = 1.0;
const float V0 = 2.0;          // mm/s a move starts and ends at
const float CORNER_COS = 0.87; // turns over ~30° are slowed down for
const float LOOKAHEAD = 80;    // mm
const float LIFT_RATE = 300;   // steps/s to leave the endstops

struct Follow {
  bool active = false;
  bool lifting = false;  // leaving the endstops first
  float x0, y0, x1, y1;  // the stretch it's on
  float len = 0, s = 0;
  float done = 0;        // mm since the last time it was slow
  float ahead = 0;       // mm after this stretch until it has to be slow
  float dx = 0, dy = 0;  // direction
  float vmax = 5;
} fo;

// How far can it go after (x, y), arriving with this direction, before a corner or the end.
float followAhead(float x, float y, float dx, float dy) {
  float sum = 0;
  for (int i = 0; i < ringLen && sum < LOOKAHEAD; i++) {
    int j = (ringHead + i) % RING;
    float ex = ringX[j] - x, ey = ringY[j] - y;
    float len = hypotf(ex, ey);
    if (len < 0.05f) continue;
    ex /= len;
    ey /= len;
    if (ex * dx + ey * dy < CORNER_COS) break;
    sum += len;
    x = ringX[j];
    y = ringY[j];
    dx = ex;
    dy = ey;
  }
  return sum;
}

// The next stretch. false: there are no more points.
bool followNext() {
  float x, y;
  while (ringPop(x, y)) {
    float ex = x - fo.x1, ey = y - fo.y1;
    float len = hypotf(ex, ey);
    if (len < 0.05f) continue;
    ex /= len;
    ey /= len;
    if (ex * fo.dx + ey * fo.dy < CORNER_COS) fo.done = 0;
    fo.x0 = fo.x1;
    fo.y0 = fo.y1;
    fo.x1 = x;
    fo.y1 = y;
    fo.dx = ex;
    fo.dy = ey;
    fo.len = len;
    fo.s = 0;
    fo.ahead = followAhead(x, y, ex, ey);
    return true;
  }
  return false;
}

// Starts through the points that are in the ring, from where it is now.
void followStart(float vmax) {
  fo.vmax = vmax;
  fo.done = 0;
  fo.len = fo.s = 0;
  fo.dx = fo.dy = 0;
  fo.active = true;
  // On (or too near) an endstop: first let out just enough cord, slowly
  long tl = max((long)axisL.u, axisL.steps(geo.clr));
  long tr = max((long)axisR.u, axisR.steps(geo.clr));
  fo.lifting = tl != axisL.u || tr != axisR.u;
  if (fo.lifting) segStart(tl, tr, 0, LIFT_RATE);
  else posXY(fo.x1, fo.y1);
}

void followStop() {
  fo.active = false;
  seg.n = 0;
}

// Somewhere else, without stopping first. If that's a sharp turn it brakes along the stretch it's on (a few
// mm, what it needs at the speed it has) and turns there.
void followTurn(float x, float y) {
  ringLen = 0;
  ringPush(x, y);
  if (fo.lifting || fo.len == 0) return;  // it hasn't left yet
  float left = fmaxf(0, fo.len - fo.s);
  float v2 = fminf(fo.vmax * fo.vmax, V0 * V0 + 2 * cfg.acc * fminf(fo.done, left + fo.ahead));
  fo.len = fo.s + fminf(left, fmaxf(0, (v2 - V0 * V0) / (2 * cfg.acc)));
  fo.x1 = fo.x0 + fo.dx * fo.len;
  fo.y1 = fo.y0 + fo.dy * fo.len;
  fo.ahead = followAhead(fo.x1, fo.y1, fo.dx, fo.dy);
}

Tick followTick() {
  if (!fo.active) return T_DONE;
  Tick t = segTick();
  if (t == T_HIT) followStop();
  if (t != T_DONE) return t;
  if (fo.lifting) {
    fo.lifting = false;
    posXY(fo.x1, fo.y1);
  }
  if (fo.s >= fo.len - 0.001f && !followNext()) {
    fo.active = false;
    return T_DONE;
  }
  float ds = fminf(SEG_MM, fo.len - fo.s);
  float before = fo.done + ds / 2;
  float after = fmaxf(0, fo.len - fo.s - ds / 2 + fo.ahead);
  float v = fminf(fo.vmax, fminf(sqrtf(V0 * V0 + 2 * cfg.acc * before), sqrtf(V0 * V0 + 2 * cfg.acc * after)));
  fo.s += ds;
  fo.done += ds;
  float f = fo.s / fo.len;
  float l, r;
  toCords(fo.x0 + (fo.x1 - fo.x0) * f, fo.y0 + (fo.y1 - fo.y0) * f, l, r);
  clampCords(l, r);
  segStart(axisL.stepsFor(l), axisR.stepsFor(r), ds / v, cfg.rate);
  return T_RUN;
}

// ── homing ────────────────────────────────────────────────────────────────
// Both motors wind at once until each finds its endstop; the first one waits there for the other. Then
// both back off together until the switch lets go (and at least 10 mm), and touch it again slowly: that
// second touch is u = 0. What each had to wind more or less than expected are the steps lost since the
// last time, kept in driftL/R.
const float HOME_FAST = 600;   // steps/s
const float HOME_SLOW = 150;
const float HOME_BACKOFF = 10; // mm

enum HomePhase : uint8_t { H_SEEK, H_PARKED, H_BACK, H_TOUCH, H_OK, H_FAIL };

struct HomeSide {
  Axis *a;
  HomePhase phase;
  long from;       // u when this phase started
  float letGo;     // mm it needed to let go of the switch, 0 until it does
  int64_t due;
} homeL, homeR;

bool known = false;  // it knows where it is
float driftL = 0, driftR = 0;
const char *homeError = "";

void homeBegin(HomeSide &h, Axis &a) {
  h.a = &a;
  h.phase = H_SEEK;
  h.from = a.u;
  h.letGo = 0;
  h.due = vnow;
}

void homeStart() {
  homeBegin(homeL, axisL);
  homeBegin(homeR, axisR);
}

// More cord than there can be out: the switch isn't answering.
long homeMax(const Axis &a) {
  return a.steps(hypotf(cfg.D, geo.y0 + cfg.bottom) + 300);
}

void homeSide(HomeSide &h) {
  Axis &a = *h.a;
  if (h.phase == H_PARKED || h.phase == H_OK || h.phase == H_FAIL) return;
  int n = stepsDue(h.due, (int64_t)(1e6f / (h.phase == H_TOUCH ? HOME_SLOW : HOME_FAST)));
  while (n-- > 0) {
    long moved = labs(a.u - h.from);
    switch (h.phase) {
      case H_SEEK:
        if (a.pressed) {
          h.phase = H_PARKED;
          return;
        }
        if (moved > homeMax(a)) {
          homeError = a.isLeft ? "left endstop never pressed" : "right endstop never pressed";
          h.phase = H_FAIL;
          return;
        }
        a.step(-1);
        break;

      case H_BACK:
        if (!a.pressed && h.letGo == 0) h.letGo = fmaxf(0.1f, moved / a.spmm());
        if (!a.pressed && moved >= a.steps(HOME_BACKOFF)) {
          h.phase = H_TOUCH;
          h.from = a.u;
          h.due = vnow;
          return;
        }
        if (moved > a.steps(120)) {
          homeError = a.isLeft ? "left endstop never let go" : "right endstop never let go";
          h.phase = H_FAIL;
          return;
        }
        a.step(1);
        break;

      case H_TOUCH:
        if (a.pressed) {
          (a.isLeft ? driftL : driftR) = known ? a.u / a.spmm() : 0;
          a.u = 0;
          h.phase = H_OK;
          return;
        }
        if (moved > a.steps(3 * HOME_BACKOFF + h.letGo)) {
          homeError = a.isLeft ? "left endstop not pressed again" : "right endstop not pressed again";
          h.phase = H_FAIL;
          return;
        }
        a.step(-1);
        break;

      default:
        return;
    }
    if (dry) a.poll();  // several steps at once: look at the (counted) endstop after each
  }
}

// T_RUN, T_DONE (homed) or T_HIT (failed, homeError says why)
Tick homeTick() {
  homeSide(homeL);
  homeSide(homeR);

  bool restL = homeL.phase == H_PARKED || homeL.phase == H_FAIL;
  bool restR = homeR.phase == H_PARKED || homeR.phase == H_FAIL;
  if (restL && restR && (homeL.phase == H_PARKED || homeR.phase == H_PARKED)) {
    if (homeL.phase == H_FAIL || homeR.phase == H_FAIL) return T_HIT;
    HomeSide *sides[2] = {&homeL, &homeR};
    for (int i = 0; i < 2; i++) {
      sides[i]->phase = H_BACK;
      sides[i]->from = sides[i]->a->u;
      sides[i]->due = vnow;
    }
    return T_RUN;
  }

  bool endL = homeL.phase == H_OK || homeL.phase == H_FAIL;
  bool endR = homeR.phase == H_OK || homeR.phase == H_FAIL;
  if (!endL || !endR) return T_RUN;
  if (homeL.phase == H_FAIL || homeR.phase == H_FAIL) return T_HIT;
  if (!dry) releaseMm = roundf(fmaxf(homeL.letGo, homeR.letGo) * 10) / 10;  // as it's published
  known = true;
  geoUpdate();
  return T_DONE;
}

// ── by hand ───────────────────────────────────────────────────────────────
// Each motor on its own, speeding up gently. Stops by itself if nobody repeats the command (lost link).
const int64_t JOG_TIMEOUT_US = 600000;
const float JOG_START = 200;  // steps/s
const float JOG_ACC = 1200;   // steps/s²

struct JogSide {
  int dir = 0;  // -1 winds, +1 lets out, 0 still
  float v = 0;
  int64_t due = 0;
} jogL, jogR;
int64_t jogUntil = 0;

void jogSide(JogSide &j, Axis &a) {
  if (j.dir == 0 || (j.dir < 0 && a.pressed)) {
    j.v = 0;
    return;
  }
  if (j.v == 0) {
    j.v = fminf(JOG_START, cfg.jog);
    j.due = vnow;
  }
  if (stepsDue(j.due, (int64_t)(1e6f / j.v))) {
    a.step(j.dir);
    j.v = fminf(cfg.jog, sqrtf(j.v * j.v + 2 * JOG_ACC));
  }
}

void jogSet(int l, int r) {
  if (l != jogL.dir) jogL.v = 0;
  if (r != jogR.dir) jogR.v = 0;
  jogL.dir = l;
  jogR.dir = r;
  jogUntil = vnow + JOG_TIMEOUT_US;
}

// false: nothing is moving any more
bool jogTick() {
  if (vnow > jogUntil) jogL.dir = jogR.dir = 0;
  jogSide(jogL, axisL);
  jogSide(jogR, axisR);
  return jogL.dir != 0 || jogR.dir != 0;
}
