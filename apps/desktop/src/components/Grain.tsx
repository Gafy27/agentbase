// The ASCII grain: a field of mono glyphs drifting on a slow noise, drawn on a canvas behind a panel. A port of the landing page's
// GrainField (run.cloud's AsciiField), recolored. "calm" is the purple of the hero, used only for empty states; "sparse" is the gray
// used everywhere else. The element is decorative: aria-hidden, no pointer events. It stops when it is offscreen or the window is
// hidden, and draws one still frame when the user prefers reduced motion.

import { useEffect, useRef, type CSSProperties } from "react";

export type GrainTone = "calm" | "sparse";

/** Glyphs for field values up to .49, light to dark. */
const RAMP = " .:-=";
const CALM = ["#12102a", "#20205a", "#2f2f8a", "#3d3fb9", "#4b4ee9", "#5d5feb", "#6e71ee", "#8082f0", "#9193f2"];
const SPARSE = ["#2a2a2a", "#3d3d3d", "#555555", "#6b6b6b", "#8f8f8f"];
const FONT_PX = 11;
const LINE_HEIGHT = 1.06;
const LETTER_SPACING = 0.5;
/** Physical size, in px, of one unit of the noise: the field has the same shape at any window size. */
const UNIT_PX = 70;
const STEP_MS = 50;
/** Drift speeds of the four layers. */
const LAYERS: [number, number][] = [
  [3.6, 0.7],
  [1, 0.5],
  [2.3, -0.25],
  [0.65, 0.9],
];

const smooth = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Four domain-warped sine layers, in about [-1, 1]. */
function field(x: number, y: number, t: number): number {
  let sum = 0;
  LAYERS.forEach(([dx, dy], i) => {
    const wx = x + 0.35 * Math.sin(y * 2.1 + t * dx * 0.5 + i * 1.7);
    const wy = y + 0.35 * Math.cos(x * 1.9 - t * dy * 0.5 + i * 0.9);
    sum += Math.sin(wx * (3 + i) + t * dx) * Math.cos(wy * (2.5 + i * 0.7) - t * dy);
  });
  return sum / LAYERS.length;
}

/** A slower noise in [0, 1] that gates the sparse tone into clumps. */
function gate(x: number, y: number, t: number, seed: number): number {
  const a = 0.5 + 0.5 * Math.sin(x * 2.3 + seed * 1.37) * Math.cos(y * 1.7 - seed * 0.71);
  const b = 0.5 + 0.5 * Math.sin((x + y) * 1.3 - t * 0.03 + seed);
  return (a + b) / 2;
}

export interface GrainProps {
  tone?: GrainTone;
  /** Shifts the clump pattern, so two grains on one screen differ. */
  seed?: number;
  /** A CSS gradient for mask-image: the grain shows only where it is opaque. */
  mask?: string;
  /** Fade toward all four edges. Panels that shape their edges with `mask` pass false. */
  fade?: boolean;
  /** Global alpha, 0 to 1. */
  dim?: number;
}

export function Grain({ tone = "sparse", seed = 0, mask, fade = true, dim = 1 }: GrainProps) {
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const el = host.current;
    const cv = canvas.current;
    const ctx = cv?.getContext("2d");
    if (!el || !cv || !ctx) return;

    const palette = tone === "calm" ? CALM : SPARSE;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    const lineH = FONT_PX * LINE_HEIGHT;
    let live = true;
    let visible = true;
    let timer: number | undefined;
    let w = 0;
    let h = 0;
    let cellW = 1;
    let cols = 0;
    let rows = 0;
    const start = performance.now();

    const measure = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      w = el.clientWidth;
      h = el.clientHeight;
      cv.width = Math.max(1, Math.round(w * dpr));
      cv.height = Math.max(1, Math.round(h * dpr));
      cv.style.width = `${w}px`;
      cv.style.height = `${h}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.font = `${FONT_PX}px "Noto Sans Mono", ui-monospace, monospace`;
      ctx.textBaseline = "top";
      cellW = ctx.measureText("M").width + LETTER_SPACING;
      rows = Math.max(8, Math.round(h / lineH));
      cols = Math.max(20, Math.ceil(w / cellW) + 2);
    };

    const draw = (t: number) => {
      ctx.clearRect(0, 0, w, h);
      const drift = t * 0.55;
      const raw = new Float32Array(rows * cols);
      let lo = Infinity;
      let hi = -Infinity;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const v = field((c * cellW) / UNIT_PX, (r * lineH) / UNIT_PX, drift);
          raw[r * cols + c] = v;
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
      const span = hi - lo || 1;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          // Normalised to the field's own range, then compressed to the calm band .12 to .46.
          let v = 0.12 + (((raw[r * cols + c] ?? lo) - lo) / span) * 0.34;
          if (fade) {
            const ex = c / (cols - 1);
            const ey = r / (rows - 1);
            v *= smooth(0, 0.25, Math.min(ex, 1 - ex, ey, 1 - ey));
          }
          if (tone === "sparse") {
            const open = smooth(fade ? 0.4 : 0.12, fade ? 0.64 : 0.42, gate((c * cellW) / UNIT_PX, (r * lineH) / UNIT_PX, t, seed));
            if (open < 0.5) continue;
            v = Math.min(0.49, 0.14 + v * 0.8);
          }
          if (v < 0.06) continue;
          const shade = Math.min(palette.length - 1, Math.floor((v / 0.5) * palette.length));
          const glyph = RAMP[Math.min(RAMP.length - 1, Math.floor(v * 10))] ?? " ";
          ctx.fillStyle = palette[shade] ?? palette[0] ?? "#8f8f8f";
          ctx.fillText(glyph, c * cellW, r * lineH);
        }
      }
    };

    // Time steps every 50 ms, as on the landing page; reduced motion keeps the first frame.
    const frame = () => 0.05 * Math.round((performance.now() - start) / STEP_MS) + 6;
    const moving = () => visible && !document.hidden && !reduced.matches;
    const sync = () => {
      if (timer !== undefined) window.clearInterval(timer);
      timer = undefined;
      if (moving()) timer = window.setInterval(() => live && draw(frame()), STEP_MS);
      else draw(6);
    };
    const relayout = () => {
      measure();
      sync();
    };

    measure();
    sync();
    const io = new IntersectionObserver(
      ([entry]) => {
        visible = entry?.isIntersecting ?? true;
        sync();
      },
      { rootMargin: "160px 0px" },
    );
    io.observe(el);
    const ro = new ResizeObserver(relayout);
    ro.observe(el);
    document.addEventListener("visibilitychange", sync);
    reduced.addEventListener("change", sync);
    // Glyph widths are measured, so the grid is laid out again once the mono font has loaded.
    void document.fonts?.ready.then(() => live && relayout());

    return () => {
      live = false;
      if (timer !== undefined) window.clearInterval(timer);
      io.disconnect();
      ro.disconnect();
      document.removeEventListener("visibilitychange", sync);
      reduced.removeEventListener("change", sync);
    };
  }, [tone, seed, fade]);

  const style: CSSProperties = { opacity: dim };
  if (mask) {
    style.maskImage = mask;
    style.WebkitMaskImage = mask;
  }
  return (
    <div ref={host} className="grain" aria-hidden="true" style={style}>
      <canvas ref={canvas} />
    </div>
  );
}
