/**
 * What Agent Smith's moves add around him: the power-up's aura and shockwave, the copies of him
 * for running sub-agents, the aura levels on the floor, the commit graph, the packet he throws,
 * the shield, the key, the breathing rings, the mic he sings into, stars, sweat, notes and sparks.
 *
 * Every part is made the first time a move needs it, so a companion that never plays a move costs
 * nothing extra; everything made is taken off and disposed when he rests for a while after his
 * moves (`PROPS_IDLE_MS`) and with him. All shapes are generated in code (no
 * texture or model files). The poses themselves are `moves.ts`.
 */
import { AdditiveBlending, BoxGeometry, CanvasTexture, CircleGeometry, Color, CylinderGeometry, DoubleSide, Group, Mesh, MeshBasicMaterial, MeshStandardMaterial, PlaneGeometry, ShaderMaterial, SphereGeometry, Sprite, SpriteMaterial, TorusGeometry, Vector3 } from 'three';
import type { Object3D, Scene } from 'three';
import { MOVE_SECONDS, clamp, ease, easeOutBack, env } from './moves';
import type { MoveName } from './moves';
import { Particles } from './particles';
import type { ParticleKind, TextureBank } from './particles';

/** The parts of the character the props hang on, and what they may ask of him. */
export interface Rig {
  scene: Scene;
  buddy: Group;
  torso: Group;
  handR: Group;
  /** The bulb on the antenna: the power-up's sparks gather there. */
  bulb: Object3D;
  /** The textures of his own particles, shared. */
  bank: TextureBank;
  /** A wobble of the body (positive: stretch, negative: squash). */
  impulse(v: number): void;
  /** Change his colour now (the colour sweep does it halfway round). */
  applyAccent(color: string | undefined): void;
}

/** What one frame shows. */
export interface PropFrame {
  /** The renderer's own clock, in seconds. */
  t: number;
  dt: number;
  move: MoveName | undefined;
  /** Seconds since the move started; -1 without one. */
  mu: number;
  /** His colour now. */
  accent: string;
  /** Where a colour sweep goes: the colour to draw, and the accent to apply (undefined: his own teal). */
  sweep: { color: string; accent: string | undefined } | undefined;
  /** 0, 1 (3+ agents) or 2 (6+ agents). */
  aura: number;
  /** Copies beside him, 0 to 4. */
  clones: number;
  /** 0..1: how far he is into singing. */
  sing: number;
  /** 0..1: the voice level while he sings. */
  level: number;
}

const CONFETTI = ['#ff9ad5', '#ffd166', '#7df29a', '#6cc8ff', '#a394ff', '#ffffff'];
const WHITE = new Color('#ffffff');
/** Where the copies stand, left and right of him, in the order they come out. */
const GHOST_X = [-1.95, 1.95, -3.05, 3.05];
const MAX_GHOSTS = GHOST_X.length;
/** The second particle pool: only the moves draw from it. */
const FX_POOL = 48;

const rand = (lo: number, hi: number): number => lo + Math.random() * (hi - lo);
const lerp = (a: number, b: number, k: number): number => a + (b - a) * k;
/** A pop that overshoots and settles, starting at `at` and taking `len` seconds. */
const popAt = (u: number, at: number, len: number, max: number): number => clamp(easeOutBack((u - at) / len), 0, max);

/** Marks a part as a prop: a copy of him (an afterimage) never shows it. */
const prop = <T extends Object3D>(o: T): T => {
  o.userData.prop = true;
  return o;
};

/** Copies pose and visibility from him to an afterimage, node by node (the copy was cloned from him, so the trees match). */
function syncPose(from: Object3D, to: Object3D): void {
  to.position.copy(from.position);
  to.rotation.copy(from.rotation);
  to.scale.copy(from.scale);
  to.visible = from.visible && !from.userData.prop;
  if (!to.visible) return;
  for (let i = 0; i < from.children.length && i < to.children.length; i++) syncPose(from.children[i], to.children[i]);
}

const additive = (color: string) => new MeshBasicMaterial({ color, transparent: true, opacity: 0, depthWrite: false, blending: AdditiveBlending });

/** The power-up's flare: three shells of light that ripple upwards like flames. */
const FLARE_VERTEX =
  'uniform float time; varying vec3 vN; varying vec3 vV; varying float vY; void main(){ vec3 p = position; float up = max(p.y, 0.0); p.xz *= 1.0 - up * up * 0.55; p.y += up * up * 0.55 + sin(p.x * 7.0 + time * 13.0) * 0.05 * up + sin(p.z * 9.0 - time * 17.0) * 0.035 * up; vY = position.y; vec4 mv = modelViewMatrix * vec4(p, 1.0); vN = normalize(normalMatrix * normal); vV = normalize(-mv.xyz); gl_Position = projectionMatrix * mv; }';
const FLARE_FRAGMENT =
  'uniform vec3 color; uniform float power; uniform float strength; varying vec3 vN; varying vec3 vV; varying float vY; void main(){ float r = pow(1.0 - max(abs(dot(vN, vV)), 0.0), power); float rise = smoothstep(-1.0, 0.1, vY); gl_FragColor = vec4(color * (0.4 + r), (0.04 + r * 1.2) * strength * rise); }';

