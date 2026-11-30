// ── polar_live.h · what it's doing ─────────────────────────────────────────
// mode: what it was asked to do            state: what it's doing right now
//   stop   nothing                           idle
//   test   things by hand, one at a time     home travel pendown draw penup   a line
//   live   today's line, wait, again...      park wait                        to where it waits, and there
//   sim    the same as live, in dry run      start                            countdown to the first line
//                                            closed                           out of hours, at home
//                                            clock   doesn't know what day it is yet
//                                            move jog feed                    by hand
//                                            estop
//
// LIVE: home (touch the endstops), a countdown of 10 s the first time, go to where the sun rises, pen down, draw to where it sets, pen up, go
// to where it waits (cfg.park), wait, and again. Out of hours it waits at home, and the day starts by
// homing. Anything that interrupts a line (an endstop where there shouldn't be one, a reset) means homing
// and starting that line over. LIVE survives a power cut; the emergency stop ends it.
//
// START (the page's "Start now") skips any of those waits, the hours included: it works until the next
// time it has to stop.
//
// Everything here runs in loop() (core 1).
#pragma once

#include <sys/time.h>
#include "polar_motion.h"

enum Mode : uint8_t { MODE_STOP, MODE_TEST, MODE_SIM, MODE_LIVE };
const char *const MODE_NAMES[] = {"stop", "test", "sim", "live"};

enum State : uint8_t { ST_IDLE, ST_HOME, ST_TRAVEL, ST_PENDOWN, ST_DRAW, ST_PENUP, ST_PARK, ST_WAIT, ST_START, ST_CLOSED, ST_CLOCK, ST_MOVE, ST_JOG, ST_FEED, ST_ESTOP };
const char *const STATE_NAMES[] = {"idle", "home", "travel", "pendown", "draw", "penup", "park", "wait", "start", "closed", "clock", "move", "jog", "feed", "estop"};

enum Job : uint8_t { JOB_NONE, JOB_SUN, JOB_SHAPE, JOB_QUEUE };
enum Shape : uint8_t { SHAPE_SUN, SHAPE_FRAME, SHAPE_SQUARE, SHAPE_CROSS };
const char *const SHAPE_NAMES[] = {"sun", "frame", "square", "cross"};

volatile Mode mode = MODE_STOP;
volatile State state = ST_IDLE;
volatile bool estop = false;
Job job = JOB_NONE;
bool jobPen = true;        // with the pen down
bool aborting = false;     // the pen is going up because the line was interrupted
bool needHome = false;     // touch the endstops before the next line, whatever cfg.rehome says
bool countdown = false;    // the first line since it was put in LIVE: count down before it
const float START_SECONDS = 10;
volatile bool overtime = false;     // out of hours, but it was told to start anyway
volatile bool resting = false;      // done with a line (or out of hours): going to where it waits, or there

volatile uint32_t linesDone = 0;  // today
int sinceHome = 0;
int failures = 0;          // in a row
const int MAX_FAILURES = 3;
int64_t waitUntil = 0;     // ST_WAIT, ST_CLOCK
int64_t waitStart = 0;
bool waitLine = false;     // waiting between lines (not because something isn't right)
float lineK = 0;           // mm per degree of the last line planned
uint32_t lineVersion = 0;  // and the settings and clearance it was planned with
float lineClr = 0;
uint32_t cfgVersion = 0;   // goes up with every change of settings

volatile bool modeDirty = false;  // save it (the network task does)
volatile bool telDirty = false;   // publish telemetry now
char errText[64] = "";

void say(const char *text) {
  strlcpy(errText, text, sizeof(errText));
  telDirty = true;
  if (text[0]) Serial.printf("! %s\n", text);
}

void setState(State s) {
  if (s != state) telDirty = true;
  state = s;
}

