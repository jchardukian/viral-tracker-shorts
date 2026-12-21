import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { contactSheet, probe, renderStill } from "./engine/encode.ts";
import { ROOT } from "./engine/draw.ts";
import { applyBufferMetrics, importMetrics, parseCsv, readLedger, summarize, syncFromQueue, weeklyTrend, writeLedger } from "./analytics.ts";
import { detectBeat } from "./audio/beat.ts";
import { generateTrack, HOOK_FIRST, variationPrompt } from "./audio/generate.ts";
import { type AudioLibrary, loadLibrary } from "./audio/library.ts";
import { DIMENSIONS, type ExperimentConfig, recommend } from "./experiment.ts";
import { enqueueBatch, loadExperiment, loadSchedule, type Manifest, planBatch, planCsv, planSamples, renderOne } from "./pipeline.ts";
import { type BufferConfig, BufferPublisher, deletePost, fetchPost, listChannels, reschedulePost } from "./publish/buffer.ts";
import { discoverAccountId, type MediaConfig, mediaConfigFromEnv, uploadVideo, verifyPublicUrl } from "./publish/media.ts";
import { addDays, zonedIso } from "./publish/schedule.ts";
import { apportion, design } from "./experiment.ts";
import { hashSeed, rng } from "./engine/util.ts";
import { readJson } from "./spec.ts";
import { DryRunPublisher, publishQueue, Queue, slotKey } from "./publish/queue.ts";
import { loadCaptions, loadChannels, TEMPLATES } from "./spec.ts";
import { type Platform, PLATFORMS } from "./templates/types.ts";
import { fetchSources, loadMarket, type MarketData } from "./market/data.ts";
import { type Agent, DURATION, renderMarketStill, renderMarketVideo, SCENES } from "./market/render.ts";

const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (name: string, def?: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? (argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : "true") : def;
};
const QUEUE_PATH = flag("queue-file", join(ROOT, "state", "queue.json"))!;
const LEDGER_PATH = flag("ledger", join(ROOT, "data", "analytics", "posts.csv"))!;
const today = () => new Date().toISOString().slice(0, 10);

function bufferConfig(): BufferConfig {
  if (!process.env.BUFFER_API_KEY) throw new Error("this needs BUFFER_API_KEY in the environment");
  const ch = loadChannels();
  return {
    apiKey: process.env.BUFFER_API_KEY,
    channelIds: { youtube: ch.youtube.bufferChannelId, tiktok: ch.tiktok.bufferChannelId },
    youtubeCategoryId: ch.youtube.youtubeCategoryId ?? "24",
  };
}

async function mediaConfig(): Promise<MediaConfig> {
  const env = { ...process.env };
  if (!env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN) env.CLOUDFLARE_ACCOUNT_ID = await discoverAccountId(env.CLOUDFLARE_API_TOKEN);
  return mediaConfigFromEnv(env, readJson<{ bucket: string; publicBaseUrl: string }>("config/media.json"));
}

/** Results -> each option's share of the next batch. Prints the tables; returns the config to save. */
function computeWeights(rows: ReturnType<typeof readLedger>, print = true): { next: ExperimentConfig; leaders: string[] } {
  const exp = loadExperiment();
  const caps = loadCaptions();
  const ch = loadChannels();
  // dimensions without scored results fall back to their configured starting shares
  const next: ExperimentConfig = { ...exp, weights: { youtube: { ...(exp.baseShares?.youtube ?? {}) }, tiktok: { ...(exp.baseShares?.tiktok ?? {}) } } };
  const leaders: string[] = [];
  for (const pf of PLATFORMS) {
    const options = {
      caption: caps[pf].captions,
      audio_id: loadLibrary(pf).sounds.map((x) => x.id),
      template_variant: ch[pf].variants?.length ? ch[pf].variants! : [Object.keys(TEMPLATES[pf])[0]],
      count_tier: (ch.countTiers ?? []).map((t) => t.id),
      length_tier: (ch.lengthTiers ?? []).map((t) => t.id),
      post_time: loadSchedule().slots[pf].flat(),
      keyword_set: (caps[pf].keywords ?? []).map((k) => k.id),
    };
    for (const by of DIMENSIONS) {
      const ranked = recommend(rows, pf, by, options[by], exp);
      if (print) {
        console.log(`\n${pf} · ${by}  (score 1.00 = platform average; blank = fewer than ${exp.minPosts} posts with data)`);
        console.table(ranked.map((r) => ({ option: r.option, posts: r.posts, score: r.score ?? "", "share of next batch": `${(r.weight * 100).toFixed(0)}%` })));
      }
      if (ranked.some((r) => r.score !== null) && ranked.length > 1) {
        next.weights[pf][by] = Object.fromEntries(ranked.map((r) => [r.option, r.weight]));
        const scored = ranked.filter((r) => r.score !== null).sort((a, b) => b.score! - a.score!);
        leaders.push(`${pf} ${by}: best "${scored[0].option}" (${scored[0].score}x avg, ${scored[0].posts} posts)` + (scored.length > 1 ? `, weakest "${scored[scored.length - 1].option}" (${scored[scored.length - 1].score}x)` : ""));
      }
    }
  }
  return { next, leaders };
}

