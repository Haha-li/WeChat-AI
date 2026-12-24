import { request as httpRequest } from "node:http";
import { request as httpsRequest, Agent } from "node:https";
import type { IncomingMessage } from "node:http";
import { lookup } from "node:dns";
import { blockedHostReason, ipReason } from "@wechat-ai/core";
import { randomUUID } from "node:crypto";
import { K, type Db } from "@wechat-ai/db";
import { assertSafeStickerImage, sniffImageMime } from "./sticker-security.js";

// Validate the actual socket destination, not a separate preflight DNS lookup.
export const publicAgent = new Agent({
  keepAlive: true,
  autoSelectFamily: false,
  lookup(host, _options, done) {
    lookup(host, (err, address, family) => {
      if (err) return done(err, address, family);
      if (ipReason(address)) return done(new Error("Non-public address"), "", 0);
      return done(null, address, family);
    });
  },
});

const maxBytes = 5 * 1024 * 1024;
const encodedLimit = 4 * Math.ceil(maxBytes / 3);

export class DrawError extends Error {}

/** Per-send pipeline; preserve the original bytes for the admin preview. */
export async function prepareWechatImage(input: Buffer): Promise<Buffer> {
  if (sniffImageMime(input) !== "image/webp") return input;
  try {
    const { default: sharp } = await import("sharp");
    const jpeg = await sharp(input, { limitInputPixels: 24_000_000 })
      .autoOrient().flatten({ background: "white" })
      .jpeg({ quality: 88 }).timeout({ seconds: 15 }).toBuffer();
    assertSafeStickerImage(jpeg, "image/jpeg", { maxBytes });
    return jpeg;
  } catch (cause) {
    throw new DrawError("图片已生成，但 WebP 转码或校验失败，未重复生成。", { cause });
  }
}

/** Cross-node single flight per peer. Only the owner may shorten its lease to cooldown. */
export async function drawOnce(db: Db, peer: string, generate: () => Promise<Buffer>): Promise<Buffer> {
  const key = K.imageLock(peer);
  const token = randomUUID();
  const claimed = await db.redis.set(key, token, "EX", 270, "NX");
  if (!claimed) {
    const state = await db.redis.get(key);
    if (state === "cooldown") throw new DrawError("上一张图片已生成，生成后的 30 秒内请勿重复提交。");
    throw new DrawError("上一条生图请求正在处理，请稍等。");
  }
  let success = false;
  try {
    const image = await generate();
    success = true;
    return image;
  } finally {
    const action = success ? "redis.call('SET', KEYS[1], 'cooldown', 'EX', 30)" : "redis.call('DEL', KEYS[1])";
    await db.redis.eval(`if redis.call('GET', KEYS[1]) == ARGV[1] then ${action} end`, 1, key, token)
      .catch(() => console.warn("[draw] lock update failed; retaining original lease"));
  }
}

export function resendImage(text: string, natural: boolean): boolean {
  if (/^\/(?:获取图片|重发图片)$/.test(text)) return true;
  return natural && /^(?:请|麻烦)?(?:帮我|给我)?(?:把)?(?:刚才的?|刚刚的?|上一张|上次的)?(?:那张|这张)?(?:图片|照片|图)(?:再发|重发)(?:一次|一遍)?(?:给我)?[。！!]*$/.test(text);
}

/** Only keep the last delivery per conversation, in this worker's memory. */
export class RecentImages {
  private readonly entries = new Map<string, { data: Buffer; timer: NodeJS.Timeout }>();
  private bytes = 0;

  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.bytes -= entry.data.length;
    this.entries.delete(key);
  }

  put(key: string, data: Buffer): void {
    this.remove(key);
    while (this.entries.size && this.bytes + data.length > 64 * 1024 * 1024) {
      this.remove(this.entries.keys().next().value!);
    }
    const timer = setTimeout(() => this.remove(key), 30 * 60_000);
    timer.unref();
    this.entries.set(key, { data, timer });
    this.bytes += data.length;
  }

  get(key: string): Buffer {
    const entry = this.entries.get(key);
    if (!entry) throw new DrawError("没有可重发的图片，可能已过期。未重新生成。");
    return entry.data;
  }
}

function imageRatio(text: string): string | undefined {
  const explicit = /(?:^|[^\d])(\d{1,2})\s*[:：]\s*(\d{1,2})(?!\d)/.exec(text);
  if (explicit) return `${explicit[1]}:${explicit[2]}`;
  if (/正方形|方形头像|方图/.test(text)) return "1:1";
  if (/竖屏|竖版|竖图|手机壁纸/.test(text)) return "9:16";
  if (/横屏|横版|横图|电脑壁纸/.test(text)) return "16:9";
  return undefined;
}

export function drawPrompt(text: string, natural = true): string | null {
  const command = /^\/(?:draw|画图|生图)(?:[\s:：]+|$)/i;
  if (command.test(text)) return text.replace(command, "").trim();
  if (!natural || /视频|动起来|提示词|教程|脚本|文案|怎么|如何|是否|多少钱|需要多久|[?？]|吗[。！!]*$/.test(text)) return null;
  const prompt = text.replace(/^(?:请|麻烦)?\s*(?:帮我|给我|帮忙)?\s*/, "");
  if (/^画(?:一张|一幅|一只|一个|个|张|幅|只)/.test(prompt)) return prompt;
  if (!/^(?:生成|制作|绘制|设计|做|来一?张|来一?幅)/.test(prompt)) return null;
  return /图片|壁纸|头像|插画|照片|海报|图像|图标|图(?:$|[：:，,。！!\s])/.test(prompt) ? prompt : null;
}

