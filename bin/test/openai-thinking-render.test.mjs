import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import { canonicalHash, renderOpenClawConfig } from "../openclaw-config-renderer.mjs";
import { PINNED_OPENCLAW_VERSION } from "../runtime-image-self-check.mjs";

const fixture = readFileSync(new URL("./fixtures/runtime-v1.json", import.meta.url), "utf8");
const providerID = "user-alice-custom";

function modelRuntime(overrides = {}) {
  const runtime = JSON.parse(fixture);
  Object.assign(runtime.providers[1], {
    id: providerID,
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-6-luna",
    ...overrides,
  });
  runtime.agents[1].model = `${providerID}/${runtime.providers[1].model}`;
  return runtime;
}

function renderModel(overrides) {
  const output = renderOpenClawConfig(modelRuntime(overrides));
  return output.models.providers[providerID].models[0];
}

test("official GPT keeps reasoning capability and explicitly disables it when off or absent", () => {
  for (const thinking of [undefined, "off"]) {
    const output = renderOpenClawConfig(modelRuntime({ thinking }));
    const provider = output.models.providers[providerID];
    assert.equal(output.agents.list[1].thinkingDefault, "off");
    assert.equal(provider.api, "openai-completions");
    assert.equal(provider.models[0].reasoning, true);
    assert.deepEqual(provider.models[0].thinkingLevelMap, { off: "none" });
  }
});

test("disabled reasoning mapping covers supported GPT families and snapshots", () => {
  for (const model of ["gpt-5.1", "gpt-5.1-2025-11-13", "gpt-5.2", "gpt-5.4-mini", "gpt-5.6-luna", "gpt-6-luna"]) {
    assert.deepEqual(renderModel({ model }).thinkingLevelMap, { off: "none" }, model);
  }
  assert.deepEqual(renderModel({ baseUrl: "https://api.openai.com:443/v1/" }).thinkingLevelMap, { off: "none" });
});

const compatibleProviders = [
  { provider: "deepseek", baseUrl: "https://api.deepseek.com", model: "deepseek-chat" },
  { provider: "deepseek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-reasoner" },
  { provider: "openai", baseUrl: "https://api.minimax.io/v1", model: "MiniMax-M2.5" },
  { provider: "minimax", baseUrl: "https://api.minimaxi.com/v1", model: "MiniMax-M2.5" },
  { provider: "openai", baseUrl: "http://127.0.0.1:8000/v1", model: "Qwen3" },
  { provider: "openai", baseUrl: "https://proxy.example/v1", model: "gpt-6-luna" },
  { provider: "openai", baseUrl: "https://api.openai.com.proxy.example/v1", model: "gpt-6-luna" },
];

test("compatible providers retain their previous model configuration for off and enabled thinking", () => {
  for (const provider of compatibleProviders) {
    for (const thinking of [undefined, "off", "high"]) {
      const expected = { id: provider.model, name: provider.model };
      if (thinking === "high") expected.reasoning = true;
      assert.deepEqual(renderModel({ ...provider, thinking }), expected, `${provider.baseUrl} ${thinking}`);
    }
  }
});

test("models without none support do not acquire a disabled reasoning parameter", () => {
  for (const model of ["gpt-4o", "gpt-4.1", "gpt-5", "gpt-5-mini", "gpt-5-pro", "gpt-5.2-pro", "gpt-5.1-codex", "gpt-5.1-chat-latest", "o3", "deepseek-chat"]) {
    assert.deepEqual(renderModel({ model }), { id: model, name: model }, model);
  }
});

test("GPT reasoning mapping preserves enabled thinking, tools and image capabilities", () => {
  const output = renderOpenClawConfig(modelRuntime({ thinking: "high", supportsTools: false, supportsImages: true }));
  assert.equal(output.agents.list[1].thinkingDefault, "high");
  assert.deepEqual(output.models.providers[providerID].models[0], {
    id: "gpt-6-luna",
    name: "gpt-6-luna",
    reasoning: true,
    thinkingLevelMap: { off: "none" },
    compat: { supportsTools: false },
    input: ["text", "image"],
  });
});

