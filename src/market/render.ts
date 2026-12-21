import { createCanvas } from "@napi-rs/canvas";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type Ctx, drawOdometer, fitWrapped, font, odometerWidth, registerFonts, rrect } from "../engine/draw.ts";
import { easeInOutCubic, easeOutBack, easeOutCubic, formatCount, lerp, prog } from "../engine/util.ts";
import { type MarketData, monthName, pctChange, type Stat } from "./data.ts";

export interface Agent {
  name: string;
  brokerage: string;
  phone: string;
  /** closing question on the last card */
  callToAction: string;
}

export interface MarketVideo {
  data: MarketData;
  agent: Agent;
  /** music file to mix in, or null for a silent track */
  audio: string | null;
}

export const W = 1080;
export const H = 1920;
export const FPS = 30;
export const DURATION = 19;
/** scene start times (sec): value, 5-year chart, metro stats, agent card */
export const SCENES = [0, 4.6, 10, 15.4] as const;

const C = {
  bg0: "#0B1626",
  bg1: "#13243B",
  card: "#1A2E49",
  line: "#2A4263",
  text: "#FFFFFF",
  dim: "#9DB0C9",
  gold: "#F2B544",
  up: "#3DDC97",
  down: "#FF7A7A",
};
// keep clear of the player's title/buttons: nothing important below 1500 or right of 930 low down
const L = 84;
const R = 996;
const CX = W / 2;

const money = (n: number) => `$${formatCount(n)}`;
const signed = (p: number) => `${p >= 0 ? "+" : "−"}${Math.abs(p).toFixed(1)}%`;

function text(ctx: Ctx, s: string, x: number, y: number, weight: number, size: number, color: string, align: CanvasTextAlign = "left") {
  ctx.font = font(weight, size);
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = "alphabetic";
  ctx.fillText(s, x, y);
}

/** Fade + rise for an element that enters at t0. */
function enter(ctx: Ctx, t: number, t0: number, fn: () => void, dur = 0.45, rise = 36) {
  const p = easeOutCubic(prog(t, t0, dur));
  if (p <= 0) return;
  ctx.save();
  ctx.globalAlpha *= p;
  ctx.translate(0, (1 - p) * rise);
  fn();
  ctx.restore();
}

function arrow(ctx: Ctx, x: number, y: number, size: number, up: boolean, color: string) {
  ctx.fillStyle = color;
  ctx.beginPath();
  if (up) (ctx.moveTo(x, y + size), ctx.lineTo(x + size / 2, y), ctx.lineTo(x + size, y + size));
  else (ctx.moveTo(x, y), ctx.lineTo(x + size / 2, y + size), ctx.lineTo(x + size, y));
  ctx.closePath();
  ctx.fill();
}

/** Coloured pill: arrow + "+3.2% vs last year". Centered on cx. */
function changePill(ctx: Ctx, cx: number, y: number, pct: number, label: string, size = 44) {
  const up = pct >= 0;
  const col = up ? C.up : C.down;
  const s = `${signed(pct)} ${label}`;
  ctx.font = font(700, size);
  const tw = ctx.measureText(s).width;
  const w = tw + size * 2.1;
  const h = size * 1.9;
  rrect(ctx, cx - w / 2, y, w, h, h / 2);
  ctx.fillStyle = up ? "rgba(61,220,151,0.14)" : "rgba(255,122,122,0.14)";
  ctx.fill();
  arrow(ctx, cx - w / 2 + size * 0.62, y + h / 2 - size * 0.3, size * 0.6, up, col);
  text(ctx, s, cx - w / 2 + size * 1.5, y + h / 2 + size * 0.35, 700, size, col);
}

function header(ctx: Ctx, v: MarketVideo) {
  const label = `MARKET UPDATE · ${monthName(v.data.value.month).toUpperCase()}`;
  ctx.font = font(700, 34);
  const w = ctx.measureText(label).width + 64;
  rrect(ctx, CX - w / 2, 232, w, 70, 35);
  ctx.fillStyle = "rgba(242,181,68,0.14)";
  ctx.fill();
  text(ctx, label, CX, 279, 700, 34, C.gold, "center");
}