export function imageDownloadUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || blockedHostReason(url.hostname)) {
    throw new Error("Unsafe image URL");
  }
  return url;
}

async function readBounded(res: IncomingMessage, limit: number): Promise<Buffer> {
  if (res.statusCode !== 200) {
    res.destroy();
    throw new DrawError(`${limit === maxBytes ? "图片下载" : "生图接口"}失败（HTTP ${res.statusCode}）。`);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of res) {
    total += chunk.length;
    if (total > limit) throw new DrawError("图片或接口响应过大，图片上限为 5 MiB。");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

// No redirects or retries: never forward credentials, never repeat a billable POST.
function transfer(url: URL, signal: AbortSignal, opts: { agent?: Agent; body?: string; key?: string }): Promise<Buffer> {
  const request = url.protocol === "http:" ? httpRequest : httpsRequest;
  const headers = opts.body ? { Authorization: `Bearer ${opts.key}`, "Content-Type": "application/json" } : undefined;
  return new Promise((resolve, reject) => {
    const req = request(url, { method: opts.body ? "POST" : "GET", signal, headers, agent: opts.agent }, res => {
      resolve(readBounded(res, opts.body ? encodedLimit + 65536 : maxBytes));
    });
    req.on("error", () => reject(new DrawError(`${opts.body ? "生图接口" : "图片下载"}${signal.aborted ? "超时" : "连接失败"}。`)));
    req.end(opts.body);
  });
}

function decodeImage(data: string): Buffer {
  const raw = data.replace(/^data:image\/(png|jpeg|webp);base64,/i, "");
  if (raw.length > encodedLimit) throw new DrawError("图片超过 5 MiB 上限。");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw new DrawError("生图接口返回的图片编码无效。");
  return Buffer.from(raw, "base64");
}

function imageFromText(text: string): string | undefined {
  const value = text.trim();
  if (/^(?:https:\/\/|data:image\/)[^\s]+$/i.test(value)) return value;
  return /!\[[^\]\n]*\]\(\s*<?((?:https:\/\/|data:image\/)[^\s)>]+)>?\s*\)/i.exec(value)?.[1];
}

function imageFromPart(part: unknown): string | undefined {
  if (typeof part === "string") return imageFromText(part);
  if (!part || typeof part !== "object") return undefined;
  const p = part as Record<string, unknown>;
  if (typeof p.b64_json === "string") return `data:image/png;base64,${p.b64_json}`;
  const image = p.image_url || p;
  if (typeof image === "string") return image;
  if (typeof image === "object" && "url" in image && typeof image.url === "string") return image.url;
  if (typeof p.text === "string") return imageFromText(p.text);
  return undefined;
}

function chatImage(raw: Buffer): string {
  const message = JSON.parse(raw.toString("utf8"))?.choices?.[0]?.message;
  const images = Array.isArray(message?.images) ? message.images : [];
  const parts = Array.isArray(message?.content) ? message.content : [message?.content];
  for (const part of [...images, ...parts]) {
    const source = imageFromPart(part);
    if (source) return source;
  }
  throw new DrawError("对话接口未返回图片，请确认生图模型支持 Chat Completions 图片输出。");
}

/** Each request has one deadline covering generation and any signed CDN download. */
export async function generateImage(cfg: {
  baseURL: string; apiKey: string; model: string; agent?: Agent; imagesApi?: boolean; muse?: boolean;
}, prompt: string): Promise<Buffer> {
  const signal = AbortSignal.timeout(cfg.imagesApi ? 240000 : 180000);
  if (cfg.imagesApi) {
    const body = JSON.stringify({ model: cfg.model, prompt, n: 1, response_format: "b64_json",
      aspect_ratio: cfg.muse ? imageRatio(prompt) : undefined });
    const url = new URL(`${cfg.baseURL}/images/generations`);
    const raw = await transfer(url, signal, { body, key: cfg.apiKey, agent: cfg.agent });
    const data = JSON.parse(raw.toString("utf8"))?.data?.[0]?.b64_json;
    if (typeof data !== "string" || !data) throw new DrawError("生图服务未返回 data[0].b64_json。");
    const bytes = decodeImage(data);
    assertSafeStickerImage(bytes, undefined, { maxBytes });
    return bytes;
  }
  const body = JSON.stringify({
    model: cfg.model,
    messages: [{ role: "user", content: `请根据以下描述生成一张图片，直接返回图片：\n${prompt}` }],
    stream: false,
  });
  const raw = await transfer(new URL(`${cfg.baseURL}/chat/completions`), signal, { body, key: cfg.apiKey, agent: cfg.agent });
  const source = chatImage(raw);
  const bytes = /^data:image\//i.test(source)
    ? decodeImage(source)
    : await transfer(imageDownloadUrl(source), signal, { agent: publicAgent });
  assertSafeStickerImage(bytes, undefined, { maxBytes });
  return bytes;
}
