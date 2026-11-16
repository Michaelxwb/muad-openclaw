import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { renderOpenClawConfig } from "../openclaw-config-renderer.mjs";
import { PINNED_OPENCLAW_VERSION } from "../runtime-image-self-check.mjs";
import { registerOpenAIThinkingCompat } from "../../tools/muad-runtime-guard/src/openai-thinking-compat.mjs";

const providerID = "user-alice-custom";
const fixture = readFileSync(new URL("./fixtures/runtime-v1.json", import.meta.url), "utf8");
const compatibleProviders = [
  { baseUrl: "https://api.deepseek.com", model: "deepseek-chat" },
  { baseUrl: "https://api.deepseek.com/v1", model: "deepseek-reasoner" },
  { baseUrl: "https://api.minimax.io/v1", model: "MiniMax-M2.5" },
  { baseUrl: "https://api.minimaxi.com/v1", model: "MiniMax-M2.5" },
  { baseUrl: "https://proxy.example/v1", model: "gpt-6-luna" },
  { baseUrl: "http://127.0.0.1:8000/v1", model: "Qwen3" },
];

// The embedded gateway chooses a different transport from SDK streamSimple.
// Exercise its stream selection, provider lookup, extra-param wrappers and real
// Agent together. Payload capture aborts before any request; run with --network none.
test("pinned gateway transport preserves GPT off with tools and compatible providers", {
  skip: !process.env.MUAD_OPENCLAW_ROOT && "requires the pinned OpenClaw runtime",
}, async (t) => {
  const sdk = await loadGatewayRuntime(process.env.MUAD_OPENCLAW_ROOT);
  await t.test("provider switches reload registrations through the native hot reload plan", () => {
    const previous = modelConfig(compatibleProviders[0]);
    const current = modelConfig({});
    for (const [before, after] of [[previous, current], [current, previous]]) {
      const plan = sdk.buildGatewayReloadPlan(sdk.diffConfigPaths(before, after));
      assert.equal(plan.reloadPlugins, true);
      assert.equal(plan.restartGateway, false);
    }
    const thinkingOnly = sdk.buildGatewayReloadPlan(sdk.diffConfigPaths(current, modelConfig({ thinking: "high" })));
    assert.equal(thinkingOnly.reloadPlugins, false);
    assert.equal(thinkingOnly.restartGateway, false);
  });
  await t.test("regression: the previous mapping alone still sends high in the gateway", async () => {
    const payload = await captureGatewayPayload(sdk, {}, { installCompat: false });
    assert.equal(payload.reasoning_effort, "high");
    assert.equal(payload.tools[0].function.name, "read");
  });
  for (const thinking of [undefined, "off", "low", "medium", "high"]) {
    await t.test(`GPT configured thinking=${thinking}`, async () => {
      const payload = await captureGatewayPayload(sdk, { thinking });
      assert.equal(payload.reasoning_effort, thinking && thinking !== "off" ? thinking : "none");
      assert.equal(payload.tools[0].function.name, "read");
    });
  }
  for (const [thinking, sessionThinking] of [["off", "high"], ["high", "off"]]) {
    await t.test(`session thinking ${sessionThinking} overrides configured ${thinking}`, async () => {
      const payload = await captureGatewayPayload(sdk, { thinking }, { sessionThinking });
      assert.equal(payload.reasoning_effort, sessionThinking === "off" ? "none" : sessionThinking);
    });
  }
  for (const provider of compatibleProviders) {
    for (const thinking of ["off", "high"]) {
      await t.test(`${provider.baseUrl} thinking=${thinking} is unchanged`, async () => {
        const previous = await captureGatewayPayload(sdk, { ...provider, thinking }, { installCompat: false });
        const current = await captureGatewayPayload(sdk, { ...provider, thinking });
        assert.deepEqual(current, previous);
        assert.equal(current.tools[0].function.name, "read");
      });
    }
  }
});