// ── the time ──────────────────────────────────────────────────────────────
// From the backend (TIME, every minute) or from internet (NTP). With neither, after a minute it goes on
// with the last date it remembers (and no hours), and says so: better yesterday's line than none.
const time_t CLOCK_VALID = 1750000000;
volatile time_t savedEpoch = 0;     // from flash
volatile bool clockGuess = false;

bool clockOk() { return time(nullptr) > CLOCK_VALID; }

void clockSet(time_t t) {
  timeval tv = {t, 0};
  settimeofday(&tv, nullptr);
}

// A dry run has its own clock, that runs faster and starts at today's opening time.
double dryEpoch = 0;
int64_t dryFrom = 0;

double wallNow() {
  if (!dry) return (double)time(nullptr);
  if (dryEpoch == 0 && clockOk()) {
    dryEpoch = (double)time(nullptr);
    if (cfg.hours > 0.5f) dryEpoch = todayNumber(dryEpoch) * 86400.0 - cfg.tz * 3600.0 + cfg.open * 60.0;
    dryFrom = vnow;
  }
  return dryEpoch + (vnow - dryFrom) / 1e6;
}

// ── opening hours ─────────────────────────────────────────────────────────
float minuteOfDay(double t) {
  double s = fmod(t + cfg.tz * 3600.0, 86400.0);
  return (float)((s < 0 ? s + 86400.0 : s) / 60.0);
}

bool closedAt(double t) {
  if (cfg.hours < 0.5f || cfg.open == cfg.close || clockGuess || !clockOk()) return false;
  float m = minuteOfDay(t);
  return cfg.open < cfg.close ? (m < cfg.open || m >= cfg.close) : (m >= cfg.close && m < cfg.open);
}

long secondsToOpen(double t) {
  if (!closedAt(t)) return 0;
  float left = cfg.open - minuteOfDay(t);
  return (long)((left < 0 ? left + 1440 : left) * 60);
}

volatile uint32_t wallSnap = 0;  // wallNow(), for the network task
bool closed = false;             // out of hours

void hoursLook() {
  double t = wallNow();
  wallSnap = t > 0 ? (uint32_t)t : 0;
  bool out = closedAt(t);
  if (!out) overtime = false;  // from here on, the hours again
  closed = out && !overtime;
}

// 50 times a second, not on every pass.
void hoursTick() {
  static int64_t at = 0;
  if (esp_timer_get_time() < at) return;
  at = esp_timer_get_time() + 20000;
  hoursLook();
}

// ── the path ──────────────────────────────────────────────────────────────
// What's being drawn: points, and which can't be drawn. A run of points that can is drawn with the pen
// down in one go; to get to the next run the pen goes up.
const int PATH_POINTS = 321;
const int PATH_SUN = 240;
float pathX[PATH_POINTS], pathY[PATH_POINTS];
bool pathOk[PATH_POINTS];
int pathN = 0;
int runA = 0, runB = -1;

void pathAdd(float x, float y, bool ok = true) {
  if (pathN >= PATH_POINTS) return;
  pathX[pathN] = x;
  pathY[pathN] = y;
  pathOk[pathN] = ok;
  pathN++;
}

bool nextRun() {
  int a = runB + 1;
  while (a < pathN) {
    while (a < pathN && !pathOk[a]) a++;
    int b = a;
    while (b + 1 < pathN && pathOk[b + 1]) b++;
    if (b > a && b < pathN) {
      runA = a;
      runB = b;
      return true;
    }
    a = b + 1;
  }
  return false;
}

float progress() {
  if (pathN < 2 || job == JOB_NONE || job == JOB_QUEUE) return 0;
  if (state == ST_DRAW) return constrain((float)(runB - ringLen) / (pathN - 1), 0.0f, 1.0f);
  if (state == ST_PENUP && !aborting) return (float)runB / (pathN - 1);
  return 0;
}

