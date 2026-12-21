import { createReadStream, createWriteStream, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ROOT } from "../engine/draw.ts";

/**
 * Housing numbers for one ZIP code, taken from Zillow Research's public CSVs.
 * Home values are ZIP-level (Zillow Home Value Index); the sales-pace numbers
 * are only published per metro area, and are labelled that way on screen.
 */
const BASE = "https://files.zillowstatic.com/research/public_csvs";
export const SOURCES = {
  zipValue: "zhvi/Zip_zhvi_uc_sfrcondo_tier_0.33_0.67_sm_sa_month.csv",
  salePrice: "median_sale_price/Metro_median_sale_price_uc_sfrcondo_sm_month.csv",
  inventory: "invt_fs/Metro_invt_fs_uc_sfrcondo_sm_month.csv",
  daysToPending: "med_doz_pending/Metro_med_doz_pending_uc_sfrcondo_sm_month.csv",
  aboveList: "pct_sold_above_list/Metro_pct_sold_above_list_uc_sfrcondo_sm_month.csv",
} as const;
export type SourceKey = keyof typeof SOURCES;
export const ATTRIBUTION = "Zillow Research";

export interface Stat {
  value: number;
  /** same month one year earlier; null when Zillow has no figure for it */
  yearAgo: number | null;
  /** month the value refers to, YYYY-MM */
  month: string;
}

export interface MarketData {
  zip: string;
  city: string;
  state: string;
  metro: string;
  /** typical home value now, with the last 61 month-ends (5 years) for the chart */
  value: Stat;
  series: { month: string; value: number }[];
  metroStats: Partial<Record<Exclude<SourceKey, "zipValue">, Stat>>;
  source: string;
}

export const cacheDir = () => join(ROOT, "out", "market-cache");
const localPath = (k: SourceKey, dir = cacheDir()) => join(dir, SOURCES[k].split("/")[1]);

export async function fetchSources(dir = cacheDir(), force = false) {
  mkdirSync(dir, { recursive: true });
  for (const k of Object.keys(SOURCES) as SourceKey[]) {
    const out = localPath(k, dir);
    if (existsSync(out) && !force) continue;
    const res = await fetch(`${BASE}/${SOURCES[k]}`);
    if (!res.ok || !res.body) throw new Error(`download failed (${res.status}) for ${SOURCES[k]}`);
    await pipeline(Readable.fromWeb(res.body as never), createWriteStream(out));
  }
}

/** One CSV line into cells (handles quoted cells with commas). */
export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') (cell += '"'), i++;
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") (out.push(cell), (cell = ""));
    else cell += ch;
  }
  out.push(cell);
  return out;
}

/** Header plus the first row whose RegionName matches; the files are too big to load whole. */
async function findRow(file: string, match: (regionName: string) => boolean) {
  const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  let head: string[] | null = null;
  let nameCol = -1;
  for await (const line of rl) {
    if (!head) {
      head = splitCsvLine(line);
      nameCol = head.indexOf("RegionName");
      continue;
    }
    const cells = splitCsvLine(line);
    if (match(cells[nameCol])) {
      rl.close();
      return { head, cells };
    }
  }
  return null;
}

const isMonth = (h: string) => /^\d{4}-\d{2}-\d{2}$/.test(h);

/** Monthly values from a row, oldest first, skipping blank months. */
export function monthly(head: string[], cells: string[]) {
  const out: { month: string; value: number }[] = [];
  head.forEach((h, i) => {
    if (isMonth(h) && cells[i] !== "" && cells[i] !== undefined && Number.isFinite(Number(cells[i])))
      out.push({ month: h.slice(0, 7), value: Number(cells[i]) });
  });
  return out;
}

export function latestStat(series: { month: string; value: number }[]): Stat | null {
  const last = series.at(-1);
  if (!last) return null;
  const [y, m] = last.month.split("-");
  const prior = series.find((p) => p.month === `${Number(y) - 1}-${m}`);
  return { value: last.value, yearAgo: prior?.value ?? null, month: last.month };
}

/** "Chicago-Naperville-Elgin, IL-IN-WI" -> "Chicago, IL" (how the metro files name it). */
export function metroKey(metro: string): string {
  const [names, states = ""] = metro.split(", ");
  return `${names.split("-")[0]}, ${states.split("-")[0]}`;
}

export async function loadMarket(zip: string, dir = cacheDir()): Promise<MarketData> {
  const z = await findRow(localPath("zipValue", dir), (n) => n === zip);
  if (!z) throw new Error(`ZIP ${zip} is not in Zillow's home value file`);
  const col = (name: string) => z.cells[z.head.indexOf(name)];
  const all = monthly(z.head, z.cells);
  const value = latestStat(all);
  if (!value || all.length < 13) throw new Error(`ZIP ${zip} has too little history to chart`);
  const metro = col("Metro");
  const key = metroKey(metro);
  const metroStats: MarketData["metroStats"] = {};
  for (const k of ["salePrice", "inventory", "daysToPending", "aboveList"] as const) {
    const r = metro ? await findRow(localPath(k, dir), (n) => n === key) : null;
    const s = r && latestStat(monthly(r.head, r.cells));
    if (s) metroStats[k] = s;
  }
  return {
    zip,
    city: col("City"),
    state: col("State"),
    metro: key,
    value,
    series: all.slice(-61),
    metroStats,
    source: ATTRIBUTION,
  };
}

export const pctChange = (now: number, then: number) => ((now - then) / then) * 100;

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
export const monthName = (ym: string, short = false) => {
  const [y, m] = ym.split("-");
  const n = MONTHS[Number(m) - 1];
  return `${short ? n.slice(0, 3) : n} ${y}`;
};
