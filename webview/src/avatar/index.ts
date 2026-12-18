import {
  AmbientLight,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  CircleGeometry,
  Color,
  CylinderGeometry,
  DirectionalLight,
  Group,
  HemisphereLight,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  SphereGeometry,
  SRGBColorSpace,
  TorusGeometry,
  WebGLRenderer,
} from 'three';
import { MOOD_COLORS, blinkAt, drawFace } from './face';
import type { Mood, Reaction, WorkKind } from './face';
import { CAMERA, FOOT, WALK, footStep, layout, profile, walkSpeed } from './motion';
import { Particles } from './particles';

export type AvatarStyle = 'buddy' | 'dots';

export interface AvatarHandle {
  setMood(mood: Mood): void;
  /** Which prop Agent Smith uses while working: typing at the laptop, or a magnifying glass for look-ups. */
  setWork(kind: WorkKind): void;
  setStyle(style: AvatarStyle): void;
  /** A short one-off reaction layered on top of the current mood. */
  react(kind: Reaction): void;
  /** Call when a chunk of text arrives; makes talking livelier for a moment. */
  pulse(): void;
  /**
   * The colour of the model's maker (see providerColors.ts), or undefined for the companion's
   * own teal. The body, the dots and the calm glow take it; moods keep their own glow colours.
   */
  setAccent(color: string | undefined): void;
  /** Walk on the spot, turned towards the left (-1) or the right (1); 0 stops and turns back to the viewer. The host moves the canvas sideways. */
  setWalk(dir: -1 | 0 | 1): void;
  /** Held by the pointer and carried: he dangles a little and looks surprised. */
  setCarried(on: boolean): void;
  /** Floating down after being let go: the antenna spins like a small propeller. Turning it off plays the landing squash. */
  setFalling(on: boolean): void;
  /**
   * Hold the gaze on a point instead of following the pointer: `x` and `y` from -1 (left, up)
   * to 1 (right, down), as the pointer is measured. He stands where he is while it is held
   * (no strolling). Used while a turn waits for background work: calm, looking at the waiting strip.
   */
  setGaze(x: number, y: number): void;
  /** Follow the pointer again. */
  clearGaze(): void;
  dispose(): void;
  readonly renderer: 'webgl' | '2d';
}

interface Options {
  style: AvatarStyle;
  mood: Mood;
  light: boolean;
}

const lerp = (a: number, b: number, k: number): number => a + (b - a) * k;
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const smooth = (lo: number, hi: number, x: number): number => {
  const t = clamp((x - lo) / (hi - lo), 0, 1);
  return t * t * (3 - 2 * t);
};
const rand = (lo: number, hi: number): number => lo + Math.random() * (hi - lo);
/** The companion's own colours, used when no provider colour is set. */
/** Up to this many CSS pixels wide he counts as tiny and is drawn at a higher pixel ratio. */
const TINY = 80;
const OWN = { top: '#62e8d5', bottom: '#27bfae', belly: '#f6fffc', emissive: '#0d5f57', stalk: '#1c8f84', ground: '#8fe3d9' };

/** The body's shades for an accent colour: lighter on top, deeper below, as the teal original is. */
function tones(accent: string | undefined): typeof OWN {
  if (!accent) return OWN;
  const hsl = { h: 0, s: 0, l: 0 };
  new Color(accent).getHSL(hsl);
  const shade = (s: number, l: number) => `#${new Color().setHSL(hsl.h, clamp(hsl.s * s, 0, 1), clamp(l, 0, 1)).getHexString()}`;
  return {
    top: shade(0.95, Math.min(0.74, hsl.l + 0.1)),
    bottom: shade(1, Math.max(0.3, hsl.l - 0.07)),
    belly: shade(0.5, 0.97),
    emissive: shade(0.9, hsl.l * 0.3),
    stalk: shade(0.85, hsl.l * 0.6),
    ground: shade(0.6, 0.74),
  };
}

/** The glow of a mood. At rest and while answering it is the accent; other moods keep their own colour. */
function moodHex(mood: Mood, accent: string | undefined): string {
  return accent && (mood === 'idle' || mood === 'speaking') ? accent : MOOD_COLORS[mood];
}

const CONFETTI = ['#ff9ad5', '#ffd166', '#7df29a', '#6cc8ff', '#a394ff', '#ffffff'];

/**
 * Agent Smith, the chat companion: a small round creature (or a row of dots) rendered with
 * Three.js. It is generated entirely in code, so there are no model or texture files,
 * and falls back to a flat 2D drawing when WebGL is unavailable.
 */
export function mount(canvas: HTMLCanvasElement, options: Options): AvatarHandle {
  try {
    return mountWebgl(canvas, options);
  } catch (err) {
    console.warn('[openhub] WebGL unavailable, using the 2D companion', err);
    return mount2d(canvas, options);
  }
}

