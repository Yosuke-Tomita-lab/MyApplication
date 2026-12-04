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
 *   - estimated GRF (no force plate) and joint loads (shoulder, elbow, hip, knee, ankle; Nm/kg): see the block
 *     "Ground reaction force and joint loads" below
 *   - whole-body CoM = volume centroid of the mesh (uniform density); while the box is held, also the body + box
 *     CoM with the box's mass 20 cm below the middle of the hands. Sway during quiet standing uses the CoM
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

/** MHR70 keypoint names (sam-3d-body metadata/mhr70.py), index = keypoint index. */
export const MHR70_NAMES = [
  "nose", "left-eye", "right-eye", "left-ear", "right-ear", "left-shoulder",
  "right-shoulder", "left-elbow", "right-elbow", "left-hip", "right-hip", "left-knee",
  "right-knee", "left-ankle", "right-ankle", "left-big-toe-tip", "left-small-toe-tip", "left-heel",
  "right-big-toe-tip", "right-small-toe-tip", "right-heel", "right-thumb-tip", "right-thumb-first-joint", "right-thumb-second-joint",
  "right-thumb-third-joint", "right-index-tip", "right-index-first-joint", "right-index-second-joint", "right-index-third-joint", "right-middle-tip",
  "right-middle-first-joint", "right-middle-second-joint", "right-middle-third-joint", "right-ring-tip", "right-ring-first-joint", "right-ring-second-joint",
  "right-ring-third-joint", "right-pinky-tip", "right-pinky-first-joint", "right-pinky-second-joint", "right-pinky-third-joint", "right-wrist",
  "left-thumb-tip", "left-thumb-first-joint", "left-thumb-second-joint", "left-thumb-third-joint", "left-index-tip", "left-index-first-joint",
  "left-index-second-joint", "left-index-third-joint", "left-middle-tip", "left-middle-first-joint", "left-middle-second-joint", "left-middle-third-joint",
  "left-ring-tip", "left-ring-first-joint", "left-ring-second-joint", "left-ring-third-joint", "left-pinky-tip", "left-pinky-first-joint",
  "left-pinky-second-joint", "left-pinky-third-joint", "left-wrist", "left-olecranon", "right-olecranon", "left-cubital-fossa",
  "right-cubital-fossa", "left-acromion", "right-acromion", "neck",
];
/** de Leva (1996) mass fractions and CoM positions from the proximal end. */
const SEGMENTS = {
  male:   { head: 0.0694, upperTrunk: 0.1596, midTrunk: 0.1633, upperArm: 0.0271, foreArm: 0.0162, hand: 0.0061,
            upperArmCom: 0.5772, foreArmCom: 0.4574,
            thigh: 0.1416, shank: 0.0433, foot: 0.0137, thighCom: 0.4095, shankCom: 0.4459, footCom: 0.4415 },
  female: { head: 0.0668, upperTrunk: 0.1545, midTrunk: 0.1465, upperArm: 0.0255, foreArm: 0.0138, hand: 0.0056,
            upperArmCom: 0.5754, foreArmCom: 0.4559,
            thigh: 0.1478, shank: 0.0481, foot: 0.0129, thighCom: 0.3612, shankCom: 0.4416, footCom: 0.4014 },
};
/** CoM of the trunk above L5/S1 (upper + middle trunk), as a fraction of L5/S1 -> shoulder centre. */
const TRUNK_ABOVE_L5_COM = 0.6;
/** Hand CoM beyond the wrist, as a fraction of the elbow -> wrist length. */
const HAND_COM_BEYOND_WRIST = 0.25;
/** Box CoM: below the middle of the hands by this much (m, vertical); front-back and left-right at the hands. */
const BOX_BELOW_HANDS = 0.20;
const G = 9.81;

/**
 * Joints whose internal moments are reported (Nm/kg). sag = sagittal component (about the pelvis medio-lateral axis)
 * with the sign named in `pos`; mag = magnitude of the 3D net moment. kp = keypoint for the 3D view (null = L5/S1).
 */
