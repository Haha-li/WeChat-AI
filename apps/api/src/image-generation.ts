import { request as httpRequest } from "node:http";
import { request as httpsRequest, Agent } from "node:https";
import type { IncomingMessage } from "node:http";
import { lookup } from "node:dns";
import { blockedHostReason, ipReason } from "@wechat-ai/core";
import { randomUUID } from "node:crypto";
import { K, type Db } from "@wechat-ai/db";
import { assertSafeStickerImage } from "./sticker-security.js";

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

/** Cross-node single flight per peer. Only the owner may shorten its lease to cooldown. */
export async function drawOnce(db: Db, peer: string, generate: () => Promise<Buffer>): Promise<Buffer> {
  const key = K.imageLock(peer);
  const token = randomUUID();
  const claimed = await db.redis.set(key, token, "EX", 210, "NX");
  if (!claimed) throw new DrawError("图片正在生成或冷却中，请稍后再试。");
  try {
    return await generate();
  } finally {
    await db.redis.eval("if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('EXPIRE',KEYS[1],30) end return 0", 1, key, token)
      .catch(() => console.warn("[draw] cooldown update failed; retaining original lease"));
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
    throw new Error(`Image HTTP ${res.statusCode}`);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of res) {
    total += chunk.length;
    if (total > limit) throw new Error("Image response too large");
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
    req.on("error", reject);
    req.end(opts.body);
  });
}

function decodeImage(data: string): Buffer {
  const raw = data.replace(/^data:image\/(png|jpeg|webp);base64,/i, "");
  if (raw.length > encodedLimit || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw new Error("Invalid image data");
  return Buffer.from(raw, "base64");
}

/** Each request has one deadline covering generation and any signed CDN download. */
export async function generateImage(cfg: {
  baseURL: string; apiKey: string; model: string; agent?: Agent;
}, prompt: string): Promise<Buffer> {
  const signal = AbortSignal.timeout(180000);
  const body = JSON.stringify({ model: cfg.model, prompt, n: 1 });
  const raw = await transfer(new URL(`${cfg.baseURL}/images/generations`), signal, { body, key: cfg.apiKey, agent: cfg.agent });
  const item = JSON.parse(raw.toString("utf8"))?.data?.[0];
  const bytes = typeof item?.b64_json === "string"
    ? decodeImage(item.b64_json)
    : await transfer(imageDownloadUrl(item?.url), signal, { agent: publicAgent });
  assertSafeStickerImage(bytes, undefined, { maxBytes });
  return bytes;
}