function modelConfig(overrides) {
  const runtime = JSON.parse(fixture);
  Object.assign(runtime.providers[1], {
    id: providerID, provider: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-6-luna",
    ...overrides,
  });
  runtime.agents[1].model = `${providerID}/${runtime.providers[1].model}`;
  const rendered = renderOpenClawConfig(runtime);
  // All transport inputs come from the renderer; unrelated runtime services are
  // disabled for this isolated, offline provider test.
  return {
    models: rendered.models, agents: rendered.agents,
    plugins: { enabled: false, entries: { "muad-runtime-guard": rendered.plugins.entries["muad-runtime-guard"] } },
  };
}

async function captureGatewayPayload(sdk, overrides, { installCompat = true, sessionThinking } = {}) {
  const config = modelConfig(overrides);
  const provider = config.models.providers[providerID];
  const model = {
    provider: providerID, api: provider.api, baseUrl: provider.baseUrl,
    reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...provider.models[0],
  };
  const registry = sdk.createEmptyPluginRegistry();
  if (installCompat) registerOpenAIThinkingCompat({ config, registerProvider: (p) => {
    registry.providers.push({ pluginId: "muad-runtime-guard", provider: p });
  } });
  sdk.setActivePluginRegistry(registry);
  const thinking = sessionThinking ?? config.agents.list[1].thinkingDefault;
  const capture = createAgentCapture(sdk, model, thinking);
  sdk.applyExtraParamsToAgent(capture.agent, config, providerID, model.id, undefined, thinking, "alice", undefined, model);
  await capture.agent.prompt("Read the test file.");
  const payload = capture.payload();
  assert.ok(payload, "the gateway transport must produce a payload before aborting");
  return payload;
}

function createAgentCapture(sdk, model, thinking) {
  let payload;
  const native = sdk.resolveEmbeddedAgentStreamFn({ model, resolvedApiKey: "test-key" });
  const agent = new sdk.Agent({
    initialState: {
      model, thinkingLevel: thinking,
      tools: [{
        name: "read", description: "Read a test file", parameters: { type: "object", properties: {} },
        execute: async () => ({ content: [{ type: "text", text: "test" }], details: {} }),
      }],
    },
    streamFn: (selected, context, options) => native(selected, context, {
      ...options,
      onPayload: async (value, payloadModel) => {
        const replacement = await options?.onPayload?.(value, payloadModel);
        payload = structuredClone(replacement ?? value);
        throw new Error("stop before network request");
      },
    }),
  });
  return { agent, payload: () => payload };
}

async function loadGatewayRuntime(root) {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(pkg.version, PINNED_OPENCLAW_VERSION);
  const core = await import(pathToFileURL(join(root, "dist/plugin-sdk/agent-core.js")).href);
  return {
    Agent: core.Agent,
    resolveEmbeddedAgentStreamFn: await bundledExport(root, "attempt.model-diagnostic-events-", "resolveEmbeddedAgentStreamFn"),
    applyExtraParamsToAgent: await bundledExport(root, "extra-params-", "applyExtraParamsToAgent"),
    createEmptyPluginRegistry: await bundledExport(root, "runtime-", "createEmptyPluginRegistry"),
    setActivePluginRegistry: await bundledExport(root, "runtime-", "setActivePluginRegistry"),
    diffConfigPaths: await bundledExport(root, "config-reload-plan-", "diffConfigPaths"),
    buildGatewayReloadPlan: await bundledExport(root, "config-reload-plan-", "buildGatewayReloadPlan"),
  };
}

async function bundledExport(root, prefix, name) {
  for (const file of readdirSync(join(root, "dist"))) {
    if (!file.startsWith(prefix) || !file.endsWith(".js")) continue;
    const path = join(root, "dist", file);
    const exported = readFileSync(path, "utf8").match(new RegExp(`\\b${name} as (\\w+)\\b`));
    if (exported) return (await import(pathToFileURL(path).href))[exported[1]];
  }
  throw new Error(`Pinned runtime is missing ${name}`);
}
