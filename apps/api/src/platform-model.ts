import { videoSettings, type VideoConfig } from "./video-media.js";
import { createHash } from "node:crypto";
import { drawOnce, generateImage, publicAgent } from "./image-generation.js";
import { z } from "zod";
import { blockedHostReason } from "@wechat-ai/core";
import { decryptSecret, encryptSecret, K, type Db } from "@wechat-ai/db";
import { LlmClient } from "@wechat-ai/llm";
import type { AppConfig } from "./config.js";

export class ModelInputError extends Error {}

const connection = z.object({
  video: videoSettings.optional(),
  imageNatural: z.boolean().optional(),
  imageMode: z.enum(["chat", "images", "direct"]).optional(),
  imageKey: z.string().trim().max(4096).regex(/^[!-~]*$/).optional(),
  imageEndpoint: z.string().optional(),
  imageModel: z.string().trim().max(256).regex(/^[^\x00-\x1f]*$/).optional(),
  reasoningEffort: z.enum(["low", "medium", "high"]).optional(),
  baseURL: z.string().trim().min(1).max(1024),
  model: z.string().trim().max(256).regex(/^[^\x00-\x1f]*$/),
  apiKey: z.string().trim().max(4096).regex(/^[!-~]*$/),
});
type Connection = z.infer<typeof connection>;
const draft = connection.extend({ version: z.string() });

export function validateEndpoint(raw: string): string {
  if (!URL.canParse(raw)) throw new ModelInputError("API 地址格式错误");
  const u = new URL(raw);
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash || blockedHostReason(u.hostname)) {
    throw new ModelInputError("请使用不含凭证、查询参数或片段的公网 HTTPS 地址");
  }
  return u.href.replace(/\/+$/, "");
}

const compareAndSet = `
if (redis.call('GET', KEYS[1]) or '') ~= ARGV[1] then return 0 end
if ARGV[2] == '' then redis.call('DEL', KEYS[1]) else redis.call('SET', KEYS[1], ARGV[2]) end
return 1`;

/** Atomic Redis CAS across nodes. An older in-flight read cannot undo a local save. */
export class PlatformModel {
  private stored = "";
  private video = videoSettings.parse({});
  private imageModel = "";
  private natural = true;
  get imageNatural(): boolean { return this.natural; }
  private imageMode: NonNullable<Connection["imageMode"]> = "chat";
  private imageKey = "";
  private readonly imageEndpoint: string;
  private effort?: Connection["reasoningEffort"];
  private readonly defaults: Connection;
  readonly client: LlmClient;
  readonly vision: LlmClient | null;

