// The polargraph's math: where the pen can go, today's sun line, and how long everything takes.
//
// The device does all of this by itself (arduino/esp32_polargraph/polar_*.h), it doesn't need this page
// to draw. The same formulas are here so the page can show the line and simulate the day without it.
// If you change one side, change the other: the page compares `k` (mm per degree) with the device's and
// warns when they disagree.
//
// ── coordinates ───────────────────────────────────────────────────────────
// mm, seen from the front. (0, 0) is the pen when BOTH endstops are pressed ("home"), +x right, +y down.
//
// ── the dead zone ─────────────────────────────────────────────────────────
// Each motor has a second spool on its axis that pulls the thing that presses its endstop, so an endstop
// means "this cord is as short as it gets": the radius of that motor (rl, rr). The pen can't enter the
// circle of that radius around each motor. The two circles cross at home, so what is left to draw on is
// the space below them, a cone with its tip at home:
//
//        (L)-----------------(R)       motors
//          \       home     /
//   dead    '.      /\    .'   dead
//             `-..-'  `..'
//            drawable below
//
// The gondola hangs from two points `w` apart and is taken as always level, so sliding both motors in
// by w/2 turns it into a single point hanging from two cords. The pen is `h` below those points, which
// only moves everything down: the circles above are drawn already moved, they are where the PEN can't go.
//
// Cords are straight lines from axis to gondola. The thickness of the cord and how it wraps on the spool
// are left out on purpose: it never winds twice the same way.

const RAD = Math.PI / 180;

