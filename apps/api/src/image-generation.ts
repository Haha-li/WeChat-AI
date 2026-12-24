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

export function drawPrompt(text: string): string | null {
  const command = /^\/(?:draw|画图|生图)(?:[\s:：]+|$)/i;
  if (command.test(text)) return text.replace(command, "").trim();
  if (/提示词|教程|怎么|如何|是否|[?？]$/.test(text)) return null;
  const prompt = text.replace(/^(?:请)?(?:帮我|给我)?\s*/, "");
  if (/^画(?:一张|一幅|一只|一个|个|张|幅)/.test(prompt)) return prompt;
  return /^(?:生成|制作|绘制)(?:一张|一幅|张|幅)?[^\n]{0,240}(?:图片|壁纸|头像|插画|照片|海报|图像|图标|图(?:$|[：:，,。！!\s]))/.test(prompt) ? prompt : null;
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
  baseURL: string; apiKey: string; model: string; agent?: Agent; imagesApi?: boolean;
}, prompt: string): Promise<Buffer> {
  const signal = AbortSignal.timeout(cfg.imagesApi ? 240000 : 180000);
  if (cfg.imagesApi) {
    const body = JSON.stringify({ model: cfg.model, prompt, n: 1, response_format: "b64_json" });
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
