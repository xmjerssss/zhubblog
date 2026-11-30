/**
 * Cloudflare Pages 部署（含代码混淆）
 *
 * 与 Workers 版行为等价的结构：
 *   - Pages 项目：dist/pages（静态资源 + 混淆后的 _worker.js），负责 fetch（页面 + /api + feed）
 *   - 辅助 Worker：server/src/_cron.ts，负责 scheduled（定时任务）与 queue（队列消费）
 *     Cloudflare Pages 不支持 Cron Triggers，也不支持 Queues consumer，必须外置到 Worker。
 *
 * 用法：
 *   bun scripts/deploy-pages.ts                      # 构建 + 混淆 + 部署 Pages
 *   bun scripts/deploy-pages.ts --with-cron          # 同时部署 cron/queue 辅助 Worker（功能完整等价）
 *   bun scripts/deploy-pages.ts --no-deploy          # 只产出 dist/pages 与配置文件
 *   bun scripts/deploy-pages.ts --skip-build         # 复用已有 dist/client、dist/server
 *   bun scripts/deploy-pages.ts --server-obfuscate=full|light|off
 *   bun scripts/deploy-pages.ts --client-obfuscate=off|light|full
 */
import { $ } from "bun";
import { readdir, rm, mkdir, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

type ObfuscateLevel = "off" | "light" | "full";

type Options = {
  projectName: string;
  cronWorkerName: string;
  deploy: boolean;
  withCron: boolean;
  /** 是否在 cron Worker 上声明 queues.consumer；队列已有消费者时会自动降级为 false */
  withConsumer: boolean;
  skipBuild: boolean;
  configOnly: boolean;
  serverObfuscate: ObfuscateLevel;
  clientObfuscate: ObfuscateLevel;
};

// 与 Workers 版 wrangler.toml 保持完全一致，兼容性日期不同会造成运行时行为差异
const COMPATIBILITY_DATE = "2025-03-21";
const OBFUSCATOR = "javascript-obfuscator@4.1.1";
/**
 * Pages 轨道独立的 cron 表达式：默认错开原 Workers 版的每 20 分钟（0/20/40 分），
 * 避免两条轨道在同一分钟双跑 scheduled（备份快照、友链检查、rss/sitemap 生成）。
 */
const DEFAULT_PAGES_CRON = "5,25,45 * * * *";

/** Pages 轨道独立的队列名，与原 Workers 版的 <worker>-tasks 完全隔离 */
function resolvePagesQueueName(workerName: string) {
  return env("PAGES_TASK_QUEUE_NAME", `${workerName}-pages-tasks`);
}

const WORKER_SECRET_KEYS = [
  "JWT_SECRET",
  "ADMIN_USERNAME",
  "ADMIN_PASSWORD",
  "RIN_GITHUB_CLIENT_ID",
  "RIN_GITHUB_CLIENT_SECRET",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
] as const;

const LIGHT_FLAGS = [
  "--compact", "true",
  // 前端用 mangled（短随机名）而不是 hexadecimal：hexadecimal 会产生长标识符，
  // 首屏 bundle 会被撑大 60% 以上；mangled 同样是不可读名字，体积接近原样。
  "--identifier-names-generator", "mangled",
  "--string-array", "false",
  "--control-flow-flattening", "false",
  "--dead-code-injection", "false",
  "--self-defending", "false",
  "--debug-protection", "false",
  "--disable-console-output", "false",
  "--rename-globals", "false",
  "--source-map", "false",
];

const FULL_FLAGS = [
  "--compact", "true",
  "--identifier-names-generator", "hexadecimal",
  "--string-array", "true",
  "--string-array-threshold", "0.75",
  "--string-array-encoding", "base64",
  "--string-array-rotate", "true",
  "--string-array-shuffle", "true",
  "--control-flow-flattening", "false",
  "--dead-code-injection", "false",
  "--self-defending", "false",
  "--debug-protection", "false",
  "--disable-console-output", "false",
  // 顶层标识符重命名在部分运行时依赖 `fn.name` 的代码上会出错，功能优先，保持关闭。
  "--rename-globals", "false",
  "--source-map", "false",
];

/** 与 strip-indent 等价的最小实现，避免脚本依赖 workspace 包 */
function stripIndent(text: string): string {
  const lines = text.replace(/^\n/, "").replace(/\s+$/, "").split("\n");
  const indents = lines
    .filter((line) => line.trim().length > 0)
    .map((line) => (line.match(/^[\t ]*/)?.[0] ?? "").length);
  const min = indents.length > 0 ? Math.min(...indents) : 0;
  return lines.map((line) => line.slice(min)).join("\n");
}

function env(name: string, defaultValue?: string, required = false) {
  const value = process.env[name] || defaultValue;
  if (required && !value) {
    throw new Error(`[pages] 环境变量 ${name} 未设置`);
  }
  return value ?? "";
}

function parseLevel(value: string, name: string): ObfuscateLevel {
  if (value === "off" || value === "light" || value === "full") return value;
  throw new Error(`[pages] ${name} 只接受 off / light / full，收到：${value}`);
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    projectName: env("PAGES_PROJECT_NAME", env("WORKER_NAME", "rin-server")),
    cronWorkerName: env("CRON_WORKER_NAME", `${env("WORKER_NAME", "rin-server")}-cron`),
    deploy: true,
    withCron: false,
    withConsumer: true,
    skipBuild: false,
    configOnly: false,
    serverObfuscate: "full",
    clientObfuscate: "light",
  };

  for (const arg of argv) {
    if (arg === "--no-deploy") options.deploy = false;
    else if (arg === "--with-cron") options.withCron = true;
    else if (arg === "--no-queue-consumer") options.withConsumer = false;
    else if (arg === "--skip-build") options.skipBuild = true;
    else if (arg === "--config-only") {
      options.configOnly = true;
      options.deploy = false;
      options.skipBuild = true;
    }
    else if (arg.startsWith("--project=")) options.projectName = arg.slice("--project=".length);
    else if (arg.startsWith("--cron-worker=")) options.cronWorkerName = arg.slice("--cron-worker=".length);
    else if (arg.startsWith("--server-obfuscate=")) {
      options.serverObfuscate = parseLevel(arg.slice("--server-obfuscate=".length), "--server-obfuscate");
    } else if (arg.startsWith("--client-obfuscate=")) {
      options.clientObfuscate = parseLevel(arg.slice("--client-obfuscate=".length), "--client-obfuscate");
    } else {
      throw new Error(`[pages] 未知参数：${arg}`);
    }
  }

  return options;
}

