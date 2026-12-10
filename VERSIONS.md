# 版本更新记录

## v2.1.0 (当前版本)

### 安全
- 新增密码登录：密码由 Pages Secret `ACCESS_PASSWORD` 配置，HMAC 签名 Cookie，有效期 365 天
- 登录态剩余 ≤ 90 天时自动续期 365 天
- 关闭开放代理：已登录允许 GET / HEAD / POST，未登录分享链接仅 GET / HEAD
- 不再向目标站转发 Cookie、Authorization、Proxy-Authorization 等敏感头
- 上游 `Set-Cookie`、`Content-Encoding`、hop-by-hop 头不再透传
- 拦截 localhost、私网 IP、链路本地等目标地址
- 修复 URL 二次解码问题，改为前端整体编码、服务端单次解码
- 修复 `specialCases` 通配规则被域名专属规则覆盖的问题
- OPTIONS 预检直接返回 204，不再请求上游
- 错误信息不再回显内部异常
- 加入 CSP、`X-Content-Type-Options`、`Referrer-Policy` 等安全头
- 外部二维码库加入 SRI 完整性校验

### 新功能
- 新增显式“分享”按钮，生成 30 天有效的分享链接、二维码与一键复制
- 分享令牌为随机 nonce + HMAC 签名，并与目标地址绑定
- 未登录用户打开分享链接时先显示“正在打开”中转页
- 已登录用户自动忽略分享参数，原始链接可直接访问

### 修复
- 修正部署脚本为 `wrangler pages dev/deploy .`
- 修正 Cookie 解析对包含 `=` 的值被截断的问题
- 主题切换统一使用 Cookie，去除 localStorage 不一致
- 二维码弹窗支持 ESC 关闭
- 修正版本号不一致，补齐 MIT LICENSE 与 `.gitignore`

---

## v2.0

### 新增功能
- **夜间模式支持**
  - 自动检测系统主题偏好
  - 手动切换主题（Light/Dark Mode）
  - 通过 Cookie 记忆用户主题偏好，无闪烁加载

- **二维码生成**
  - 为当前访问链接生成二维码
  - 支持手机扫码访问
  - 包含完整的代理链接信息

- **界面样式优化**
  - 动态渐变背景动画
  - 现代化卡片式输入框设计
  - 毛玻璃效果（Backdrop Blur）
  - 响应式设计，适配移动端
  - 流畅的动画过渡效果

- **交互体验提升**
  - 一键清除和重置功能
  - 键盘快捷键支持（`/` 键快速聚焦）
  - 加载状态可视化指示器

### 技术优化
- 所有 CSS 和图标内联
- 服务端渲染主题，消除样式闪烁

---

## v1.0

### 核心功能
- **基础代理下载**
  - 通过 Cloudflare 网络中继请求
  - 支持 HTTP/HTTPS 协议
  - 自动为裸域名添加 `https://` 前缀

- **请求头自定义**
  - 通过 `specialCases` 配置自定义请求头
  - 支持删除或保留特定请求头

- **跨域支持**
  - 自动添加 CORS 响应头
  - 支持预检请求（OPTIONS）

### 部署特性
- 单文件部署（`functions/[[path]].js`）
- Cloudflare Pages 原生支持
