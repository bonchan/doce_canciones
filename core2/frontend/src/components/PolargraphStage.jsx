import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { reachable, paperBox } from '../lib/polargraph';

// The wall, to scale: motors, cords, gondola, the dead zone, the area that can be drawn on and the
// lines. 1 mm is the same number of pixels both ways, always. See lib/polargraph.js for the coordinates.
//
// `scene` is everything to draw; the simulated gondola is read straight from simRef so the simulation can
// repaint at 60 fps (calling drawRef.current()) without re-rendering the page.

const C = {
  wall: '#0b1220',
  area: '#1b2942',
  dead: 'rgba(127, 29, 29, 0.45)',
  hatch: 'rgba(248, 113, 113, 0.22)',
  edge: '#ef4444',
  clear: 'rgba(248, 113, 113, 0.55)',
  bottom: '#64748b',
  text: '#94a3b8',
  sun: '#fbbf24',
  year: 'rgba(251, 191, 36, 0.16)',
  done: '#34d399',
  home: '#f97316',
  real: '#22d3ee',
  sim: '#c084fc',
  target: '#22c55e',
  endstop: '#facc15',
  paper: 'rgba(241, 245, 249, 0.07)',
  paperEdge: '#cbd5e1',
  dim: '#93c5fd',
};

// What fits in the picture, in mm: both motors, a bit under the bottom, and the paper if it's bigger.
function viewOf(g, paper) {
  const pad = Math.max(60, (g.mr.x - g.ml.x) * 0.05);
  const x = Math.min(g.ml.x, paper ? paper.x0 : Infinity) - pad;
  const y = g.ml.y - pad;
  const right = Math.max(g.mr.x, paper ? paper.x1 : -Infinity) + pad;
  const bottom = Math.max(g.ymax, 50, paper ? paper.y1 : -Infinity) + pad;
  return { x, y, w: right - x, h: bottom - y };
}

function polyline(ctx, pts, from = 0, to = pts.length - 1) {
  ctx.beginPath();
  for (let i = from; i <= to; i++) {
    if (i === from) ctx.moveTo(pts[i][0], pts[i][1]);
    else ctx.lineTo(pts[i][0], pts[i][1]);
  }
  ctx.stroke();
}

// Everything below is drawn in mm (the context is scaled); px(n) is n screen pixels.
function drawWall(ctx, { g, line, showYear }, px) {
  const { ml, mr, cl, cr } = g;
  ctx.save();
  ctx.beginPath();
  ctx.rect(ml.x, g.cl.y, mr.x - ml.x, g.ymax - g.cl.y);
  ctx.clip();

  ctx.fillStyle = C.area;
  ctx.fillRect(g.xmin, g.cl.y, g.xmax - g.xmin, g.ymax - g.cl.y);

  // dead zone: both circles, hatched
  const discs = new Path2D();
  discs.arc(cl.x, cl.y, g.rl, 0, Math.PI * 2);
  discs.closePath();
  discs.moveTo(cr.x + g.rr, cr.y);
  discs.arc(cr.x, cr.y, g.rr, 0, Math.PI * 2);
  ctx.fillStyle = C.wall;
  ctx.fill(discs);
  ctx.fillStyle = C.dead;
  ctx.fill(discs);
  ctx.save();
  ctx.clip(discs);
  ctx.strokeStyle = C.hatch;
  ctx.lineWidth = px(1);
  const h = g.ymax - g.cl.y;
  ctx.beginPath();
  for (let x = ml.x - h; x < mr.x; x += px(12)) {
    ctx.moveTo(x, g.ymax);
    ctx.lineTo(x + h, g.cl.y);
  }
  ctx.stroke();
  ctx.restore();

  // the edges that matter: each circle from home (where they cross) outwards
  const left = Math.atan2(g.y0, g.x0);
  const right = Math.atan2(g.y0, g.x0 - g.De);
  const edges = (extra) => {
    ctx.beginPath();
    ctx.arc(cl.x, cl.y, g.rl + extra, left, Math.PI);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cr.x, cr.y, g.rr + extra, 0, right);
    ctx.stroke();
  };
  ctx.strokeStyle = C.edge;
  ctx.lineWidth = px(2);
  edges(0);
  ctx.setLineDash([px(4), px(4)]);
  ctx.strokeStyle = C.clear;
  ctx.lineWidth = px(1);
  edges(g.clr);
  ctx.restore();

  // sides and bottom
  ctx.strokeStyle = C.bottom;
  ctx.lineWidth = px(1);
  ctx.setLineDash([px(6), px(4)]);
  ctx.beginPath();
  ctx.moveTo(g.xmin, g.cl.y);
  ctx.lineTo(g.xmin, g.ymax);
  ctx.moveTo(g.xmax, g.cl.y);
  ctx.lineTo(g.xmax, g.ymax);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.lineWidth = px(2);
  ctx.beginPath();
  ctx.moveTo(ml.x, g.ymax);
  ctx.lineTo(mr.x, g.ymax);
  ctx.stroke();

  // the solstices, for reference
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  if (showYear) {
    ctx.strokeStyle = C.year;
    ctx.lineWidth = px(2);
    line.year.forEach((pts) => polyline(ctx, pts));
  }

  // home
  ctx.strokeStyle = C.home;
  ctx.lineWidth = px(2);
  ctx.beginPath();
  ctx.arc(0, 0, px(5), 0, Math.PI * 2);
  ctx.stroke();
}

