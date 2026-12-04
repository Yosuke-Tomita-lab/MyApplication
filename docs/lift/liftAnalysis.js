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
 *   - optional height scaling: every camera-space position x (subject height / mesh standing height)
 *   - gaps filled linearly, then a zero-lag 2nd-order Butterworth low-pass (filtfilt) on every coordinate
 *   - angles are projected onto the pelvis sagittal plane (2D-style, as in most lifting studies)
 *   - L5/S1 = the MHR skeleton's lowest spine joint when the body model outputs the skeleton (mhr-body-skel.onnx);
 *     otherwise on the hip-centre -> shoulder-centre line (ratio, default 0.18 from the anthropometric heights)
 *   - segmented trunk (skeleton available): pelvic tilt, lumbar flexion (lumbar segment on pelvis) and thoracic
 *     flexion (thoracic on lumbar) relative to quiet standing; hip flexion = femur on pelvis; each part's share of the
 *     upper-trunk inclination; mid and upper trunk as two segments in the L5/S1 moment
 *   - top-down L5/S1 moment: head, trunk above L5/S1, both arms (de Leva 1996 masses), plus the box at the hands
 *     during the holding window; M = sum (r_i - r_L5S1) x m_i (a_i - g). Segment angular momentum is ignored.
 *   - whole-body CoM = volume centroid of the mesh (uniform density); while the box is held, also the body + box
 *     CoM with the box's mass at the middle of the hands. Sway during quiet standing uses the CoM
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

