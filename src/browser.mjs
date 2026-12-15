// 可萌中转站（api456.me）浏览器登录：独立临时 profile，用户登录后从页面上下文
// 调 /api/user/auth/refresh 拿 session bundle，并提取 Cookie 供后续自动续期。
// 站点 auth store 不持久化到 localStorage，登录态靠 Cookie + X-Auth-Session。
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync } from "node:fs"
import { rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"

const browsers = new Set()
process.once("exit", () => {
  for (const browser of browsers) browser.kill("SIGKILL")
})

export function profileRoot(env = process.env, platform = process.platform) {
  if (env.KEMENG_PROFILE) return env.KEMENG_PROFILE
  if (platform === "win32") return join(env.LOCALAPPDATA || env.APPDATA || tmpdir(), "magpie", "kemeng-browser")
  return join(env.XDG_CONFIG_HOME || join(env.HOME || tmpdir(), ".config"), "magpie", "kemeng-browser")
}

export function findBrowser(env = process.env, platform = process.platform) {
  if (env.KEMENG_BROWSER && existsSync(env.KEMENG_BROWSER)) return env.KEMENG_BROWSER
  const home = env.HOME || ""
  const candidates = platform === "win32"
    ? [
        join(env.PROGRAMFILES || "", "Google/Chrome/Application/chrome.exe"),
        join(env["PROGRAMFILES(X86)"] || "", "Google/Chrome/Application/chrome.exe"),
        join(env.LOCALAPPDATA || "", "Google/Chrome/Application/chrome.exe"),
        join(env.PROGRAMFILES || "", "Microsoft/Edge/Application/msedge.exe"),
        join(env["PROGRAMFILES(X86)"] || "", "Microsoft/Edge/Application/msedge.exe"),
      ]
    : platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          join(home, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        ]
      : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"]
  return candidates.find(path => path && existsSync(path)) ?? ""
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port
      server.close(() => resolvePort(port))
    })
  })
}

async function pageTarget(port, origin) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) })
    if (!response.ok) return undefined
    return (await response.json()).find(target => target.type === "page" && target.webSocketDebuggerUrl && new URL(target.url).origin === origin)
  } catch {
    return undefined
  }
}

function cdp(webSocketUrl, method, params = {}, timeoutMs = 8000) {
  return new Promise((resolveValue, reject) => {
    const socket = new WebSocket(webSocketUrl)
    const timer = setTimeout(() => {
      socket.close()
      reject(new Error(`CDP ${method} 超时`))
    }, timeoutMs)
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method, params }))
    socket.onerror = () => {
      clearTimeout(timer)
      reject(new Error("无法连接可萌浏览器会话"))
    }
    socket.onmessage = event => {
      let message
      try { message = JSON.parse(String(event.data)) } catch { return }
      if (message.id !== 1) return
      clearTimeout(timer)
      socket.close()
      if (message.error) return reject(new Error(message.error.message || `CDP ${method} 失败`))
      if (message.result?.exceptionDetails) {
        return reject(new Error(message.result.exceptionDetails.exception?.description || `CDP ${method} 异常`))
      }
      resolveValue(message.result?.result?.value ?? message.result)
    }
  })
}

const SESSION_EXPRESSION = `(async () => {
  try {
    const sid = localStorage.getItem('session') || localStorage.getItem('new-api:auth-session') || '';
    const response = await fetch('/api/user/auth/refresh', {
      method: 'POST', credentials: 'include',
      headers: { 'accept': 'application/json', 'content-type': 'application/json', 'X-Auth-Session': sid },
    });
    if (!response.ok) return null;
    const json = await response.json();
    if (!json.success || !json.data || !json.data.access_token) return null;
    return {
      access_token: json.data.access_token,
      access_expires_at: json.data.access_expires_at,
      session: json.data.session ? { sid: json.data.session.sid || sid } : { sid },
      user: json.data.user,
    };
  } catch (error) { return null; }
})()`

export async function openBrowserSession(url, { signal, root = profileRoot(), timeoutMs = 5 * 60 * 1000, headless = false } = {}) {
  signal?.throwIfAborted()
  const browserPath = findBrowser()
  if (!browserPath) throw new Error("未找到 Chrome 或 Edge。请设置 KEMENG_BROWSER，或使用网页令牌登录")

  const port = await freePort()
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const absoluteRoot = resolve(root)
  const directory = mkdtempSync(join(absoluteRoot, "login-"))
  if (dirname(directory) !== absoluteRoot || !directory.startsWith(absoluteRoot + sep)) {
    throw new Error("临时浏览器目录不在设置的目录内")
  }

  const child = spawn(browserPath, [
    `--user-data-dir=${directory}`,
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-background-mode",
    ...(headless ? ["--headless=new", "--disable-gpu"] : []),
    "--new-window",
    url,
  ], { stdio: "ignore", windowsHide: false })
  browsers.add(child)
  let exited = false
  let spawnError
  child.once("error", error => { spawnError = error.message; exited = true })
  child.once("exit", () => { exited = true })

  let closing
  const close = () => {
    if (closing) return closing
    closing = (async () => {
      browsers.delete(child)
      signal?.removeEventListener("abort", abort)
      if (!exited && child.pid && process.platform === "win32") {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
      }
      if (!exited) child.kill("SIGTERM")
      await new Promise(resolveDone => {
        if (exited) return resolveDone()
        const timeout = setTimeout(resolveDone, 2000)
        child.once("exit", () => { clearTimeout(timeout); resolveDone() })
      })
      if (!exited) child.kill("SIGKILL")
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    })()
    return closing
  }
  const abort = () => { void close() }
  signal?.addEventListener("abort", abort, { once: true })
  if (signal?.aborted) abort()

  return {
    close,
    async session(callbackSignal = signal) {
      const origin = new URL(url).origin
      const expires = Date.now() + timeoutMs
      while (!exited && Date.now() < expires) {
        callbackSignal?.throwIfAborted()
        if (spawnError) throw new Error(`浏览器无法启动：${spawnError}`)
        try {
          const target = await pageTarget(port, origin)
          if (target) {
            const webSocket = target.webSocketDebuggerUrl
            let cookies = []
            try {
              const result = await cdp(webSocket, "Network.getCookies", { urls: [origin] })
              cookies = result?.cookies ?? []
            } catch {}
            const bundle = await cdp(webSocket, "Runtime.evaluate", {
              expression: SESSION_EXPRESSION,
              returnByValue: true,
              awaitPromise: true,
            })
            if (bundle?.access_token) {
              const cookie = cookies.map(item => `${item.name}=${item.value}`).join("; ")
              return {
                access_token: String(bundle.access_token),
                refresh_token: "",
                expires_at: Number(bundle.access_expires_at) > 0 ? Number(bundle.access_expires_at) * 1000 : 0,
                session: { sid: String(bundle.session?.sid ?? ""), cookie },
                user: bundle.user,
              }
            }
          }
        } catch (error) {
          if (error?.name === "AbortError") throw error
        }
        await new Promise(resolveDelay => setTimeout(resolveDelay, 1000))
      }
      return null
    },
  }
}