function sharedState(canvas: HTMLCanvasElement, options: Options) {
  const s = {
    mood: options.mood,
    work: 'build' as WorkKind,
    style: options.style,
    accent: undefined as string | undefined,
    energy: 0,
    pointerX: 0,
    pointerY: 0,
    /** A gaze held on a point (see `setGaze`); the pointer is not followed while it is set. */
    gaze: undefined as { x: number; y: number } | undefined,
    moodSince: performance.now(),
    reaction: undefined as Reaction | undefined,
    reactionAt: 0,
    /** Walking on the spot towards the left (-1) or the right (1). Only while idle. */
    walk: 0 as -1 | 0 | 1,
    carried: false,
    falling: false,
    /** Keep drawing until this time even when there is nothing to animate (after a pointer move or a resize). */
    awakeUntil: 0,
    /**
     * Seconds of animation shown since the mood changed. Unlike the wall clock it only counts
     * frames that were drawn, so a slow start cannot make him skip falling asleep.
     */
    moodShown: 0,
    /** Starts the frame loop again when it has stopped; set by runLoop. */
    wake: (): void => undefined,
    visible: true,
    /** False while VS Code keeps the view alive but hidden (retainContextWhenHidden). */
    hostVisible: true,
    disposed: false,
    reduced: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false,
  };
  const onPointer = (e: PointerEvent) => {
    const r = canvas.getBoundingClientRect();
    if (!r.width) return;
    s.pointerX = clamp((e.clientX - (r.left + r.width / 2)) / 240, -1, 1);
    s.pointerY = clamp((e.clientY - (r.top + r.height / 2)) / 240, -1, 1);
    nudge();
  };
  /** Something changed that a resting companion should show: draw for a moment. */
  const nudge = () => {
    s.awakeUntil = performance.now() + 300;
    s.wake();
  };
  window.addEventListener('pointermove', onPointer, { passive: true });
  const onHostVisible = (e: Event) => {
    s.hostVisible = (e as CustomEvent<boolean>).detail !== false;
    nudge();
  };
  window.addEventListener('ochub-visible', onHostVisible);
  const onDocVisible = () => nudge();
  document.addEventListener('visibilitychange', onDocVisible);
  const io =
    'IntersectionObserver' in window
      ? new IntersectionObserver((entries) => {
          s.visible = entries.some((e) => e.isIntersecting);
          nudge();
        })
      : undefined;
  io?.observe(canvas);
  const cleanup = () => {
    s.disposed = true;
    window.removeEventListener('pointermove', onPointer);
    window.removeEventListener('ochub-visible', onHostVisible);
    document.removeEventListener('visibilitychange', onDocVisible);
    io?.disconnect();
  };
  canvas.dataset.mood = s.mood;
  canvas.dataset.style = s.style;

  /* The setters both renderers share. */
  const setMood = (mood: Mood): boolean => {
    if (mood === s.mood) return false;
    s.mood = mood;
    s.moodSince = performance.now();
    s.moodShown = 0;
    canvas.dataset.mood = mood;
    // He only strolls while nothing is going on.
    if (mood !== 'idle') setWalk(0);
    s.wake();
    return true;
  };
  const setWalk = (dir: -1 | 0 | 1): void => {
    const next = dir && s.mood === 'idle' && !s.carried && !s.falling && !s.gaze ? dir : 0;
    s.walk = next;
    canvas.dataset.walk = next === 0 ? 'off' : next < 0 ? 'left' : 'right';
    s.wake();
  };
  const setCarried = (on: boolean): void => {
    s.carried = on;
    canvas.dataset.carried = String(on);
    if (on) setWalk(0);
    s.wake();
  };
  /** @returns true when he has just landed */
  const setFalling = (on: boolean): boolean => {
    const landed = s.falling && !on;
    s.falling = on;
    canvas.dataset.falling = String(on);
    if (on) setWalk(0);
    s.wake();
    return landed;
  };
  const setGaze = (x: number, y: number): void => {
    const next = { x: clamp(x, -1, 1), y: clamp(y, -1, 1) };
    if (s.gaze && s.gaze.x === next.x && s.gaze.y === next.y) return;
    s.gaze = next;
    canvas.dataset.gaze = `${next.x},${next.y}`;
    // Eyes on something: he stays put.
    setWalk(0);
    nudge();
  };
  const clearGaze = (): void => {
    if (!s.gaze) return;
    s.gaze = undefined;
    canvas.dataset.gaze = 'pointer';
    nudge();
  };
  setWalk(0);
  canvas.dataset.carried = 'false';
  canvas.dataset.falling = 'false';
  canvas.dataset.gaze = 'pointer';
  return { s, cleanup, nudge, setMood, setWalk, setCarried, setFalling, setGaze, clearGaze };
}

type Shared = ReturnType<typeof sharedState>['s'];

/** True while he is doing something that should run at the full frame rate. */
const moving = (s: Shared): boolean => s.walk !== 0 || s.carried || s.falling;
/** Where he looks: the held gaze when there is one, else the pointer. */
const lookX = (s: Shared): number => (s.gaze ? s.gaze.x : s.pointerX);
const lookY = (s: Shared): number => (s.gaze ? s.gaze.y : s.pointerY);

/** How long the falling-asleep pose takes to settle; after that a sleeping companion draws nothing. */
const ASLEEP_AFTER = 2;

/**
 * The frame loop. It runs only while there is something to show: it stops when the page, the view
 * or the canvas is hidden, and when `step` says he has come to rest (asleep), and starts again on
 * `s.wake()`. `canvas.dataset.loop` says which, for the tests.
 * @param step draws one frame if it is due; returns true when nothing will change until woken.
 */
function runLoop(canvas: HTMLCanvasElement, s: Shared, step: (now: number) => boolean): () => void {
  let raf = 0;
  const stop = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    canvas.dataset.loop = 'off';
  };
  const frame = (now: number) => {
    raf = 0;
    if (s.disposed || document.hidden || !s.visible || !s.hostVisible) return stop();
    raf = requestAnimationFrame(frame);
    if (step(now) && now >= s.awakeUntil) stop();
  };
  s.wake = () => {
    if (raf || s.disposed) return;
    raf = requestAnimationFrame(frame);
    canvas.dataset.loop = 'on';
  };
  s.wake();
  return stop;
}

/* ------------------------------------------------------------------ geometry */

/**
 * A patch of the body surface. With the full angular range it is the body itself (with a
 * colour gradient and a pale belly baked into vertex colours); with a narrow range and a
 * little inflation it is the decal that carries the face.
 */
function blobGeometry(phi0: number, phiLen: number, t0: number, tLen: number, segU: number, segV: number, inflate: number, colors?: { top: Color; bottom: Color; belly: Color }): BufferGeometry {
  const pos = new Float32Array((segU + 1) * (segV + 1) * 3);
  const uv = new Float32Array((segU + 1) * (segV + 1) * 2);
  const col = colors ? new Float32Array((segU + 1) * (segV + 1) * 3) : undefined;
  const tmp = new Color();
  let n = 0;
  for (let j = 0; j <= segV; j++) {
    const [r, y] = profile(t0 + (tLen * j) / segV);
    for (let i = 0; i <= segU; i++, n++) {
      const phi = phi0 + (phiLen * i) / segU;
      pos[n * 3] = r * Math.sin(phi) * inflate;
      pos[n * 3 + 1] = y * inflate;
      pos[n * 3 + 2] = r * Math.cos(phi) * inflate;
      uv[n * 2] = i / segU;
      uv[n * 2 + 1] = j / segV;
      if (col && colors) {
        tmp.copy(colors.bottom).lerp(colors.top, smooth(-0.9, 0.9, y));
        // A pale oval on the lower front.
        const a = Math.atan2(Math.sin(phi), Math.cos(phi));
        const d = Math.hypot(a / 0.82, (y + 0.5) / 0.46);
        tmp.lerp(colors.belly, (1 - smooth(0.55, 1, d)) * 0.9);
        col[n * 3] = tmp.r;
        col[n * 3 + 1] = tmp.g;
        col[n * 3 + 2] = tmp.b;
      }
    }
  }
  const index: number[] = [];
  for (let j = 0; j < segV; j++) {
    for (let i = 0; i < segU; i++) {
      const a = j * (segU + 1) + i;
      const b = a + 1;
      const c = a + segU + 1;
      const d = c + 1;
      index.push(a, b, d, a, d, c);
    }
  }
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(pos, 3));
  geo.setAttribute('uv', new BufferAttribute(uv, 2));
  if (col) geo.setAttribute('color', new BufferAttribute(col, 3));
  geo.setIndex(index);
  geo.computeVertexNormals();
  return geo;
}

/* --------------------------------------------------------------------- WebGL */