async function copyDir(src: string, dest: string) {
  await mkdir(dest, { recursive: true });
  for (const entry of await readdir(src, { withFileTypes: true })) {
    const from = join(src, entry.name);
    const to = join(dest, entry.name);
    if (entry.isDirectory()) await copyDir(from, to);
    else if (entry.isFile()) await Bun.write(to, Bun.file(from));
  }
}

async function walk(root: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(full)));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

async function exists(path: string) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function assertExists(path: string, label: string) {
  if (!(await exists(path))) throw new Error(`[pages] 缺少${label}：${path}`);
}

/** 保证服务端 dry-run 打包时有可用的 wrangler.toml（已存在则绝不覆盖） */
async function ensureDryRunConfig() {
  if (await exists("wrangler.toml")) return;

  await Bun.write(
    "wrangler.toml",
    `${stripIndent(`
      #:schema node_modules/wrangler/config-schema.json
      name = "${env("WORKER_NAME", "rin-server")}"
      main = "server/src/_worker.ts"
      compatibility_date = "${COMPATIBILITY_DATE}"

      [assets]
      directory = "./dist/client"
      binding = "ASSETS"
      run_worker_first = true
      not_found_handling = "single-page-application"

      [[d1_databases]]
      binding = "DB"
      database_name = "${env("DB_NAME", "rin")}"
      database_id = "local"

      [[queues.producers]]
      binding = "TASK_QUEUE"
      queue = "${env("TASK_QUEUE_NAME", `${env("WORKER_NAME", "rin-server")}-tasks`)}"
    `)}\n`,
  );
  console.log("📝 未找到 wrangler.toml，已生成与 CI 一致的临时打包配置");
}

