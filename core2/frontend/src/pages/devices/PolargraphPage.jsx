import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import CommandPanel from '../../components/CommandPanel';
import PolargraphStage from '../../components/PolargraphStage';
import {
  PARAMS, DEFAULTS, valid, geometry, reachable, radiusFromDrop, toCords, paperBox,
  sunLine, todayNumber, dayNumberFromISO, isoFromDayNumber, createSim, estimate, hhmm, openSeconds,
  homeTime, penDownTime, isClosed, secondsToOpen, secondsToClose,
} from '../../lib/polargraph';
import './PolargraphPage.css';

// polargraph — esp32_polargraph. Draws today's sun line over and over, all day, by itself: the device
// works out the line and the dead zone on its own (polar_*.h there, lib/polargraph.js here), so it keeps
// going without this page, the backend or the WiFi.
//
//   MODE {m: stop|test|sim|live}   live: home, go to the start, pen down, draw, pen up, go up to wait, again;
//                                  out of hours it stays at home
//                                  sim: the same on the device, with the motors and the pen disconnected
//                                  test: everything by hand, nothing by itself
//   START                          in live: now, skipping the countdown, the wait or the hours
//   ESTOP / RESET                  stops at once and stays stopped until RESET
//   SET {key: value}               settings, kept in the device (see PARAMS in lib/polargraph.js)
//
// The device's settings come back as node.config (retained), what it's doing as node.telemetry:
//   mode, st (home start travel pendown draw penup park wait closed clock move jog feed idle estop),
//   es (emergency stop),
//   kn (it knows where it is), x, y, pen, lend/rend (endstops), pr (0..1 of the line), n (lines today),
//   wait (s), ot (overtime, see START), rs (done with a line, going to where it waits), pv (PROTOCOL), err, dl/dr (mm off found at the last homing), rel (mm the switches need to let go),
//   k (mm per degree), ks (k is from the settings it has now), t (its clock), guess (that clock is a guess), vt (the dry run's own clock), busy,
//   rst (why it started), was (what it was doing before that), rb (restarts since it was powered on),
//   gx/gy (where it was sent with MOVE_ABS, null when it's there), mo (current in the motors), qlen/qclr/qacc (text).
//
// "Simulation" is only this page: it moves nothing, not even in the device.

const PROTOCOL = 6; // same number in esp32_polargraph.ino
const JOG_EVERY_MS = 250; // the device stops a jog that isn't repeated for 600 ms
const MODES = [
  ['stop', 'Stop', 'Finish now: pen up, motors still'],
  ['test', 'Test', 'Move it by hand, try things out'],
  ['sim', 'Dry run', 'The device does everything LIVE does, without moving the motors or the pen'],
  ['live', 'Live', 'Draws today\'s sun line, waits, draws it again... between its hours'],
];
const STEPS = [1, 10, 50, 100];
const HANDLED = ['MODE', 'START', 'ESTOP', 'RESET', 'HALT', 'HOME', 'ZERO', 'OFF', 'JOG', 'MOVE_ABS', 'MOVE_REL', 'PEN', 'FEED',
  'DRAW', 'SET', 'SET_BOTTOM', 'QUEUE_ADD', 'TIME'];

