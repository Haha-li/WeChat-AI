import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LlmClient, formatCurrentTime, loadLlmConfigFromEnv } from "./client.js";

describe("chatWithUsage", () => {
  it("lists model IDs and keeps an in-flight tool loop on its original provider", async () => {
    const seen: string[] = [];
    const make = (model: string) => new LlmClient({
      model, apiKey: "test", baseURL: `https://${model}.test/v1`,
      fetchImpl: async (url, init) => {
        assert.equal(init?.redirect, "error");
        if (String(url).endsWith("/models")) {
          return Response.json({ data: [{ id: "z" }, { id: "a" }] });
        }
        const body = JSON.parse(String(init?.body));
        seen.push(body.model);
        const message = body.messages.length === 1 && body.tools
          ? { tool_calls: [{ id: "1", type: "function", function: { name: "get_current_time", arguments: "{}" } }] }
          : { content: model };
        return Response.json({ choices: [{ message }] });
      },
    });
    const client = make("old");
    assert.deepEqual(await client.listModels(), ["a", "z"]);
    const turn = client.chatWithUsage([{ role: "user", content: "time" }], { tools: ["get_current_time"] });
    client.usePlatform(make("new"));
    assert.equal((await turn).text, "old");
    assert.equal(await client.chat([{ role: "user", content: "hi" }]), "new");
    assert.deepEqual(seen, ["old", "old", "new"]);
  });

  it("uses native search only for opted-in turns and preserves image input and usage", async () => {
    const paths: string[] = [];
    const client = LlmClient.forPlatform({
      baseURL: "https://llm.test/v1", apiKey: "test", model: "base",
      fetchImpl: async (url, init) => {
        paths.push(String(url));
        const body = JSON.parse(String(init?.body));
        if (!String(url).endsWith("/responses")) {
          assert.equal(body.max_tokens, 1024);
          return Response.json({ choices: [{ message: { content: "plain" } }] });
        }
        if (body.max_output_tokens === 1024) {
          return Response.json({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } });
        }
        assert.ok(!("max_output_tokens" in body));
        assert.deepEqual(body.tools, [{ type: "web_search" }]);
        assert.equal(body.tool_choice, "auto");
        assert.equal(body.store, false);
        assert.equal(body.model, "vision");
        assert.equal(body.input[0].content, "persona");
        assert.equal(body.input[1].content[0].type, "input_image");
        assert.equal(body.input[1].content[0].image_url, "https://img.test/a");
        return Response.json({
          model: "vision", usage: { input_tokens: 30, output_tokens: 5 },
          output: [
            { type: "web_search_call", status: "completed" },
            { type: "message", content: [{ type: "output_text", text: "answer" }] },
          ],
        });
      },
    });
    const result = await client.chatWithUsage([
      { role: "system", content: "persona" },
      { role: "user", content: [{ type: "image_url", image_url: { url: "https://img.test/a" } }] },
    ], { nativeSearch: true, model: "vision" });
    assert.deepEqual(result, { text: "answer", promptTokens: 30, completionTokens: 5, totalTokens: 35, model: "vision" });
    assert.equal(await client.chat([{ role: "user", content: "hello" }]), "plain");
    assert.deepEqual(paths, ["https://llm.test/v1/responses", "https://llm.test/v1/chat/completions"]);
  });

  it("honors explicit native budgets and rejects truncated answers", async () => {
    const limits: number[] = [];
    const client = LlmClient.forPlatform({
      baseURL: "https://llm.test/v1", apiKey: "test", model: "base", maxTokens: 2048,
      fetchImpl: async (_, init) => {
        limits.push(JSON.parse(String(init?.body)).max_output_tokens);
        return Response.json({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } });
      },
    });
    for (const maxTokens of [undefined, 512]) {
      await assert.rejects(client.chatWithUsage([{ role: "user", content: "news" }],
        { nativeSearch: true, maxTokens }), /incomplete: max_output_tokens/);
    }
    assert.deepEqual(limits, [2048, 512]);
  });

  it("reserves the final round for text after repeated tool calls", async () => {
    const rounds: boolean[] = [];
    const client = LlmClient.forPlatform({
      baseURL: "https://llm.test/v1",
      apiKey: "test",
      model: "test",
      fetchImpl: async (_, init) => {
        const body = JSON.parse(String(init?.body));
        rounds.push(Boolean(body.tools));
        const call = {
          id: `call-${rounds.length}`,
          type: "function",
          function: { name: "get_current_time", arguments: "{}" },
        };
        const message = body.tools
          ? { role: "assistant", content: null, tool_calls: [call] }
          : { role: "assistant", content: "done" };
        return Response.json({ choices: [{ message }] });
      },
    });
    const result = await client.chatWithUsage([{ role: "user", content: "time?" }], {
      tools: ["get_current_time"],
      maxToolRounds: 2,
    });
    assert.deepEqual(rounds, [true, true, false]);
    assert.equal(result.text, "done");
  });
});

describe("formatCurrentTime", () => {
  it("returns JSON with iso and Asia/Shanghai fields", () => {
    const raw = formatCurrentTime("Asia/Shanghai");
    const obj = JSON.parse(raw) as {
      iso: string;
      timeZone: string;
      local: string;
      weekday: string;
    };
    assert.equal(obj.timeZone, "Asia/Shanghai");
    assert.ok(obj.iso.includes("T"));
    assert.ok(obj.local.length > 0);
  });
});

describe("loadLlmConfigFromEnv", () => {
  it("loads platform LLM and optional tools gateway", () => {
    const cfg = loadLlmConfigFromEnv({
      LLM_API_KEY: "sk-platform",
      LLM_BASE_URL: "https://api.openai.com/v1",
      LLM_MODEL: "gpt-4o-mini",
      TOOLS_BASE_URL: "http://127.0.0.1:7860",
      TOOLS_API_KEY: "tools-secret",
    });
    assert.equal(cfg.apiKey, "sk-platform");
    assert.equal(cfg.toolsBaseUrl, "http://127.0.0.1:7860");
    assert.equal(cfg.toolsApiKey, "tools-secret");
  });

  it("requires LLM_API_KEY for platform", () => {
    assert.throws(() => loadLlmConfigFromEnv({}), /LLM_API_KEY/);
  });
});
