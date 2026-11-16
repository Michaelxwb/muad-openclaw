// The managed Chat Completions transport defaults missing reasoning to high.
// Its provider wrapper receives the effective thinking level, including session
// overrides, so enforce off here instead of remapping enabled reasoning levels.
export function registerOpenAIThinkingCompat(api) {
  for (const [id, provider] of Object.entries(api.config?.models?.providers ?? {})) {
    if (!provider.models?.some((model) => isMappedOpenAIModel({ ...provider, ...model }))) continue;
    api.registerProvider({
      id,
      label: "Muad OpenAI thinking compatibility",
      auth: [],
      wrapStreamFn: createOpenAIThinkingOffStream,
      wrapSimpleCompletionStreamFn: createOpenAIThinkingOffStream,
    });
  }
}

export function createOpenAIThinkingOffStream({ streamFn, thinkingLevel, model }) {
  if (thinkingLevel !== "off" || !isMappedOpenAIModel(model)) return undefined;
  if (typeof streamFn !== "function") throw new Error("OpenAI thinking compatibility requires a stream function");
  return (selected, context, options) => {
    if (!isMappedOpenAIModel(selected)) return streamFn(selected, context, options);
    return streamFn(selected, context, {
      ...options,
      reasoning: "none",
      reasoningEffort: "none",
      onPayload: async (payload, payloadModel) => {
        setDisabledReasoning(payload);
        const replacement = await options?.onPayload?.(payload, payloadModel);
        if (replacement === undefined) return undefined;
        setDisabledReasoning(replacement);
        return replacement;
      },
    });
  };
}

function isMappedOpenAIModel(model) {
  if (model?.api !== "openai-completions" || model.thinkingLevelMap?.off !== "none") return false;
  if (typeof model.baseUrl !== "string" || !URL.canParse(model.baseUrl)) return false;
  return new URL(model.baseUrl).origin === "https://api.openai.com";
}

function setDisabledReasoning(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("OpenAI thinking compatibility requires an object payload");
  }
  payload.reasoning_effort = "none";
}
