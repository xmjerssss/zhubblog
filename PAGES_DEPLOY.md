# Cloudflare Pages 部署（混淆版）

把 zhubblog 从「Workers + Static Assets」部署形态，改造成「Cloudflare Pages + 辅助 Worker」，
并对全部功能代码做混淆，**运行行为与 Workers 版一致**。

## 1. 结构说明

```
Cloudflare Pages 项目
├── dist/pages/                静态资源（Vite 产物，_headers 生效）
└── dist/pages/_worker.js      服务端 bundle（已混淆）
      fetch → 页面 / /api/* / rss.xml / sitemap.xml / robots.txt / favicon

Cloudflare Worker（辅助，可选但推荐）
└── server/src/_cron.ts        已混淆打包
      scheduled → 定时任务（*/20 分钟：备份、友链检测、RSS、sitemap）
      queue     → AI 摘要队列消费
```

为什么需要辅助 Worker：Cloudflare Pages **不支持** Cron Triggers，也**不支持** Queues consumer。
不部署它，站点读写全部正常，但「定时任务」和「AI 摘要异步队列」不会执行。
要做到功能一点不变，必须带上 `--with-cron`。

## 2. 混淆策略

| 对象 | 默认强度 | 说明 |
| --- | --- | --- |
| `_worker.js`（服务端） | `full` | 字符串数组 + base64 编码 + 旋转/打乱 + 标识符十六进制重命名 |
| `assets/*.js`（前端） | `light` | 仅压缩 + `mangled` 短随机标识符重命名，**不改字符串**；实测首屏 `index` chunk 174KB → 223KB（gzip 47KB → 55KB），其余 chunk 同步约 +20%~30% |

刻意关闭的选项（都会改变运行行为或破坏 Cloudflare 运行时）：

- `selfDefending` / `debugProtection`：会注入自校验死循环，Worker 冷启动易崩
- `deadCodeInjection`：显著增大体积，且与 `run_worker_first` 的首屏优化冲突
- `controlFlowFlattening`：开销大，Worker CPU 时间有限
- `renameGlobals`：会打断 `export default` 与模块绑定
- `stringArrayWrappers*` / `splitStrings`：已在实测中排除（可能让 ESM 产物解析异常）
- 前端改用 `--identifier-names-generator mangled`（短随机名）：`hexadecimal` 生成的名字更长，会把首屏撑大 60% 以上；两者同样不可读，`mangled` 体积代价小得多
- `--compact` + 标识符重命名只动局部变量名，不动 `export default` 与字符串字面量

混淆流程内置两道自检：产物必须通过 ESM 语法校验，且 `export` 名集合（含 `default`）与混淆前完全一致，否则直接中止部署。

前端若强上 `full`（字符串数组 + base64）：首屏 JS 会从约 174KB 涨到 290KB 以上，与 PR#6~#10 的首屏优化相悖，
因此默认 `light`。如需更强保护：`--client-obfuscate=full`；若完全不想影响体积：`--client-obfuscate=off`（仅服务端混淆）。

混淆产物体积实测（本次 CI，`full` 服务端 + `light` 前端）：
`_worker.js` 1486KB → 1459KB（gzip 398KB）；首屏 `index` 174KB → 223KB（gzip 55KB）。

## 3. 前置条件

- 已安装 Bun（`bun --version`），仓库根目录执行
- Cloudflare API Token 权限：`Pages:Edit`、`Workers Scripts:Edit`、`D1:Edit`、`Queues:Edit`、`R2:Edit`
- D1 数据库已创建并跑过迁移（沿用现有库即可，Pages 与 Workers 可共享同一个 D1）

## 4. 一键部署

```bash
export CLOUDFLARE_API_TOKEN=xxx
export CLOUDFLARE_ACCOUNT_ID=xxx
export DB_NAME=rin
export D1_DATABASE_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx   # 可省略，省略时用 `wrangler d1 list` 自动查找
export R2_BUCKET_NAME=你的桶名
export ENABLE_AI_BINDING=true                                # 只有账户已开通 Workers AI 才需要
export JWT_SECRET=xxx
export ADMIN_USERNAME=admin
export ADMIN_PASSWORD=xxx
export RIN_GITHUB_CLIENT_ID=xxx
export RIN_GITHUB_CLIENT_SECRET=xxx
export S3_ACCESS_KEY_ID=xxx
export S3_SECRET_ACCESS_KEY=xxx

# Pages + cron Worker（功能完整等价）
bun scripts/deploy-pages.ts --with-cron --project=zbk-pages
```

