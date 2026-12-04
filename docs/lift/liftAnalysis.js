/**
 * Lifting / carrying analysis from a per-frame InstantHMR (MHR) body.
 *
 * Input samples come from the diagonal-front camera, in camera coordinates (metres, OpenCV: x right, y down,
 * z away from the camera). Everything is moved into a world frame fixed during quiet standing:
 *   X = forward (the subject's facing direction while standing quietly), Y = up, Z = right; origin on the floor
 *   below the mid-ankle point. "Up" is the mean mid-ankle -> mid-shoulder axis while standing quietly.
 * Sagittal angles and the L5/S1 moment use a heading frame that follows the pelvis each frame (horizontal
 * forward from the hip line), so they stay sagittal when the subject turns to walk away with the box.
 *
 * Methods (see README for references and limits):
 *   - gaps filled linearly, then a zero-lag 2nd-order Butterworth low-pass (filtfilt) on every coordinate
 *   - angles are projected onto the pelvis sagittal plane (2D-style, as in most lifting studies)
 *   - L5/S1 on the hip-centre -> shoulder-centre line (ratio, default 0.18 from the anthropometric heights)
 *   - top-down L5/S1 moment: head, trunk above L5/S1, both arms (de Leva 1996 masses), plus the box at the hands
 *     during the holding window; M = sum (r_i - r_L5S1) x m_i (a_i - g). Segment angular momentum is ignored.
 *   - whole-body CoM = volume centroid of the mesh (uniform density). Sway during quiet standing uses the CoM
 *     relative to the mid-ankle point: both come from the same mesh, so the per-frame camera-distance error of a
 *     single camera (several cm) cancels; the feet do not move while standing quietly.
 */

export const TASKS = {
  lift: {
    label: "前屈（持ち上げ）",
    events: [
      { key: "rest", label: "安静立位" },
      { key: "flexStart", label: "前屈開始" },
      { key: "bottom", label: "最下点到達" },
      { key: "riseStart", label: "上昇開始" },
      { key: "riseEnd", label: "上昇完了" },
    ],
  },
  carry: {
    label: "運搬",
    events: [
      { key: "rest", label: "安静立位" },
      { key: "flexStart", label: "前屈開始" },
      { key: "bottom", label: "最下点到達" },
      { key: "riseStart", label: "上昇開始" },
      { key: "walkStart", label: "歩行開始" },
      { key: "end", label: "動作終了" },
    ],
  },
};

const PHASE_LABELS = {
  "rest>flexStart": "安静立位",
  "flexStart>bottom": "前屈",
  "bottom>riseStart": "最下点保持",
  "riseStart>riseEnd": "上昇",
  "riseStart>walkStart": "上昇",
  "walkStart>end": "歩行（運搬）",
};

/** Phases between consecutive marked events, in task order. */
export function phasesOf(task, events) {
  const defs = TASKS[task].events;
  const out = [];
  for (let i = 0; i + 1 < defs.length; i++) {
    const a = defs[i], b = defs[i + 1];
    const label = PHASE_LABELS[`${a.key}>${b.key}`] || `${a.label}→${b.label}`;
    out.push({ key: `${a.key}>${b.key}`, label, from: a.key, to: b.key, t0: events[a.key], t1: events[b.key] });
  }
  return out;
}

// MHR70 keypoint indices
export const K = {
  nose: 0, lEar: 3, rEar: 4, lSho: 5, rSho: 6, lElb: 7, rElb: 8, lWri: 62, rWri: 41,
  lHip: 9, rHip: 10, lKnee: 11, rKnee: 12, lAnk: 13, rAnk: 14, lHeel: 17, rHeel: 20, lToe: 15, rToe: 18,
};