/** MHR skeleton joints used for the spine (index into the 127-joint skeleton), in the order stored per sample. */
export const SPINE_JOINTS = [1, 34, 35, 36, 37, 110];   // pelvis, spine0 (~L5/S1), spine1 (~L3), spine2 (~T11/T12), spine3, neck (~C7)
const SP = { pelvis: 0, s0: 1, s1: 2, s2: 3, s3: 4, neck: 5 };
/** de Leva mid trunk (xiphoid -> omphalion) CoM: 45.02% from xiphoid; upper trunk (suprasternale -> xiphoid): 50.66%. */
const MPT_COM_FROM_TOP = 0.4502, UPT_COM_FROM_TOP = 0.5066;
/** Shares of the trunk inclination are given once the upper trunk has inclined at least this much (deg). */
const MIN_INCLINATION_FOR_SHARE = 30;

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
export function analyzeLift(rawSamples, o) {
  const n = rawSamples.length;
  if (n < 3) throw new Error("解析できるフレームが足りません");
  const fs = o.fs, dt = 1 / fs;
  const times = rawSamples.map((s) => s.t);
  const events = o.events || {};

  // 0. Scale from the subject's height. A single camera sees size and distance only as a ratio: a person 10% taller
  // and 10% farther away looks the same. Scaling every camera-space position by (true height / mesh height while
  // standing quietly) keeps the image identical and fixes distances, CoM displacement, sway and moment arms.
  const stature = estimateStature(rawSamples, times, events);
  const scale = o.heightM > 0 && stature ? o.heightM / stature : 1;
  const samples = scale === 1 ? rawSamples : rawSamples.map((s) => ({
    ...s,
    J: s.J ? Float32Array.from(s.J, (v) => v * scale) : null,
    com: s.com ? s.com.map((v) => v * scale) : null,
    trans: s.trans ? s.trans.map((v) => v * scale) : null,
    S: s.S ? Float32Array.from(s.S, (v) => v * scale) : null,
  }));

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
  // Spine joints (MHR skeleton), when the body model provided them
  const hasSpine = samples.filter((s) => s.ok && s.S).length >= Math.max(3, 0.5 * samples.filter((s) => s.ok).length);
  const Sf = hasSpine ? SPINE_JOINTS.map((_, k) => [0, 1, 2].map((a) => {
    const local = filt(samples.map((s) => (s.ok && s.S ? s.S[k * 3 + a] - tr(s, a) : NaN)));
    return local.map((v, i) => v + transCols[a][i]);
  })) : null;
  const validCount = samples.filter((s) => s.ok).length;

  // 2. world frame from quiet standing
  const [qs, qe] = quietWindow(times, events);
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
  const SW = hasSpine ? times.map((_, i) => Sf.map((col) => toWorld([col[0][i], col[1][i], col[2][i]]))) : null;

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
    const L5 = hasSpine ? SW[i][SP.s0] : lerp(hipC, shoC, l5Ratio);
    l5.push(L5);
    segPos.head.push(mid(w[K.lEar], w[K.rEar]));
    segPos.trunk.push(lerp(L5, shoC, TRUNK_ABOVE_L5_COM));
    if (hasSpine) {
      segPos.midTrunkAxis = segPos.midTrunkAxis || []; segPos.upTrunkAxis = segPos.upTrunkAxis || [];
      segPos.midTrunkAxis.push(lerp(SW[i][SP.s2], SW[i][SP.s1], MPT_COM_FROM_TOP));
      segPos.upTrunkAxis.push(lerp(SW[i][SP.neck], SW[i][SP.s2], UPT_COM_FROM_TOP));
    }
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
  // Segmented trunk: the skeleton's spine joints run along the back, so each trunk segment's CoM is moved forward
  // (perpendicular to the segment, in the pelvis sagittal plane) by the distance that, while standing quietly, puts
  // it on the hip-centre -> shoulder-centre line used by the rigid model.
  if (hasSpine) {
    const normalOf = (a, b, i) => { const ax = unit(sub(b, a)); return unit(cross(ax, cross(heading[i], Y))); };
    const offsets = {};
    for (const [name, a, b] of [["midTrunk", SP.s1, SP.s2], ["upTrunk", SP.s2, SP.neck]]) {
      let sum = 0, c = 0;
      for (let i = qr[0]; i <= qr[1]; i++) {
        const w = W[i];
        const hipC = mid(w[K.lHip], w[K.rHip]), shoC = mid(w[K.lSho], w[K.rSho]);
        const p = segPos[name + "Axis"][i];
        const u = unit(sub(shoC, hipC));
        const onLine = add(hipC, scl(u, dot(sub(p, hipC), u)));
        sum += dot(sub(onLine, p), normalOf(SW[i][a], SW[i][b], i)); c++;
      }
      offsets[name] = c ? sum / c : 0;
      segPos[name] = segPos[name + "Axis"].map((p, i) => add(p, scl(normalOf(SW[i][a], SW[i][b], i), offsets[name])));
    }
    segPos.trunkOffsets = offsets;
  }
  const bm = o.bodyMassKg;
  const trunkSegs = hasSpine ? [["midTrunk", S.midTrunk], ["upTrunk", S.upperTrunk]] : [["trunk", S.upperTrunk + S.midTrunk]];
  const segList = [
    ["head", S.head], ...trunkSegs,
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
    // Spine (sagittal angles from vertical, forward +): pelvis = pelvis root -> spine0, lumbar = spine0 -> spine2,
    // thoracic = spine2 -> neck. Relative angles are made zero at quiet standing below.
    let spine = null;
    if (hasSpine) {
      const sw = SW[i];
      const pel = sagAngle(sub(sw[SP.s0], sw[SP.pelvis]), f);
      const lum = sagAngle(sub(sw[SP.s2], sw[SP.s0]), f);
      const tho = sagAngle(sub(sw[SP.neck], sw[SP.s2]), f);
      spine = { pel, lum, tho, thigh: (thighL + thighR) / 2, hipPL: pel - thighL, hipPR: pel - thighR, lumRel: lum - pel, thoRel: tho - lum, pts: sw };
    }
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
    // Body + box CoM while the box is held (box CoM taken at the middle of the hands)
    const comTotal = holding ? scl(add(scl(com[i], bm), scl(segPos.grip[i], boxMass)), 1 / (bm + boxMass)) : com[i];
    frames.push({
      t: times[i],
      ok: samples[i].ok,
      trunkFlex, trunkLat,
      hipFlexL: pelvisTrunk - thighL, hipFlexR: pelvisTrunk - thighR,
      kneeFlexL: shankL - thighL, kneeFlexR: shankR - thighR,
      shankL, shankR,
      com: com[i], comVel: comVel[i], comRel: comRel[i], comTotal,
      l5: l5[i],
      grip: segPos.grip[i],
      gripDistH: Math.hypot(dot(gripH, f), dot(gripH, r)),   // horizontal hands -> L5/S1 distance
      mExt: dot(M, r), mLat: dot(M, f), mTwist: M[1],
      holding,
      heading: f,
      joints: w,
      spine,
    });
  }

  // Segmented-trunk angles relative to quiet standing, and each part's share of the upper-trunk inclination:
  //   d(thoracic segment inclination) = d(thigh) + d(hip: pelvis on femur) + d(lumbar) + d(thoracic), exactly.
  if (hasSpine) {
    const base = {};
    for (const k of ["pel", "lum", "tho", "thigh", "hipPL", "hipPR", "lumRel", "thoRel"]) {
      let sum = 0, c = 0;
      for (let i = qr[0]; i <= qr[1]; i++) { sum += frames[i].spine[k]; c++; }
      base[k] = sum / c;
    }
    for (const fr of frames) {
      const sp = fr.spine;
      const d = (k) => sp[k] - base[k];
      const parts = { thigh: d("thigh"), hip: (d("hipPL") + d("hipPR")) / 2, lumbar: d("lumRel"), thoracic: d("thoRel") };
      const total = d("tho");
      Object.assign(fr, {
        pelvicTilt: d("pel"), lumbarFlex: d("lumRel"), thoracicFlex: d("thoRel"),
        hipFlexL: d("hipPL"), hipFlexR: d("hipPR"),
        upperTrunkIncl: total, lumbarIncl: sp.lum, thoracicIncl: sp.tho,
        contrib: parts,
        share: total >= MIN_INCLINATION_FOR_SHARE ? {
          thigh: 100 * parts.thigh / total, hip: 100 * parts.hip / total, lumbar: 100 * parts.lumbar / total, thoracic: 100 * parts.thoracic / total,
        } : null,
      });
    }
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
      kneeFlexL: fr.kneeFlexL, kneeFlexR: fr.kneeFlexR, mExt: fr.mExt, comY: fr.com[1], comTotalY: fr.comTotal[1], gripDistH: fr.gripDistH,
      pelvicTilt: fr.pelvicTilt, lumbarFlex: fr.lumbarFlex, thoracicFlex: fr.thoracicFlex, upperTrunkIncl: fr.upperTrunkIncl,
      contrib: fr.contrib, share: fr.share };
  }
  return {
    frames, frame, sway, phases, whole, markers,
    quietRange: [times[qr[0]], times[qr[1]]],
    validRatio: validCount / n,
    scale, statureM: stature, hasSpine, trunkOffsets: segPos.trunkOffsets || null,
    settings: { fs, heightM: o.heightM > 0 ? o.heightM : null, cutoffHz: o.cutoffHz, transCutoffHz: transFc, bodyMassKg: bm, boxMassKg: boxMass, boxFrom: o.boxFrom, boxTo: o.boxTo, sex, l5Ratio },
    smoothedTrans: transCols,
  };
}