// ── settings ──────────────────────────────────────────────────────────────
// Same keys, limits and defaults as PARAMS in polar_config.h.
export const PARAMS = {
  // body
  D: { label: 'Motor to motor', unit: 'mm', min: 200, max: 8000, step: 1, def: 1700, help: 'Between the two motor axes.' },
  w: { label: 'Gondola width', unit: 'mm', min: 0, max: 1000, step: 1, def: 100, help: 'Between the two points the cords are tied to.' },
  h: { label: 'Pen below the ties', unit: 'mm', min: -500, max: 500, step: 1, def: 100, help: 'How far the pen tip is below the points the cords are tied to.' },
  rl: { label: 'Left radius', unit: 'mm', min: 50, max: 8000, step: 1, def: 838, help: 'Length of the left cord, spool to gondola, with its endstop pressed.' },
  rr: { label: 'Right radius', unit: 'mm', min: 50, max: 8000, step: 1, def: 838, help: 'Length of the right cord, spool to gondola, with its endstop pressed.' },
  // area
  bottom: { label: 'Bottom', unit: 'mm', min: 50, max: 6000, step: 1, def: 1000, help: 'Lowest the pen may go, measured down from home. It only limits the drawing, it does not change the geometry.' },
  side: { label: 'Side margin', unit: 'mm', min: 0, max: 3000, step: 5, def: 150, help: 'Keeps the pen this far from the vertical line under each motor: closer, the far cord goes slack.' },
  clr: { label: 'Dead zone clearance', unit: 'mm', min: 0, max: 300, step: 1, def: 15, help: 'How far from the endstops everything stays. Must be more than what the switch needs to let go.' },
  // motors
  spl: { label: 'Left steps/mm', unit: '', min: 1, max: 1000, step: 0.01, def: 65.19, help: '4096 / (π × spool diameter). 65.19 is a 20 mm spool.' },
  spr: { label: 'Right steps/mm', unit: '', min: 1, max: 1000, step: 0.01, def: 65.19, help: '4096 / (π × spool diameter). 65.19 is a 20 mm spool.' },
  dirl: { label: 'Left motor direction', def: 1, options: [[1, 'normal'], [-1, 'inverted']] },
  dirr: { label: 'Right motor direction', def: 1, options: [[1, 'normal'], [-1, 'inverted']] },
  swap: { label: 'Motors', def: 0, options: [[0, 'as wired'], [1, 'left and right swapped']] },
  rate: { label: 'Top motor speed', unit: 'steps/s', min: 50, max: 2000, step: 10, def: 800, help: 'No motor is ever stepped faster than this while drawing. A 28BYJ-48 loses steps above ~900.' },
  jog: { label: 'Jog speed', unit: 'steps/s', min: 50, max: 2000, step: 10, def: 600, help: 'When moving the motors by hand from the Test panel.' },
  acc: { label: 'Acceleration', unit: 'mm/s²', min: 1, max: 500, step: 1, def: 15, help: 'How softly a move starts, turns a corner and ends.' },
  // pen
  up: { label: 'Pen up', unit: '°', min: 0, max: 180, step: 1, def: 50 },
  down: { label: 'Pen down', unit: '°', min: 0, max: 180, step: 1, def: 180 },
  penms: { label: 'Pen settle', unit: 'ms', min: 0, max: 5000, step: 50, def: 400, help: 'Wait after the pen moves, before the gondola does.' },
  // sun
  lat: { label: 'Latitude', unit: '°', min: -90, max: 90, step: 0.0001, def: -38.9516, help: 'South is negative.' },
  lon: { label: 'Longitude', unit: '°', min: -180, max: 180, step: 0.0001, def: -68.0591, help: 'West is negative.' },
  tz: { label: 'Time zone', unit: 'h', min: -12, max: 14, step: 0.25, def: -3, help: 'Hours from UTC. Decides which day "today" is.' },
  face: { label: 'Looking', def: 0, options: [[0, 'auto (where the noon sun is)'], [1, 'north'], [2, 'south']] },
  mir: { label: 'Left / right', def: 0, options: [[0, 'as you see it'], [1, 'mirrored']] },
  fit: { label: 'Size', def: 0, options: [[0, 'same scale all year'], [1, 'as big as today allows']] },
  scale: { label: 'Scale', unit: '×', min: 0.1, max: 1, step: 0.01, def: 1, help: '1 = the biggest line that stays out of the dead zone.' },
  asp: { label: 'Height / width', unit: '×', min: 0.3, max: 5, step: 0.05, def: 1, help: '1 = a degree up measures the same as a degree sideways. More = taller.' },
  cx: { label: 'Shift sideways', unit: 'mm', min: -3000, max: 3000, step: 5, def: 0 },
  // live
  speed: { label: 'Drawing speed', unit: 'mm/s', min: 0.5, max: 100, step: 0.5, def: 8 },
  travel: { label: 'Travel speed', unit: 'mm/s', min: 0.5, max: 100, step: 0.5, def: 10, help: 'With the pen up.' },
  wait: { label: 'Wait between lines', unit: 'min', min: 0, max: 720, step: 0.5, def: 5, help: 'Counted from when it gets to the place where it waits.' },
  park: { label: 'Where it waits', def: 1, options: [[1, 'up at home'], [0, 'where the line ended'], [2, 'where the next line starts']] },
  hours: { label: 'Works', def: 1, options: [[1, 'only between these hours'], [0, 'all day and night']] },
  open: { label: 'Starts at', min: 0, max: 1439, def: 600, time: true, help: 'In the time zone of the sun line.' },
  close: { label: 'Stops at', min: 0, max: 1439, def: 1200, time: true, help: 'Goes home and waits there until it starts again. It can be after midnight.' },
  late: { label: 'If a line is half done', def: 0, options: [[0, 'finish it, then stop'], [1, 'stop right then']] },
  rehome: { label: 'Re-home every', unit: 'lines', min: 0, max: 100, step: 1, def: 1, help: 'Touch the endstops again so lost steps never add up. 0 = only when starting.' },
  simx: { label: 'Dry run speed', unit: '×', min: 1, max: 300, step: 1, def: 30, help: 'How fast the clock runs in the device dry run.' },
  boot: { label: 'When powered on', def: 1, options: [[1, 'home (touch the endstops)'], [0, 'stay still']] },
  // paper: only drawn here, as a reference
  paper: { label: 'Paper', def: 1, options: [[1, 'shown'], [0, 'hidden']] },
  pw: { label: 'Width', unit: 'mm', min: 10, max: 8000, step: 1, def: 1000 },
  ph: { label: 'Height', unit: 'mm', min: 10, max: 8000, step: 1, def: 700 },
  pt: { label: 'Top, below the motors', unit: 'mm', min: 0, max: 8000, step: 1, def: 500, help: 'From the line between the motor axes down to the top edge of the paper.' },
  keep: { label: 'Motors when still', def: 0, options: [[0, 'off (no current, no heat)'], [1, 'powered, holding']], help: 'Off: half a second after it stops they get no current. They come back by themselves to move.' },
};