function mountWebgl(canvas: HTMLCanvasElement, options: Options): AvatarHandle {
  const renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'low-power' });
  renderer.setClearColor(0x000000, 0);
  renderer.outputColorSpace = SRGBColorSpace;
  const shared = sharedState(canvas, options);
  const { s, cleanup } = shared;
  canvas.dataset.renderer = 'webgl';

  const scene = new Scene();
  const camera = new PerspectiveCamera(CAMERA.fov, 1, 0.1, 50);
  camera.position.set(0, CAMERA.y, CAMERA.z);
  camera.lookAt(0, CAMERA.lookY, 0);

  const sky = new HemisphereLight(0xffffff, OWN.ground, options.light ? 1.5 : 1.3);
  scene.add(sky);
  scene.add(new AmbientLight(0xffffff, 0.35));
  const key = new DirectionalLight(0xffffff, 1.7);
  key.position.set(2.2, 4, 5);
  scene.add(key);

  const disposables: { dispose(): void }[] = [];
  const track = <T extends { dispose(): void }>(x: T): T => (disposables.push(x), x);
  const moodColor = new Color(MOOD_COLORS[s.mood]);
  const targetColor = new Color(MOOD_COLORS[s.mood]);
  const glow = track(new MeshBasicMaterial({ color: moodColor }));

  /* ---- buddy ---- */
  const TOP = new Color(OWN.top);
  const BOTTOM = new Color(OWN.bottom);
  const buddy = new Group();
  scene.add(buddy);
  const squish = new Group(); // squash-and-stretch happens here, pivoting at the feet
  squish.position.y = -1;
  buddy.add(squish);
  const torso = new Group();
  torso.position.y = 1;
  squish.add(torso);

  const skin = track(new MeshStandardMaterial({ vertexColors: true, roughness: 0.62, metalness: 0, emissive: new Color(OWN.emissive), emissiveIntensity: 0.22 }));
  const limb = track(new MeshStandardMaterial({ color: BOTTOM, roughness: 0.62, emissive: new Color(OWN.emissive), emissiveIntensity: 0.22 }));
  // The angular range starts at the back so the seam of the surface is never in view.
  const bodyGeometry = (belly: string) => blobGeometry(Math.PI, Math.PI * 2, 0, Math.PI, 40, 26, 1, { top: TOP, bottom: BOTTOM, belly: new Color(belly) });
  const body = new Mesh(bodyGeometry(OWN.belly), skin);
  torso.add(body);

  const faceCanvas = document.createElement('canvas');
  faceCanvas.width = 384;
  faceCanvas.height = 256;
  const faceCtx = faceCanvas.getContext('2d')!;
  const faceTexture = track(new CanvasTexture(faceCanvas));
  faceTexture.colorSpace = SRGBColorSpace;
  const face = new Mesh(track(blobGeometry(-1.02, 2.04, 1.22, 1.36, 20, 14, 1.012)), track(new MeshBasicMaterial({ map: faceTexture, transparent: true, depthWrite: false })));
  torso.add(face);

  const earGeo = track(new SphereGeometry(0.27, 16, 12));
  const ears = [-1, 1].map((side) => {
    const pivot = new Group();
    pivot.position.set(side * 0.5, 0.78, -0.02);
    const ear = new Mesh(earGeo, limb);
    ear.position.y = 0.2;
    ear.scale.set(0.82, 1.2, 0.6);
    pivot.add(ear);
    torso.add(pivot);
    return pivot;
  });

  const antenna = new Group();
  antenna.position.set(0, 0.93, 0);
  torso.add(antenna);
  const stalkMat = track(new MeshStandardMaterial({ color: OWN.stalk, roughness: 0.6 }));
  const stalk = new Mesh(track(new CylinderGeometry(0.022, 0.03, 0.5, 8)), stalkMat);
  stalk.position.y = 0.25;
  antenna.add(stalk);
  const bulb = new Mesh(track(new SphereGeometry(0.105, 16, 12)), glow);
  bulb.position.y = 0.55;
  antenna.add(bulb);
  // A little propeller under the bulb; it only unfolds while he floats down.
  const rotorTilt = new Group();
  rotorTilt.position.y = 0.47;
  antenna.add(rotorTilt);
  const rotor = new Group();
  rotorTilt.add(rotor);
  const bladeGeo = track(new SphereGeometry(0.3, 14, 8));
  for (const side of [-1, 1]) {
    const blade = new Mesh(bladeGeo, limb); // his own colour, like the ears and the hands
    blade.position.x = side * 0.33;
    blade.scale.set(1, 0.09, 0.4);
    blade.rotation.x = side * 0.3;
    rotor.add(blade);
  }
  // The blur of the spinning blades, in the colour of the bulb so it shows on dark and on light themes.
  const blurMat = track(new MeshBasicMaterial({ color: moodColor, transparent: true, opacity: 0, depthWrite: false }));
  const blur = new Mesh(track(new CircleGeometry(0.64, 28)), blurMat);
  blur.rotation.x = -Math.PI / 2;
  rotor.add(blur);
  rotorTilt.visible = false;

  const handGeo = track(new SphereGeometry(0.18, 16, 12));
  const handL = new Group();
  const handR = new Group();
  handL.add(new Mesh(handGeo, limb));
  handR.add(new Mesh(handGeo, limb));
  torso.add(handL, handR);

  const footGeo = track(new SphereGeometry(0.27, 16, 10));
  const feet = [-1, 1].map((side) => {
    const foot = new Mesh(footGeo, limb);
    foot.position.set(side * FOOT.x, FOOT.y, FOOT.z);
    foot.scale.set(1.05, 0.5, 1.35);
    squish.add(foot);
    return foot;
  });

  // Props
  const lens = new Group();
  const rimMat = track(new MeshStandardMaterial({ color: 0xd5dbe7, roughness: 0.35, metalness: 0.4 }));
  const ring = new Mesh(track(new TorusGeometry(0.22, 0.04, 8, 28)), rimMat);
  ring.position.y = 0.36;
  const glass = new Mesh(track(new CircleGeometry(0.2, 24)), track(new MeshBasicMaterial({ color: 0xbfe9ff, transparent: true, opacity: 0.28, depthWrite: false })));
  glass.position.y = 0.36;
  const grip = new Mesh(track(new CylinderGeometry(0.035, 0.035, 0.26, 8)), rimMat);
  grip.position.y = 0.04;
  lens.add(ring, glass, grip);
  handR.add(lens);

  // A laptop on the floor in front, its lid towards the viewer so the face stays in view.
  const bench = new Group();
  bench.position.set(0, -0.99, 1.2);
  bench.scale.setScalar(1.15);
  const shell = track(new MeshStandardMaterial({ color: 0xb4bcc9, roughness: 0.38, metalness: 0.45 }));
  const deck = new Mesh(track(new BoxGeometry(0.96, 0.05, 0.56)), shell);
  deck.position.y = 0.025;
  const keys = new Mesh(track(new BoxGeometry(0.8, 0.012, 0.34)), track(new MeshStandardMaterial({ color: 0x151920, roughness: 0.8 })));
  keys.position.set(0, 0.056, -0.04);
  const lid = new Group();
  lid.position.set(0, 0.05, 0.28);
  lid.rotation.x = 0.62;
  const lidPanel = new Mesh(track(new BoxGeometry(0.96, 0.56, 0.035)), shell);
  lidPanel.position.y = 0.28;
  const screen = new Mesh(track(new BoxGeometry(0.86, 0.46, 0.01)), glow);
  screen.position.set(0, 0.28, -0.02);
  const mark = new Mesh(track(new CircleGeometry(0.06, 20)), glow);
  mark.position.set(0, 0.29, 0.019);
  lid.add(lidPanel, screen, mark);
  bench.add(deck, keys, lid);
  buddy.add(bench);

  const shadowOpacity = options.light ? 0.14 : 0.26;
  const shadowMat = track(new MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: shadowOpacity, depthWrite: false }));
  const shadow = new Mesh(track(new CircleGeometry(0.95, 32)), shadowMat);
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = -1.01;
  shadow.scale.set(1, 0.5, 1);
  scene.add(shadow);

  /* ---- dots ---- */
  const dots = new Group();
  scene.add(dots);
  const dotGeo = track(new SphereGeometry(0.26, 20, 14));
  const dotMat = track(new MeshStandardMaterial({ color: moodColor, emissive: moodColor, emissiveIntensity: 0.55, roughness: 0.35 }));
  const dotMeshes = Array.from({ length: 5 }, () => {
    const m = new Mesh(dotGeo, dotMat);
    dots.add(m);
    return m;
  });

  const particles = new Particles(scene);

  const applyStyle = () => {
    buddy.visible = s.style === 'buddy';
    shadow.visible = s.style === 'buddy';
    dots.visible = s.style === 'dots';
    canvas.dataset.style = s.style;
    particles.clear();
  };
  applyStyle();

  let frames = 0;
  const resize = () => {
    const w = canvas.clientWidth || 160;
    const h = canvas.clientHeight || 160;
    const dpr = window.devicePixelRatio || 1;
    // Small on-screen size: 1.5× is visually indistinguishable from 2× and a third fewer pixels.
    // Tiny (he lives on the message box at about 60 px): there are so few pixels that drawing at
    // twice the size or more costs nothing, and it keeps the eyes and the outline crisp.
    renderer.setPixelRatio(w <= TINY ? clamp(dpr, 2, 3) : Math.min(dpr, w > 120 ? 2 : 1.5));
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    // Setting the size clears the canvas: draw at once so a resize never shows an empty frame.
    if (frames) renderer.render(scene, camera);
    shared.nudge();
  };
  const ro = new ResizeObserver(resize);
  ro.observe(canvas);
  resize();

  /* ---- animation state (all scalars; nothing is allocated per frame) ---- */
  let last = 0;
  let t = 0; // the animation's own clock: it stands still while the loop does, so nothing jumps on waking
  let walkK = 0;
  let walkPhase = 0;
  let carryK = 0;
  let fallK = 0;
  let airK = 0;
  let floatY = 0;
  let antTilt = 0;
  let yaw = 0;
  let pitch = 0;
  let roll = 0;
  let jiggle = 0;
  let jiggleV = 0;
  let antA = 0;
  let antV = 0;
  let hop = 0;
  let spin = 0;
  let lookAt = 0;
  let lookTarget = 0;
  let nextLook = 3;
  let emitAt = 0;
  let faceAt = -1;
  let faceKey = '';
  let benchK = 0;
  let lensK = 0;

  const impulse = (v: number) => {
    jiggleV += v;
  };

  const step = (now: number): boolean => {
    const held = s.carried || s.falling;
    const lively = (s.mood !== 'idle' && s.mood !== 'sleepy') || moving(s) || walkK > 0.02 || airK > 0.02;
    // 60 fps only while something lively happens; calm states and unfocused windows need far less.
    const budget = !document.hasFocus() && !lively ? 100 : s.reduced ? 100 : s.mood === 'sleepy' && !lively ? 66 : lively || particles.active > 0 || s.reaction ? 15 : 32;
    if (now - last < budget) return false;
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    t += dt;
    s.moodShown += dt;
    const since = (now - s.moodSince) / 1000;
    const still = s.reduced;
    const k = 1 - Math.pow(0.0015, dt);
    s.energy = Math.max(0, s.energy - dt * 1.6);
    // In the air he forgets what he was doing: no laptop, no hopping, just hanging on.
    const mood: Mood = held ? 'idle' : s.mood;
    const rSince = s.reaction ? (now - s.reactionAt) / 1000 : 99;
    if (s.reaction && rSince > 1.1) s.reaction = undefined;

    targetColor.set(moodHex(s.mood, s.accent));
    moodColor.lerp(targetColor, 0.12);
    glow.color.copy(moodColor);
    dotMat.color.copy(moodColor);
    dotMat.emissive.copy(moodColor);

    if (s.style === 'buddy') {
      /* ----- pose targets for the current mood ----- */
      let tYaw = lookX(s) * 0.5;
      let tPitch = lookY(s) * 0.22;
      let tRoll = 0;
      let squash = still ? 0 : Math.sin(t * 2) * 0.018; // breathing
      let lift = 0;
      let earDroop = 0;
      let antTarget = 0;
      let lx = -1.0;
      let ly = -0.28;
      let lz = 0.22;
      let rx = 1.0;
      let ry = -0.28;
      let rz = 0.22;
      let rRotZ = 0;
      const working = mood === 'working';
      const kind = s.work;

      // Occasional glance to the side while nothing is happening.
      if (mood === 'idle' && !still && !moving(s) && !s.gaze) {
        if (t > nextLook) {
          lookTarget = lookTarget === 0 ? rand(-0.5, 0.5) : 0;
          nextLook = t + (lookTarget === 0 ? rand(3.5, 7) : rand(0.8, 1.6));
        }
      } else lookTarget = 0;
      lookAt = lerp(lookAt, lookTarget, k * 0.6);
      tYaw += lookAt;

      switch (mood) {
        case 'listening':
          tPitch = 0.2;
          squash -= 0.02;
          ly = -0.1;
          ry = -0.1;
          lz = rz = 0.55;
          lx = -0.72;
          rx = 0.72;
          break;
        case 'thinking':
          tRoll = 0.14;
          tPitch = -0.12;
          tYaw = -0.18 + Math.sin(t * 0.8) * 0.08;
          rx = 0.5;
          ry = -0.12;
          rz = 0.96; // hand on chin
          antTarget = Math.sin(t * 3) * 0.18;
          break;
        case 'speaking':
          lift = still ? 0 : Math.abs(Math.sin(t * 6)) * 0.035 * (0.4 + s.energy);
          ly = -0.22 + Math.sin(t * 5) * 0.09 * (0.3 + s.energy);
          ry = -0.22 + Math.sin(t * 5 + 2) * 0.09 * (0.3 + s.energy);
          lx = -1.06;
          rx = 1.06;
          break;
        case 'waiting':
          tRoll = 0.16 + Math.sin(t * 2) * 0.04;
          rx = 1.02 + Math.sin(t * 9) * 0.1;
          ry = 0.62;
          rz = 0.3; // waving
          break;
        case 'happy':
        case 'excited': {
          const big = mood === 'excited';
          const dur = big ? 2.6 : 1.3;
          const hopping = since < dur && !still;
          lift = hopping ? Math.abs(Math.sin(since * (big ? 6.2 : 6.6))) * (big ? 0.55 : 0.32) * (1 - (since / dur) * 0.6) : Math.abs(Math.sin(t * 3)) * 0.04;
          ly = ry = hopping ? 0.62 : 0.1;
          lx = -1.02;
          rx = 1.02;
          earDroop = -0.2;
          if (big && hopping && since < 1.05) spin = (since / 1.05) * Math.PI * 2;
          else spin = lerp(spin, 0, 1);
          break;
        }
        case 'sad':
          squash -= 0.07;
          tPitch = 0.22;
          tRoll = Math.sin(t * 1.2) * 0.03;
          earDroop = 1.1;
          antTarget = 1.15;
          ly = ry = -0.42;
          lx = -0.9;
          rx = 0.9;
          break;
        case 'sleepy':
          squash = -0.04 + (still ? 0 : Math.sin(t * 1.3) * 0.03);
          tPitch = 0.16 + (still ? 0 : Math.sin(t * 0.65) * 0.05);
          tRoll = 0.1;
          earDroop = 0.55;
          antTarget = 0.8;
          ly = ry = -0.4;
          tYaw = 0;
          break;
        default:
          break;
      }

      if (working) {
        // Heads down at the laptop: both hands type, and the look-up keeps its magnifying glass.
        tYaw = kind === 'search' ? Math.sin(t * 1.3) * 0.28 : Math.sin(t * 0.9) * 0.07;
        tPitch = 0.2;
        const tap = (phase: number) => (still ? 0 : Math.max(0, Math.sin(t * 17 + phase)) * 0.07);
        if (kind !== 'search') {
          rx = 0.4 + (still ? 0 : Math.sin(t * 5.3) * 0.08);
          ry = -0.72 + tap(1.7);
          rz = 1.08;
        } else {
          rx = 0.5;
          ry = 0.02;
          rz = 1.02; // magnifying glass in front of one eye
          rRotZ = -0.15;
        }
        lx = -0.4 + (still ? 0 : Math.sin(t * 4.1 + 1) * 0.08);
        ly = -0.72 + tap(0);
        lz = 1.08;
      }
      // One-off reactions on top of the mood.
      if (s.reaction === 'poke') {
        tRoll += Math.sin(rSince * 22) * 0.12 * (1 - rSince / 1.1);
      } else if (s.reaction === 'fail') {
        tYaw += Math.sin(rSince * 30) * 0.22 * Math.max(0, 1 - rSince / 0.6);
        squash -= 0.06 * Math.max(0, 1 - rSince / 0.8);
        earDroop = Math.max(earDroop, 0.8 * Math.max(0, 1 - rSince / 1.1));
      } else if (s.reaction === 'success') {
        lift += Math.abs(Math.sin(Math.min(rSince, 0.5) * Math.PI * 2)) * 0.2;
      }

      /* ----- walking, being carried, floating down: layered on the calm pose, all eased ----- */
      walkK = lerp(walkK, s.walk ? 1 : 0, k);
      if (walkK > 0.004) {
        if (!still) walkPhase += dt * WALK.rate;
        const sw = Math.cos(walkPhase); // follows the left foot: 1 in front, -1 behind
        if (s.walk) {
          tYaw = s.walk * WALK.yaw;
          tPitch = 0.06;
        }
        tRoll += sw * 0.07 * walkK; // waddle
        lift += Math.abs(Math.sin(walkPhase)) * 0.05 * walkK;
        // The hands swing against the feet.
        lz = lerp(lz, 0.3 - sw * 0.34, walkK);
        rz = lerp(rz, 0.3 + sw * 0.34, walkK);
        ly = lerp(ly, -0.2, walkK);
        ry = lerp(ry, -0.2, walkK);
      } else walkPhase = 0;
      carryK = lerp(carryK, s.carried && !s.falling ? 1 : 0, k);
      fallK = lerp(fallK, s.falling ? 1 : 0, k);
      airK = lerp(airK, held ? 1 : 0, k);
      const sway = still ? 0 : 1;
      if (s.falling) {
        // Floating down under the propeller: arms out like wings, rocking from side to side.
        tYaw = Math.sin(t * 1.7) * 0.3 * sway;
        tPitch = -0.06;
        tRoll = Math.sin(t * 3.1) * 0.13 * sway;
        lx = -1.14;
        rx = 1.14;
        ly = 0.1 + Math.sin(t * 7) * 0.05 * sway;
        ry = 0.1 + Math.sin(t * 7 + 1.3) * 0.05 * sway;
        lz = rz = 0.12;
        earDroop = -0.25;
      } else if (s.carried) {
        // Hanging from the pointer: arms up, a slow swing that settles into a sway.
        tYaw = s.pointerX * 0.15 + Math.sin(t * 1.3) * 0.1 * sway;
        tPitch = -0.1;
        tRoll = (Math.sin(t * 2.3) * 0.09 + Math.sin(t * 3.7 + 1) * 0.04) * sway;
        lx = -0.98;
        rx = 0.98;
        ly = 0.42 + Math.sin(t * 2.3 + 0.6) * 0.04 * sway;
        ry = 0.42 - Math.sin(t * 2.3 + 0.6) * 0.04 * sway;
        lz = rz = 0.3;
        earDroop = -0.15;
        antTarget = Math.sin(t * 2.3 + 2) * 0.2 * sway;
      }
      squash += 0.06 * carryK + 0.03 * fallK; // hanging stretches him a little
      floatY = lerp(floatY, s.falling ? Math.sin(t * 2.5) * 0.05 * sway : 0, k);

      /* ----- integrate ----- */
      const wasAir = hop > 0.03;
      hop = lerp(hop, lift, Math.min(1, k * 2.2));
      if (wasAir && hop <= 0.03 && lift < 0.03) impulse(-1.1); // landing squash
      // Damped springs give the body and the antenna their wobble.
      jiggleV += (-jiggle * 170 - jiggleV * 9) * dt;
      jiggle += jiggleV * dt;
      antV += ((antTarget - yaw * 0.6 - antA) * 60 - antV * 5) * dt + (yaw - tYaw) * 0.6 * dt;
      antA += antV * dt;

      yaw = lerp(yaw, tYaw, k);
      pitch = lerp(pitch, tPitch, k);
      roll = lerp(roll, tRoll, k);
      const sy = 1 + squash + jiggle * 0.1 + Math.min(0.12, hop * 0.25);
      const sxz = 1 / Math.sqrt(sy);
      squish.scale.set(sxz, sy, sxz);
      buddy.position.y = hop + floatY;
      buddy.rotation.y = yaw + spin;
      torso.rotation.set(pitch, 0, roll);
      // The propeller holds the antenna straight.
      antenna.rotation.z = antA * (1 - fallK);
      antTilt = lerp(antTilt, mood === 'sad' || mood === 'sleepy' ? 0.5 : 0, k);
      antenna.rotation.x = antTilt;
      rotorTilt.visible = fallK > 0.02;
      if (rotorTilt.visible) {
        rotorTilt.scale.setScalar(fallK);
        rotorTilt.rotation.x = 0.42 - pitch; // tipped towards the viewer so the disc reads
        rotor.rotation.y = (rotor.rotation.y + dt * 30 * fallK * sway) % (Math.PI * 2);
        blurMat.color.copy(moodColor);
        blurMat.opacity = 0.3 * fallK * sway;
      }
      feet.forEach((foot, i) => {
        const side = i ? 1 : -1;
        const stepK = footStep(walkPhase + (i ? Math.PI : 0));
        const dangle = Math.sin(t * 2.6 + i * 2.4) * sway;
        foot.position.x = side * (FOOT.x - 0.07 * airK);
        foot.position.y = FOOT.y + stepK.lift * WALK.lift * walkK - (0.15 + dangle * 0.02) * airK;
        foot.position.z = FOOT.z + stepK.z * WALK.stride * walkK + dangle * 0.09 * airK;
        // Toes up through the swing; toes down while he hangs.
        foot.rotation.x = -stepK.lift * 0.5 * walkK + (0.5 + dangle * 0.15) * airK;
      });
      bulb.scale.setScalar(1 + (mood === 'idle' || mood === 'sleepy' ? 0.1 : 0.32) * Math.abs(Math.sin(t * (mood === 'idle' ? 1.3 : mood === 'sleepy' ? 0.7 : 4.2))));
      ears.forEach((ear, i) => {
        const side = i ? 1 : -1;
        ear.rotation.z = lerp(ear.rotation.z, -side * (0.42 + earDroop * 0.9), k);
        ear.rotation.x = lerp(ear.rotation.x, earDroop * 0.25, k);
      });
      handL.position.set(lerp(handL.position.x, lx, k), lerp(handL.position.y, ly, k), lerp(handL.position.z, lz, k));
      handR.position.set(lerp(handR.position.x, rx, k), lerp(handR.position.y, ry, k), lerp(handR.position.z, rz, k));
      handR.rotation.z = lerp(handR.rotation.z, rRotZ, k);
      lensK = lerp(lensK, working && kind === 'search' ? 1 : 0, k);
      lens.scale.setScalar(Math.max(0.001, lensK));
      lens.visible = lensK > 0.02;
      benchK = lerp(benchK, working ? 1 : 0, k);
      bench.visible = benchK > 0.02;
      bench.scale.setScalar(benchK * 1.15);
      shadow.scale.x = 1 - hop * 0.5;
      shadow.scale.y = 0.5 * (1 - hop * 0.5);
      shadowMat.opacity = shadowOpacity * (1 - airK); // no ground under him in the air

      /* ----- particles ----- */
      if (!still && t > emitAt) {
        if (mood === 'excited' && since < 2.2) {
          emitAt = t + 0.07;
          particles.emit('bit', { x: rand(-0.9, 0.9), y: 1.3, z: rand(0.2, 1), vx: rand(-1.6, 1.6), vy: rand(1.6, 3.2), ttl: 1.3, size: rand(0.14, 0.24), color: CONFETTI[(Math.random() * CONFETTI.length) | 0], gravity: 4.2, spin: rand(-8, 8) });
        } else if (mood === 'happy' && since < 1.3) {
          emitAt = t + 0.16;
          particles.emit('spark', { x: rand(-1.2, 1.2), y: rand(0.4, 1.5), vy: 0.5, ttl: 0.7, size: rand(0.16, 0.28), color: '#fff3a8', glow: true, spin: 3 });
        } else if (working && kind !== 'search') {
          emitAt = t + 0.42;
          particles.emit(kind === 'build' ? 'term' : 'code', { x: (Math.random() < 0.5 ? -1 : 1) * rand(0.95, 1.25), y: rand(-0.3, 0.1), z: 0.9, vx: rand(-0.1, 0.1), vy: rand(0.45, 0.7), ttl: 1.7, size: 0.44, grow: 1.15, color: kind === 'build' ? '#7df29a' : moodColor });
        } else if (mood === 'sleepy' && s.moodShown < ASLEEP_AFTER) {
          // A couple of z's as he nods off; then he sleeps without moving, and the loop stops.
          emitAt = t + 1.5;
          particles.emit('zed', { x: 0.62, y: 1.0, vx: 0.22, vy: 0.42, ttl: 2.4, size: 0.2, grow: 2, color: '#c9d0f2' });
        } else if (mood === 'thinking') {
          emitAt = t + 0.5;
          particles.emit('dot', { x: 0.55 + rand(-0.05, 0.05), y: 1.25, vx: 0.12, vy: 0.55, ttl: 1.4, size: 0.09, grow: 2.4, color: moodColor });
        } else if (mood === 'waiting') {
          emitAt = t + 2.2;
          particles.emit('ask', { x: 0.95, y: 1.25, vy: 0.22, ttl: 1.9, size: 0.42, color: '#ffd166' });
        } else if (mood === 'sad') {
          emitAt = t + 0.9;
          particles.emit('drop', { x: rand(-0.5, 0.5) > 0 ? 0.42 : -0.42, y: 0.1, z: 1.05, vy: -0.2, ttl: 0.9, size: 0.13, color: '#8fd3ff', gravity: 2.2 });
        }
      }

      /* ----- face: redraw only when something on it changes ----- */
      const blink = still ? 1 : blinkAt(t);
      const gazeX = clamp(lookX(s) - yaw * 0.5, -1, 1);
      const gazeY = lookY(s);
      // Wide eyes while he is carried, stars in them on the way down.
      const look: Mood = s.falling ? 'excited' : s.carried ? 'waiting' : s.reaction === 'poke' ? 'happy' : s.reaction === 'fail' ? 'sad' : mood;
      const animated = look !== 'idle' && look !== 'listening' && look !== 'happy';
      const key2 = `${look}|${blink < 1 ? blink.toFixed(1) : 1}|${gazeX.toFixed(1)}|${gazeY.toFixed(1)}`;
      if (key2 !== faceKey || (animated && !still && t - faceAt > 0.05)) {
        faceKey = key2;
        faceAt = t;
        drawFace(faceCtx, faceCanvas.width, faceCanvas.height, { mood: look, t, gazeX, gazeY, energy: s.energy, blink });
        faceTexture.needsUpdate = true;
      }
    } else {
      /* ----- dots: one formation per mood, positions eased towards it ----- */
      const n = dotMeshes.length;
      const since2 = since;
      for (let i = 0; i < n; i++) {
        const u = i - (n - 1) / 2; // -2..2
        let x = u * 0.72;
        let y = 0.25;
        let z = 0;
        let sc = 1;
        let scY = 1;
        const tt = still ? 0 : t;
        switch (s.mood) {
          case 'idle':
            y += u * u * 0.06 - 0.12 + Math.sin(tt * 1.6 + i * 0.5) * 0.05; // a soft smile that breathes
            break;
          case 'listening':
            y += Math.sin(tt * 6 + i * 0.9) * 0.05 * (1 + s.energy);
            sc = 0.9;
            break;
          case 'thinking': {
            const a = tt * 3 + (i * Math.PI * 2) / n;
            x = Math.cos(a) * 0.95;
            y = 0.25 + Math.sin(a) * 0.95;
            sc = 0.8 + 0.25 * Math.sin(a - tt * 3 + 1.2);
            break;
          }
          case 'speaking':
            scY = 1 + (0.6 + 1.9 * s.energy) * Math.abs(Math.sin(tt * (7 + i * 1.3) + i * 1.7));
            sc = 0.85;
            break;
          case 'working': {
            // A little conveyor: dots travel along a rounded track.
            const a = tt * 4.5 - i * 0.55;
            x = Math.cos(a) * 1.25;
            y = 0.25 + Math.sin(a * 2) * 0.32;
            z = Math.sin(a) * 0.6;
            sc = 0.75 + 0.2 * Math.sin(a);
            break;
          }
          case 'waiting':
            y += Math.max(0, Math.sin(tt * 5 - i * 0.7)) * 0.42;
            break;
          case 'happy':
          case 'excited': {
            const burst = since2 < 0.5 ? 1 + Math.sin((since2 / 0.5) * Math.PI) * 0.9 : 1;
            x = clamp(x * burst, -1.75, 1.75);
            y += Math.abs(u) * Math.abs(u) * 0.11 * 1 - 0.2 + Math.abs(Math.sin(tt * 6 + i)) * (s.mood === 'excited' ? 0.34 : 0.16); // a grin that bounces
            sc = 1.05;
            break;
          }
          case 'sad':
            y += -0.45 + Math.abs(u) * Math.abs(u) * -0.1 + 0.2;
            y -= 0.25;
            sc = 0.82;
            break;
          case 'sleepy':
            sc = 0.7 + 0.18 * Math.sin(tt * 1.2 - i * 0.6);
            y -= 0.2;
            break;
        }
        const d = dotMeshes[i];
        d.position.set(lerp(d.position.x, x, k), lerp(d.position.y, y, k), lerp(d.position.z, z, k));
        d.scale.set(lerp(d.scale.x, sc, k), lerp(d.scale.y, sc * scY, k), lerp(d.scale.z, sc, k));
      }
      dots.rotation.y = lookX(s) * 0.35;
      dots.rotation.x = lookY(s) * 0.2;
      dotMat.emissiveIntensity = s.mood === 'sad' || s.mood === 'sleepy' ? 0.2 : 0.55;
      if (!still && s.mood === 'excited' && since < 2 && t > emitAt) {
        emitAt = t + 0.08;
        particles.emit('bit', { x: rand(-1.4, 1.4), y: 0.8, vx: rand(-1.4, 1.4), vy: rand(1.4, 3), ttl: 1.2, size: rand(0.14, 0.22), color: CONFETTI[(Math.random() * CONFETTI.length) | 0], gravity: 4.2, spin: rand(-8, 8) });
      }
    }

    particles.update(dt);
    renderer.render(scene, camera);
    canvas.dataset.frames = String(++frames);
    // Asleep and settled: nothing moves until something wakes him, so stop drawing.
    return s.mood === 'sleepy' && !held && s.moodShown > ASLEEP_AFTER && particles.active === 0 && !s.reaction && walkK < 0.01 && airK < 0.01 && Math.abs(jiggle) < 0.002 && Math.abs(jiggleV) < 0.02;
  };
  const stopLoop = runLoop(canvas, s, step);

  return {
    renderer: 'webgl',
    setMood(mood) {
      if (!shared.setMood(mood)) return;
      spin = 0;
      emitAt = 0;
    },
    setWalk: shared.setWalk,
    setGaze: shared.setGaze,
    clearGaze: shared.clearGaze,
    setCarried: shared.setCarried,
    setFalling(on) {
      if (shared.setFalling(on) && !s.reduced) impulse(-1.5); // landing squash
    },
    setWork(kind) {
      s.work = kind;
      canvas.dataset.work = kind;
    },
    setStyle(style) {
      s.style = style;
      applyStyle();
      shared.nudge();
    },
    react(kind) {
      s.reaction = kind;
      s.reactionAt = performance.now();
      canvas.dataset.reaction = kind;
      s.wake();
      if (s.reduced) return;
      if (kind === 'poke') {
        impulse(2.4);
        for (let i = 0; i < 4; i++) particles.emit('heart', { x: rand(-0.7, 0.7), y: rand(0.7, 1.2), vx: rand(-0.3, 0.3), vy: rand(0.6, 1.1), ttl: 1.1, size: rand(0.2, 0.3), color: '#ff7d9c' });
      } else if (kind === 'success') {
        for (let i = 0; i < 5; i++) particles.emit('spark', { x: rand(-1, 1), y: rand(0.5, 1.4), vx: rand(-0.4, 0.4), vy: rand(0.4, 1), ttl: 0.7, size: rand(0.16, 0.26), color: '#b9ffcc', glow: true, spin: 4 });
      } else {
        impulse(-1.6);
        particles.emit('drop', { x: 0.8, y: 0.9, vy: -0.3, ttl: 0.8, size: 0.16, color: '#8fd3ff', gravity: 2 });
      }
    },
    pulse() {
      s.energy = Math.min(1, s.energy + 0.35);
      shared.nudge();
    },
    setAccent(color) {
      if (color === s.accent) return;
      s.accent = color;
      shared.nudge();
      const c = tones(color);
      TOP.set(c.top);
      BOTTOM.set(c.bottom);
      // The body's gradient is baked into its vertex colours, so the surface is made again.
      body.geometry.dispose();
      body.geometry = bodyGeometry(c.belly);
      limb.color.copy(BOTTOM);
      skin.emissive.set(c.emissive);
      limb.emissive.set(c.emissive);
      stalkMat.color.set(c.stalk);
      sky.groundColor.set(c.ground);
      canvas.dataset.accent = color ?? '';
    },
    dispose() {
      cleanup();
      stopLoop();
      ro.disconnect();
      body.geometry.dispose();
      particles.dispose();
      for (const d of disposables) d.dispose();
      renderer.dispose();
    },
  };
}

