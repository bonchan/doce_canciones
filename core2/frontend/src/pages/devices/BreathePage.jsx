import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import CommandPanel from '../../components/CommandPanel';

// breathe — esp32C3_breathe, two pairs (A and B) of 4-wire PWM fans. In each
// pair one fan inhales and the other exhales. A breath is two curves per pair
// (one per fan) looped over `period` ms, the same period for both pairs.
//
// Pair B either plays curves of its own or is linked to A: then it does what
// A does, and its own swap / backwards / delay / strength go on top of that.
// The device works all that out (pairSpeeds() in the sketch); fanCurves()
// here does the same sum to draw the result.
//
// Each curve is edited here as a few control points joined by a smooth line
// (monotone cubic, so it never overshoots past a point: flat stays flat, a
// peak is where you put it). The page samples that line into SAMPLES speeds
// (0..255) for the device to play, and sends the points along so the page
// can reopen them exactly. The device publishes what it's playing (retained)
// on .../config, which shows up as node.config.
//
// Edits are live: they're sent while you drag and the fans follow, but only
// in the device's RAM. "Save to device" sends them once more with save: true,
// which puts them in flash; config.saved says which of the two it is.
//
//   CURVE   {pair: 'a'|'b', in: [..], out: [..], pin: [[t,v]..], pout: [[t,v]..], save}
//           t = 0..999 (thousandths of the breath), v = 0..255
//           save keeps both pairs' curves and the period
//   PERIOD  {value, save}  ms
//   PAIR    {pair, on, swap, reverse, shift: 0..999, depth: 0..1, link, save}
//           any subset; link only for b
//   REVERT  back to the breath in flash
//   PAUSE / RESUME
//   RATE  {value, save}  0.1..10   time multiplier
//   DEPTH {value, save}  0..1      speed multiplier
//   MIN   {value, save}  0..254    duty below which the fans stall
//
// See the command block in esp32C3_breathe.ino.

const SAMPLES = 64;
const MAX_POINTS = 32;  // firmware limit per curve
const W = 1000;         // viewBox width
const H = 200;          // viewBox height per lane
const LANE_PX = 170;    // lane height on screen
const PREVIEW_PX = 90;  // same, for the read-only result
const HIT_POINT_PX = 12;
const HIT_LINE_PX = 12;
const LIVE_MS = 120;    // pause before each live edit, the ones in between are skipped
const HOLD_MS = 3000;   // how long a pair setting shown here waits for the device to report it
const INHALE = '#3b82f6';
const EXHALE = '#f97316';
const DELETE = '#ef4444';
const ROW = { display: 'flex', flexWrap: 'wrap', gap: 8, margin: '8px 0', alignItems: 'center' };
const ON = { outline: '2px solid currentColor', opacity: 1 };

// ── curve math ────────────────────────────────────────────────────────────
// points: [{t: 0..999, v: 0..255}] sorted by t. Returns f(x) for x = 0..1
// through the breath. The curve loops: after the last point it heads back to
// the first one. Monotone cubic (Fritsch–Butland tangents).
function makeCurve(points) {
  const n = points.length;
  if (n === 0) return () => 0;
  if (n === 1) return () => points[0].v;

  const P = points.map((p) => ({ x: p.t / 1000, y: p.v }));
  // two wrapped copies on each side, so every real segment has neighbours
  const E = [
    ...P.slice(-2).map((p) => ({ x: p.x - 1, y: p.y })),
    ...P,
    ...P.slice(0, 2).map((p) => ({ x: p.x + 1, y: p.y })),
  ];
  const h = [];
  const d = [];
  for (let k = 0; k < E.length - 1; k++) {
    h[k] = E[k + 1].x - E[k].x;
    d[k] = h[k] > 0 ? (E[k + 1].y - E[k].y) / h[k] : 0;
  }
  const m = [];
  for (let k = 1; k < E.length - 1; k++) {
    if (d[k - 1] * d[k] <= 0) m[k] = 0;
    else {
      const w1 = 2 * h[k] + h[k - 1];
      const w2 = h[k] + 2 * h[k - 1];
      m[k] = (w1 + w2) / (w1 / d[k - 1] + w2 / d[k]);
    }
  }

  return (x) => {
    let k = 1;
    while (k < E.length - 3 && x >= E[k + 1].x) k++;
    const a = E[k];
    const b = E[k + 1];
    const hk = b.x - a.x;
    if (hk <= 0) return a.y;
    const s = (x - a.x) / hk;
    const s2 = s * s;
    const s3 = s2 * s;
    const y =
      (2 * s3 - 3 * s2 + 1) * a.y +
      (s3 - 2 * s2 + s) * hk * m[k] +
      (-2 * s3 + 3 * s2) * b.y +
      (s3 - s2) * hk * m[k + 1];
    return Math.max(0, Math.min(255, y));
  };
}

