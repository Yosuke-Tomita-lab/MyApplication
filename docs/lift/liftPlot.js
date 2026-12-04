/** Small canvas time-series plot with event lines, phase shading and a playback cursor. Click to seek. */
export class TimePlot {
  constructor(canvas, { yLabel = "", onSeek = null, zeroLine = true } = {}) {
    this.canvas = canvas;
    this.yLabel = yLabel;
    this.onSeek = onSeek;
    this.zeroLine = zeroLine;
    this.times = [];
    this.series = [];
    this.events = [];
    this.bands = [];
    this.cursor = null;
    canvas.addEventListener("click", (e) => {
      if (!this.onSeek || !this.times.length) return;
      const r = canvas.getBoundingClientRect();
      const x = e.clientX - r.left;
      const t = this.t0 + (x - this.pad.l) / (r.width - this.pad.l - this.pad.r) * (this.t1 - this.t0);
      this.onSeek(Math.max(this.t0, Math.min(this.t1, t)));
    });
    new ResizeObserver(() => this.draw()).observe(canvas);
  }

  /** series: [{label, color, values, dash?}] */
  setData(times, series) { this.times = times; this.series = series; this.draw(); }
  setEvents(events) { this.events = events; this.draw(); }   // [{t, label}]
  setBands(bands) { this.bands = bands; this.draw(); }       // [{t0, t1, color}]
  setCursor(t) { this.cursor = t; this.draw(); }

  draw() {
    const c = this.canvas;
    const dpr = window.devicePixelRatio || 1;
    const W = c.clientWidth, H = c.clientHeight;
    if (!W || !H) return;
    if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
    const g = c.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const css = getComputedStyle(document.documentElement);
    const fg = css.getPropertyValue("--muted").trim() || "#64748b";
    const grid = css.getPropertyValue("--grid").trim() || "#e2e8f0";
    this.pad = { l: 46, r: 10, t: 60, b: 22 };
    const p = this.pad;
    const t = this.times;
    if (!t.length) {
      g.fillStyle = fg; g.font = "12px sans-serif"; g.fillText("解析後に表示されます", p.l, H / 2);
      return;
    }
    this.t0 = t[0]; this.t1 = t[t.length - 1] > t[0] ? t[t.length - 1] : t[0] + 1;
    let y0 = Infinity, y1 = -Infinity;
    for (const s of this.series) for (const v of s.values) if (Number.isFinite(v)) { y0 = Math.min(y0, v); y1 = Math.max(y1, v); }
    if (!Number.isFinite(y0)) { y0 = 0; y1 = 1; }
    if (this.zeroLine) { y0 = Math.min(y0, 0); y1 = Math.max(y1, 0); }
    const span = (y1 - y0) || 1;
    y0 -= span * 0.06; y1 += span * 0.06;
    const X = (tt) => p.l + (tt - this.t0) / (this.t1 - this.t0) * (W - p.l - p.r);
    const Y = (v) => p.t + (1 - (v - y0) / (y1 - y0)) * (H - p.t - p.b);

    for (const b of this.bands) {
      if (!Number.isFinite(b.t0) || !Number.isFinite(b.t1)) continue;
      g.fillStyle = b.color; g.fillRect(X(b.t0), p.t, X(b.t1) - X(b.t0), H - p.t - p.b);
    }
    // grid + y ticks
    g.font = "11px sans-serif"; g.fillStyle = fg; g.strokeStyle = grid; g.lineWidth = 1;
    const step = niceStep((y1 - y0) / 4);
    for (let v = Math.ceil(y0 / step) * step; v <= y1; v += step) {
      g.beginPath(); g.moveTo(p.l, Y(v)); g.lineTo(W - p.r, Y(v)); g.stroke();
      g.fillText(fmt(v, step), 4, Y(v) + 4);
    }
    const tStep = niceStep((this.t1 - this.t0) / 6);
    for (let v = Math.ceil(this.t0 / tStep) * tStep; v <= this.t1; v += tStep) g.fillText(fmt(v, tStep) + "s", X(v) - 10, H - 6);
    if (this.zeroLine && y0 < 0 && y1 > 0) { g.strokeStyle = fg; g.beginPath(); g.moveTo(p.l, Y(0)); g.lineTo(W - p.r, Y(0)); g.stroke(); }
    // events
    g.setLineDash([4, 3]); g.strokeStyle = "#94a3b8";
    for (const e of this.events) {
      if (!Number.isFinite(e.t)) continue;
      g.beginPath(); g.moveTo(X(e.t), p.t); g.lineTo(X(e.t), H - p.b); g.stroke();
    }
    g.setLineDash([]);
    g.fillStyle = fg;
    let lastX = -1e9, row = 0;
    for (const e of [...this.events].filter((e) => Number.isFinite(e.t)).sort((a, b) => a.t - b.t)) {
      const x = X(e.t);
      row = x - lastX < 70 ? (row + 1) % 3 : 0;
      g.fillText(e.label, x + 2, 33 + row * 10);
      lastX = x;
    }
    // series
    for (const s of this.series) {
      g.strokeStyle = s.color; g.lineWidth = 1.8; g.setLineDash(s.dash || []);
      g.beginPath();
      let pen = false;
      s.values.forEach((v, i) => {
        if (!Number.isFinite(v)) { pen = false; return; }
        if (pen) g.lineTo(X(t[i]), Y(v)); else { g.moveTo(X(t[i]), Y(v)); pen = true; }
      });
      g.stroke();
    }
    g.setLineDash([]);
    // legend
    let lx = W - p.r, ly = 0;
    g.font = "11px sans-serif";
    for (const s of [...this.series].reverse()) {
      const w = g.measureText(s.label).width;
      if (lx - (w + 22) < 4 && lx < W - p.r) { lx = W - p.r; ly += 12; }   // wrap onto a second line
      lx -= w + 22;
      g.strokeStyle = s.color; g.lineWidth = 2; g.setLineDash(s.dash || []);
      g.beginPath(); g.moveTo(lx, 8 + ly); g.lineTo(lx + 14, 8 + ly); g.stroke();
      g.setLineDash([]);
      g.fillStyle = fg; g.fillText(s.label, lx + 17, 12 + ly);
    }
    if (Number.isFinite(this.cursor)) {
      g.strokeStyle = "#ef4444"; g.lineWidth = 1.5;
      g.beginPath(); g.moveTo(X(this.cursor), p.t); g.lineTo(X(this.cursor), H - p.b); g.stroke();
    }
  }
}