// A measure: a line with a tick at each end and its text in the middle, on a dark patch so it reads over
// anything.
function measure(ctx, x0, y0, x1, y1, text, px) {
  const len = Math.hypot(x1 - x0, y1 - y0);
  if (len < 1e-6) return;
  const nx = (-(y1 - y0) / len) * px(4);
  const ny = ((x1 - x0) / len) * px(4);
  ctx.strokeStyle = C.dim;
  ctx.lineWidth = px(1);
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.moveTo(x0 + nx, y0 + ny);
  ctx.lineTo(x0 - nx, y0 - ny);
  ctx.moveTo(x1 + nx, y1 + ny);
  ctx.lineTo(x1 - nx, y1 - ny);
  ctx.stroke();
  ctx.font = `${px(11)}px sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const w = ctx.measureText(text).width + px(8);
  const h = px(15);
  const x = (x0 + x1) / 2;
  const y = (y0 + y1) / 2;
  ctx.fillStyle = 'rgba(11, 18, 32, 0.85)';
  ctx.fillRect(x - w / 2, y - h / 2, w, h);
  ctx.fillStyle = C.dim;
  ctx.fillText(text, x, y);
}

// The paper, only a reference: its size, how far each side is from the vertical under each motor, and how
// far its top is from the line between the motors.
function drawPaper(ctx, { g, cfg }, px) {
  const p = paperBox(cfg, g);
  if (!p) return;
  const { ml, mr } = g;
  ctx.fillStyle = C.paper;
  ctx.fillRect(p.x0, p.y0, p.x1 - p.x0, p.y1 - p.y0);
  ctx.strokeStyle = C.paperEdge;
  ctx.lineWidth = px(1.5);
  ctx.strokeRect(p.x0, p.y0, p.x1 - p.x0, p.y1 - p.y0);

  // the line between the motors and the verticals under them
  ctx.strokeStyle = C.dim;
  ctx.lineWidth = px(1);
  ctx.setLineDash([px(2), px(4)]);
  ctx.beginPath();
  ctx.moveTo(ml.x, ml.y);
  ctx.lineTo(mr.x, mr.y);
  ctx.moveTo(ml.x, ml.y);
  ctx.lineTo(ml.x, p.y1);
  ctx.moveTo(mr.x, mr.y);
  ctx.lineTo(mr.x, p.y1);
  ctx.stroke();
  ctx.setLineDash([]);

  const mm = (v) => `${Math.round(v)} mm`;
  const mid = (p.y0 + p.y1) / 2;
  const off = px(18);
  measure(ctx, ml.x, mid, p.x0, mid, mm(p.x0 - ml.x), px);
  measure(ctx, p.x1, mid, mr.x, mid, mm(mr.x - p.x1), px);
  measure(ctx, p.x0, p.y0 + off, p.x1, p.y0 + off, mm(p.x1 - p.x0), px);
  measure(ctx, p.x1 - off, p.y0, p.x1 - off, p.y1, mm(p.y1 - p.y0), px);
  measure(ctx, p.x0 + off, ml.y, p.x0 + off, p.y0, mm(p.y0 - ml.y), px);
}

// The line of the day. Whatever falls in the dead zone is dashed red: it won't be drawn.
function drawLine(ctx, { line }, alpha, px) {
  ctx.lineWidth = px(2);
  ctx.lineCap = 'butt'; // round ends would show as dots where see-through pieces overlap
  ctx.globalAlpha = alpha;
  for (let i = 1; i < line.points.length; i++) {
    const a = line.points[i - 1];
    const b = line.points[i];
    const ok = a[2] && b[2];
    ctx.strokeStyle = ok ? C.sun : C.edge;
    ctx.setLineDash(ok ? [] : [px(3), px(4)]);
    ctx.beginPath();
    ctx.moveTo(a[0], a[1]);
    ctx.lineTo(b[0], b[1]);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.lineCap = 'round';
  ctx.globalAlpha = 1;
}

function drawGondola(ctx, { g, cfg }, x, y, pen, color, px, alpha = 1) {
  const ax = x - cfg.w / 2;
  const bx = x + cfg.w / 2;
  const ay = y - cfg.h;
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = px(1);
  ctx.beginPath();
  ctx.moveTo(g.ml.x, g.ml.y);
  ctx.lineTo(ax, ay);
  ctx.moveTo(g.mr.x, g.mr.y);
  ctx.lineTo(bx, ay);
  ctx.stroke();
  ctx.lineWidth = px(1.5);
  ctx.beginPath();
  ctx.moveTo(ax, ay);
  ctx.lineTo(bx, ay);
  ctx.lineTo(x, y);
  ctx.closePath();
  ctx.globalAlpha = alpha * 0.25;
  ctx.fill();
  ctx.globalAlpha = alpha;
  ctx.stroke();
  // pen: filled = on the wall
  ctx.beginPath();
  ctx.arc(x, y, px(pen ? 5 : 4), 0, Math.PI * 2);
  if (pen) {
    ctx.fill();
  } else {
    ctx.fillStyle = C.wall;
    ctx.fill();
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

function drawMotors(ctx, { g, endstops }, px) {
  [[g.ml, endstops[0], 'L'], [g.mr, endstops[1], 'R']].forEach(([m, pressed, name]) => {
    ctx.fillStyle = pressed ? C.endstop : '#374151';
    ctx.strokeStyle = '#9ca3af';
    ctx.lineWidth = px(1.5);
    ctx.beginPath();
    ctx.arc(m.x, m.y, px(10), 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = pressed ? '#1f2937' : '#e5e7eb';
    ctx.font = `bold ${px(11)}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(name, m.x, m.y + px(0.5));
  });
}

