/**
 * 3D view for the lifting / carrying analyzer (Three.js r128, global THREE + THREE.OrbitControls).
 * World frame from liftAnalysis: X = forward, Y = up, Z = right, origin on the floor at the standing feet.
 */
import { K, LOAD_JOINTS } from "./liftAnalysis.js?v=20261204_11";

const BONES = [
  [K.lSho, K.rSho], [K.lHip, K.rHip],
  [K.lSho, K.lElb], [K.lElb, K.lWri], [K.rSho, K.rElb], [K.rElb, K.rWri],
  [K.lHip, K.lKnee], [K.lKnee, K.lAnk], [K.rHip, K.rKnee], [K.rKnee, K.rAnk],
  [K.lAnk, K.lHeel], [K.lAnk, K.lToe], [K.lHeel, K.lToe], [K.rAnk, K.rHeel], [K.rAnk, K.rToe], [K.rHeel, K.rToe],
];

export class LiftViewer {
  constructor(container) {
    this.container = container;
    this.result = null;
    this.mesh = null;       // { faces, frames: Int16Array[] (mm, body-local) | null[], trans: [x[], y[], z[]] }
    this.show = { mesh: true, skeleton: true, trail: true, load: true, grf: true };
    this.loadMode = "mag";
    this.loadMax = 1;
    this.index = 0;
    this.init();
  }

  init() {
    const w = this.container.clientWidth || 400, h = this.container.clientHeight || 300;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0f172a);
    this.camera = new THREE.PerspectiveCamera(45, w / h, 0.05, 80);
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(w, h);
    this.container.innerHTML = "";
    this.container.appendChild(this.renderer.domElement);
    this.controls = new THREE.OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.scene.add(new THREE.AmbientLight(0xffffff, 0.65));
    const d1 = new THREE.DirectionalLight(0xffffff, 0.8); d1.position.set(3, 5, 4); this.scene.add(d1);
    const d2 = new THREE.DirectionalLight(0x94a3b8, 0.4); d2.position.set(-3, 3, -3); this.scene.add(d2);

    const grid = new THREE.GridHelper(10, 20, 0x475569, 0x1e293b);
    this.scene.add(grid);
    const axes = new THREE.Group();
    const arrow = (dir, color, label) => {
      const a = new THREE.ArrowHelper(new THREE.Vector3(...dir), new THREE.Vector3(0, 0.002, 0), 0.4, color, 0.08, 0.05);
      a.name = label; axes.add(a);
    };
    arrow([1, 0, 0], 0xf97316, "forward");
    arrow([0, 0, 1], 0x38bdf8, "right");
    this.scene.add(axes);