async function buildClient() {
  console.log("🔨 构建前端 → dist/client");
  // 复用根 package.json 里的官方脚本（bun --filter './client' build），保证与 CI 完全同一条链路
  const result = await $`${process.execPath} run build:client`.quiet().nothrow();
  if (result.exitCode !== 0) {
    throw new Error(`[pages] 前端构建失败：\n${result.stdout.toString().trim()}\n${result.stderr.toString().trim()}`);
  }
  await assertExists("dist/client/index.html", "前端入口");
}

async function buildServer() {
  await ensureDryRunConfig();
  console.log("🔨 打包服务端 → dist/server");
  await mkdir("dist/server", { recursive: true });
  const result = await $`${process.execPath} x wrangler deploy --dry-run --outdir=dist/server`.quiet().nothrow();
  if (result.exitCode !== 0) throw new Error(`[pages] 服务端打包失败：${result.stderr.toString().trim()}`);
  await assertExists("dist/server/_worker.js", "服务端产物");
}

/** 静态资源 + 服务端 bundle 组装成 Pages 输出目录 */
async function assemblePages(distPages: string) {
  console.log(`🧱 组装 Pages 输出目录 → ${distPages}`);
  await rm(distPages, { recursive: true, force: true });
  await mkdir(distPages, { recursive: true });
  await copyDir("dist/client", distPages);
  await Bun.write(join(distPages, "_worker.js"), Bun.file("dist/server/_worker.js"));
}

/** 从 ESM 代码里提取导出名集合，用于校验混淆前后导出面一致 */
function exportedNames(code: string): Set<string> {
  const names = new Set<string>();
  for (const match of code.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of (match[1] ?? "").split(",")) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (name) names.add(name);
    }
  }
  if (/export\s+default/.test(code)) names.add("default");
  return names;
}

async function obfuscateFile(file: string, level: ObfuscateLevel) {
  if (level === "off") return;

  const flags = level === "full" ? FULL_FLAGS : LIGHT_FLAGS;
  const before = (await stat(file)).size;
  const beforeCode = await Bun.file(file).text();
  const beforeExports = exportedNames(beforeCode);

  // CLI 默认输出路径是把输入路径按 "." 切段、给第一段加 -obfuscated 后缀再拼回，
  // 所以输入路径里除了末尾扩展名外不能再有点号，否则产物路径会被拼错。
  // 同时不传 --output（部分版本会把它当目录，读回时报 EISDIR）。
  const workDir = join(dirname(file), "obf_tmp");
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true });
  const input = join(workDir, "entry_js.js");
  await Bun.write(input, beforeCode);

  try {
    // 数组插值会展开为多个 CLI 参数；字符串插值会被当成单个参数导致 unknown option
    const result = await $`${process.execPath} x ${OBFUSCATOR} ${input} ${flags}`.quiet().nothrow();
    if (result.exitCode !== 0) {
      throw new Error(`[pages] 混淆失败 ${file}：\n${result.stderr.toString().trim()}`);
    }

    const produced = (await walk(workDir)).filter((item) => item !== input);
    const target = produced.find((item) => item.endsWith("-obfuscated.js")) ?? produced[0];
    if (!target) {
      throw new Error(`[pages] 混淆工具未产出文件 ${file}：${result.stdout.toString().trim()}`);
    }

    const code = await Bun.file(target).text();

    // 1) 语法必须仍然合法（ESM）
    try {
      new Bun.Transpiler({ loader: "js" }).transformSync(code);
    } catch (error) {
      throw new Error(`[pages] 混淆产物语法非法 ${file}：${String(error)}`);
    }

    // 2) 导出面必须与混淆前完全一致，否则 Pages/调用方会拿不到入口
    const afterExports = exportedNames(code);
    const missing = [...beforeExports].filter((name) => !afterExports.has(name));
    if (missing.length > 0) {
      throw new Error(`[pages] 混淆产物丢失导出 ${missing.join(", ")}：${file}`);
    }

    await Bun.write(file, code);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }

  const raw = (await stat(file)).size;
  const gzip = Bun.gzipSync(await Bun.file(file).arrayBuffer()).length;
  console.log(
    `🔒 混淆 ${relative(process.cwd(), file)}：${(before / 1024).toFixed(0)}KB → ${(raw / 1024).toFixed(0)}KB（gzip ${(gzip / 1024).toFixed(0)}KB，${level}）`,
  );
}

