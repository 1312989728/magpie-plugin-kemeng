// 可萌中转站的模型条目。登录前用占位清单，填了 Key 后由 provider.models()
// 从 /v1/models 拉真实清单覆盖。

export const DEFAULT_MODELS = [
  "claude-opus-5.5",
  "claude-sonnet-5.5",
  "gpt-5.4",
  "gpt-5.3-codex",
  "gemini-3.1-pro",
  "gemini-3-flash",
  "deepseek-v4-pro",
  "deepseek-v4.1-flash",
  "glm-5.3",
  "kimi-k3",
  "qwen/qwen3.5-122b-a10b",
]

export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"]

// 非对话模型与测试条目不放进供应商列表。
export function isChatModel(id) {
  if (!id || typeof id !== "string") return false
  if (/测试|test|抗截断/i.test(id)) return false
  return !/(embedding|embed-|^text-embedding|tts|whisper|transcrib|moderation|rerank|dall-e|image-|gpt-image|sora|video)/i.test(id)
}

function pretty(id) {
  return id
    .replace(/^.*\//, "")
    .replace(/[-_]/g, " ")
    .replace(/\b(\w)/g, ch => ch.toUpperCase())
    .replace(/\bGpt\b/g, "GPT")
    .replace(/\bGlm\b/g, "GLM")
    .replace(/\bKimi\b/g, "Kimi")
}

export function modelEntry(value, baseUrl) {
  const id = String(value.id)
  const claude = /claude/i.test(id)
  const reasoning = value.reasoning !== false
  const declared = Array.isArray(value.reasoning_levels) ? value.reasoning_levels : Array.isArray(value.supported_reasoning_levels) ? value.supported_reasoning_levels : []
  const levels = declared.map(level => (typeof level === "string" ? level : level?.effort)).filter(level => EFFORT_LEVELS.includes(level))
  const efforts = levels.length ? [...new Set(levels)] : EFFORT_LEVELS
  const context = Number(value.context_length ?? value.context ?? (claude ? 200000 : 128000))
  const output = Number(value.max_output_tokens ?? (claude ? 64000 : 32768))
  const name = typeof value.display_name === "string" && value.display_name.trim() ? value.display_name.trim() : pretty(id)
  return {
    id,
    name,
    api: { id, url: baseUrl, npm: "@ai-sdk/openai" },
    limit: {
      context: Number.isFinite(context) && context > 0 ? context : 128000,
      output: Number.isFinite(output) && output > 0 ? output : 32768,
    },
    reasoning,
    tool_call: value.tool_call !== false,
    modalities: { input: ["text"], output: ["text"] },
    capabilities: {
      reasoning,
      temperature: !reasoning,
      attachment: false,
      toolcall: value.tool_call !== false,
      input: { text: true },
      output: { text: true },
    },
    variants: reasoning ? Object.fromEntries(efforts.map(effort => [effort, { reasoningEffort: effort }])) : {},
  }
}
