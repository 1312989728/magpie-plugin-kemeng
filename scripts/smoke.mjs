import assert from "node:assert/strict"
import { KemengPlugin } from "../src/index.mjs"

const plugin = await KemengPlugin({}, {})
assert.equal(plugin.provider.id, "kemeng", "provider id 必须是 kemeng")
assert.equal(typeof plugin.provider.models, "function")
assert.equal(plugin.auth.provider, "kemeng")
assert.equal(typeof plugin.auth.checkin, "function", "缺少自动签到")
assert.equal(typeof plugin.auth.usage, "function", "缺少余额展示")
assert.equal(typeof plugin.auth.refresh, "function", "缺少续期")
assert.equal(plugin.auth.refreshLead, 300000)
assert.equal(plugin.auth.methods.length, 3, "应有浏览器 + 网页令牌 + API Key 三种方式")
assert.equal(plugin.auth.methods[0].type, "oauth")
assert.match(plugin.auth.methods[0].label, /浏览器登录/)

const config = {}
await plugin.config(config)
const provider = config.provider.kemeng
assert.ok(provider, "config.provider.kemeng 未写入")
assert.equal(provider.api, "https://api456.me/v1")
assert.equal(provider.npm, "@ai-sdk/openai")
assert.deepEqual(Object.keys(provider.models).sort(), [
  "claude-opus-5.5", "claude-sonnet-5.5", "gpt-5.4", "gpt-5.3-codex",
  "gemini-3.1-pro", "gemini-3-flash", "deepseek-v4-pro", "deepseek-v4.1-flash",
  "glm-5.3", "kimi-k3", "qwen/qwen3.5-122b-a10b",
].sort())
for (const [id, model] of Object.entries(provider.models)) {
  assert.equal(model.reasoning, true, `${id} 应声明 reasoning`)
  assert.ok(Object.keys(model.variants).length >= 5, `${id} 应有 5 档思考等级`)
  assert.equal(model.api.npm, "@ai-sdk/openai")
}

// 未填 Key：models 回落到占位清单。
const fallback = await plugin.provider.models(provider, {})
assert.equal(Object.keys(fallback).length, 11)

const realFetch = globalThis.fetch
let createdKey = false
let forcedCheckin = null
globalThis.fetch = async (url, init = {}) => {
  const u = String(url)
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
  const method = String(init.method ?? "GET")

  if (u === "https://api456.me/api/user/self") {
    assert.equal(init.headers.authorization, "Bearer jwt-access")
    return json({ success: true, data: { id: 7, email: "u@example.com", quota: 5000000, used_quota: 500000 } })
  }
  if (u === "https://api456.me/api/token/" && method === "GET") {
    assert.equal(init.headers.authorization, "Bearer jwt-access")
    return json({ success: true, data: createdKey ? [{ id: 9, key: "sk-live-key", status: "active" }] : [] })
  }
  if (u === "https://api456.me/api/token/" && method === "POST") {
    assert.equal(init.headers.authorization, "Bearer jwt-access")
    assert.match(JSON.parse(String(init.body)).name, /^magpie-kemeng-/)
    createdKey = true
    return json({ success: true, data: { id: 9, key: "sk-live-key", status: "active" } })
  }
  if (u === "https://api456.me/v1/models") {
    assert.match(init.headers.authorization, /^Bearer sk-(test|live-key)$/)
    return json({
      object: "list",
      data: [
        { id: "claude-opus-5.5" },
        { id: "deepseek-v4-pro" },
        { id: "text-embedding-3-large" },
        { id: "3super测试" },
      ],
    })
  }
  if (u === "https://api456.me/api/user/checkin" && method === "POST") {
    assert.equal(init.headers.authorization, "Bearer jwt-access")
    if (forcedCheckin) return json(forcedCheckin.body, forcedCheckin.status ?? 200)
    return json({ success: true, data: { quota: 100000, message: "签到成功！获得 0.2 硬币" } })
  }
  if (u === "https://api456.me/api/user/auth/refresh" && method === "POST") {
    assert.equal(init.headers["X-Auth-Session"], "sid-1")
    assert.equal(init.headers.cookie, "new_api_session=abc")
    return json({ success: true, data: {
      access_token: "jwt-renewed", access_expires_at: Math.floor(Date.now() / 1000) + 3600,
      session: { sid: "sid-2" }, user: { id: 7, email: "u@example.com" },
    } })
  }
  throw new Error(`unexpected fetch: ${method} ${u}`)
}

try {
  // 动态模型列表过滤掉 embedding / 测试条目。
  const dynamic = await plugin.provider.models(provider, { auth: { key: "sk-test" } })
  assert.deepEqual(Object.keys(dynamic).sort(), ["claude-opus-5.5", "deepseek-v4-pro"])

  // 网页令牌登录：自动创建 API Key，并保留 panelToken/session 供签到与续期。
  const login = await plugin.auth.methods[1].authorize({
    accessToken: JSON.stringify({
      access_token: "jwt-access",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      session: { sid: "sid-1", cookie: "new_api_session=abc" },
    }),
    apiKey: "",
  })
  assert.equal(login.type, "success", login.error)
  assert.equal(login.key, "sk-live-key")
  assert.equal(login.panelToken, "jwt-access")
  assert.equal(login.refresh, "sid-1")
  assert.equal(login.metadata.email, "u@example.com")
  assert.equal(createdKey, true, "应自动创建 API Token")

  // 签到成功（credit = 100000 / 500000 = 0.2）。
  const getAuth = async () => login
  const claimed = await plugin.auth.checkin(getAuth)
  assert.equal(claimed.outcome, "claimed", claimed.message)
  assert.equal(claimed.credit, 0.2)

  // 余额展示。
  const stats = await plugin.auth.usage(getAuth)
  assert.equal(stats.plan, "可萌中转站")
  assert.equal(stats.balance, "10.00 硬币")
  assert.ok(stats.windows.some(window => window.name === "每日签到"))

  // 续期：返回新的 panelToken 与 sid，刷新字段保持真值。
  const renewed = await plugin.auth.refresh(login)
  assert.equal(renewed.panelToken, "jwt-renewed")
  assert.equal(renewed.refresh, "sid-2")
  assert.equal(renewed.metadata.session.sid, "sid-2")

  // 已签到映射为 done。
  forcedCheckin = { body: { success: false, message: "今天已经签到了" } }
  const done = await plugin.auth.checkin(async () => ({ ...login, refresh: "other-scope" }))
  assert.equal(done.outcome, "done", done.message)
  forcedCheckin = null

  // 仅 API Key 登录不能签到。
  const ineligible = await plugin.auth.checkin(async () => ({ key: "sk-live-key" }))
  assert.equal(ineligible.outcome, "ineligible")

  // 手动 API Key 登录。
  const manual = await plugin.auth.methods[2].authorize({ apiKey: "sk-test" })
  assert.equal(manual.type, "success", manual.error)
  assert.equal(manual.key, "sk-test")
} finally {
  globalThis.fetch = realFetch
}

// 空凭据必须报错，而不是发请求。
assert.equal((await plugin.auth.methods[1].authorize({ accessToken: "" })).type, "failed")
assert.equal((await plugin.auth.methods[2].authorize({ apiKey: "" })).type, "failed")

console.log("SMOKE OK")
console.log("provider:", plugin.provider.id, "| base:", provider.api)
console.log("default models:", Object.keys(provider.models).join(", "))
console.log("methods:", plugin.auth.methods.map(method => `${method.type}:${method.label}`).join(" | "))
console.log("checkin:", plugin.auth.checkin ? "enabled" : "disabled")