bool planSun() {
  pathN = 0;
  long day = todayNumber(wallNow());
  SunDay d = sunDay(day);
  if (!d.up) return false;
  lineK = sunScale(day, cfgVersion);
  lineVersion = cfgVersion;
  lineClr = geo.clr;
  for (int i = 0; i <= PATH_SUN; i++) {
    float az, el, x, y;
    sunPoint(d, i, PATH_SUN, az, el);
    sunPlace(lineK, az, el, x, y);
    pathAdd(x, y, reachable(x, y, 2));
  }
  Serial.printf("sun line: day %ld, %.2f mm/deg, from %.0f,%.0f to %.0f,%.0f\n", day, lineK, pathX[0], pathY[0], pathX[pathN - 1], pathY[pathN - 1]);
  return true;
}

// Around everything it can draw on: along both circles from the tip of the cone, the sides, the bottom.
void planFrame() {
  const int N = 60;
  float R = cfg.rr + geo.clr + 1, L = cfg.rl + geo.clr + 1;
  float tipX, tipY;
  toXY(L, R, tipX, tipY);
  pathN = 0;
  for (int i = 0; i <= N; i++) {
    float x = tipX + (geo.xmax - tipX) * i / N;
    float dx = geo.De - geo.x0 - x;
    float y2 = R * R - dx * dx;
    pathAdd(x, fminf(y2 > 0 ? sqrtf(y2) - geo.y0 : tipY, cfg.bottom));
  }
  pathAdd(geo.xmax, cfg.bottom);
  pathAdd(geo.xmin, cfg.bottom);
  for (int i = N; i >= 0; i--) {
    float x = tipX + (geo.xmin - tipX) * i / N;
    float dx = geo.x0 + x;
    float y2 = L * L - dx * dx;
    pathAdd(x, fminf(y2 > 0 ? sqrtf(y2) - geo.y0 : tipY, cfg.bottom));
  }
}

// Around where the pen is. false: it doesn't fit there.
bool planSquare(float size) {
  float cx, cy, s = size / 2;
  posXY(cx, cy);
  pathN = 0;
  pathAdd(cx - s, cy - s);
  pathAdd(cx + s, cy - s);
  pathAdd(cx + s, cy + s);
  pathAdd(cx - s, cy + s);
  pathAdd(cx - s, cy - s);
  for (int i = 0; i < pathN; i++) {
    if (!reachable(pathX[i], pathY[i], 0)) return false;
  }
  // the dead zone bulges down, so the top can go through it with both corners out
  for (int i = 1; i < 10; i++) {
    if (!reachable(cx - s + size * i / 10, cy - s, 0)) return false;
  }
  return true;
}

bool planCross(float size) {
  float cx, cy, s = size / 2;
  posXY(cx, cy);
  pathN = 0;
  pathAdd(cx - s, cy);
  pathAdd(cx + s, cy);
  pathAdd(cx, cy, false);  // a gap: lifts the pen
  pathAdd(cx, cy - s);
  pathAdd(cx, cy + s);
  for (int i = 0; i < pathN; i++) {
    if (!reachable(pathX[i], pathY[i], 0)) return false;
  }
  return true;
}

// ── moving on ─────────────────────────────────────────────────────────────
void stopMotion() {
  followStop();
  jogL.dir = jogR.dir = 0;
  jogL.v = jogR.v = 0;
  if (ringLen > 0 || job == JOB_QUEUE) ringClears++;
  ringLen = 0;
}

void goTo(float x, float y, float speed) {
  ringLen = 0;
  ringPush(x, y);
  followStart(speed);
}

void startHome() {
  penGo(false);
  geoUpdate();
  homeStart();
  setState(ST_HOME);
}

void startRun() {
  goTo(pathX[runA], pathY[runA], cfg.travel);
  setState(ST_TRAVEL);
}

// false: no part of it can be drawn
bool startLine(Job j, bool pen) {
  job = j;
  jobPen = pen;
  runB = -1;
  if (!nextRun()) {
    job = JOB_NONE;
    return false;
  }
  startRun();
  return true;
}

