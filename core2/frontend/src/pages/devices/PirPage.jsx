import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import CommandPanel from '../../components/CommandPanel';

// sensor.pir — esp32C3_pir, an HC-SR501 on GPIO3. The firmware decides clear /
// movement / constant itself (not the sensor's jumper or time pot), from
// three settings it saves in flash and publishes retained on .../config,
// which shows up as node.config:
//
//   CONFIG {hold_s, constant_s, stuck_s}  any subset
//
// Telemetry: motion (0/1, the one thing to react to), constant (0/1),
// state (warmup | lost | stuck | clear | movement | constant), raw (sensor
// pin), for_ms (time in this state), ago_ms (since the last trigger, -1 =
// none), trig (triggers since boot).
//
// warmup / lost / stuck always report motion 0, and so does this page when
// the device is offline: the registry keeps its last telemetry, which may
// still say motion 1.
//
// See the command block in esp32C3_pir.ino.

const HANDLED = ['CONFIG'];
const DEFAULTS = { hold_s: 5, constant_s: 30, stuck_s: 600 };
const KEYS = Object.keys(DEFAULTS);

// Slider stops: fine steps where they matter, coarse where they don't.
const HOLD_STEPS = [0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 45, 60, 90, 120, 180, 240, 300, 450, 600];
const CONSTANT_STEPS = [1, 2, 3, 5, 8, 10, 15, 20, 30, 45, 60, 90, 120, 180, 300, 600, 900, 1200, 1800, 2700, 3600];
const STUCK_STEPS = [0, 10, 15, 20, 30, 45, 60, 90, 120, 180, 300, 450, 600, 900, 1200, 1800, 2700, 3600, 5400, 7200];

const HISTORY_MS = 3 * 60 * 1000;
const GAP_MS = 4000;  // telemetry is every 1 s; silent longer than this = gap in the strip

