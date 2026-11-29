import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import CommandPanel from '../../components/CommandPanel';

// leds — esp32S3_leds: up to 16 PCA9685 boards × 16 LEDs. Every LED has a
// place in space (x, y in -1..1, origin = centre of the camera image, +x
// right, +y up); sensors fire ripples from where they sit, and at rest the
// field breathes.
//
// This page is the dashboard version of arduino/esp32S3_leds/esp32S3_leds.html
// (which talks USB serial on the bench). Same line protocol, carried over
// MQTT by one capability:
//
//   LINE {line: "set master 0.5"}          fire and forget
//   LINE {line | lines: [..], id: 42}       the device runs it, then publishes
//                                           telemetry with ack=42, ok, reply
//
// so `send()` below can wait for a command to really be done (calibration
// needs the LED lit before the camera looks). What the device keeps comes
// back as node.config (retained): modules, i2c, params [[name, v, min, max]],
// pos [[x, y, placed]] and sensors [[n, x, y, pin, low]] in thousandths.
// Live state is node.telemetry: mode, online (board bitmask), fps, duty,
// down (sensor bitmask), ip, wifi_rssi, temp (°C, chip die), and `f` (hex brightness per LED) while
// the page keeps the stream alive. See leds_net.h.

const GROUPS = [
  ['Output', ['master', 'limit', 'gamma', 'fps', 'aspect']],
  ['Breathing', ['idle', 'breath', 'depth', 'drift', 'sway', 'twinkle', 'wake', 'calm']],
  ['Ripples', ['speed', 'width', 'life', 'amp', 'trail', 'collide', 'hold']],
];
const HELP = {
  master: 'overall brightness',
  limit: 'max average duty, caps the power draw',
  gamma: 'brightness curve, higher = deeper darks',
  fps: 'frames per second target',
  aspect: 'camera width/height, keeps ripples round',
  idle: 'how bright the field breathes at rest',
  breath: 'seconds per breath',
  depth: 'how deep each breath goes',
  drift: 'slow drifting patches of light',
  sway: 'the breath travelling across the space',
  twinkle: 'slow fireflies per second',
  wake: 'how much activity brightens the field',
  calm: 'seconds for the field to settle again',
  speed: 'ripple speed, units per second',
  width: 'ripple ring width',
  life: 'ripple lifetime, seconds',
  amp: 'ripple brightness',
  trail: 'glow left behind the ring',
  collide: 'extra glow where ripples overlap',
  hold: 'seconds between ripples while a sensor is held',
  solid: 'level for mode solid',
};
const MODES = [
  ['live', 'Live', 'breathing field + ripples'],
  ['off', 'Off', ''],
  ['test', 'Test', 'one LED per board running round, to check wiring'],
  ['solid', 'Solid', "everything at the 'solid' level"],
];
const TOOLS = [
  ['touch', 'Touch', 'click = ripple, drag = paint ripples, press a sensor = hold it'],
  ['led', 'Place LEDs', 'click where the lit LED is'],
  ['sensor', 'Place sensor', 'click where the sensor is'],
];
const STREAM_FPS = 8;
const ROW = { display: 'flex', flexWrap: 'wrap', gap: 8, margin: '8px 0', alignItems: 'center' };
const SM = { padding: '6px 10px', fontSize: 12 };
const NUM = { width: 64 };
const SENSOR = '#8fd3ff';

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const f4 = (v) => (+v).toFixed(4);
const fmt = (v) => (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2));
const ledName = (i) => `LED ${i} · board ${i >> 4} (0x${(0x40 + (i >> 4)).toString(16)}) ch ${i & 15}`;
const stepFor = (p) => {
  const span = p.max - p.min;
  return span <= 1.5 ? 0.01 : span <= 5 ? 0.02 : span <= 20 ? 0.1 : 0.5;
};

// state that the canvas loop / key handlers read, plus the setter for React
function useRefState(initial) {
  const [v, setV] = useState(initial);
  const r = useRef(v);
  const set = useCallback((x) => {
    r.current = typeof x === 'function' ? x(r.current) : x;
    setV(r.current);
  }, []);
  return [v, set, r];
}

// ── commands over MQTT ────────────────────────────────────────────────────
// fire(): no answer expected. send(): one at a time, resolves when the
// device's telemetry carries our ack (or after `timeout`).
function useLine(node, sendCommand) {
  const waiters = useRef(new Map());
  const chain = useRef(Promise.resolve());
  const tel = node.telemetry;
  const id = node.device_id;

  useEffect(() => {
    if (!tel || !tel.ack) return;
    const w = waiters.current.get(tel.ack);
    if (!w) return;
    waiters.current.delete(tel.ack);
    clearTimeout(w.timer);
    w.resolve({ ok: tel.ok !== 0, reply: tel.reply || '' });
  }, [tel]);

  const body = (line) => (Array.isArray(line) ? { lines: line } : { line });

  const fire = useCallback((line) => sendCommand(id, 'LINE', body(line)), [id, sendCommand]);

  const send = useCallback(
    (line, timeout = 3000) => {
      const run = () =>
        new Promise((resolve) => {
          const ack = 1 + Math.floor(Math.random() * 1e9);
          const timer = setTimeout(() => {
            waiters.current.delete(ack);
            resolve({ ok: false, reply: '', timeout: true });
          }, timeout);
          waiters.current.set(ack, { resolve, timer });
          sendCommand(id, 'LINE', { ...body(line), id: ack });
        });
      const p = chain.current.then(run);
      chain.current = p.catch(() => {});
      return p;
    },
    [id, sendCommand]
  );

  return { fire, send };
}

// ── camera helpers ────────────────────────────────────────────────────────
let glowSprite = null;
function glow() {
  if (glowSprite) return glowSprite;
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  const gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  gr.addColorStop(0, 'rgba(255,240,215,1)');
  gr.addColorStop(0.12, 'rgba(255,196,120,0.9)');
  gr.addColorStop(0.4, 'rgba(255,140,60,0.28)');
  gr.addColorStop(1, 'rgba(255,110,40,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, 128, 128);
  glowSprite = c;
  return c;
}

// Waits for `n` new camera frames (or a fallback time if the browser can't tell).
function frames(video, n) {
  return new Promise((res) => {
    let k = 0;
    let done = false;
    const end = () => {
      if (!done) {
        done = true;
        res();
      }
    };
    const hard = setTimeout(end, n * 90 + 250);
    if (!video.requestVideoFrameCallback) {
      clearTimeout(hard);
      setTimeout(end, n * 40);
      return;
    }
    const step = () => {
      if (++k >= n) {
        clearTimeout(hard);
        end();
      } else video.requestVideoFrameCallback(step);
    };
    video.requestVideoFrameCallback(step);
  });
}

// A small luminance copy of the camera image: 320 px wide is plenty to find a lit LED.
function makeGrabber() {
  const c = document.createElement('canvas');
  const g = c.getContext('2d', { willReadFrequently: true });
  return (video) => {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const w = 320;
    const h = Math.max(1, Math.round((320 * vh) / vw));
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    g.drawImage(video, 0, 0, w, h);
    const d = g.getImageData(0, 0, w, h).data;
    const L = new Float32Array(w * h);
    for (let i = 0, j = 0; i < L.length; i++, j += 4) L[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
    return { L, w, h };
  };
}

// Where did it get brighter? Lit minus dark, a 3×3 blur, the brightest spot,
// then a weighted centroid of the glow around it. Null if nothing stands out.
function detect(lit, dark, minDiff) {
  const { w, h } = lit;
  const D = new Float32Array(w * h);
  for (let i = 0; i < D.length; i++) D[i] = Math.max(0, lit.L[i] - dark.L[i]);
  const B = new Float32Array(w * h);
  let max = 0;
  let mi = -1;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const v = (D[i - w - 1] + D[i - w] + D[i - w + 1] + D[i - 1] + D[i] + D[i + 1] + D[i + w - 1] + D[i + w] + D[i + w + 1]) / 9;
      B[i] = v;
      if (v > max) {
        max = v;
        mi = i;
      }
    }
  }
  if (mi < 0 || max < minDiff) return null;
  const mx = mi % w;
  const my = (mi / w) | 0;
  const R = Math.max(4, Math.round(w * 0.06));
  const cut = max * 0.5;
  let sx = 0;
  let sy = 0;
  let sw = 0;
  let count = 0;
  for (let y = Math.max(0, my - R); y <= Math.min(h - 1, my + R); y++) {
    for (let x = Math.max(0, mx - R); x <= Math.min(w - 1, mx + R); x++) {
      const v = B[y * w + x];
      if (v > cut) {
        const k = v - cut;
        sx += x * k;
        sy += y * k;
        sw += k;
        count++;
      }
    }
  }
  if (count < 2 || sw <= 0) return null;
  const u = (sx / sw + 0.5) / w;
  const v = (sy / sw + 0.5) / h;
  return { x: clamp(u * 2 - 1, -1, 1), y: clamp(1 - v * 2, -1, 1) };
}