async function obfuscatePages(distPages: string, options: Options) {
  await obfuscateFile(join(distPages, "_worker.js"), options.serverObfuscate);
  if (options.clientObfuscate === "off") return;

  const scripts = (await walk(join(distPages, "assets"))).filter((file) => /\.(?:js|mjs)$/.test(file));
  for (const file of scripts) {
    await obfuscateFile(file, options.clientObfuscate);
  }
}

/** 从原 Workers 版继承的 plain_text 变量（部署前拉取，保证两条轨道配置完全一致） */
let importedVars: Record<string, string> | null = null;

/**
 * 读取原 Workers 版的 plain_text 变量真值。
 * Pages / cron Worker 的 vars 若留空（如 S3_BUCKET、CACHE_STORAGE_MODE），
 * 会让两条轨道行为不一致（缓存写入失败、媒体读不到），因此默认继承。
 * 需要保留 Pages 自有配置时设 IMPORT_VARS_FROM_WORKER=false。
 */
async function importVarsFromSourceWorker() {
  if (env("IMPORT_VARS_FROM_WORKER", "true") === "false") return null;

  const source = env("SOURCE_WORKER_NAME", env("WORKER_NAME", "rin-server"));
  const settings = (await cfApi(`/workers/scripts/${source}/settings`)) as
    | { bindings?: Array<{ type?: string; name?: string; text?: string }> }
    | null;
  const bindings = settings?.bindings;
  if (!Array.isArray(bindings)) {
    console.warn(`⚠️ 未能读取 ${source} 的变量（缺少 API 权限？），继续使用 Pages 侧默认值`);
    return null;
  }

  const vars: Record<string, string> = {};
  for (const binding of bindings) {
    if (binding.type === "plain_text" && typeof binding.name === "string") {
      vars[binding.name] = binding.text ?? "";
    }
  }

  const count = Object.keys(vars).length;
  if (count === 0) return null;

  console.log(`✅ 已从 ${source} 继承 ${count} 个 plain_text 变量，保证与 Workers 版行为一致`);
  return vars;
}

function sharedVars(): Record<string, string> {
  const r2BucketName = env("R2_BUCKET_NAME", "");
  const accountId = env("CLOUDFLARE_ACCOUNT_ID", "");

  const base: Record<string, string> = {
    S3_FOLDER: env("S3_FOLDER", "images/"),
    S3_CACHE_FOLDER: env("S3_CACHE_FOLDER", "cache/"),
    S3_REGION: env("S3_REGION", "auto"),
    S3_ENDPOINT: env("S3_ENDPOINT", r2BucketName && accountId ? `https://${accountId}.r2.cloudflarestorage.com` : ""),
    S3_ACCESS_HOST: env("S3_ACCESS_HOST", r2BucketName && accountId ? `https://${r2BucketName}.${accountId}.r2.dev` : ""),
    S3_BUCKET: env("S3_BUCKET", r2BucketName),
    S3_FORCE_PATH_STYLE: env("S3_FORCE_PATH_STYLE", "false"),
    WEBHOOK_URL: env("WEBHOOK_URL", ""),
    RSS_TITLE: env("RSS_TITLE", ""),
    RSS_DESCRIPTION: env("RSS_DESCRIPTION", ""),
    CACHE_STORAGE_MODE: env("CACHE_STORAGE_MODE", "s3"),
    NAME: env("NAME", "Rin"),
    DESCRIPTION: env("DESCRIPTION", "A lightweight personal blogging system"),
    AVATAR: env("AVATAR", ""),
    PAGE_SIZE: env("PAGE_SIZE", "5"),
    RSS_ENABLE: env("RSS_ENABLE", "false"),
    FRONTEND_URL: env("FRONTEND_URL", ""),
  };

  // 继承值优先：它才是原 Workers 版线上真正生效的配置
  return importedVars ? { ...base, ...importedVars } : base;
}