const C = {
  clear: '#34d399',
  movement: '#fbbf24',
  constant: '#f97316',
  fault: '#f87171',
  idle: '#6b7280',
  track: '#374151',
  raw: '#e5e7eb',
};
const STATE_COLOR = {
  warmup: C.idle, lost: C.fault, stuck: C.fault,
  clear: C.clear, movement: C.movement, constant: C.constant,
};
const ROW = { display: 'flex', flexWrap: 'wrap', gap: 8, margin: '8px 0', alignItems: 'center' };
// Nothing on this page appears, disappears or changes size with the
// readings: values get fixed widths, single-line labels, reserved rows.
const FIXED_VALUE = { display: 'inline-block', minWidth: '3.5em', fontVariantNumeric: 'tabular-nums' };
const ONE_LINE = { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' };

function fmtS(s) {
  if (s < 60) return `${Math.round(s)} s`;
  if (s < 3600) {
    const m = s / 60;
    return `${Number.isInteger(m) ? m : m.toFixed(1)} min`;
  }
  const h = s / 3600;
  return `${Number.isInteger(h) ? h : h.toFixed(1)} h`;
}
const fmtMs = (ms) => fmtS(Math.max(0, ms) / 1000);

const nearest = (steps, v) =>
  steps.reduce((best, s, i) => (Math.abs(s - v) < Math.abs(steps[best] - v) ? i : best), 0);

// ── what the big panel says ─────────────────────────────────────────────
function describe(node, t, cfg) {
  const forMs = t.for_ms ?? 0;
  if (!node.online) {
    return { color: C.idle, title: 'No movement', detail: 'Device offline, so it counts as no movement.' };
  }
  switch (t.state) {
    case 'warmup':
      return {
        color: C.idle, title: 'No movement',
        detail: `Sensor warming up, ${fmtMs(cfg.warmup_s * 1000 - (t.millis ?? 0))} left. Reports no movement until then.`,
      };
    case 'lost':
      return {
        color: C.fault, title: 'No movement',
        detail: 'Sensor disconnected: no signal on GPIO3. Check OUT, 5V and GND.',
      };
    case 'stuck':
      return {
        color: C.fault, title: 'No movement',
        detail: `Signal stuck high for over ${fmtS(cfg.stuck_s)}, a fault until it drops.`,
      };
    case 'clear':
      return {
        color: C.clear, title: 'Clear',
        detail: t.ago_ms >= 0 ? `Last movement ${fmtMs(t.ago_ms)} ago.` : 'No movement since the device started.',
      };
    case 'movement':
      return {
        color: C.movement, title: 'Movement',
        detail: `For ${fmtMs(forMs)}. Counts as constant after ${fmtS(cfg.constant_s)}.`,
      };
    case 'constant':
      return {
        color: C.constant, title: 'Constant movement',
        detail: `Movement for ${fmtMs(cfg.constant_s * 1000 + forMs)} without a clear.`,
      };
    default:
      return { color: C.idle, title: 'No reading yet', detail: 'Waiting for the first telemetry.' };
  }
}

// Always drawn; `active` only dims it, so the panel never changes height.
function Bar({ label, frac, color, active }) {
  const pct = Math.min(1, Math.max(0, frac)) * 100;
  return (
    <div style={{
      display: 'grid', gridTemplateColumns: '190px minmax(0, 1fr)', gap: 12, alignItems: 'center', margin: '6px 0',
      opacity: active ? 1 : 0.4,
    }}>
      <span className="dim" style={ONE_LINE}>{label}</span>
      <div style={{ height: 6, background: C.track, borderRadius: 3 }}>
        <div style={{ width: `${pct}%`, height: '100%', background: color, borderRadius: 3 }} />
      </div>
    </div>
  );
}

// ── history strip ───────────────────────────────────────────────────────
// Kept in the browser from the telemetry this page receives, so it starts
// empty when the page opens. Two lanes: the sensor pin, and what the code
// made of it (clear / movement / constant), to see the hold and constant
// settings at work.
function useNow(ms) {
  const [now, setNow] = useState(0);  // first tick fills it in; nothing to draw before that
  useEffect(() => {
    const iv = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(iv);
  }, [ms]);
  return now;
}

function useHistory(node) {
  const t = node.telemetry || {};
  const [hist, setHist] = useState([]);
  useEffect(() => {
    if (!node.online || t.millis === undefined) return;
    const at = Date.now();
    setHist((h) => [...h.filter((e) => at - e.at < HISTORY_MS), { at, raw: t.raw === 1, state: t.state }]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t.millis, node.online]);
  return hist;
}

function Lane({ label, segs, colorOf, now }) {
  const W = 600;
  const x = (at) => ((at - (now - HISTORY_MS)) / HISTORY_MS) * W;
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '60px minmax(0, 1fr)', gap: 12, alignItems: 'center', margin: '4px 0' }}>
      <span className="dim">{label}</span>
      <svg viewBox={`0 0 ${W} 10`} preserveAspectRatio="none" style={{ width: '100%', height: 18, display: 'block' }}>
        <rect x={0} y={0} width={W} height={10} fill={C.track} fillOpacity={0.4} />
        {segs.map((s, i) => {
          const fill = colorOf(s);
          if (!fill) return null;
          const x0 = Math.max(0, x(s.at));
          const x1 = Math.min(W, x(s.end));
          return x1 > x0 ? <rect key={i} x={x0} y={0} width={x1 - x0} height={10} fill={fill} /> : null;
        })}
      </svg>
    </div>
  );
}

function History({ hist, now, online }) {
  const segs = hist.map((e, i) => {
    const next = hist[i + 1];
    const end = Math.min(next ? next.at : online ? now : e.at + 1000, e.at + GAP_MS);
    return { ...e, end };
  });
  return (
    <>
      <Lane label="Sensor" segs={segs} now={now} colorOf={(s) => (s.raw ? C.raw : null)} />
      <Lane label="State" segs={segs} now={now} colorOf={(s) => STATE_COLOR[s.state] || null} />
      <div className="dim" style={{ display: 'flex', justifyContent: 'space-between', marginLeft: 72, fontSize: '0.85em' }}>
        <span>3 min ago</span>
        <span>now</span>
      </div>
    </>
  );
}

