import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import CommandPanel from '../../components/CommandPanel';

// breathe — esp32C3_breathe, two pairs (A and B) of 4-wire PWM fans. In each
// pair one fan inhales and the other exhales. A breath is two curves per pair
// (one per fan) looped over `period` ms, the same period for both pairs.
//
// Pair B plays either A's curves (linked) or curves of its own.
//
// Everything on this page is drawn as the breath is meant to be: inhale is
// inhale. If a pair's two fans are plugged in the wrong way round, "Cables
// swapped" sends each curve to the other output and the drawings stay as
// they are. See wiringOf().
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
//           any subset; link only for b. reverse and shift aren't used here.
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
const LANE_PX = 140;    // lane height on screen
const BREATH_PX = 150;  // same, for the whole breath on top
const HIT_POINT_PX = 12;
const HIT_LINE_PX = 12;
const LIVE_MS = 120;    // pause before each live edit, the ones in between are skipped
const HOLD_MS = 3000;   // how long a pair setting shown here waits for the device to report it
const INHALE = '#3b82f6';
const EXHALE = '#f97316';
const DELETE = '#ef4444';
const ROW = { display: 'flex', flexWrap: 'wrap', gap: 8, margin: '8px 0', alignItems: 'center' };
const ON = { outline: '2px solid currentColor', opacity: 1 };
// two columns, one below the other only where there's no room (phone, device list)
const COLUMNS = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 340px), 1fr))', gap: 16, marginTop: 16 };
const FIELDSET = { border: 0, margin: 0, padding: 0, minWidth: 0 };
// the pins in esp32C3_breathe.ino (PIN_INHALE, PIN_EXHALE), only to label the tests
const PINS = { a: { in: 6, out: 5 }, b: { in: 7, out: 10 } };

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

// Which pairs have their two fans plugged in the wrong way round. On the
// device a linked B takes A's swap too and puts its own on top, but how B is
// plugged in has nothing to do with A, so that's undone here. setWiring() in
// the page does it the other way round.
const wiringOf = ({ a, b }) => ({ a: a.swap, b: b.link ? a.swap !== b.swap : b.swap });