/** de Leva (1996) mass fractions and CoM positions from the proximal end. */
const SEGMENTS = {
  male:   { head: 0.0694, upperTrunk: 0.1596, midTrunk: 0.1633, upperArm: 0.0271, foreArm: 0.0162, hand: 0.0061,
            upperArmCom: 0.5772, foreArmCom: 0.4574 },
  female: { head: 0.0668, upperTrunk: 0.1545, midTrunk: 0.1465, upperArm: 0.0255, foreArm: 0.0138, hand: 0.0056,
            upperArmCom: 0.5754, foreArmCom: 0.4559 },
};
/** CoM of the trunk above L5/S1 (upper + middle trunk), as a fraction of L5/S1 -> shoulder centre. */
const TRUNK_ABOVE_L5_COM = 0.6;
/** Hand CoM beyond the wrist, as a fraction of the elbow -> wrist length. */
const HAND_COM_BEYOND_WRIST = 0.25;
const G = 9.81;

// ---------- small vector helpers ----------
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scl = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => Math.hypot(a[0], a[1], a[2]);
const unit = (a) => { const n = norm(a) || 1; return [a[0] / n, a[1] / n, a[2] / n]; };
const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
const lerp = (a, b, f) => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
const DEG = 180 / Math.PI;

// ---------- signal processing ----------
/** Linear interpolation over NaN values (ends take the nearest valid value). Returns a new array. */
export function fillGaps(x) {
  const y = Float64Array.from(x);
  const n = y.length;
  let last = -1;
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(y[i])) {
      if (last < 0) for (let k = 0; k < i; k++) y[k] = y[i];
      else if (i - last > 1) for (let k = last + 1; k < i; k++) y[k] = y[last] + (y[i] - y[last]) * (k - last) / (i - last);
      last = i;
    }
  }
  if (last < 0) return y.fill(0);
  for (let k = last + 1; k < n; k++) y[k] = y[last];
  return y;
}

/** Zero-lag 2nd-order Butterworth low-pass (forward-backward), with reflected padding. */
export function butterFiltfilt(x, fs, fc) {
  const n = x.length;
  if (!(fc > 0) || n < 4) return Float64Array.from(x);
  // Cut-off corrected for the two passes (Winter): fc / 0.802, kept below the Nyquist frequency at low frame rates
  const fcc = Math.min(fc / 0.802, fs * 0.4);
  const wc = Math.tan(Math.PI * fcc / fs);
  const k1 = Math.SQRT2 * wc, k2 = wc * wc;
  const a0 = k2 / (1 + k1 + k2), a1 = 2 * a0, a2 = a0;
  const b1 = 2 * a0 * (1 / k2 - 1), b2 = 1 - (a0 + a1 + a2 + b1);
  const pad = Math.min(n - 1, Math.round(fs / fc) * 3);
  const ext = new Float64Array(n + 2 * pad);
  for (let i = 0; i < pad; i++) ext[i] = 2 * x[0] - x[pad - i];
  for (let i = 0; i < n; i++) ext[pad + i] = x[i];
  for (let i = 0; i < pad; i++) ext[pad + n + i] = 2 * x[n - 1] - x[n - 2 - i];
  const pass = (s) => {
    const o = new Float64Array(s.length);
    o[0] = s[0]; o[1] = s[1];
    for (let i = 2; i < s.length; i++) o[i] = a0 * s[i] + a1 * s[i - 1] + a2 * s[i - 2] + b1 * o[i - 1] + b2 * o[i - 2];
    return o;
  };
  const f = pass(ext);
  const r = pass(f.reverse()).reverse();
  return r.slice(pad, pad + n);
}

/** Central-difference derivative of a uniformly sampled series. */
function deriv(x, dt) {
  const n = x.length, d = new Float64Array(n);
  if (n < 2) return d;
  for (let i = 1; i < n - 1; i++) d[i] = (x[i + 1] - x[i - 1]) / (2 * dt);
  d[0] = (x[1] - x[0]) / dt;
  d[n - 1] = (x[n - 1] - x[n - 2]) / dt;
  return d;
}