export class MoveProps {
  private readonly disposables: { dispose(): void }[] = [];
  private readonly attached: Object3D[] = [];
  private readonly v = new Vector3();
  private readonly release = new Vector3();
  /** Next time each repeating emitter may fire (see `due`). */
  private readonly timers = new Map<string, number>();
  private t = 0;
  /** `mu` of the previous frame, to see a moment being crossed; -1 when no move played. */
  private movePrev = -1;
  private flareK = 0;
  private levelK = 0;
  private level2K = 0;
  private shock = { at: -9, x: 0, y: -0.98, from: 0.6, to: 3.6, color: new Color() };

  private _fx?: Particles;
  private _flare?: { shells: Mesh[]; mats: ShaderMaterial[] };
  private _shock?: { mesh: Mesh; mat: MeshBasicMaterial };
  private _rings?: { r: Mesh; m: MeshBasicMaterial }[];
  private _shield?: { g: Group; fill: MeshBasicMaterial; rim: MeshBasicMaterial; ripple: Mesh; rippleMat: MeshBasicMaterial };
  private _floor?: { glow: Mesh; mat: MeshBasicMaterial; rings: { r: Mesh; m: MeshBasicMaterial }[]; orbs: { o: Mesh; m: MeshBasicMaterial }[] };
  private _graph?: { g: Group; oldMat: MeshBasicMaterial; newMat: MeshBasicMaterial; newDot: Mesh; line2: Mesh; pulse: Mesh; pulseMat: MeshBasicMaterial };
  private _mic?: { g: Group; head: Mesh; ringMat: MeshBasicMaterial; glow: Mesh; glowMat: MeshBasicMaterial };
  private _packet?: { g: Group; mat: MeshBasicMaterial };
  private _key?: Sprite;
  private _sweat?: Sprite;
  private _stars?: { ring: Group; sprites: Sprite[] };
  private readonly ghosts: { g: Group; mat: MeshBasicMaterial; v: number }[] = [];

  constructor(private readonly rig: Rig) {}

  /** Live particles of the moves' own pool (the frame loop keeps running while there are any). */
  get active(): number {
    return this._fx?.active ?? 0;
  }

  /** Whether anything of the moves is still on screen. */
  get showing(): boolean {
    return this.active > 0 || this.flareK > 0.01 || this.levelK > 0.01 || this.level2K > 0.01 || this.ghosts.some((g) => g.v > 0.01) || this.t - this.shock.at < 0.55;
  }

  /** Whether a copy of him is out (or on its way back). */
  get ghostsOut(): boolean {
    return this.ghosts.some((g) => g.v > 0.01);
  }

  /** A new move starts: its one-off moments count from here. */
  restart(): void {
    this.movePrev = -1;
    this.timers.clear();
  }

  /** Puts parts on him or in the scene; `dispose` takes them off again. */
  private attach(parent: Object3D, ...parts: Object3D[]): void {
    parent.add(...parts);
    this.attached.push(...parts);
  }

  private track<T extends { dispose(): void }>(x: T): T {
    this.disposables.push(x);
    return x;
  }

  /** True at most once every `every` seconds per key. */
  private due(key: string, every: number): boolean {
    if ((this.timers.get(key) ?? 0) > this.t) return false;
    this.timers.set(key, this.t + every);
    return true;
  }

  /* ------------------------------------------------------------- parts, made on first use */

  private get fx(): Particles {
    return (this._fx ??= new Particles(this.rig.scene, FX_POOL, this.rig.bank, false));
  }

  private get flare() {
    if (this._flare) return this._flare;
    const geo = this.track(new SphereGeometry(1, 32, 24));
    const mats = [0, 1, 2].map(() =>
      this.track(
        new ShaderMaterial({ uniforms: { color: { value: new Color('#ffd166') }, power: { value: 1.8 }, strength: { value: 0 }, time: { value: 0 } }, side: DoubleSide, vertexShader: FLARE_VERTEX, fragmentShader: FLARE_FRAGMENT, transparent: true, depthWrite: false, blending: AdditiveBlending }),
      ),
    );
    const shells = mats.map((m) => {
      const mesh = prop(new Mesh(geo, m));
      mesh.visible = false;
      this.attach(this.rig.buddy, mesh);
      return mesh;
    });
    return (this._flare = { shells, mats });
  }

  private get shockRing() {
    if (this._shock) return this._shock;
    const mat = this.track(additive('#ffffff'));
    const mesh = new Mesh(this.track(new TorusGeometry(1, 0.035, 8, 48)), mat);
    mesh.rotation.x = Math.PI / 2;
    mesh.visible = false;
    this.attach(this.rig.scene, mesh);
    return (this._shock = { mesh, mat });
  }

  /** Two thin rings: the deep breath closes them in around him; the colour sweep runs one up him. */
  private get rings() {
    if (this._rings) return this._rings;
    const geo = this.track(new TorusGeometry(1, 0.028, 8, 64));
    return (this._rings = [0, 1].map(() => {
      const m = this.track(additive('#ffffff'));
      const r = new Mesh(geo, m);
      r.rotation.x = Math.PI / 2 - 0.4;
      r.visible = false;
      this.attach(this.rig.scene, r);
      return { r, m };
    }));
  }