async function uploadApproved(queue: Queue, only?: string) {
  const cfg = await mediaConfig();
  const todo = queue.items.filter((i) => i.status === "approved" && !i.mediaUrl && (!only || i.videoId === only));
  for (const i of todo) {
    const r = await uploadVideo(i.file, cfg, `vts/${i.batchId}`);
    i.mediaUrl = r.url;
    i.history.push({ at: new Date().toISOString(), event: `uploaded, publicly retrievable: ${r.url}` });
    queue.save();
    console.log(`${i.videoId} -> ${r.url}`);
  }
  return todo.length;
}

/** Technical checks on every MP4 in a directory. Returns true when all pass. */
function qa(dir: string): boolean {
  const rows: Record<string, unknown>[] = [];
  let ok = true;
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".mp4")).sort()) {
    const p = probe(join(dir, f));
    const silent = f.endsWith(".silent.mp4") || JSON.parse(readFileSync(join(dir, f.replace(/\.mp4$/, ".json")), "utf8")).audio.mode === "silent";
    const checks = {
      "1080x1920": p.width === 1080 && p.height === 1920,
      h264: p.vcodec === "h264" && p.pixFmt === "yuv420p",
      "30fps": Math.abs(p.fps - 30) < 0.01,
      aac: p.acodec === "aac",
      duration: p.durationSec >= 8 && p.durationSec <= 30,
      audio: silent ? (p.meanVolumeDb ?? 0) < -80 : (p.meanVolumeDb ?? -99) > -40,
      size: p.sizeBytes < 30e6,
    };
    const failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
    if (failed.length) ok = false;
    rows.push({
      file: f,
      res: `${p.width}x${p.height}`,
      video: `${p.vcodec}/${p.pixFmt}`,
      fps: p.fps,
      audio: `${p.acodec} ${silent ? "silent" : `${p.meanVolumeDb} dB`}`,
      sec: +p.durationSec.toFixed(2),
      MB: +(p.sizeBytes / 1e6).toFixed(2),
      result: failed.length ? `FAIL: ${failed.join(", ")}` : "pass",
    });
  }
  console.table(rows);
  writeFileSync(join(dir, "qa-report.json"), JSON.stringify(rows, null, 2));
  return ok && rows.length > 0;
}