const toSamples = (points, n = SAMPLES) => {
  const f = makeCurve(points);
  return Array.from({ length: n }, (_, i) => Math.round(f(i / n)));
};

const pt = (t, v) => ({ t: Math.round(t * 1000), v });

const PRESETS = {
  Calm: () => ({ period: 8000, pin: [pt(0, 0), pt(0.2, 200), pt(0.4, 0)], pout: [pt(0.5, 0), pt(0.7, 180), pt(0.9, 0)] }),
  Deep: () => ({ period: 12000, pin: [pt(0, 0), pt(0.22, 255), pt(0.45, 0)], pout: [pt(0.5, 0), pt(0.72, 230), pt(0.95, 0)] }),
  Panting: () => ({ period: 1500, pin: [pt(0, 0), pt(0.22, 220), pt(0.45, 0)], pout: [pt(0.5, 0), pt(0.72, 220), pt(0.95, 0)] }),
  Sigh: () => ({
    period: 10000,
    pin: [pt(0, 0), pt(0.12, 200), pt(0.24, 120), pt(0.31, 170), pt(0.4, 0)],
    pout: [pt(0.45, 0), pt(0.7, 160), pt(0.95, 0)],
  }),
  Hold: () => ({ period: 10000, pin: [pt(0, 0), pt(0.15, 200), pt(0.3, 0)], pout: [pt(0.6, 0), pt(0.75, 200), pt(0.9, 0)] }),
};

// What B can do with respect to A, as one-click choices. They only set these
// four; the switches and sliders of pair B fine-tune from there.
const PLAIN = { swap: false, reverse: false, shift: 0 };
const RELATIONS = [
  { name: 'Own curves', set: { ...PLAIN, link: false } },
  { name: 'Same as A', set: { ...PLAIN, link: true } },
  { name: 'Opposite of A', set: { ...PLAIN, link: true, swap: true }, title: 'B exhales while A inhales' },
  { name: 'A backwards', set: { ...PLAIN, link: true, reverse: true }, title: 'A\'s breath played from the end to the start' },
  { name: 'Opposite + backwards', set: { ...PLAIN, link: true, swap: true, reverse: true } },
  { name: 'Half a breath after A', set: { ...PLAIN, link: true, shift: 500 } },
];

const samePoints = (a, b) => a.length === b.length && a.every((p, i) => p.t === b[i].t && p.v === b[i].v);
const samePair = (a, b) => samePoints(a.pin, b.pin) && samePoints(a.pout, b.pout);
const sameBreath = (x, y) => x.period === y.period && samePair(x.a, y.a) && samePair(x.b, y.b);

// Points from the device, or — for curves saved without points (older
// firmware, or samples sent by hand) — one point every 8th sample. A curve
// that's all zero without points is simply a cleared one.
function pointsFromConfig(raw, samples) {
  if (Array.isArray(raw) && raw.length > 0) {
    return raw.map(([t, v]) => ({ t, v })).sort((a, b) => a.t - b.t);
  }
  if (samples.every((v) => v === 0)) return [];
  const n = samples.length;
  const step = Math.max(1, Math.round(n / 8));
  const out = [];
  for (let i = 0; i < n; i += step) out.push({ t: Math.round((i / n) * 1000), v: samples[i] });
  return out;
}

function fromConfig(config) {
  const { a, b } = config;
  if (![a, b].every((p) => p && Array.isArray(p.in) && Array.isArray(p.out))) return null;
  const pair = (p) => ({ pin: pointsFromConfig(p.pin, p.in), pout: pointsFromConfig(p.pout, p.out) });
  return {
    period: config.period || 8000,
    a: pair(a),
    b: pair(b),
    inFlash: config.saved !== false,
  };
}

const settingsFrom = (p = {}) => ({
  on: p.on !== false,
  link: p.link === true,
  swap: p.swap === true,
  reverse: p.reverse === true,
  shift: typeof p.shift === 'number' ? p.shift : 0,
  depth: typeof p.depth === 'number' ? Math.round(p.depth * 100) / 100 : 1,
});

const curveParams = (pair, { pin, pout }) => ({
  pair,
  in: toSamples(pin),
  out: toSamples(pout),
  pin: pin.map((p) => [p.t, p.v]),
  pout: pout.map((p) => [p.t, p.v]),
});