function footer(ctx: Ctx, v: MarketVideo, sceneNote: string) {
  ctx.fillStyle = C.line;
  ctx.fillRect(L, 1392, R - L, 2);
  text(ctx, v.agent.name, L, 1448, 700, 40, C.text);
  text(ctx, v.agent.brokerage, L, 1496, 500, 32, C.dim);
  ctx.globalAlpha *= 0.85;
  text(ctx, sceneNote, L, 1352, 500, 26, C.dim);
}

function sceneValue(ctx: Ctx, v: MarketVideo, t: number) {
  const d = v.data;
  enter(ctx, t, 0.0, () => text(ctx, "HOME VALUES IN", CX, 470, 700, 54, C.dim, "center"), 0.3);
  enter(ctx, t, 0.1, () => text(ctx, d.zip, CX, 690, 900, 250, C.text, "center"), 0.35, 60);
  enter(ctx, t, 0.3, () => text(ctx, `${d.city}, ${d.state}`, CX, 780, 600, 58, C.gold, "center"));
  enter(ctx, t, 0.8, () => {
    const p = easeOutCubic(prog(t, 0.9, 1.9));
    const shown = Math.round(lerp(d.value.value * 0.82, d.value.value, p));
    const size = 150;
    ctx.font = font(900, size);
    const dollar = ctx.measureText("$").width;
    const total = dollar + odometerWidth(ctx, shown, size, 900);
    text(ctx, "$", CX - total / 2, 1040, 900, size, C.text);
    drawOdometer(ctx, shown, CX - total / 2 + dollar, 1040, size, 900, C.text);
    text(ctx, "typical home value", CX, 1110, 500, 44, C.dim, "center");
  });
  if (d.value.yearAgo) {
    const pct = pctChange(d.value.value, d.value.yearAgo);
    const p = easeOutBack(prog(t, 2.9, 0.45));
    if (p > 0) {
      ctx.save();
      ctx.globalAlpha *= Math.min(1, p);
      ctx.translate(CX, 1210);
      ctx.scale(p, p);
      ctx.translate(-CX, -1210);
      changePill(ctx, CX, 1168, pct, "vs last year");
      ctx.restore();
    }
  }
}

function sceneChart(ctx: Ctx, v: MarketVideo, t: number) {
  const d = v.data;
  const s = d.series;
  const first = s[0];
  const last = s[s.length - 1];
  enter(ctx, t, 0, () => {
    text(ctx, `${Math.round((s.length - 1) / 12)} years in ${d.zip}`, CX, 440, 800, 84, C.text, "center");
    text(ctx, `${monthName(first.month, true)} to ${monthName(last.month, true)}`, CX, 506, 500, 40, C.dim, "center");
  }, 0.35);
  const box = { x: L, y: 600, w: R - L, h: 470 };
  const lo = Math.min(...s.map((p) => p.value));
  const hi = Math.max(...s.map((p) => p.value));
  const pad = (hi - lo) * 0.12 || 1;
  const px = (i: number) => box.x + (i / (s.length - 1)) * box.w;
  const py = (val: number) => box.y + box.h - ((val - (lo - pad)) / (hi - lo + pad * 2)) * box.h;
  ctx.strokeStyle = C.line;
  ctx.lineWidth = 2;
  for (let g = 0; g <= 3; g++) {
    const y = box.y + (g / 3) * box.h;
    ctx.beginPath();
    ctx.moveTo(box.x, y);
    ctx.lineTo(box.x + box.w, y);
    ctx.stroke();
  }
  const reveal = easeInOutCubic(prog(t, 0.4, 2.4));
  const n = reveal * (s.length - 1);
  const whole = Math.floor(n);
  const pts: [number, number][] = [];
  for (let i = 0; i <= whole; i++) pts.push([px(i), py(s[i].value)]);
  if (whole < s.length - 1) {
    const f = n - whole;
    pts.push([lerp(px(whole), px(whole + 1), f), lerp(py(s[whole].value), py(s[whole + 1].value), f)]);
  }
  if (pts.length > 1) {
    const grad = ctx.createLinearGradient(0, box.y, 0, box.y + box.h);
    grad.addColorStop(0, "rgba(242,181,68,0.34)");
    grad.addColorStop(1, "rgba(242,181,68,0)");
    ctx.beginPath();
    ctx.moveTo(pts[0][0], box.y + box.h);
    for (const [x, y] of pts) ctx.lineTo(x, y);
    ctx.lineTo(pts[pts.length - 1][0], box.y + box.h);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.strokeStyle = C.gold;
    ctx.lineWidth = 9;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.stroke();
    const [ex, ey] = pts[pts.length - 1];
    ctx.beginPath();
    ctx.arc(ex, ey, 16, 0, Math.PI * 2);
    ctx.fillStyle = C.text;
    ctx.fill();
  }
  enter(ctx, t, 0.3, () => {
    text(ctx, monthName(first.month, true), box.x, box.y + box.h + 58, 500, 32, C.dim);
    text(ctx, money(first.value), box.x, box.y + box.h + 108, 700, 44, C.text);
  });
  enter(ctx, t, 2.8, () => {
    text(ctx, monthName(last.month, true), box.x + box.w, box.y + box.h + 58, 500, 32, C.dim, "right");
    text(ctx, money(last.value), box.x + box.w, box.y + box.h + 108, 700, 44, C.text, "right");
  });
  enter(ctx, t, 3.2, () => changePill(ctx, CX, 1232, pctChange(last.value, first.value), `since ${monthName(first.month, true)}`, 40));
}