function varsBlock(vars: Record<string, string>) {
  // TOML 基本字符串用 JSON.stringify 生成，转义规则兼容
  return Object.entries(vars).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join("\n");
}

/**
 * @param withConsumer Pages 不支持 queues.consumer，只在 cron Worker 里声明
 * @param withPlacement Pages 不支持 placement
 */
function bindingsBlock(
  databaseId: string,
  r2BucketName: string,
  taskQueueName: string,
  withConsumer: boolean,
  withPlacement: boolean,
  withAI: boolean,
) {
  const blocks: string[] = [];

  if (databaseId) {
    blocks.push(stripIndent(`
      [[d1_databases]]
      binding = "DB"
      database_name = "${env("DB_NAME", "rin")}"
      database_id = "${databaseId}"
    `));
  }

  // AI binding 默认挂载到 cron Worker（与原 Workers 版能力对齐，AI 摘要任务在其上执行）
  if (withAI && env("ENABLE_AI_BINDING", "true") !== "false") {
    blocks.push(stripIndent(`
      [ai]
      binding = "AI"
    `));
  }

  if (withConsumer) {
    blocks.push(stripIndent(`
      [[queues.producers]]
      binding = "TASK_QUEUE"
      queue = "${taskQueueName}"

      [[queues.consumers]]
      queue = "${taskQueueName}"
      max_batch_size = 1
      max_batch_timeout = 5
    `));
  } else {
    blocks.push(stripIndent(`
      [[queues.producers]]
      binding = "TASK_QUEUE"
      queue = "${taskQueueName}"
    `));
  }

  if (r2BucketName) {
    blocks.push(stripIndent(`
      [[r2_buckets]]
      binding = "R2_BUCKET"
      bucket_name = "${r2BucketName}"
    `));
  }

  if (withPlacement) {
    blocks.push(stripIndent(`
      [placement]
      mode = "smart"
    `));
  }

  return blocks.join("\n\n");
}

async function writePagesConfig(options: Options, databaseId: string, r2BucketName: string, taskQueueName: string) {
  const content = stripIndent(`
    #:schema node_modules/wrangler/config-schema.json
    # 由 scripts/deploy-pages.ts 生成：仅供 Cloudflare Pages 项目使用
    name = "${options.projectName}"
    pages_build_output_dir = "./dist/pages"
    compatibility_date = "${COMPATIBILITY_DATE}"

    [vars]
    ${varsBlock(sharedVars())}

    ${bindingsBlock(databaseId, r2BucketName, taskQueueName, false, false, false)}
  `);

  await Bun.write("wrangler.pages.toml", `${content}\n`);
  console.log("📝 已生成 wrangler.pages.toml");
}

async function writeCronConfig(
  options: Options,
  databaseId: string,
  r2BucketName: string,
  taskQueueName: string,
  withConsumer: boolean,
) {
  const cronSchedule = env("PAGES_CRON_SCHEDULE", DEFAULT_PAGES_CRON);
  const content = stripIndent(`
    #:schema node_modules/wrangler/config-schema.json
    # 由 scripts/deploy-pages.ts 生成：承担 Pages 不支持的 cron 与 queue consumer
    name = "${options.cronWorkerName}"
    main = "server/src/_cron.ts"
    compatibility_date = "${COMPATIBILITY_DATE}"

    [triggers]
    # 与 Workers 版 */20 错峰，保证两条轨道各自跑、互不叠加
    crons = ["${cronSchedule}"]

    [vars]
    ${varsBlock(sharedVars())}

    ${bindingsBlock(databaseId, r2BucketName, taskQueueName, withConsumer, true, true)}
  `);

  await Bun.write("wrangler.cron.toml", `${content}\n`);
  console.log("📝 已生成 wrangler.cron.toml");
}

/**
 * 调用 Cloudflare API（仅在有 token 与 account id 时可用，本地无凭据时返回 null）。
 * 用于部署前探测队列消费者，避免 wrangler 因 11004（队列已有消费者）整体失败。
 */