export const DEFAULTS = Object.fromEntries(Object.entries(PARAMS).map(([k, p]) => [k, p.def]));

/** Is this a value the device would accept for this setting? */
export function valid(key, v) {
  const p = PARAMS[key];
  if (!p || typeof v !== 'number' || !Number.isFinite(v)) return false;
  return p.options ? p.options.some(([o]) => o === v) : v >= p.min && v <= p.max;
}

// ── geometry ──────────────────────────────────────────────────────────────
// x0, y0: home, measured from the left motor (after sliding the motors in by w/2).
// ml, mr: the real motors. cl, cr: centres of the circles the pen can't enter.
export function geometry(cfg, releaseMm = 0) {
  const De = cfg.D - cfg.w;
  const x0 = (cfg.rl * cfg.rl - cfg.rr * cfg.rr + De * De) / (2 * De);
  const y2 = cfg.rl * cfg.rl - x0 * x0;
  let error = '';
  if (De < 10) error = 'The motors are closer than the gondola is wide.';
  else if (!(y2 >= 25)) error = 'With these radii the cords can\'t reach the gondola: the two circles don\'t cross. Left + right radius must be more than motor distance − gondola width.';
  const y0 = error ? 250 : Math.sqrt(y2);
  const hx = error ? De / 2 : x0;
  const xmin = -hx - cfg.w / 2 + cfg.side;
  const xmax = De - hx + cfg.w / 2 - cfg.side;
  if (!error && xmin >= xmax) error = 'The side margins leave no space to draw.';
  return {
    error,
    De,
    x0: hx,
    y0,
    rl: cfg.rl,
    rr: cfg.rr,
    clr: Math.max(cfg.clr, releaseMm > 0 ? Math.ceil((releaseMm + 3) / 5) * 5 : 0),
    xmin,
    xmax,
    ymax: cfg.bottom,
    ml: { x: -hx - cfg.w / 2, y: -y0 - cfg.h },
    mr: { x: De - hx + cfg.w / 2, y: -y0 - cfg.h },
    cl: { x: -hx, y: -y0 },
    cr: { x: De - hx, y: -y0 },
  };
}

/**
 * The paper, if it is shown: centred between the motors, its top `pt` below the line between their axes.
 * Only a reference, nothing is limited by it. null when hidden.
 */
export function paperBox(cfg, g) {
  if (!cfg.paper) return null;
  const cx = (g.ml.x + g.mr.x) / 2;
  const y0 = g.ml.y + cfg.pt;
  return { x0: cx - cfg.pw / 2, x1: cx + cfg.pw / 2, y0, y1: y0 + cfg.ph };
}

/** Cord lengths [left, right] with the pen at (x, y). */
export const toCords = (g, x, y) => [Math.hypot(g.x0 + x, g.y0 + y), Math.hypot(g.De - g.x0 - x, g.y0 + y)];

/** Where the pen is with these cord lengths. */
export function toXY(g, l, r) {
  const X = (l * l - r * r + g.De * g.De) / (2 * g.De);
  return { x: X - g.x0, y: Math.sqrt(Math.max(0, l * l - X * X)) - g.y0 };
}