void startDraw() {
  if (job != JOB_QUEUE) {
    ringLen = 0;
    for (int i = runA + 1; i <= runB; i++) ringPush(pathX[i], pathY[i]);
  }
  followStart(cfg.speed);
  setState(ST_DRAW);
}

void penThenDraw() {
  if (jobPen) {
    penGo(true);
    setState(ST_PENDOWN);
  } else {
    startDraw();
  }
}

void waitFor(float seconds, bool betweenLines = false) {
  waitStart = vnow;
  waitUntil = vnow + (int64_t)(seconds * 1e6);
  waitLine = betweenLines;
  setState(ST_WAIT);
}

bool homeDue() { return !known || needHome || (cfg.rehome >= 1 && sinceHome >= (int)cfg.rehome); }

bool atHome() {
  return axisL.cord() < cfg.rl + geo.clr + 2 && axisR.cord() < cfg.rr + geo.clr + 2;
}

const int PARK_END = 0, PARK_HOME = 1, PARK_START = 2;  // cfg.park

void restHere() {
  if (closed) setState(ST_CLOSED);
  else waitFor(cfg.wait * 60, true);
}

// After a line, or out of hours: to the place where it waits, and there it waits. If it's time to touch
// the endstops that's done on the way, and then it comes back here.
void rest() {
  resting = true;
  job = JOB_NONE;
  int place = closed ? PARK_HOME : (int)cfg.park;
  if (place != PARK_END && homeDue()) return startHome();
  float x = 0, y = 0;
  bool go = place == PARK_HOME && !atHome();
  if (place == PARK_START && planSun()) {
    runB = -1;
    if (nextRun()) {
      float px, py;
      posXY(px, py);
      x = pathX[runA];
      y = pathY[runA];
      go = hypotf(x - px, y - py) > 3;
    }
  }
  if (!go) return restHere();
  goTo(x, y, cfg.travel);
  setState(ST_PARK);
}

// At home, but an endstop isn't pressed any more: without current, that cord slipped.
bool slipped() { return known && ((axisL.u == 0 && !axisL.pressed) || (axisR.u == 0 && !axisR.pressed)); }

// The next line, or what has to be done before it.
void liveNext() {
  resting = false;
  if (slipped()) needHome = true;
  if (!geo.ok) {
    say("the radii and the motor distance don't make sense together");
    waitFor(10);
  } else if (homeDue()) {
    startHome();
  } else if (!clockOk()) {
    waitUntil = vnow + 60000000LL;
    setState(ST_CLOCK);
  } else if (hoursLook(), closed) {
    rest();
  } else if (countdown) {
    countdown = false;
    waitUntil = vnow + (int64_t)(START_SECONDS * 1e6);
    setState(ST_START);
  } else if (!planSun()) {
    say("the sun doesn't rise today");
    waitFor(600);
  } else if (!startLine(JOB_SUN, true)) {
    say("nothing of the line is out of the dead zone");
    waitFor(60);
  } else {
    say("");
  }
}

void liveOn() {
  if (resting) rest();
  else liveNext();
}

bool looping() { return mode == MODE_LIVE || mode == MODE_SIM; }

// ── dry run ───────────────────────────────────────────────────────────────
long realL, realR;
bool realKnown;

void dryBegin() {
  realL = axisL.u;
  realR = axisR.u;
  realKnown = known;
  penWrite((int)cfg.up);  // the real one, before disconnecting it
  dry = true;
  if (!known || axisL.u < axisL.steps(50) || axisR.u < axisR.steps(50)) {
    axisL.u = axisL.steps(300);
    axisR.u = axisR.steps(300);
  }
  known = true;  // the made up position, at least, is known
  dryEpoch = 0;
}

void dryEnd() {
  dry = false;
  axisL.u = realL;
  axisR.u = realR;
  known = realKnown;
  driftL = driftR = 0;
  seg.due = vnow;
}