  /** A hexagonal shield in front of him. */
  private get shield() {
    if (this._shield) return this._shield;
    const g = new Group();
    g.position.set(0.15, 0.05, 1.65);
    const fill = this.track(additive('#ff6a4d'));
    const rim = this.track(additive('#ffb199'));
    const face = new Mesh(this.track(new CircleGeometry(0.62, 6)), fill);
    face.rotation.z = Math.PI / 6;
    const edge = new Mesh(this.track(new TorusGeometry(0.62, 0.04, 6, 6)), rim);
    edge.rotation.z = Math.PI / 6;
    const rippleMat = this.track(additive('#ff8f75'));
    const ripple = new Mesh(this.track(new TorusGeometry(0.62, 0.025, 6, 6)), rippleMat);
    ripple.rotation.z = Math.PI / 6;
    g.add(face, edge, ripple);
    g.visible = false;
    this.attach(this.rig.scene, g);
    return (this._shield = { g, fill, rim, ripple, rippleMat });
  }

  /** Aura levels: a glow on the floor and a ring (3+ agents); a second ring and orbs that circle him (6+). Nothing covers him. */
  private get floor() {
    if (this._floor) return this._floor;
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const g = c.getContext('2d')!;
    const gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    gr.addColorStop(0, 'rgba(255,255,255,0.9)');
    gr.addColorStop(0.5, 'rgba(255,255,255,0.35)');
    gr.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gr;
    g.fillRect(0, 0, 128, 128);
    const mat = this.track(new MeshBasicMaterial({ map: this.track(new CanvasTexture(c)), color: '#ffffff', transparent: true, opacity: 0, depthWrite: false, blending: AdditiveBlending }));
    const glow = new Mesh(this.track(new PlaneGeometry(4.2, 4.2)), mat);
    glow.rotation.x = -Math.PI / 2;
    glow.position.y = -1.06;
    glow.visible = false;
    this.attach(this.rig.scene, glow);
    const rings = [0, 1].map((i) => {
      const m = this.track(additive('#ffffff'));
      const r = new Mesh(this.track(new TorusGeometry(1.35 + i * 0.4, 0.022, 8, 72, i ? Math.PI * 1.6 : Math.PI * 2)), m);
      r.rotation.x = Math.PI / 2;
      r.position.y = -1.02;
      r.visible = false;
      this.attach(this.rig.scene, r);
      return { r, m };
    });
    const orbGeo = this.track(new SphereGeometry(0.09, 12, 10));
    const orbs = [0, 1, 2].map(() => {
      const m = this.track(additive('#ffffff'));
      const o = new Mesh(orbGeo, m);
      o.visible = false;
      this.attach(this.rig.scene, o);
      return { o, m };
    });
    return (this._floor = { glow, mat, rings, orbs });
  }

  /** A small git graph beside his head: two old commits, and the new one that pops on. */
  private get graph() {
    if (this._graph) return this._graph;
    const g = new Group();
    g.position.set(1.9, 1.4, 0.7);
    const mat = (c: string, blend = false) => this.track(blend ? additive(c) : new MeshBasicMaterial({ color: c, transparent: true, opacity: 0, depthWrite: false }));
    const nodeGeo = this.track(new SphereGeometry(0.1, 14, 12));
    const oldMat = mat('#8a93a6');
    const newMat = mat('#7df29a');
    const d1 = new Mesh(nodeGeo, oldMat);
    const d2 = new Mesh(nodeGeo, oldMat);
    const newDot = new Mesh(nodeGeo, newMat);
    d1.position.x = -0.9;
    d2.position.x = -0.45;
    const lineGeo = this.track(new BoxGeometry(1, 0.035, 0.035));
    const line1 = new Mesh(lineGeo, oldMat);
    line1.scale.x = 0.45;
    line1.position.x = -0.675;
    const line2 = new Mesh(lineGeo, oldMat);
    const pulseMat = mat('#7df29a', true);
    const pulse = new Mesh(this.track(new TorusGeometry(0.16, 0.018, 6, 32)), pulseMat);
    g.add(d1, d2, newDot, line1, line2, pulse);
    g.visible = false;
    this.attach(this.rig.scene, g);
    return (this._graph = { g, oldMat, newMat, newDot, line2, pulse, pulseMat });
  }

  /** A handheld mic, in his right hand. */
  private get mic() {
    if (this._mic) return this._mic;
    const g = prop(new Group());
    const body = new Mesh(this.track(new CylinderGeometry(0.06, 0.045, 0.42, 14)), this.track(new MeshStandardMaterial({ color: 0x23262e, roughness: 0.5, metalness: 0.3 })));
    body.position.y = -0.02;
    const ringMat = this.track(new MeshBasicMaterial({ color: '#ffffff' }));
    const ring = new Mesh(this.track(new CylinderGeometry(0.075, 0.075, 0.04, 16)), ringMat);
    ring.position.y = 0.2;
    const head = new Mesh(this.track(new SphereGeometry(0.12, 18, 14)), this.track(new MeshStandardMaterial({ color: 0xb9bec8, roughness: 0.35, metalness: 0.6 })));
    head.position.y = 0.3;
    const glowMat = this.track(additive('#ffffff'));
    const glow = new Mesh(this.track(new SphereGeometry(0.17, 16, 12)), glowMat);
    glow.position.y = 0.3;
    g.add(body, ring, head, glow);
    g.position.set(-0.02, 0.08, 0.05);
    g.rotation.set(-0.45, 0, 0.62);
    g.visible = false;
    this.attach(this.rig.handR, g);
    return (this._mic = { g, head, ringMat, glow, glowMat });
  }