interface Card {
  label: string;
  value: string;
  note: string;
  /** green/red for the note, or neutral */
  tone: "up" | "down" | "none";
}

export function metroCards(d: MarketData): Card[] {
  const cards: Card[] = [];
  const yoy = (s: Stat) => (s.yearAgo ? pctChange(s.value, s.yearAgo) : null);
  const m = d.metroStats;
  if (m.salePrice) {
    const p = yoy(m.salePrice);
    cards.push({ label: "Median sale price", value: money(m.salePrice.value), note: p === null ? "" : `${signed(p)} vs last year`, tone: p === null ? "none" : p >= 0 ? "up" : "down" });
  }
  if (m.daysToPending) {
    const prev = m.daysToPending.yearAgo;
    cards.push({ label: "Days to contract", value: String(Math.round(m.daysToPending.value)), note: prev ? `${Math.round(prev)} a year ago` : "", tone: "none" });
  }
  if (m.inventory) {
    const p = yoy(m.inventory);
    cards.push({ label: "Homes for sale", value: formatCount(m.inventory.value), note: p === null ? "" : `${signed(p)} vs last year`, tone: "none" });
  }
  if (m.aboveList) {
    const prev = m.aboveList.yearAgo;
    cards.push({ label: "Sold above asking", value: `${(m.aboveList.value * 100).toFixed(0)}%`, note: prev ? `${(prev * 100).toFixed(0)}% a year ago` : "", tone: "none" });
  }
  return cards;
}

function sceneMetro(ctx: Ctx, v: MarketVideo, t: number) {
  const d = v.data;
  enter(ctx, t, 0, () => {
    text(ctx, "Across the", CX, 420, 600, 52, C.dim, "center");
    const name = fitWrapped(ctx, `${d.metro.split(",")[0]} area`, 800, 92, R - L, 1);
    text(ctx, name.lines[0], CX, 520, 800, name.size, C.text, "center");
  }, 0.35);
  const cards = metroCards(d);
  const gap = 28;
  const cw = (R - L - gap) / 2;
  const ch = 330;
  cards.forEach((c, i) => {
    const x = L + (i % 2) * (cw + gap);
    const y = 610 + Math.floor(i / 2) * (ch + gap);
    enter(ctx, t, 0.5 + i * 0.55, () => {
      rrect(ctx, x, y, cw, ch, 36);
      ctx.fillStyle = C.card;
      ctx.fill();
      const lb = fitWrapped(ctx, c.label, 600, 32, cw - 72, 1);
      text(ctx, lb.lines[0], x + 36, y + 70, 600, lb.size, C.dim);
      const fit = fitWrapped(ctx, c.value, 900, 96, cw - 72, 1);
      text(ctx, fit.lines[0], x + 36, y + 196, 900, fit.size, C.text);
      text(ctx, c.note, x + 36, y + 264, 600, 32, c.tone === "up" ? C.up : c.tone === "down" ? C.down : C.gold);
    });
  });
}