// What a pair breathes, with its strength: {in, out}, each f(x) -> 0..255.
function breathCurves(breath, settings, pair) {
  const linked = pair === 'b' && settings.b.link;
  const { pin, pout } = linked ? breath.a : breath[pair];
  const depth = settings[pair].depth * (linked ? settings.a.depth : 1);
  const fin = makeCurve(pin);
  const fout = makeCurve(pout);
  return { in: (x) => fin(x) * depth, out: (x) => fout(x) * depth };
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
//               `wanted` is asked when its turn comes: false = don't send.
//   sendLive()  while dragging: only the newest value is sent. `key` says
//               which edits are the same thing being dragged.
function useOrderedCommands(deviceId, sendCommand) {
  const chain = useRef(Promise.resolve());
  const waiting = useRef({});  // key -> {params} of the live edit in the queue

  const send = (capability, params = {}, replaces = [capability], wanted = () => true) => {
    replaces.forEach((key) => delete waiting.current[key]);
    chain.current = chain.current.then(() => (wanted() ? sendCommand(deviceId, capability, params) : undefined));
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

function Curve({ f, color, dashed }) {
  const line = curvePolyline(f);
  return (
    <>
      {!dashed && <polygon points={`0,${H} ${line} ${W},${H}`} fill={color} fillOpacity={0.22} />}
      <polyline points={line} fill="none" stroke={color} strokeWidth={2} vectorEffect="non-scaling-stroke"
        strokeDasharray={dashed ? '6 5' : undefined} />
    </>
  );
}

// The moving line. Telemetry only says where the breath is once a second, so
// it advances by itself in between, straight on the DOM: the page doesn't
// re-render for it.
function Playhead({ clock }) {
  const ref = useRef(null);
  const { t, at, period, rate, running } = clock;
  useEffect(() => {
    let raf;
    const loop = () => {
      const ms = running ? t + Math.max(0, performance.now() - at) * rate : t;
      if (ref.current) ref.current.style.left = `${((ms % period) / period) * 100}%`;
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [t, at, period, rate, running]);

  return (
    <div ref={ref} style={{
      position: 'absolute', top: 0, bottom: 0, width: 2, marginLeft: -1, background: 'var(--text-h)', pointerEvents: 'none',
    }} />
  );
}

// ── one fan's lane ────────────────────────────────────────────────────────
// Drag a point to move it. Drag from the line to add a point there. Click a
// point in delete mode (or right-click it any time) to remove it. `saved`
// (points, or null when unknown) is drawn dashed while it's different. `live`
// is what that fan is getting now. `readOnly`: just look.
function Lane({ label, color, points, onChange, saved, period, clock, live, deleteMode, readOnly }) {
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
    if (readOnly || e.button === 2) return;  // right-click is handled by onContextMenu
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
    if (readOnly) return;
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
  if (readOnly) cursor = 'default';
  else if (deleteMode) cursor = hover === 'point' ? 'pointer' : 'default';
  else if (dragging) cursor = 'grabbing';
  else if (hover === 'point') cursor = 'grab';
  else if (hover === 'line') cursor = 'copy';

  return (
    <div style={{ margin: '10px 0' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
        <b style={{ color }}>{label}</b>
        <span className="dim" style={{ fontVariantNumeric: 'tabular-nums' }}>
          now {live ?? '-'}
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
          if (readOnly) return;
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
        {clock && <Playhead clock={clock} />}
        {/* points as HTML so they stay round while the svg stretches */}
        {!readOnly && points.map((p, i) => (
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
// pair: 'a' | 'b'. curves: the {pin, pout} it plays. settings: see
// settingsFrom(). locked: a fan is being tested, nothing here can change.
//   onCurves({pin?, pout?})   a live curve edit
//   onPreset(name)
//   onCopy()                  take the other pair's curves
//   onLink(bool)              b only: play A's curves, or its own
//   setNow({..})              change settings and save them
//   setLive(key, value)       same, while a slider is being dragged
function PairCard({
  id, pair, curves, saved, settings, period, clock, live, locked, onCurves, onPreset, onCopy, onLink, setNow, setLive,
}) {
  const [deleteMode, setDeleteMode] = useState(false);
  const { on, depth } = settings;
  const linked = pair === 'b' && settings.link;
  const readOnly = linked || locked;
  // set with an earlier version of this page, and still making the fans do
  // something else than what's drawn
  const leftover = settings.reverse || settings.shift > 0;

  const lane = (label, color, key, value) => (
    <Lane label={label} color={color} points={curves[key]} onChange={(p) => onCurves({ [key]: p })}
      saved={saved && !linked ? saved[key] : null} period={period} clock={clock} live={value}
      deleteMode={deleteMode && !readOnly} readOnly={readOnly} />
  );

  return (
    <section className="card" style={{ minWidth: 0 }}>
      <fieldset disabled={locked} style={{ ...FIELDSET, opacity: locked ? 0.5 : 1 }}>
        <div style={{ ...ROW, marginTop: 0, justifyContent: 'space-between' }}>
          <h3 style={{ margin: 0 }}>{pair.toUpperCase()}</h3>
          <div style={{ ...ROW, margin: 0 }}>
            {pair === 'b' && (
              <>
                <Toggle on={linked} onClick={() => onLink(true)}>Same as A</Toggle>
                <Toggle on={!linked} onClick={() => onLink(false)}>Own curves</Toggle>
              </>
            )}
            <Toggle on={on} title="Turn this pair on or off" onClick={() => setNow({ on: !on })}>
              {on ? 'On' : 'Off'}
            </Toggle>
          </div>
        </div>

        {leftover && (
          <div style={ROW}>
            <span>Still set to play backwards or late, from before.</span>
            <button className="jog-btn" onClick={() => setNow({})}>Play it normally</button>
          </div>
        )}

        <div style={{ opacity: on ? 1 : 0.4 }}>
          {lane('Inhale', INHALE, 'pin', live.in)}
          {lane('Exhale', EXHALE, 'pout', live.out)}
        </div>

        <Slider id={`${id}-${pair}-depth`} label="Strength" value={depth}
          readout={`${Math.round(depth * 100)}%`} min={0} max={1} step={0.01}
          onChange={(v) => setLive('depth', v)} onCommit={() => setNow({ depth })} />

        {linked ? (
          <p className="dim">Plays A's curves. Its strength is on top of A's.</p>
        ) : (
          <>
            <div style={ROW}>
              {Object.keys(PRESETS).map((p) => (
                <button key={p} className="jog-btn" title="Sets the breath length too" onClick={() => onPreset(p)}>{p}</button>
              ))}
            </div>
            <div style={ROW}>
              <button
                className="jog-btn"
                style={deleteMode ? { ...ON, color: DELETE } : null}
                onClick={() => setDeleteMode((d) => !d)}
              >
                {deleteMode ? 'Delete points: on' : 'Delete points'}
              </button>
              <button className="jog-btn" onClick={() => onCurves({ pin: [] })}>Clear inhale</button>
              <button className="jog-btn" onClick={() => onCurves({ pout: [] })}>Clear exhale</button>
              <button className="jog-btn" onClick={onCopy}>Copy from {pair === 'a' ? 'B' : 'A'}</button>
            </div>
          </>
        )}
      </fieldset>
    </section>
  );
}

// ── page ──────────────────────────────────────────────────────────────────
export default function BreathePage({ node, sendCommand, error }) {
  const id = node.device_id;
  const caps = node.capabilities || { publishes: [], subscribes: [] };
  const telemetry = node.telemetry || {};
  const config = node.config || {};
  const device = fromConfig(config);  // what it's playing now
  const oldSketch = !device && Array.isArray(config.in);  // from before there were two pairs
  const { send, sendLive } = useOrderedCommands(id, sendCommand);

  // The fan being tested: {fan: 'a.in', and how things were before it:
  // settings, running, saved}. See startTest().
  const [test, setTest] = useState(null);
  const testing = useRef(null);  // test.fan, for commands still waiting in the queue
  const resumeAfterTest = useRef(true);  // was it breathing before the test?
  const [testSpeed, setTestSpeed] = useState(50);

  // The draft follows the device, except from an edit until the device
  // reports that same breath back (a moment after you stop dragging), and
  // while a test is playing something else on it.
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
    if (device && !dirty && !test) setDraft(device);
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

  // the whole breath again: to save it, or to put it back after a test
  const sendDraft = (extra) => {
    send('PERIOD', { value: draft.period });
    send('CURVE', curveParams('a', draft.a), ['CURVE:a']);
    send('CURVE', { ...curveParams('b', draft.b), ...extra }, ['CURVE:b']);
  };

  const revert = () => {
    send('REVERT', {}, ['PERIOD', 'CURVE:a', 'CURVE:b']);
    if (flashed || device) setDraft(flashed || device);
    setDirty(false);
  };

  // Pair settings: what the device reports, with the ones just changed here
  // on top for a moment, so buttons and sliders don't wait for the round trip.
  // During a test they're the ones from before it.
  const [held, setHeld] = useState({});
  const holdTimer = useRef(null);
  const hold = (p, patch) => {
    setHeld((h) => ({ ...h, [p]: { ...h[p], ...patch } }));
    clearTimeout(holdTimer.current);
    holdTimer.current = setTimeout(() => setHeld({}), HOLD_MS);
  };
  const settings = test ? test.settings : {
    a: { ...settingsFrom(config.a), ...held.a },
    b: { ...settingsFrom(config.b), ...held.b },
  };
  const wiring = wiringOf(settings);

  // reverse and shift aren't offered here: any change clears them
  const setPairNow = (p, change) => {
    const patch = { ...change, reverse: false, shift: 0 };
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

  // ── testing one fan ─────────────────────────────────────────────────────
  // The sketch has no command for a single fan, so a test plays a flat curve
  // on that output with everything else at zero, only in the device's RAM.
  // Ending it brings back what's in flash (REVERT), plus the curves that
  // weren't saved yet.
  const testCurve = (fan, speed) => {
    const [pair, output] = fan.split('.');
    const v = Math.round(speed * 2.55);
    return { pair, in: output === 'in' ? [v, v] : [0, 0], out: output === 'out' ? [v, v] : [0, 0] };
  };

  const endTest = (resume) => {
    testing.current = null;
    touched.current.depth = false;
    setTest(null);
    setDirty(true);  // keep the draft until the device is back on it
    hold('a', test.settings.a);
    hold('b', test.settings.b);
    send('PAUSE');
    send('REVERT', {}, ['TEST']);
    if (!test.saved) sendDraft();
    if (resume) send('RESUME');
  };

  const startTest = (fan) => {
    if (test && test.fan === fan) {
      endTest(test.running);
      return;
    }
    const pair = fan[0];
    testing.current = fan;
    if (!test) resumeAfterTest.current = running;
    touched.current.depth = true;  // the slider keeps showing the real one
    setTest({ ...(test || { settings, running, saved: isSaved }), fan });

    const wanted = () => testing.current === fan;
    const plain = { on: true, swap: false, reverse: false, shift: 0, depth: 1 };
    send('PAUSE', {}, ['TEST'], wanted);
    send('CURVE', testCurve(fan, testSpeed), [], wanted);
    send('PAIR', { pair, ...plain, ...(pair === 'b' ? { link: false } : {}) }, [], wanted);
    send('PAIR', { pair: pair === 'a' ? 'b' : 'a', on: false }, [], wanted);
    send('DEPTH', { value: 1 }, [], wanted);
    send('RESUME', {}, [], wanted);
  };

  const changeTestSpeed = (speed) => {
    setTestSpeed(speed);
    if (test) sendLive('CURVE', testCurve(test.fan, speed), 'TEST');
  };

  // leaving the page in the middle of a test: back to the saved breath, or
  // to being stopped (closing the whole tab doesn't get here)
  useEffect(() => () => {
    if (!testing.current) return;
    testing.current = null;
    const restore = () => sendCommand(id, 'REVERT', {});
    if (resumeAfterTest.current) restore();
    else sendCommand(id, 'PAUSE', {}).then(restore);
  }, [id, sendCommand]);

  // Stop doesn't wait for its turn. The second one, in the queue, is for a
  // RESUME that was already on its way.
  const stop = () => {
    sendCommand(id, 'PAUSE', {});
    if (test) endTest(false);
    else send('PAUSE');
  };
  const breathe = () => {
    if (test) endTest(true);
    else send('RESUME');
  };

  // ── how the fans are plugged in ─────────────────────────────────────────
  // The opposite of wiringOf(): B's swap on the device depends on A's when
  // it's linked, so B may need a change to stay as it was.
  const setWiring = (next, link = settings.b.link) => {
    if (test) endTest(test.running);
    const swapB = link ? next.a !== next.b : next.b;
    if (next.a !== settings.a.swap) setPairNow('a', { swap: next.a });
    if (swapB !== settings.b.swap || link !== settings.b.link) setPairNow('b', { link, swap: swapB });
  };

  // Where the breath was at the last telemetry, for the playheads
  const [tick, setTick] = useState(null);
  useEffect(() => {
    if (typeof telemetry.t === 'number') setTick({ t: telemetry.t, at: performance.now() });
  }, [telemetry.t, telemetry.millis]);
  const clock = tick && node.online && !test ? {
    ...tick,
    period: (device && device.period) || draft.period,
    rate: typeof config.rate === 'number' ? config.rate : 1,
    running,
  } : null;

  // what each output gets now, and the same by what the fan on it does
  const outputs = {
    a: { in: telemetry.inhale, out: telemetry.exhale },
    b: { in: telemetry.inhale_b, out: telemetry.exhale_b },
  };
  const outputFor = (p, role) => (wiring[p] ? { in: 'out', out: 'in' }[role] : role);
  const liveOf = (p) => ({ in: outputs[p][outputFor(p, 'in')], out: outputs[p][outputFor(p, 'out')] });

  const breathA = breathCurves(draft, settings, 'a');
  const breathB = breathCurves(draft, settings, 'b');
  const scaled = (f) => (x) => f(x) * depth;
  const showB = settings.b.on && (!settings.a.on || !settings.b.link || settings.b.depth !== 1);

  const pairCard = (p) => {
    const other = p === 'a' ? 'b' : 'a';
    return (
      <PairCard
        id={id}
        pair={p}
        curves={p === 'b' && settings.b.link ? draft.a : draft[p]}
        saved={flashed && flashed[p]}
        settings={settings[p]}
        period={draft.period}
        clock={clock}
        live={liveOf(p)}
        locked={!!test}
        onCurves={(patch) => edit({ [p]: { ...draft[p], ...patch } })}
        onPreset={(name) => {
          const { period, pin, pout } = PRESETS[name]();
          edit({ period, [p]: { pin, pout } });
        }}
        onCopy={() => edit({ [p]: draft[other] })}
        onLink={(link) => setWiring(wiring, link)}
        setNow={(patch) => setPairNow(p, patch)}
        setLive={(key, value) => setPairLive(p, key, value)}
      />
    );
  };

  const testButton = (p, role) => {
    const output = outputFor(p, role);
    const fan = `${p}.${output}`;
    return (
      <button key={fan} className="jog-btn" disabled={!device} aria-pressed={!!test && test.fan === fan}
        style={{ color: role === 'in' ? INHALE : EXHALE, ...(test && test.fan === fan ? ON : {}) }}
        onClick={() => startTest(fan)}>
        {role === 'in' ? 'Inhale' : 'Exhale'} · GPIO{PINS[p][output]}
      </button>
    );
  };

  let state = '-';
  if (test) state = 'testing one fan';
  else if (device) state = running ? 'breathing' : 'stopped';

  return (
    <div className="app device-page" style={{ maxWidth: 'none', width: '100%' }}>
      <Link className="back-link" to="/devices">&larr; Back to devices</Link>

      <header className="header" style={{ position: 'sticky', top: 0, zIndex: 5, background: '#0f172a', paddingTop: 10, alignItems: 'center' }}>
        <div>
          <h2>Breathe <span className="device-id">{id}</span></h2>
          <div style={{ ...ROW, margin: 0 }}>
            <span className={`status-badge ${node.online ? 'connected' : 'disconnected'}`}>
              {node.online ? 'Online' : 'Offline'}
            </span>
            <span className="dim">{state} · {node.zone || '-'} · fw {node.fw || '-'}</span>
          </div>
        </div>
        <div style={{ ...ROW, margin: 0 }}>
          <button className="jog-btn" style={running && !test ? ON : null} onClick={breathe}>Breathe</button>
          <button className="jog-btn halt-btn" style={{ fontSize: 16, padding: '12px 32px', ...(running ? {} : ON) }} onClick={stop}>
            STOP
          </button>
        </div>
      </header>

      {error && <div className="error-banner">{error}</div>}
      {oldSketch && (
        <div className="error-banner">
          This device still has the sketch for one pair of fans. Flash the current esp32C3_breathe to use this page.
        </div>
      )}

      <section className="card">
        <div style={{ ...ROW, marginTop: 0, justifyContent: 'space-between' }}>
          <h3 style={{ margin: 0 }}>Breath</h3>
          <span>
            <span style={{ color: INHALE }}>inhale</span>
            {' · '}
            <span style={{ color: EXHALE }}>exhale</span>
            {showB && <span className="dim">{settings.a.on ? ' · A filled, B dashed' : ' · only B'}</span>}
          </span>
        </div>
        <div style={{
          position: 'relative', height: BREATH_PX, overflow: 'hidden', border: '1px solid var(--border)',
          borderRadius: 6, background: 'var(--code-bg)', opacity: test ? 0.5 : 1,
        }}>
          <Plot period={draft.period}>
            {settings.a.on && <Curve f={scaled(breathA.in)} color={INHALE} />}
            {settings.a.on && <Curve f={scaled(breathA.out)} color={EXHALE} />}
            {showB && <Curve f={scaled(breathB.in)} color={INHALE} dashed />}
            {showB && <Curve f={scaled(breathB.out)} color={EXHALE} dashed />}
          </Plot>
          {clock && <Playhead clock={clock} />}
        </div>

        <fieldset disabled={!!test} style={{ ...FIELDSET, opacity: test ? 0.5 : 1 }}>
          <div style={{ ...ROW, marginBottom: 0 }}>
            <label htmlFor={`${id}-period`}>Length</label>
            <input
              id={`${id}-period`}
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
            <button className="jog-btn" style={isSaved ? { opacity: 0.4 } : ON} disabled={isSaved || oldSketch}
              onClick={() => sendDraft({ save: true })}>
              Save to device
            </button>
            <button className="jog-btn" style={!device || isSaved ? { opacity: 0.4 } : null} disabled={!device || isSaved}
              onClick={revert}>
              Back to saved version
            </button>
            <span className="dim">
              {!device ? 'Device hasn\'t reported its curves yet.'
                : test ? 'Your curves come back when the test ends.'
                  : isSaved ? 'Saved on device.'
                    : matchesDevice ? 'Playing on the device, not saved yet.'
                      : 'Not on the device yet.'}
            </span>
          </div>
        </fieldset>
      </section>

      <div style={COLUMNS}>
        {pairCard('a')}
        {pairCard('b')}
      </div>
      <p className="dim" style={{ marginTop: 8 }}>
        Drag a point to move it, drag from the line to add one, right-click a point to remove it. The thin
        dashed line is the saved version. Only the curves and the length need "Save to device", the rest saves itself.
      </p>

      <div style={COLUMNS}>
        <section className="card" style={{ minWidth: 0 }}>
          <h3 style={{ marginTop: 0 }}>Test one fan</h3>
          <p className="dim">
            Only that fan turns. Click it again to go back. If the wrong fan of the pair turns, press "Cables swapped".
          </p>
          {['a', 'b'].map((p) => (
            <div key={p} style={ROW}>
              <b style={{ width: 16 }}>{p.toUpperCase()}</b>
              {testButton(p, 'in')}
              {testButton(p, 'out')}
              <Toggle on={wiring[p]} title="The inhale and exhale fans of this pair are plugged in the wrong way round"
                onClick={() => setWiring({ ...wiring, [p]: !wiring[p] })}>
                Cables swapped: {wiring[p] ? 'yes' : 'no'}
              </Toggle>
            </div>
          ))}
          <Slider id={`${id}-test-speed`} label="Test speed" value={testSpeed} readout={`${testSpeed}%`} min={0} max={100} step={1}
            onChange={changeTestSpeed} onCommit={() => {}} />
          <p className="dim" style={{ fontVariantNumeric: 'tabular-nums' }}>
            Sent now (0 to 255): {['a', 'b'].flatMap((p) => ['in', 'out'].map((o) => (
              `GPIO${PINS[p][o]} = ${outputs[p][o] ?? '-'}`))).join(' · ')}
          </p>
          {!running && !test && (
            <p>
              Stopped: all four should read 0. A fan that still turns at 0 isn't getting the signal on its
              blue wire, or is a model that never stops completely.
            </p>
          )}
        </section>

        <section className="card" style={{ minWidth: 0 }}>
          <fieldset disabled={!!test} style={{ ...FIELDSET, opacity: test ? 0.5 : 1 }}>
            <h3 style={{ marginTop: 0 }}>All fans</h3>
            <Slider id={`${id}-rate`} label="Rate" value={rate} readout={`${rate.toFixed(2)}×`} min={0.1} max={4} step={0.05}
              onChange={(v) => { touched.current.rate = true; setRate(v); sendLive('RATE', { value: v }); }}
              onCommit={() => commit('rate', 'RATE', rate)} />
            <Slider id={`${id}-depth`} label="Depth" value={depth} readout={`${Math.round(depth * 100)}%`} min={0} max={1} step={0.01}
              onChange={(v) => { touched.current.depth = true; setDepth(v); sendLive('DEPTH', { value: v }); }}
              onCommit={() => commit('depth', 'DEPTH', depth)} />
            <Slider id={`${id}-min`} label="Min duty" value={minDuty} readout={minDuty} min={0} max={200} step={1}
              onChange={(v) => { touched.current.min = true; setMinDuty(v); sendLive('MIN', { value: v }); }}
              onCommit={() => commit('min', 'MIN', minDuty)} />
            <p className="dim">
              Min duty: the lowest power the fans get whenever a curve is above zero. Raise
              it if they stop at the quiet parts of the breath.
            </p>
          </fieldset>
        </section>
      </div>

      <div style={{ marginTop: 16 }}>
        <CommandPanel deviceId={id} capabilities={caps.subscribes || []} onCommand={sendCommand} />
      </div>
    </div>
  );
}