const calmBreath = () => {
  const { period, pin, pout } = PRESETS.Calm();
  return { period, a: { pin, pout }, b: { pin, pout } };
};

// Where in its curves a pair is when the breath is at x (both 0..1).
function pairTime(s, x) {
  let t = x - s.shift / 1000;
  if (t < 0) t += 1;
  return s.reverse ? 1 - t : t;
}

// What the two fans of a pair end up doing: {in, out}, each f(x) -> 0..255.
// Same as pairSpeeds() in the sketch.
function fanCurves(breath, settings, pair) {
  const s = settings[pair];
  const base = pair === 'b' && s.link
    ? fanCurves(breath, settings, 'a')
    : { in: makeCurve(breath[pair].pin), out: makeCurve(breath[pair].pout) };
  const play = (f) => (x) => f(pairTime(s, x)) * s.depth;
  return s.swap ? { in: play(base.out), out: play(base.in) } : { in: play(base.in), out: play(base.out) };
}

// polyline (viewBox units) of a curve over the whole breath
function curvePolyline(f, steps = 250) {
  const pts = [];
  for (let i = 0; i <= steps; i++) pts.push(`${(i / steps) * W},${H - (f(i / steps) / 255) * H}`);
  return pts.join(' ');
}

// ── sending in order ──────────────────────────────────────────────────────
// Commands are separate HTTP requests, so two sent close together can swap
// places on the way, and the device would be left on the older one. These go
// out one at a time, each after the backend has passed on the previous one.
//   send()      everything that has to arrive. `replaces` lists the live
//               edits it makes pointless: whatever of them is still waiting
//               is dropped.
//   sendLive()  while dragging: only the newest value is sent. `key` says
//               which edits are the same thing being dragged.
function useOrderedCommands(deviceId, sendCommand) {
  const chain = useRef(Promise.resolve());
  const waiting = useRef({});  // key -> {params} of the live edit in the queue

  const send = (capability, params = {}, replaces = [capability]) => {
    replaces.forEach((key) => delete waiting.current[key]);
    chain.current = chain.current.then(() => sendCommand(deviceId, capability, params));
  };

  const sendLive = (capability, params, key = capability) => {
    if (waiting.current[key]) {
      waiting.current[key].params = params;
      return;
    }
    const edit = { params };
    waiting.current[key] = edit;
    chain.current = chain.current
      .then(() => new Promise((resolve) => setTimeout(resolve, LIVE_MS)))
      .then(() => {
        if (waiting.current[key] !== edit) return undefined;  // dropped by send()
        delete waiting.current[key];
        return sendCommand(deviceId, capability, edit.params);
      });
  };

  return { send, sendLive };
}

// ── drawing ───────────────────────────────────────────────────────────────
// The stretched svg behind every lane: grid, time marks, then the curves.
function Plot({ period, children }) {
  const seconds = period / 1000;
  const tickEvery = seconds > 20 ? 5 : seconds > 6 ? 1 : 0.5;
  const ticks = [];
  for (let s = tickEvery; s < seconds - 1e-9; s += tickEvery) ticks.push(s);

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block', pointerEvents: 'none' }}
    >
      {[0.25, 0.5, 0.75].map((g) => (
        <line key={g} x1={0} x2={W} y1={H * g} y2={H * g} stroke="var(--border)" vectorEffect="non-scaling-stroke" />
      ))}
      {ticks.map((s) => (
        <line key={s} x1={(s / seconds) * W} x2={(s / seconds) * W} y1={0} y2={H}
          stroke="var(--border)" vectorEffect="non-scaling-stroke" />
      ))}
      {children}
    </svg>
  );
}

function Curve({ f, color }) {
  const line = curvePolyline(f);
  return (
    <>
      <polygon points={`0,${H} ${line} ${W},${H}`} fill={color} fillOpacity={0.22} />
      <polyline points={line} fill="none" stroke={color} strokeWidth={2} vectorEffect="non-scaling-stroke" />
    </>
  );
}