function sceneAgent(ctx: Ctx, v: MarketVideo, t: number) {
  const a = v.agent;
  enter(ctx, t, 0, () => {
    const q = fitWrapped(ctx, a.callToAction, 800, 96, R - L, 3);
    q.lines.forEach((l, i) => text(ctx, l, CX, 520 + i * q.size * 1.14, 800, q.size, C.text, "center"));
  }, 0.4);
  enter(ctx, t, 0.6, () => {
    rrect(ctx, L, 900, R - L, 400, 44);
    ctx.fillStyle = C.card;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(L + 150, 1100, 92, 0, Math.PI * 2);
    ctx.fillStyle = C.gold;
    ctx.fill();
    const initials = a.name.split(/\s+/).map((p) => p[0]).slice(0, 2).join("").toUpperCase();
    text(ctx, initials, L + 150, 1128, 800, 78, C.bg0, "center");
    const tx = L + 280;
    const nm = fitWrapped(ctx, a.name, 800, 64, R - tx - 36, 1);
    text(ctx, nm.lines[0], tx, 1060, 800, nm.size, C.text);
    const br = fitWrapped(ctx, a.brokerage, 500, 38, R - tx - 36, 1);
    text(ctx, br.lines[0], tx, 1116, 500, br.size, C.dim);
    text(ctx, a.phone, tx, 1196, 800, 56, C.gold);
  });
}

const NOTES = (d: MarketData) => [
  `Typical home value, ${monthName(d.value.month)}. Source: ${d.source}`,
  `Typical home value by month. Source: ${d.source}`,
  `${d.metro} metro, latest month available. Source: ${d.source}`,
  `Figures from ${d.source}. Not an appraisal of any home.`,
];

export function renderMarketFrame(ctx: Ctx, v: MarketVideo, t: number) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, C.bg1);
  g.addColorStop(1, C.bg0);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  let scene = 0;
  for (let i = 0; i < SCENES.length; i++) if (t >= SCENES[i]) scene = i;
  const end = scene + 1 < SCENES.length ? SCENES[scene + 1] : Infinity;
  // each scene fades out over its last 0.25 s; the next one animates itself in
  ctx.save();
  ctx.globalAlpha = 1 - prog(t, end - 0.25, 0.25);
  const local = t - SCENES[scene];
  [sceneValue, sceneChart, sceneMetro, sceneAgent][scene](ctx, v, local);
  ctx.save();
  footer(ctx, v, NOTES(v.data)[scene]);
  ctx.restore();
  ctx.restore();
  header(ctx, v);
}

export function renderMarketStill(v: MarketVideo, t: number, out: string) {
  registerFonts();
  const canvas = createCanvas(W, H);
  renderMarketFrame(canvas.getContext("2d"), v, t);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, canvas.toBuffer("image/png"));
}

export async function renderMarketVideo(v: MarketVideo, out: string) {
  registerFonts();
  mkdirSync(dirname(out), { recursive: true });
  const args = [
    "-y", "-loglevel", "error",
    "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${W}x${H}`, "-r", String(FPS), "-i", "pipe:0",
    ...(v.audio ? ["-i", v.audio] : ["-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100"]),
    "-map", "0:v", "-map", "1:a",
    "-c:v", "libx264", "-preset", "medium", "-crf", "19", "-pix_fmt", "yuv420p", "-profile:v", "high", "-level", "4.2",
    "-c:a", "aac", "-b:a", "160k", "-ar", "44100",
    ...(v.audio ? ["-af", `afade=t=in:d=0.2,afade=t=out:st=${DURATION - 0.8}:d=0.8`] : []),
    "-t", String(DURATION), "-movflags", "+faststart", out,
  ];
  const ff = spawn("ffmpeg", args, { stdio: ["pipe", "inherit", "pipe"] });
  let err = "";
  ff.stderr.on("data", (d) => (err += d));
  const closed = once(ff, "close");
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext("2d");
  for (let f = 0; f < DURATION * FPS; f++) {
    renderMarketFrame(ctx, v, f / FPS);
    if (!ff.stdin.write(canvas.data())) await once(ff.stdin, "drain");
  }
  ff.stdin.end();
  const [code] = await closed;
  if (code !== 0) throw new Error(`ffmpeg failed (${code}): ${err}`);
}
