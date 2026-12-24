import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { sniffMediaMime } from "@wechat-ai/ilink";

export const videoSettings = z.object({
  enabled: z.boolean().default(false),
  naturalLanguage: z.boolean().default(false),
  model: z.string().trim().min(1).max(128).regex(/^[\w.-]+$/).default("muse-video-2.0"),
  duration: z.number().int().min(4).max(30).default(5),
  ratio: z.enum(["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"]).default("16:9"),
  autoSend: z.boolean().default(true),
  transcode: z.boolean().default(true),
  timeoutMinutes: z.number().int().min(1).max(60).default(15),
});
export type VideoConfig = z.infer<typeof videoSettings> & { baseURL: string; apiKey: string };
const taskId = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
const statusSchema = z.object({ status: z.string(), progress: z.number().min(0).max(100).optional() });
const maxSend = 12 * 1024 * 1024;

/** Never follow a task's returned URL or replay a billable POST. */
async function request(cfg: VideoConfig, path: string, body?: object): Promise<Buffer> {
  const response = await fetch(`${cfg.baseURL}/videos${path}`, {
    method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(60000),
    headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Muse HTTP ${response.status}`);
  }
  const limit = path.endsWith("/content") ? 64 * 1024 * 1024 : 1024 * 1024;
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > limit) throw new Error("Muse response too large");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, length);
}

export async function createVideo(cfg: VideoConfig, prompt: string, image?: string): Promise<string> {
  const data = await request(cfg, "", {
    model: cfg.model, prompt, duration: cfg.duration, aspect_ratio: cfg.ratio,
    resolution: "720p", reference_image: image, timeout: cfg.timeoutMinutes * 60,
  });
  return taskId.parse(JSON.parse(data.toString()).id);
}

export async function videoStatus(cfg: VideoConfig, id: string) {
  const data = await request(cfg, `/${taskId.parse(id)}`);
  return statusSchema.parse(JSON.parse(data.toString()));
}

export async function downloadVideo(cfg: VideoConfig, id: string): Promise<Buffer> {
  const data = await request(cfg, `/${taskId.parse(id)}/content`);
  if (sniffMediaMime(data) !== "video/mp4") throw new Error("Invalid MP4");
  if (cfg.transcode) return transcodeVideo(data);
  if (data.length > maxSend) throw new Error("MP4 exceeds send limit");
  return data;
}

/** Per-call private directory; seekable MP4 input and faststart output require files. */
export async function transcodeVideo(data: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), "wechat-video-"));
  const input = join(dir, "in.mp4");
  const output = join(dir, "out.mp4");
  try {
    await writeFile(input, data, { mode: 0o600 });
    const { stdout } = await promisify(execFile)("ffprobe", [
      "-v", "error", "-protocol_whitelist", "file", "-f", "mov",
      "-show_entries", "stream=codec_type,duration,width,height", "-of", "json", input,
    ], { timeout: 10000, killSignal: "SIGKILL", windowsHide: true });
    const streams: { codec_type: string; duration?: string; width: number; height: number }[] = JSON.parse(stdout).streams;
    const video = streams.find(s => s.codec_type === "video");
    const duration = Number(video?.duration);
    if (!video || !(duration > 0 && duration <= 31) || video.width * video.height > 9_000_000) {
      throw new Error("Invalid video duration or dimensions");
    }
    const audio = streams.some(s => s.codec_type === "audio") ? ["-map", "0:a:0", "-af", "apad"] : [
      "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100", "-map", "1:a:0",
    ];
    await promisify(execFile)("ffmpeg", [
      "-nostdin", "-v", "error", "-protocol_whitelist", "file", "-f", "mov", "-threads", "2", "-i", input,
      ...audio, "-map", "0:v:0", "-t", String(duration), "-map_metadata", "-1",
      "-vf", "scale=854:854:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1,fps=24",
      "-c:v", "libx264", "-profile:v", "baseline", "-level", "3.1", "-threads", "2", "-preset", "fast",
      "-b:v", "400k", "-maxrate", "500k", "-bufsize", "800k", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", output,
    ], { timeout: 90000, killSignal: "SIGKILL", windowsHide: true });
    const { size } = await stat(output);
    if (!size || size > maxSend) throw new Error("Invalid transcoded size");
    return await readFile(output);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
