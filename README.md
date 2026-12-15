# magpie-plugin-kemeng（可萌中转站）

可萌中转站（<https://api456.me/>）的 magpie 供应商插件：作为 OpenAI 兼容供应商使用，并在登录态有效时**自动每日签到**。

## 功能

- 网关走可萌的 OpenAI 兼容端点 `https://api456.me/v1`，配置自动写入 `config.provider.kemeng`。
- 三种登录方式：
  1. **浏览器登录（推荐，可自动签到）**：打开独立临时 Chrome/Edge 窗口，用户完成登录与人机验证后，插件从页面会话提取 `access_token` 并保存 Cookie + `sid` 用于续期。
  2. **网页令牌（可自动签到）**：手动粘贴网页 `access_token`，插件自动复用或创建 API Token。
  3. **API Key（不签到）**：直接填 `sk-` 密钥，仅用于网关调用，不能签到。
- 登录后从 `/v1/models` 动态拉取模型清单并过滤非对话模型。
- 每日签到：`POST /api/user/checkin`，登录态失效时自动用 Cookie + `sid` 调 `/api/user/auth/refresh` 续期；失败时给出明确 outcome（`claimed` / `done` / `inactive` / `ineligible` / `failed`）。
- 余额展示：从 `/api/user/self` 读取额度（1 硬币 = 500000 quota）。

## 安装

在 magpie 的插件市场搜索「可萌中转站」安装，或把本仓库放到 magpie 的插件目录后重启。

## 登录与自动签到

### 浏览器登录（推荐）

选「可萌 浏览器登录（可自动签到，推荐）」，会弹出一个独立的浏览器窗口。登录可萌（包括 Turnstile 人机验证）后窗口会自动关闭，magpie 即完成登录。

- 站点把会话放在 Cookie + 内存 store，插件通过页面上下文调用 `/api/user/auth/refresh` 拿到 `access_token`，同时保存 Cookie 与 `sid`，因此可以在 token 过期前自动续期。
- 找不到浏览器时可设置环境变量 `KEMENG_BROWSER` 指向 Chrome/Edge 可执行文件；临时 profile 目录可用 `KEMENG_PROFILE` 指定。

### 网页令牌（可自动签到）

选「可萌 网页令牌」，`access_token` 可以这样拿：

1. 浏览器登录可萌后按 F12 → Application → Local Storage，查看 `session` 或相关键；
2. 或在 Network 里找到 `POST /api/user/auth/refresh`，从响应的 `data.access_token` 复制；
3. 也可以粘贴包含 `access_token`、`session.sid`、`expires_at` 的完整 JSON（浏览器登录结果即可）。

API Key 留空时，插件会用网页令牌自动复用一个有效密钥，或新建一个 `magpie-kemeng-*` 密钥。

> 注意：站点已废弃 Legacy access token 用于面板调用；这里用的是浏览器会话 token（`/api/user/auth/refresh` 返回的那一种）。网关调用仍用标准 `sk-` API Token。

### 只填 API Key

选「可萌 API Key」，直接填 `sk-` 密钥。这种方式**不能自动签到**，因为签到需要网页会话。

## 签到机制

magpie 在会话内会调用插件的 `auth.checkin`：

- 有网页会话（`panelToken`）才尝试签到；仅 API Key 登录会返回 `ineligible`。
- 同一账号同一轮只执行一次签到（内存去重），避免并发重复请求。
- 站点提示「已签到 / 今日已签」映射为 `done`；「签到功能未启用」映射为 `inactive`；401 / token 过期映射为 `failed` 并提示重新登录。
- 额度过期前 5 分钟（`refreshLead: 300000`）自动续期。

## 本地校验

```bash
npm run smoke
```

## 说明

- 本项目为第三方非官方插件，与 api456.me 官方无关。
- 登录凭据仅保存在 magpie 的本地认证存储中；浏览器登录使用独立临时 profile，结束后即删除。
