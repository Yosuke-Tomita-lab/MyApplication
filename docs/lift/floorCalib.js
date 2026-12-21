/**
 * Floor calibration from a taped rectangle of known size on the floor (optional).
 *
 * The user clicks the rectangle's four corners in the front video, in order: 1 -> 2 along the "length" (the walkway),
 * 2 -> 3 along the "width", then 4. With the camera model the body estimator uses (principal point at the image
 * centre, focal length f), the homography floor -> image gives the floor plane in camera coordinates
 * (OpenCV: x right, y down, z away from the camera, metres). The analysis then puts the feet on that plane frame by
 * frame, which fixes the distance from the camera (and so the depth error and the height drift), and uses the
 * plane's normal as "up".
 *
 * Camera height and angle come out of the calibration; nothing about the camera has to be measured.
 */

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => Math.hypot(a[0], a[1], a[2]);
const unit = (a) => { const n = norm(a) || 1; return [a[0] / n, a[1] / n, a[2] / n]; };
const scl = (a, s) => [a[0] * s, a[1] * s, a[2] * s];

/** Solve A x = b (n x n) by Gaussian elimination with partial pivoting. */
function solve(A, b) {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((r, i) => r[n] / r[i]);
}

/** Homography (3x3, h33 = 1) mapping src[i] = [x, y] to dst[i] = [u, v], from four point pairs. */
export function homography(src, dst) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  const h = solve(A, b);
  return h ? [[h[0], h[1], h[2]], [h[3], h[4], h[5]], [h[6], h[7], 1]] : null;
}

/**
 * @param {object} c { pts: [[u, v] x4] in video pixels (top-left origin), W, H, focal (px), lengthM, widthM }
 * @returns null when the input is incomplete or degenerate, else
 *   { n, c0 }: floor plane n.X + c0 = 0 in camera coordinates, n = unit normal pointing up (toward the camera),
 *   c0 = camera height above the floor (m); plus axes, corners, cameraHeightM, tiltDeg (camera axis below horizontal),
 *   focalFromRectPx (focal length the rectangle implies, a check on the assumed one), reprojErrPx.
 */
export function calibrateFloor(c) {
  if (!c || !c.pts || c.pts.length !== 4 || !(c.lengthM > 0) || !(c.widthM > 0) || !(c.focal > 0)) return null;
  const L = c.lengthM, Wd = c.widthM, f = c.focal;
  const floor = [[0, 0], [L, 0], [L, Wd], [0, Wd]];
  const img = c.pts.map(([u, v]) => [u - c.W / 2, v - c.H / 2]);   // principal point at the image centre
  const Hm = homography(floor, img);
  if (!Hm) return null;
  const col = (j) => [Hm[0][j] / f, Hm[1][j] / f, Hm[2][j]];       // K^-1 h_j
  let h1 = col(0), h2 = col(1), h3 = col(2);
  const lam = 2 / (norm(h1) + norm(h2));
  let r1 = scl(h1, lam), r2 = scl(h2, lam), t = scl(h3, lam);
  if (t[2] < 0) { r1 = scl(r1, -1); r2 = scl(r2, -1); t = scl(t, -1); }   // the rectangle is in front of the camera
  // nearest orthonormal pair (bisector method)
  const a = unit([r1[0] + r2[0], r1[1] + r2[1], r1[2] + r2[2]]), b = unit(sub(r1, r2));
  const e1 = unit([a[0] + b[0], a[1] + b[1], a[2] + b[2]]), e2 = unit(sub(a, b));
  let n = unit(cross(e1, e2));
  if (dot(n, t) > 0) n = scl(n, -1);   // up = toward the camera: the camera (origin) is above the floor
  const c0 = -dot(n, t);               // n.X + c0 = 0 on the floor; c0 = camera height
  if (!(c0 > 0)) return null;
  const corner = (x, y) => [t[0] + e1[0] * x + e2[0] * y, t[1] + e1[1] * x + e2[1] * y, t[2] + e1[2] * x + e2[2] * y];
  const corners = floor.map(([x, y]) => corner(x, y));
  let err = 0;
  corners.forEach((p, i) => { err = Math.max(err, Math.hypot(f * p[0] / p[2] - img[i][0], f * p[1] / p[2] - img[i][1])); });
  // focal length implied by the rectangle (orthogonality of the floor axes), when the view allows it
  const h = (i, j) => Hm[i][j];
  const f2 = -(h(0, 0) * h(0, 1) + h(1, 0) * h(1, 1)) / (h(2, 0) * h(2, 1));
  // camera axis (0, 0, 1) against the floor: angle below horizontal
  const tiltDeg = Math.asin(Math.max(-1, Math.min(1, -n[2]))) * 180 / Math.PI;
  return {
    n, c0, axisLength: e1, axisWidth: e2, corners,
    cameraHeightM: c0, tiltDeg, focalPx: f,
    focalFromRectPx: Number.isFinite(f2) && f2 > 0 ? Math.sqrt(f2) : null,
    reprojErrPx: err,
  };
}
