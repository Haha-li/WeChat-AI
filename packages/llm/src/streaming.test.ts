import assert from "node:assert/strict";
import { it } from "node:test";
import { LlmClient } from "./client.js";

const messages = [{ role: "user" as const, content: "news" }];
function client(fetchImpl: typeof fetch) {
  return new LlmClient({ baseURL: "https://example.test/v1", model: "m", apiKey: "test", reasoningEffort: "low", fetchImpl });
}
function events(items: object[]) {
  return new Response(items.map(item => `data: ${JSON.stringify(item)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}
const result = { status: "completed", model: "m", output: [{ type: "message", content: [{ type: "output_text", text: "answer" }] }], usage: { input_tokens: 4, output_tokens: 3 } };

it("tracks search progress without emitting text or reasoning and uses final usage", async () => {
  const phases: string[] = [];
  const llm = client(async (_, init) => {
    const body = JSON.parse(String(init?.body));
    assert.equal(body.stream, true);
    assert.deepEqual(body.reasoning, { effort: "low" });
    return events([{ type: "response.web_search_call.searching" }, { type: "response.web_search_call.completed" },
      { type: "response.output_text.delta", delta: "an" }, { type: "response.completed", response: result }]);
  });
  const r = await llm.chatWithUsage(messages, { nativeSearch: true, onProgress: p => phases.push(p) });
  assert.equal(r.text, "answer");
  assert.equal(r.totalTokens, 7);
  assert.deepEqual(phases, ["searching", "searched", "writing"]);
});

it("falls back once on explicit rejection, never after partial output", async () => {
  const calls: boolean[] = [];
  const llm = client(async (_, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body.stream);
    if (body.stream) return Response.json({ error: { message: "stream is not supported" } }, { status: 400 });
    return Response.json(result);
  });
  const opts = { nativeSearch: true, onProgress: () => {} };
  assert.equal((await llm.chatWithUsage(messages, opts)).text, "answer");
  assert.deepEqual(calls, [true, false]);
  let attempts = 0;
  const broken = client(async () => { attempts++; return events([{ type: "response.output_text.delta", delta: "cut" }]); });
  await assert.rejects(broken.chatWithUsage(messages, opts), /stream ended/);
  assert.equal(attempts, 1);
});

it("handles streamed Chat Completions including tools and JSON-only responses", async () => {
  let calls = 0;
  const llm = client(async (_, init) => {
    const body = JSON.parse(String(init?.body));
    assert.equal(body.reasoning_effort, "low");
    assert.equal(body.stream, true);
    if (++calls === 2) return Response.json({ choices: [{ message: { content: "ok" } }] });
    const delta = { role: "assistant", tool_calls: [{ index: 0, id: "t", type: "function", function: { name: "get_current_time", arguments: "{}" } }] };
    return events([{ id: "c", model: "m", choices: [{ index: 0, delta, finish_reason: "tool_calls" }] }]);
  });
  const r = await llm.chatWithUsage(messages, { tools: ["get_current_time"], onProgress: () => {} });
  assert.equal(r.text, "ok");
  assert.equal(calls, 2);
});