// ── modes ─────────────────────────────────────────────────────────────────
void setMode(Mode m) {
  stopMotion();
  if (dry) dryEnd();
  job = JOB_NONE;
  mode = m;
  modeDirty = true;
  linesDone = 0;
  failures = 0;
  sinceHome = 0;
  needHome = true;  // it always starts by touching the endstops
  countdown = true;
  overtime = false;
  resting = false;
  say("");
  if (m == MODE_SIM) dryBegin();
  penGo(false);
  aborting = true;               // once the pen is up: idle, or the first line
  setState(ST_PENUP);
}

void doEstop(const char *why) {
  stopMotion();
  if (dry) dryEnd();
  penPhase = 0;
  penWrite((int)cfg.up);
  penDown = false;
  job = JOB_NONE;
  aborting = false;
  resting = false;
  overtime = false;
  mode = MODE_STOP;  // so a reset doesn't start LIVE again
  modeDirty = true;
  estop = true;
  say(why);
  setState(ST_ESTOP);
}

// The line can't go on: pen up, and then home and start it over (or give up).
void interrupted(const char *why) {
  stopMotion();
  say(why);
  job = JOB_NONE;
  if (looping()) {
    needHome = true;
    if (++failures >= MAX_FAILURES) {
      setMode(MODE_STOP);
      say("stopped: the endstops keep getting in the way, check the radii and the cords");
      return;
    }
  }
  penGo(false);
  aborting = true;
  setState(ST_PENUP);
}

// Closing time in the middle of a line, and it isn't to be finished.
void leaveLine() {
  stopMotion();
  job = JOB_NONE;
  resting = true;
  penGo(false);
  aborting = true;
  setState(ST_PENUP);
}

const char *hitText() { return axisL.pressed ? "left endstop pressed while drawing or moving" : "right endstop pressed while drawing or moving"; }

void lineDone() {
  if (looping() && job == JOB_SUN) {
    linesDone = linesDone + 1;
    sinceHome++;
    failures = 0;
    rest();
    return;
  }
  job = JOB_NONE;
  setState(ST_IDLE);
}

// ── one pass ──────────────────────────────────────────────────────────────
void liveTick() {
  axisL.poll();
  axisR.poll();
  bool penStill = penTick();
  hoursTick();
  if (closed && cfg.late > 0.5f && looping() && job == JOB_SUN && (state == ST_TRAVEL || state == ST_PENDOWN || state == ST_DRAW)) {
    leaveLine();
    return;  // penStill is from before
  }

  switch (state) {
    case ST_IDLE:
      // points sent by the backend (text): the pen goes down where it is and follows them
      if (mode == MODE_TEST && ringLen > 0 && known && penStill) {
        job = JOB_QUEUE;
        jobPen = true;
        penThenDraw();
      } else if (looping()) {
        liveNext();
      }
      break;

    case ST_HOME: {
      if (!penStill) break;
      Tick t = homeTick();
      if (t == T_DONE) {
        sinceHome = 0;
        needHome = false;
        if (looping()) liveOn();
        else setState(ST_IDLE);
      } else if (t == T_HIT) {
        known = false;
        say(homeError);
        if (!looping()) {
          setState(ST_IDLE);
        } else if (++failures >= MAX_FAILURES) {
          const char *why = homeError;
          setMode(MODE_STOP);
          say(why);
        } else {
          waitFor(20);
        }
      }
      break;
    }

    case ST_TRAVEL:
    case ST_DRAW: {
      Tick t = followTick();
      if (t == T_HIT) {
        interrupted(hitText());
      } else if (t == T_DONE) {
        if (state == ST_TRAVEL) {
          penThenDraw();
        } else {
          penGo(false);
          aborting = false;
          setState(ST_PENUP);
        }
      }
      break;
    }

    case ST_PENDOWN:
      if (penStill) startDraw();
      break;

    case ST_PENUP:
      if (!penStill) break;
      if (aborting) {
        aborting = false;
        if (looping()) liveOn();
        else setState(estop ? ST_ESTOP : ST_IDLE);
      } else if (job != JOB_QUEUE && nextRun()) {
        startRun();
      } else {
        lineDone();
      }
      break;

    case ST_PARK: {
      Tick t = followTick();
      if (t == T_HIT) interrupted(hitText());
      else if (t == T_DONE) {
        if (closed && !atHome()) rest();  // it closed on the way to somewhere else
        else restHere();
      }
      break;
    }

    case ST_START:
      if (!looping()) setState(ST_IDLE);
      else if (vnow >= waitUntil) liveNext();
      break;

    case ST_CLOSED:
      if (!looping()) {
        setState(ST_IDLE);
      } else if (!closed) {
        linesDone = 0;
        failures = 0;
        needHome = true;  // the day starts by touching the endstops
        liveNext();
      }
      break;

    case ST_WAIT:
      if (!looping()) setState(ST_IDLE);
      else if (waitLine && closed) rest();
      else if (vnow >= waitUntil) liveNext();
      break;

    case ST_CLOCK:
      if (clockOk()) {
        liveNext();
      } else if (vnow >= waitUntil && savedEpoch > CLOCK_VALID) {
        clockSet(savedEpoch);
        clockGuess = true;
        liveNext();
      }
      break;

    case ST_MOVE: {
      Tick t = followTick();
      if (t == T_HIT) say(hitText());
      if (t != T_RUN) setState(ST_IDLE);
      break;
    }

    case ST_FEED: {
      Tick t = segTick();
      if (t == T_HIT) {
        seg.n = 0;
        say(hitText());
      }
      if (t != T_RUN) setState(ST_IDLE);
      break;
    }

    case ST_JOG:
      if (!jogTick()) setState(ST_IDLE);
      break;

    case ST_ESTOP:
      break;
  }
}