const round = (v) => Math.round(v * 10000) / 10000;
const same = (a, b) => typeof a === 'number' && Math.abs(a - b) <= 1e-4 * Math.max(1, Math.abs(b));
const mmss = (s) => {
  const t = Math.max(0, Math.round(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const two = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${two(m)}:${two(t % 60)}` : `${m}:${two(t % 60)}`;
};
const inHours = (s) => {
  const m = Math.ceil(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
};
const clock = (t, tz) => new Date((t + tz * 3600) * 1000).toISOString().slice(11, 16);

// Restarts nobody asked for, and what it was doing (tele.was, tele.st) in the middle of a sentence.
const RESTARTS = {
  brownout: 'its power dropped (brownout). The supply doesn\'t give what it, the motors or the pen ask for',
  crash: 'its firmware crashed',
  watchdog: 'its firmware hung',
};
const DOING = {
  idle: 'still', home: 'homing', travel: 'going to the start of the line', pendown: 'lowering the pen', draw: 'drawing',
  penup: 'lifting the pen', park: 'going to where it waits', wait: 'waiting', start: 'counting down', closed: 'waiting to open',
  clock: 'waiting to know the date', move: 'moving', jog: 'jogging', feed: 'feeding cord', estop: 'in emergency stop',
};

// What the machine is doing, in words. Works for the device's telemetry and for the simulation.
function describe(st, { pr = 0, wait = 0 }, cfg) {
  switch (st) {
    case 'home': return 'Homing: winding up to the endstops';
    case 'travel': return 'Going to the start of the line';
    case 'pendown': return 'Lowering the pen';
    case 'draw': return `Drawing, ${Math.round(pr * 100)}%`;
    case 'penup': return 'Lifting the pen';
    case 'park': return 'Going to where it waits';
    case 'wait': return `Waiting, next line in ${mmss(wait)}`;
    case 'start': return `Starting in ${mmss(wait)}`;
    case 'closed': return `Outside working hours, starts at ${hhmm(cfg.open)} (in ${mmss(wait)})`;
    case 'clock': return 'Waiting to know what day it is';
    case 'move': return 'Moving';
    case 'jog': return 'Jogging';
    case 'feed': return 'Feeding cord';
    case 'estop': return 'EMERGENCY STOP';
    case 'idle': return 'Still';
    default: return `Doing "${st}", which this page doesn't know: it's older than the firmware`;
  }
}

// ── what it's doing ───────────────────────────────────────────────────────
// Title, what comes next, the seconds left of this step (`about`: worked out here, not told by the device)
// and which of the LIVE steps it is.
function status({ mode, estop, tele, cfg, g, line, time, outside }) {
  if (estop) return { title: 'EMERGENCY STOP', next: 'Press RELEASE when it\'s safe. It will not move until then.' };
  if (mode !== 'live' && mode !== 'sim') {
    const next = {
      stop: outside
        ? `Outside working hours: Live will home and wait until ${hhmm(cfg.open)}. To test now, uncheck Working hours.`
        : 'Press Live to draw today\'s line, or Test to move it by hand.',
      test: tele.st === 'idle' ? (tele.kn ? 'Ready to move by hand.' : 'It doesn\'t know where it is. Press Home, in the Test panel.')
        : tele.st === 'move' ? 'Click somewhere else to send it there instead.' : '',
    }[mode] || '';
    return { title: tele.st === 'idle' ? (mode === 'test' ? 'Ready' : 'Stopped') : describe(tele.st, tele, cfg), next };
  }

  const line1 = (tele.n || 0) + 1;
  const here = typeof tele.x === 'number' ? tele : null;
  const first = line.runs[0]?.[0];
  const far = (p) => (here && p ? Math.hypot(here.x - p[0], here.y - p[1]) / cfg.travel : null);
  const place = cfg.park === 0 ? 'stays there' : cfg.park === 2 ? 'goes to where the next line starts' : 'goes up home';
  const waits = cfg.wait ? `waits ${round(cfg.wait)} min` : 'draws the next one';
  const stops = outside && !tele.ot; // it isn't going to draw another one now
  const until = `stays there until ${hhmm(cfg.open)}: it's outside working hours.`;
  const after = stops ? `Then it goes home and ${until}` : `Then it ${place} and ${waits}.`;
  const homing = here && tele.kn ? homeTime(cfg, g, here.x, here.y) : null;

  switch (tele.st) {
    case 'home':
      return tele.rs
        ? { step: 4, title: 'Going up home, touching the endstops', left: homing, about: true, next: stops ? `Then it ${until}` : `Then it ${waits}.` }
        : { step: 0, title: 'Homing: winding up to the endstops', left: homing, about: true, next: stops ? `Then it ${until}` : `Then line ${line1}.` };
    case 'start':
      return { step: 1, title: 'Starting in', left: tele.wait, next: `It will go to the start and draw line ${line1}.`, skip: true };
    case 'travel':
      return { step: 2, title: 'Going to the start of the line', left: far(first), about: true, next: `Then it draws line ${line1}.` };
    case 'pendown':
      return { step: 2, title: 'Lowering the pen', left: penDownTime(cfg), about: true, next: `Then it draws line ${line1}.` };
    case 'draw':
      return { step: 3, title: `Drawing line ${line1}`, left: time ? time.draw * (1 - (tele.pr || 0)) : null, about: true,
        next: after, pr: tele.pr || 0 };
    case 'penup':
      return { step: 3, title: 'Lifting the pen', next: after, pr: tele.pr || 0 };
    case 'park':
      return { step: 4, title: cfg.park === 2 && !stops ? 'Going to where the next line starts' : 'Going up home',
        left: far(cfg.park === 2 && !stops ? first : [0, 0]), about: true, next: stops ? `Then it ${until}` : `Then it ${waits}.`, skip: true };
    case 'wait':
      return { step: 5, title: `Waiting, line ${line1} in`, left: tele.wait, next: 'Then it goes to the start and draws.', skip: true };
    case 'closed':
      return { step: 5, title: `Outside working hours, starts at ${hhmm(cfg.open)}, in`, left: tele.wait,
        next: `It works from ${hhmm(cfg.open)} to ${hhmm(cfg.close)}. To test now, uncheck Working hours or press Start now.`, skip: true };
    case 'clock':
      return { title: 'Waiting to know what day it is', left: tele.wait || null,
        next: 'The backend or internet tells it. If neither does, it goes on with the last date it remembers.' };
    default:
      return { title: describe(tele.st, tele, cfg), next: '' };
  }
}

// Counts down by itself between two messages from the device. `stamp` changes with every message.
function useTimer(seconds, stamp) {
  const [end, setEnd] = useState(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = typeof seconds === 'number' ? Date.now() + seconds * 1000 : null;
    // a second more or less is only the message taking its time: don't make the timer jump
    setEnd((old) => (t !== null && old !== null && Math.abs(t - old) < 1500 ? old : t));
  }, [seconds, stamp]);
  useEffect(() => {
    const i = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(i);
  }, []);
  return end === null ? null : Math.max(0, (end - now) / 1000);
}

function StatusCard({ info, mode, estop, stamp, tele, ready, offline, hours, outside, onStart, onHours }) {
  const left = useTimer(offline ? null : info.left, stamp);
  const looping = ready && !estop && (mode === 'live' || mode === 'sim');
  const name = MODES.find(([m]) => m === mode)?.[1];
  return (
    <section className={`pg-card ${estop ? 'bad' : mode || 'off'}`}>
      <div className="pg-card-top">
        <div className="pg-card-text">
          <div className="pg-card-mode">
            <b className={`pg-led ${estop ? 'bad' : mode || 'off'}`} />
            {offline || (estop ? '' : name)}
            {looping && <span>{tele.n || 0} lines today</span>}
            <span className={outside ? 'pg-outside' : ''}>{hours}</span>
            {looping && mode === 'sim' && tele.vt > 0 && <span>its clock: {clock(tele.vt, tele.tz)}</span>}
          </div>
          {!offline && <div className="pg-card-title">{info.title}</div>}
          {!offline && info.next && <div className="pg-card-next">{info.next}</div>}
        </div>
        {left !== null && <div className="pg-timer" title={info.about ? 'About' : ''}>{info.about ? '~' : ''}{mmss(left)}</div>}
      </div>
      {looping && typeof info.step === 'number' && (
        <ol className="pg-chips">
          {['Home', 'Countdown', 'To the start', 'Draw', 'To where it waits', 'Wait'].map((s, i) => (
            <li key={s} className={i === info.step ? 'on' : ''}>{s}</li>
          ))}
        </ol>
      )}
      {looping && info.step === 3 && <div className="pg-progress"><div style={{ width: `${info.pr * 100}%` }} /></div>}
      {looping && (info.skip || !!tele.ot) && (
        <div className="pg-row">
          {info.skip && <button className="jog-btn pg-go" onClick={onStart}>Start now</button>}
          {!!tele.ot && <span className="pg-warn">Working outside its hours because of Start now.</span>}
          {!!tele.ot && <button className="jog-btn" onClick={onHours}>Follow the hours</button>}
        </div>
      )}
    </section>
  );
}

// ── settings ──────────────────────────────────────────────────────────────
// What the device has, with the edits made here on top: the drawing and the simulation follow an edit
// right away, and it's sent when the field is left (or the slider released).
function useSettings(node, ready, sendCommand) {
  const config = node.config || {};
  const [draft, setDraft] = useState({});
  const id = node.device_id;
  const configKey = JSON.stringify(config);

  // an edit is over once the device reports that same value
  useEffect(() => {
    const now = JSON.parse(configKey);
    setDraft((d) => {
      const left = Object.entries(d).filter(([k, v]) => !same(now[k], v));
      return left.length === Object.keys(d).length ? d : Object.fromEntries(left);
    });
  }, [configKey]);

  const key = JSON.stringify(Object.fromEntries(
    Object.keys(PARAMS).map((k) => [k, draft[k] ?? (valid(k, config[k]) ? config[k] : DEFAULTS[k])])
  ));
  const cfg = useMemo(() => JSON.parse(key), [key]); // a new object only when a value really changes

  const edit = useCallback((k, v) => setDraft((d) => ({ ...d, [k]: v })), []);
  const drop = useCallback((k) => setDraft((d) => Object.fromEntries(Object.entries(d).filter(([x]) => x !== k))), []);
  const save = useCallback((values) => {
    setDraft((d) => ({ ...d, ...values }));
    if (ready) sendCommand(id, 'SET', values);
  }, [id, ready, sendCommand]);

  return {
    cfg,
    config,
    edit,
    drop,
    save,
    pending: draft,
    isPending: (k) => k in draft && !same(config[k], draft[k]),
    discard: () => setDraft({}),
    sendAll: () => sendCommand(id, 'SET', draft),
  };
}

function Field({ f, k, label }) {
  const p = PARAMS[k];
  const [text, setText] = useState(null); // null: not being edited
  // hours are minutes of the day, shown as HH:MM
  const write = (v) => (p.time ? hhmm(v) : String(round(v)));
  const read = (s) => {
    if (p.time) return /^\d\d:\d\d/.test(s) ? Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5)) : NaN;
    return s.trim() === '' ? NaN : Number(s.replace(',', '.'));
  };
  const bad = text !== null && !valid(k, read(text));

  const change = (s) => {
    setText(s);
    if (valid(k, read(s))) f.edit(k, read(s));
  };
  const finish = () => {
    if (text === null) return;
    if (bad) f.drop(k);
    else f.save({ [k]: read(text) });
    setText(null);
  };
  const cancel = () => {
    f.drop(k);
    setText(null);
  };

  return (
    <label className={`pg-field${f.isPending(k) ? ' pending' : ''}${bad ? ' bad' : ''}`} title={p.help || ''}>
      <span>{label || p.label}</span>
      {p.options ? (
        <select value={f.cfg[k]} onChange={(e) => f.save({ [k]: Number(e.target.value) })}>
          {p.options.map(([v, name]) => <option key={v} value={v}>{name}</option>)}
        </select>
      ) : (
        <input
          type={p.time ? 'time' : 'text'}
          inputMode={p.time ? undefined : 'decimal'}
          value={text ?? write(f.cfg[k])}
          onChange={(e) => change(e.target.value)}
          onBlur={finish}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            else if (e.key === 'Escape') { e.stopPropagation(); cancel(); }
          }}
        />
      )}
      <em>{bad && !p.time ? `${p.min} to ${p.max}` : p.unit || ''}</em>
    </label>
  );
}