// ── page ──────────────────────────────────────────────────────────────────
export default function LedsPage({ node, sendCommand, error }) {
  const caps = node.capabilities || { publishes: [], subscribes: [] };
  const tel = node.telemetry || {};
  const config = node.config || {};
  const meta = node.meta || {};
  const online = !!node.online;
  // telemetry object current when the device last came online = stale
  const [wasOnline, setWasOnline] = useState(online);
  const [staleTel, setStaleTel] = useState(null);
  if (online !== wasOnline) {
    setWasOnline(online);
    if (online) setStaleTel(node.telemetry || null);
  }
  const { fire, send } = useLine(node, sendCommand);
  const fireRef = useRef(fire);

  // what the canvas draws, kept outside React so the loop never re-renders
  const S = useRef(null);
  if (S.current === null) {
    S.current = {
      pos: [],
      bright: new Uint8Array(256),
      sensors: Array.from({ length: 16 }, () => ({ used: false, x: 0, y: 0, pin: -1, activeLow: true, down: false, flash: 0 })),
      aspect: 16 / 9,
      camOn: false,
      stream: null,
      touches: [],
      detections: [],
      scanning: false,
      stopScan: false,
      hover: -1,
      held: -1,
      painting: false,
      lastPaint: 0,
    };
  }
  const [, bump] = useReducer((x) => x + 1, 0);

  const [tool, setToolState, toolRef] = useRefState('touch');
  const [curLed, setCurLed, curLedRef] = useRefState(0);
  const [curSensor, setCurSensor, curSensorRef] = useRefState(-1);
  const [markers, setMarkers] = useState(true);
  const [glowSize, setGlowSize] = useState(1);
  const [camOn, setCamOn] = useState(false);
  const [cams, setCams] = useState([]);
  const [camId, setCamId] = useState('');
  const [showCam, setShowCam] = useState(true);
  const [camDim, setCamDim] = useState(0.55);
  const [lockExp, setLockExp] = useState(false);
  const [autosave, setAutosave] = useState(true);
  const [autoAdv, setAutoAdv] = useState(true);
  const [cal, setCal] = useState({ from: 0, to: null, only: false, settle: 5, thresh: 35, fresh: false });
  const [scan, setScan] = useState(null); // {done, total} while auto-scanning
  const [calText, setCalText] = useState('');
  const [missed, setMissed] = useState([]);
  const [logLines, setLogLines] = useState([]);
  const [cmdText, setCmdText] = useState('');
  const [modulesDraft, setModulesDraft] = useState(null);
  const [drafts, setDrafts] = useState({});
  const dragging = useRef(null);
  const liveTimers = useRef({});
  const draftRef = useRef({});

  const stageRef = useRef(null);
  const canvasRef = useRef(null);
  const videoRef = useRef(null);
  const logRef = useRef(null);
  const fileRef = useRef(null);
  const fitRef = useRef(() => {});
  const grabber = useRef(null);
  const view = useRef({});
  useLayoutEffect(() => {
    fireRef.current = fire;
    draftRef.current = drafts;
    view.current = { markers, glowSize, showCam, camDim, tool, curLed, curSensor, live: online && typeof tel.f === 'string' };
  });

  const log = useCallback((text, kind = '') => {
    setLogLines((l) => [...l.slice(-199), { text, kind, k: `${Date.now()}-${Math.random()}` }]);
  }, []);
  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [logLines]);

  // ── follow the device ──────────────────────────────────────────────────
  const posKey = JSON.stringify(config.pos || []);
  const sensorsKey = JSON.stringify(config.sensors || []);
  const paramsKey = JSON.stringify(config.params || []);
  const posList = useMemo(() => JSON.parse(posKey).map(([x, y, p]) => ({ x: x / 1000, y: y / 1000, placed: !!p })), [posKey]);
  const sensorList = useMemo(
    () => JSON.parse(sensorsKey).map(([j, x, y, pin, low]) => ({ j, x: x / 1000, y: y / 1000, pin, activeLow: !!low })),
    [sensorsKey]
  );

  useEffect(() => {
    S.current.pos = posList.map((p) => ({ ...p }));
  }, [posList]);

  useEffect(() => {
    for (let k = 0; k < 16; k++) S.current.sensors[k].used = false;
    for (const { j, ...q } of sensorList) if (S.current.sensors[j]) Object.assign(S.current.sensors[j], q, { used: true });
  }, [sensorList]);

  const down = tel.down || 0;
  useEffect(() => {
    S.current.sensors.forEach((q, j) => {
      const d = !!((down >> j) & 1);
      if (d && !q.down) q.flash = performance.now();
      q.down = d;
    });
  }, [down]);

  useEffect(() => {
    const hex = tel.f;
    if (typeof hex !== 'string') return;
    const n = Math.min(256, hex.length >> 1);
    for (let i = 0; i < n; i++) S.current.bright[i] = parseInt(hex.substr(i * 2, 2), 16);
  }, [tel.f]);

  // slider positions follow the device, except the one being dragged
  useEffect(() => {
    setDrafts((d) => (dragging.current && dragging.current in d ? { [dragging.current]: d[dragging.current] } : {}));
  }, [paramsKey]);

  const params = (config.params || []).map(([name, value, min, max]) => ({
    name,
    min,
    max,
    value: name in drafts ? drafts[name] : value,
  }));
  const aspect = params.find((p) => p.name === 'aspect');
  useEffect(() => {
    if (aspect && !S.current.camOn && aspect.value > 0.2 && aspect.value < 5) {
      S.current.aspect = aspect.value;
      fitRef.current();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aspect && aspect.value]);

  const nLeds = posList.length;
  const modules = config.modules || tel.modules || 1;
  const lastLed = Math.max(0, nLeds - 1);
  const calTo = cal.to === null ? lastLed : Math.min(cal.to, lastLed);  // null = up to the last LED

  // keep the light mirror streaming while the page is open
  useEffect(() => {
    if (!online) return undefined;
    fire(`stream on ${STREAM_FPS}`);
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') fire(`stream on ${STREAM_FPS}`);
    }, 4000);
    return () => {
      clearInterval(t);
      fire('stream off');
    };
  }, [online, fire]);

  // leaving the page: let go of whatever we were holding
  useEffect(
    () => () => {
      if (toolRef.current === 'led') fireRef.current('calib off');
      if (S.current.held >= 0) fireRef.current(`hold ${S.current.held} 0`);
      S.current.stopScan = true;
      if (S.current.stream) S.current.stream.getTracks().forEach((t) => t.stop());
    },
    [toolRef]
  );

  // auto-save a few seconds after the last change
  const devDirty = tel.dirty === 1;
  useEffect(() => {
    if (!autosave || !devDirty || scan || !online) return undefined;
    const t = setTimeout(() => send('save', 6000), 4000);
    return () => clearTimeout(t);
  }, [autosave, devDirty, scan, online, posKey, sensorsKey, paramsKey, send]);

  const save = async (quiet) => {
    const r = await send('save', 6000);
    if (r.ok && !quiet) log('saved on the device', 'ok');
    if (!r.ok) log(`save: ${r.timeout ? 'no answer' : r.reply}`, 'bad');
  };

  // ── stage: canvas ──────────────────────────────────────────────────────
  useEffect(() => {
    const fit = () => {
      const cv = canvasRef.current;
      const box = stageRef.current;
      if (!cv || !box) return;
      const maxW = box.clientWidth;
      const maxH = Math.max(240, window.innerHeight - 190);
      let w = maxW;
      let h = w / S.current.aspect;
      if (h > maxH) {
        h = maxH;
        w = h * S.current.aspect;
      }
      const dpr = window.devicePixelRatio || 1;
      w = Math.floor(w);
      h = Math.floor(h);
      const cw = Math.max(1, Math.round((w - 2) * dpr));  // inside the 1px border
      const ch = Math.max(1, Math.round((h - 2) * dpr));
      cv.style.width = `${w}px`;
      cv.style.height = `${h}px`;
      if (cv.width !== cw) cv.width = cw;
      if (cv.height !== ch) cv.height = ch;
    };
    fitRef.current = fit;
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(stageRef.current);
    window.addEventListener('resize', fit);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', fit);
    };
  }, []);

  useEffect(() => {
    let raf;
    const draw = () => {
      raf = requestAnimationFrame(draw);
      const cv = canvasRef.current;
      const video = videoRef.current;
      if (!cv) return;
      const ctx = cv.getContext('2d');
      const v = view.current;
      const W = cv.width;
      const H = cv.height;
      const dpr = W / Math.max(1, cv.clientWidth);
      const now = performance.now();
      const toPx = (x, y) => [((x + 1) / 2) * W, ((1 - y) / 2) * H];

      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
      ctx.fillStyle = '#050403';
      ctx.fillRect(0, 0, W, H);
      if (S.current.camOn && v.showCam && video && video.readyState >= 2) {
        ctx.globalAlpha = v.camDim;
        ctx.drawImage(video, 0, 0, W, H);
        ctx.globalAlpha = 1;
      }
      ctx.strokeStyle = 'rgba(255,220,180,0.07)';
      ctx.lineWidth = dpr;
      ctx.beginPath();
      ctx.moveTo(W / 2, 0);
      ctx.lineTo(W / 2, H);
      ctx.moveTo(0, H / 2);
      ctx.lineTo(W, H / 2);
      ctx.stroke();

      // the mirror: what every LED is doing right now
      const n = S.current.pos.length;
      const R = Math.min(W, H) * 0.05 * v.glowSize;
      if (v.live) {
        const sprite = glow();
        ctx.globalCompositeOperation = 'lighter';
        for (let i = 0; i < n; i++) {
          const b = S.current.bright[i] / 255;
          if (b < 0.008) continue;
          const [x, y] = toPx(S.current.pos[i].x, S.current.pos[i].y);
          const r = R * (0.5 + 0.7 * Math.sqrt(b));
          ctx.globalAlpha = Math.min(1, 0.15 + b);
          ctx.drawImage(sprite, x - r, y - r, 2 * r, 2 * r);
        }
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
      }

      if (v.markers) {
        for (let i = 0; i < n; i++) {
          const p = S.current.pos[i];
          const [x, y] = toPx(p.x, p.y);
          if (p.placed) {
            ctx.fillStyle = 'rgba(255,214,170,0.6)';
            ctx.beginPath();
            ctx.arc(x, y, 1.8 * dpr, 0, 7);
            ctx.fill();
          } else {
            ctx.strokeStyle = 'rgba(255,214,170,0.22)';
            ctx.lineWidth = dpr;
            ctx.strokeRect(x - 2.5 * dpr, y - 2.5 * dpr, 5 * dpr, 5 * dpr);
          }
        }
      }

      ctx.font = `${12 * dpr}px system-ui, sans-serif`;
      ctx.textBaseline = 'middle';
      const label = (txt, x, y, color) => {
        ctx.fillStyle = 'rgba(0,0,0,0.6)';
        const w = ctx.measureText(txt).width;
        const lx = clamp(x + 10 * dpr, 2, W - w - 10 * dpr);
        ctx.fillRect(lx - 4 * dpr, y - 9 * dpr, w + 8 * dpr, 18 * dpr);
        ctx.fillStyle = color;
        ctx.fillText(txt, lx, y);
      };

      if (v.tool === 'led' && S.current.pos[v.curLed]) {
        const p = S.current.pos[v.curLed];
        const [x, y] = toPx(p.x, p.y);
        const pulse = 0.5 + 0.5 * Math.sin(now / 180);
        ctx.strokeStyle = `rgba(255,190,110,${0.4 + 0.5 * pulse})`;
        ctx.lineWidth = 2 * dpr;
        ctx.setLineDash(p.placed ? [] : [4 * dpr, 4 * dpr]);
        ctx.beginPath();
        ctx.arc(x, y, (9 + 3 * pulse) * dpr, 0, 7);
        ctx.stroke();
        ctx.setLineDash([]);
        label(`LED ${v.curLed}${p.placed ? '' : ' · not placed yet'}`, x, y, '#ffd9a8');
      }

      S.current.detections = S.current.detections.filter((d) => now - d.t < 1800);
      for (const d of S.current.detections) {
        const [x, y] = toPx(d.x, d.y);
        ctx.strokeStyle = `rgba(52,211,153,${1 - (now - d.t) / 1800})`;
        ctx.lineWidth = 1.5 * dpr;
        ctx.beginPath();
        ctx.moveTo(x - 12 * dpr, y);
        ctx.lineTo(x + 12 * dpr, y);
        ctx.moveTo(x, y - 12 * dpr);
        ctx.lineTo(x, y + 12 * dpr);
        ctx.stroke();
      }

      S.current.sensors.forEach((q, j) => {
        if (!q.used) return;
        const [x, y] = toPx(q.x, q.y);
        const age = q.flash ? now - q.flash : 1e9;
        if (age < 900) {
          ctx.strokeStyle = `rgba(143,211,255,${1 - age / 900})`;
          ctx.lineWidth = 2 * dpr;
          ctx.beginPath();
          ctx.arc(x, y, (12 + age / 25) * dpr, 0, 7);
          ctx.stroke();
        }
        ctx.strokeStyle = v.tool === 'sensor' && v.curSensor === j ? '#ffd9a8' : SENSOR;
        ctx.lineWidth = 2 * dpr;
        ctx.fillStyle = q.down ? 'rgba(143,211,255,0.55)' : 'rgba(143,211,255,0.12)';
        ctx.beginPath();
        ctx.arc(x, y, 11 * dpr, 0, 7);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#dff3ff';
        ctx.textAlign = 'center';
        ctx.fillText(`S${j}`, x, y);
        ctx.textAlign = 'left';
      });

      S.current.touches = S.current.touches.filter((t) => now - t.t < 700);
      for (const t of S.current.touches) {
        const [x, y] = toPx(t.x, t.y);
        ctx.strokeStyle = `rgba(255,217,168,${0.6 * (1 - (now - t.t) / 700)})`;
        ctx.lineWidth = 1.5 * dpr;
        ctx.beginPath();
        ctx.arc(x, y, (6 + (now - t.t) / 14) * dpr, 0, 7);
        ctx.stroke();
      }

      if (S.current.hover >= 0 && S.current.pos[S.current.hover] && !(v.tool === 'led' && S.current.hover === v.curLed)) {
        const p = S.current.pos[S.current.hover];
        const [x, y] = toPx(p.x, p.y);
        label(`${ledName(S.current.hover)} · ${Math.round(S.current.bright[S.current.hover] / 2.55)}%`, x, y, '#e5e7eb');
      }
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);

  const fromEvent = (e) => {
    const r = canvasRef.current.getBoundingClientRect();
    const u = (e.clientX - r.left) / r.width;
    const v = (e.clientY - r.top) / r.height;
    return [clamp(u * 2 - 1, -1, 1), clamp(1 - v * 2, -1, 1)];
  };
  const nearest = (list, e, maxCss) => {
    const r = canvasRef.current.getBoundingClientRect();
    const ex = e.clientX - r.left;
    const ey = e.clientY - r.top;
    let best = -1;
    let bd = maxCss * maxCss;
    list.forEach((p, i) => {
      if (!p) return;
      const x = ((p.x + 1) / 2) * r.width;
      const y = ((1 - p.y) / 2) * r.height;
      const d = (x - ex) ** 2 + (y - ey) ** 2;
      if (d < bd) {
        bd = d;
        best = i;
      }
    });
    return best;
  };

  // ── tools ──────────────────────────────────────────────────────────────
  const setTool = async (t) => {
    const prev = toolRef.current;
    let next = t;
    if (next === 'sensor' && curSensorRef.current < 0) {
      const j = S.current.sensors.findIndex((q) => !q.used);
      if (j < 0) {
        alert('All 16 sensors are in use.');
        next = prev;
      } else setCurSensor(j);
    }
    setToolState(next);
    if (prev === 'led' && next !== 'led') await send('calib off');
    if (next === 'led' && prev !== 'led') await send(`calib ${curLedRef.current}`);
  };

  const selectLed = (i, light = true) => {
    const n = S.current.pos.length;
    if (!n) return;
    const k = clamp(i | 0, 0, n - 1);
    setCurLed(k);
    if (light && toolRef.current === 'led') send(`calib ${k}`);
  };

  const placeLed = async (i, x, y) => {
    S.current.pos[i] = { x, y, placed: true };
    S.current.touches.push({ x, y, t: performance.now() });
    bump();
    const r = await send(`pos ${i} ${f4(x)} ${f4(y)}`);
    if (!r.ok) log(`LED ${i}: ${r.timeout ? 'no answer' : r.reply}`, 'bad');
    if (autoAdv && i + 1 < S.current.pos.length) selectLed(i + 1);
  };

  const clearLed = async (i) => {
    S.current.pos[i] = { ...S.current.pos[i], placed: false };
    bump();
    await send(`pos ${i} clear`);
  };

  const sendSensor = (j) => {
    const q = S.current.sensors[j];
    send(`sensor ${j} ${f4(q.x)} ${f4(q.y)} ${q.pin} ${q.activeLow ? 'low' : 'high'}`).then((r) => {
      if (!r.ok) log(`sensor S${j}: ${r.timeout ? 'no answer' : r.reply.trim()}`, 'bad');
    });
  };

  const placeSensor = (j, x, y) => {
    Object.assign(S.current.sensors[j], { used: true, x, y });
    sendSensor(j);
    bump();
  };

  const removeSensor = async (j) => {
    S.current.sensors[j].used = false;
    if (curSensor === j) setCurSensor(-1);
    bump();
    await send(`sensor ${j} clear`);
  };

  const touch = (x, y) => {
    S.current.touches.push({ x, y, t: performance.now() });
    fire(`touch ${f4(x)} ${f4(y)}`);
  };

  const onPointerDown = (e) => {
    if (!online) return;
    const [x, y] = fromEvent(e);
    if (tool === 'touch') {
      const j = nearest(S.current.sensors.map((q) => (q.used ? q : null)), e, 16);
      e.currentTarget.setPointerCapture(e.pointerId);
      if (j >= 0) {
        S.current.held = j;
        send(`hold ${j} 1`);
        return;
      }
      S.current.painting = true;
      S.current.lastPaint = performance.now();
      touch(x, y);
    } else if (tool === 'led') {
      placeLed(curLed, x, y);
    } else if (tool === 'sensor' && curSensor >= 0) {
      placeSensor(curSensor, x, y);
    }
  };
  const onPointerMove = (e) => {
    if (S.current.painting) {
      const now = performance.now();
      if (now - S.current.lastPaint > 140) {
        S.current.lastPaint = now;
        const [x, y] = fromEvent(e);
        touch(x, y);
      }
    }
    S.current.hover = nearest(S.current.pos, e, 10);
  };
  const release = () => {
    if (S.current.held >= 0) {
      send(`hold ${S.current.held} 0`);
      S.current.held = -1;
    }
    S.current.painting = false;
  };

  // keys while placing: ← → choose, Del clears, Esc done
  useEffect(() => {
    const onKey = (e) => {
      if (e.target.matches('input, select, textarea')) return;
      if (tool === 'led') {
        if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
          selectLed(curLed + 1);
          e.preventDefault();
        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
          selectLed(curLed - 1);
          e.preventDefault();
        } else if (e.key === 'Delete' || e.key === 'Backspace') {
          clearLed(curLed);
          e.preventDefault();
        } else if (e.key === 'Escape') setTool('touch');
      } else if (tool === 'sensor' && e.key === 'Escape') setTool('touch');
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  // ── look parameters ────────────────────────────────────────────────────
  // While dragging: the newest value goes out every 120 ms so you see it on
  // the LEDs. On release the final value is sent and waited for.
  const dragParam = (name, value) => {
    dragging.current = name;
    setDrafts((d) => ({ ...d, [name]: value }));
    if (name === 'aspect' && !S.current.camOn) {
      S.current.aspect = value;
      fitRef.current();
    }
    if (liveTimers.current[name]) return;
    liveTimers.current[name] = setTimeout(() => {
      liveTimers.current[name] = null;
      const v = draftRef.current[name];
      if (typeof v === 'number') fire(`set ${name} ${+v.toFixed(5)}`);
    }, 120);
  };
  const commitParam = (name) => {
    dragging.current = null;
    const v = draftRef.current[name];
    if (typeof v === 'number') send(`set ${name} ${+v.toFixed(5)}`);
  };

  // ── camera ─────────────────────────────────────────────────────────────
  const listCams = async () => {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    setCams(devs.map((d, k) => ({ id: d.deviceId, label: d.label || `camera ${k + 1}` })));
  };
  useEffect(() => {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    navigator.mediaDevices.enumerateDevices().then((devs) =>
      setCams(devs.filter((d) => d.kind === 'videoinput').map((d, k) => ({ id: d.deviceId, label: d.label || `camera ${k + 1}` })))
    );
  }, []);

  const lockExposure = async (on) => {
    const tr = S.current.stream && S.current.stream.getVideoTracks()[0];
    if (!tr || !tr.getCapabilities) return;
    const c = tr.getCapabilities();
    const adv = {};
    for (const k of ['exposureMode', 'whiteBalanceMode', 'focusMode']) {
      if (!c[k]) continue;
      if (on && c[k].includes('manual')) adv[k] = 'manual';
      else if (!on && c[k].includes('continuous')) adv[k] = 'continuous';
    }
    if (!Object.keys(adv).length) {
      if (on) log('this camera does not let the page lock exposure; dim the room instead', 'info');
      return;
    }
    try {
      await tr.applyConstraints({ advanced: [adv] });
      log(on ? 'exposure locked' : 'exposure automatic', 'info');
    } catch (e) {
      log(`exposure: ${e.message}`, 'bad');
    }
  };

  const stopCam = () => {
    if (S.current.stream) S.current.stream.getTracks().forEach((t) => t.stop());
    S.current.stream = null;
    S.current.camOn = false;
    if (videoRef.current) videoRef.current.srcObject = null;
    setCamOn(false);
  };

  const startCam = async (id = camId) => {
    stopCam();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      log('no camera access here: the page must be opened over https or on localhost', 'bad');
      return false;
    }
    const want = { width: { ideal: 1280 }, height: { ideal: 720 } };
    if (id) want.deviceId = { exact: id };
    try {
      S.current.stream = await navigator.mediaDevices.getUserMedia({ video: want, audio: false });
    } catch (e) {
      log(`camera: ${e.message}`, 'bad');
      return false;
    }
    const video = videoRef.current;
    video.srcObject = S.current.stream;
    await video.play().catch(() => {});
    if (!video.videoWidth) await new Promise((r) => video.addEventListener('loadedmetadata', r, { once: true }));
    S.current.camOn = true;
    setCamOn(true);
    await listCams();
    const set = S.current.stream.getVideoTracks()[0].getSettings();
    log(`camera ${video.videoWidth}×${video.videoHeight}${set.frameRate ? ` @ ${Math.round(set.frameRate)} fps` : ''}`, 'info');
    const a = video.videoWidth / video.videoHeight;
    if (a > 0.2 && a < 5) {
      S.current.aspect = a;
      fitRef.current();
      if (aspect && Math.abs(aspect.value - a) > 0.005) {
        send(`set aspect ${a.toFixed(4)}`);
        log(`ripples now round for a ${a.toFixed(2)}:1 camera`, 'info');
      }
    }
    if (lockExp) lockExposure(true);
    return true;
  };

  // ── auto calibration ───────────────────────────────────────────────────
  const autoScan = async () => {
    if (S.current.scanning) {
      S.current.stopScan = true;
      return;
    }
    if (!online) {
      alert('The device is offline.');
      return;
    }
    if (!S.current.camOn && !(await startCam())) return;
    const n = S.current.pos.length;
    const from = clamp(cal.from | 0, 0, n - 1);
    const to = clamp(calTo, from, n - 1);
    const settle = clamp(cal.settle | 0, 1, 30);
    const minDiff = clamp(+cal.thresh, 5, 200);
    const list = [];
    for (let i = from; i <= to; i++) if (!cal.only || !S.current.pos[i].placed) list.push(i);
    if (!list.length) {
      log('nothing to scan in that range', 'info');
      return;
    }
    if (toolRef.current !== 'touch') await setTool('touch');
    const video = videoRef.current;
    if (!grabber.current) grabber.current = makeGrabber();
    S.current.scanning = true;
    S.current.stopScan = false;
    const miss = [];
    setMissed([]);
    setScan({ done: 0, total: list.length });
    let found = 0;
    let dark = null;
    let sinceDark = 99;
    const t0 = performance.now();
    try {
      for (let k = 0; k < list.length; k++) {
        if (S.current.stopScan || !S.current.camOn) break;
        const i = list[k];
        if (cal.fresh || sinceDark >= 8) {
          await send('calib -1');
          await frames(video, settle);
          dark = grabber.current(video);
          sinceDark = 0;
        }
        const r = await send(`calib ${i}`);
        if (!r.ok) {
          miss.push(i);
          continue;
        }
        await frames(video, settle);
        const lit = grabber.current(video);
        sinceDark++;
        const d = detect(lit, dark, minDiff);
        if (d) {
          S.current.pos[i] = { x: d.x, y: d.y, placed: true };
          S.current.detections.push({ x: d.x, y: d.y, t: performance.now() });
          await send(`pos ${i} ${f4(d.x)} ${f4(d.y)}`);
          found++;
        } else {
          miss.push(i);
        }
        setScan({ done: k + 1, total: list.length });
        const left = (((performance.now() - t0) / (k + 1)) * (list.length - k - 1)) / 1000;
        setCalText(`LED ${i} · found ${found} · missed ${miss.length} · ~${Math.ceil(left)} s left`);
      }
    } finally {
      await send('calib off');
      const stopped = S.current.stopScan;
      S.current.scanning = false;
      setScan(null);
      setMissed(miss);
      setCalText(`${stopped ? 'stopped' : 'done'} · found ${found} · missed ${miss.length}`);
      bump();
      if (found) {
        await save(true);
        log(`calibration: ${found} LEDs placed and saved`, 'ok');
      }
    }
  };

  // ── boards ─────────────────────────────────────────────────────────────
  const setModules = async () => {
    const n = clamp(Math.round(+(modulesDraft ?? modules) || 1), 1, 16);
    const r = await send(`modules ${n}`);
    setModulesDraft(null);
    if (r.ok) log(`${n} board${n > 1 ? 's' : ''} → ${n * 16} LEDs`, 'ok');
  };
  const scanBus = async () => {
    const r = await send('scan', 4000);
    const line = r.reply.split('\n').find((l) => l.startsWith('SCAN'));
    if (!line) {
      log(r.timeout ? 'scan: no answer' : `scan: ${r.reply}`, 'bad');
      return;
    }
    const found = line.split(' ').slice(1).filter(Boolean);
    log(
      found.length ? `on the bus: ${found.map((a) => `0x${a}`).join(' ')}` : 'nothing answers on the bus. Check SDA/SCL, 3.3V on VCC, GND.',
      found.length ? 'ok' : 'bad'
    );
  };

  // ── layout file ────────────────────────────────────────────────────────
  const exportLayout = () => {
    const data = {
      kind: 'doce-canciones-leds-layout',
      version: 1,
      saved: new Date().toISOString(),
      modules,
      aspect: S.current.aspect,
      leds: S.current.pos.map((p, i) => (p.placed ? [i, +f4(p.x), +f4(p.y)] : null)).filter(Boolean),
      sensors: S.current.sensors
        .map((q, i) => (q.used ? { i, x: +f4(q.x), y: +f4(q.y), pin: q.pin, activeLow: q.activeLow } : null))
        .filter(Boolean),
      params: Object.fromEntries(params.map((p) => [p.name, p.value])),
    };
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' }));
    a.download = `leds-layout-${modules}boards.json`;
    document.body.append(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 1000);
  };

  const importLayout = async (file) => {
    if (!file) return;
    let data;
    try {
      data = JSON.parse(await file.text());
    } catch {
      alert('That is not a JSON file.');
      return;
    }
    if (data.kind !== 'doce-canciones-leds-layout') {
      alert('That is not a leds layout file.');
      return;
    }
    if (!window.confirm(`Replace the device layout with ${data.leds.length} LEDs and ${data.sensors.length} sensors from ${file.name}?`)) return;
    const lines = [`modules ${clamp(data.modules | 0, 1, 16)}`, 'posclear'];
    for (const [i, x, y] of data.leds) lines.push(`pos ${i} ${x} ${y}`);
    for (let j = 0; j < 16; j++) lines.push(`sensor ${j} clear`);
    for (const q of data.sensors) lines.push(`sensor ${q.i} ${q.x} ${q.y} ${q.pin} ${q.activeLow ? 'low' : 'high'}`);
    for (const [k, v] of Object.entries(data.params || {})) lines.push(`set ${k} ${v}`);
    S.current.scanning = true;
    try {
      for (let k = 0; k < lines.length; k += 40) {
        const r = await send(lines.slice(k, k + 40), 6000);
        if (!r.ok) log(`import: ${r.timeout ? 'no answer' : r.reply.trim()}`, 'bad');
      }
    } finally {
      S.current.scanning = false;
    }
    await save(true);
    log(`imported ${file.name}`, 'ok');
  };

  // ── console ────────────────────────────────────────────────────────────
  const runConsole = async () => {
    const cmd = cmdText.trim();
    if (!cmd) return;
    setCmdText('');
    log(`› ${cmd}`, 'tx');
    const r = await send(cmd, 6000);
    if (r.timeout) {
      log('no answer', 'bad');
      return;
    }
    for (const l of r.reply.split('\n')) if (l) log(l, l.startsWith('ERR') ? 'bad' : 'dev');
    if (r.ok) log('OK', 'ok');
  };

  // ── render ─────────────────────────────────────────────────────────────
  // Board states are only trusted from telemetry sent while the device is up:
  // offline they go blank, and on reconnect the old telemetry is ignored until
  // the first fresh one lands, so no ghost greens/reds from the last session.
  const boardsKnown = online && !!node.telemetry && node.telemetry !== staleTel;
  const onlineMask = boardsKnown ? (tel.online || 0) : 0;
  let up = 0;
  for (let m = 0; m < modules; m++) up += (onlineMask >> m) & 1;
  const placedCount = posList.filter((p) => p.placed).length;
  const usedSensors = sensorList.map((q) => ({ ...q, down: !!((down >> q.j) & 1) }));
  const cur = posList[Math.min(curLed, lastLed)];
  const secure = typeof window !== 'undefined' && window.isSecureContext;
  const LOG_COLORS = { tx: '#93c5fd', ok: '#34d399', bad: '#f87171', info: '#c4b5fd', dev: '#9ca3af' };

  let hint = '';
  if (tool === 'led') hint = `Click where ${ledName(curLed)} is lit · ← → choose · Del clears · Esc done`;
  else if (tool === 'sensor') hint = `Click where sensor S${curSensor} is · Esc when done`;
  else if (online) hint = 'Click for a ripple · drag to paint · press and hold a sensor';

  const paramRow = (p) => (
    <div key={p.name} title={HELP[p.name] || ''}
      style={{ display: 'grid', gridTemplateColumns: '72px minmax(0, 1fr) 48px', alignItems: 'center', gap: 10, margin: '4px 0' }}>
      <span style={{ textAlign: 'left' }}>{p.name}</span>
      <input type="range" style={{ width: '100%', minWidth: 0 }} min={p.min} max={p.max} step={stepFor(p)} value={p.value}
        onChange={(e) => dragParam(p.name, Number(e.target.value))}
        onMouseUp={() => commitParam(p.name)} onTouchEnd={() => commitParam(p.name)} onKeyUp={() => commitParam(p.name)} />
      <span style={{ fontVariantNumeric: 'tabular-nums', textAlign: 'right', opacity: 0.75 }}>{fmt(p.value)}</span>
    </div>
  );
  const grouped = new Set(GROUPS.flatMap(([, names]) => names));
  const otherParams = params.filter((p) => !grouped.has(p.name));

  return (
    <div className="app device-page leds-page">
      <Link className="back-link" to="/devices">&larr; Back to devices</Link>

      <header className="header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <h2 style={{ margin: 0 }}>LEDs <span className="device-id">{node.device_id}</span></h2>
          <div className={`status-badge ${online ? 'connected' : 'disconnected'}`}>{online ? 'Online' : 'Offline'}</div>
        </div>
        <div className="meta-row" style={{ gap: 16, margin: 0, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          <span>Zone: <b>{node.zone || '-'}</b></span>
          <span>FW: <b>{node.fw || '-'}</b></span>
          <span>WiFi: <b>{tel.ip && tel.ip !== '-' ? tel.ip : '-'}</b>{typeof tel.wifi_rssi === 'number' ? ` (${tel.wifi_rssi} dBm)` : ''}</span>
          <span>Boards: <b>{boardsKnown ? up : "—"}/{modules}</b></span>
          <span>Mode: <b>{tel.mode || '-'}</b></span>
          <span title="chip die temperature (reads hotter than the case)">
            Chip: <b style={{ color: tel.temp >= 70 ? '#f87171' : tel.temp >= 60 ? '#fbbf24' : undefined }}>
              {typeof tel.temp === 'number' ? `${tel.temp.toFixed(0)} °C` : '-'}
            </b>
          </span>
        </div>
      </header>

      {error && <div className="error-banner">{error}</div>}

      <div className="leds-layout">
        <section className="leds-stage">
            <div style={ROW}>
              {TOOLS.map(([t, label, title]) => (
                <button key={t} className={`jog-btn${tool === t ? ' active' : ''}`} style={SM} title={title}
                  disabled={!online} onClick={() => setTool(t)}>{label}</button>
              ))}
              <span style={{ flex: 1 }} />
              <label className="dim"><input type="checkbox" checked={markers} onChange={(e) => setMarkers(e.target.checked)} /> markers</label>
              <label className="dim" title="size of the glow in the mirror">
                glow <input type="range" min={0.4} max={2.5} step={0.05} value={glowSize}
                  onChange={(e) => setGlowSize(Number(e.target.value))} style={{ width: 80, verticalAlign: 'middle' }} />
              </label>
            </div>
            <div ref={stageRef} style={{ position: 'relative', display: 'flex', justifyContent: 'center' }}>
              <canvas ref={canvasRef}
                style={{ display: 'block', boxSizing: 'border-box', maxWidth: '100%', borderRadius: 6, border: '1px solid #374151', touchAction: 'none', cursor: online ? 'crosshair' : 'default' }}
                onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={release} onPointerCancel={release}
                onPointerLeave={() => { S.current.hover = -1; }} />
              {!online && !camOn && (
                <div className="dim" style={{ position: 'absolute', top: '45%', left: 0, right: 0, textAlign: 'center', pointerEvents: 'none' }}>
                  The device is offline. Its LEDs show here when it's back.
                </div>
              )}
            </div>
            <p className="dim" style={{ minHeight: '1.4em', margin: '6px 0' }}>{hint}</p>
            <p className="dim" style={{ fontVariantNumeric: 'tabular-nums', margin: 0 }}>
              {tel.mode
                ? `${tel.fps} fps · power ${(100 * (tel.duty || 0)).toFixed(0)}% of max · ripples ${tel.ripples} · stirred ${(100 * (tel.excite || 0)).toFixed(0)}% · placed ${placedCount}/${nLeds}`
                : '—'}
            </p>
        </section>

        <aside className="leds-side">
          <details className="leds-panel" open>
            <summary>Boards {devDirty && <span className="tag" style={{ color: '#fbbf24' }}>unsaved</span>}<span className="tag">{boardsKnown ? up : "—"}/{modules} answering</span></summary>
              <div style={ROW}>
                <label htmlFor="leds-modules">Boards</label>
                <input id="leds-modules" type="number" min={1} max={16} value={modulesDraft ?? modules} style={NUM}
                  onChange={(e) => setModulesDraft(e.target.value)} />
                <button className="jog-btn" style={SM} disabled={!online} onClick={setModules}>Set</button>
                <span style={{ flex: 1 }} />
                <select value={config.i2c || 300000} title="I2C clock" disabled={!online} onChange={(e) => send(`i2c ${e.target.value}`)}>
                  <option value={100000}>100 kHz</option>
                  <option value={200000}>200 kHz</option>
                  <option value={300000}>300 kHz</option>
                  <option value={400000}>400 kHz</option>
                  <option value={800000}>800 kHz</option>
                  <option value={1000000}>1 MHz</option>
                </select>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(8, 1fr)', gap: 6, margin: '8px 0' }}>
                {Array.from({ length: 16 }, (_, m) => {
                  const used = m < modules;
                  const ok = used && (onlineMask >> m) & 1;
                  const lit = used && boardsKnown;
                  return (
                    <button key={m} className="jog-btn" disabled={!used || !online}
                      title={used ? `board ${m} · 0x${(0x40 + m).toString(16)} · click to blink` : 'not in use'}
                      style={{ ...SM, opacity: used ? 1 : 0.35, borderColor: lit ? (ok ? '#10b981' : '#dc2626') : undefined, color: lit ? (ok ? '#34d399' : '#f87171') : undefined }}
                      onClick={() => send(`ident ${m}`)}>{m}</button>
                  );
                })}
              </div>
              <p className="dim">Click a board to make it blink. Green answers, red doesn't. Address = 0x40 + number.</p>
              <div style={ROW}>
                <button className="jog-btn" style={SM} disabled={!online} onClick={scanBus}>Scan bus</button>
                <button className="jog-btn" style={SM} disabled={!online} onClick={() => save(false)}>Save on device</button>
                <label className="dim" title="save on the device a few seconds after any change">
                  <input type="checkbox" checked={autosave} onChange={(e) => setAutosave(e.target.checked)} /> auto-save
                </label>
                <span style={{ flex: 1 }} />
                <button className="jog-btn" style={SM} disabled={!online} onClick={() => send('load', 4000)}>Reload from flash</button>
                <button className="jog-btn halt-btn" style={SM} disabled={!online}
                  onClick={() => window.confirm('Forget every LED position, sensor and look setting on the device?') && send('factory', 4000)}>
                  Factory reset
                </button>
              </div>
          </details>
          <details className="leds-panel" open>
            <summary>Mode</summary>
              <div style={ROW}>
                {MODES.map(([m, label, title]) => (
                  <button key={m} className={`jog-btn${tel.mode === m ? ' active' : ''}`} style={SM} title={title} disabled={!online}
                    onClick={() => send(`mode ${m}`)}>{label}</button>
                ))}
                {tel.mode === 'calib' && <span className="dim">calibrating: one LED at a time</span>}
              </div>
          </details>
          <details className="leds-panel">
            <summary>Look</summary>
              {!params.length && <p className="dim">The device hasn't reported its parameters yet.</p>}
              {GROUPS.map(([title, names]) => {
                const ps = names.map((n) => params.find((p) => p.name === n)).filter(Boolean);
                if (!ps.length) return null;
                return (
                  <div key={title} style={{ marginBottom: 10 }}>
                    <div className="dim" style={{ textAlign: 'left', fontSize: 12, textTransform: 'uppercase', letterSpacing: '.06em' }}>{title}</div>
                    {ps.map(paramRow)}
                  </div>
                );
              })}
              {otherParams.length > 0 && (
                <div>
                  <div className="dim" style={{ textAlign: 'left', fontSize: 12, textTransform: 'uppercase', letterSpacing: '.06em' }}>Other</div>
                  {otherParams.map(paramRow)}
                </div>
              )}
              {params.length > 0 && <p className="dim">Hover a name for what it does. Changes show on the LEDs while you drag.</p>}
          </details>
          <details className="leds-panel" open>
            <summary>Camera</summary>
              {!secure && (
                <p className="dim" style={{ color: '#fbbf24' }}>
                  The browser only gives this page the camera over https or on localhost. Open the dashboard on the NUC itself
                  (localhost), or allow this address in chrome://flags/#unsafely-treat-insecure-origin-as-secure.
                </p>
              )}
              <div style={ROW}>
                <select value={camId} style={{ flex: 1, minWidth: 0 }}
                  onChange={(e) => { setCamId(e.target.value); if (camOn) startCam(e.target.value); }}>
                  <option value="">default camera</option>
                  {cams.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
                </select>
                <button className={`jog-btn${camOn ? ' active' : ''}`} style={SM} onClick={() => (camOn ? stopCam() : startCam())}>
                  {camOn ? 'Stop' : 'Start'}
                </button>
              </div>
              <div style={ROW}>
                <label className="dim"><input type="checkbox" checked={showCam} onChange={(e) => setShowCam(e.target.checked)} /> show</label>
                <span className="dim">dim</span>
                <input type="range" min={0.05} max={1} step={0.05} value={camDim} onChange={(e) => setCamDim(Number(e.target.value))} style={{ width: 90 }} />
                <label className="dim" title="best effort: not every camera lets the browser lock exposure">
                  <input type="checkbox" checked={lockExp} onChange={(e) => { setLockExp(e.target.checked); lockExposure(e.target.checked); }} /> lock exposure
                </label>
              </div>
          </details>
          <details className="leds-panel" open>
            <summary>Calibrate <span className="tag" style={{ color: placedCount < nLeds ? '#fbbf24' : undefined }}>{placedCount} / {nLeds} placed</span></summary>
              <p className="dim">Point the camera at the LEDs, darken the room, keep the camera still. Each LED lights alone and the camera finds it.</p>
              <div style={ROW}>
                <span>LEDs</span>
                <input type="number" min={0} max={Math.max(0, nLeds - 1)} value={cal.from} style={NUM}
                  onChange={(e) => setCal({ ...cal, from: +e.target.value })} />
                <span>to</span>
                <input type="number" min={0} max={Math.max(0, nLeds - 1)} value={calTo} style={NUM}
                  onChange={(e) => setCal({ ...cal, to: +e.target.value })} />
                <label className="dim"><input type="checkbox" checked={cal.only} onChange={(e) => setCal({ ...cal, only: e.target.checked })} /> only unplaced</label>
              </div>
              <div style={ROW}>
                <span title="camera frames to wait after each LED changes">settle</span>
                <input type="number" min={1} max={30} value={cal.settle} style={NUM} onChange={(e) => setCal({ ...cal, settle: +e.target.value })} />
                <span title="how much brighter (0-255) a spot must get to count">threshold</span>
                <input type="number" min={5} max={200} value={cal.thresh} style={NUM} onChange={(e) => setCal({ ...cal, thresh: +e.target.value })} />
                <label className="dim" title="new dark frame before every LED: slower, survives changing light">
                  <input type="checkbox" checked={cal.fresh} onChange={(e) => setCal({ ...cal, fresh: e.target.checked })} /> careful
                </label>
              </div>
              <div style={ROW}>
                <button className={`jog-btn${scan ? ' active' : ''}`} style={SM} disabled={!online || !nLeds} onClick={autoScan}>{scan ? 'Stop' : 'Auto-scan'}</button>
                <span className="dim">{calText}</span>
              </div>
              {scan && <progress value={scan.done} max={scan.total} style={{ width: '100%' }} />}
              {missed.length > 0 && (
                <div>
                  <p className="dim">Not seen. Click one to place it by hand:</p>
                  <div style={{ ...ROW, gap: 4 }}>
                    {missed.map((i) => (
                      <button key={i} className="jog-btn" style={{ ...SM, padding: '3px 7px' }} title={ledName(i)}
                        onClick={async () => { await setTool('led'); selectLed(i); }}>{i}</button>
                    ))}
                  </div>
                </div>
              )}

              <h4 style={{ margin: '14px 0 4px', fontSize: 13 }}>By hand</h4>
              <div style={ROW}>
                <button className="jog-btn" style={SM} title="previous LED (←)" onClick={() => selectLed(curLed - 1)}>‹</button>
                <span>LED</span>
                <input type="number" min={0} max={Math.max(0, nLeds - 1)} value={curLed} style={NUM} onChange={(e) => selectLed(+e.target.value)} />
                <button className="jog-btn" style={SM} title="next LED (→)" onClick={() => selectLed(curLed + 1)}>›</button>
                <span className="dim">{cur && cur.placed ? `at ${cur.x.toFixed(2)}, ${cur.y.toFixed(2)}` : 'not placed'}</span>
              </div>
              <div style={ROW}>
                <button className={`jog-btn${tool === 'led' ? ' active' : ''}`} style={SM} disabled={!online}
                  onClick={() => setTool(tool === 'led' ? 'touch' : 'led')}>{tool === 'led' ? 'Done placing' : 'Place LEDs'}</button>
                <label className="dim"><input type="checkbox" checked={autoAdv} onChange={(e) => setAutoAdv(e.target.checked)} /> next after click</label>
                <button className="jog-btn" style={SM} disabled={!online} title="forget this LED's position (Del)" onClick={() => clearLed(curLed)}>Clear this</button>
                <button className="jog-btn halt-btn" style={SM} disabled={!online}
                  onClick={() => window.confirm('Forget every LED position?') && send('posclear')}>Clear all</button>
              </div>
              <p className="dim">In Place LEDs, only the chosen LED is on. Click where it is. Keys: ← → choose, Del clear, Esc done.</p>
          </details>
          <details className="leds-panel" open>
            <summary>Sensors <span className="tag">{usedSensors.length}</span></summary>
              {!usedSensors.length && <p className="dim">No sensors yet.</p>}
              {usedSensors.map((q) => (
                <div key={q.j} style={{ ...ROW, padding: '4px 6px', borderRadius: 6, background: q.down ? 'rgba(143,211,255,0.15)' : 'transparent' }}>
                  <b style={{ color: SENSOR, width: 30, textAlign: 'left' }}>S{q.j}</b>
                  <span className="dim" style={{ fontFamily: 'var(--mono)', width: 90 }}>{q.x.toFixed(2)}, {q.y.toFixed(2)}</span>
                  <label className="dim">pin <input type="number" min={-1} max={48} defaultValue={q.pin} key={`pin-${q.j}-${q.pin}`} style={{ width: 54 }}
                    onBlur={(e) => { const v = Math.round(+e.target.value); if (v !== q.pin) { S.current.sensors[q.j].pin = v; sendSensor(q.j); } }} /></label>
                  <label className="dim"><input type="checkbox" checked={q.activeLow}
                    onChange={(e) => { S.current.sensors[q.j].activeLow = e.target.checked; sendSensor(q.j); bump(); }} /> active low</label>
                  <span style={{ flex: 1 }} />
                  <button className="jog-btn" style={SM} title="one ripple from here" disabled={!online} onClick={() => send(`trig ${q.j}`)}>Fire</button>
                  <button className="jog-btn" style={SM} title="click a new spot for it" disabled={!online}
                    onClick={() => { setCurSensor(q.j); setTool('sensor'); }}>Move</button>
                  <button className="jog-btn halt-btn" style={SM} title="remove" disabled={!online} onClick={() => removeSensor(q.j)}>×</button>
                </div>
              ))}
              <div style={ROW}>
                <button className="jog-btn" style={SM} disabled={!online} onClick={() => {
                  const j = S.current.sensors.findIndex((q) => !q.used);
                  if (j < 0) { alert('All 16 sensors are in use.'); return; }
                  setCurSensor(j);
                  setTool('sensor');
                }}>Add sensor</button>
                <span className="dim">then click where it is</span>
              </div>
              <p className="dim">pin −1 = virtual (fired from here). Real sensors: a GPIO; active low uses the internal pull-up (switch to GND). Sensors over MQTT come later.</p>
          </details>
          <details className="leds-panel">
            <summary>Layout file</summary>
              <p className="dim">A backup of LED positions, sensors and look, as JSON. Same file as the USB console's.</p>
              <div style={ROW}>
                <button className="jog-btn" style={SM} disabled={!nLeds} onClick={exportLayout}>Export</button>
                <button className="jog-btn" style={SM} disabled={!online} onClick={() => fileRef.current.click()}>Import…</button>
                <input ref={fileRef} type="file" accept=".json,application/json" hidden
                  onChange={(e) => { const f = e.target.files[0]; e.target.value = ''; importLayout(f); }} />
              </div>
          </details>
          <details className="leds-panel">
            <summary>Console</summary>
              <div ref={logRef} style={{ background: '#111827', borderRadius: 6, padding: 8, height: 180, overflowY: 'auto', textAlign: 'left', fontFamily: 'var(--mono)', fontSize: 12 }}>
                {logLines.length === 0 && <div className="dim">Device replies show here. Try help.</div>}
                {logLines.map((l) => <div key={l.k} style={{ color: LOG_COLORS[l.kind] || '#d1d5db', whiteSpace: 'pre-wrap' }}>{l.text}</div>)}
              </div>
              <div style={ROW}>
                <input type="text" value={cmdText} placeholder="command, e.g. help" autoComplete="off" spellCheck={false}
                  style={{ flex: 1, minWidth: 0, fontFamily: 'var(--mono)' }}
                  onChange={(e) => setCmdText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && runConsole()} />
                <button className="jog-btn" style={SM} disabled={!online} onClick={runConsole}>Send</button>
              </div>
          </details>
          <details className="leds-panel">
            <summary>Raw commands</summary>
            <CommandPanel deviceId={node.device_id} capabilities={caps.subscribes || []} onCommand={sendCommand} />
            {meta.host && <p className="dim">host {meta.host} · {meta.chip} · SDA {meta.sda} / SCL {meta.scl}</p>}
          </details>
        </aside>
      </div>

      <video ref={videoRef} playsInline muted
        style={{ position: 'absolute', left: -9999, top: 0, width: 2, height: 2, opacity: 0, pointerEvents: 'none' }} />
    </div>
  );
}
