"use client";
/* v22: ?grain=e2b. Same field, noise, timing and mask as the default hero GrainField (calm tone), but each 4px cell is an
   e2b.dev-style square dot instead of a glyph. The field value is ordered-dithered with e2b's 8x8 Bayer matrix, so strong areas
   are nearly solid dots and weak areas dither out into sparse dots. One dot color, on/off only.
   ~20fps in 50ms steps like GrainField; paused when offscreen or the tab is hidden; still frame for prefers-reduced-motion. */
import { useEffect, useRef } from "react";
const PITCH = 4; // CSS px per cell
const DOT = 2;   // CSS px square dot, 1px gap
const DOT_COLOR = "#a9abf6";
const GRAY_DOT = "#6b6b6b"; // v23: gray dot color for the sections below the hero
// tuning: field C (calm) spans ~0.12..0.46; map to dither density
const CUT = 0.15;
const LO = 0.12, HI = 0.46, GAMMA = 1.6, MAXD = 1.0;
// e2b.dev bayer8Pattern, index = x + y*8, values /64
const BAYER = [
  0, 48, 12, 60, 3, 51, 15, 63,
  32, 16, 44, 28, 35, 19, 47, 31,
  8, 56, 4, 52, 11, 59, 7, 55,
  40, 24, 36, 20, 43, 27, 39, 23,
  2, 50, 14, 62, 1, 49, 13, 61,
  34, 18, 46, 30, 33, 17, 45, 29,
  10, 58, 6, 54, 9, 57, 5, 53,
  42, 26, 38, 22, 41, 25, 37, 21,
].map((v) => (v + 0.5) / 64);
const LAYERS = [
  { driftX: 3.6, driftY: 0.7, phase: 0, scale: 1.18, strength: 1, threshold: 0.53 },
  { driftX: 1, driftY: 0.5, phase: 3.5, scale: 1.25, strength: 1, threshold: 0.51 },
  { driftX: 2.3, driftY: -0.25, phase: 1.8, scale: 1.05, strength: 0.82, threshold: 0.52 },
  { driftX: 0.65, driftY: 0.9, phase: 5.9, scale: 1.38, strength: 0.76, threshold: 0.5 },
];
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const smooth = (a: number, b: number, v: number) => { const t = clamp01((v - a) / (b - a)); return t * t * (3 - 2 * t); };
function blobs(col: number, row: number, t: number, phase: number, gain: number, sharp: number) {
  let o = 0;
  for (const u of LAYERS) {
    const n = (col - t * u.driftX) * 0.03 * u.scale * 0.9 + phase + u.phase;
    const c = (row - t * u.driftY) * 0.076 * u.scale * 0.9 + 0.6 * u.phase;
    const d = n + 0.8 * (Math.sin(2.1 * c * 0.6 + 0.03 * t) + 0.6 * Math.sin((1.3 * n - 0.7 * c) * 0.6 - 0.02 * t)) + 0.1 * Math.sin(5.3 * c - 3.1 * n + 0.05 * t);
    const f = c + 0.8 * (Math.sin(1.9 * n * 0.6 - 0.025 * t) + 0.6 * Math.sin((1.6 * c + 0.9 * n) * 0.6 + 0.018 * t)) + 0.1 * Math.sin(4.7 * n + 2.9 * c - 0.04 * t);
    const h = 0.5 * (0.5 + 0.125 * (Math.sin(0.47 * d) + Math.sin(0.58 * f + 1.2) + Math.sin((d + f) * 0.36 - 0.7) + Math.sin(0.29 * d - 0.42 * f + 2.1)))
      + 0.08 * (0.5 + 0.5 * Math.sin(0.68 * d + 0.34 * f + 1.1 * Math.sin(0.31 * f + u.phase)))
      + 0.42 * (0.5 + (Math.sin(1.42 * d + 0.7 * Math.sin(0.71 * f)) + Math.sin(1.67 * f - 0.55 * Math.sin(0.63 * d)) + 0.75 * Math.sin(2.65 * d - 1.86 * f + 0.8) + 0.45 * Math.sin(4.1 * d + 3.2 * f - 1.4)) / 6.4);

    const p = (gain - 1) * 0.14;
    const m = 0.46 * smooth(u.threshold - 0.18 - p, 0.76, h);
    const g = smooth(u.threshold + 0.09 - 0.35 * p, 0.88, h);
    o = Math.max(o, (m + g * g * 0.52 * sharp) * u.strength);
  }
  return Math.pow(o, 1.06);
}
export function E2bField({ dim = 1, mask, className = "", tone = "calm", fade = true, seed = 0 }: { dim?: number; mask?: string; className?: string; tone?: "calm" | "sparse"; fade?: boolean; seed?: number }) {
  const sparse = tone === "sparse";
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = ref.current;
    if (!host) return;
    const canvas = document.createElement("canvas");
    canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;display:block";
    host.appendChild(canvas);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    const epoch = performance.now();
    let W = 0, H = 0, dpr = 1, fs = 11, ff = "monospace", ls = 0.5;
    let asciiCw = 7.1, asciiLh = 11.66, arows = 8;
    let raf = 0, visible = true, running = false;
    const measure = () => {
      const cs = getComputedStyle(host);
      fs = parseFloat(cs.fontSize) || 11;
      ff = cs.fontFamily;
      ls = cs.letterSpacing === "normal" ? 0 : parseFloat(cs.letterSpacing) || 0;
      W = host.clientWidth; H = host.clientHeight;
      arows = Math.max(8, Math.round(H / (1.06 * fs)));
      asciiLh = H > 0 ? H / arows : 1.06 * fs;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.round(W * dpr));
      canvas.height = Math.max(1, Math.round(H * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.font = fs + "px " + ff;
      try { (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = ls + "px"; } catch {}
      const m = ctx.measureText("M");
      asciiCw = m.width || 0.6 * fs + ls;
    };
    const draw = (time: number) => {
      ctx.clearRect(0, 0, W + 2, H + 2);
      // identical coarse grid to the ASCII hero
      const lcols = Math.max(20, Math.ceil(W / asciiCw) + 2);
      const e = time * 0.55;
      const G = Math.floor((lcols - 1) / 2) + 2, I = Math.floor((arows - 1) / 2) + 2;
      const coarse = new Float32Array(G * I);
      let lo = Infinity, hi = -Infinity;
      for (let t = 0; t <= I - 1; t++) {
        for (let g = 0; g < G; g++) {
          const v = blobs(2 * g, 2 * t, e + 10, 0, 1, 1);
          coarse[t * G + g] = v;
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
      const span = Math.max(1e-6, hi - lo);
      const gate = new Float32Array(G * I);
      for (let t = 0; t <= I - 1; t++) {
        for (let g = 0; g < G; g++) {
          const i = t * G + g;
          const n = (coarse[i]! - lo) / span;
          coarse[i] = 0.12 + 0.34 * smooth(0.05, 0.95, n);
          if (sparse) gate[i] = blobs(2 * g + 40 + seed * 29, 2 * t + 17 + seed * 17, e * 0.8 + 3 + seed * 5, 2.3, 1, 1);
        }
      }
      let glo = Infinity, ghi = -Infinity;
      if (sparse) { for (let i = 0; i < gate.length; i++) { if (gate[i]! < glo) glo = gate[i]!; if (gate[i]! > ghi) ghi = gate[i]!; } }
      const gspan = Math.max(1e-6, ghi - glo);
      const cols = Math.ceil(W / PITCH) + 1, rows = Math.ceil(H / PITCH) + 1;
      ctx.fillStyle = sparse ? GRAY_DOT : DOT_COLOR;
      ctx.globalAlpha = dim;
      for (let row = 0; row < rows; row++) {
        const fr = (row * PITCH + PITCH / 2) / asciiLh;
        for (let b = 0; b < cols; b++) {
          const fb = (b * PITCH + PITCH / 2) / asciiCw;
          const r = Math.floor(fb / 2), i = Math.floor(fr / 2);
          const u = (fb - 2 * r) / 2, c = (fr - 2 * i) / 2;
          const h = Math.min(i, I - 1) * G + Math.min(r, G - 1);
          const h1 = Math.min(r + 1, G - 1) - Math.min(r, G - 1);
          const hG = Math.min(i + 1, I - 1) * G - Math.min(i, I - 1) * G;
          const p = coarse[h]! + (coarse[h + h1]! - coarse[h]!) * u;
          const m = h + hG;
          let C = p + (coarse[m]! + (coarse[m + h1]! - coarse[m]!) * u - p) * c;
          if (sparse) {
            // same sparse gating as GrainField tone="sparse"; edge uses the ASCII grid coordinates of this sample
            const gp = gate[h]! + (gate[h + h1]! - gate[h]!) * u;
            const gN = ((gp + (gate[m]! + (gate[m + h1]! - gate[m]!) * u - gp) * c) - glo) / gspan;
            const clump = fade ? smooth(0.4, 0.64, gN) : smooth(0.12, 0.42, gN);
            const ex = Math.min(fb / lcols, 1 - fb / lcols) * 2, ey = Math.min(fr / arows, 1 - fr / arows) * 2;
            const edge = fade ? smooth(0, 0.35, ex) * smooth(0, 0.45, ey) : 1;
            C = C * clump * edge;
            if (C < 0.06) continue;
            C = Math.min(0.49, 0.14 + C * 0.8);
          }
          C = clamp01(C);
          const n = clamp01(((C - LO) / (HI - LO) - CUT) / (1 - CUT));
          const dens = MAXD * Math.pow(n, GAMMA);
          if (dens > BAYER[(row % 8) * 8 + (b % 8)]!) ctx.fillRect(b * PITCH, row * PITCH, DOT, DOT);
        }
      }
    };
    const tNow = () => 0.05 * Math.round((performance.now() - epoch) / 50) + 6;
    // tNow moves in 50ms steps, so a frame is drawn only when the step changes: ~20fps, not one full redraw per display frame.
    let last = -1;
    const loop = () => { if (!running) return; raf = requestAnimationFrame(loop); const t = tNow(); if (t !== last) { last = t; draw(t); } };
    const start = () => { if (running || reduced.matches || !visible || document.hidden) return; running = true; raf = requestAnimationFrame(loop); };
    const stop = () => { running = false; cancelAnimationFrame(raf); };
    const io = new IntersectionObserver((en) => { visible = en[0]?.isIntersecting ?? true; if (visible) start(); else stop(); }, { rootMargin: "160px 0px" });
    io.observe(host);
    const onVis = () => { if (document.hidden) stop(); else start(); };
    document.addEventListener("visibilitychange", onVis);
    const onRed = () => { if (reduced.matches) { stop(); draw(6); } else start(); };
    reduced.addEventListener("change", onRed);
    const ro = new ResizeObserver(() => { measure(); draw(reduced.matches ? 6 : tNow()); });
    ro.observe(host);
    measure();
    draw(reduced.matches ? 6 : tNow());
    (document as Document & { fonts?: FontFaceSet }).fonts?.ready.then(() => { measure(); draw(reduced.matches ? 6 : tNow()); });
    start();
    return () => { stop(); io.disconnect(); ro.disconnect(); document.removeEventListener("visibilitychange", onVis); reduced.removeEventListener("change", onRed); canvas.remove(); };
  }, [dim, tone, fade, seed, sparse]);
  return (
    <div
      ref={ref}
      aria-hidden="true"
      className={"pointer-events-none absolute inset-0 overflow-hidden font-mono " + className}
      style={{ fontSize: 11, lineHeight: 1.06, letterSpacing: 0.5, ...(mask ? { WebkitMaskImage: mask, maskImage: mask } : null) }}
    />
  );
}