function StepSlider({ id, label, steps, value, format, hint, warn, onChange, onCommit }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '110px 72px minmax(0, 1fr)', alignItems: 'center', gap: 12, margin: '10px 0' }}>
      <label htmlFor={id}>{label}</label>
      <span style={{ fontVariantNumeric: 'tabular-nums', textAlign: 'right' }}>{format(value)}</span>
      <div>
        <input id={id} type="range" style={{ width: '100%', minWidth: 0 }} min={0} max={steps.length - 1} step={1}
          value={nearest(steps, value)}
          onChange={(e) => onChange(steps[Number(e.target.value)])}
          onMouseUp={onCommit} onTouchEnd={onCommit} onKeyUp={onCommit} />
        <div className="dim" style={{ fontSize: '0.85em', color: warn ? C.movement : undefined }}>{hint}</div>
      </div>
    </div>
  );
}

// ── page ──────────────────────────────────────────────────────────────────
export default function PirPage({ node, sendCommand, error }) {
  const caps = node.capabilities || { publishes: [], subscribes: [] };
  const t = node.telemetry || {};
  const config = node.config || {};
  const id = node.device_id;
  const cfg = {
    ...DEFAULTS,
    warmup_s: 60,
    ...Object.fromEntries(Object.entries(config).filter(([, v]) => typeof v === 'number')),
  };

  // Sliders follow the device, except while one is being dragged.
  const [draft, setDraft] = useState(() => Object.fromEntries(KEYS.map((k) => [k, cfg[k]])));
  const draftRef = useRef(draft);
  const dragging = useRef(false);
  const cfgKey = JSON.stringify(KEYS.map((k) => config[k]));
  useEffect(() => {
    if (dragging.current) return;
    const next = Object.fromEntries(KEYS.map((k) => [k, cfg[k]]));
    draftRef.current = next;
    setDraft(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cfgKey]);

  const change = (key, v) => {
    dragging.current = true;
    draftRef.current = { ...draftRef.current, [key]: v };
    setDraft(draftRef.current);
  };
  const commit = (key) => {
    dragging.current = false;
    const v = draftRef.current[key];
    if (config[key] !== v) sendCommand(id, 'CONFIG', { [key]: v });
  };
  const resetDefaults = () => {
    draftRef.current = { ...DEFAULTS };
    setDraft(draftRef.current);
    sendCommand(id, 'CONFIG', DEFAULTS);
  };

  const now = useNow(1000);
  const hist = useHistory(node);
  const look = describe(node, t, cfg);
  const online = !!node.online;
  const state = online ? t.state : undefined;
  const moving = state === 'movement' || state === 'constant';
  const holding = moving && t.raw === 0 && t.ago_ms >= 0;
  const forMs = t.for_ms ?? 0;

  // progress towards constant
  let constant = { label: `Constant after ${fmtS(cfg.constant_s)}`, frac: 0, active: false };
  if (state === 'movement') {
    constant = { label: `Constant in ${fmtMs(cfg.constant_s * 1000 - forMs)}`, frac: forMs / (cfg.constant_s * 1000), active: true };
  } else if (state === 'constant') {
    constant = { label: 'Constant', frac: 1, active: true };
  }

  // progress towards clear: empty while the sensor fires, fills during the hold
  let clear = { label: `Clear after ${fmtS(cfg.hold_s)}`, frac: 0, active: moving };
  if (holding) {
    clear = { label: `Clear in ${fmtMs(cfg.hold_s * 1000 - t.ago_ms)}`, frac: cfg.hold_s > 0 ? t.ago_ms / (cfg.hold_s * 1000) : 1, active: true };
  } else if (state === 'clear') {
    clear = { label: 'Clear', frac: 1, active: true };
  }

  return (
    <div className="app device-page">
      <Link className="back-link" to="/devices">&larr; Back to devices</Link>

      <header className="header">
        <div>
          <h2>PIR <span className="device-id">{id}</span></h2>
          <div className={`status-badge ${online ? 'connected' : 'disconnected'}`}>
            {online ? 'Online' : 'Offline'}
          </div>
        </div>
      </header>

      {/* slot always there, just hidden, so an error doesn't push the page down */}
      <div className="error-banner" style={{ ...ONE_LINE, visibility: error ? 'visible' : 'hidden' }}>
        {error || ' '}
      </div>

      <div className="meta-row">
        <span>Zone: <b>{node.zone || '-'}</b></span>
        <span>FW: <b>{node.fw || '-'}</b></span>
        <span>Sensor pin: <b style={FIXED_VALUE}>{online && t.raw !== undefined ? (t.raw ? 'HIGH' : 'LOW') : '-'}</b></span>
        <span>Triggers since boot: <b style={FIXED_VALUE}>{online ? (t.trig ?? '-') : '-'}</b></span>
      </div>

      <section className="card" style={{ borderColor: look.color }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
          <div style={{
            width: 56, height: 56, flex: 'none', borderRadius: '50%', background: look.color,
            opacity: moving ? 1 : 0.35, boxShadow: moving ? `0 0 28px ${look.color}` : 'none',
            transition: 'opacity 0.2s, box-shadow 0.2s',
          }} />
          <div style={{ minWidth: 0 }}>
            <div style={{ ...ONE_LINE, fontSize: 22, fontWeight: 700, color: look.color, lineHeight: 1.2 }}>{look.title}</div>
            {/* three lines reserved: the longest message fits even four in a row, short ones don't shrink the panel */}
            <div className="dim" style={{ marginTop: 4, fontSize: 14, lineHeight: 1.4, minHeight: '4.2em' }}>{look.detail}</div>
          </div>
        </div>

        <Bar label={constant.label} frac={constant.frac} color={C.constant} active={constant.active} />
        <Bar label={clear.label} frac={clear.frac} color={C.clear} active={clear.active} />

        <p className="dim" style={{ marginBottom: 0 }}>
          The installation reads <code>motion</code> ({online ? (t.motion ?? 0) : 0}) and <code>constant</code> ({online ? (t.constant ?? 0) : 0}).
          Warming up, disconnected, stuck and offline all count as no movement.
        </p>
      </section>

      <section className="card">
        <h3>Last 3 minutes</h3>
        <p className="dim">Since this page was opened. Sensor = the HC-SR501's pin, State = what the code made of it.</p>
        <History hist={hist} now={now} online={online} />
      </section>

      <section className="card">
        <h3>Settings</h3>
        <p className="dim">
          Decided on the device, not by the sensor's jumper or time pot. Saved on the device as
          soon as you let go of a slider.
        </p>

        <StepSlider id="pir-hold" label="Clear after" steps={HOLD_STEPS} value={draft.hold_s} format={fmtS}
          hint="How long without a trigger before it counts as clear. Keep it above ~3 s: the sensor is blind ~2.5 s after each pulse, so less can blink to clear during steady movement."
          warn={draft.hold_s < 3}
          onChange={(v) => change('hold_s', v)} onCommit={() => commit('hold_s')} />

        <StepSlider id="pir-constant" label="Constant after" steps={CONSTANT_STEPS} value={draft.constant_s} format={fmtS}
          hint="How long movement has to go on, with no clear in between, to count as constant."
          onChange={(v) => change('constant_s', v)} onCommit={() => commit('constant_s')} />

        <StepSlider id="pir-stuck" label="Stuck after" steps={STUCK_STEPS} value={draft.stuck_s}
          format={(v) => (v === 0 ? 'off' : fmtS(v))}
          hint="Signal high this long without a break = broken sensor, reported as no movement. Off = never."
          onChange={(v) => change('stuck_s', v)} onCommit={() => commit('stuck_s')} />

        <div style={ROW}>
          <button className="jog-btn" onClick={resetDefaults}>
            Defaults ({fmtS(DEFAULTS.hold_s)} / {fmtS(DEFAULTS.constant_s)} / {fmtS(DEFAULTS.stuck_s)})
          </button>
        </div>
      </section>

      <section className="card">
        <h3>Sensor setup</h3>
        <ul className="dim" style={{ margin: 0, paddingLeft: 18 }}>
          <li>VCC to 5V, GND to GND, OUT to GPIO3. No resistor.</li>
          <li>Jumper on L (single trigger) and time pot fully counter-clockwise: the code does the holding.</li>
          <li>Sensitivity pot sets range (about 3 to 7 m). The status LED copies the sensor pin while online, to aim it.</li>
          <li>Keep it a hand away from the board's antenna: wifi close by makes it fire on its own.</li>
        </ul>
      </section>

      <CommandPanel deviceId={id} capabilities={(caps.subscribes || []).filter((c) => !HANDLED.includes(c))}
        onCommand={sendCommand} />
    </div>
  );
}