  /** The packet he throws when a push or a pull request goes out. */
  private get packet() {
    if (this._packet) return this._packet;
    const mat = this.track(additive('#ffffff'));
    const g = new Group();
    g.add(new Mesh(this.track(new BoxGeometry(0.42, 0.42, 0.42)), mat));
    g.add(new Mesh(this.track(new BoxGeometry(0.24, 0.24, 0.24)), this.track(new MeshBasicMaterial({ color: 0xffffff }))));
    g.visible = false;
    this.attach(this.rig.scene, g);
    return (this._packet = { g, mat });
  }

  private sprite(kind: ParticleKind, color: string, size: number, parent: Object3D): Sprite {
    const sp = new Sprite(this.track(new SpriteMaterial({ map: this.rig.bank.get(kind), color, transparent: true, depthWrite: false })));
    sp.scale.set(size, size, 1);
    sp.visible = false;
    this.attach(parent, sp);
    return sp;
  }

  private get key(): Sprite {
    return (this._key ??= this.sprite('key', '#ffd166', 0.5, this.rig.scene));
  }

  private get sweat(): Sprite {
    return (this._sweat ??= prop(this.sprite('drop', '#9fdcff', 0.34, this.rig.torso)));
  }

  /** Stars that circle his head after a fall, carried with the head. */
  private get stars() {
    if (this._stars) return this._stars;
    const ring = prop(new Group());
    ring.position.set(0, 1.18, 0.1);
    this.attach(this.rig.torso, ring);
    const sprites = [0, 1, 2].map((i) => {
      const sp = this.sprite('spark', '#ffe066', 0.3, ring);
      sp.position.set(Math.cos((i * Math.PI * 2) / 3) * 0.7, 0, Math.sin((i * Math.PI * 2) / 3) * 0.7);
      return sp;
    });
    return (this._stars = { ring, sprites });
  }

