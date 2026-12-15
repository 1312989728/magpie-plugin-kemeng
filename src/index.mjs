import { readFileSync } from "node:fs"
import {
  KemengError, SITE, GATEWAY, QUOTA_PER_UNIT, keyOf, profile, listModels,
  listTokens, createToken, checkin as apiCheckin, refreshSession, checkinError,
} from "./client.mjs"
import { DEFAULT_MODELS, isChatModel, modelEntry } from "./models.mjs"
import { openBrowserSession } from "./browser.mjs"

const PROVIDER = "kemeng"
const BASE = `${SITE}/v1`

// 可萌中转站（api456.me）→ magpie 供应商插件。
// New API 定制版：网关 /v1 OpenAI 兼容；面板 /api/* 用 session access_token；
// 签到 POST /api/user/checkin；浏览器登录后用 Cookie + X-Auth-Session 自动续期。
export const KemengPlugin = async (input = {}, options = {}) => {
  const baseUrl = String(options.baseUrl ?? BASE).replace(/\/+$/, "")
  const userAgent = options.userAgent
  const sessions = new Map()
  const refreshes = new Map()
  const signingIn = new Map()
  const claims = new Map()

  const scopeOf = auth => {
    const text = JSON.stringify([SITE, keyOf(auth), auth?.panelToken ?? ""])
    let hash = 0
    for (let index = 0; index < text.length; index++) hash = (hash * 31 + text.charCodeAt(index)) | 0
    return String(hash)
  }

  async function saveAuth(auth) {
    sessions.set(scopeOf(auth), auth)
    await input.client?.auth?.set({ path: { id: PROVIDER }, body: auth })
    return auth
  }

  async function refresh(auth, signal) {
    if (!auth.refresh) throw new Error("网页会话已过期，请重新登录可萌")
    const session = auth.metadata?.session ?? auth.session ?? {}
    if (!session.sid) throw new Error("缺少会话标识，请重新登录可萌")
    const current = sessions.get(scopeOf(auth))
    if (current && current.refresh !== auth.refresh && current.expires > Date.now()) return current
    if (refreshes.has(auth.refresh)) return refreshes.get(auth.refresh)
    const pending = refreshSession(session.sid, session.cookie ?? "", { signal }).then(bundle =>
      saveAuth({
        ...auth,
        panelToken: bundle.access_token,
        access: bundle.access_token,
        refresh: bundle.session.sid,
        expires: bundle.expires_at,
        metadata: { ...(auth.metadata ?? {}), session: bundle.session },
      }))
    refreshes.set(auth.refresh, pending)
    try { return await pending } finally { refreshes.delete(auth.refresh) }
  }

  async function withSession(auth, operation, signal) {
    const current = sessions.get(scopeOf(auth)) ?? auth
    try { return await operation(current.panelToken) }
    catch (error) {
      if (error?.status !== 401) throw error
      const renewed = await refresh(current, signal)
      return operation(renewed.panelToken)
    }
  }

  function parseSession(raw) {
    const text = String(raw ?? "").trim()
    if (!text) throw new Error("请填写网页 access_token")
    let value
    if (text.startsWith("{")) {
      try { value = JSON.parse(text) } catch { throw new Error("网页令牌 JSON 解析失败") }
    } else {
      value = { access_token: text }
    }
    const token = String(value.access_token ?? value.accessToken ?? value.token ?? "").trim()
    if (!token) throw new Error("缺少 access_token")
    const sess = value.session && typeof value.session === "object" ? value.session : {}
    const rawExpiry = Number(value.expires_at ?? value.access_expires_at ?? 0)
    const expires_at = rawExpiry > 0 ? (rawExpiry < 1e11 ? rawExpiry * 1000 : rawExpiry) : 0
    return {
      access_token: token,
      refresh_token: "",
      expires_at,
      session: {
        sid: String(sess.sid ?? value.sid ?? ""),
        cookie: String(sess.cookie ?? value.cookie ?? ""),
      },
      user: value.user,
    }
  }

  async function signIn(session, explicitKey = "", signal) {
    const me = await profile(session.access_token, { signal, userAgent })
    const guard = String(me.id ?? me.email ?? session.user?.id ?? "default")
    const previous = signingIn.get(guard) ?? Promise.resolve()
    const work = previous.catch(() => {}).then(async () => {
      let tokens = []
      try { tokens = await listTokens(session.access_token, { signal, userAgent }) } catch {}
      let record = null
      if (explicitKey) {
        record = tokens.find(item => item?.key === explicitKey) ?? null
      }
      if (!record) {
        record = tokens.find(item => (item?.status ?? "active") === "active" &&
          (!item?.expired_time || Number(item.expired_time) * 1000 > Date.now()) &&
          (!item?.remain_quota || Number(item.remain_quota) > 0)) ?? null
      }
      let key = explicitKey || String(record?.key ?? "").trim()
      if (!key) {
        record = await createToken(session.access_token, `magpie-kemeng-${Date.now().toString(36)}`, { signal, userAgent })
        key = String(record?.key ?? "").trim()
      }
      if (!key) throw new Error("已登录可萌，但没有取得或创建 API Token，请在网站『令牌管理』创建后重试")
      await listModels(key, { baseUrl, userAgent, signal })

      const sid = String(session.session?.sid ?? "")
      const result = {
        type: "success",
        key,
        access: session.access_token,
        // refresh 必须为真值，magpie 才会按 oauth 保存整份认证（含 panelToken/session）。
        refresh: sid || session.access_token,
        expires: session.expires_at || 0,
        panelToken: session.access_token,
        accountId: me.email ?? String(me.id ?? ""),
        session: session.session,
        metadata: {
          userId: me.id ?? session.user?.id ?? "",
          email: me.email ?? session.user?.email ?? "",
          keyId: record?.id ?? null,
          session: session.session,
          quota: me.quota,
        },
      }
      sessions.delete(scopeOf({ key }))
      await saveAuth(result)
      return result
    })
    signingIn.set(guard, work)
    try { return await work } finally { if (signingIn.get(guard) === work) signingIn.delete(guard) }
  }

  async function models(provider, { auth, signal, refresh: refreshCatalog } = {}) {
    const key = keyOf(auth)
    if (!key) return provider.models
    try {
      const list = await listModels(key, { baseUrl, userAgent, signal })
      const result = {}
      for (const model of list) {
        if (!isChatModel(model.id)) continue
        result[model.id] = modelEntry(model, baseUrl)
      }
      return Object.keys(result).length ? result : provider.models
    } catch {
      return provider.models
    }
  }

  async function usage(getAuth) {
    const auth = await getAuth()
    if (!keyOf(auth)) return { error: "账号未登录", windows: [] }
    const windows = []
    let balance
    if (auth.panelToken) {
      try {
        const me = await withSession(auth, token => profile(token))
        const quota = Number(me.quota ?? 0) / QUOTA_PER_UNIT
        const used = Number(me.used_quota ?? 0) / QUOTA_PER_UNIT
        balance = quota
        windows.push({ name: "账户余额", amount: quota, limit: quota + used, unit: "硬币" })
        windows.push({ name: "累计消费", aside: true, display: `${used.toFixed(2)} 硬币` })
      } catch (error) {
        windows.push({ name: "账户余额", aside: true, display: error.message })
      }
    }
    windows.push({
      name: "每日签到",
      aside: true,
      display: !auth.panelToken
        ? "需登录（浏览器或网页令牌）后自动签到"
        : "自动签到已启用",
    })
    return {
      plan: "可萌中转站",
      ...(balance === undefined ? {} : { balance: `${balance.toFixed(2)} 硬币` }),
      windows,
    }
  }

  async function checkin(getAuth) {
    const auth = await getAuth()
    if (!auth.panelToken) return { outcome: "ineligible", message: "请使用浏览器或网页令牌登录后签到" }
    const scope = scopeOf(auth)
    if (claims.has(scope)) return claims.get(scope)
    const operation = (async () => {
      try {
        const { credit } = await withSession(auth, token => apiCheckin(token, { userAgent }))
        return { outcome: "claimed", credit, message: `签到成功${credit === undefined ? "" : `，获得 ${credit} 硬币`}` }
      } catch (error) {
        return checkinError(error)
      }
    })()
    claims.set(scope, operation)
    try { return await operation } finally { claims.delete(scope) }
  }

  const defaults = Object.fromEntries(DEFAULT_MODELS.map(id => [id, modelEntry({ id }, baseUrl)]))

  return {
    async config(config) {
      config.provider ??= {}
      config.provider[PROVIDER] = {
        ...config.provider[PROVIDER],
        name: "可萌中转站",
        npm: "@ai-sdk/openai",
        api: baseUrl,
        models: defaults,
      }
    },
    auth: {
      provider: PROVIDER,
      icon: `data:image/jpeg;base64,${readFileSync(new URL("./icon.jpg", import.meta.url)).toString("base64")}`,
      refreshLead: 300000,
      async refresh(auth) { return auth.refresh ? refresh(auth) : {} },
      loader: undefined,
      usage,
      checkin,
      methods: [
        {
          type: "oauth",
          label: "可萌 浏览器登录（可自动签到，推荐）",
          async authorize(_values, { signal } = {}) {
            const browser = await openBrowserSession(`${SITE}/login`, { signal })
            return {
              url: "", method: "auto", opened: true,
              instructions: "请在独立的 Chrome / Edge 窗口登录可萌中转站（含人机验证），登录后自动完成。",
              async callback(_code, { signal: callbackSignal } = {}) {
                try {
                  const session = await browser.session(callbackSignal ?? signal)
                  if (!session) return { type: "failed", error: "未取得可萌登录会话" }
                  return await signIn(session, "", callbackSignal ?? signal)
                } catch (error) {
                  return { type: "failed", error: error.message }
                } finally {
                  await browser.close().catch(() => {})
                }
              },
            }
          },
        },
        {
          type: "api",
          label: "可萌 网页令牌（可自动签到）",
          prompts: [
            { type: "password", key: "accessToken", message: "网页 access_token（或含 session 的 JSON）", placeholder: "F12 → Application → Local Storage → session / 或 /api/user/auth/refresh 响应" },
            { type: "password", key: "apiKey", message: "API Key（留空则自动复用或创建）", placeholder: "sk-…（可留空）" },
          ],
          async authorize(values, { signal } = {}) {
            try {
              return await signIn(parseSession(values.accessToken), String(values.apiKey ?? "").trim(), signal)
            } catch (error) {
              return { type: "failed", error: error.message }
            }
          },
        },
        {
          type: "api",
          label: "可萌 API Key（不走签到）",
          prompts: [{ type: "password", key: "apiKey", message: "API Key", placeholder: "sk-…" }],
          async authorize(values, { signal } = {}) {
            try {
              const key = String(values.apiKey ?? "").trim()
              if (!key) throw new Error("请填写 API Key")
              await listModels(key, { baseUrl, userAgent, signal })
              return { type: "success", key, metadata: { models: "ok" } }
            } catch (error) {
              if (error instanceof KemengError && error.status === 401) return { type: "failed", error: "API Key 无效或已失效" }
              return { type: "failed", error: error.message }
            }
          },
        },
      ],
    },
    provider: { id: PROVIDER, models },
  }
}