  constructor(private db: Db, private cfg: AppConfig, endpoint = process.env.IMAGE_BASE_URL) {
    // A private destination can only be authorized by the deployment, never by HTTP input.
    this.imageEndpoint = (endpoint || "").trim().replace(/\/+$/, "");
    if (this.imageEndpoint) {
      const url = new URL(this.imageEndpoint);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new ModelInputError("IMAGE_BASE_URL 必须是无凭证、无查询参数的 HTTP(S) 地址");
      }
    }
    this.defaults = { baseURL: cfg.llmBaseUrl.replace(/\/+$/, ""), apiKey: cfg.llmApiKey, model: cfg.llmModel };
    this.client = this.makeClient(this.defaults);
    this.vision = cfg.visionEnabled ? this.makeVision(this.defaults) : null;
  }

  private makeClient(c: Connection, timeoutMs?: number): LlmClient {
    return new LlmClient({ ...c, apiKey: c.apiKey || "missing", timeoutMs,
      httpAgent: c.baseURL === this.defaults.baseURL ? undefined : publicAgent,
      toolsBaseUrl: this.cfg.toolsBaseUrl, toolsApiKey: this.cfg.toolsApiKey });
  }

  private makeVision(c: Connection): LlmClient {
    // Never carry a separate vision key across to an administrator-edited host.
    const dedicated = Boolean(this.cfg.visionBaseUrl || this.cfg.visionApiKey);
    const baseURL = dedicated ? this.cfg.visionBaseUrl || this.defaults.baseURL : c.baseURL;
    return new LlmClient({ baseURL, model: this.cfg.visionModel || c.model,
      apiKey: this.cfg.visionApiKey || (dedicated ? this.defaults.apiKey : c.apiKey) || "missing",
      httpAgent: !dedicated && baseURL !== this.defaults.baseURL ? publicAgent : undefined,
      maxTokens: this.cfg.visionCaptionMaxTokens });
  }

  view() {
    return { baseURL: this.cfg.llmBaseUrl.replace(/\/+$/, ""), model: this.cfg.llmModel,
      video: { ...this.video },
      imageNatural: this.natural, imageMode: this.imageMode, imageEndpoint: this.imageEndpoint, hasImageKey: Boolean(this.imageKey),
      imageModel: this.imageModel, reasoningEffort: this.effort, hasKey: Boolean(this.cfg.llmApiKey), overridden: Boolean(this.stored),
      version: createHash("sha256").update(this.stored).digest("hex") };
  }

  private checkVersion(version: unknown): void {
    if (version !== this.view().version) throw new ModelInputError("平台配置已变化，请刷新后重试");
  }

  private resolve(input: unknown): Connection {
    const result = draft.safeParse(input);
    if (!result.success) throw new ModelInputError("请检查 API 地址、密钥和模型名称");
    this.checkVersion(result.data.version);
    const { baseURL, model, apiKey } = result.data;
    const url = baseURL === this.defaults.baseURL ? baseURL : validateEndpoint(baseURL);
    if (!apiKey && url !== this.view().baseURL) throw new ModelInputError("更换地址必须重新输入密钥");
    if (!apiKey && !this.cfg.llmApiKey) throw new ModelInputError("请填写 API 密钥");
    const imageModel = result.data.imageModel === undefined ? this.imageModel : result.data.imageModel;
    const imageMode = result.data.imageMode || this.imageMode;
    const imageKey = imageMode === "direct" ? result.data.imageKey || this.imageKey : "";
    const video = result.data.video || this.video;
    if (video.enabled && (imageMode !== "direct" || !this.imageEndpoint || !imageKey)) {
      throw new ModelInputError("视频需要选择独立直连并配置 Muse 地址与密钥");
    }
    if (imageMode === "direct" && imageModel && (!this.imageEndpoint || !imageKey)) {
      throw new ModelInputError("请配置 IMAGE_BASE_URL 并填写独立生图密钥");
    }
    return { baseURL: url, apiKey: apiKey || this.cfg.llmApiKey, model, imageModel, imageMode,
      imageNatural: result.data.imageNatural ?? this.natural,
      video, imageKey, imageEndpoint: this.imageEndpoint, reasoningEffort: result.data.reasoningEffort };
  }

  videoConfig(): VideoConfig | null {
    if (!this.video.enabled || !this.imageKey || this.imageMode !== "direct") return null;
    return { ...this.video, baseURL: this.imageEndpoint, apiKey: this.imageKey };
  }

  get imageEnabled(): boolean { return this.imageModel !== ""; }

  /** Snapshot model and credentials together; a concurrent save affects only later calls. */
  async draw(prompt: string): Promise<Buffer> {
    const direct = this.imageMode === "direct";
    const baseURL = direct ? this.imageEndpoint : this.view().baseURL;
    const apiKey = direct ? this.imageKey : this.cfg.llmApiKey;
    if (!baseURL || !apiKey || !this.imageModel) throw new ModelInputError("请检查生图模型、地址及生图密钥");
    return generateImage({ baseURL, apiKey, model: this.imageModel, muse: direct, imagesApi: this.imageMode !== "chat",
      agent: direct || baseURL === this.defaults.baseURL ? undefined : publicAgent }, prompt);
  }

  async preview(version: unknown, prompt: unknown): Promise<Buffer> {
    this.checkVersion(version);
    if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 1000) throw new ModelInputError("请输入 1–1000 字的测试描述");
    return drawOnce(this.db, "admin-preview", () => this.draw(prompt.trim()));
  }

  async probe(input: unknown, list: boolean) {
    const c = this.resolve(input);
    if (!list && !c.model) throw new ModelInputError("请选择或输入模型");
    const client = this.makeClient(c, 8000);
    if (list) return { models: await client.listModels() };
    const result = await client.chatWithUsage([{ role: "user", content: "Reply only OK" }]);
    return { ok: Boolean(result.text) };
  }

  async save(input: unknown): Promise<void> {
    const c = this.resolve(input);
    if (!c.model) throw new ModelInputError("请选择或输入模型");
    if (this.cfg.llmProviderSecret.length < 16) throw new ModelInputError("请先配置至少 16 位 LLM_PROVIDER_SECRET");
    await this.commit(encryptSecret(JSON.stringify(c), this.cfg.llmProviderSecret));
  }

  async reset(version: unknown): Promise<void> {
    this.checkVersion(version);
    await this.commit("");
  }

  private async commit(next: string): Promise<void> {
    const ok = await this.db.redis.eval(compareAndSet, 1, K.platformModel, this.stored, next);
    if (ok !== 1) throw new ModelInputError("平台配置已变化，请刷新后重试");
    await this.refresh();
  }

  async refresh(): Promise<void> {
    const before = this.stored;
    const raw = (await this.db.redis.get(K.platformModel)) || "";
    if (this.stored !== before || raw === before) return;
    const c = raw ? connection.parse(JSON.parse(decryptSecret(raw, this.cfg.llmProviderSecret))) : this.defaults;
    if (c.baseURL !== this.defaults.baseURL) validateEndpoint(c.baseURL);
    const next = this.makeClient(c);
    const vision = this.vision && this.makeVision(c);
    this.client.usePlatform(next);
    if (vision) this.vision!.usePlatform(vision);
    Object.assign(this.cfg, { llmModel: c.model, llmBaseUrl: c.baseURL, llmApiKey: c.apiKey });
    this.video = c.video || videoSettings.parse({});
    this.natural = c.imageNatural !== false;
    this.imageModel = c.imageModel || "";
    this.imageMode = c.imageMode || "chat";
    this.imageKey = c.imageEndpoint === this.imageEndpoint && c.imageKey ? c.imageKey : "";
    this.effort = c.reasoningEffort;
    this.stored = raw;
  }
}