function Slide({ f, k, min, max, step, show }) {
  const p = PARAMS[k];
  const commit = () => f.isPending(k) && f.save({ [k]: f.cfg[k] });
  return (
    <label className={`pg-slide${f.isPending(k) ? ' pending' : ''}`} title={p.help || ''}>
      <span>{p.label}</span>
      <input
        type="range"
        min={min ?? p.min}
        max={max ?? p.max}
        step={step ?? p.step}
        value={f.cfg[k]}
        onChange={(e) => f.edit(k, Number(e.target.value))}
        onPointerUp={commit}
        onKeyUp={commit}
        onBlur={commit}
      />
      <b>{show ? show(f.cfg[k]) : `${round(f.cfg[k])} ${p.unit || ''}`}</b>
    </label>
  );
}

function Check({ f, k, children }) {
  return (
    <label className={`pg-check${f.isPending(k) ? ' pending' : ''}`}>
      <input type="checkbox" checked={f.cfg[k] === 1} onChange={(e) => f.save({ [k]: e.target.checked ? 1 : 0 })} />
      {children}
    </label>
  );
}

function Panel({ title, note, open, children }) {
  return (
    <details className="pg-panel" open={open}>
      <summary>{title}{note && <span className="pg-note">{note}</span>}</summary>
      {children}
    </details>
  );
}

