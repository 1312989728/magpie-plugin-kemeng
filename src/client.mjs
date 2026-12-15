// 可萌中转站（api456.me）面板 / 网关客户端。
// 站点是 New API 深度定制版（v1.0.0-rc.45-api456.1）：
//   - 面板 /api/* 用 session access_token（Authorization: Bearer）
//   - 网关 /v1/* 用 API Token（sk-...）
//   - 签到 POST /api/user/checkin；续期 POST /api/user/auth/refresh（Cookie + X-Auth-Session）
// 响应统一为 {success, message, data}。

export const SITE = "https://api456.me"
export const PANEL = `${SITE}/api`
export const GATEWAY = `${SITE}/v1`
export const QUOTA_PER_UNIT = 500000 // 站点：quota_per_unit，1 硬币 = 500000 quota

export class KemengError extends Error {
  constructor(message, status, code) {
    super(message)
    this.name = "KemengError"
    this.status = status
    this.code = code
  }
}

export const keyOf = auth => auth?.key ?? auth?.access ?? ""

function errorOf(data, status) {
  const message = data?.message ?? data?.error?.message ?? data?.error ?? `HTTP ${status}`
  const code = data?.code ?? data?.error?.code ?? ""
  return new KemengError(String(message), status, String(code))
}

async function json(url, { token, method = "GET", body, cookie, sid, userAgent, signal, timeout = 20000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  if (signal) signal.addEventListener("abort", () => controller.abort(), { once: true })
  try {
    const response = await fetch(url, {
      method,
      headers: {
        accept: "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(cookie ? { cookie } : {}),
        ...(sid ? { "X-Auth-Session": sid } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(userAgent ? { "user-agent": userAgent } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
      redirect: "error",
    })
    let data
    try { data = await response.json() } catch { throw new KemengError(`可萌返回非 JSON 响应（HTTP ${response.status}）`, response.status) }
    if (!response.ok || data.success === false) throw errorOf(data, response.status)
    return data.data ?? data
  } finally {
    clearTimeout(timer)
  }
}

const api = (path, opts) => json(`${PANEL}${path}`, opts)

// GET /api/user/self —— 需要 session access_token
export async function profile(token, opts = {}) {
  return api("/user/self", { token, ...opts })
}

// GET /api/pricing —— 匿名可读的模型定价清单
export async function pricing(opts = {}) {
  const data = await api("/pricing", opts)
  const models = data?.models ?? (Array.isArray(data) ? data : [])
  return models.map(m => (typeof m === "string" ? { id: m } : m))
}

// GET /v1/models —— 网关模型列表，需要 API Token（sk-...）
export async function listModels(key, { baseUrl, ...opts } = {}) {
  const url = `${String(baseUrl ?? GATEWAY).replace(/\/+$/, "")}/models`
  const data = await json(url, { token: key, ...opts })
  const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : Array.isArray(data) ? data : []
  return list
    .map(m => (typeof m === "string" ? { id: m } : m))
    .filter(m => m && typeof m.id === "string" && m.id.trim())
    .map(m => ({ ...m, id: m.id.trim() }))
}

// GET /api/token/ —— 账号下的 API Token 列表
export async function listTokens(token, opts = {}) {
  const data = await api("/token/", { token, ...opts })
  if (Array.isArray(data)) return data
  if (Array.isArray(data?.items)) return data.items
  if (Array.isArray(data?.tokens)) return data.tokens
  if (Array.isArray(data?.data)) return data.data
  return []
}

// POST /api/token/ —— 新建 API Token
export async function createToken(token, name, opts = {}) {
  return api("/token/", { token, method: "POST", body: { name }, ...opts })
}

// POST /api/user/checkin —— 每日签到
export async function checkin(token, opts = {}) {
  const data = await api("/user/checkin", { token, method: "POST", ...opts })
  let credit
  if (data && typeof data === "object") {
    const raw = Number(data.quota ?? data.reward ?? data.amount ?? data.credit)
    if (Number.isFinite(raw) && raw > 0) credit = raw / QUOTA_PER_UNIT
    if (credit === undefined && typeof data.message === "string") {
      const match = /([0-9]+(?:\.[0-9]+)?)\s*(?:硬币|coin|额度)/i.exec(data.message)
      if (match) credit = Number(match[1])
    }
  }
  return { credit, raw: data }
}

// POST /api/user/auth/refresh —— 用 Cookie + X-Auth-Session 续期
export async function refreshSession(sid, cookie, opts = {}) {
  const data = await api("/user/auth/refresh", { method: "POST", sid, cookie, ...opts })
  if (!data?.access_token) throw new KemengError("续期响应缺少 access_token", 200)
  return {
    access_token: String(data.access_token),
    expires_at: Number(data.access_expires_at) > 0 ? Number(data.access_expires_at) * 1000 : 0,
    session: { sid: String(data.session?.sid ?? sid), cookie },
    user: data.user,
  }
}

// 把签到异常映射到 magpie 的 outcome
export function checkinError(error) {
  const text = String(error?.message ?? "")
  const status = Number(error?.status ?? 0)
  if (/已签|已经签|重复|already|claimed|today/i.test(text)) return { outcome: "done", message: "今日已签到" }
  if (/未启用|关闭|not enabled|disabled/i.test(text)) return { outcome: "inactive", message: "签到功能未启用" }
  if (status === 401 || /unauthor|token|令牌|过期|legacy|retired|session|登录/i.test(text)) {
    return { outcome: "failed", message: "网页会话已过期，请重新登录可萌" }
  }
  return { outcome: "failed", message: text }
}