export const LOAD_JOINTS = [
  { key: "shoulderL", label: "肩 左", kp: 5, pos: "屈曲" },
  { key: "shoulderR", label: "肩 右", kp: 6, pos: "屈曲" },
  { key: "elbowL", label: "肘 左", kp: 7, pos: "屈曲" },
  { key: "elbowR", label: "肘 右", kp: 8, pos: "屈曲" },
  { key: "l5s1", label: "L5/S1", kp: null, pos: "伸展" },
  { key: "hipL", label: "股 左", kp: 9, pos: "伸展" },
  { key: "hipR", label: "股 右", kp: 10, pos: "伸展" },
  { key: "kneeL", label: "膝 左", kp: 11, pos: "伸展" },
  { key: "kneeR", label: "膝 右", kp: 12, pos: "伸展" },
  { key: "ankleL", label: "足 左", kp: 13, pos: "底屈" },
  { key: "ankleR", label: "足 右", kp: 14, pos: "底屈" },
];
/** Left/right GRF split: moving-average window (s) that smooths the hand-over between feet during gait. */
const GRF_SHARE_SMOOTH_S = 0.1;
/**
 * A foot is taken as off the floor when it moves faster than CONTACT_SPEED (m/s, horizontal) or its sole is more than
 * STEP_HEIGHT (m) above the other foot's. The height margin is wide because the mesh can put a planted foot a few cm
 * higher than the other while the trunk is bent.
 */
const STEP_HEIGHT = 0.08, CONTACT_SPEED = 0.8;

/** MHR skeleton joints used for the spine (index into the 127-joint skeleton), in the order stored per sample. */
export const SPINE_JOINTS = [1, 34, 35, 36, 37, 110];   // pelvis, spine0 (~L5/S1), spine1 (~L3), spine2 (~T11/T12), spine3, neck (~C7)
/** Names of SPINE_JOINTS for output. */
export const SPINE_NAMES = ["pelvis", "spine0", "spine1", "spine2", "spine3", "neck-skel"];
const SP = { pelvis: 0, s0: 1, s1: 2, s2: 3, s3: 4, neck: 5 };
/** de Leva mid trunk (xiphoid -> omphalion) CoM: 45.02% from xiphoid; upper trunk (suprasternale -> xiphoid): 50.66%. */
const MPT_COM_FROM_TOP = 0.4502, UPT_COM_FROM_TOP = 0.5066;
/** Shares of the trunk inclination are given once the upper trunk has inclined at least this much (deg). */
const MIN_INCLINATION_FOR_SHARE = 30;