  /** The i-th afterimage: a copy of him in one flat colour, made the first time it is needed. */
  private ghost(i: number) {
    while (this.ghosts.length <= i) {
      const g = this.rig.buddy.clone(true);
      const mat = this.track(new MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0, depthWrite: false }));
      g.traverse((o) => {
        if ((o as Mesh).isMesh) (o as Mesh).material = mat;
      });
      g.visible = false;
      this.attach(this.rig.scene, g);
      this.ghosts.push({ g, mat, v: 0 });
    }
    return this.ghosts[i];
  }

  private startShock(x: number, y: number, from: number, to: number, color: string): void {
    void this.shockRing; // made now, so the ring is there to draw
    Object.assign(this.shock, { at: this.t, x, y, from, to });
    this.shock.color.set(color);
  }

  private burst(kind: 'spark' | 'dot', x: number, y: number, z: number, n: number, color: string, speed = 1.4, glow = true): void {
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + rand(-0.2, 0.2);
      this.fx.emit(kind, { x, y, z, vx: Math.cos(a) * speed * rand(0.6, 1.1), vy: Math.sin(a) * speed * rand(0.6, 1.1), ttl: 0.6, size: rand(0.12, 0.24), color, glow, spin: 6 });
    }
  }

  /* ------------------------------------------------------------------------------- frame */

  /** Draws everything the moves add for one frame. Call after his pose is set. */
  update(f: PropFrame): void {
    this.t = f.t;
    const { mu, dt, accent } = f;
    const name = mu >= 0 ? f.move : undefined;
    const bx = this.rig.buddy.position.x;
    const crossed = (at: number) => name !== undefined && this.movePrev < at && mu >= at;
    const between = (a: number, b: number) => name !== undefined && mu >= a && mu < b;

    this.powerUp(name, mu, dt, accent, bx, crossed, between);
    this.auraLevels(f.aura, dt, accent, bx);
    this.commit(name, mu, bx, crossed);
    this.singing(f.sing, f.level, accent);
    this.shockwave();
    this.afterimages(f.clones, dt, accent, bx);
    this.launch(name, mu, accent, crossed, between);
    this.halt(name, mu, bx, crossed, between);
    this.pocketKey(name, mu, crossed, between);
    this.breathAndSweep(name, mu, accent, f.sweep, bx, crossed, between);
    this.rewind(name, accent, bx, crossed, between);
    this.pratfall(name, mu, bx, crossed);
    this.sweatDrop(name, mu, between);
    this.dances(name, mu, accent, bx, crossed);
    this.movePrev = name ? mu : -1;
    this._fx?.update(dt);
  }

  /** Crouch, charge with crackles, burst with a ring on the floor; the flare's shells flicker round him. */
  private powerUp(name: MoveName | undefined, mu: number, dt: number, accent: string, bx: number, crossed: (at: number) => boolean, between: (a: number, b: number) => boolean): void {
    const flare = name === 'powerUp' ? env(mu, 0.05, 0.4, 0.95, 1.5) : 0;
    this.flareK = lerp(this.flareK, flare * 2.4, 1 - Math.pow(0.01, dt));
    if (this.flareK > 0.01 || this._flare) {
      const { shells, mats } = this.flare;
      shells.forEach((m, i) => {
        const on = clamp(this.flareK - i, 0, 1);
        m.visible = on > 0.01;
        if (!m.visible) return;
        const u = mats[i].uniforms;
        (u.color.value as Color).set(accent).lerp(WHITE, i === 0 ? 0.25 : 0);
        u.time.value = this.t + i * 0.7;
        u.strength.value = on * (0.8 + 0.2 * Math.sin(this.t * 23 + i * 2) + 0.12 * Math.sin(this.t * 41 + i)) * (i === 0 ? 1 : 0.7);
        const w = [1.18, 1.34, 1.5][i];
        const h = [1.14, 1.34, 1.56][i];
        m.scale.set(w * (1 + 0.03 * Math.sin(this.t * 17 + i)), h * (1 + 0.07 * Math.sin(this.t * 13 + i * 1.3)), w * (1 + 0.03 * Math.sin(this.t * 19 + i)));
        m.position.y = 0.06 + i * 0.12 + 0.05 * Math.sin(this.t * 11 + i);
      });
    }
    if (flare > 0.05 && this.due('flame', 0.016)) {
      const a = rand(-Math.PI, Math.PI);
      const r = rand(0.95, 1.3) * (1 + 0.15 * flare);
      this.fx.emit('flame', { x: bx + Math.sin(a) * r, y: rand(-0.95, 0.45), z: Math.cos(a) * 0.55 + 0.25, vy: rand(1.8, 3.0), ttl: rand(0.35, 0.55), size: rand(0.3, 0.52), grow: 0.35, color: Math.random() < 0.3 ? '#ffffff' : accent, glow: true });
    }
    if (name !== 'powerUp') return;
    if (between(0.1, 0.75) && this.due('bolt', 0.07)) {
      this.rig.bulb.getWorldPosition(this.v);
      const nearBulb = Math.random() < 0.45;
      this.fx.emit('bolt', { x: nearBulb ? this.v.x + rand(-0.25, 0.25) : bx + rand(-1.4, 1.4), y: nearBulb ? this.v.y + rand(-0.1, 0.25) : rand(-0.6, 1.2), z: 1.1, ttl: 0.1, size: rand(0.28, 0.42), color: '#eef6ff', glow: true });
    }
    if (crossed(0.66)) {
      this.startShock(bx, -0.98, 0.6, 2.9, accent);
      this.burst('spark', bx, 0.4, 1, 10, '#fff6c8', 2.4);
    }
  }

  /** On the floor: a glow and a ring at level 1; a second ring, orbs and rising sparks at level 2. */
  private auraLevels(aura: number, dt: number, accent: string, bx: number): void {
    this.levelK = lerp(this.levelK, aura >= 1 ? 1 : 0, 1 - Math.pow(0.05, dt));
    this.level2K = lerp(this.level2K, aura >= 2 ? 1 : 0, 1 - Math.pow(0.05, dt));
    if (this.levelK < 0.01 && !this._floor) return;
    const { glow, mat, rings, orbs } = this.floor;
    const t = this.t;
    const breathe = 0.85 + 0.15 * Math.sin(t * 2.4);
    glow.visible = this.levelK > 0.01;
    glow.position.x = bx;
    mat.color.set(accent);
    mat.opacity = (0.35 * this.levelK + 0.3 * this.level2K) * breathe;
    glow.scale.setScalar(0.8 + 0.25 * this.level2K);
    rings.forEach(({ r, m }, i) => {
      const on = i === 0 ? this.levelK : this.level2K;
      r.visible = on > 0.01;
      r.position.x = bx;
      r.rotation.z = (i ? -1 : 1) * t * (i ? 0.9 : 0.4);
      r.scale.setScalar(1 + 0.03 * Math.sin(t * 3 + i));
      m.color.set(accent);
      m.opacity = on * (0.75 + 0.25 * Math.sin(t * 4 + i * 2));
    });
    orbs.forEach(({ o, m }, i) => {
      o.visible = this.level2K > 0.01;
      if (!o.visible) return;
      const a = t * 1.7 + (i * Math.PI * 2) / 3;
      o.position.set(bx + Math.cos(a) * 1.45, -0.35 + 0.35 * Math.sin(t * 2.1 + i * 2), Math.sin(a) * 0.75 + 0.1);
      m.color.set(accent);
      m.opacity = this.level2K;
      if (this.level2K > 0.5 && this.due(ORB_KEYS[i], 0.05)) this.fx.emit('dot', { x: o.position.x, y: o.position.y, z: o.position.z, vy: 0.15, ttl: 0.35, size: 0.09, color: accent, glow: true });
    });
    const every = aura >= 2 ? 0.06 : aura >= 1 ? 0.16 : 0;
    if (every && this.due('rise', every)) {
      const a = rand(-Math.PI, Math.PI);
      this.fx.emit('dot', { x: bx + Math.cos(a) * 1.35, y: -0.98, z: Math.sin(a) * 0.7 + 0.1, vy: rand(0.9, 1.6), ttl: 0.9, size: rand(0.05, 0.09), color: accent, glow: true });
    }
  }

  /** The graph fades in, the line grows, a new dot pops on with a pulse and a tick. */
  private commit(name: MoveName | undefined, mu: number, bx: number, crossed: (at: number) => boolean): void {
    const k = name === 'commit' ? env(mu, 0.05, 0.22, 1.05, 1.35) : 0;
    if (k <= 0.01) {
      if (this._graph) this._graph.g.visible = false;
      return;
    }
    const { g, oldMat, newMat, newDot, line2, pulse, pulseMat } = this.graph;
    g.visible = true;
    g.position.x = bx + 1.9;
    oldMat.opacity = 0.9 * k;
    const grow = ease((mu - 0.25) / 0.18);
    line2.scale.x = Math.max(0.001, 0.45 * grow);
    line2.position.x = -0.45 + 0.225 * grow;
    newDot.scale.setScalar(Math.max(0.001, mu > 0.42 ? popAt(mu, 0.42, 0.16, 1.3) * 1.25 : 0));
    newMat.opacity = k;
    const pa = clamp((mu - 0.45) / 0.45, 0, 1);
    pulse.scale.setScalar(1 + pa * 2.2);
    pulseMat.opacity = mu > 0.45 ? (1 - pa) * 0.9 * k : 0;
    if (crossed(0.5)) {
      this.fx.emit('check', { x: bx + 1.9, y: 1.8, z: 0.8, vy: 0.45, ttl: 0.8, size: 0.32, grow: 1.2, color: '#7df29a' });
      this.burst('spark', bx + 1.9, 1.4, 0.75, 6, '#b9ffcc', 1.1);
    }
  }

  /** The mic's head glows with the voice, and notes rise from it. */
  private singing(k: number, level: number, accent: string): void {
    if (k <= 0.01) {
      if (this._mic) this._mic.g.visible = false;
      return;
    }
    const { g, head, ringMat, glow, glowMat } = this.mic;
    g.visible = true;
    g.scale.setScalar(Math.max(0.001, ease(k * 1.5)));
    ringMat.color.set(accent);
    glowMat.color.set(accent);
    glowMat.opacity = (0.1 + 0.55 * level) * k;
    glow.scale.setScalar(0.8 + 0.35 * level);
    if (k > 0.5 && level > 0.25 && this.due('sing', 0.42 - level * 0.2)) {
      head.getWorldPosition(this.v);
      const side = Math.random() < 0.5 ? -1 : 1;
      this.fx.emit('note', { x: this.v.x + side * 0.2, y: this.v.y + 0.15, z: this.v.z + 0.1, vx: side * rand(0.2, 0.5) + 0.25, vy: rand(0.6, 0.9), ttl: 1.2, size: rand(0.26, 0.36), color: Math.random() < 0.6 ? accent : '#ffffff', spin: 1.5 });
    }
  }

  /** A ring that runs out along the floor (or from where a prop lands). */
  private shockwave(): void {
    const age = this.t - this.shock.at;
    if (!this._shock) return;
    const { mesh, mat } = this._shock;
    mesh.visible = age < 0.55;
    if (!mesh.visible) return;
    const k = age / 0.55;
    const s = this.shock;
    mesh.position.set(s.x, s.y, 0.15);
    mesh.scale.setScalar(lerp(s.from, s.to, 1 - Math.pow(1 - k, 2)));
    mat.color.copy(s.color);
    mat.opacity = 1 - k;
  }

  /** One copy per running sub-agent: zips out to its place, types along with him, zips back as its agent reports. */
  private afterimages(clones: number, dt: number, accent: string, bx: number): void {
    const count = Math.min(MAX_GHOSTS, Math.max(clones, this.ghosts.length));
    for (let i = 0; i < count; i++) {
      const gh = this.ghost(i);
      const target = i < clones ? 1 : 0;
      const before = gh.v;
      gh.v = clamp(gh.v + (target > gh.v ? dt * 4.2 : target < gh.v ? -dt * 5 : 0), 0, 1);
      gh.g.visible = gh.v > 0.01;
      if (!gh.g.visible) {
        // Back in him: a small flash and a wobble.
        if (before > 0.01) {
          this.burst('spark', bx, 0.3, 1, 6, accent, 1.2);
          this.rig.impulse(1.4);
        }
        continue;
      }
      syncPose(this.rig.buddy, gh.g);
      const e = ease(gh.v);
      gh.g.position.x = bx + GHOST_X[i] * e;
      gh.g.position.z = -0.9 * e;
      gh.g.scale.setScalar(lerp(1, 0.74, e));
      const travelling = gh.v < 0.99;
      gh.mat.color.set(accent).lerp(WHITE, 0.25);
      gh.mat.opacity = travelling ? 0.5 : 0.3 + 0.05 * Math.sin(this.t * 9 + i);
      if (travelling && this.due(STREAK_KEYS[i], 0.025)) {
        const dir = Math.sign(GHOST_X[i]) * (target ? 1 : -1);
        this.fx.emit('streak', { x: gh.g.position.x - dir * 0.6, y: rand(-0.6, 0.9), z: -0.2, vx: -dir * 1.5, ttl: 0.25, size: rand(0.6, 1.0), color: accent, glow: true, rot: 0 });
      }
    }
  }

  /** The packet rides in his hand, then flies off to the top right with a trail. */
  private launch(name: MoveName | undefined, mu: number, accent: string, crossed: (at: number) => boolean, between: (a: number, b: number) => boolean): void {
    const on = name === 'launch' && between(0.04, 1.0);
    if (!on) {
      if (this._packet) this._packet.g.visible = false;
      return;
    }
    const { g, mat } = this.packet;
    if (crossed(0.42)) g.getWorldPosition(this.release);
    g.visible = true;
    mat.color.set(accent);
    mat.opacity = 0.9;
    g.rotation.set(this.t * 5, this.t * 7, 0);
    if (mu < 0.42) {
      this.rig.handR.getWorldPosition(this.v);
      g.position.set(this.v.x, this.v.y + 0.22, this.v.z + 0.05);
      g.scale.setScalar(ease(mu / 0.15));
    } else {
      const k = Math.pow(clamp((mu - 0.42) / 0.5, 0, 1), 1.5);
      const r = this.release;
      g.position.set(r.x + 3.4 * k, r.y + 3.2 * k, r.z - 0.6 * k);
      g.scale.setScalar(1 - 0.4 * k);
      if (this.due('pstreak', 0.016)) this.fx.emit('streak', { x: g.position.x - 0.35, y: g.position.y - 0.33, z: g.position.z, vx: -0.6, vy: -0.56, ttl: 0.22, size: 0.8, color: accent, glow: true, rot: Math.atan2(3.2, 3.4) });
    }
    if (crossed(0.42)) this.burst('spark', this.release.x, this.release.y, this.release.z, 6, '#ffffff', 1.6);
  }

  /** A shield flashes up in front of him, with a ripple. */
  private halt(name: MoveName | undefined, mu: number, bx: number, crossed: (at: number) => boolean, between: (a: number, b: number) => boolean): void {
    const on = name === 'halt' && between(0.04, 0.8);
    if (!on) {
      if (this._shield) this._shield.g.visible = false;
      return;
    }
    const { g, fill, rim, ripple, rippleMat } = this.shield;
    g.visible = true;
    const k = env(mu, 0.04, 0.12, 0.55, 0.8);
    g.scale.setScalar(0.3 + 0.7 * popAt(mu, 0.04, 0.2, 1.25));
    g.position.x = bx + 0.2;
    g.rotation.z = Math.sin(mu * 50) * 0.04 * Math.max(0, 1 - mu / 0.3);
    fill.opacity = 0.32 * k;
    rim.opacity = 0.95 * k;
    const ra = clamp((mu - 0.1) / 0.45, 0, 1);
    ripple.scale.setScalar(1 + ra * 0.9);
    rippleMat.opacity = (1 - ra) * 0.8 * k;
    if (crossed(0.1)) this.burst('spark', bx + 0.2, 0.05, 1.7, 8, '#ffb199', 1.8);
  }

  /** A key drops in, he catches it and tucks it away. */
  private pocketKey(name: MoveName | undefined, mu: number, crossed: (at: number) => boolean, between: (a: number, b: number) => boolean): void {
    const on = name === 'pocketKey' && between(0, 0.64);
    if (!on) {
      if (this._key) this._key.visible = false;
      if (name === 'pocketKey' && crossed(0.64)) {
        this.rig.handR.getWorldPosition(this.v);
        this.burst('spark', this.v.x, this.v.y + 0.1, this.v.z + 0.2, 5, '#ffd166', 0.9);
      }
      return;
    }
    const key = this.key;
    key.visible = true;
    this.rig.handR.getWorldPosition(this.v);
    const fall = ease(mu / 0.3);
    if (mu < 0.3) key.position.set(lerp(0.8, this.v.x, fall), lerp(2.5, this.v.y + 0.22, fall), lerp(1, this.v.z + 0.15, fall));
    else key.position.set(this.v.x, this.v.y + 0.2, this.v.z + 0.15);
    const size = 0.55 * (1 - ease((mu - 0.5) / 0.14));
    key.scale.set(size, size, 1);
    key.material.rotation = mu < 0.3 ? mu * 14 : 0.4;
  }

  /** Deep breath: two rings close in round him and dots are drawn in. Colour sweep: one ring runs up him in the new colour, which he takes as it passes. */
  private breathAndSweep(name: MoveName | undefined, mu: number, accent: string, to: PropFrame['sweep'], bx: number, crossed: (at: number) => boolean, between: (a: number, b: number) => boolean): void {
    const breathing = name === 'deepBreath';
    const sweeping = name === 'colourSweep';
    if (!breathing && !sweeping) {
      if (this._rings) for (const { r } of this._rings) r.visible = false;
      return;
    }
    this.rings.forEach(({ r, m }, i) => {
      if (sweeping) {
        r.visible = i === 1;
        if (i !== 1) return;
        r.position.set(bx, -1 + 2.6 * ease(mu / 0.55), 0);
        r.scale.setScalar(1.35);
        m.color.set(to?.color ?? accent);
        m.opacity = env(mu, 0, 0.08, 0.45, 0.6);
        return;
      }
      const delay = i * 0.28;
      const on = env(mu, 0.1 + delay, 0.3 + delay, 0.85 + delay * 0.5, 1.3);
      r.visible = on > 0.01;
      if (!r.visible) return;
      r.position.set(bx, this.rig.buddy.position.y - 0.88, 0.1);
      r.scale.setScalar(2.7 - 1.45 * ease((mu - 0.1 - delay) / 0.85));
      m.color.set(accent);
      m.opacity = on * 0.9;
    });
    if (breathing && between(0.15, 0.85) && this.due('inhale', 0.05)) {
      const a = rand(-Math.PI, Math.PI);
      const r = 2.4;
      const y = this.rig.buddy.position.y;
      this.fx.emit('dot', { x: bx + Math.cos(a) * r, y: y + Math.sin(a) * r * 0.4, z: 0.7, vx: (-Math.cos(a) * r) / 0.6, vy: (-Math.sin(a) * r * 0.4) / 0.6, ttl: 0.55, size: 0.08, color: accent, glow: true });
    }
    if (sweeping && crossed(0.25) && to) this.rig.applyAccent(to.accent);
  }

  /** Streaks fly off his sides and a backwards arrow rises over his head. */
  private rewind(name: MoveName | undefined, accent: string, bx: number, crossed: (at: number) => boolean, between: (a: number, b: number) => boolean): void {
    if (name !== 'rewind') return;
    if (between(0.02, 0.6) && this.due('rw', 0.02)) {
      const side = Math.random() < 0.5 ? -1 : 1;
      this.fx.emit('streak', { x: bx + side * rand(1.05, 1.35), y: rand(-0.7, 0.9), z: 0.4, vx: side * 1.4, ttl: 0.22, size: rand(0.5, 0.9), color: accent, glow: true, rot: 0 });
    }
    if (crossed(0.05)) this.fx.emit('rewind', { x: bx + 0.75, y: 1.3, z: 1, vy: 0.5, ttl: 0.85, size: 0.55, color: accent, glow: true, spin: -6 });
  }

  /** Dust as he lands, stars round his head until he hops up. */
  private pratfall(name: MoveName | undefined, mu: number, bx: number, crossed: (at: number) => boolean): void {
    if (name === 'pratfall' && crossed(0.4)) {
      this.startShock(bx + 0.3, -0.98, 0.3, 1.1, '#c9d0e0');
      this.burst('dot', bx + 0.4, -0.85, 0.8, 8, '#c9d0e0', 1.3, false);
      this.rig.impulse(-1.2);
    }
    const on = name === 'pratfall' ? env(mu, 0.42, 0.5, 1.05, 1.18) : 0;
    if (on <= 0.01) {
      if (this._stars) this._stars.ring.visible = false;
      return;
    }
    const { ring, sprites } = this.stars;
    ring.visible = true;
    ring.rotation.y = this.t * 7;
    for (const sp of sprites) {
      sp.visible = true;
      sp.material.opacity = on;
      sp.material.rotation = this.t * 4;
    }
  }

  /** One big drop that slides down the side of his head. */
  private sweatDrop(name: MoveName | undefined, mu: number, between: (a: number, b: number) => boolean): void {
    const on = name === 'sweat' && between(0.08, 0.95);
    if (!on) {
      if (this._sweat) this._sweat.visible = false;
      return;
    }
    const drop = this.sweat;
    drop.visible = true;
    const size = 0.36 * popAt(mu, 0.08, 0.16, 1.2);
    drop.scale.set(size * 0.8, size, 1);
    drop.position.set(0.66, 0.78 - 0.28 * ease((mu - 0.3) / 0.6), 0.82);
    drop.material.opacity = 1 - ease((mu - 0.8) / 0.15);
  }

  /** Victory and the dances: a tick, confetti, glide streaks and notes. */
  private dances(name: MoveName | undefined, mu: number, accent: string, bx: number, crossed: (at: number) => boolean): void {
    if (!name) return;
    if (name === 'victory' && crossed(1.5)) {
      this.fx.emit('check', { x: bx, y: 1.75, z: 0.9, vy: 0.5, ttl: 1.0, size: 0.55, grow: 1.2, color: '#7df29a' });
      this.burst('spark', bx, 1.3, 1, 8, '#b9ffcc', 1.6);
    }
    if (name === 'bigDance') {
      if (crossed(2.35)) for (let i = 0; i < 18; i++) this.fx.emit('bit', { x: bx + rand(-1, 1), y: 1.3, z: rand(0.2, 1), vx: rand(-1.8, 1.8), vy: rand(1.8, 3.4), ttl: 1.3, size: rand(0.14, 0.24), color: CONFETTI[(Math.random() * CONFETTI.length) | 0], gravity: 4.2, spin: rand(-8, 8) });
      if (mu >= 0.1 && mu < 1.8 && this.due('glide', 0.04)) this.fx.emit('streak', { x: bx + 1.0, y: rand(-0.8, 0.6), z: -0.3, vx: 0.9, ttl: 0.3, size: rand(0.5, 0.8), color: accent, glow: true, rot: 0 });
    }
    const dancing = name === 'bigDance' || name === 'victory' || name === 'danceRobot' || name === 'danceTwist' || name === 'danceFloss';
    if (dancing && mu < MOVE_SECONDS[name] - 0.3 && this.due('note', 0.32)) {
      const side = Math.random() < 0.5 ? -1 : 1;
      this.fx.emit('note', { x: bx + side * rand(0.9, 1.3), y: rand(0.6, 1.2), z: 0.9, vx: side * 0.25, vy: 0.7, ttl: 1.1, size: 0.32, color: Math.random() < 0.5 ? accent : '#ffffff', spin: 1.5 });
    }
  }

  dispose(): void {
    this._fx?.dispose();
    for (const o of this.attached) o.removeFromParent();
    this.attached.length = 0;
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
  }
}

const ORB_KEYS = ['orb0', 'orb1', 'orb2'];
const STREAK_KEYS = ['streak0', 'streak1', 'streak2', 'streak3'];