只打包不部署（产出 `dist/pages`、`wrangler.pages.toml`、`wrangler.cron.toml`）：

```bash
bun scripts/deploy-pages.ts --no-deploy
```

复用已有构建产物（CI 里用）：

```bash
bun scripts/deploy-pages.ts --no-deploy --skip-build
```

## 5. 只想要 Pages、手动在面板操作（手机也能做）

1. 本地或 CI 跑 `bun scripts/deploy-pages.ts --no-deploy`，拿到 `dist/pages` 与两个 toml
2. Cloudflare 控制台 → Workers & Pages → 创建 → Pages → 上传资产，把 `dist/pages` 上传
3. 项目 Settings → Functions → Bindings，按 `wrangler.pages.toml` 手工补：D1（`DB`）、R2（`R2_BUCKET`）、Queue producer（`TASK_QUEUE`），需要 AI 时再补 AI（`AI`）
4. Settings → Environment variables 填 `wrangler.pages.toml` 里 `[vars]` 的全部项，Secret 类用 Encrypt 勾选
5. `wrangler.pages.toml` 里若没有 D1（未设置 `D1_DATABASE_ID` 且 `wrangler d1 list` 失败），需在面板手动补 D1 binding
6. 若要定时任务/队列：Workers & Pages → 创建 Worker，用 `wrangler.cron.toml` 部署（`bunx wrangler deploy --config wrangler.cron.toml`），再在 Settings → Triggers 确认 cron 为 `*/20 * * * *`

## 6. GitHub Actions

`.github/workflows/pages.yml`：

- `push main`：只构建混淆包并上传 artifact（不部署，避免误发线上）
- `workflow_dispatch` 勾选 `deploy`：构建 + 部署 Pages + 部署 cron Worker + 同步 secrets
  - Secrets 必填：`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`、`JWT_SECRET`、`ADMIN_USERNAME`、`ADMIN_PASSWORD`，以及 `RIN_GITHUB_*`、`S3_*`（按需）
  - Variables 建议填：`PAGES_PROJECT_NAME`、`D1_DATABASE_ID`、`R2_BUCKET_NAME`、`TASK_QUEUE_NAME`
  - 部署阶段先用 `--config-only` 在目标账号重新生成两个 toml，再 `wrangler pages deploy --config wrangler.pages.toml`（Pages 的 binding 只能由此配置文件下发）

## 7. 与 Workers 版的行为对齐清单

| 能力 | Workers 版 | Pages 版 |
| --- | --- | --- |
| 页面 / SPA 回退 | `run_worker_first` + 应用内回退 | `_worker.js` 全接管 + 同一套 `fetch-handler` |
| `/api/*` 重写 | fetch-handler | 同左 |
| feed / sitemap / robots | 路由到 Hono | 同左 |
| 静态资源缓存 | `_headers` + 响应头 | 同左（`_headers` 随产物一起上传） |
| D1 / R2 / AI / Queue producer | 原生 binding | Pages bindings（`wrangler.pages.toml` 下发；AI 需 `ENABLE_AI_BINDING=true`） |
| Cron Triggers | `[triggers] crons` | 辅助 Worker |
| Queue consumer | `[[queues.consumers]]` | 辅助 Worker |
| `[placement] smart` | 有 | Pages 不支持，性能略有差异，功能不受影响 |

## 8. 已知注意点

- `_worker.js` 混淆后若超过 1MB，免费版 Pages Functions 可能拒绝部署：改用 `--server-obfuscate=light`
- Pages 项目首次部署后再绑定自定义域名，D1/R2 binding 不会丢；但改 `wrangler.pages.toml` 后需重新部署
- 混淆不影响 D1 迁移：迁移仍用 `bun run db:migrate`
- 上线前建议先用 Pages 的预览分支（`--branch preview`）验证一轮读写、上传、feed、定时任务