// No cord gets shorter than its radius plus the clearance. A move that would cross the dead zone slides
// along the edge of the circle instead.
const clampCords = (g, [l, r]) => [Math.max(l, g.rl + g.clr), Math.max(r, g.rr + g.clr)];

/** Can the pen draw here? `tol` mm of slack against the clearance. */
export function reachable(g, x, y, tol = 0) {
  if (g.error || x < g.xmin - 0.5 || x > g.xmax + 0.5 || y > g.ymax + 0.5 || y < -g.y0 + 20) return false;
  const [l, r] = toCords(g, x, y);
  return l >= g.rl + g.clr - tol && r >= g.rr + g.clr - tol;
}

/** Radius that puts home (the cord ties) `drop` mm below the motor axes. */
export const radiusFromDrop = (cfg, drop) => Math.hypot((cfg.D - cfg.w) / 2, drop);

// ── the sun (NOAA's formulas, good to ~0.02°) ─────────────────────────────
// t in unix seconds. az: 0 = north, 90 = east. eot: equation of time in minutes.
export function sunPos(t, lat, lon) {
  const T = (t / 86400 + 2440587.5 - 2451545) / 36525;
  const L0 = (280.46646 + T * (36000.76983 + T * 0.0003032)) * RAD;
  const M = (357.52911 + T * (35999.05029 - 0.0001537 * T)) * RAD;
  const e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);
  const C =
    (Math.sin(M) * (1.914602 - T * (0.004817 + 0.000014 * T)) +
      Math.sin(2 * M) * (0.019993 - 0.000101 * T) +
      Math.sin(3 * M) * 0.000289) * RAD;
  const om = (125.04 - 1934.136 * T) * RAD;
  const lam = L0 + C - (0.00569 + 0.00478 * Math.sin(om)) * RAD;
  const ep = (23.43929 - 0.0130042 * T + 0.00256 * Math.cos(om)) * RAD;
  const dec = Math.asin(Math.sin(ep) * Math.sin(lam));
  const y = Math.tan(ep / 2) ** 2;
  const eot =
    (4 / RAD) *
    (y * Math.sin(2 * L0) - 2 * e * Math.sin(M) + 4 * e * y * Math.sin(M) * Math.cos(2 * L0) -
      0.5 * y * y * Math.sin(4 * L0) - 1.25 * e * e * Math.sin(2 * M));
  const minutes = (((t % 86400) / 60 + eot + 4 * lon) % 1440 + 1440) % 1440;
  const ha = (minutes / 4 - 180) * RAD;
  const la = lat * RAD;
  const el = Math.asin(Math.sin(la) * Math.sin(dec) + Math.cos(la) * Math.cos(dec) * Math.cos(ha));
  const az = Math.atan2(Math.sin(ha), Math.cos(ha) * Math.sin(la) - Math.tan(dec) * Math.cos(la)) / RAD + 180;
  return { az, el: el / RAD, eot, dec: dec / RAD };
}

/** Days since 1970 of a calendar date. */
export const dayNumber = (y, m, d) => Math.floor(Date.UTC(y, m - 1, d) / 86400000);
export const dayNumberFromISO = (iso) => dayNumber(...iso.split('-').map(Number));
export const isoFromDayNumber = (n) => new Date(n * 86400000).toISOString().slice(0, 10);
/** The date it is now at the installation. */
export const todayNumber = (cfg, now = Date.now()) => Math.floor((now / 1000 + cfg.tz * 3600) / 86400);

// ── opening hours ─────────────────────────────────────────────────────────
const minuteOfDay = (cfg, t) => ((((t + cfg.tz * 3600) % 86400) + 86400) % 86400) / 60;
const until = (cfg, t, minute) => (((minute - minuteOfDay(cfg, t)) % 1440 + 1440) % 1440) * 60;
/** Out of hours at this moment? Both times the same = never. */
export function isClosed(cfg, t) {
  if (!cfg.hours || cfg.open === cfg.close) return false;
  const m = minuteOfDay(cfg, t);
  return cfg.open < cfg.close ? m < cfg.open || m >= cfg.close : m >= cfg.close && m < cfg.open;
}
export const secondsToOpen = (cfg, t) => (isClosed(cfg, t) ? until(cfg, t, cfg.open) : 0);
/** Seconds until it has to stop, null if it never does. */
export const secondsToClose = (cfg, t) =>
  !cfg.hours || cfg.open === cfg.close ? null : isClosed(cfg, t) ? 0 : until(cfg, t, cfg.close);