/* ------------------------------------------------------------------ fallback */

function mount2d(canvas: HTMLCanvasElement, options: Options): AvatarHandle {
  const g = canvas.getContext('2d');
  const shared = sharedState(canvas, options);
  const { s, cleanup } = shared;
  canvas.dataset.renderer = '2d';
  const face = document.createElement('canvas');
  face.width = 384;
  face.height = 256;
  const fg = face.getContext('2d');
  let last = 0;
  let t = 0;
  let walkK = 0;
  let carryK = 0;
  let fallK = 0;
  let land = 0;
  let frames = 0;
  const ro = new ResizeObserver(() => shared.nudge());
  ro.observe(canvas);
  const step = (now: number): boolean => {
    if (!g || !fg) return true;
    if (now - last < (moving(s) ? 30 : 50)) return false;
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    if (!s.reduced) t += dt;
    s.moodShown += dt;
    const k = 1 - Math.pow(0.0015, dt);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = (canvas.width = (canvas.clientWidth || 160) * dpr);
    const h = (canvas.height = (canvas.clientHeight || 160) * dpr);
    s.energy = Math.max(0, s.energy - 0.08);
    const since = (now - s.moodSince) / 1000;
    const held = s.carried || s.falling;
    const mood: Mood = held ? 'idle' : s.mood;
    walkK = lerp(walkK, s.walk ? 1 : 0, k);
    carryK = lerp(carryK, s.carried && !s.falling ? 1 : 0, k);
    fallK = lerp(fallK, s.falling ? 1 : 0, k);
    land = lerp(land, 0, k);
    const r = Math.min(w, h) * 0.33;
    const hopping = (mood === 'happy' || mood === 'excited') && since < 1.6;
    // A bob while walking, a float on the way down.
    const bob = Math.abs(Math.sin(t * WALK.rate)) * r * 0.06 * walkK + Math.sin(t * 2.5) * r * 0.05 * fallK;
    const cy = h * 0.56 - (hopping ? Math.abs(Math.sin(since * 6.4)) * r * 0.3 : 0) + Math.sin(t * 2) * r * 0.02 - bob;
    const cx = w / 2 + s.walk * r * 0.06 * walkK;
    g.clearRect(0, 0, w, h);
    canvas.dataset.frames = String(++frames);
    const rest = s.mood === 'sleepy' && !held && s.moodShown > ASLEEP_AFTER && walkK < 0.01 && carryK < 0.01 && fallK < 0.01 && land < 0.01;
    if (s.style === 'dots') {
      g.fillStyle = moodHex(s.mood, s.accent);
      for (let i = 0; i < 5; i++) {
        g.beginPath();
        g.arc(w / 2 + (i - 2) * r * 0.5, cy + Math.sin(t * 3 + i) * r * 0.12, r * 0.17, 0, Math.PI * 2);
        g.fill();
      }
      return rest;
    }
    const c = tones(s.accent);
    g.save();
    // A tilt that sways while he is carried, a waddle while walking, a rock while floating.
    g.translate(cx, cy);
    g.rotate(Math.sin(t * 2.3) * 0.16 * carryK + Math.sin(t * WALK.rate) * 0.06 * walkK + Math.sin(t * 3.1) * 0.1 * fallK);
    if (fallK > 0.02) {
      // The antenna and its dot, going round like a propeller.
      const top = -r * 0.95;
      g.strokeStyle = c.stalk;
      g.lineWidth = Math.max(1, r * 0.05);
      g.beginPath();
      g.moveTo(0, top);
      g.lineTo(0, top - r * 0.3 * fallK);
      g.stroke();
      g.fillStyle = moodHex(s.mood, s.accent);
      g.beginPath();
      g.arc(Math.cos(t * 30) * r * 0.34 * fallK, top - r * 0.3 * fallK + Math.sin(t * 30) * r * 0.07 * fallK, r * 0.1, 0, Math.PI * 2);
      g.fill();
    }
    const grad = g.createLinearGradient(0, -r, 0, r);
    grad.addColorStop(0, c.top);
    grad.addColorStop(1, c.bottom);
    g.fillStyle = grad;
    const stretch = 1 + 0.06 * carryK + 0.03 * fallK - land * 0.12;
    g.beginPath();
    g.ellipse(0, r * (1 - stretch) * 0.97, r * 1.08 * (1 + land * 0.08), r * (mood === 'sad' ? 0.9 : 0.97) * stretch, 0, 0, Math.PI * 2);
    g.fill();
    const look: Mood = s.falling ? 'excited' : s.carried ? 'waiting' : mood;
    drawFace(fg, face.width, face.height, { mood: look, t, gazeX: s.walk || lookX(s), gazeY: lookY(s), energy: s.energy, blink: s.reduced ? 1 : blinkAt(t) });
    g.drawImage(face, -r * 0.98 + (s.walk * 2 * walkK + lookX(s) * (1 - walkK)) * r * 0.06, -r * 0.72, r * 1.96, r * 1.3);
    g.restore();
    return rest;
  };
  const stopLoop = runLoop(canvas, s, step);
  return {
    renderer: '2d',
    setMood(mood) {
      shared.setMood(mood);
    },
    setWalk: shared.setWalk,
    setGaze: shared.setGaze,
    clearGaze: shared.clearGaze,
    setCarried: shared.setCarried,
    setFalling(on) {
      if (shared.setFalling(on) && !s.reduced) land = 1; // landing squash
    },
    setWork(kind) {
      s.work = kind;
      canvas.dataset.work = kind;
    },
    setStyle(style) {
      s.style = style;
      canvas.dataset.style = style;
      shared.nudge();
    },
    react(kind) {
      canvas.dataset.reaction = kind;
      shared.nudge();
    },
    pulse() {
      s.energy = Math.min(1, s.energy + 0.35);
      shared.nudge();
    },
    setAccent(color) {
      s.accent = color;
      canvas.dataset.accent = color ?? '';
      shared.nudge();
    },
    dispose() {
      cleanup();
      stopLoop();
      ro.disconnect();
    },
  };
}

declare global {
  interface Window {
    OkiAvatar?: {
      mount: typeof mount;
      /** Geometry of the character inside a square canvas, as fractions of the canvas size, so the host can stand him on a line: where the feet touch (from the top), and how wide the body is. */
      layout: { footline: number; bodyWidth: number };
      /** How far he should travel per second while walking so the feet do not slide, in body widths per second. */
      walkSpeed: number;
    };
  }
}
window.OkiAvatar = { mount, layout, walkSpeed };