// The moving line. Telemetry only says where the breath is once a second, so
// it advances by itself in between, straight on the DOM: the page doesn't
// re-render for it. `settings` moves it the way that pair is played (delayed,
// backwards); without them it's the breath itself.
function Playhead({ clock, settings }) {
  const ref = useRef(null);
  const { t, at, period, rate, running } = clock;
  const shift = settings ? settings.shift : 0;
  const reverse = settings ? settings.reverse : false;
  useEffect(() => {
    let raf;
    const loop = () => {
      const ms = running ? t + Math.max(0, performance.now() - at) * rate : t;
      const x = pairTime({ shift, reverse }, (ms % period) / period);
      if (ref.current) ref.current.style.left = `${x * 100}%`;
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [t, at, period, rate, running, shift, reverse]);

  return (
    <div ref={ref} style={{
      position: 'absolute', top: 0, bottom: 0, width: 2, marginLeft: -1, background: 'var(--text-h)', pointerEvents: 'none',
    }} />
  );
}

// What a pair's two fans really do, after everything (read-only).
function Preview({ label, note, fans, on, period, clock, live }) {
  return (
    <div style={{ margin: '10px 0' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12 }}>
        <span><b>{label}</b> <span className="dim">{note}</span></span>
        <span className="dim" style={{ fontVariantNumeric: 'tabular-nums' }}>
          <span style={{ color: INHALE }}>inhale {live.in ?? '-'}</span>
          {' · '}
          <span style={{ color: EXHALE }}>exhale {live.out ?? '-'}</span>
        </span>
      </div>
      <div style={{
        position: 'relative', height: PREVIEW_PX, overflow: 'hidden', border: '1px solid var(--border)',
        borderRadius: 6, background: 'var(--code-bg)', opacity: on ? 1 : 0.4,
      }}>
        <Plot period={period}>
          {on && <Curve f={fans.in} color={INHALE} />}
          {on && <Curve f={fans.out} color={EXHALE} />}
        </Plot>
        {clock && <Playhead clock={clock} />}
      </div>
    </div>
  );
}

// ── one fan's lane ────────────────────────────────────────────────────────
// Drag a point to move it. Drag from the line to add a point there. Click a
// point in delete mode (or right-click it any time) to remove it. `saved`
// (points, or null when unknown) is drawn dashed while it's different.
function Lane({ label, note, color, points, onChange, saved, period, clock, settings, deleteMode }) {
  const boxRef = useRef(null);
  const drag = useRef(null);  // index of the point being dragged
  const [hover, setHover] = useState(null);  // 'point' | 'line' | null
  const [dragging, setDragging] = useState(false);

  const f = makeCurve(points);

  const locate = (e) => {
    const r = boxRef.current.getBoundingClientRect();
    const x = Math.max(0, Math.min(r.width, e.clientX - r.left));
    const y = Math.max(0, Math.min(r.height, e.clientY - r.top));
    return { x, y, w: r.width, h: r.height };
  };

  const hitPoint = ({ x, y, w, h }) => {
    let best = -1;
    let bestDist = HIT_POINT_PX;
    points.forEach((p, i) => {
      const dist = Math.hypot((p.t / 1000) * w - x, (1 - p.v / 255) * h - y);
      if (dist <= bestDist) {
        best = i;
        bestDist = dist;
      }
    });
    return best;
  };

  const onLine = ({ x, y, w, h }) => Math.abs((1 - f(x / w) / 255) * h - y) <= HIT_LINE_PX;

  const remove = (i) => onChange(points.filter((_, j) => j !== i));

  // Keep the point between its neighbours so the order (and the index being
  // dragged) never changes under the pointer.
  const moveTo = (i, { x, y, w, h }) => {
    const lo = i > 0 ? points[i - 1].t + 1 : 0;
    const hi = i < points.length - 1 ? points[i + 1].t - 1 : 999;
    const t = Math.max(lo, Math.min(hi, Math.round((x / w) * 1000)));
    const v = Math.max(0, Math.min(255, Math.round((1 - y / h) * 255)));
    onChange(points.map((p, j) => (j === i ? { t, v } : p)));
  };

  const onPointerDown = (e) => {
    if (e.button === 2) return;  // right-click is handled by onContextMenu
    const at = locate(e);
    const i = hitPoint(at);

    if (deleteMode) {
      if (i >= 0) remove(i);
      return;
    }
    if (i >= 0) {
      drag.current = i;  // dragging an existing point never creates one
    } else if (onLine(at) && points.length < MAX_POINTS) {
      const t = Math.min(999, Math.round((at.x / at.w) * 1000));
      if (points.some((p) => p.t === t)) return;
      const v = Math.round(f(t / 1000));
      const next = [...points, { t, v }].sort((a, b) => a.t - b.t);
      drag.current = next.findIndex((p) => p.t === t);
      onChange(next);
    } else {
      return;
    }
    setDragging(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e) => {
    const at = locate(e);
    if (drag.current !== null) {
      moveTo(drag.current, at);
      return;
    }
    setHover(hitPoint(at) >= 0 ? 'point' : !deleteMode && onLine(at) ? 'line' : null);
  };

  const endDrag = () => {
    drag.current = null;
    setDragging(false);
  };

  let cursor = 'default';
  if (deleteMode) cursor = hover === 'point' ? 'pointer' : 'default';
  else if (dragging) cursor = 'grabbing';
  else if (hover === 'point') cursor = 'grab';
  else if (hover === 'line') cursor = 'copy';

  return (
    <div style={{ margin: '10px 0' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
        <span><b style={{ color }}>{label}</b> <span className="dim">{note}</span></span>
        <span className="dim" style={{ fontVariantNumeric: 'tabular-nums' }}>
          {points.length} points
        </span>
      </div>
      <div
        ref={boxRef}
        style={{
          position: 'relative',
          height: LANE_PX,
          border: `1px solid ${deleteMode ? DELETE : 'var(--border)'}`,
          borderRadius: 6,
          background: 'var(--code-bg)',
          touchAction: 'none',
          userSelect: 'none',
          cursor,
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerLeave={() => drag.current === null && setHover(null)}
        onContextMenu={(e) => {
          e.preventDefault();
          const i = hitPoint(locate(e));
          if (i >= 0) remove(i);
        }}
      >
        <Plot period={period}>
          <Curve f={f} color={color} />
          {saved && !samePoints(saved, points) && (
            <polyline points={curvePolyline(makeCurve(saved))} fill="none" stroke="var(--text)"
              strokeWidth={1} strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
          )}
        </Plot>
        {clock && <Playhead clock={clock} settings={settings} />}
        {/* points as HTML so they stay round while the svg stretches */}
        {points.map((p, i) => (
          <div
            key={i}
            style={{
              position: 'absolute',
              left: `${(p.t / 1000) * 100}%`,
              top: `${(1 - p.v / 255) * 100}%`,
              width: 12,
              height: 12,
              marginLeft: -6,
              marginTop: -6,
              borderRadius: '50%',
              background: deleteMode ? DELETE : color,
              border: '2px solid var(--bg)',
              boxShadow: '0 0 0 1px var(--text-h)',
              pointerEvents: 'none',
            }}
          />
        ))}
      </div>
    </div>
  );
}

function Slider({ id, label, value, readout, min, max, step, onChange, onCommit }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '84px 64px minmax(0, 1fr)', alignItems: 'center', gap: 12, margin: '8px 0' }}>
      <label htmlFor={id}>{label}</label>
      <span style={{ fontVariantNumeric: 'tabular-nums', textAlign: 'right', opacity: 0.75 }}>{readout}</span>
      <input id={id} type="range" style={{ width: '100%', minWidth: 0 }} min={min} max={max} step={step} value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        onMouseUp={onCommit} onTouchEnd={onCommit} onKeyUp={onCommit} />
    </div>
  );
}

function Toggle({ on, onClick, title, children }) {
  return (
    <button className="jog-btn" style={on ? ON : null} aria-pressed={on} title={title} onClick={onClick}>
      {children}
    </button>
  );
}

// ── one pair ──────────────────────────────────────────────────────────────
// pair: 'a' | 'b'. curves: its {pin, pout}. settings: see settingsFrom().
//   onCurves({pin?, pout?})   a live curve edit
//   onPreset(name)
//   onCopy()                  take the other pair's curves
//   setNow({..})              change settings and save them
//   setLive(key, value)       same, while a slider is being dragged
function PairCard({ pair, curves, saved, settings, period, clock, onCurves, onPreset, onCopy, setNow, setLive }) {
  const [deleteMode, setDeleteMode] = useState(false);
  const name = pair.toUpperCase();
  const other = pair === 'a' ? 'B' : 'A';
  const linked = pair === 'b' && settings.link;
  const { on, swap, reverse, shift, depth } = settings;
  const isRelation = ({ set }) => (set.link
    ? Object.keys(set).every((k) => settings[k] === set[k])
    : !settings.link);

  return (
    <section className="card">
      <h3>Pair {name}</h3>

      <div style={ROW}>
        <Toggle on={on} onClick={() => setNow({ on: true })}>On</Toggle>
        <Toggle on={!on} onClick={() => setNow({ on: false })}>Off</Toggle>
      </div>

      {pair === 'b' && (
        <>
          <div style={ROW}>
            <span>B plays:</span>
            {RELATIONS.map((r) => (
              <Toggle key={r.name} on={isRelation(r)} title={r.title} onClick={() => setNow(r.set)}>{r.name}</Toggle>
            ))}
          </div>
          {linked && (
            <p className="dim">
              B follows A, with A's own settings included: change A and B changes with it.
              What you set below goes on top. B's own curves are kept for when you
              go back to "Own curves".
            </p>
          )}
        </>
      )}

      {!linked && (
        <>
          <div style={ROW}>
            <span>Presets:</span>
            {Object.keys(PRESETS).map((p) => (
              <button key={p} className="jog-btn" onClick={() => onPreset(p)}>{p}</button>
            ))}
          </div>

          <Lane label="Inhale" note={swap ? 'plays on the exhale fan' : ''} color={INHALE}
            points={curves.pin} onChange={(p) => onCurves({ pin: p })} saved={saved && saved.pin}
            period={period} clock={clock} settings={settings} deleteMode={deleteMode} />
          <Lane label="Exhale" note={swap ? 'plays on the inhale fan' : ''} color={EXHALE}
            points={curves.pout} onChange={(p) => onCurves({ pout: p })} saved={saved && saved.pout}
            period={period} clock={clock} settings={settings} deleteMode={deleteMode} />

          <div style={ROW}>
            <button
              className="jog-btn"
              style={deleteMode ? { ...ON, color: DELETE } : null}
              onClick={() => setDeleteMode((d) => !d)}
            >
              {deleteMode ? 'Delete mode: on' : 'Delete mode'}
            </button>
            <button className="jog-btn" onClick={() => onCurves({ pin: [] })}>Clear inhale</button>
            <button className="jog-btn" onClick={() => onCurves({ pout: [] })}>Clear exhale</button>
            <button className="jog-btn" onClick={onCopy}>Copy {other}'s curves here</button>
          </div>
        </>
      )}

      <div style={ROW}>
        <span>Play it:</span>
        <Toggle on={swap} title="The inhale curve goes to the exhale fan and the other way round"
          onClick={() => setNow({ swap: !swap })}>
          Inhale ⇄ exhale
        </Toggle>
        <Toggle on={reverse} title="From the end of the breath to the start"
          onClick={() => setNow({ reverse: !reverse })}>
          Backwards
        </Toggle>
      </div>
      <Slider id={`pair-${pair}-shift`} label={linked ? 'After A' : 'Delay'} value={shift}
        readout={`${((shift / 1000) * period / 1000).toFixed(2)} s`} min={0} max={990} step={10}
        onChange={(v) => setLive('shift', v)} onCommit={() => setNow({ shift })} />
      <Slider id={`pair-${pair}-depth`} label="Strength" value={depth}
        readout={`${Math.round(depth * 100)}%`} min={0} max={1} step={0.01}
        onChange={(v) => setLive('depth', v)} onCommit={() => setNow({ depth })} />
    </section>
  );
}

// a pair's settings in a few words, next to its preview
function describe(pair, s) {
  if (!s.on) return 'off';
  const words = [];
  if (pair === 'b') words.push(s.link ? 'follows A' : 'own curves');
  if (s.swap) words.push('inhale ⇄ exhale');
  if (s.reverse) words.push('backwards');
  if (s.shift) words.push('delayed');
  return words.join(', ');
}

// ── page ──────────────────────────────────────────────────────────────────
export default function BreathePage({ node, sendCommand, error }) {
  const caps = node.capabilities || { publishes: [], subscribes: [] };
  const telemetry = node.telemetry || {};
  const config = node.config || {};
  const device = fromConfig(config);  // what it's playing now
  const oldSketch = !device && Array.isArray(config.in);  // from before there were two pairs
  const { send, sendLive } = useOrderedCommands(node.device_id, sendCommand);

  // The draft follows the device, except from an edit until the device
  // reports that same breath back (a moment after you stop dragging).
  const [draft, setDraft] = useState(() => device || calmBreath());
  const [dirty, setDirty] = useState(false);
  // The breath in flash, as far as this page has seen: the device only
  // reports the one it's playing.
  const [flashed, setFlashed] = useState(() => (device && device.inFlash ? device : null));

  const deviceKey = JSON.stringify(device);
  const [seenKey, setSeenKey] = useState(deviceKey);
  if (deviceKey !== seenKey) {
    setSeenKey(deviceKey);
    if (device && device.inFlash) setFlashed(device);
    if (device && !dirty) setDraft(device);
  }
  const matchesDevice = !!device && sameBreath(device, draft);
  if (dirty && matchesDevice) setDirty(false);
  const isSaved = matchesDevice && device.inFlash;

  // patch: any of period, a, b. Only what changed is sent.
  const edit = (patch) => {
    setDraft({ ...draft, ...patch });
    setDirty(true);
    if (patch.period) sendLive('PERIOD', { value: patch.period });
    ['a', 'b'].forEach((p) => {
      if (patch[p]) sendLive('CURVE', curveParams(p, patch[p]), `CURVE:${p}`);
    });
  };

  // the whole breath again, in case a live edit got lost on the way
  const saveToDevice = () => {
    send('PERIOD', { value: draft.period });
    send('CURVE', curveParams('a', draft.a), ['CURVE:a']);
    send('CURVE', { ...curveParams('b', draft.b), save: true }, ['CURVE:b']);
  };

  const revert = () => {
    send('REVERT', {}, ['PERIOD', 'CURVE:a', 'CURVE:b']);
    if (flashed || device) setDraft(flashed || device);
    setDirty(false);
  };

  // Pair settings: what the device reports, with the ones just changed here
  // on top for a moment, so buttons and sliders don't wait for the round trip.
  const [held, setHeld] = useState({});
  const holdTimer = useRef(null);
  const hold = (p, patch) => {
    setHeld((h) => ({ ...h, [p]: { ...h[p], ...patch } }));
    clearTimeout(holdTimer.current);
    holdTimer.current = setTimeout(() => setHeld({}), HOLD_MS);
  };
  const settings = {
    a: { ...settingsFrom(config.a), ...held.a },
    b: { ...settingsFrom(config.b), ...held.b },
  };
  const setPairNow = (p, patch) => {
    hold(p, patch);
    send('PAIR', { pair: p, ...patch, save: true }, Object.keys(patch).map((k) => `PAIR:${p}:${k}`));
  };
  const setPairLive = (p, key, value) => {
    hold(p, { [key]: value });
    sendLive('PAIR', { pair: p, [key]: value }, `PAIR:${p}:${key}`);
  };

  // Playback settings: follow the device, except while a slider is being moved.
  const [rate, setRate] = useState(1);
  const [depth, setDepth] = useState(1);
  const [minDuty, setMinDuty] = useState(20);
  const touched = useRef({});
  useEffect(() => {
    if (!touched.current.rate && typeof config.rate === 'number') setRate(Math.round(config.rate * 100) / 100);
    if (!touched.current.depth && typeof config.depth === 'number') setDepth(Math.round(config.depth * 100) / 100);
    if (!touched.current.min && typeof config.min === 'number') setMinDuty(config.min);
  }, [config.rate, config.depth, config.min]);
  const commit = (name, capability, value) => {
    touched.current[name] = false;
    send(capability, { value, save: true });
  };

  // config is republished the moment PAUSE/RESUME lands; telemetry lags up to a second
  const running = typeof config.running === 'boolean' ? config.running : telemetry.running !== 0;

  // Where the breath was at the last telemetry, for the playheads
  const [tick, setTick] = useState(null);
  useEffect(() => {
    if (typeof telemetry.t === 'number') setTick({ t: telemetry.t, at: performance.now() });
  }, [telemetry.t, telemetry.millis]);
  const clock = tick && node.online ? {
    ...tick,
    period: (device && device.period) || draft.period,
    rate: typeof config.rate === 'number' ? config.rate : 1,
    running,
  } : null;

  const preview = (p) => {
    const fans = fanCurves(draft, settings, p);
    return { in: (x) => fans.in(x) * depth, out: (x) => fans.out(x) * depth };
  };

  const pairCard = (p) => {
    const other = p === 'a' ? 'b' : 'a';
    return (
      <PairCard
        pair={p}
        curves={draft[p]}
        saved={flashed && flashed[p]}
        settings={settings[p]}
        period={draft.period}
        clock={clock}
        onCurves={(patch) => edit({ [p]: { ...draft[p], ...patch } })}
        onPreset={(name) => {
          const { period, pin, pout } = PRESETS[name]();
          edit({ period, [p]: { pin, pout } });
        }}
        onCopy={() => edit({ [p]: draft[other] })}
        setNow={(patch) => setPairNow(p, patch)}
        setLive={(key, value) => setPairLive(p, key, value)}
      />
    );
  };

  return (
    <div className="app device-page">
      <Link className="back-link" to="/devices">&larr; Back to devices</Link>

      <header className="header">
        <div>
          <h2>Breathe <span className="device-id">{node.device_id}</span></h2>
          <div className={`status-badge ${node.online ? 'connected' : 'disconnected'}`}>
            {node.online ? 'Online' : 'Offline'}
          </div>
        </div>
      </header>

      {error && <div className="error-banner">{error}</div>}
      {oldSketch && (
        <div className="error-banner">
          This device still has the sketch for one pair of fans. Flash the current esp32C3_breathe to use this page.
        </div>
      )}

      <div className="meta-row">
        <span>Zone: <b>{node.zone || '-'}</b></span>
        <span>FW: <b>{node.fw || '-'}</b></span>
        <span>State: <b>{device ? (running ? 'breathing' : 'paused') : '-'}</b></span>
      </div>

      <section className="card">
        <h3>Breath</h3>
        <p className="dim">What the four fans do over one breath; it loops. Pairs A and B share its length.</p>

        <Preview label="A" note={describe('a', settings.a)} fans={preview('a')} on={settings.a.on}
          period={draft.period} clock={clock} live={{ in: telemetry.inhale, out: telemetry.exhale }} />
        <Preview label="B" note={describe('b', settings.b)} fans={preview('b')} on={settings.b.on}
          period={draft.period} clock={clock} live={{ in: telemetry.inhale_b, out: telemetry.exhale_b }} />

        <div style={ROW}>
          <label htmlFor="breath-period">Breath length</label>
          <input
            id="breath-period"
            type="number"
            min={0.5}
            max={120}
            step={0.5}
            value={draft.period / 1000}
            onChange={(e) => {
              const s = Number(e.target.value);
              if (s >= 0.5 && s <= 120) edit({ period: Math.round(s * 1000) });
            }}
            style={{ width: 80 }}
          />
          <span>seconds</span>
        </div>

        <div style={ROW}>
          <button className="jog-btn" style={isSaved ? null : ON} disabled={isSaved || oldSketch} onClick={saveToDevice}>
            Save to device
          </button>
          <button className="jog-btn" disabled={!device || isSaved} onClick={revert}>
            Back to saved version
          </button>
          <span className="dim">
            {!device ? 'Device hasn\'t reported its curves yet.'
              : isSaved ? 'Saved on device.'
                : matchesDevice ? 'Playing on the device, not saved yet.'
                  : 'Not on the device yet.'}
          </span>
        </div>
        <p className="dim">
          Curves and breath length play right away but need "Save to device" to
          survive a restart. Everything else (on/off, what B plays, backwards,
          sliders) saves itself.
        </p>
        <p className="dim">
          Curves: higher = faster. Drag a point to move it, drag from the line to
          add one. Delete mode (or right-click a point) removes points. The dashed
          line is the saved version, when it differs from yours. Presets also set
          the breath length, for both pairs.
        </p>
      </section>

      {pairCard('a')}
      {pairCard('b')}

      <section className="card">
        <h3>Playback, all fans</h3>
        <p className="dim">The fans follow as you drag; it's saved on the device when you let go of the slider.</p>
        <div style={ROW}>
          <button className="jog-btn" style={running ? ON : null} onClick={() => sendCommand(node.device_id, 'RESUME', {})}>
            Breathe
          </button>
          <button className="jog-btn halt-btn" style={!running ? ON : null} onClick={() => sendCommand(node.device_id, 'PAUSE', {})}>
            Pause
          </button>
        </div>
        <Slider id="breath-rate" label="Rate" value={rate} readout={`${rate.toFixed(2)}×`} min={0.1} max={4} step={0.05}
          onChange={(v) => { touched.current.rate = true; setRate(v); sendLive('RATE', { value: v }); }}
          onCommit={() => commit('rate', 'RATE', rate)} />
        <Slider id="breath-depth" label="Depth" value={depth} readout={`${Math.round(depth * 100)}%`} min={0} max={1} step={0.01}
          onChange={(v) => { touched.current.depth = true; setDepth(v); sendLive('DEPTH', { value: v }); }}
          onCommit={() => commit('depth', 'DEPTH', depth)} />
        <Slider id="breath-min" label="Min duty" value={minDuty} readout={minDuty} min={0} max={200} step={1}
          onChange={(v) => { touched.current.min = true; setMinDuty(v); sendLive('MIN', { value: v }); }}
          onCommit={() => commit('min', 'MIN', minDuty)} />
        <p className="dim">
          Min duty: the lowest power the fans get whenever a curve is above zero. Raise
          it if they stop at the quiet parts of the breath.
        </p>
      </section>

      <CommandPanel deviceId={node.device_id} capabilities={caps.subscribes || []} onCommand={sendCommand} />
    </div>
  );
}