bool moving() {
  return state == ST_HOME || state == ST_TRAVEL || state == ST_PENDOWN || state == ST_DRAW || state == ST_PENUP || state == ST_PARK || state == ST_MOVE || state == ST_JOG || state == ST_FEED;
}

// ── current in the coils ──────────────────────────────────────────────────
// Only while something moves: as soon as it's still (a line done, home, the end of a move, stopped...) the
// motors are left without it, so they don't heat. Before moving again both get it back and have a moment
// to take their place. Call it before liveTick(), which has to wait while this says false.
const int64_t COILS_OFF_US = 500000;  // since it stopped, for the gondola to settle
const int64_t COILS_ON_US = 20000;

bool coilsTick() {
  static int64_t stillAt = 0, readyAt = 0;
  int64_t t = esp_timer_get_time();
  if (moving() && !dry) {
    stillAt = t;
    bool onlyPen = state == ST_PENDOWN || state == ST_PENUP;  // they stay as they are
    if (!onlyPen) {
      bool l = axisL.wake(), r = axisR.wake();
      if (l || r) {
        readyAt = t + COILS_ON_US;
        telDirty = true;
      }
    }
  } else if (cfg.keep < 0.5f && t - stillAt > COILS_OFF_US && (axisL.powered || axisR.powered)) {
    axisL.release();
    axisR.release();
    telDirty = true;
  }
  return t >= readyAt;
}

// ── commands ──────────────────────────────────────────────────────────────
// They arrive in the network task and are carried out here, in order. The emergency stop doesn't wait in
// this line: see estopAsked in the .ino.
enum Op : uint8_t { OP_MODE, OP_RESET, OP_HALT, OP_HOME, OP_ZERO, OP_OFF, OP_JOG, OP_MOVE, OP_PEN, OP_PENPOS, OP_FEED, OP_DRAW, OP_SET, OP_BOTTOM, OP_POINT, OP_START };

struct Cmd {
  Op op;
  int32_t i;
  float a, b;
};