/** Foot keypoints used for floor contact: big toe, small toe, heel (left, right). */
const FOOT_POINTS = [15, 16, 17, 18, 19, 20];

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
/** Rotation matrix (row-major 3x3) turning unit vector a onto unit vector b. */
const rotBetween = (a, b) => {
  const v = cross(a, b), c = dot(a, b), k = 1 / (1 + c);
  return [[1 - (v[1] * v[1] + v[2] * v[2]) * k, -v[2] + v[0] * v[1] * k, v[1] + v[0] * v[2] * k],
          [v[2] + v[0] * v[1] * k, 1 - (v[0] * v[0] + v[2] * v[2]) * k, -v[0] + v[1] * v[2] * k],
          [-v[1] + v[0] * v[2] * k, v[0] + v[1] * v[2] * k, 1 - (v[0] * v[0] + v[1] * v[1]) * k]];
};
const mulR = (R, p) => [R[0][0] * p[0] + R[0][1] * p[1] + R[0][2] * p[2], R[1][0] * p[0] + R[1][1] * p[1] + R[1][2] * p[2], R[2][0] * p[0] + R[2][1] * p[1] + R[2][2] * p[2]];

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
  // With a floor calibration (taped rectangle), the distance from the camera comes from the floor instead: each frame
  // the body (its size set by the height) is moved along the camera ray through its root until the lowest foot
  // point touches the floor. The rectangle also gives the focal length; the body, estimated with the estimator's
  // focal f0, keeps its pixel position and is turned by the change in the viewing ray.
  const fl = o.floor && o.floor.n && o.floor.c0 > 0 && o.floor.f0 > 0 && o.floor.f1 > 0 ? o.floor : null;
  const meshRot = fl ? new Array(rawSamples.length).fill(null) : null;
  const samples = fl ? rawSamples.map((s, i) => {
    if (!s.trans || !s.J) return s;
    const T = s.trans;
    const d0 = unit(T);
    const d1 = unit([T[0] * fl.f0 / fl.f1, T[1] * fl.f0 / fl.f1, T[2]]);
    const R = rotBetween(d0, d1);
    meshRot[i] = R;
    const loc = (p) => scl(mulR(R, sub(p, T)), scale);
    let minH = Infinity;
    for (const k of FOOT_POINTS) minH = Math.min(minH, dot(fl.n, loc([s.J[k * 3], s.J[k * 3 + 1], s.J[k * 3 + 2]])));
    const kk = -(fl.c0 + minH) / dot(fl.n, d1);
    const T1 = scl(d1, kk);
    const map = (arr) => { const out = new Float32Array(arr.length); for (let j = 0; j < arr.length; j += 3) out.set(add(T1, loc([arr[j], arr[j + 1], arr[j + 2]])), j); return out; };
    return { ...s, J: map(s.J), S: s.S ? map(s.S) : null, com: s.com ? add(T1, loc(s.com)) : null, trans: T1 };
  }) : scale === 1 ? rawSamples : rawSamples.map((s) => ({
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
  const up = fl ? fl.n : unit(upSum);
  const left0 = sub(leftSum, scl(up, dot(leftSum, up)));
  const fwd = unit(cross(left0, up));
  const right = unit(cross(fwd, up));
  const ankMean = scl(ankSum, 1 / cnt);
  let minFoot = Infinity;
  for (let i = qr[0]; i <= qr[1]; i++) {
    for (const k of [K.lHeel, K.rHeel, K.lToe, K.rToe, K.lAnk, K.rAnk]) minFoot = Math.min(minFoot, dot(jc(k, i), up));
  }
  const origin = fl ? sub(ankMean, scl(up, dot(ankMean, up) + fl.c0)) : sub(ankMean, scl(up, dot(ankMean, up) - minFoot));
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
    const boxPos = [segPos.grip[i][0], segPos.grip[i][1] - BOX_BELOW_HANDS, segPos.grip[i][2]];
    if (holding) {
      const a = segAcc.grip[i];
      M = add(M, cross(sub(boxPos, l5[i]), scl([a[0], a[1] + G, a[2]], boxMass)));   // same acceleration as the hands
    }
    const gripH = sub(segPos.grip[i], l5[i]);
    // Body + box CoM while the box is held (box CoM 20 cm below the middle of the hands)
    const comTotal = holding ? scl(add(scl(com[i], bm), scl(boxPos, boxMass)), 1 / (bm + boxMass)) : com[i];
    frames.push({
      t: times[i],
      ok: samples[i].ok,
      trunkFlex, trunkLat,
      hipFlexL: pelvisTrunk - thighL, hipFlexR: pelvisTrunk - thighR,
      kneeFlexL: shankL - thighL, kneeFlexR: shankR - thighR,
      shankL, shankR,
      com: com[i], comVel: comVel[i], comRel: comRel[i], comTotal,
      l5: l5[i],
      grip: segPos.grip[i], box: boxPos,
      gripDistH: Math.hypot(dot(gripH, f), dot(gripH, r)),   // horizontal hands -> L5/S1 distance
      mExt: dot(M, r), mLat: dot(M, f), mTwist: M[1],
      holding,
      heading: f,
      joints: w,
      spine,
    });
  }

  // Ground reaction force and joint loads (estimates; no force plate).
  //  Total GRF from Newton's law on the body (mesh CoM) and the held box: F = m_body (a_CoM + g) + m_box (a_hands + g).
  //  All accelerations are relative to the supporting foot (cancels the camera-distance jitter). Only the vertical
  //  component is used; each foot's force points at the body + box CoM. Centre of pressure (CoP) under the
  //  body + box CoM (quasi-static). Left/right split: lever rule along the line between the feet (static two-support
  //  equilibrium), one foot only when the other is off the floor (sole higher or moving fast, as in a step), and a 0.1 s moving
  //  average so the load passes smoothly from foot to foot. Each foot's CoP lies within that foot (heel..toe).
  //  Lower limbs bottom-up (foot, shank, thigh; de Leva) with that foot's GRF; arms top-down (hand, forearm, upper arm)
  //  with half of the box at each hand. M_joint = sum (r_i - r_j) x m_i (a_i + g) - (CoP - r_j) x F. Segment angular
  //  momentum is ignored, as in the L5/S1 model.
  {
    const legSeg = (side) => {
      const hip = side === "L" ? K.lHip : K.rHip, knee = side === "L" ? K.lKnee : K.rKnee, ank = side === "L" ? K.lAnk : K.rAnk;
      const heel = side === "L" ? K.lHeel : K.rHeel, toe = side === "L" ? K.lToe : K.rToe;
      return { hip, knee, ank, heel, toe,
        thigh: W.map((w) => lerp(w[hip], w[knee], S.thighCom)),
        shank: W.map((w) => lerp(w[knee], w[ank], S.shankCom)),
        foot: W.map((w) => lerp(w[heel], w[toe], S.footCom)) };
    };
    const legs = { L: legSeg("L"), R: legSeg("R") };
    for (const lg of Object.values(legs)) { lg.aThigh = accel(lg.thigh); lg.aShank = accel(lg.shank); lg.aFoot = accel(lg.foot); }
    const footCenter = (lg, i) => mid(W[i][lg.heel], W[i][lg.toe]);
    const vFootL = velo(W.map((_, i) => footCenter(legs.L, i))), vFootR = velo(W.map((_, i) => footCenter(legs.R, i)));
    const aCom = accel(com);
    // 1) support (which feet are on the floor)
    const support = [];
    for (let i = 0; i < n; i++) {
      const w = W[i];
      const lowL = Math.min(w[K.lHeel][1], w[K.lToe][1]), lowR = Math.min(w[K.rHeel][1], w[K.rToe][1]);
      const floorY = Math.min(lowL, lowR);
      let sup = "double";
      {   // a foot is in the air when its sole is above the other's or it moves fast (stepping, walking)
        const sp = (v) => Math.hypot(v[0], v[2]);
        const cL = lowL - floorY < STEP_HEIGHT && sp(vFootL[i]) < CONTACT_SPEED;
        const cR = lowR - floorY < STEP_HEIGHT && sp(vFootR[i]) < CONTACT_SPEED;
        if (cL && !cR) sup = "L"; else if (cR && !cL) sup = "R";
      }
      support.push(sup);
    }
    // Refine each step with kinematic gait events (Zeni et al. 2008): the foot leaves the floor when its toe is furthest
    // behind the CoM (toe-off) and lands when its heel is furthest ahead (heel strike). The speed rule above only finds
    // the middle of a swing; low frame rates and smoothing blur its start and end.
    {
      const R = Math.max(1, Math.round(0.2 * fs));
      const air = {};
      for (const side of ["L", "R"]) {
        const lg = legs[side];
        const ahead = (k, i) => dot(sub(W[i][k], frames[i].comTotal), frames[i].heading);
        const raw = support.map((sp) => sp !== "double" && sp !== side);   // this foot taken as off the floor
        const out = new Array(n).fill(false);
        for (let a = 0; a < n; a++) {
          if (!raw[a] || (a > 0 && raw[a - 1])) continue;
          let b = a; while (b + 1 < n && raw[b + 1]) b++;
          let to = a, hs = b;
          for (let i = Math.max(0, a - R); i <= Math.min(n - 1, a + R); i++) if (ahead(lg.toe, i) < ahead(lg.toe, to)) to = i;
          for (let i = Math.max(0, b - R); i <= Math.min(n - 1, b + R); i++) if (ahead(lg.heel, i) > ahead(lg.heel, hs)) hs = i;
          if (hs - to < 2) { for (let i = a; i <= b; i++) out[i] = true; }
          else for (let i = to + 1; i < hs; i++) out[i] = true;
          a = b;
        }
        air[side] = out;
      }
      for (let i = 0; i < n; i++) support[i] = air.L[i] && !air.R[i] ? "R" : air.R[i] && !air.L[i] ? "L" : "double";
    }
    // Accelerations are taken relative to the foot (feet) on the floor. A supporting foot does not move, so this is
    // still an inertial frame, and the camera-distance jitter shared by the whole mesh cancels (as in the sway).
    const aFootL = accel(W.map((_, i) => footCenter(legs.L, i))), aFootR = accel(W.map((_, i) => footCenter(legs.R, i)));
    const aRef = support.map((sp, i) => {
      const wL = sp === "L" ? 1 : sp === "R" ? 0 : 0.5;
      return add(scl(aFootL[i], wL), scl(aFootR[i], 1 - wL));
    });
    const rel = (a, i) => sub(a, aRef[i]);
    // 2) total force, CoP, raw left share
    const Ftot = [], copT = [], shareRaw = [];
    for (let i = 0; i < n; i++) {
      const fr = frames[i], w = W[i];
      const ac = rel(aCom[i], i);
      let F = scl([ac[0], ac[1] + G, ac[2]], bm);
      if (fr.holding) { const a = rel(segAcc.grip[i], i); F = add(F, scl([a[0], a[1] + G, a[2]], boxMass)); }
      Ftot.push(F);
      const floorY = Math.min(w[K.lHeel][1], w[K.lToe][1], w[K.rHeel][1], w[K.rToe][1]);
      // CoP under the body + box CoM (quasi-static). The dynamic correction (- h F_h / F_v) is left out: from a
      // single camera it moves the CoP by about +-10 cm from frame to frame, more than the effect itself.
      const c = fr.comTotal;
      const cop = [c[0], floorY, c[2]];
      copT.push(cop);
      const sup = support[i];
      if (sup === "L") shareRaw.push(1);
      else if (sup === "R") shareRaw.push(0);
      else {
        const pL = footCenter(legs.L, i), pR = footCenter(legs.R, i);
        const d = [pL[0] - pR[0], 0, pL[2] - pR[2]];
        const dd = d[0] * d[0] + d[2] * d[2];
        shareRaw.push(dd < 0.05 * 0.05 ? 0.5 : Math.max(0, Math.min(1, ((cop[0] - pR[0]) * d[0] + (cop[2] - pR[2]) * d[2]) / dd)));
      }
    }
    // Whole-body acceleration is a second derivative of the mesh CoM; it is low-passed like the body position (2 Hz).
    {
      const cols = [0, 1, 2].map((a) => butterFiltfilt(Float64Array.from(Ftot, (F) => F[a]), fs, transFc));
      for (let i = 0; i < n; i++) Ftot[i] = [cols[0][i], cols[1][i], cols[2][i]];
    }
    const half = Math.max(0, Math.round(GRF_SHARE_SMOOTH_S * fs / 2));
    const shareL = shareRaw.map((_, i) => {
      let s = 0, c = 0;
      for (let j = Math.max(0, i - half); j <= Math.min(n - 1, i + half); j++) { s += shareRaw[j]; c++; }
      return s / c;
    });
    // 2) per-foot CoP and joint moments
    const mOf = (name) => S[name] * bm;
    const accTerm = (r, P, m, a) => cross(sub(r, P), scl([a[0], a[1] + G, a[2]], m));
    for (let i = 0; i < n; i++) {
      const fr = frames[i], w = W[i];
      const rAx = cross(fr.heading, Y);   // medio-lateral axis (right)
      const sL = shareL[i];
      const pL = footCenter(legs.L, i), pR = footCenter(legs.R, i);
      const line = lerp(pR, pL, sL);                       // where the total CoP meets the foot line
      const off = sub(copT[i], line); off[1] = 0;
      const footCop = (lg, p) => {
        const he = w[lg.heel], to = w[lg.toe];
        const ax = [to[0] - he[0], 0, to[2] - he[2]];
        const len = Math.hypot(ax[0], ax[2]) || 1;
        const u = [ax[0] / len, 0, ax[2] / len];
        const q = add(p, scl(u, dot(off, u)));            // move along the foot by the CoP's offset from the foot line
        const rel = [q[0] - he[0], 0, q[2] - he[2]];
        const along = dot(rel, u);
        const perp = sub(rel, scl(u, along));
        const a = Math.max(0, Math.min(len, along));       // keep it between heel and toe
        return [he[0] + u[0] * a + perp[0], Math.min(he[1], to[1]), he[2] + u[2] * a + perp[2]];
      };
      const copL = footCop(legs.L, pL), copR = footCop(legs.R, pR);
      // Vertical force from the CoM acceleration; each foot's force is taken to point at the body + box CoM, which
      // gives its front-back and side components (braking / push-off in gait) without the noisy horizontal acceleration.
      const c = fr.comTotal;
      const toCom = (cop, fv) => { const h = Math.max(0.3, c[1] - cop[1]); return [fv * (c[0] - cop[0]) / h, fv, fv * (c[2] - cop[2]) / h]; };
      const FL = toCom(copL, Ftot[i][1] * sL), FR = toCom(copR, Ftot[i][1] * (1 - sL));
      const F = add(FL, FR);
      const loads = {};
      const put = (key, M, sign) => { loads[key] = { sag: sign * dot(M, rAx) / bm, mag: norm(M) / bm }; };
      for (const [side, Fk, cop] of [["L", FL, copL], ["R", FR, copR]]) {
        const lg = legs[side];
        const A = w[lg.ank], Kn = w[lg.knee], H = w[lg.hip];
        const foot = [lg.foot[i], mOf("foot"), rel(lg.aFoot[i], i)], shank = [lg.shank[i], mOf("shank"), rel(lg.aShank[i], i)], thigh = [lg.thigh[i], mOf("thigh"), rel(lg.aThigh[i], i)];
        const mom = (P, segs) => {
          let M = scl(cross(sub(cop, P), Fk), -1);
          for (const [r, m, a] of segs) M = add(M, accTerm(r, P, m, a));
          return M;
        };
        put("ankle" + side, mom(A, [foot]), -1);                 // plantarflexion +
        put("knee" + side, mom(Kn, [foot, shank]), 1);          // extension +
        put("hip" + side, mom(H, [foot, shank, thigh]), -1);    // extension +
      }
      for (const side of ["L", "R"]) {
        const sho = w[side === "L" ? K.lSho : K.rSho], elb = w[side === "L" ? K.lElb : K.rElb];
        const hand = [segPos["hand" + side][i], mOf("hand"), rel(segAcc["hand" + side][i], i)];
        const fore = [segPos["fArm" + side][i], mOf("foreArm"), rel(segAcc["fArm" + side][i], i)];
        const upper = [segPos["uArm" + side][i], mOf("upperArm"), rel(segAcc["uArm" + side][i], i)];
        const segs = [hand, fore];
        if (fr.holding) segs.push([segPos["hand" + side][i], boxMass / 2, hand[2]]);
        const mom = (P, list) => list.reduce((M, [r, m, a]) => add(M, accTerm(r, P, m, a)), [0, 0, 0]);
        put("elbow" + side, mom(elb, segs), 1);                  // flexion +
        put("shoulder" + side, mom(sho, [...segs, upper]), 1);   // flexion +
      }
      loads.l5s1 = { sag: fr.mExt / bm, mag: Math.hypot(fr.mExt, fr.mLat, fr.mTwist) / bm };
      fr.loads = loads;
      fr.grf = { total: F, L: FL, R: FR, cop: copT[i], copL, copR, shareL: sL, support: support[i], bw: bm * G };
    }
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
      contrib: fr.contrib, share: fr.share, loads: fr.loads, grf: fr.grf };
  }
  return {
    frames, frame, sway, phases, whole, markers,
    quietRange: [times[qr[0]], times[qr[1]]],
    validRatio: validCount / n,
    scale, statureM: stature, hasSpine, trunkOffsets: segPos.trunkOffsets || null,
    settings: { fs, heightM: o.heightM > 0 ? o.heightM : null, cutoffHz: o.cutoffHz, transCutoffHz: transFc, bodyMassKg: bm, boxMassKg: boxMass, boxFrom: o.boxFrom, boxTo: o.boxTo, sex, l5Ratio },
    smoothedTrans: transCols, meshRot, floorUsed: !!fl,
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