/** Quiet-standing window: 安静立位 -> 前屈開始, else the first 0.5 s. */
function quietWindow(times, events) {
  const qs = Number.isFinite(events.rest) ? events.rest : times[0];
  const qe = Number.isFinite(events.flexStart) ? events.flexStart : qs + 0.5;
  return [qs, qe];
}

/** Median standing height of the mesh (sole to top of head, along the body axis) during quiet standing. */
export function estimateStature(samples, times, events) {
  const [qs, qe] = quietWindow(times, events);
  let v = samples.filter((s) => s.ok && s.stature > 0 && s.t >= qs - 1e-9 && s.t <= qe + 1e-9).map((s) => s.stature);
  if (v.length < 3) v = samples.slice(0, 15).filter((s) => s.ok && s.stature > 0).map((s) => s.stature);
  if (!v.length) return null;
  v.sort((a, b) => a - b);
  return v[Math.floor(v.length / 2)];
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
    maxPelvicTilt: frames[r[0]].spine ? pick("pelvicTilt") : null,
    maxLumbarFlex: frames[r[0]].spine ? pick("lumbarFlex") : null,
    maxThoracicFlex: frames[r[0]].spine ? pick("thoracicFlex") : null,
    maxHipFlexL: pick("hipFlexL"), maxHipFlexR: pick("hipFlexR"),
    maxKneeFlexL: pick("kneeFlexL"), maxKneeFlexR: pick("kneeFlexR"),
    peakMExt: peakExt, peakMExtPerKg: peakExt / bm,
    peakMLatAbs: Math.max(pick("mLat"), -pick("mLat", Math.min)),
    peakMTwistAbs: Math.max(pick("mTwist"), -pick("mTwist", Math.min)),
    comRangeAP: comAP[1] - comAP[0], comRangeML: comML[1] - comML[0], comRangeV: comY[1] - comY[0],
    minComY: comY[0],
    ...(() => {   // body + box CoM displacement (same as the body's when no box is held)
      let a = [Infinity, -Infinity], m = [Infinity, -Infinity], v = [Infinity, -Infinity];
      for (let i = r[0]; i <= r[1]; i++) {
        const c = frames[i].comTotal;
        a = [Math.min(a[0], c[0]), Math.max(a[1], c[0])]; v = [Math.min(v[0], c[1]), Math.max(v[1], c[1])]; m = [Math.min(m[0], c[2]), Math.max(m[1], c[2])];
      }
      return { comTotalRangeAP: a[1] - a[0], comTotalRangeML: m[1] - m[0], comTotalRangeV: v[1] - v[0] };
    })(),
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