async function cfApi(path: string): Promise<any | null> {
  const token = env("CLOUDFLARE_API_TOKEN", "");
  const accountId = env("CLOUDFLARE_ACCOUNT_ID", "");
  if (!token || !accountId) return null;

  try {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!response.ok) return null;
    const json = (await response.json()) as { result?: unknown };
    return json.result ?? null;
  } catch {
    return null;
  }
}

/**
 * 查询队列现有消费者。Cloudflare 限制「一个队列只能有一个消费者」，
 * 因此当既有 Workers 版仍在消费同一队列时，cron Worker 只能注册 producer。
 */
async function findQueueConsumer(queueName: string): Promise<{ script?: string } | null> {
  const queues = (await cfApi(`/queues?name=${encodeURIComponent(queueName)}`)) as
    | Array<{ queue_id?: string; queue_name?: string }>
    | null;
  if (!Array.isArray(queues)) return null;

  const queue = queues.find((item) => item.queue_name === queueName) ?? queues[0];
  if (!queue?.queue_id) return null;

  const consumers = (await cfApi(`/queues/${queue.queue_id}/consumers`)) as
    | Array<{ script?: string; script_name?: string; service?: string }>
    | null;
  const first = Array.isArray(consumers) ? consumers[0] : null;
  if (!first) return null;

  return { script: first.script_name ?? first.script ?? first.service };
}

/**
 * 确保队列存在（幂等）。队列不存在时 producer 声明会让 wrangler 直接报错，
 * 因此在部署 Pages / cron Worker 之前先创建。
 */
