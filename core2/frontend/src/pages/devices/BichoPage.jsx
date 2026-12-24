import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import CommandPanel from '../../components/CommandPanel';

// bicho — esp32C3_vertical, two light sensors (LDR) that play a synth voice,
// and seven LEDs that follow the sound.
//
// Every setting lives on the device (flash) and comes back retained on
// .../config as node.config. They're all ints; the ranges here are the ones
// in the firmware's SETTINGS table, keep them in step.
//
//   CONFIG {any subset, save?: 0}  save 0 = try it without writing the flash,
//                                  sent while dragging
//   TEST   {light: 0..100, ms}     play as if there was this much light
//   RESET  {}                      everything back to defaults
//
// Telemetry, every second: raw1/raw2 (ADC, 0..4095), light1/light2 (%,
// calibrated), amp (% loudness before volume and mute), hz, leds (how many
// are lit), test (0/1).

const HANDLED = ['CONFIG', 'TEST', 'RESET'];
const ADC_MAX = 4095;
const NUM_LEDS = 7;
const TEST_MS = 4000;
const LIVE_GAP_MS = 100;  // pause between the messages sent while dragging

const GREEN = '#10b981';
const AMBER = '#fbbf24';
const TRACK = '#374151';
const ROW = { display: 'flex', flexWrap: 'wrap', gap: 8, margin: '8px 0', alignItems: 'center' };
const NUM = { fontVariantNumeric: 'tabular-nums' };
// The cards fill the whole width: as many columns as fit, one in a narrow window.
const COLUMNS = { columnWidth: 340, columnGap: 16 };
const CARD = { breakInside: 'avoid', marginBottom: 16 };
const SMALL_BTN = { padding: '6px 10px', fontSize: 12 };

const MIXES = ['Brightest one plays', 'Average of both', 'Sensor 1 = pitch, sensor 2 = loudness'];
const SCALES = ['Minor pentatonic', 'Major pentatonic', 'Minor', 'Major', 'Chromatic', 'Free (no steps)'];
const LED_MODES = ['Level meter', 'All on while it sounds', 'Always on', 'Always off'];

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const noteName = (midi) => `${NOTE_NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`;
const hzToMidi = (hz) => Math.round(69 + 12 * Math.log2(hz / 440));