const int MOVE_REL = 1;   // Cmd.i of OP_MOVE
float moveX, moveY;       // ST_MOVE: where it's going
bool moveAbs = false;     // and if that's a place it was told (MOVE_ABS)
uint32_t pointsTaken = 0; // points accepted since boot (see drawing.py)

// Just under the line between the motors: above it the cords would be the same as below.
float topY() { return -geo.y0 + 20; }

// Only in TEST, with nothing going on.
bool byHand(bool needsPosition) {
  if (estop) say("in emergency stop, release it first");
  else if (mode != MODE_TEST) say("switch to Test first");
  else if (moving()) say("wait until it stops, or Halt");
  else if (needsPosition && !known) say("it doesn't know where it is, home it first");
  else if (needsPosition && !geo.ok) say("the radii and the motor distance don't make sense together");
  else {
    say("");
    return true;
  }
  return false;
}

void setPins() {
  // where the motors are wired
  static const uint8_t A_IN[4] = {32, 33, 25, 26};
  static const uint8_t B_IN[4] = {19, 18, 5, 17};
  const uint8_t A_END = 27, B_END = 16;
  bool swap = cfg.swap > 0.5f;
  axisL.isLeft = true;
  axisL.in = swap ? B_IN : A_IN;
  axisL.endPin = swap ? B_END : A_END;
  axisR.isLeft = false;
  axisR.in = swap ? A_IN : B_IN;
  axisR.endPin = swap ? A_END : B_END;
  axisL.setup();
  axisR.setup();
}

void setParam(int i, float v) {
  const Param &p = PARAMS[i];
  float before = cfg.*(p.field);
  if (before == v) {
    cfgDirty = true;  // publish anyway: whoever sent it is waiting to see it
    return;
  }
  if (p.body && (moving() || looping())) {
    static char text[64];
    snprintf(text, sizeof(text), "%s can't change while it's working, Stop first", p.key);
    say(text);
    return;
  }
  if (!paramSet(i, v)) {
    static char text[64];
    snprintf(text, sizeof(text), "%s: %g is out of range", p.key, (double)v);
    say(text);
    return;
  }
  if (p.field == &Config::spl || p.field == &Config::spr || p.field == &Config::dirl || p.field == &Config::dirr || p.field == &Config::swap) {
    known = false;  // the steps counted so far mean something else now
  }
  if (p.field == &Config::swap) setPins();
  if (p.field == &Config::wait && state == ST_WAIT && waitLine) {
    waitUntil = waitStart + (int64_t)(cfg.wait * 60e6);  // applies to the wait it's in
    telDirty = true;
  }
  if (p.field == &Config::speed && state == ST_DRAW) fo.vmax = cfg.speed;  // and to the line it's on
  if (p.field == &Config::travel && (state == ST_TRAVEL || state == ST_PARK)) fo.vmax = cfg.travel;
  geoUpdate();
  cfgVersion++;
  cfgDirty = true;
}

void drawShape(int shape, float size, bool pen) {
  if (!byHand(true)) return;
  switch (shape) {
    case SHAPE_SUN:
      if (!clockOk()) return say("doesn't know what day it is");
      if (!planSun()) return say("the sun doesn't rise today");
      break;
    case SHAPE_FRAME:
      planFrame();
      break;
    case SHAPE_SQUARE:
      if (!planSquare(size)) return say("that square doesn't fit around here");
      break;
    case SHAPE_CROSS:
      if (!planCross(size)) return say("that cross doesn't fit around here");
      break;
    default:
      return;
  }
  if (!startLine(shape == SHAPE_SUN ? JOB_SUN : JOB_SHAPE, pen)) say("nothing of it is out of the dead zone");
}