async function ensureQueue(queueName: string) {
  const queues = (await cfApi(`/queues?name=${encodeURIComponent(queueName)}`)) as
    | Array<{ queue_name?: string }>
    | null;
  if (Array.isArray(queues) && queues.some((item) => item.queue_name === queueName)) {
    console.log(`✅ 队列已存在：${queueName}`);
    return true;
  }

  const token = env("CLOUDFLARE_API_TOKEN", "");
  const accountId = env("CLOUDFLARE_ACCOUNT_ID", "");
  if (!token || !accountId) {
    console.log(`ℹ️ 缺少 API 凭据，跳过队列创建（请自行确认 ${queueName} 已存在）`);
    return false;
  }

  try {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/queues`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ queue_name: queueName }),
      },
    );
    if (response.ok) {
      console.log(`✅ 已创建队列：${queueName}`);
      return true;
    }
    console.warn(`⚠️ 队列 ${queueName} 创建返回 ${response.status}，继续尝试部署`);
  } catch (error) {
    console.warn(`⚠️ 队列 ${queueName} 创建失败：${error instanceof Error ? error.message : String(error)}`);
  }
  return false;
}

/**
 * 探测账号是否开通 Workers AI：开通则给 cron Worker 挂 AI binding，
 * 让 Pages 轨道在后台选择「Workers AI」供应商时同样可用（与原 Workers 版能力对齐）。
 */
async function detectWorkersAI() {
  const models = await cfApi(`/ai/models/search?per_page=1`);
  return models !== null;
}

/** 部署后回读 cron 触发器，确认 Pages 缺失的定时任务确实挂在辅助 Worker 上 */
async function reportCronSchedules(workerName: string) {
  const result = (await cfApi(`/workers/scripts/${workerName}/schedules`)) as
    | { schedules?: Array<{ cron?: string }> }
    | null;
  const crons = (result?.schedules ?? []).map((item) => item.cron).filter(Boolean);
  if (crons.length > 0) {
    console.log(`✅ ${workerName} 已挂载 cron 触发器：${crons.join(", ")}`);
  } else {
    console.log(`ℹ️ 未能回读 ${workerName} 的 cron 触发器（缺少 API token 或无权限），请到控制台确认`);
  }
}

async function resolveDatabaseId() {
  const preset = env("D1_DATABASE_ID", "");
  if (preset) return preset;

  const dbName = env("DB_NAME", "rin");
  const listed = await $`${process.execPath} x wrangler d1 list --json`.quiet().nothrow();
  if (listed.exitCode !== 0) {
    console.warn("⚠️ 无法列举 D1（缺少 CLOUDFLARE_API_TOKEN？），配置里不会写入 D1 binding");
    return "";
  }

  try {
    const databases = JSON.parse(listed.stdout.toString()) as Array<{ name: string; uuid: string }>;
    const hit = databases.find((item) => item.name === dbName);
    if (!hit) {
      console.warn(`⚠️ 未找到名为 ${dbName} 的 D1 数据库，配置里不会写入 D1 binding`);
      return "";
    }
    return hit.uuid;
  } catch {
    return "";
  }
}

function collectSecrets() {
  const secrets: Record<string, string> = {};
  for (const key of WORKER_SECRET_KEYS) {
    const value = process.env[key];
    if (value && value.length > 0) secrets[key] = value;
  }
  return secrets;
}

async function syncSecrets(target: "pages" | "worker", projectNameOrConfig: string) {
  const secrets = collectSecrets();
  const keys = Object.keys(secrets);
  if (keys.length === 0) {
    console.log("ℹ️ 未提供 secrets（JWT_SECRET / ADMIN_* / RIN_GITHUB_* / S3_*），跳过同步");
    return;
  }

  const tempFile = ".wrangler-pages-secrets.json";
  await Bun.write(tempFile, JSON.stringify(secrets, null, 2));
  try {
    const result =
      target === "pages"
        ? await $`${process.execPath} x wrangler pages secret bulk ${tempFile} --project-name ${projectNameOrConfig}`.quiet().nothrow()
        : await $`${process.execPath} x wrangler secret bulk ${tempFile} --config ${projectNameOrConfig}`.quiet().nothrow();

    if (result.exitCode === 0) {
      console.log(`✅ 已同步 ${keys.length} 个 secret`);
    } else {
      console.warn(`⚠️ secret 同步失败：${result.stderr.toString().trim().split("\n")[0]}`);
    }
  } finally {
    await rm(tempFile, { force: true });
  }
}

async function deployPages(options: Options) {
  console.log(`🚀 部署 Pages 项目 ${options.projectName}`);
  await ensureQueue(taskQueueName);
  await $`${process.execPath} x wrangler pages project create ${options.projectName} --production-branch main`.quiet().nothrow();

  // 必须带 --config：Pages 项目的 D1 / R2 / Queue producers / vars 全部来自该配置文件
  // Wrangler Pages 只认当前目录的 wrangler.toml / wrangler.jsonc，不支持 --config 自定义路径
  await $`cp wrangler.pages.toml wrangler.toml`.quiet().nothrow();
  const result = await $`${process.execPath} x wrangler pages deploy --project-name ${options.projectName} --branch main`.nothrow();
  if (result.exitCode !== 0) throw new Error(`[pages] Pages 部署失败：${result.stderr.toString().trim()}`);
  await syncSecrets("pages", options.projectName);
}

async function deployCron(options: Options, databaseId: string, r2BucketName: string, taskQueueName: string) {
  console.log(`🚀 部署 cron/queue 辅助 Worker ${options.cronWorkerName}`);

  // 独立队列 + 独占 consumer：Pages 轨道的定时任务与队列消费只由该 Worker 承担
  await ensureQueue(taskQueueName);

  // 默认挂 AI binding，与原 Workers 版能力对齐；账户未开通时会由 wrangler 明确报错，
  // 需要回退时给 ENABLE_AI_BINDING=false。
  if (env("ENABLE_AI_BINDING", "true") !== "false") {
    process.env.ENABLE_AI_BINDING = "true";
    const aiReady = await detectWorkersAI();
    console.log(
      aiReady
        ? "✅ 账号 Workers AI 可用：cron Worker 挂载 AI binding"
        : "ℹ️ 未能通过 API 确认 Workers AI（权限不足），仍按默认挂载 AI binding",
    );
  }

  let withConsumer = options.withConsumer;
  if (withConsumer) {
    const existing = await findQueueConsumer(taskQueueName);
    if (existing) {
      withConsumer = false;
      console.log(
        `⏭️ 队列 ${taskQueueName} 已有消费者（${existing.script ?? "未知 Worker"}）：` +
          `${options.cronWorkerName} 只声明 producer，避免 Cloudflare 11004 导致整个部署失败`,
      );
    }
  }

  // 消费者判定结果可能在部署阶段才拿到，这里按最终结论重写一次配置
  await writeCronConfig(options, databaseId, r2BucketName, taskQueueName, withConsumer);

  const result = await $`${process.execPath} x wrangler deploy --config wrangler.cron.toml`.nothrow();
  if (result.exitCode !== 0) throw new Error(`[pages] cron Worker 部署失败：${result.stderr.toString().trim()}`);

  await syncSecrets("worker", "wrangler.cron.toml");
  await reportCronSchedules(options.cronWorkerName);

  if (!withConsumer) {
    console.log(
      `ℹ️ 队列 ${taskQueueName} 的消费仍由既有 Worker 承担；如需切到 ${options.cronWorkerName}，` +
        `先删掉原消费者再带 --with-cron 重跑（不要加 --no-queue-consumer）`,
    );
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const workerName = env("WORKER_NAME", "rin-server");
  // Pages 轨道使用独立队列：原 Workers 版仍在消费 <worker>-tasks，
  // 此处不碰它，双轨各自的 AI 摘要任务走各自队列与各自 consumer。
  const taskQueueName = resolvePagesQueueName(workerName);
  const r2BucketName = env("R2_BUCKET_NAME", "");

  if (options.configOnly) {
    // 仅供 CI 部署阶段在目标账号上重新生成 wrangler 配置（如 D1 id 与本账号一致）
    await ensureQueue(taskQueueName);
    importedVars = await importVarsFromSourceWorker();
    const id = await resolveDatabaseId();
    // 配置生成阶段就先探一次队列消费者：CI 里随后直接 wrangler deploy，
    // 若把 consumers 写进配置，11004 会让整个 cron Worker 部署回滚。
    const withConsumer = options.withConsumer ? !(await findQueueConsumer(taskQueueName)) : false;
    await writePagesConfig(options, id, r2BucketName, taskQueueName);
    await writeCronConfig(options, id, r2BucketName, taskQueueName, withConsumer);
    return;
  }

  if (!options.skipBuild) {
    await buildClient();
    await buildServer();
  }

  await assemblePages("dist/pages");
  await obfuscatePages("dist/pages", options);

  importedVars = await importVarsFromSourceWorker();
  const databaseId = await resolveDatabaseId();
  await writePagesConfig(options, databaseId, r2BucketName, taskQueueName);
  await writeCronConfig(options, databaseId, r2BucketName, taskQueueName, options.withConsumer);

  const files = await walk("dist/pages");
  const sizes = await Promise.all(files.map(async (file) => (await stat(file)).size));
  const totalBytes = sizes.reduce((sum, size) => sum + size, 0);
  const workerRaw = (await stat("dist/pages/_worker.js")).size;
  const workerGzip = Bun.gzipSync(await Bun.file("dist/pages/_worker.js").arrayBuffer()).length;

  console.log(
    `📦 dist/pages：${files.length} 个文件，共 ${(totalBytes / 1024 / 1024).toFixed(2)}MB，_worker.js ${(workerRaw / 1024).toFixed(0)}KB（gzip ${(workerGzip / 1024).toFixed(0)}KB）`,
  );
  if (workerGzip > 1024 * 1024) {
    console.warn(
      "⚠️ _worker.js gzip 后超过 1MB，Cloudflare 可能拒绝部署；建议改用 --server-obfuscate=light，或升级到付费计划",
    );
  }

  if (!options.deploy) {
    console.log("ℹ️ --no-deploy：已产出 dist/pages、wrangler.pages.toml、wrangler.cron.toml");
    return;
  }

  await deployPages(options);
  if (options.withCron) await deployCron(options, databaseId, r2BucketName, taskQueueName);
  else console.log("ℹ️ 未指定 --with-cron：定时任务与 AI 摘要队列不会被消费");
}

await main();