// Moves while it's held down. The command is repeated all the time it's held, and the device stops by
// itself when the repeats stop coming: losing the connection can't leave a motor running.
function Hold({ l, r, onJog, disabled, children, title }) {
  const timer = useRef(null);
  const stop = useCallback(() => {
    if (!timer.current) return;
    clearInterval(timer.current);
    timer.current = null;
    onJog(0, 0);
  }, [onJog]);
  const start = (e) => {
    if (disabled || timer.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    onJog(l, r);
    timer.current = setInterval(() => onJog(l, r), JOG_EVERY_MS);
  };
  useEffect(() => {
    if (disabled) stop();
    window.addEventListener('blur', stop);
    return () => {
      window.removeEventListener('blur', stop);
      stop();
    };
  }, [disabled, stop]);
  return (
    <button className="jog-btn" disabled={disabled} title={title} onPointerDown={start} onPointerUp={stop}
      onPointerCancel={stop} onLostPointerCapture={stop} onContextMenu={(e) => e.preventDefault()}>
      {children}
    </button>
  );
}

// ── simulation, only in this page ─────────────────────────────────────────
function useSim({ cfg, g, start, lineFor, on, playing, rate, drawRef }) {
  const ref = useRef(null);
  const [view, setView] = useState(null);
  const [round_, setRound] = useState(0);

  useEffect(() => {
    ref.current = on ? createSim(cfg, g, start, lineFor) : null;
    drawRef.current?.();
  }, [on, cfg, g, start, lineFor, round_, drawRef]);

  useEffect(() => {
    if (!on || !playing) return undefined;
    let raf;
    let last = null;
    let shown = 0;
    const loop = (now) => {
      const sim = ref.current;
      if (sim) {
        sim.step(last === null ? 0 : (Math.min(now - last, 200) / 1000) * rate);
        drawRef.current?.();
        if (now - shown > 120) {
          shown = now;
          setView({ st: sim.st, now: sim.clock(), pr: sim.pr, wait: sim.wait, n: sim.lines, log: sim.log.slice(0, 5) });
        }
      }
      last = now;
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [on, playing, rate, drawRef]);

  return { ref, view: on ? view : null, restart: () => setRound((n) => n + 1) };
}

// ── page ──────────────────────────────────────────────────────────────────
export default function PolargraphPage({ node, sendCommand, drawText, cancelDrawing, error }) {
  const id = node.device_id;
  const tele = node.telemetry || {};
  const caps = (node.capabilities && node.capabilities.subscribes) || [];
  // Telemetry keeps its last values when the device goes away, so everything asks `online` too
  const known = caps.includes('MODE'); // the firmware this page is for
  const ready = node.online && known;
  const estop = ready && !!tele.es;
  const mode = ready ? tele.mode : null;
  const testing = mode === 'test' && !estop;
  const job = node.job;
  const still = testing && !tele.busy && !job;

  const f = useSettings(node, ready, sendCommand);
  const { cfg } = f;
  const g = useMemo(() => geometry(cfg, tele.rel || 0), [cfg, tele.rel]);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 10000);
    return () => clearInterval(t);
  }, []);
  const today = todayNumber(cfg, now);

  // ── simulation ──
  const [simOn, setSimOn] = useState(false);
  const [playing, setPlaying] = useState(true);
  const [ratePos, setRatePos] = useState(50);
  const rate = Math.max(1, Math.round(10 ** ((ratePos / 100) * 3.3))); // 1× .. 2000×
  const [simDate, setSimDate] = useState('');
  const day = simOn && simDate ? dayNumberFromISO(simDate) : today;
  const lineFor = useMemo(() => {
    const made = new Map();
    return (d) => {
      if (!made.has(d)) made.set(d, sunLine(cfg, g, d));
      return made.get(d);
    };
  }, [cfg, g]);
  const line = useMemo(() => lineFor(day), [lineFor, day]);
  // the simulated day starts when it opens, at 9 if it's always open
  const simStart = day * 86400 - cfg.tz * 3600 + (cfg.hours ? cfg.open : 540) * 60;
  const time = useMemo(() => estimate(cfg, g, line), [cfg, g, line]);
  const drawRef = useRef(null);
  const sim = useSim({ cfg, g, start: simStart, lineFor, on: simOn, playing, rate, drawRef });

  // ── commands ──
  const send = useCallback((cmd, params = {}) => sendCommand(id, cmd, params), [id, sendCommand]);
  const jog = useCallback((l, r) => send('JOG', { l, r }), [send]);
  const setClock = useCallback(() => send('TIME', { t: Math.floor(Date.now() / 1000) }), [send]);
  const setMode = (m) => {
    if (m === 'live' || m === 'sim') setClock(); // in case nothing else has told it the date
    send('MODE', { m });
  };
  const brake = useCallback(() => {
    send('ESTOP');
    if (job) cancelDrawing(id);
  }, [send, job, cancelDrawing, id]);

  // Esc is the emergency stop too (except while typing in a setting, where it undoes the edit)
  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && ready && brake();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [ready, brake]);

  // The title and the notices stay in view. The wall sticks right below them, whatever they measure.
  const pageRef = useRef(null);
  const topRef = useRef(null);
  useEffect(() => {
    const ro = new ResizeObserver(() => {
      pageRef.current?.style.setProperty('--pg-top', `${topRef.current?.offsetHeight ?? 0}px`);
    });
    ro.observe(topRef.current);
    return () => ro.disconnect();
  }, []);

  // ── what to show ──
  const hasPos = node.online && typeof tele.x === 'number' && typeof tele.y === 'number';
  // The dot: where it's going, told by the device, so it's gone when it arrives (or stops). `picked` is the
  // click, shown until the device answers, or for 2 s if it doesn't.
  const gx = ready && tele.st === 'move' && typeof tele.gx === 'number' ? tele.gx : null;
  const gy = ready && tele.st === 'move' && typeof tele.gy === 'number' ? tele.gy : null;
  const [picked, setPicked] = useState(null);
  useEffect(() => {
    if (!picked) return undefined;
    const answered = gx !== null && Math.hypot(gx - picked.x, gy - picked.y) < 0.5;
    const t = setTimeout(() => setPicked(null), answered ? 0 : 2000);
    return () => clearTimeout(t);
  }, [picked, gx, gy]);
  const target = useMemo(() => picked || (gx === null ? null : { x: gx, y: gy }), [picked, gx, gy]);
  const progress = ready && (mode === 'live' || mode === 'sim') && ['draw', 'penup'].includes(tele.st) ? tele.pr || 0 : 0;
  const scene = useMemo(() => ({
    cfg,
    g,
    line,
    showYear: cfg.fit === 0,
    progress,
    pos: hasPos && known ? { x: tele.x, y: tele.y, pen: !!tele.pen, virtual: mode === 'sim' } : null,
    endstops: [node.online && !!tele.lend, node.online && !!tele.rend],
    target,
    job,
  }), [cfg, g, line, progress, hasPos, known, tele.x, tele.y, tele.pen, mode, node.online, tele.lend, tele.rend, target, job]);

  const pick = ({ x, y }) => {
    if (!reachable(g, x, y)) return;
    setPicked({ x, y });
    send('MOVE_ABS', { x: round(x), y: round(y) });
  };

  // ── test panel state ──
  const [step, setStep] = useState(10);
  const [withPen, setWithPen] = useState(false);
  const [size, setSize] = useState(200);
  const [text, setText] = useState('hola');
  const [letters, setLetters] = useState(150);
  const [drop, setDrop] = useState('');
  const [feed, setFeed] = useState({ side: 'l', mm: 300, measured: '' });

  const move = (dx, dy) => {
    setPicked(null);
    send('MOVE_REL', { x: dx * step, y: dy * step });
  };
  const draw = (what) => send('DRAW', { what, size: Number(size) || 200, pen: withPen });

  const cords = hasPos ? toCords(g, tele.x, tele.y) : null;
  const pendingCount = Object.keys(f.pending).filter(f.isPending).length;
  const deviceToday = tele.t ? Math.floor((tele.t + cfg.tz * 3600) / 86400) : null;
  const measuredFeed = Number(String(feed.measured).replace(',', '.'));
  const spKey = feed.side === 'l' ? 'spl' : 'spr';

  // ── working hours ──
  // by the device's clock if it has one (the dry run's own, in a dry run)
  const moment = ready ? (mode === 'sim' && tele.vt) || tele.t || now / 1000 : now / 1000;
  const always = !cfg.hours || cfg.open === cfg.close || (ready && !!tele.guess);
  const outside = !always && isClosed(cfg, moment);
  const times = `${hhmm(cfg.open)} to ${hhmm(cfg.close)}`;
  const hoursTag = !cfg.hours ? 'Working hours off'
    : always ? 'Working hours ignored' : outside ? `Outside working hours (${times})` : `Working hours ${times}`;
  const hoursNow = !cfg.hours ? 'Off: in Live it works day and night.'
    : cfg.open === cfg.close ? 'Both times are the same: it works day and night.'
      : always ? 'Ignored, because the device doesn\'t know the time.'
        : outside ? `Now it's ${clock(moment, cfg.tz)}, outside: starts in ${inHours(secondsToOpen(cfg, moment))}.`
          : `Now it's ${clock(moment, cfg.tz)}, inside: stops in ${inHours(secondsToClose(cfg, moment))}.`;

  const info = status({ mode, estop, tele, cfg, g, line: lineFor(today), time, outside });

  // ── the paper ──
  const paper = paperBox({ ...cfg, paper: 1 }, g); // its numbers even while it's hidden
  const fromHome = Math.round(paper.y0);
  const paperText = `Centred between the motors: ${Math.round(paper.x0 - g.ml.x)} mm from the vertical under each motor to its side. `
    + `Its top is ${Math.abs(fromHome)} mm ${fromHome >= 0 ? 'below' : 'above'} home. It's only a reference: nothing is drawn or limited by it.`;
  const lastSaid = DOING[tele.st] ? `Offline. The last thing it said: ${DOING[tele.st]}` : 'Offline';
  const offline = !node.online ? lastSaid : !known ? 'Old firmware' : '';

  // ── things worth telling ──
  const notices = [];
  if (ready && tele.pv > PROTOCOL) notices.push('This page is older than the device\'s firmware. Update the NUC (System tab) and reload the page.');
  else if (ready && tele.pv !== PROTOCOL) notices.push('The device\'s firmware is older than this page. Flash esp32_polargraph again.');
  if (node.online && !known) notices.push('This device runs the old polargraph firmware. The page works as a simulation until esp32_polargraph is flashed.');
  if (g.error) notices.push(g.error);
  if (cfg.rl === DEFAULTS.rl && cfg.rr === DEFAULTS.rr) notices.push('The radii are still the factory guess. Measure them (Body, below), everything else depends on them.');
  if (ready && tele.err) notices.push(`The device says: ${tele.err}`);
  if (ready && RESTARTS[tele.rst]) {
    notices.push(`It restarted by itself${DOING[tele.was] ? ` while ${DOING[tele.was]}` : ''}: ${RESTARTS[tele.rst]}.${tele.rb > 1 ? ` ${tele.rb} restarts since it was powered on.` : ''}`);
  }
  if (ready && tele.guess) notices.push('The device doesn\'t know the time: it draws the last date it remembers, and ignores its hours.');
  if (ready && deviceToday !== null && deviceToday !== today) notices.push(`The device's date (${isoFromDayNumber(deviceToday)}) is not today's.`);
  if (line.runs.length && line.points.some((p) => !p[2])) notices.push('Part of the line falls in the dead zone and won\'t be drawn (dashed red).');
  if (!g.error && !line.sun) notices.push('The sun doesn\'t rise on this day here, there is nothing to draw.');
  // Only while it's on a line: before that, k is still the one of the line before.
  const onLine = ready && mode === 'live' && ['travel', 'pendown', 'draw', 'penup'].includes(tele.st);
  if (onLine && tele.k > 0 && !pendingCount && !simOn && line.k > 0 && Math.abs(tele.k - line.k) > 0.02 * line.k) {
    notices.push(tele.ks
      ? `With the same settings the device gets ${tele.k} mm/° and this page ${line.k.toFixed(2)}: firmware and page don't match, what you see here isn't exactly what it draws.`
      : `It started this line with the settings from before (${tele.k} mm/°). The next one will have the new ones (${line.k.toFixed(2)} mm/°).`);
  }

  return (
    <div className="app device-page pg-page" ref={pageRef}>
      <Link className="back-link" to="/devices">&larr; Back to devices</Link>

      <div className="pg-top" ref={topRef}>
        <header className="pg-bar">
          <div className="pg-title">
            <h2>Polargraph <span className="device-id">{id}</span></h2>
            <div className={`status-badge ${node.online ? 'connected' : 'disconnected'}`}>{node.online ? 'Online' : 'Offline'}</div>
          </div>
          <div className="pg-modes" role="group" aria-label="mode">
            {MODES.map(([m, name, title]) => (
              <button key={m} className={`pg-mode ${m}${mode === m && !estop ? ' on' : ''}`} title={title}
                disabled={!ready || estop} onClick={() => setMode(m)}>
                {name}
              </button>
            ))}
          </div>
          {estop ? (
            <button className="pg-estop release" onClick={() => send('RESET')}>RELEASE</button>
          ) : (
            <button className="pg-estop" disabled={!ready} onClick={brake} title="Stops everything at once. Esc does the same.">
              EMERGENCY STOP
            </button>
          )}
        </header>

        {(error || notices.length > 0) && (
          <div className="pg-notices">
            {error && <div className="error-banner">{error}</div>}
            {notices.map((n) => <div key={n} className="pg-notice">{n}</div>)}
          </div>
        )}
      </div>

      <div className="pg-layout">
        <div className="pg-stage">
          <StatusCard info={info} mode={mode} estop={estop} tele={{ ...tele, tz: cfg.tz }} stamp={tele.millis} ready={ready}
            offline={offline} hours={hoursTag} outside={outside} onStart={() => send('START')} onHours={() => send('START', { on: false })} />
          {(job || (ready && !tele.kn && !estop && mode !== 'test')) && (
            <div className="pg-status">
              {ready && !tele.kn && !estop && mode !== 'test' && <span className="pg-warn">It doesn't know where it is until it homes</span>}
              {job && <span>Writing text, {job.reached}/{job.total}</span>}
            </div>
          )}

          <PolargraphStage scene={scene} simRef={sim.ref} simOn={simOn} drawRef={drawRef}
            pickable={(still || (testing && tele.st === 'move')) && !!tele.kn && !simOn} onPick={pick} />

          <div className="pg-sim">
            <button className={`jog-btn${simOn ? ' active' : ''}`} onClick={() => { setSimOn(!simOn); setPlaying(true); }}
              title="Plays what LIVE would do, here in the page. Nothing moves.">
              {simOn ? 'Simulation on' : 'Simulate live'}
            </button>
            {simOn && (
              <>
                <button className="jog-btn" onClick={() => setPlaying(!playing)}>{playing ? 'Pause' : 'Play'}</button>
                <button className="jog-btn" onClick={() => { sim.restart(); setPlaying(true); }}>Restart</button>
                <label className="pg-inline">speed
                  <input type="range" min={0} max={100} value={ratePos} onChange={(e) => setRatePos(Number(e.target.value))} />
                  <b>{rate}×</b>
                </label>
                <label className="pg-inline">day
                  <input type="date" value={simDate || isoFromDayNumber(today)} onChange={(e) => setSimDate(e.target.value)} />
                  {simDate && <button className="pg-link" onClick={() => setSimDate('')}>today</button>}
                </label>
              </>
            )}
          </div>
          {simOn && sim.view && (
            <div className="pg-simlog">
              <span>
                <b>{isoFromDayNumber(todayNumber(cfg, sim.view.now * 1000))} {clock(sim.view.now, cfg.tz)}</b>
                {' · '}{describe(sim.view.st, sim.view, cfg)} · {sim.view.n} lines
              </span>
              {sim.view.log.map((l) => <span key={`${l.at}${l.text}`} className="dim">{clock(l.at, cfg.tz)} {l.text}</span>)}
            </div>
          )}

          <dl className="pg-facts">
            <div><dt>Position</dt><dd>{hasPos && known ? `${tele.x.toFixed(1)}, ${tele.y.toFixed(1)}` : '-'}</dd></div>
            <div><dt>Cords</dt><dd>{cords && known ? `${cords[0].toFixed(0)} / ${cords[1].toFixed(0)} mm` : '-'}</dd></div>
            <div><dt>Pen</dt><dd>{ready ? (tele.pen ? 'down' : 'up') : '-'}</dd></div>
            <div title="When it's still they get no current, so they don't heat. They come back by themselves to move.">
              <dt>Motors</dt><dd>{ready && typeof tele.mo === 'number' ? (tele.mo ? 'powered' : 'off, no current') : '-'}</dd>
            </div>
            <div title="Since it started. If it goes back to 1 min on its own, it's losing power or restarting.">
              <dt>On for</dt><dd>{ready && tele.millis ? inHours(tele.millis / 1000) : '-'}</dd>
            </div>
            <div title="How far off each motor was when it last touched its endstop: steps lost since the time before.">
              <dt>Lost at last homing</dt><dd>{ready && typeof tele.dl === 'number' ? `${tele.dl} / ${tele.dr} mm` : '-'}</dd>
            </div>
            <div><dt>Sunrise, sunset</dt><dd>{line.sun ? `${clock(line.sun.rise, cfg.tz)}, ${clock(line.sun.set, cfg.tz)}` : '-'}</dd></div>
            <div><dt>Highest</dt><dd>{line.sun ? `${line.sun.maxEl.toFixed(1)}°, ${line.sun.north ? 'north' : 'south'}` : '-'}</dd></div>
            <div><dt>Line</dt><dd>{line.length ? `${(line.length / 1000).toFixed(2)} m, ${line.k.toFixed(2)} mm/°` : '-'}</dd></div>
            <div title="From the start of one line to the start of the next: travel, pen, drawing, going to wait and waiting.">
              <dt>Drawing, whole cycle</dt><dd>{time ? `${mmss(time.draw)}, ${mmss(time.cycle)}` : '-'}</dd>
            </div>
            <div><dt>In a day</dt><dd>{time && time.cycle ? `≈ ${Math.floor(openSeconds(cfg) / time.cycle)} lines` : '-'}</dd></div>
          </dl>
        </div>

        <div className="pg-side">
          {pendingCount > 0 && (
            <div className="pg-unsaved">
              <span>{pendingCount} {pendingCount === 1 ? 'setting isn\'t' : 'settings aren\'t'} on the device{ready ? '' : ' (it\'s not connected)'}</span>
              <button className="jog-btn" disabled={!ready} onClick={f.sendAll}>Send</button>
              <button className="jog-btn" onClick={f.discard}>Discard</button>
            </div>
          )}

          <Panel title="Live" open>
            <Slide f={f} k="wait" max={120} show={(v) => (v >= 60 ? `${round(v / 60)} h` : `${v} min`)} />
            <Slide f={f} k="speed" max={20} />
            <Slide f={f} k="travel" max={20} />
            <Field f={f} k="park" />
            <Field f={f} k="rehome" />
            <Field f={f} k="keep" />
            <Field f={f} k="boot" />
            <Field f={f} k="simx" />
            <p className="dim">
              Live goes home, to the start of the line, pen down, draws, pen up, goes where it waits and starts
              again. Outside working hours it stays up at home. If something interrupts it, it homes and starts that line
              over. If the power goes while it's in Live, it goes back to Live on its own. An emergency stop doesn't.
            </p>
          </Panel>

          <Panel title="Working hours" open note={cfg.hours ? times : 'off'}>
            <Check f={f} k="hours">Only work between these hours</Check>
            <div className="pg-fields">
              <Field f={f} k="open" />
              <Field f={f} k="close" />
            </div>
            <Field f={f} k="late" />
            <p className={outside ? 'pg-warn' : 'dim'}>{hoursNow}</p>
            <p className="dim">Uncheck it to test Live at any time. Outside the hours it waits up at home.</p>
          </Panel>

          <Panel title="Sun line" open note={line.sun ? isoFromDayNumber(day) : ''}>
            <div className="pg-fields">
              <Field f={f} k="lat" />
              <Field f={f} k="lon" />
              <Field f={f} k="tz" />
              <Field f={f} k="cx" />
            </div>
            <Slide f={f} k="scale" show={(v) => `${Math.round(v * 100)}%`} />
            <Slide f={f} k="asp" show={(v) => `${v.toFixed(2)} : 1`} />
            <Field f={f} k="fit" />
            <Field f={f} k="face" />
            <Field f={f} k="mir" />
          </Panel>

          <Panel title="Bottom and edges" open>
            <div className="pg-row">
              <Field f={f} k="bottom" />
              <button className="jog-btn" disabled={!still || !tele.kn} onClick={() => send('SET_BOTTOM')}
                title="Saves where the pen is now as the lowest it may go">
                Set bottom here
              </button>
            </div>
            <div className="pg-fields">
              <Field f={f} k="side" />
              <Field f={f} k="clr" />
            </div>
            <p className="dim">
              To find it: Test, unwind both motors until the pen is as low as you want, Set bottom here. Then
              run the Frame test: the bottom corners are the furthest each cord has to reach.
              {ready && tele.rel > 0 && ` The switches let go ${tele.rel} mm after touching.`}
            </p>
          </Panel>

          <Panel title="Paper" open note={cfg.paper ? `${round(cfg.pw)} × ${round(cfg.ph)} mm` : 'hidden'}>
            <Check f={f} k="paper">Show the paper on the wall</Check>
            <div className="pg-fields">
              <Field f={f} k="pw" />
              <Field f={f} k="ph" />
            </div>
            <Field f={f} k="pt" />
            <p className="dim">{paperText}</p>
          </Panel>

          <Panel title="Test" open={testing || undefined} note={ready && mode !== 'test' ? 'switch to Test first' : ''}>
            <div className="pg-row">
              <button className="jog-btn" disabled={!still} onClick={() => send('HOME')} title="Winds both motors up to their endstops">Home</button>
              <button className="jog-btn" disabled={!still} onClick={() => send('ZERO')}
                title="Only if the endstops don't work: says that right now both cords are exactly at their radius">
                It's at home now
              </button>
              <button className="jog-btn halt-btn" disabled={!testing} onClick={() => { send('HALT'); if (job) cancelDrawing(id); }}>Halt</button>
              <button className="jog-btn" disabled={!(still || estop)} onClick={() => send('OFF')} title="To move it by hand: no current, and it forgets where it is. It has to be homed after.">Motors off</button>
            </div>

            <h4>Motors, while held</h4>
            <div className="pg-motors">
              <Hold l={1} r={0} onJog={jog} disabled={!testing}>L wind ↑</Hold>
              <Hold l={1} r={1} onJog={jog} disabled={!testing}>both ↑</Hold>
              <Hold l={0} r={1} onJog={jog} disabled={!testing}>R wind ↑</Hold>
              <Hold l={-1} r={0} onJog={jog} disabled={!testing}>L unwind ↓</Hold>
              <Hold l={-1} r={-1} onJog={jog} disabled={!testing}>both ↓</Hold>
              <Hold l={0} r={-1} onJog={jog} disabled={!testing}>R unwind ↓</Hold>
            </div>
            <p className="dim">
              Seen from the front, unwinding turns the left spool clockwise and the right one counter-clockwise.
              If the wrong motor moves, or the wrong way, fix it in Motors.
            </p>

            <h4>Gondola</h4>
            <div className="pg-row">
              <div className="pg-pad">
                <button className="jog-btn" style={{ gridArea: 'u' }} disabled={!still || !tele.kn} onClick={() => move(0, -1)}>↑</button>
                <button className="jog-btn" style={{ gridArea: 'l' }} disabled={!still || !tele.kn} onClick={() => move(-1, 0)}>←</button>
                <button className="jog-btn" style={{ gridArea: 'r' }} disabled={!still || !tele.kn} onClick={() => move(1, 0)}>→</button>
                <button className="jog-btn" style={{ gridArea: 'd' }} disabled={!still || !tele.kn} onClick={() => move(0, 1)}>↓</button>
              </div>
              <div className="pg-steps">
                {STEPS.map((s) => (
                  <button key={s} className={`jog-btn${step === s ? ' active' : ''}`} onClick={() => setStep(s)}>{s} mm</button>
                ))}
              </div>
            </div>

            <h4>Pen</h4>
            <div className="pg-row">
              <button className={`jog-btn${ready && !tele.pen ? ' active' : ''}`} disabled={!still} onClick={() => send('PEN', { down: false })}>Up</button>
              <button className={`jog-btn${ready && tele.pen ? ' active' : ''}`} disabled={!still} onClick={() => send('PEN', { down: true })}>Down</button>
              <button className="jog-btn" disabled={!still} title="A position in between, to fit the pen in its holder"
                onClick={() => send('PEN', { pos: Math.round(cfg.up + (cfg.down - cfg.up) * 0.28) })}>
                Fit the pen
              </button>
            </div>

            <h4>Try a drawing</h4>
            <div className="pg-row">
              <label className="pg-inline"><input type="checkbox" checked={withPen} onChange={(e) => setWithPen(e.target.checked)} /> with the pen down</label>
            </div>
            <div className="pg-row">
              <button className="jog-btn" disabled={!still || !tele.kn} onClick={() => draw('sun')}>Today's line, once</button>
              <button className="jog-btn" disabled={!still || !tele.kn} onClick={() => draw('frame')} title="All around the space it can draw on">Frame</button>
            </div>
            <div className="pg-row">
              <button className="jog-btn" disabled={!still || !tele.kn} onClick={() => draw('square')}>Square</button>
              <button className="jog-btn" disabled={!still || !tele.kn} onClick={() => draw('cross')}>Cross</button>
              <label className="pg-inline">of <input type="number" min="20" step="10" value={size} onChange={(e) => setSize(e.target.value)} /> mm, around the pen</label>
            </div>
            <p className="dim">
              Proportions: draw a 400 mm cross low in the middle and measure both arms. Both wrong by the same
              amount: steps/mm. One longer than the other: radii or motor distance. Curved: radii.
            </p>

            <h4>Write</h4>
            <div className="pg-row">
              <input type="text" value={text} onChange={(e) => setText(e.target.value)} placeholder="starts where the pen is" />
              <label className="pg-inline"><input type="number" min="1" step="5" value={letters} onChange={(e) => setLetters(parseFloat(e.target.value) || 1)} /> mm</label>
              {job
                ? <button className="jog-btn halt-btn" onClick={() => cancelDrawing(id)}>Cancel</button>
                : <button className="jog-btn" disabled={!still || !tele.kn || !text.trim()} onClick={() => drawText(id, text, letters)}>Write</button>}
            </div>
          </Panel>

          <Panel title="Body" note="measure these">
            <div className="pg-fields">
              <Field f={f} k="D" />
              <Field f={f} k="w" />
              <Field f={f} k="h" />
              <span />
              <Field f={f} k="rl" />
              <Field f={f} k="rr" />
            </div>
            <div className="pg-row">
              <label className="pg-inline">or: at home, the cord ties are
                <input type="text" inputMode="decimal" value={drop} onChange={(e) => setDrop(e.target.value)} placeholder="mm" style={{ width: 60 }} />
                mm below the motor axes
              </label>
              <button className="jog-btn" disabled={!(Number(drop) > 0)}
                onClick={() => {
                  const r = Math.round(radiusFromDrop(cfg, Number(drop)) * 10) / 10;
                  f.save({ rl: r, rr: r });
                  setDrop('');
                }}>
                Set both radii
              </button>
            </div>
            <p className="dim">
              With these, home is {Math.round(g.y0)} mm below the motors
              {!g.error && `, ${Math.round(Math.abs(g.De / 2 - g.x0)) === 0 ? 'centred' : `${Math.round(Math.abs(g.De / 2 - g.x0))} mm to the ${g.x0 < g.De / 2 ? 'left' : 'right'}`}`}.
              Press Home and check it with a tape.
            </p>
          </Panel>

          <Panel title="Motors">
            <div className="pg-fields">
              <Field f={f} k="spl" />
              <Field f={f} k="spr" />
              <Field f={f} k="rate" />
              <Field f={f} k="jog" />
              <Field f={f} k="acc" />
              <span />
              <Field f={f} k="dirl" />
              <Field f={f} k="dirr" />
            </div>
            <Field f={f} k="swap" />
            <h4>Calibrate steps/mm</h4>
            <div className="pg-row">
              <select value={feed.side} onChange={(e) => setFeed({ ...feed, side: e.target.value })}>
                <option value="l">left cord</option>
                <option value="r">right cord</option>
              </select>
              <label className="pg-inline"><input type="number" min="10" step="10" value={feed.mm} onChange={(e) => setFeed({ ...feed, mm: Number(e.target.value) })} /> mm</label>
              <button className="jog-btn" disabled={!still} onClick={() => send('FEED', { side: feed.side, mm: feed.mm })}>Let out</button>
              <button className="jog-btn" disabled={!still} onClick={() => send('FEED', { side: feed.side, mm: -feed.mm })}>Take in</button>
            </div>
            <div className="pg-row">
              <label className="pg-inline">it really was
                <input type="text" inputMode="decimal" value={feed.measured} onChange={(e) => setFeed({ ...feed, measured: e.target.value })} style={{ width: 60 }} /> mm
              </label>
              <button className="jog-btn" disabled={!(measuredFeed > 0 && feed.mm > 0)}
                onClick={() => {
                  f.save({ [spKey]: Math.round(cfg[spKey] * (feed.mm / measuredFeed) * 1000) / 1000 });
                  setFeed({ ...feed, measured: '' });
                }}>
                Correct {PARAMS[spKey].label.toLowerCase()}
              </button>
            </div>
            <p className="dim">Mark the cord at the spool, let some out, measure how far the mark went. Longer is better, 300 mm or more.</p>
          </Panel>

          <Panel title="Pen">
            <div className="pg-fields">
              <Field f={f} k="up" />
              <Field f={f} k="down" />
              <Field f={f} k="penms" />
            </div>
          </Panel>

          <Panel title="Raw commands">
            <CommandPanel deviceId={id} capabilities={caps.filter((c) => !known || !HANDLED.includes(c))} onCommand={sendCommand} />
            <p className="dim">
              temp {typeof tele.temp === 'number' ? `${tele.temp.toFixed(0)} °C` : '-'} · wifi {tele.wifi_rssi ?? '-'} dBm ·
              device clock {tele.t ? `${isoFromDayNumber(deviceToday)} ${clock(tele.t, cfg.tz)}` : '-'}{' '}
              <button className="pg-link" disabled={!ready} onClick={setClock}>set it</button>
            </p>
          </Panel>
        </div>
      </div>
    </div>
  );
}