const pct = (v) => `${v}%`;
const ms = (v) => (v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${v} ms`);

// ── inputs ────────────────────────────────────────────────────────────────
function Slider({ label, value, format = String, min, max, step = 1, hint, onSlide, onCommit }) {
  return (
    <label style={{ display: 'block', margin: '12px 0' }}>
      <span style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 13 }}>
        <span>{label}</span>
        <span className="config-value" style={NUM}>{format(value)}</span>
      </span>
      <input type="range" className="config-slider" min={min} max={max} step={step} value={value}
        onChange={(e) => onSlide(Number(e.target.value))}
        onMouseUp={onCommit} onTouchEnd={onCommit} onKeyUp={onCommit} onBlur={onCommit} />
      {hint && <span className="dim" style={{ display: 'block', fontSize: 12 }}>{hint}</span>}
    </label>
  );
}

function Select({ label, value, options, onChange }) {
  return (
    <label style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 8, margin: '12px 0', fontSize: 13 }}>
      <span>{label}</span>
      <select className="name-edit-input" style={{ width: 'auto', maxWidth: '100%' }} value={value} onChange={(e) => onChange(Number(e.target.value))}>
        {options.map((o, i) => <option key={o} value={i}>{o}</option>)}
      </select>
    </label>
  );
}

function Meter({ label, value, readout, color }) {
  return (
    <div style={{ margin: '8px 0' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 13 }}>
        <span>{label}</span>
        <span style={NUM}>{readout}</span>
      </div>
      <div style={{ height: 8, background: TRACK, borderRadius: 4, overflow: 'hidden', marginTop: 4 }}>
        <div style={{ width: `${Math.max(0, Math.min(100, value))}%`, height: '100%', background: color, transition: 'width 0.3s' }} />
      </div>
    </div>
  );
}

// The sensor's whole range, the part between dark and bright, and where the
// reading is now.
function RawBar({ raw, dark, bright }) {
  const at = (v) => `${(v / ADC_MAX) * 100}%`;
  const lo = Math.min(dark, bright);
  const hi = Math.max(dark, bright);
  return (
    <div style={{ position: 'relative', height: 16, background: TRACK, borderRadius: 4, margin: '8px 0' }}>
      <div style={{
        position: 'absolute', top: 0, bottom: 0, left: at(lo), width: at(hi - lo), borderRadius: 4,
        background: `linear-gradient(to ${bright >= dark ? 'right' : 'left'}, rgba(251,191,36,0.1), rgba(251,191,36,0.8))`,
      }} />
      {raw !== undefined && (
        <div style={{
          position: 'absolute', top: -3, bottom: -3, left: at(raw), width: 3, marginLeft: -1,
          background: '#fff', borderRadius: 2, transition: 'left 0.3s',
        }} />
      )}
    </div>
  );
}

function Sensor({ n, val, raw, slide, commit, set }) {
  const on = val(`on${n}`) === 1;
  const dark = val(`dark${n}`);
  const bright = val(`bright${n}`);
  return (
    <section className="card" style={CARD}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 13 }}>
        <label style={{ cursor: 'pointer' }}>
          <input type="checkbox" checked={on} onChange={(e) => set(`on${n}`, e.target.checked ? 1 : 0)} /> <b>Sensor {n}</b>
        </label>
        <span style={NUM}>reads {raw ?? '-'}</span>
      </div>
      <div style={{ opacity: on ? 1 : 0.4 }}>
        <RawBar raw={raw} dark={dark} bright={bright} />
        {/* cover it / light it, wait for the reading to settle, press */}
        <div style={ROW}>
          <button className="jog-btn" style={SMALL_BTN} disabled={raw === undefined} onClick={() => set(`dark${n}`, raw)}>
            This is dark
          </button>
          <button className="jog-btn" style={SMALL_BTN} disabled={raw === undefined} onClick={() => set(`bright${n}`, raw)}>
            This is bright
          </button>
        </div>
        <Slider label="Dark" value={dark} min={0} max={ADC_MAX}
          onSlide={(v) => slide(`dark${n}`, v)} onCommit={() => commit(`dark${n}`)} />
        <Slider label="Bright" value={bright} min={0} max={ADC_MAX}
          onSlide={(v) => slide(`bright${n}`, v)} onCommit={() => commit(`bright${n}`)} />
        {dark === bright && (
          <p style={{ color: AMBER, fontSize: 12 }}>Dark and bright are the same, so this sensor does nothing.</p>
        )}
      </div>
    </section>
  );
}

// ── page ──────────────────────────────────────────────────────────────────
export default function BichoPage({ node, sendCommand, error }) {
  const id = node.device_id;
  const caps = node.capabilities || { publishes: [], subscribes: [] };
  const config = node.config || {};
  const online = !!node.online;
  // the registry keeps the last telemetry of an offline device: not "now"
  const t = online ? node.telemetry || {} : {};
  const hasConfig = typeof config.vol === 'number';

  // Settings show the device's value, or your edit until the device echoes it
  // back on its config topic.
  const [edits, setEdits] = useState({});
  const val = (k) => edits[k] ?? config[k];
  const edit = (k, v) => setEdits((e) => ({ ...e, [k]: v }));
  const configKey = JSON.stringify(config);
  useEffect(() => {
    setEdits((e) => Object.fromEntries(Object.entries(e).filter(([k, v]) => config[k] !== v)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configKey]);

  // One message at a time, so what was sent while dragging can't arrive
  // after the final value.
  const queue = useRef(Promise.resolve());
  const send = (cmd, params = {}) => {
    queue.current = queue.current.then(() => sendCommand(id, cmd, params));
    return queue.current;
  };

  // Dragging: heard at once, saved when you let go. `unsaved` holds what
  // still has to be saved.
  const unsaved = useRef({});
  const liveBusy = useRef(false);
  const slide = (k, v) => {
    edit(k, v);
    unsaved.current[k] = v;
    if (liveBusy.current) return;
    liveBusy.current = true;
    send('CONFIG', { [k]: v, save: 0 }).then(() => setTimeout(() => { liveBusy.current = false; }, LIVE_GAP_MS));
  };
  const commit = (k) => {
    if (!(k in unsaved.current)) return;
    const v = unsaved.current[k];
    delete unsaved.current[k];
    send('CONFIG', { [k]: v });
  };
  const set = (k, v) => {
    edit(k, v);
    delete unsaved.current[k];
    send('CONFIG', { [k]: v });
  };
  const slider = (k) => ({ value: val(k), onSlide: (v) => slide(k, v), onCommit: () => commit(k) });

  const [testLight, setTestLight] = useState(60);
  const testing = t.test === 1;

  const muted = val('mute') === 1;
  const sounding = (t.amp ?? 0) > 0;
  const sound = t.amp === undefined ? '-'
    : !sounding ? 'silent'
      : `${noteName(hzToMidi(t.hz))}, ${t.hz} Hz${muted ? ' (muted)' : ''}`;

  return (
    <div className="app device-page" style={{ maxWidth: 'none', width: '100%' }}>
      <Link className="back-link" to="/devices">&larr; Back to devices</Link>

      <header className="header">
        <div>
          <h2>Bicho <span className="device-id">{id}</span></h2>
          <div className={`status-badge ${online ? 'connected' : 'disconnected'}`}>
            {online ? 'Online' : 'Offline'}
          </div>
        </div>
      </header>

      {error && <div className="error-banner">{error}</div>}

      <div className="meta-row">
        <span>Zone: <b>{node.zone || '-'}</b></span>
        <span>FW: <b>{node.fw || '-'}</b></span>
        <span>Chip: <b>{typeof t.chip_temp === 'number' ? `${Math.round(t.chip_temp)} °C` : '-'}</b></span>
      </div>

      <p className="dim" style={{ fontSize: 12, marginBottom: 12 }}>
        {!hasConfig
          ? 'This device hasn\'t reported its settings. Flash it with the current esp32C3_vertical sketch.'
          : online
            ? 'You hear changes while you drag. They are saved on the device when you let go.'
            : 'Offline: these are the last settings it reported.'}
      </p>

      <fieldset disabled={!online} style={{ border: 0, padding: 0, margin: 0, minWidth: 0, opacity: online ? 1 : 0.6 }}>
        <div style={COLUMNS}>
          <section className="card" style={CARD}>
            <h3>Now</h3>
            <Meter label="Sensor 1" value={t.light1 ?? 0} readout={t.light1 === undefined ? '-' : pct(t.light1)} color={AMBER} />
            <Meter label="Sensor 2" value={t.light2 ?? 0} readout={t.light2 === undefined ? '-' : pct(t.light2)} color={AMBER} />
            <Meter label="Sound" value={t.amp ?? 0} readout={sound} color={muted ? TRACK : GREEN} />
            <div style={{ ...ROW, fontSize: 13 }}>
              <span>LEDs</span>
              {Array.from({ length: NUM_LEDS }, (_, i) => {
                const lit = i < (t.leds ?? 0);
                return (
                  <span key={i} style={{
                    width: 14, height: 14, borderRadius: '50%', background: lit ? AMBER : TRACK,
                    boxShadow: lit ? `0 0 8px ${AMBER}` : 'none',
                  }} />
                );
              })}
            </div>
            <p className="dim" style={{ fontSize: 12 }}>Updated once a second; the bicho itself reacts right away.</p>
          </section>

          {hasConfig && (
            <>
              {[1, 2].map((n) => (
                <Sensor key={n} n={n} val={val} raw={t[`raw${n}`]} slide={slide} commit={commit} set={set} />
              ))}

              <section className="card" style={CARD}>
                <h3>Try it</h3>
                <p className="dim" style={{ fontSize: 12 }}>
                  Plays as if there was this much light, to hear the settings without touching the sensors.
                </p>
                <Slider label="Light" value={testLight} format={pct} min={0} max={100}
                  onSlide={setTestLight} onCommit={() => { }} />
                <div style={ROW}>
                  <button className="jog-btn" onClick={() => send('TEST', { light: testLight, ms: TEST_MS })}>
                    Play {TEST_MS / 1000} s
                  </button>
                  <button className="jog-btn" onClick={() => send('TEST', { ms: 0 })}>Stop</button>
                  <span className="dim" style={{ fontSize: 12 }}>{testing ? 'Testing, sensors ignored.' : ''}</span>
                </div>
              </section>

              <section className="card" style={CARD}>
                <h3>Both sensors</h3>
                <p className="dim" style={{ fontSize: 12 }}>
                  To calibrate one: cover it, wait two seconds and press &quot;This is dark&quot;. Light it and
                  press &quot;This is bright&quot;. It works whichever way the sensor is wired.
                </p>
                <Select label="Together" value={val('mix')} options={MIXES} onChange={(v) => set('mix', v)} />
                <Slider label="Silent below" {...slider('thr')} format={pct} min={0} max={95}
                  hint="Light needed before it starts to sound." />
                <Slider label="Smoothing" {...slider('smooth')} format={ms} min={0} max={3000} step={10}
                  hint="Evens out flicker, but reacts slower." />
              </section>

              <section className="card" style={CARD}>
                <h3>Loudness</h3>
                <button className={`jog-btn${muted ? ' active' : ''}`} onClick={() => set('mute', muted ? 0 : 1)}>
                  {muted ? 'Muted, click to unmute' : 'Mute'}
                </button>
                <Slider label="Volume" {...slider('vol')} format={pct} min={0} max={100} />
                <Slider label="Response" {...slider('curve')} format={(v) => (v / 100).toFixed(1)} min={30} max={400} step={10}
                  hint="Low: loud with little light. High: only strong light makes it loud." />
                <Slider label="Fade" {...slider('fade')} format={ms} min={5} max={3000}
                  hint="How slowly the sound comes and goes." />
              </section>

              <section className="card" style={CARD}>
                <h3>Notes</h3>
                <Select label="Scale" value={val('scale')} options={SCALES} onChange={(v) => set('scale', v)} />
                <Slider label="Lowest note" {...slider('root')} format={noteName} min={33} max={69} />
                <Slider label="Range" {...slider('oct')} min={1} max={4}
                  format={(v) => `${v} octave${v > 1 ? 's' : ''}, up to ${noteName(val('root') + v * 12)}`} />
                <Slider label="Glide" {...slider('glide')} format={ms} min={1} max={3000}
                  hint="How slowly it slides from one note to the next." />
                <Slider label="Harmonics" {...slider('harm')} min={1} max={6}
                  hint="1 is a pure, soft tone. 6 is the brightest." />
              </section>

              <section className="card" style={CARD}>
                <h3>Echo</h3>
                <Slider label="Amount" {...slider('echo')} format={pct} min={0} max={100} />
                <Slider label="Repeats" {...slider('echofb')} format={pct} min={0} max={90} />
                <Slider label="Time" {...slider('echoms')} format={ms} min={10} max={370} />
              </section>

              <section className="card" style={CARD}>
                <h3>LEDs</h3>
                <Select label="Mode" value={val('led')} options={LED_MODES} onChange={(v) => set('led', v)} />
                <p className="dim" style={{ fontSize: 12 }}>
                  They follow the sound before volume and mute, so they keep working when it&apos;s muted.
                </p>
              </section>

              <div style={ROW}>
                <button className="jog-btn"
                  onClick={() => {
                    if (!window.confirm('Put every setting back to its default? The sensors\' dark and bright values too.')) return;
                    unsaved.current = {};
                    setEdits({});
                    send('RESET');
                  }}>
                  Reset all settings
                </button>
              </div>
            </>
          )}
        </div>
      </fieldset>

      <CommandPanel deviceId={id} capabilities={(caps.subscribes || []).filter((c) => !HANDLED.includes(c))}
        onCommand={sendCommand} />
    </div>
  );
}