/** Index range [i0, i1] of samples with t0 <= t <= t1. */
function rangeIdx(times, t0, t1) {
  let i0 = -1, i1 = -1;
  for (let i = 0; i < times.length; i++) {
    if (times[i] >= t0 - 1e-9 && i0 < 0) i0 = i;
    if (times[i] <= t1 + 1e-9) i1 = i;
  }
  return i0 < 0 || i1 < i0 ? null : [i0, i1];
}

/**
 * @param {Array<{t:number, ok:boolean, J:Float32Array|number[]|null, com:number[]|null, trans:number[]|null}>} samples
 *   uniformly spaced in time (front video time, s); J = 70x3 camera coordinates, com = mesh CoM (camera coords)
 * @param {object} o  { fs, cutoffHz, task, events, bodyMassKg, boxMassKg, boxFrom, boxTo, sex, l5Ratio }
 */
export function analyzeLift(samples, o) {
  const n = samples.length;
  if (n < 3) throw new Error("解析できるフレームが足りません");
  const fs = o.fs, dt = 1 / fs;
  const times = samples.map((s) => s.t);
  const events = o.events || {};

  // 1. gap filling + low-pass on every coordinate
  const nk = 70;
  // The body's position relative to the camera (camTrans) jitters much more than the posture, mostly along the
  // viewing direction. Posture (joints relative to camTrans) and position are filtered separately; the position
  // uses a lower cut-off (default 2 Hz) so the jitter does not reach the accelerations in the L5/S1 moment.
  const filt = (arr, fc = o.cutoffHz) => butterFiltfilt(fillGaps(arr), fs, fc);
  const transFc = Math.min(o.cutoffHz, Number.isFinite(o.transCutoffHz) ? o.transCutoffHz : 2);
  const hasTrans = samples.some((s) => s.ok && s.trans);
  const transCols = [0, 1, 2].map((a) => (hasTrans ? filt(samples.map((s) => (s.ok && s.trans ? s.trans[a] : NaN)), transFc) : new Float64Array(n)));
  const tr = (s, a) => (s.trans ? s.trans[a] : 0);
  const Jf = [];
  for (let k = 0; k < nk; k++) {
    const cols = [0, 1, 2].map((a) => {
      const local = filt(samples.map((s) => (s.ok && s.J ? s.J[k * 3 + a] - tr(s, a) : NaN)));
      return local.map((v, i) => v + transCols[a][i]);
    });
    Jf.push(cols);
  }
  const comCols = [0, 1, 2].map((a) => {
    const local = filt(samples.map((s) => (s.ok && s.com ? s.com[a] - tr(s, a) : NaN)));
    return local.map((v, i) => v + transCols[a][i]);
  });
  const jc = (k, i) => [Jf[k][0][i], Jf[k][1][i], Jf[k][2][i]];
  const validCount = samples.filter((s) => s.ok).length;

  // 2. world frame from quiet standing
  let qs = Number.isFinite(events.rest) ? events.rest : times[0];
  let qe = Number.isFinite(events.flexStart) ? events.flexStart : qs + 0.5;
  let qr = rangeIdx(times, qs, qe);
  if (!qr || qr[1] - qr[0] < 2) qr = [0, Math.min(n - 1, Math.max(2, Math.round(fs * 0.5)))];
  let upSum = [0, 0, 0], leftSum = [0, 0, 0], ankSum = [0, 0, 0], cnt = 0;
  for (let i = qr[0]; i <= qr[1]; i++) {
    const ank = mid(jc(K.lAnk, i), jc(K.rAnk, i));
    upSum = add(upSum, sub(mid(jc(K.lSho, i), jc(K.rSho, i)), ank));
    leftSum = add(leftSum, sub(jc(K.lHip, i), jc(K.rHip, i)));
    ankSum = add(ankSum, ank);
    cnt++;
  }
  const up = unit(upSum);
  const left0 = sub(leftSum, scl(up, dot(leftSum, up)));
  const fwd = unit(cross(left0, up));
  const right = unit(cross(fwd, up));
  const ankMean = scl(ankSum, 1 / cnt);
  let minFoot = Infinity;
  for (let i = qr[0]; i <= qr[1]; i++) {
    for (const k of [K.lHeel, K.rHeel, K.lToe, K.rToe, K.lAnk, K.rAnk]) minFoot = Math.min(minFoot, dot(jc(k, i), up));
  }
  const origin = sub(ankMean, scl(up, dot(ankMean, up) - minFoot));
  const toWorld = (p) => { const d = sub(p, origin); return [dot(d, fwd), dot(d, up), dot(d, right)]; };
  const rotate = (d) => [dot(d, fwd), dot(d, up), dot(d, right)];
  const frame = { origin, fwd, up, right };

  // 3. world positions of keypoints and CoM
  const W = new Array(n);
  const com = new Array(n);
  const comRel = new Array(n);   // CoM relative to the mid-ankle point: the camera-distance error cancels out
  for (let i = 0; i < n; i++) {
    const w = new Array(nk);
    for (let k = 0; k < nk; k++) w[k] = toWorld(jc(k, i));
    W[i] = w;
    const c = [comCols[0][i], comCols[1][i], comCols[2][i]];
    com[i] = toWorld(c);
    comRel[i] = rotate(sub(c, mid(jc(K.lAnk, i), jc(K.rAnk, i))));
  }

  // 4. per-frame heading frame and sagittal angles
  const Y = [0, 1, 0];
  const sex = o.sex === "female" ? "female" : "male";
  const S = SEGMENTS[sex];
  const l5Ratio = Number.isFinite(o.l5Ratio) ? o.l5Ratio : 0.18;
  const sagAngle = (v, f) => Math.atan2(dot(v, f), v[1]) * DEG;    // from vertical, forward positive
  const frames = [];
  const heading = [];
  let prevF = [1, 0, 0];
  for (let i = 0; i < n; i++) {
    const w = W[i];
    const leftH = sub(w[K.lHip], w[K.rHip]); leftH[1] = 0;
    let f = cross(leftH, Y); f[1] = 0;
    f = norm(f) > 1e-6 ? unit(f) : prevF;
    prevF = f;
    heading.push(f);
  }
  // segment positions (for the L5/S1 model)
  const segPos = { head: [], trunk: [], uArmL: [], uArmR: [], fArmL: [], fArmR: [], handL: [], handR: [], grip: [] };
  const l5 = [];
  for (let i = 0; i < n; i++) {
    const w = W[i];
    const hipC = mid(w[K.lHip], w[K.rHip]), shoC = mid(w[K.lSho], w[K.rSho]);
    const L5 = lerp(hipC, shoC, l5Ratio);
    l5.push(L5);
    segPos.head.push(mid(w[K.lEar], w[K.rEar]));
    segPos.trunk.push(lerp(L5, shoC, TRUNK_ABOVE_L5_COM));
    segPos.uArmL.push(lerp(w[K.lSho], w[K.lElb], S.upperArmCom));
    segPos.uArmR.push(lerp(w[K.rSho], w[K.rElb], S.upperArmCom));
    segPos.fArmL.push(lerp(w[K.lElb], w[K.lWri], S.foreArmCom));
    segPos.fArmR.push(lerp(w[K.rElb], w[K.rWri], S.foreArmCom));
    const hL = lerp(w[K.lElb], w[K.lWri], 1 + HAND_COM_BEYOND_WRIST), hR = lerp(w[K.rElb], w[K.rWri], 1 + HAND_COM_BEYOND_WRIST);
    segPos.handL.push(hL); segPos.handR.push(hR);
    segPos.grip.push(mid(hL, hR));
  }
  const accel = (pts) => {
    const c = [0, 1, 2].map((a) => deriv(deriv(pts.map((p) => p[a]), dt), dt));
    return pts.map((_, i) => [c[0][i], c[1][i], c[2][i]]);
  };
  const velo = (pts) => {
    const c = [0, 1, 2].map((a) => deriv(pts.map((p) => p[a]), dt));
    return pts.map((_, i) => [c[0][i], c[1][i], c[2][i]]);
  };
  const bm = o.bodyMassKg;
  const segList = [
    ["head", S.head], ["trunk", S.upperTrunk + S.midTrunk],
    ["uArmL", S.upperArm], ["uArmR", S.upperArm], ["fArmL", S.foreArm], ["fArmR", S.foreArm],
    ["handL", S.hand], ["handR", S.hand],
  ];
  const segAcc = {};
  for (const [name] of segList) segAcc[name] = accel(segPos[name]);
  segAcc.grip = accel(segPos.grip);
  const comVel = velo(com);
  const boxMass = o.boxMassKg > 0 ? o.boxMassKg : 0;
  const boxFrom = Number.isFinite(o.boxFrom) ? o.boxFrom : Infinity;
  const boxTo = Number.isFinite(o.boxTo) ? o.boxTo : -Infinity;

  for (let i = 0; i < n; i++) {
    const w = W[i];
    const f = heading[i];
    const r = cross(f, Y);
    const hipC = mid(w[K.lHip], w[K.rHip]), shoC = mid(w[K.lSho], w[K.rSho]);
    const trunkV = sub(shoC, l5[i]);
    const trunkFlex = sagAngle(trunkV, f);
    const trunkLat = Math.asin(Math.max(-1, Math.min(1, dot(trunkV, r) / (norm(trunkV) || 1)))) * DEG;   // out of the sagittal plane, right +
    const thighL = sagAngle(sub(w[K.lHip], w[K.lKnee]), f), thighR = sagAngle(sub(w[K.rHip], w[K.rKnee]), f);
    const shankL = sagAngle(sub(w[K.lKnee], w[K.lAnk]), f), shankR = sagAngle(sub(w[K.rKnee], w[K.rAnk]), f);
    const pelvisTrunk = sagAngle(sub(shoC, hipC), f);
    // Moment about L5/S1 on the upper body
    let M = [0, 0, 0];
    for (const [name, frac] of segList) {
      const m = frac * bm;
      const a = segAcc[name][i];
      M = add(M, cross(sub(segPos[name][i], l5[i]), scl([a[0], a[1] + G, a[2]], m)));
    }
    const holding = boxMass > 0 && times[i] >= boxFrom && times[i] <= boxTo;
    if (holding) {
      const a = segAcc.grip[i];
      M = add(M, cross(sub(segPos.grip[i], l5[i]), scl([a[0], a[1] + G, a[2]], boxMass)));
    }
    const gripH = sub(segPos.grip[i], l5[i]);
    frames.push({
      t: times[i],
      ok: samples[i].ok,
      trunkFlex, trunkLat,
      hipFlexL: pelvisTrunk - thighL, hipFlexR: pelvisTrunk - thighR,
      kneeFlexL: shankL - thighL, kneeFlexR: shankR - thighR,
      shankL, shankR,
      com: com[i], comVel: comVel[i], comRel: comRel[i],
      l5: l5[i],
      grip: segPos.grip[i],
      gripDistH: Math.hypot(dot(gripH, f), dot(gripH, r)),   // horizontal hands -> L5/S1 distance
      mExt: dot(M, r), mLat: dot(M, f), mTwist: M[1],
      holding,
      heading: f,
      joints: w,
    });
  }

  // 5. sway during quiet standing (mesh CoM, horizontal)
  const sway = computeSway(frames, qr, dt);
  const phases = phasesOf(o.task, events).map((p) => ({ ...p, ...summarizeRange(frames, times, p.t0, p.t1, bm) }));
  const whole = summarizeRange(frames, times, times[0], times[n - 1], bm);
  const markers = {};
  for (const e of TASKS[o.task].events) {
    if (!Number.isFinite(events[e.key])) continue;
    let best = 0;
    for (let i = 1; i < n; i++) if (Math.abs(times[i] - events[e.key]) < Math.abs(times[best] - events[e.key])) best = i;
    const fr = frames[best];
    markers[e.key] = { label: e.label, t: events[e.key], trunkFlex: fr.trunkFlex, hipFlexL: fr.hipFlexL, hipFlexR: fr.hipFlexR,
      kneeFlexL: fr.kneeFlexL, kneeFlexR: fr.kneeFlexR, mExt: fr.mExt, comY: fr.com[1], gripDistH: fr.gripDistH };
  }
  return {
    frames, frame, sway, phases, whole, markers,
    quietRange: [times[qr[0]], times[qr[1]]],
    validRatio: validCount / n,
    settings: { fs, cutoffHz: o.cutoffHz, transCutoffHz: transFc, bodyMassKg: bm, boxMassKg: boxMass, boxFrom: o.boxFrom, boxTo: o.boxTo, sex, l5Ratio },
    smoothedTrans: transCols,
  };
}

