import OpenAI from "openai";
import { ChatCompletionStream } from "openai/lib/ChatCompletionStream";
import { Stream } from "openai/streaming";

export type Progress = (stage: "searching" | "searched" | "writing" | "drawing") => void;
type Raw = Parameters<typeof Stream.fromSSEResponse>[0];

function unsupported(error: unknown): boolean {
  if (!(error instanceof OpenAI.APIError)) return false;
  if (error.status === 501) return true;
  if (error.status !== 400 && error.status !== 422) return false;
  const detail = `${error.param || ""} ${error.code || ""} ${error.message}`;
  return /\bstream(?:ing|_options)?\b|流式/i.test(detail) && /unsupported|not supported|not support|unknown|invalid|not allowed|must be false|不支持/i.test(detail);
}

async function readNative(raw: Raw, controller: AbortController, progress: Progress) {
  const events = Stream.fromSSEResponse<OpenAI.Responses.ResponseStreamEvent>(raw, controller);
  for await (const event of events) {
    switch (event.type) {
      case "response.web_search_call.searching": progress("searching"); break;
      case "response.web_search_call.completed": progress("searched"); break;
      case "response.output_text.delta": progress("writing"); break;
      case "response.completed":
      case "response.failed":
      case "response.incomplete": return event.response;
    }
  }
  throw new Error("Responses stream ended before completion");
}

async function readChat(raw: Raw, controller: AbortController, progress: Progress) {
  const chunks = Stream.fromSSEResponse<OpenAI.Chat.ChatCompletionChunk>(raw, controller);
  // SDK reassembles fragmented tool arguments, final usage and text before delivery.
  const runner = ChatCompletionStream.fromReadableStream(chunks.toReadableStream());
  runner.on("content.delta", () => progress("writing"));
  return runner.finalChatCompletion();
}

/** Each turn owns its abort deadline. Never replay a partially consumed stream. */
export async function streamed<T>(client: OpenAI, body: object, options: {
  native: boolean; progress: Progress; timeout: number;
}): Promise<T> {
  const { native, progress, timeout } = options;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeout);
  const path = native ? "/responses" : "/chat/completions";
  const request = (stream: boolean) => client.post(path, {
    body: { ...body, stream, ...(!native && stream ? { stream_options: { include_usage: true } } : {}) },
    signal: controller.signal, maxRetries: 0,
  }).asResponse();
  try {
    const raw = await request(true).catch((err) => {
      if (!unsupported(err)) throw err;
      return request(false);
    });
    if (!raw.headers.get("content-type")?.includes("text/event-stream")) {
      return await raw.json() as T;
    }
    const result = native ? await readNative(raw, controller, progress) : await readChat(raw, controller, progress);
    return result as T;
  } catch (error) {
    if (controller.signal.aborted && timedOut) throw new Error("Model request timed out", { cause: error });
    throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
