<div align="center">

# CF-Link-Proxy

### 带密码登录与分享链接的 Cloudflare 下载代理

</div>

## 这是什么

CF-Link-Proxy 是一个部署在 Cloudflare Pages 上的单文件代理下载工具。它把目标链接放在自己的路径中，通过 CF 网络中继请求；同时提供密码登录、可分享的临时链接以及二维码。

## 功能

| 功能 | 说明 |
|------|------|
| 密码登录 | 独立 `/login` 页面，登录态有效期 365 天 |
| 自动续期 | 登录态剩余有效期 ≤ 90 天时，自动从当前时刻续期 365 天 |
| 退出登录 | 右上角主题按钮旁提供退出入口 |
| 分享链接 | 生成 30 天有效的 10 字符短链接，附二维码与一键复制 |
| 中转页面 | 未登录用户打开分享链接时先显示“正在打开”动画，再跳转代理 |
| 角色区分 | 已登录用户可使用 GET / HEAD / POST；未登录分享链接仅 GET / HEAD |
| 页面兼容 | HTML 响应会注入 `<base>` 并重写标签属性中的链接，提升静态页面显示完整度 |
| 下载兼容 | 对需要时效签名的下载源，转发前自动换取临时链接 |
| 请求头治理 | 不向目标站转发 Cookie、Authorization 等敏感头 |
| 国内 CDN | 二维码库使用 BootCDN，带 SRI 完整性校验 |

## 部署

### 1. 准备代码

项目只需要一个函数文件：`functions/[[path]].js`。文件名中的 `[[path]]` 是 Cloudflare Pages 的 catch-all 路由语法，用于让一个文件处理所有路径；其中的名字 `path` 可以改，但双括号和所在目录不能改。

### 2. 配置密码（必须）

在 Cloudflare Dashboard → `Workers & Pages` → 你的项目 → `Settings` → `Environment variables` 中添加 Secret：

```text
ACCESS_PASSWORD = 你的访问密码
```

可选 Secret（不填则自动从 `ACCESS_PASSWORD` 派生）：

```text
AUTH_SECRET  = 登录 Cookie 签名密钥
SHARE_SECRET = 分享链接签名密钥
```

只配置 `ACCESS_PASSWORD` 即可运行。

### 3. 部署

Dashboard 直接上传仓库即可；或使用 Wrangler：

```bash
npm install
npm run deploy      # wrangler pages deploy .
```

## 本地开发

在项目根目录创建 `.dev.vars`（已被 `.gitignore` 忽略）：

```text
ACCESS_PASSWORD=local-dev-password
```

然后：

```bash
npm install
npm start           # wrangler pages dev .
```

## 使用

1. 打开站点会跳到 `/login`，输入密码登录；右上角可退出。
2. 粘贴目标链接：
   - 点 **访问**：直接在新标签页打开代理链接（需要已登录）。
   - 点 **分享**：生成 30 天有效的短链接和二维码，可复制发给别人。
3. 未登录用户打开分享链接时，先看到“正在打开”中转页，随后自动进入下载；只能使用 GET / HEAD。
4. 已登录客户端不受分享参数影响，原始链接照常可用，也支持 POST 上传。
5. 代理 HTML 页面时会注入 `<base>` 并重写标签属性里的链接；JS 动态生成的地址、外部 CSS 里的地址不在此范围内。

## 自定义请求头

在 `functions/[[path]].js` 顶部修改 `specialCases`。域名专属规则会与 `*` 通配规则**合并**（同名以专属规则为准）：

```javascript
const specialCases = {
  "*": {
    "Origin": "DELETE",
    "Referer": "DELETE"
  },
  "download.example.com": {
    "Range": "KEEP"
  }
};
```

## 安全说明

- 分享链接是 bearer token：拿到链接的人在 30 天内都可使用，请按需重新生成。
- 分享令牌为 10 字符 HMAC，按天轮换密钥并绑定目标地址，不能拿去访问其他链接。
- 登录失败按 IP 限流：10 次 / 60 秒。
- 代理会拦截 localhost、私网 IP、链路本地地址、IPv4 映射地址等目标。
- 登录 Cookie 为 `HttpOnly + Secure（HTTPS 下）+ SameSite=Lax`，且不会转发给目标站。
- 代理 HTML 时会移除上游 CSP，只建议用于可信下载源。
- 二维码库通过国内 CDN 加载，带 SRI 完整性校验。

## 版本与协议

当前版本 v2.2.1，更新记录见 [VERSIONS.md](./VERSIONS.md)。

本项目基于 [MIT 协议](./LICENSE) 开源。