function summarizeRange(frames, times, t0, t1, bm) {
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) return { duration: null };
  const r = rangeIdx(times, t0, t1);
  if (!r) return { duration: t1 - t0 };
  const pick = (key, fn = Math.max) => { let v = null; for (let i = r[0]; i <= r[1]; i++) v = v === null ? frames[i][key] : fn(v, frames[i][key]); return v; };
  const peakExt = pick("mExt");
  let comAP = [Infinity, -Infinity], comML = [Infinity, -Infinity], comY = [Infinity, -Infinity];
  for (let i = r[0]; i <= r[1]; i++) {
    const c = frames[i].com;
    comAP = [Math.min(comAP[0], c[0]), Math.max(comAP[1], c[0])];
    comY = [Math.min(comY[0], c[1]), Math.max(comY[1], c[1])];
    comML = [Math.min(comML[0], c[2]), Math.max(comML[1], c[2])];
  }
  return {
    duration: t1 - t0,
    maxTrunkFlex: pick("trunkFlex"),
    maxHipFlexL: pick("hipFlexL"), maxHipFlexR: pick("hipFlexR"),
    maxKneeFlexL: pick("kneeFlexL"), maxKneeFlexR: pick("kneeFlexR"),
    peakMExt: peakExt, peakMExtPerKg: peakExt / bm,
    peakMLatAbs: Math.max(pick("mLat"), -pick("mLat", Math.min)),
    peakMTwistAbs: Math.max(pick("mTwist"), -pick("mTwist", Math.min)),
    comRangeAP: comAP[1] - comAP[0], comRangeML: comML[1] - comML[0], comRangeV: comY[1] - comY[0],
    minComY: comY[0],
  };
}