function drawLabels(ctx, { g, line }, px) {
  ctx.font = `${px(11)}px sans-serif`;
  ctx.fillStyle = C.text;
  ctx.textBaseline = 'bottom';
  ctx.textAlign = 'center';
  ctx.fillText('home', 0, -px(9));
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(`bottom, ${Math.round(g.ymax)} mm`, g.ml.x, g.ymax + px(4));
  const first = line.points[0];
  const last = line.points[line.points.length - 1];
  if (!first || line.points.length < 2) return;
  ctx.textAlign = 'center';
  ctx.fillText('sunrise', first[0], g.ymax + px(4));
  ctx.fillText('sunset', last[0], g.ymax + px(4));
}

function drawScene(ctx, scene, sim, view, scale) {
  const px = (n) => n / scale;
  drawWall(ctx, scene, px);
  drawPaper(ctx, scene, px);
  const { pos, target, job, progress } = scene;
  // the simulation goes from one day to the next by itself
  const line = sim ? sim.line : scene.line;

  if (sim) {
    // each finished line leaves ink behind
    drawLine(ctx, { line }, sim.lines ? Math.min(1, 0.45 + 0.12 * sim.lines) : 0.28, px);
    ctx.strokeStyle = C.sim;
    ctx.lineWidth = px(3);
    line.runs.slice(0, sim.track ? sim.run : 0).forEach((r) => polyline(ctx, r));
    if (sim.track && sim.at > 0) {
      ctx.beginPath();
      ctx.moveTo(sim.track.X[0], sim.track.Y[0]);
      for (let i = 1; i < sim.at; i++) ctx.lineTo(sim.track.X[i], sim.track.Y[i]);
      ctx.lineTo(sim.x, sim.y);
      ctx.stroke();
    }
  } else {
    drawLine(ctx, scene, 1, px);
    if (progress > 0) {
      ctx.strokeStyle = C.done;
      ctx.lineWidth = px(3);
      const to = Math.min(line.points.length - 1, Math.round(progress * (line.points.length - 1)));
      polyline(ctx, line.points, 0, to);
    }
  }

  // text being written (streamed by the backend, see drawing.py)
  if (job && job.points && job.points.length > 1) {
    ctx.lineWidth = px(2);
    for (let i = 1; i < job.points.length; i++) {
      ctx.strokeStyle = i <= job.reached ? C.done : C.sun;
      polyline(ctx, job.points, i - 1, i);
    }
  }

  if (target) {
    ctx.fillStyle = C.target;
    ctx.beginPath();
    ctx.arc(target.x, target.y, px(5), 0, Math.PI * 2);
    ctx.fill();
  }

  if (pos) drawGondola(ctx, scene, pos.x, pos.y, pos.pen, pos.virtual ? C.sim : C.real, px, sim ? 0.35 : 1);
  if (sim) drawGondola(ctx, scene, sim.x, sim.y, sim.pen, C.sim, px);
  drawMotors(ctx, scene, px);
  drawLabels(ctx, { ...scene, line }, px);
}