async function main() {
  if (cmd === "samples") {
    const dir = flag("out", join(ROOT, "samples"))!;
    mkdirSync(dir, { recursive: true });
    const plans = planSamples(flag("date", today())!);
    const manifests: Manifest[] = [];
    for (const p of plans) {
      const t0 = Date.now();
      manifests.push(await renderOne(p, dir));
      console.log(`rendered ${p.spec.id} (${p.spec.durationSec.toFixed(2)}s, ${p.spec.audio.bpm} bpm, ${p.spec.audio.mode}) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    }
    await contactSheet(manifests.map((m) => m.still), join(dir, "contact-sheet.png"), 3);
    await contactSheet(manifests.filter((m) => m.platform === "tiktok").sort((a, b) => a.id.slice(-1).localeCompare(b.id.slice(-1)) || a.variant.localeCompare(b.variant)).map((m) => m.still), join(dir, "tiktok-variants.png"), 2);
    // filmstrips for visual inspection of the animation (not committed)
    const strips = join(ROOT, "out", "filmstrips");
    for (const p of plans) {
      const d = p.spec.durationSec;
      const frames = [0, d * 0.12, d * 0.3, d * 0.5, d * 0.7, d * 0.85, d - 0.05].map((t, i) => {
        const f = join(strips, `${p.spec.id}-${i}.png`);
        renderStill(p.spec, t, f);
        return f;
      });
      await contactSheet(frames, join(strips, `${p.spec.id}.png`), 7, 300);
    }
    if (!qa(dir)) process.exit(1);
  } else if (cmd === "batch") {
    const start = flag("start", today())!;
    const days = Number(flag("days", "1"));
    const platforms = (flag("platform") ? [flag("platform")] : PLATFORMS) as Platform[];
    const limit = Number(flag("limit", "0"));
    const batchId = `${start}_${days}d`;
    const dir = flag("out", join(ROOT, "out", "batches", batchId))!;
    let plans = planBatch(start, days, platforms);
    if (limit) plans = plans.slice(0, limit);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "plan.csv"), planCsv(plans));
    if (flag("plan-out")) {
      mkdirSync(join(flag("plan-out")!, ".."), { recursive: true });
      writeFileSync(flag("plan-out")!, planCsv(plans));
    }
    if (flag("plan-only") === "true") {
      console.log(`planned ${plans.length} videos (not rendered) -> ${join(dir, "plan.csv")}`);
      return;
    }
    console.log(`batch ${batchId}: ${plans.length} videos -> ${dir}`);
    const manifests: Manifest[] = [];
    for (const p of plans) {
      manifests.push(await renderOne(p, join(dir, p.spec.platform), { silentTwin: true }));
      console.log(`  ${p.spec.id}  ${p.dueAt}  sound=${p.spec.audio.soundId ?? "none"} (${p.spec.audio.mode})  ${p.spec.variant}  ${p.spec.countTier ?? ""}  0 -> ${p.spec.endCount}`);
    }
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ batchId, start, days, videos: manifests }, null, 2));
    for (const pf of new Set(manifests.map((m) => m.platform))) if (!qa(join(dir, pf))) process.exit(1);
    const added = enqueueBatch(new Queue(QUEUE_PATH), batchId, manifests);
    console.log(`queued ${added} new item(s) as pending_approval (${manifests.length - added} duplicate slot(s) skipped). Nothing is published until approved.`);
  } else if (cmd === "qa") {
    if (!qa(argv[1] ?? join(ROOT, "samples"))) process.exit(1);
  } else if (cmd === "queue") {
    const sub = argv[1];
    const queue = new Queue(QUEUE_PATH);
    if (sub === "list") {
      console.table(queue.items.map((i) => ({ video: i.videoId, due: i.dueAt, status: i.status, audio: i.audioMode, attempts: i.attempts, remote: i.remoteId, error: i.lastError })));
    } else if (sub === "approve") {
      const batch = flag("batch");
      const id = flag("id");
      if (!batch && !id) throw new Error("approve needs --batch <batchId> or --id <videoId>");
      const n = queue.approve((i) => (batch ? i.batchId === batch : i.videoId === id));
      queue.save();
      console.log(`approved ${n} item(s)`);
    } else if (sub === "publish") {
      const live = flag("live") === "true";
      const log = (l: string) => console.log(`[${new Date().toISOString()}] ${l}`);
      if (!live) {
        console.log("DRY RUN — no network calls. Pass --live to schedule approved items in Buffer.");
        console.log(await publishQueue(queue, new DryRunPublisher(), { log }));
        return;
      }
      // --id sends exactly one approved item (used for live validation)
      const only = flag("id");
      if (only && !queue.items.some((i) => i.videoId === only)) throw new Error(`no queued video with id ${only}`);
      const publisher = new BufferPublisher(bufferConfig());
      console.log(
        await publishQueue(queue, publisher, {
          log,
          filter: only ? (i) => i.videoId === only : undefined,
          requireAudio: loadChannels().publishSilent !== true,
          maxScheduled: flag("max-scheduled") ? Number(flag("max-scheduled")) : undefined,
        }),
      );
    } else if (sub === "validation") {
      // one post per platform from the approval samples, due a few minutes from now
      const mins = Number(flag("in", "20"));
      const dueAt = new Date(Math.ceil((Date.now() + mins * 60000) / 60000) * 60000).toISOString();
      const ch = loadChannels();
      for (const [platform, sample] of [["youtube", flag("youtube", "youtube-dashboard-1")!], ["tiktok", flag("tiktok", "tiktok-analytics-1")!]] as const) {
        const m = JSON.parse(readFileSync(join(ROOT, "samples", `${sample}.json`), "utf8")) as Manifest;
        const file = join(ROOT, "samples", `${sample}.mp4`);
        const videoId = `validation-${platform}`;
        const key = slotKey(platform, ch[platform].bufferChannelId ?? ch[platform].handle, dueAt);
        const prev = queue.items.find((i) => i.videoId === videoId);
        if (prev?.status === "scheduled") {
          console.log(`${videoId}: already sent to Buffer as ${prev.remoteId}; not touching it`);
          continue;
        }
        if (prev) {
          // refresh the time slot; approval and uploaded media are kept
          Object.assign(prev, { key, dueAt, file });
          prev.history.push({ at: new Date().toISOString(), event: `validation slot moved to ${dueAt}` });
        } else {
          queue.enqueue({ key, videoId, batchId: "validation", platform, file, audioMode: m.audio.mode, caption: m.caption, audioId: m.audio.soundId, variant: m.variant, countTier: m.countTier ?? null, lengthTier: m.lengthTier ?? null, keywordSet: "plain", title: m.title, text: m.text, dueAt });
        }
        console.log(`${videoId}: ${sample}.mp4 due ${dueAt} (${prev?.status ?? "pending_approval"})`);
      }
      queue.save();
    } else if (sub === "preflight") {
      // read-only readiness check; exits non-zero while anything blocks a live publish
      const batch = flag("batch", "validation")!;
      const items = queue.items.filter((i) => i.batchId === batch);
      const ch = loadChannels();
      const rows: { check: string; ok: boolean; detail: string }[] = [];
      const add = (check: string, ok: boolean, detail: string) => rows.push({ check, ok, detail });
      add(`queue has "${batch}" items`, items.length > 0, items.length ? `${items.length} item(s)` : `run: npm run queue -- ${batch === "validation" ? "validation" : "list"}`);
      add("items approved", items.length > 0 && items.every((i) => i.status !== "pending_approval"), `${items.filter((i) => i.status === "pending_approval").length} awaiting approval`);
      add("slots in the future", items.filter((i) => i.status !== "scheduled").every((i) => new Date(i.dueAt) > new Date()), "re-run `queue validation` if a slot has passed");
      add("audio embedded", ch.publishSilent === true || items.every((i) => i.audioMode === "embedded"), `${items.filter((i) => i.audioMode !== "embedded").length} silent`);
      let mediaOk = items.length > 0;
      for (const i of items) {
        const v = i.mediaUrl && existsSync(i.file) ? await verifyPublicUrl(i.mediaUrl, readFileSync(i.file).length).catch(() => null) : null;
        if (!v?.ok) mediaOk = false;
      }
      add("media hosted and publicly retrievable", mediaOk, mediaOk ? "verified just now" : "run: npm run media -- upload (after approval)");
      for (const pf of PLATFORMS) add(`${pf} channel id configured`, !!ch[pf].bufferChannelId, ch[pf].bufferChannelId ?? "set bufferChannelId in config/channels.json");
      if (!process.env.BUFFER_API_KEY) add("Buffer API key", false, "set BUFFER_API_KEY");
      else {
        try {
          const remote = await listChannels(bufferConfig());
          add("Buffer API key", true, `${remote.length} channel(s) visible`);
          for (const pf of PLATFORMS) {
            const c = remote.find((r) => r.id === ch[pf].bufferChannelId);
            add(`${pf} channel usable in Buffer`, !!c && c.service === pf && !c.isDisconnected && !c.isLocked, c ? `${c.name} (${c.service}, org "${c.organization}")${c.isDisconnected ? " DISCONNECTED" : ""}${c.isLocked ? " LOCKED" : ""}` : "configured id not found for this key");
          }
          if (flag("channels") === "true") console.table(remote);
        } catch (e) {
          add("Buffer API key", false, e instanceof Error ? e.message : String(e));
        }
      }
      console.table(rows.map((r) => ({ check: r.check, status: r.ok ? "ok" : "BLOCKED", detail: r.detail })));
      const blocked = rows.filter((r) => !r.ok).length;
      console.log(blocked ? `${blocked} check(s) blocking a live publish` : "READY: every check passed");
      if (blocked) process.exit(2);
    } else if (sub === "cancel") {
      // Take a not-yet-published batch back out of Buffer so it can be rebuilt. Sent posts are never touched.
      const batch = flag("batch");
      if (!batch) throw new Error("queue cancel --batch <id> [--live]");
      const live = flag("live") === "true";
      const cfg = live ? bufferConfig() : null;
      const now = new Date();
      const targets = queue.items.filter((i) => i.batchId === batch && new Date(i.dueAt) > now && i.published?.status !== "sent");
      for (const i of targets) {
        if (live) {
          if (i.remoteId) {
            const p = await fetchPost(cfg!, i.remoteId);
            if (p.status === "sent" || p.status === "sending") {
              console.log(`keep ${i.videoId}: already ${p.status}`);
              continue;
            }
            await deletePost(cfg!, i.remoteId);
          }
          queue.items = queue.items.filter((x) => x !== i);
          queue.save();
          const rows = readLedger(LEDGER_PATH).filter((r) => !(r.video_id === i.videoId && r.platform === i.platform && r.views === ""));
          writeLedger(LEDGER_PATH, rows);
        }
        console.log(`${live ? "cancelled" : "would cancel"} ${i.videoId} (${i.dueAt})`);
      }
      console.log(`${targets.length} post(s)${live ? "" : " — preview only; add --live"}`);
    } else if (sub === "retime") {
      // Spread already-scheduled posts over the configured posting-time pools, balanced
      // against what each video already is (caption, sound, variant, count size). Videos are untouched.
      const batch = flag("batch");
      const from = flag("from", today())!;
      if (!batch) throw new Error("queue retime --batch <id> [--from YYYY-MM-DD] [--live]");
      const live = flag("live") === "true";
      const schedule = loadSchedule();
      const cfg = live ? bufferConfig() : null;
      for (const pf of PLATFORMS) {
        const pools = schedule.slots[pf];
        const items = queue.items.filter((i) => i.batchId === batch && i.platform === pf && i.status === "scheduled" && i.dueAt.slice(0, 10) >= from).sort((a, b) => a.dueAt.localeCompare(b.dueAt));
        if (!items.length) continue;
        if (items.length % pools.length) throw new Error(`${pf}: ${items.length} posts is not a whole number of days`);
        const days = items.length / pools.length;
        const index = (f: (i: (typeof items)[number]) => string) => {
          const keys = [...new Set(items.map(f))];
          return items.map((i) => keys.indexOf(f(i)));
        };
        const [plan] = design(items.length, pools.length, [{ bySlot: pools.map((pool) => apportion(pool, undefined, days)) }], rng(hashSeed(`retime|${pf}|${batch}|${from}`)), [
          index((i) => i.caption),
          index((i) => i.audioId ?? ""),
          index((i) => i.variant),
          index((i) => i.countTier ?? ""),
        ]);
        const times = pools.flat();
        for (const [k, i] of items.entries()) {
          const dueAt = zonedIso(i.dueAt.slice(0, 10), times[plan[k]], schedule.timezone);
          if (dueAt === i.dueAt) continue;
          if (live) {
            const r = await reschedulePost(cfg!, i.remoteId!, dueAt);
            if (r.assets < 1) throw new Error(`${i.videoId}: Buffer returned the post without its video after the edit; stopping`);
            i.history.push({ at: new Date().toISOString(), event: `moved from ${i.dueAt} to ${dueAt}` });
            i.key = slotKey(pf, loadChannels()[pf].bufferChannelId ?? loadChannels()[pf].handle, dueAt);
            i.dueAt = dueAt;
            queue.save();
          }
          console.log(`${live ? "moved" : "would move"} ${i.videoId} -> ${dueAt.slice(11, 16)}`);
        }
      }
      if (!live) console.log("preview only; add --live to change the times in Buffer");
    } else if (sub === "sync") {
      // what actually happened to each scheduled post: sent? link? error?
      const cfg = bufferConfig();
      for (const i of queue.items.filter((i) => i.status === "scheduled" && i.remoteId)) {
        const p = await fetchPost(cfg, i.remoteId!);
        i.published = { status: p.status, sentAt: p.sentAt, externalLink: p.externalLink, error: p.error, checkedAt: new Date().toISOString() };
        console.log(`${i.videoId}: ${p.status}${p.sentAt ? ` at ${p.sentAt}` : ""}${p.externalLink ? ` ${p.externalLink}` : ""}${p.error ? ` ERROR: ${p.error}` : ""}`);
      }
      queue.save();
    } else if (sub === "export") {
      // Upload-ready package for manual/other-tool scheduling when Buffer is unavailable.
      const dir = flag("out", join(ROOT, "out", "export"))!;
      mkdirSync(dir, { recursive: true });
      const rows = ["file,platform,due_at,title,text,audio_mode,status"];
      for (const i of queue.items.filter((i) => i.status === "approved")) {
        if (existsSync(i.file)) cpSync(i.file, join(dir, basename(i.file)));
        rows.push([basename(i.file), i.platform, i.dueAt, i.title, i.text, i.audioMode, i.status].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","));
      }
      writeFileSync(join(dir, "schedule.csv"), rows.join("\n") + "\n");
      console.log(`exported ${rows.length - 1} approved item(s) to ${dir}`);
    } else throw new Error("queue <list|approve|publish|export>");
  } else if (cmd === "media") {
    // upload approved videos to R2 and record their public URLs on the queue
    if (argv[1] !== "upload") throw new Error("media upload [--id <videoId>] [--file <mp4>]");
    if (flag("file")) {
      const r = await uploadVideo(flag("file")!, await mediaConfig(), flag("prefix", "vts"));
      console.log(`${r.url}  (${r.bytes} bytes, public fetch: HTTP ${r.verification.status} ${r.verification.contentType})`);
      return;
    }
    const n = await uploadApproved(new Queue(QUEUE_PATH), flag("id"));
    console.log(`uploaded and verified ${n} approved video(s)`);
  } else if (cmd === "autopilot") {
    // The weekly job: record what happened, learn from it, keep the schedule topped up.
    const exp = loadExperiment();
    const queue = new Queue(QUEUE_PATH);
    const cfg = bufferConfig();
    const now = new Date();
    const log = (l: string) => console.log(`[${new Date().toISOString()}] ${l}`);
    const summary: Record<string, unknown> = {};

    // 1. what happened to posts that were due
    const remote = new Map<string, Awaited<ReturnType<typeof fetchPost>>>();
    for (const i of queue.items.filter((i) => i.status === "scheduled" && i.remoteId)) {
      const p = await fetchPost(cfg, i.remoteId!);
      remote.set(i.remoteId!, p);
      i.published = { status: p.status, sentAt: p.sentAt, externalLink: p.externalLink, error: p.error, checkedAt: now.toISOString() };
    }
    queue.save();
    const due = queue.items.filter((i) => i.status === "scheduled" && new Date(i.dueAt) <= now);
    summary.published = due.filter((i) => i.published?.status === "sent").length;
    summary.errors = due.filter((i) => i.published?.status === "error").map((i) => `${i.videoId}: ${i.published?.error}`);
    summary.notSentYet = due.filter((i) => i.published && !["sent", "error"].includes(i.published.status)).map((i) => i.videoId);

    // 2. results into the ledger (Buffer's numbers; viewed rate and watch % come from imports)
    let rows = syncFromQueue(readLedger(LEDGER_PATH), queue.items);
    for (const r of rows.filter((r) => r.post_id && remote.has(r.post_id))) applyBufferMetrics(r, remote.get(r.post_id)!);
    writeLedger(LEDGER_PATH, rows);
    rows = readLedger(LEDGER_PATH);
    summary.postsWithViews = rows.filter((r) => r.views !== "").length;
    summary.postsWithViewedRate = rows.filter((r) => r.viewed_rate !== "").length;

    // 3. shift the mix towards what worked
    const { next, leaders } = computeWeights(rows, flag("verbose") === "true");
    writeFileSync(join(ROOT, "config", "experiment.json"), JSON.stringify(next, null, 2) + "\n");
    summary.leaders = leaders;

    // 4. keep the schedule topped up
    const future = queue.items.filter((i) => i.batchId !== "validation" && new Date(i.dueAt) > now);
    const lastDue = queue.items.filter((i) => i.batchId !== "validation").map((i) => i.dueAt).sort().pop();
    const daysLeft = future.length ? (Math.max(...future.map((i) => Date.parse(i.dueAt))) - now.getTime()) / 86400000 : 0;
    summary.daysOfPostsLeft = +daysLeft.toFixed(1);
    if (daysLeft < (exp.topUpWhenDaysLeftBelow ?? 8)) {
      const tomorrow = addDays(now.toISOString().slice(0, 10), 1);
      const after = lastDue ? addDays(lastDue.slice(0, 10), 1) : tomorrow;
      const start = after > tomorrow ? after : tomorrow;
      const days = exp.batchDays ?? 7;
      const batchId = `${start}_${days}d`;
      const dir = join(ROOT, "out", "batches", batchId);
      const plans = planBatch(start, days);
      mkdirSync(join(ROOT, "experiments", batchId), { recursive: true });
      writeFileSync(join(ROOT, "experiments", batchId, "plan.csv"), planCsv(plans));
      const manifests: Manifest[] = [];
      for (const p of plans) manifests.push(await renderOne(p, join(dir, p.spec.platform)));
      for (const pf of new Set(manifests.map((m) => m.platform))) if (!qa(join(dir, pf))) throw new Error(`QA failed for ${batchId}/${pf}; nothing scheduled`);
      const added = enqueueBatch(queue, batchId, manifests);
      summary.newBatch = { batchId, videos: plans.length, queued: added, autoPublish: exp.autoPublish === true };
      if (exp.autoPublish === true) queue.approve((i) => i.batchId === batchId);
      queue.save();
    }

    // 5. host and schedule everything approved (also finishes a run that was interrupted)
    if (queue.items.some((i) => i.status === "approved")) {
      summary.uploaded = await uploadApproved(queue);
      summary.scheduled = await publishQueue(queue, new BufferPublisher(cfg), { log, requireAudio: loadChannels().publishSilent !== true });
    }
    summary.pendingApproval = queue.items.filter((i) => i.status === "pending_approval").length;
    console.log("\nAUTOPILOT SUMMARY\n" + JSON.stringify(summary, null, 2));
  } else if (cmd === "market") {
    // neighbourhood market-update videos for real estate agents (see config/market/*.json)
    const sub = argv[1];
    if (sub === "fetch") {
      await fetchSources(undefined, flag("force") === "true");
      console.log("Zillow Research files are in out/market-cache/");
    } else if (sub === "render") {
      const cfg = readJson<{ agent: Agent; zips: string[]; audio: string | null }>(flag("config", "config/market/sample.json")!);
      const zips = flag("zip") ? [flag("zip")!] : cfg.zips;
      const audio = cfg.audio && existsSync(join(ROOT, cfg.audio)) ? join(ROOT, cfg.audio) : null;
      if (cfg.audio && !audio) console.log(`music file ${cfg.audio} not found; rendering silent`);
      for (const zip of zips) {
        const dataFile = join(ROOT, "data", "market", `${zip}.json`);
        let data: MarketData;
        if (existsSync(dataFile) && flag("refresh") !== "true") data = JSON.parse(readFileSync(dataFile, "utf8"));
        else {
          await fetchSources();
          data = await loadMarket(zip);
          mkdirSync(join(ROOT, "data", "market"), { recursive: true });
          writeFileSync(dataFile, JSON.stringify(data, null, 1) + "\n");
        }
        const v = { data, agent: cfg.agent, audio };
        const dir = join(ROOT, "out", "market", `${zip}_${data.value.month}`);
        SCENES.forEach((s0, i) => renderMarketStill(v, Math.min(DURATION - 0.1, s0 + 4.2), join(dir, `scene${i + 1}.png`)));
        if (flag("stills-only") !== "true") await renderMarketVideo(v, join(dir, `market_${zip}.mp4`));
        console.log(`${zip} ${data.city}, ${data.state}: ${dir}`);
      }
    } else throw new Error("market fetch [--force] | market render [--config <file>] [--zip <zip>] [--refresh] [--stills-only]");
  } else if (cmd === "audio") {
    const sub = argv[1];
    if (sub === "detect") {
      console.log(detectBeat(argv[2]));
    } else if (sub === "generate") {
      // new original track, optionally in the style of an existing (well-performing) one
      const id = flag("id");
      if (!id) throw new Error("audio generate --id <new-id> (--prompt \"...\" | --like <existing-id>) [--title ...]");
      const libs = PLATFORMS.map((pf) => [pf, loadLibrary(pf)] as const);
      let prompt = flag("prompt");
      const like = flag("like");
      if (like) {
        const src = libs.flatMap(([, l]) => l.sounds).find((x) => x.id === like);
        if (src?.generator?.type !== "elevenlabs-music") throw new Error(`${like} has no stored prompt to build on`);
        const n = libs[0][1].sounds.filter((x) => x.generator?.type === "elevenlabs-music" && x.generator.basedOn === like).length;
        prompt = variationPrompt(src.generator.prompt, n);
      }
      if (!prompt) throw new Error("give --prompt or --like");
      if (libs.some(([, l]) => l.sounds.some((x) => x.id === id))) throw new Error(`sound id ${id} already exists`);
      const rel = `assets/audio/tracks/${id}.mp3`;
      // songs with lyrics must not get the instrumental-only suffix
      const vocal = /lyrics|vocal|sung|rap/i.test(prompt);
      await generateTrack(vocal ? `${prompt}. Starts immediately on the vocal hook, no intro` : `${prompt}, ${HOOK_FIRST}`, join(ROOT, rel));
      const beat = detectBeat(join(ROOT, rel));
      const start = flag("from", today())!;
      const until = new Date(Date.parse(start) + 40 * 86400000).toISOString().slice(0, 10);
      for (const [pf, lib] of libs) {
        (lib as AudioLibrary).sounds.push({
          id,
          title: flag("title", id)!,
          approvedPlatforms: [...PLATFORMS],
          link: null,
          file: rel,
          generator: { type: "elevenlabs-music", prompt, generatedAt: today(), ...(like ? { basedOn: like } : {}) },
          license: { status: "licensed", embedAllowed: true, proof: `ElevenLabs Music, generated ${today()}`, notes: "Original instrumental. Owner to confirm plan terms for commercial use." },
          bpm: beat.bpm,
          beatOffsetSec: beat.offsetSec,
          activeFrom: start,
          expiresAt: until,
        });
        writeFileSync(join(ROOT, "config", "audio", `${pf}.json`), JSON.stringify(lib, null, 2) + "\n");
      }
      console.log(`${id}: ${rel}, ${beat.bpm} BPM, active ${start} to ${until}, added to both libraries`);
    } else throw new Error("audio <generate|detect>");
  } else if (cmd === "analytics") {
    const sub = argv[1];
    const queue = new Queue(QUEUE_PATH);
    let rows = readLedger(LEDGER_PATH);
    if (sub === "export") {
      rows = syncFromQueue(rows, queue.items, { includeUnpublished: flag("all") === "true" });
      writeLedger(LEDGER_PATH, rows);
      console.log(`${rows.length} row(s) -> ${LEDGER_PATH}`);
    } else if (sub === "import") {
      if (!argv[2]) throw new Error("analytics import <file.csv>");
      rows = syncFromQueue(rows, queue.items, { includeUnpublished: flag("all") === "true" });
      const res = importMetrics(rows, parseCsv(readFileSync(argv[2], "utf8")));
      writeLedger(LEDGER_PATH, res.rows);
      console.log(`updated ${res.updated} row(s)${res.unmatched.length ? `; no match for: ${res.unmatched.join(", ")}` : ""}`);
    } else if (sub === "pull") {
      const cfg = bufferConfig();
      rows = syncFromQueue(rows, queue.items);
      let n = 0;
      for (const r of rows.filter((r) => r.post_id)) if (applyBufferMetrics(r, await fetchPost(cfg, r.post_id))) n++;
      writeLedger(LEDGER_PATH, rows);
      console.log(`updated ${n} row(s) from Buffer`);
    } else if (sub === "report") {
      for (const by of ["platform", "caption", "audio_id", "template_variant", "count_tier", "length_tier", "post_time", "keyword_set"] as const) {
        console.log(`\nby ${by}`);
        console.table(summarize(rows, by));
      }
    } else if (sub === "trend") {
      // week-over-week progress per platform, plus the channel snapshots the owner has sent
      console.table(weeklyTrend(rows));
      const snap = join(ROOT, "data", "analytics", "channel.csv");
      if (existsSync(snap)) console.table(parseCsv(readFileSync(snap, "utf8")));
    } else if (sub === "recommend") {
      // turn results into weights for the next batch; --write saves them
      const { next } = computeWeights(rows);
      if (flag("write") === "true") {
        writeFileSync(join(ROOT, "config", "experiment.json"), JSON.stringify(next, null, 2) + "\n");
        console.log("\nsaved to config/experiment.json; the next `batch` will follow these shares");
      } else console.log("\n(preview only; add --write to apply to the next batch)");
    } else throw new Error("analytics <export|import|pull|report|trend|recommend>");
  } else {
    console.log(`usage:
  npm run samples                          render the 6 approval samples into samples/
  npm run batch -- --start 2026-11-23 --days 14 [--platform youtube|tiktok] [--limit N]
  npm run qa -- <dir>                      technical checks on rendered MP4s
  npm run queue -- list
  npm run queue -- approve --batch <id> | --id <videoId>
  npm run queue -- publish [--live] [--id <videoId>]   dry run unless --live
  npm run queue -- validation [--in 20]    queue one validation post per platform
  npm run queue -- preflight [--batch id]  read-only readiness check
  npm run queue -- cancel --batch <id> [--live]   remove a not-yet-published batch from Buffer
  npm run queue -- retime --batch <id> [--from date] [--live]   spread scheduled posts over the time pools
  npm run queue -- sync                    fetch what happened to scheduled posts
  npm run queue -- export                  upload-ready package of approved items
  npm run media -- upload [--id <videoId>] upload approved MP4s to R2, verify public URLs
  npm run autopilot                        weekly: record results, update weights, top up and schedule
  npm run analytics -- export|import <csv>|pull|report|recommend [--write]
  npm run market -- fetch | render [--config <file>] [--zip <zip>] [--refresh] [--stills-only]
  npm run audio -- generate --id <id> (--prompt "..." | --like <id>) | detect <file>`);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