void handleCmd(const Cmd &c) {
  switch (c.op) {
    case OP_MODE:
      if (estop) say("in emergency stop, release it first");
      else if (c.i != mode) setMode((Mode)c.i);
      break;

    case OP_RESET:
      if (!estop) break;
      estop = false;
      say("");
      setState(ST_IDLE);
      break;

    case OP_START:
      if (!looping()) {
        say("press Live first");
        break;
      }
      if (c.i == 0) {  // no more overtime: whatever it's doing, the hours again
        overtime = false;
        hoursLook();
        break;
      }
      countdown = false;
      if (closed) overtime = true;
      closed = false;
      resting = false;  // if it's homing on its way to wait, it goes on to the line
      if (state == ST_PARK) followStop();
      if (state == ST_PARK || state == ST_WAIT || state == ST_START || state == ST_CLOSED) liveNext();
      telDirty = true;
      break;

    case OP_HALT:
      if (estop) break;
      ringClears++;
      if (looping()) {
        setMode(MODE_STOP);
      } else {
        stopMotion();
        job = JOB_NONE;
        penGo(false);
        aborting = true;
        setState(ST_PENUP);
      }
      break;

    case OP_HOME:
      if (byHand(false)) startHome();
      break;

    case OP_ZERO:
      if (!byHand(false)) break;
      axisL.u = 0;
      axisR.u = 0;
      known = true;
      telDirty = true;
      break;

    case OP_OFF:
      if (estop || byHand(false)) {
        axisL.release();
        axisR.release();
        known = false;
        telDirty = true;
      }
      break;

    case OP_JOG: {
      int l = c.a > 0 ? -1 : c.a < 0 ? 1 : 0;  // + winds
      int r = c.b > 0 ? -1 : c.b < 0 ? 1 : 0;
      if (state == ST_JOG) {
        jogSet(l, r);
      } else if ((l || r) && byHand(false)) {
        jogSet(l, r);
        setState(ST_JOG);
      }
      break;
    }

    case OP_MOVE: {
      // told another place on its way to one: it goes there instead
      bool turn = state == ST_MOVE && c.i != MOVE_REL;
      if (!turn && !byHand(true)) break;
      float x = c.a, y = c.b;
      if (c.i == MOVE_REL) {
        // only the dead zone stops it: that's how the bottom and the sides are found
        float px, py;
        posXY(px, py);
        x = constrain(x + px, -geo.x0, geo.De - geo.x0);
        y = y + py;
      } else {
        x = constrain(x, geo.xmin, geo.xmax);
        y = fminf(y, cfg.bottom);
      }
      y = fmaxf(y, topY());
      moveX = x;
      moveY = y;
      moveAbs = c.i != MOVE_REL;
      if (turn) followTurn(x, y);
      else goTo(x, y, cfg.travel);
      setState(ST_MOVE);
      telDirty = true;
      break;
    }

    case OP_PEN:
      if (byHand(false)) penGo(c.i != 0);
      break;

    case OP_PENPOS:
      if (byHand(false)) penRaw(c.i);
      break;

    case OP_FEED: {
      if (!byHand(false)) break;
      bool isLeft = c.i == 0;
      long n = (isLeft ? axisL : axisR).steps(c.a);
      segStart(axisL.u + (isLeft ? n : 0), axisR.u + (isLeft ? 0 : n), 0, LIFT_RATE);
      setState(ST_FEED);
      break;
    }

    case OP_DRAW:
      drawShape(c.i, c.a, c.b > 0);
      break;

    case OP_SET:
      setParam(c.i, c.a);
      break;

    case OP_BOTTOM: {
      if (!byHand(true)) break;
      float x, y;
      posXY(x, y);
      if (y < 50) say("the bottom has to be at least 50 mm below home");
      else setParam(paramIndex("bottom"), roundf(y));
      break;
    }

    case OP_POINT: {
      if (estop || mode != MODE_TEST || !known || !geo.ok) break;
      if (moving() && job != JOB_QUEUE) break;  // it's busy with something else
      float x = constrain(c.a, geo.xmin, geo.xmax);
      float y = fmaxf(fminf(c.b, cfg.bottom), topY());
      if (ringPush(x, y)) pointsTaken++;
      break;
    }
  }
}