export default function PolargraphStage({ scene, simRef, simOn, drawRef, onPick, pickable }) {
  const box = useRef(null);
  const canvas = useRef(null);
  const latest = useRef(null);
  const [hover, setHover] = useState(null);
  const { g } = scene;
  const view = useMemo(() => viewOf(g, paperBox(scene.cfg, g)), [g, scene.cfg]);

  const draw = useCallback(() => {
    const c = canvas.current;
    const now = latest.current;
    if (!c || !now || !c.clientWidth) return;
    const dpr = window.devicePixelRatio || 1;
    const W = Math.round(c.clientWidth * dpr);
    const H = Math.round(c.clientHeight * dpr);
    if (c.width !== W || c.height !== H) {
      c.width = W;
      c.height = H;
    }
    const ctx = c.getContext('2d');
    const k = W / now.view.w; // the box has the view's proportions, so this is also H / view.h
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = C.wall;
    ctx.fillRect(0, 0, W, H);
    ctx.setTransform(k, 0, 0, k, -now.view.x * k, -now.view.y * k);
    drawScene(ctx, now.scene, now.simOn ? simRef.current : null, now.view, k / dpr);
  }, [simRef]);

  useEffect(() => {
    latest.current = { scene, view, simOn };
    draw();
  }, [scene, view, simOn, draw]);

  useEffect(() => {
    drawRef.current = draw;
  }, [draw, drawRef]);

  useEffect(() => {
    const ro = new ResizeObserver(() => draw());
    ro.observe(box.current);
    return () => ro.disconnect();
  }, [draw]);

  const toMm = (e) => {
    const r = canvas.current.getBoundingClientRect();
    return {
      x: view.x + ((e.clientX - r.left) / r.width) * view.w,
      y: view.y + ((e.clientY - r.top) / r.height) * view.h,
    };
  };
  const ok = hover && reachable(g, hover.x, hover.y);

  return (
    <div>
      <div ref={box} className="pg-stage-box" style={{ aspectRatio: `${view.w} / ${view.h}`, maxWidth: `calc(78vh * ${view.w / view.h})` }}>
        <canvas
          ref={canvas}
          className={pickable ? 'pickable' : ''}
          onPointerMove={(e) => setHover(toMm(e))}
          onPointerLeave={() => setHover(null)}
          onClick={(e) => pickable && onPick(toMm(e))}
        />
      </div>
      <div className="pg-legend">
        <span><i style={{ background: C.real }} />gondola</span>
        {simOn && <span><i style={{ background: C.sim }} />simulated</span>}
        <span><i style={{ background: C.sun }} />today's line</span>
        <span><i style={{ background: C.edge }} />dead zone</span>
        <span><i style={{ background: C.endstop }} />endstop pressed</span>
        {!!scene.cfg.paper && <span><i style={{ background: C.paperEdge }} />paper</span>}
        <span className="pg-hover">
          {hover ? `${hover.x.toFixed(0)}, ${hover.y.toFixed(0)} mm${ok ? '' : ' · can\'t draw here'}` : pickable ? 'click to send the gondola there' : ''}
        </span>
      </div>
    </div>
  );
}