function computeSway(frames, qr, dt) {
  const [i0, i1] = qr;
  const n = i1 - i0 + 1;
  if (n < 3) return null;
  const ap = [], ml = [];
  for (let i = i0; i <= i1; i++) { ap.push(frames[i].comRel[0]); ml.push(frames[i].comRel[2]); }
  const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  const mA = mean(ap), mM = mean(ml);
  const dA = ap.map((v) => v - mA), dM = ml.map((v) => v - mM);
  const varA = mean(dA.map((v) => v * v)), varM = mean(dM.map((v) => v * v)), cov = mean(dA.map((v, i) => v * dM[i]));
  let path = 0;
  for (let i = 1; i < n; i++) path += Math.hypot(ap[i] - ap[i - 1], ml[i] - ml[i - 1]);
  const duration = (n - 1) * dt;
  const det = Math.max(0, varA * varM - cov * cov);
  return {
    duration,
    rangeAP: (Math.max(...ap) - Math.min(...ap)), rangeML: (Math.max(...ml) - Math.min(...ml)),
    sdAP: Math.sqrt(varA), sdML: Math.sqrt(varM),
    pathLength: path, meanVelocity: duration > 0 ? path / duration : null,
    ellipse95Area: Math.PI * 5.991 * Math.sqrt(det),   // chi2(2, 0.95) = 5.991
    points: dA.map((v, i) => [v, dM[i]]),
    cov: [varA, cov, varM],
  };
}
