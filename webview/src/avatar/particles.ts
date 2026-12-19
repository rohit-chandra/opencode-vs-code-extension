import { AdditiveBlending, CanvasTexture, NormalBlending, Sprite, SpriteMaterial } from 'three';
import type { Color, Object3D, Texture } from 'three';

export type ParticleKind =
  | 'spark'
  | 'heart'
  | 'zed'
  | 'bit'
  | 'dot'
  | 'ask'
  | 'drop'
  | 'code'
  | 'term'
  // Used by the moves (see props.ts).
  | 'flame'
  | 'bolt'
  | 'check'
  | 'streak'
  | 'note'
  | 'key'
  | 'rewind';

type Draw = (g: CanvasRenderingContext2D, s: number) => void;

function icon(draw: Draw): CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  draw(g, 64);
  return new CanvasTexture(c);
}

function glyph(text: string): Draw {
  return (g, s) => {
    g.fillStyle = '#fff';
    g.font = `800 ${s * 0.5}px ui-monospace, 'DejaVu Sans Mono', Menlo, Consolas, monospace`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(text, s / 2, s * 0.54, s * 0.96);
  };
}

/** Every particle's picture, drawn white so a sprite can take any colour. */
const DRAW: Record<ParticleKind, Draw> = {
  spark: (g, s) => {
    g.fillStyle = '#fff';
    g.beginPath();
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4;
      const r = i % 2 === 0 ? s * 0.48 : s * 0.13;
      g.lineTo(s / 2 + Math.cos(a) * r, s / 2 + Math.sin(a) * r);
    }
    g.fill();
  },
  heart: (g, s) => {
    g.fillStyle = '#fff';
    g.beginPath();
    g.moveTo(s * 0.5, s * 0.86);
    g.bezierCurveTo(s * 0.02, s * 0.5, s * 0.16, s * 0.1, s * 0.5, s * 0.32);
    g.bezierCurveTo(s * 0.84, s * 0.1, s * 0.98, s * 0.5, s * 0.5, s * 0.86);
    g.fill();
  },
  zed: (g, s) => {
    g.strokeStyle = '#fff';
    g.lineWidth = s * 0.13;
    g.lineCap = 'round';
    g.lineJoin = 'round';
    g.beginPath();
    g.moveTo(s * 0.24, s * 0.24);
    g.lineTo(s * 0.76, s * 0.24);
    g.lineTo(s * 0.24, s * 0.76);
    g.lineTo(s * 0.76, s * 0.76);
    g.stroke();
  },
  bit: (g, s) => {
    g.fillStyle = '#fff';
    g.beginPath();
    g.roundRect(s * 0.2, s * 0.3, s * 0.6, s * 0.4, s * 0.08);
    g.fill();
  },
  dot: (g, s) => {
    g.fillStyle = '#fff';
    g.beginPath();
    g.arc(s / 2, s / 2, s * 0.4, 0, Math.PI * 2);
    g.fill();
  },
  ask: (g, s) => {
    g.fillStyle = '#fff';
    g.font = `900 ${s * 0.9}px system-ui, sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText('?', s / 2, s * 0.54);
  },
  code: glyph('</>'),
  term: glyph('>_'),
  drop: (g, s) => {
    g.fillStyle = '#fff';
    g.beginPath();
    g.moveTo(s * 0.5, s * 0.1);
    g.quadraticCurveTo(s * 0.9, s * 0.62, s * 0.5, s * 0.9);
    g.quadraticCurveTo(s * 0.1, s * 0.62, s * 0.5, s * 0.1);
    g.fill();
  },
  // The moves' pictures.
  flame: (g, s) => {
    const gr = g.createRadialGradient(s / 2, s * 0.62, 0, s / 2, s * 0.62, s * 0.42);
    gr.addColorStop(0, 'rgba(255,255,255,1)');
    gr.addColorStop(0.45, 'rgba(255,255,255,0.55)');
    gr.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gr;
    g.beginPath();
    g.moveTo(s * 0.5, s * 0.02);
    g.quadraticCurveTo(s * 0.88, s * 0.55, s * 0.5, s * 0.98);
    g.quadraticCurveTo(s * 0.12, s * 0.55, s * 0.5, s * 0.02);
    g.fill();
  },
  bolt: (g, s) => {
    g.strokeStyle = '#fff';
    g.lineWidth = s * 0.08;
    g.lineJoin = 'round';
    g.beginPath();
    g.moveTo(s * 0.58, s * 0.04);
    g.lineTo(s * 0.34, s * 0.46);
    g.lineTo(s * 0.62, s * 0.5);
    g.lineTo(s * 0.4, s * 0.96);
    g.stroke();
  },
  check: (g, s) => {
    g.fillStyle = '#fff';
    g.beginPath();
    g.arc(s / 2, s / 2, s * 0.46, 0, Math.PI * 2);
    g.fill();
    // The tick is cut out of the disc.
    g.globalCompositeOperation = 'destination-out';
    g.lineWidth = s * 0.12;
    g.lineCap = 'round';
    g.lineJoin = 'round';
    g.beginPath();
    g.moveTo(s * 0.28, s * 0.52);
    g.lineTo(s * 0.44, s * 0.68);
    g.lineTo(s * 0.73, s * 0.36);
    g.stroke();
  },
  streak: (g, s) => {
    const gr = g.createLinearGradient(0, 0, s, 0);
    gr.addColorStop(0, 'rgba(255,255,255,0)');
    gr.addColorStop(0.7, 'rgba(255,255,255,0.9)');
    gr.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gr;
    g.fillRect(0, s * 0.46, s, s * 0.08);
  },
  note: (g, s) => {
    g.fillStyle = '#fff';
    g.beginPath();
    g.ellipse(s * 0.36, s * 0.74, s * 0.16, s * 0.12, -0.4, 0, Math.PI * 2);
    g.fill();
    g.fillRect(s * 0.47, s * 0.14, s * 0.07, s * 0.6);
    g.beginPath();
    g.moveTo(s * 0.5, s * 0.14);
    g.quadraticCurveTo(s * 0.86, s * 0.24, s * 0.8, s * 0.48);
    g.quadraticCurveTo(s * 0.74, s * 0.32, s * 0.52, s * 0.3);
    g.fill();
  },
  key: (g, s) => {
    g.fillStyle = '#fff';
    g.beginPath();
    g.arc(s * 0.3, s * 0.36, s * 0.2, 0, Math.PI * 2);
    g.fill();
    g.fillRect(s * 0.4, s * 0.31, s * 0.5, s * 0.1);
    g.fillRect(s * 0.72, s * 0.38, s * 0.07, s * 0.16);
    g.fillRect(s * 0.83, s * 0.38, s * 0.07, s * 0.12);
    g.globalCompositeOperation = 'destination-out';
    g.beginPath();
    g.arc(s * 0.28, s * 0.36, s * 0.08, 0, Math.PI * 2);
    g.fill();
  },
  rewind: (g, s) => {
    g.strokeStyle = '#fff';
    g.lineWidth = s * 0.1;
    g.lineCap = 'round';
    g.beginPath();
    g.arc(s / 2, s / 2, s * 0.32, -0.3, Math.PI * 1.45);
    g.stroke();
    g.fillStyle = '#fff';
    g.beginPath();
    g.moveTo(s * 0.86, s * 0.22);
    g.lineTo(s * 0.86, s * 0.52);
    g.lineTo(s * 0.6, s * 0.4);
    g.fill();
  },
};

/** The moods' own particles: drawn up front, as they always were. */
const MOOD_KINDS: ParticleKind[] = ['spark', 'heart', 'zed', 'bit', 'dot', 'ask', 'code', 'term', 'drop'];

/**
 * The particles' textures; one bank can serve several pools. The moods' are made at once, the
 * moves' only the first time one is used, so a companion that never plays a move makes none.
 */
export class TextureBank {
  private made = new Map<ParticleKind, Texture>();
  constructor() {
    for (const kind of MOOD_KINDS) this.get(kind);
  }
  get(kind: ParticleKind): Texture {
    let t = this.made.get(kind);
    if (!t) this.made.set(kind, (t = icon(DRAW[kind])));
    return t;
  }
  dispose(): void {
    for (const t of this.made.values()) t.dispose();
    this.made.clear();
  }
}

interface Particle {
  sprite: Sprite;
  life: number;
  ttl: number;
  vx: number;
  vy: number;
  vz: number;
  gravity: number;
  size: number;
  spin: number;
  grow: number;
}

export interface EmitOptions {
  x: number;
  y: number;
  z?: number;
  vx?: number;
  vy?: number;
  vz?: number;
  ttl?: number;
  size?: number;
  color?: string | number | Color;
  gravity?: number;
  spin?: number;
  /** Size multiplier reached at the end of life (1 = constant). */
  grow?: number;
  glow?: boolean;
  /** A fixed rotation on screen, in radians (a streak along its path); otherwise random when it spins. */
  rot?: number;
}

/** A small fixed pool of sprites for confetti, sparks, hearts and sleepy z's. No allocation while running. */
export class Particles {
  private pool: Particle[] = [];
  private next = 0;
  active = 0;

  /** @param textures shared with another pool; a pool that makes its own bank disposes it */
  constructor(
    parent: Object3D,
    count = 28,
    private readonly textures = new TextureBank(),
    private readonly ownsTextures = true,
  ) {
    for (let i = 0; i < count; i++) {
      const sprite = new Sprite(new SpriteMaterial({ transparent: true, depthWrite: false, opacity: 0 }));
      sprite.visible = false;
      parent.add(sprite);
      this.pool.push({ sprite, life: 0, ttl: 0, vx: 0, vy: 0, vz: 0, gravity: 0, size: 0.2, spin: 0, grow: 1 });
    }
  }

  emit(kind: ParticleKind, o: EmitOptions): void {
    const p = this.pool[this.next];
    this.next = (this.next + 1) % this.pool.length;
    const m = p.sprite.material;
    m.map = this.textures.get(kind);
    m.color.set(o.color ?? 0xffffff);
    m.blending = o.glow ? AdditiveBlending : NormalBlending;
    m.rotation = o.rot ?? Math.random() * (o.spin ? Math.PI * 2 : 0);
    m.needsUpdate = true;
    p.sprite.position.set(o.x, o.y, o.z ?? 0.9);
    p.sprite.visible = true;
    p.life = 0;
    p.ttl = o.ttl ?? 1;
    p.vx = o.vx ?? 0;
    p.vy = o.vy ?? 0;
    p.vz = o.vz ?? 0;
    p.gravity = o.gravity ?? 0;
    p.size = o.size ?? 0.2;
    p.spin = o.spin ?? 0;
    p.grow = o.grow ?? 1;
  }

  /** @returns number of live particles */
  update(dt: number): number {
    let live = 0;
    for (const p of this.pool) {
      if (!p.sprite.visible) continue;
      p.life += dt;
      const k = p.life / p.ttl;
      if (k >= 1) {
        p.sprite.visible = false;
        continue;
      }
      live++;
      p.vy -= p.gravity * dt;
      p.sprite.position.x += p.vx * dt;
      p.sprite.position.y += p.vy * dt;
      p.sprite.position.z += p.vz * dt;
      const size = p.size * (1 + (p.grow - 1) * k) * Math.min(1, k * 8);
      p.sprite.scale.set(size, size, 1);
      p.sprite.material.opacity = k < 0.7 ? 1 : 1 - (k - 0.7) / 0.3;
      p.sprite.material.rotation += p.spin * dt;
    }
    this.active = live;
    return live;
  }

  /** The bank this pool draws from, for another pool or a sprite of its own. */
  get bank(): TextureBank {
    return this.textures;
  }

  clear(): void {
    for (const p of this.pool) p.sprite.visible = false;
    this.active = 0;
  }

  dispose(): void {
    for (const p of this.pool) {
      p.sprite.removeFromParent();
      p.sprite.material.dispose();
    }
    if (this.ownsTextures) this.textures.dispose();
  }
}
