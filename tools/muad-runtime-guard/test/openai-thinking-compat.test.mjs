import assert from "node:assert/strict";
import test from "node:test";
import { createOpenAIThinkingOffStream, registerOpenAIThinkingCompat } from "../src/openai-thinking-compat.mjs";

function officialModel(overrides = {}) {
  return {
    provider: "user-alice-openai", id: "gpt-6-luna", api: "openai-completions",
    baseUrl: "https://api.openai.com/v1", thinkingLevelMap: { off: "none" },
    ...overrides,
  };
}

test("only explicitly mapped official providers register a compatibility wrapper", () => {
  const registrations = [];
  const providers = {
    "user-alice-openai": { ...officialModel(), models: [officialModel()] },
    "user-bob-openai": { ...officialModel(), models: [officialModel()] },
    deepseek: { ...officialModel(), baseUrl: "https://api.deepseek.com", models: [officialModel({ thinkingLevelMap: undefined })] },
    proxy: { ...officialModel(), baseUrl: "https://proxy.example/v1", models: [{ id: "gpt-6-luna", thinkingLevelMap: { off: "none" } }] },
  };
  // Model definitions inherit transport fields from the provider.
  for (const provider of Object.values(providers)) {
    provider.models = provider.models.map(({ id, thinkingLevelMap }) => ({ id, thinkingLevelMap }));
  }
  registerOpenAIThinkingCompat({ config: { models: { providers } }, registerProvider: (p) => registrations.push(p) });
  assert.deepEqual(registrations.map((p) => p.id), ["user-alice-openai", "user-bob-openai"]);
  for (const provider of registrations) {
    assert.equal(provider.wrapStreamFn, createOpenAIThinkingOffStream);
    assert.equal(provider.wrapSimpleCompletionStreamFn, createOpenAIThinkingOffStream);
    assert.deepEqual(provider.auth, []);
  }
  assert.doesNotThrow(() => registerOpenAIThinkingCompat({ config: {} }));
});

test("off overrides the native high fallback and preserves tools, auth, signals and payload hooks", async () => {
  const model = officialModel();
  const tools = [{ type: "function", function: { name: "read" } }];
  const context = { messages: [] };
  const signal = new AbortController().signal;
  const streamResult = {};
  let captured;
  const streamFn = (selected, selectedContext, options) => {
    assert.equal(selected, model);
    assert.equal(selectedContext, context);
    assert.equal(options.apiKey, "test-key");
    assert.equal(options.signal, signal);
    assert.equal(options.reasoning, "none");
    assert.equal(options.reasoningEffort, "none");
    captured = options.onPayload({ reasoning_effort: "high", tools }, selected);
    return streamResult;
  };
  const wrapped = createOpenAIThinkingOffStream({ streamFn, thinkingLevel: "off", model });
  const result = wrapped(model, context, { apiKey: "test-key", signal, onPayload: (payload, selected) => {
    assert.equal(payload.reasoning_effort, "none");
    assert.equal(selected, model);
    assert.equal(payload.tools, tools);
    return { ...payload, reasoning_effort: "high", custom: true };
  } });
  assert.equal(result, streamResult);
  assert.deepEqual(await captured, { reasoning_effort: "none", tools, custom: true });
});

test("off adds none even when native serialization omitted the parameter", async () => {
  const model = officialModel();
  const payload = { tools: [{ type: "function", function: { name: "read" } }] };
  const wrapped = createOpenAIThinkingOffStream({
    thinkingLevel: "off", model,
    streamFn: async (selected, _context, options) => {
      assert.equal(await options.onPayload(payload, selected), undefined);
      return payload;
    },
  });
  assert.equal((await wrapped(model, {})).reasoning_effort, "none");
});

test("enabled thinking and unrelated models do not acquire a wrapper", () => {
  for (const thinkingLevel of [undefined, "low", "medium", "high", "xhigh"]) {
    assert.equal(createOpenAIThinkingOffStream({ model: officialModel(), thinkingLevel }), undefined);
  }
  for (const overrides of [
    { baseUrl: "https://api.deepseek.com" }, { baseUrl: "https://api.minimax.io/v1" },
    { baseUrl: "https://api.openai.com.proxy.example/v1" }, { baseUrl: "invalid" },
    { baseUrl: "http://api.openai.com/v1" }, { api: "openai-responses" },
    { thinkingLevelMap: undefined },
  ]) {
    assert.equal(createOpenAIThinkingOffStream({ model: officialModel(overrides), thinkingLevel: "off" }), undefined);
  }
});

test("fallback to an unrelated model passes its stream options through unchanged", () => {
  const model = officialModel();
  const fallback = officialModel({ baseUrl: "https://api.deepseek.com", thinkingLevelMap: undefined });
  const options = { reasoning: "high" };
  const wrapped = createOpenAIThinkingOffStream({
    model, thinkingLevel: "off",
    streamFn: (selected, _context, selectedOptions) => {
      assert.equal(selected, fallback);
      assert.equal(selectedOptions, options);
      return "fallback-stream";
    },
  });
  assert.equal(wrapped(fallback, {}, options), "fallback-stream");
});

test("invalid streams, invalid payloads and callback failures are surfaced", async () => {
  const model = officialModel();
  assert.throws(() => createOpenAIThinkingOffStream({ model, thinkingLevel: "off" }), /requires a stream/);
  const wrapped = createOpenAIThinkingOffStream({
    model, thinkingLevel: "off", streamFn: (_model, payload, options) => options.onPayload(payload, model),
  });
  for (const payload of [null, [], "invalid"]) await assert.rejects(wrapped(model, payload), /object payload/);
  await assert.rejects(wrapped(model, {}, { onPayload: () => [] }), /object payload/);
  await assert.rejects(wrapped(model, {}, { onPayload: () => { throw new Error("callback failed"); } }), /callback failed/);
});