/** CoM sway scatter (AP vs ML, mm) with the 95% confidence ellipse. */
export function drawSway(canvas, sway) {
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  if (!W || !H) return;
  canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  const g = canvas.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const css = getComputedStyle(document.documentElement);
  const fg = css.getPropertyValue("--muted").trim() || "#64748b";
  const grid = css.getPropertyValue("--grid").trim() || "#e2e8f0";
  g.font = "11px sans-serif"; g.fillStyle = fg;
  if (!sway) { g.fillText("安静立位と前屈開始を設定すると表示されます", 8, H / 2); return; }
  const pts = sway.points.map(([a, m]) => [a * 1000, m * 1000]);
  let r = 5;
  for (const [a, m] of pts) r = Math.max(r, Math.abs(a), Math.abs(m));
  r *= 1.15;
  const s = Math.min(W, H) / 2 - 18;
  const cx = W / 2, cy = H / 2;
  // ML on the horizontal axis (right = subject's right), AP vertical (up = forward)
  const P = (a, m) => [cx + m / r * s, cy - a / r * s];
  g.strokeStyle = grid; g.beginPath(); g.moveTo(cx - s, cy); g.lineTo(cx + s, cy); g.moveTo(cx, cy - s); g.lineTo(cx, cy + s); g.stroke();
  g.fillText(`前 +${r.toFixed(0)}mm`, cx + 4, cy - s + 10);
  g.fillText("右", cx + s - 12, cy - 4);
  g.strokeStyle = "#3b82f6"; g.lineWidth = 1; g.beginPath();
  pts.forEach(([a, m], i) => { const [x, y] = P(a, m); if (i) g.lineTo(x, y); else g.moveTo(x, y); });
  g.stroke();
  // ellipse from the covariance (AP, ML)
  const [va, c, vm] = sway.cov.map((v) => v * 1e6);
  const tr = va + vm, det = va * vm - c * c;
  const l1 = tr / 2 + Math.sqrt(Math.max(0, tr * tr / 4 - det)), l2 = tr / 2 - Math.sqrt(Math.max(0, tr * tr / 4 - det));
  const ang = Math.atan2(l1 - va, c || 1e-12);   // eigenvector (c, l1 - va) in (AP, ML)
  const k = Math.sqrt(5.991);
  g.strokeStyle = "#ef4444"; g.lineWidth = 1.5; g.beginPath();
  for (let i = 0; i <= 64; i++) {
    const th = i / 64 * 2 * Math.PI;
    const u = k * Math.sqrt(Math.max(l1, 0)) * Math.cos(th), v = k * Math.sqrt(Math.max(l2, 0)) * Math.sin(th);
    // principal axis direction in (AP, ML): (cos ang', sin ang') where vector = (c, l1 - va)
    const ea = Math.cos(ang), em = Math.sin(ang);
    const a = u * ea - v * em, m = u * em + v * ea;
    const [x, y] = P(a, m);
    if (i) g.lineTo(x, y); else g.moveTo(x, y);
  }
  g.stroke();
}

function niceStep(x) {
  if (!(x > 0)) return 1;
  const e = Math.pow(10, Math.floor(Math.log10(x)));
  const f = x / e;
  return (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * e;
}
function fmt(v, step) {
  const d = step >= 1 ? 0 : Math.min(3, Math.ceil(-Math.log10(step)));
  return (Math.abs(v) < step / 1e6 ? 0 : v).toFixed(d);
}