    // skeleton
    const bonePos = new Float32Array(BONES.length * 6);
    const boneGeo = new THREE.BufferGeometry();
    boneGeo.setAttribute("position", new THREE.BufferAttribute(bonePos, 3));
    this.bones = new THREE.LineSegments(boneGeo, new THREE.LineBasicMaterial({ color: 0xe2e8f0 }));
    this.bones.renderOrder = 3;
    this.scene.add(this.bones);
    const trunkGeo = new THREE.BufferGeometry();
    trunkGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(8 * 3), 3));   // spine polyline
    this.trunk = new THREE.Line(trunkGeo, new THREE.LineBasicMaterial({ color: 0xfacc15 }));
    this.scene.add(this.trunk);

    const sphere = (r, color) => {
      const m = new THREE.Mesh(new THREE.SphereGeometry(r, 16, 12), new THREE.MeshBasicMaterial({ color, depthTest: false }));
      m.renderOrder = 4; this.scene.add(m); return m;
    };
    this.comDot = sphere(0.035, 0xef4444);
    this.comFloor = sphere(0.025, 0xef4444);
    this.comTotalDot = sphere(0.035, 0xf59e0b);      // body + box CoM (while the box is held)
    this.comTotalFloor = sphere(0.025, 0xf59e0b);
    this.l5Dot = sphere(0.025, 0xfacc15);
    const plGeo = new THREE.BufferGeometry();
    plGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(6), 3));
    this.comLine = new THREE.Line(plGeo, new THREE.LineDashedMaterial({ color: 0xef4444, dashSize: 0.04, gapSize: 0.03 }));
    this.scene.add(this.comLine);

    this.box = new THREE.Mesh(new THREE.BoxGeometry(0.35, 0.25, 0.45),
      new THREE.MeshStandardMaterial({ color: 0x22c55e, transparent: true, opacity: 0.35, depthWrite: false }));
    this.box.add(new THREE.LineSegments(new THREE.EdgesGeometry(this.box.geometry), new THREE.LineBasicMaterial({ color: 0x22c55e })));
    this.box.visible = false;
    this.scene.add(this.box);

    // joint loads: one sphere per joint, colour and size by |moment| (Nm/kg)
    this.loadDots = LOAD_JOINTS.map(() => {
      const m = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshBasicMaterial({ color: 0x22c55e, transparent: true, opacity: 0.85, depthTest: false }));
      m.renderOrder = 5; m.visible = false; this.scene.add(m); return m;
    });
    // estimated ground reaction force per foot (length: body weight = 0.6 m)
    this.grfArrows = [0x38bdf8, 0xf472b6].map((c) => {
      const a = new THREE.ArrowHelper(new THREE.Vector3(0, 1, 0), new THREE.Vector3(), 0.5, c, 0.07, 0.045);
      a.visible = false; this.scene.add(a); return a;
    });

    // taped floor rectangle (when the floor calibration is used)
    const frGeo = new THREE.BufferGeometry();
    frGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(5 * 3), 3));
    this.floorRect = new THREE.Line(frGeo, new THREE.LineBasicMaterial({ color: 0xfacc15 }));
    this.floorRect.visible = false;
    this.scene.add(this.floorRect);

    this.trail = null;
    this.setView("3d");

    this.ro = new ResizeObserver(() => this.onResize());
    this.ro.observe(this.container);
    const loop = () => { this.raf = requestAnimationFrame(loop); this.controls.update(); this.renderer.render(this.scene, this.camera); };
    loop();
  }

  onResize() {
    const w = this.container.clientWidth, h = this.container.clientHeight;
    if (!w || !h) return;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  /** target = middle of the CoM path so a carry trial stays in view */
  focusPoint() {
    if (!this.result) return new THREE.Vector3(0, 0.9, 0);
    const f = this.result.frames;
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const fr of f) { x0 = Math.min(x0, fr.com[0]); x1 = Math.max(x1, fr.com[0]); z0 = Math.min(z0, fr.com[2]); z1 = Math.max(z1, fr.com[2]); }
    return new THREE.Vector3((x0 + x1) / 2, 0.85, (z0 + z1) / 2);
  }

  setView(name) {
    const c = this.focusPoint();
    const d = 3.2;
    const pos = {
      "3d": [c.x + 2.2, 1.6, c.z + 2.4],
      side: [c.x, 0.95, c.z + d],          // looking from the subject's right: forward is to the right of the screen
      front: [c.x + d, 0.95, c.z],
      top: [c.x + 0.001, 4.5, c.z],
    }[name] || [c.x + 2.2, 1.6, c.z + 2.4];
    this.camera.position.set(...pos);
    this.controls.target.copy(c);
    this.controls.update();
  }

  setMeshData(faces, frames, trans) {
    this.mesh = faces && frames && frames.some(Boolean) ? { faces, frames, trans } : null;
    if (this.bodyMesh) { this.scene.remove(this.bodyMesh); this.bodyMesh.geometry.dispose(); this.bodyMesh = null; }
    if (!this.mesh) return;
    const geo = new THREE.BufferGeometry();
    geo.setIndex(new THREE.BufferAttribute(faces, 1));
    const len = frames.find(Boolean).length;
    geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(len), 3));
    const mat = new THREE.MeshStandardMaterial({ color: 0x8b7cf6, roughness: 0.55, metalness: 0.05, transparent: true, opacity: 0.5, depthWrite: false });
    this.bodyMesh = new THREE.Mesh(geo, mat);
    this.bodyMesh.renderOrder = 1;
    this.scene.add(this.bodyMesh);
  }

  /** Temporal smoothing of the displayed mesh: Gaussian over neighbouring frames, sigma in frames (0 = off). */
  setMeshSmoothing(sigmaFrames) {
    this.meshSigma = sigmaFrames > 0 ? sigmaFrames : 0;
    this.update(this.index);
  }

  smoothedVertices(i) {
    const F = this.mesh.frames;
    const sig = this.meshSigma || 0;
    if (!sig || !F[i]) return F[i];
    const R = Math.ceil(3 * sig);
    const len = F[i].length;
    if (!this.smoothBuf || this.smoothBuf.length !== len) this.smoothBuf = new Float32Array(len);
    const out = this.smoothBuf;
    out.fill(0);
    let wsum = 0;
    for (let j = Math.max(0, i - R); j <= Math.min(F.length - 1, i + R); j++) {
      if (!F[j]) continue;
      const w = Math.exp(-0.5 * ((j - i) / sig) ** 2);
      const v = F[j];
      for (let k = 0; k < len; k++) out[k] += w * v[k];
      wsum += w;
    }
    for (let k = 0; k < len; k++) out[k] /= wsum;
    return out;
  }

  setResult(result) {
    this.result = result;
    if (this.trail) { this.scene.remove(this.trail); this.trail.geometry.dispose(); this.trail = null; }
    if (!result) return;
    const pts = new Float32Array(result.frames.length * 3);
    result.frames.forEach((f, i) => pts.set(f.com, i * 3));
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pts, 3));
    this.trail = new THREE.Line(g, new THREE.LineBasicMaterial({ color: 0xf87171, transparent: true, opacity: 0.7 }));
    this.trail.visible = this.show.trail;
    this.scene.add(this.trail);
    this.setView("3d");
    this.setLoadMode(this.loadMode);
  }

  /** mode: "mag" (3D net moment) or "sag" (sagittal component); colours run from 0 to the trial's largest value. */
  setLoadMode(mode) {
    this.loadMode = mode === "sag" ? "sag" : "mag";
    let mx = 0;
    if (this.result) for (const fr of this.result.frames) for (const j of LOAD_JOINTS) mx = Math.max(mx, Math.abs(fr.loads?.[j.key]?.[this.loadMode] ?? 0));
    this.loadMax = mx > 0 ? mx : 1;
    this.update(this.index);
  }

  /** corners: four [x, y, z] world points of the floor rectangle, or null to hide it. */
  setFloorRect(corners) {
    this.floorRect.visible = !!corners;
    if (!corners) return;
    const a = this.floorRect.geometry.attributes.position;
    [...corners, corners[0]].forEach((p, k) => a.array.set([p[0], p[1] + 0.002, p[2]], k * 3));
    a.needsUpdate = true;
    this.floorRect.geometry.computeBoundingSphere();
  }

  setVisible(key, on) {
    this.show[key] = on;
    if (key === "trail" && this.trail) this.trail.visible = on;
    this.update(this.index);
  }

  update(i) {
    this.index = i;
    const r = this.result;
    if (!r || !r.frames[i]) return;
    const fr = r.frames[i];
    const J = fr.joints;
    const bp = this.bones.geometry.attributes.position;
    BONES.forEach(([a, b], k) => { bp.array.set(J[a], k * 6); bp.array.set(J[b], k * 6 + 3); });
    bp.needsUpdate = true;
    this.bones.geometry.computeBoundingSphere();
    this.bones.visible = this.show.skeleton;
    const sho = J[K.lSho].map((v, a) => (v + J[K.rSho][a]) / 2);
    const tp = this.trunk.geometry.attributes.position;
    const line = fr.spine ? fr.spine.pts : [fr.l5, sho];   // skeleton spine (pelvis .. neck), else L5/S1 -> shoulders
    line.forEach((pt, k) => tp.array.set(pt, k * 3));
    this.trunk.geometry.setDrawRange(0, line.length);
    tp.needsUpdate = true;
    this.trunk.geometry.computeBoundingSphere();
    this.trunk.visible = this.show.skeleton;

    this.comDot.position.set(...fr.com);
    this.comFloor.position.set(fr.com[0], 0.001, fr.com[2]);
    const cl = this.comLine.geometry.attributes.position;
    cl.array.set(fr.com, 0); cl.array.set([fr.com[0], 0, fr.com[2]], 3); cl.needsUpdate = true;
    this.comLine.computeLineDistances();
    this.comLine.geometry.computeBoundingSphere();
    this.l5Dot.position.set(...fr.l5);
    this.comTotalDot.visible = this.comTotalFloor.visible = fr.holding;
    if (fr.holding) {
      this.comTotalDot.position.set(...fr.comTotal);
      this.comTotalFloor.position.set(fr.comTotal[0], 0.001, fr.comTotal[2]);
    }

    LOAD_JOINTS.forEach((j, k) => {
      const dot = this.loadDots[k];
      const L = fr.loads && fr.loads[j.key];
      dot.visible = this.show.load && !!L;
      if (!dot.visible) return;
      const x = Math.min(1, Math.abs(L[this.loadMode]) / this.loadMax);
      dot.position.set(...(j.kp === null ? fr.l5 : J[j.kp]));
      dot.scale.setScalar(0.018 + 0.045 * x);
      dot.material.color.setHSL(0.33 * (1 - x), 0.9, 0.5);   // green -> yellow -> red
    });
    const g = fr.grf;
    [["L", "copL"], ["R", "copR"]].forEach(([s, c], k) => {
      const a = this.grfArrows[k];
      const F = g && g[s];
      const len = F ? Math.hypot(...F) / g.bw * 0.6 : 0;
      a.visible = this.show.grf && len > 0.02;
      if (!a.visible) return;
      a.position.set(...g[c]);
      a.setDirection(new THREE.Vector3(...F).normalize());
      a.setLength(len, Math.min(0.07, len * 0.3), 0.045);
    });

    this.box.visible = fr.holding;
    if (fr.holding) {
      this.box.position.set(...fr.box);
      this.box.rotation.set(0, -Math.atan2(fr.heading[2], fr.heading[0]), 0);
    }

    if (this.bodyMesh) {
      const v = this.smoothedVertices(i);
      this.bodyMesh.visible = this.show.mesh && !!v;
      if (v) {
        const { origin, fwd, up, right } = r.frame;
        const T = this.mesh.trans;
        const tx = T[0][i] - origin[0], ty = T[1][i] - origin[1], tz = T[2][i] - origin[2];
        const out = this.bodyMesh.geometry.attributes.position.array;
        const sc = 0.001 * (this.mesh.scale || 1);   // mm -> m, times the height scale
        const R = this.mesh.rot && this.mesh.rot[i];  // floor calibration: turn of the viewing ray
        for (let k = 0; k < v.length; k += 3) {
          let px = v[k] * sc, py = v[k + 1] * sc, pz = v[k + 2] * sc;
          if (R) { const qx = R[0][0] * px + R[0][1] * py + R[0][2] * pz, qy = R[1][0] * px + R[1][1] * py + R[1][2] * pz; pz = R[2][0] * px + R[2][1] * py + R[2][2] * pz; px = qx; py = qy; }
          const x = px + tx, y = py + ty, z = pz + tz;
          out[k] = x * fwd[0] + y * fwd[1] + z * fwd[2];
          out[k + 1] = x * up[0] + y * up[1] + z * up[2];
          out[k + 2] = x * right[0] + y * right[1] + z * right[2];
        }
        this.bodyMesh.geometry.attributes.position.needsUpdate = true;
        this.bodyMesh.geometry.computeVertexNormals();
        this.bodyMesh.geometry.computeBoundingSphere();
      }
    }
  }
}
