import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LlmClient, formatCurrentTime, loadLlmConfigFromEnv } from "./client.js";

describe("chatWithUsage", () => {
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