/** Seconds it's open every day. */
export const openSeconds = (cfg) =>
  (!cfg.hours || cfg.open === cfg.close ? 1440 : (cfg.close - cfg.open + 1440) % 1440) * 60;
export const hhmm = (minute) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(Math.floor(minute % 60)).padStart(2, '0')}`;

/**
 * The sun from sunrise to sunset, in the order it happens: pts = [[az, el], ...], with az relative to
 * where the sun is at noon (0 = straight ahead, + = to your right). null when it doesn't rise.
 */
export function solarDay(day, cfg, n) {
  const { lat, lon, tz } = cfg;
  let noon = day * 86400 - tz * 3600 + 43200 + (tz * 15 - lon) * 240;
  noon -= sunPos(noon, lat, lon).eot * 60;
  const up = (t) => sunPos(t, lat, lon).el > 0;
  if (!up(noon)) return null;
  const crossing = (far) => {
    if (up(far)) return far; // midnight sun: the whole day
    let a = noon;
    let b = far;
    for (let i = 0; i < 24; i++) {
      const m = (a + b) / 2;
      if (up(m)) a = m;
      else b = m;
    }
    return a;
  };
  const rise = crossing(noon - 43200);
  const set = crossing(noon + 43200);
  const centre = cfg.face === 1 ? 0 : cfg.face === 2 ? 180 : sunPos(noon, lat, lon).dec > lat ? 0 : 180;
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const s = sunPos(rise + ((set - rise) * i) / n, lat, lon);
    pts.push([((s.az - centre + 540) % 360) - 180, Math.max(0, s.el)]);
  }
  return { rise, noon, set, north: centre === 0, pts, maxEl: Math.max(...pts.map((p) => p[1])) };
}

// ── the line on the wall ──────────────────────────────────────────────────
export const PATH_N = 240; // pieces in the line that is drawn
const FIT_N = 96; // and in the ones only used to find the size
const FIT_YEAR = 2026;

// (az, el) to the wall: the horizon is the bottom, and it's `k` mm per degree.
const place = (cfg, k, [az, el]) => [cfg.cx + k * az * (cfg.mir ? -1 : 1), cfg.bottom - k * cfg.asp * el];

/** The most mm per degree with every point of these days outside the dead zone. */
function biggest(cfg, g, days) {
  const fits = (k) => days.every((d) => d.pts.every((p) => reachable(g, ...place(cfg, k, p))));
  let lo = 0;
  let hi = 60;
  for (let i = 0; i < 24; i++) {
    const m = (lo + hi) / 2;
    if (fits(m)) lo = m;
    else hi = m;
  }
  return lo;
}

// One day a month stands for the year (both solstices are the 21st).
const yearDays = (cfg) =>
  [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((m) => solarDay(dayNumber(FIT_YEAR, m, 21), cfg, FIT_N)).filter(Boolean);

/**
 * The line of one day. points: [x, y, reachable]; runs: the stretches that get drawn (one, unless part
 * of it falls in the dead zone); k: mm per degree; year: the solstices, for reference.
 */
export function sunLine(cfg, g, day) {
  const today = solarDay(day, cfg, PATH_N);
  if (g.error || !today) return { day, sun: today, k: 0, points: [], runs: [], year: [], length: 0 };
  const k = cfg.scale * biggest(cfg, g, cfg.fit === 1 ? [solarDay(day, cfg, FIT_N)] : yearDays(cfg));
  const points = today.pts.map((p) => {
    const [x, y] = place(cfg, k, p);
    return [x, y, reachable(g, x, y, 2)];
  });
  const runs = [];
  let run = [];
  const close = () => {
    if (run.length > 1) runs.push(run);
    run = [];
  };
  points.forEach((p) => (p[2] ? run.push(p) : close()));
  close();
  let length = 0;
  runs.forEach((r) => r.forEach((p, i) => i && (length += Math.hypot(p[0] - r[i - 1][0], p[1] - r[i - 1][1]))));
  const year = [[6, 21], [12, 21]]
    .map(([m, d]) => solarDay(dayNumber(FIT_YEAR, m, d), cfg, 60))
    .filter(Boolean)
    .map((d) => d.pts.map((p) => place(cfg, k, p)));
  return { day, sun: today, k, points, runs, year, length };
}

// ── time: the same speed plan the device follows ──────────────────────────
const STEP_MM = 1;
const V0 = 2; // mm/s a move starts and ends at
const HOME_FAST = 600; // steps/s
const HOME_SLOW = 150;
const HOME_BACKOFF = 10; // mm
const LIFT_RATE = 300; // steps/s, when leaving the endstops
const START_SECONDS = 10; // countdown to the first line

/** A move along these points: where the pen is at each moment, as T (s), X, Y. */
export function planTrack(cfg, g, pts, vmax) {
  let cords = clampCords(g, toCords(g, pts[0][0], pts[0][1]));
  const first = toXY(g, ...cords);
  const T = [0];
  const X = [first.x];
  const Y = [first.y];
  const lens = pts.slice(1).map((p, i) => Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]));
  const total = lens.reduce((a, b) => a + b, 0);
  let s = 0;
  let t = 0;
  lens.forEach((len, i) => {
    const n = Math.max(1, Math.ceil(len / STEP_MM));
    const ds = len / n;
    for (let j = 1; j <= n; j++) {
      const mid = s + ds / 2;
      const v = Math.min(vmax, Math.sqrt(V0 * V0 + 2 * cfg.acc * mid), Math.sqrt(V0 * V0 + 2 * cfg.acc * Math.max(0, total - mid)));
      const x = pts[i][0] + ((pts[i + 1][0] - pts[i][0]) * j) / n;
      const y = pts[i][1] + ((pts[i + 1][1] - pts[i][1]) * j) / n;
      const next = clampCords(g, toCords(g, x, y));
      const steps = Math.max(Math.abs(next[0] - cords[0]) * cfg.spl, Math.abs(next[1] - cords[1]) * cfg.spr);
      t += Math.max(ds / v, steps / cfg.rate);
      s += ds;
      cords = next;
      const p = toXY(g, ...next);
      T.push(t);
      X.push(p.x);
      Y.push(p.y);
    }
  });
  return { T, X, Y, dur: t };
}

/** Seconds homing would take from here. */
export function homeTime(cfg, g, x, y) {
  const [l, r] = toCords(g, x, y);
  return Math.max(((l - g.rl) * cfg.spl) / HOME_FAST, ((r - g.rr) * cfg.spr) / HOME_FAST, 0) +
    HOME_BACKOFF * Math.max(cfg.spl, cfg.spr) * (1 / HOME_FAST + 1 / HOME_SLOW);
}

// Lowering takes a fast approach and then 10° every 100 ms, so it doesn't slam (see polar_motion.h).
export const penDownTime = (cfg) => 0.15 + 0.1 * Math.ceil(Math.min(90, Math.abs(cfg.down - cfg.up)) / 10) + cfg.penms / 1000;

// ── live, simulated ───────────────────────────────────────────────────────
const PARK_END = 0;
const PARK_HOME = 1;

// Runs the same steps as the device in LIVE (polar_live.h). step(dt) moves it dt seconds ahead; `start` is
// the moment it's switched on, lineFor(day) the line of each day.
export function createSim(cfg, g, start, lineFor) {
  const s = {
    st: 'idle', // same names the device uses
    t: 0, // simulated seconds since it started
    x: 0,
    y: Math.min(g.ymax * 0.5, 400), // somewhere below, like a real one left there
    pen: false,
    lines: 0, // today's, the ink of the other days isn't shown
    total: 0,
    line: null,
    track: null, // the stretch being drawn, and how far it is
    at: 0,
    run: 0,
    wait: 0,
    log: [],
  };
  let phases = [];
  let phase = null;
  let sinceHome = Infinity;
  let resting = false; // on its way to the place where it waits, or there
  let countdown = true;

  s.clock = () => start + s.t;
  const dayNow = () => Math.floor((s.clock() + cfg.tz * 3600) / 86400);
  const closed = () => isClosed(cfg, s.clock());
  s.line = lineFor(dayNow());

  const note = (text) => {
    s.log.unshift({ at: s.clock(), text });
    s.log.length = Math.min(s.log.length, 30);
  };
  const setLine = () => {
    const line = lineFor(dayNow());
    if (line !== s.line) s.lines = 0; // a new day, a new line
    s.line = line;
  };
  const homeDue = () => sinceHome >= (cfg.rehome > 0 ? cfg.rehome : Infinity);
  const atHome = () => {
    const [l, r] = toCords(g, s.x, s.y);
    return l < g.rl + g.clr + 2 && r < g.rr + g.clr + 2;
  };

  // Both cords wind at once, each until its own endstop; then back off and touch again, slowly.
  const homing = () => {
    const [l0, r0] = toCords(g, s.x, s.y);
    return {
      st: 'home',
      dur: homeTime(cfg, g, s.x, s.y),
      move: (t) => {
        const p = toXY(g, Math.max(g.rl, l0 - (t * HOME_FAST) / cfg.spl), Math.max(g.rr, r0 - (t * HOME_FAST) / cfg.spr));
        s.x = p.x;
        s.y = p.y;
      },
      end: () => {
        sinceHome = 0;
        note('homed');
      },
    };
  };

  const along = (st, track, extra = {}) => {
    let i = 0;
    return {
      st,
      dur: track.dur,
      move: (t) => {
        while (i < track.T.length - 2 && track.T[i + 1] < t) i++;
        const span = track.T[i + 1] - track.T[i] || 1;
        const f = Math.min(1, Math.max(0, (t - track.T[i]) / span));
        s.x = track.X[i] + (track.X[i + 1] - track.X[i]) * f;
        s.y = track.Y[i] + (track.Y[i + 1] - track.Y[i]) * f;
        if (st === 'draw') s.at = i + 1;
      },
      ...extra,
    };
  };

  const still = (st, dur, extra = {}) => ({ st, dur, move: () => {}, ...extra });

  const goTo = (st, target, extra) => {
    // leave the endstops first, then a straight line (that slides around the dead zone)
    const [l, r] = toCords(g, s.x, s.y);
    const lift = Math.max((g.rl + g.clr - l) * cfg.spl, (g.rr + g.clr - r) * cfg.spr, 0) / LIFT_RATE;
    const track = planTrack(cfg, g, [[s.x, s.y], target], cfg.travel);
    return along(st, { ...track, T: track.T.map((t, i) => (i ? t + lift : 0)), dur: track.dur + lift }, extra);
  };

  // One line. Its phases are made when they start: each one begins where the last one ended.
  const drawLine = () => {
    const { runs } = s.line;
    phases = [];
    runs.forEach((run, i) => {
      const last = i === runs.length - 1;
      phases.push(() => goTo('travel', run[0], { cuttable: true }));
      phases.push(() => still('pendown', penDownTime(cfg), {
        cuttable: true,
        begin: () => { s.pen = true; },
        end: () => { if (i === 0) note(`line ${s.total + 1} started`); },
      }));
      phases.push(() => {
        const track = planTrack(cfg, g, run, cfg.speed);
        return along('draw', track, { cuttable: true, begin: () => { s.track = track; s.run = i; s.at = 0; } });
      });
      phases.push(() => still('penup', cfg.penms / 1000, {
        begin: () => { s.pen = false; },
        end: () => {
          if (!last) return;
          s.lines++;
          s.total++;
          sinceHome++;
          s.track = null;
          resting = true;
          note(`line ${s.total} finished`);
        },
      }));
    });
    return phases.shift()();
  };

  // After a line, or out of hours: to the place where it waits, and there it waits.
  const rest = () => {
    const place = closed() ? PARK_HOME : cfg.park;
    if (place !== PARK_END && homeDue()) return homing();
    if (place === PARK_HOME && !atHome()) return goTo('park', [0, 0]);
    if (place !== PARK_HOME && place !== PARK_END) {
      setLine();
      const first = s.line.runs[0]?.[0];
      if (first && Math.hypot(first[0] - s.x, first[1] - s.y) > 3) return goTo('park', first);
    }
    if (closed()) {
      note('closed');
      return still('closed', secondsToOpen(cfg, s.clock()), {
        end: () => {
          sinceHome = Infinity; // the day starts by touching the endstops
          resting = false;
          note('open');
        },
      });
    }
    return still('wait', cfg.wait * 60, {
      cuttable: 'wait',
      end: () => { resting = false; },
    });
  };

  const next = () => {
    if (phases.length) return phases.shift()();
    if (resting) return rest();
    if (homeDue()) return homing();
    if (closed()) {
      resting = true;
      return rest();
    }
    if (countdown) {
      countdown = false;
      return still('start', START_SECONDS);
    }
    setLine();
    return s.line.runs.length ? drawLine() : still('wait', 600);
  };

  // closing time in the middle of something
  const cut = () => {
    if (phase.cuttable === 'wait') return; // resting is still on: next it goes home
    phases = [];
    resting = true;
    s.track = null;
    note('closing time, line left there');
    const up = s.pen;
    s.pen = false;
    if (up) phases.push(() => still('penup', cfg.penms / 1000));
  };

  s.step = (dt) => {
    if (g.error) return;
    for (let guard = 0; dt > 0 && guard < 5000; guard++) {
      if (!phase) {
        phase = next();
        phase.t = 0;
        phase.begin?.();
      }
      const cuts = phase.cuttable === 'wait' || (phase.cuttable && cfg.late === 1);
      const toClose = cuts && cfg.hours && cfg.open !== cfg.close ? until(cfg, s.clock(), cfg.close) : Infinity;
      const use = Math.min(dt, phase.dur - phase.t, toClose);
      phase.t += use;
      s.t += use;
      dt -= use;
      s.st = phase.st;
      phase.move(phase.t);
      s.wait = ['wait', 'start', 'closed'].includes(phase.st) ? phase.dur - phase.t : 0;
      s.pr = phase.st === 'draw' ? phase.t / (phase.dur || 1) : 0;
      if (use === toClose) {
        cut();
        phase = null;
      } else if (phase.t >= phase.dur - 1e-9) {
        phase.end?.();
        phase = null;
      }
    }
  };
  return s;
}

/** Seconds one line takes to draw, and the whole cycle until the next one starts. */
export function estimate(cfg, g, line) {
  if (g.error || !line.runs.length) return null;
  // the wait is added at the end, no need to live it
  const sim = createSim({ ...cfg, wait: 0, hours: 0 }, g, 0, () => line);
  let draw = 0;
  let last = 0;
  let cycle = 0;
  // skip the first line (it starts from wherever it was); measure the second
  for (let i = 0; i < 400000 && sim.total < 2; i++) {
    const before = sim.total;
    sim.step(0.5);
    if (sim.st === 'draw' && sim.total === 1) draw += 0.5;
    if (sim.total !== before) {
      cycle = sim.t - last;
      last = sim.t;
    }
  }
  return { draw, cycle: cycle + cfg.wait * 60 };
}