test("re-rendering is stable and switching providers removes the GPT mapping", () => {
  const runtime = modelRuntime();
  const first = renderOpenClawConfig(runtime);
  const repeated = renderOpenClawConfig(runtime, first);
  assert.equal(canonicalHash(first), canonicalHash(repeated));
  const previous = renderOpenClawConfig(JSON.parse(fixture));
  assert.deepEqual(first.models.providers["pod-default-deepseek"], previous.models.providers["pod-default-deepseek"]);
  const switched = renderOpenClawConfig(modelRuntime(compatibleProviders[0]), first);
  assert.deepEqual(switched.models.providers[providerID].models[0], {
    id: "deepseek-chat", name: "deepseek-chat",
  });
});

test("compatibility registration metadata tracks provider switches without depending on the thinking level", () => {
  const config = renderOpenClawConfig(modelRuntime());
  const ids = (value) => value.plugins.entries["muad-runtime-guard"].config.openaiThinkingProviderIds;
  assert.deepEqual(ids(config), [providerID]);
  assert.deepEqual(ids(renderOpenClawConfig(modelRuntime({ thinking: "high" }))), [providerID]);
  for (const provider of compatibleProviders) {
    assert.deepEqual(ids(renderOpenClawConfig(modelRuntime(provider), config)), []);
  }
  const manifest = JSON.parse(readFileSync(new URL("../../tools/muad-runtime-guard/openclaw.plugin.json", import.meta.url), "utf8"));
  assert.equal(manifest.configSchema.properties.openaiThinkingProviderIds.type, "array");
});

// Run against the shipped serializer without making external requests:
// docker run --rm --network none --read-only --tmpfs /tmp \
//   -e MUAD_OPENCLAW_ROOT=/app -v "$PWD:/workspace:ro" --entrypoint node \
//   ghcr.io/openclaw/openclaw:2026.7.1 --test /workspace/bin/test/openai-thinking-render.test.mjs
test("pinned OpenClaw serializes disabled GPT reasoning with function tools", {
  skip: !process.env.MUAD_OPENCLAW_ROOT && "requires the pinned OpenClaw runtime",
}, async (t) => {
  const sdk = await loadPinnedRuntime(process.env.MUAD_OPENCLAW_ROOT);
  for (const thinking of [undefined, "off", "high"]) {
    await t.test(`GPT thinking=${thinking}`, async () => {
      const payload = await captureAgentPayload(modelRuntime({ thinking }), sdk);
      assert.equal(payload.reasoning_effort, thinking === "high" ? "high" : "none");
      assert.equal(payload.tools[0].function.name, "read");
    });
  }
  for (const provider of compatibleProviders.slice(0, 4)) {
    await t.test(`${provider.provider} ${provider.baseUrl}`, async () => {
      const payload = await captureAgentPayload(modelRuntime(provider), sdk);
      assert.equal(Object.hasOwn(payload, "reasoning_effort"), false);
      assert.equal(payload.tools[0].function.name, "read");
    });
  }
});

async function loadPinnedRuntime(root) {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(pkg.version, PINNED_OPENCLAW_VERSION);
  const agent = await import(pathToFileURL(join(root, "dist/plugin-sdk/agent-core.js")).href);
  const llm = await import(pathToFileURL(join(root, "dist/plugin-sdk/llm.js")).href);
  return { Agent: agent.Agent, streamSimple: llm.streamSimple };
}

async function captureAgentPayload(runtime, { Agent, streamSimple }) {
  const config = renderOpenClawConfig(runtime);
  const provider = config.models.providers[providerID];
  const model = {
    provider: providerID, api: provider.api, baseUrl: provider.baseUrl,
    reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...provider.models[0],
  };
  let payload;
  const agent = new Agent({
    initialState: {
      model,
      thinkingLevel: config.agents.list[1].thinkingDefault,
      tools: [{
        name: "read", description: "Read a test file", parameters: { type: "object", properties: {} },
        execute: async () => ({ content: [{ type: "text", text: "test" }], details: {} }),
      }],
    },
    streamFn: (selected, context, options) => streamSimple(selected, context, {
      ...options,
      apiKey: "test-api-key",
      onPayload: (value) => {
        payload = structuredClone(value);
        throw new Error("stop before network request");
      },
    }),
  });
  await agent.prompt("Read the test file.");
  assert.ok(payload, "the actual provider serializer must produce a request payload");
  return payload;
}
