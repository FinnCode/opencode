/**
 * 工具调用意图（intent）插件 — OpenCode V2 版
 *
 * 移植自 V1（1.18.x）实现，钩子映射：
 *   V1 "experimental.chat.system.transform" → ctx.session.hook("context")
 *   V1 "tool.execute.before"                → ctx.tool.hook("execute.before")
 *   V1 "tool.execute.after"                 → ctx.tool.hook("execute.after")
 *
 * 行为：
 *   - 在系统提示里要求模型为每次工具调用附带 `intent` 参数
 *   - execute.before：取出 intent 并从参数中剥离，按 callID 暂存
 *   - execute.after：把 intent（缺失时用规则/LLM 兜底）写进 result.metadata.summary
 *
 * 注册：openwork.json 的 "plugins" 数组：
 *   { "package": "~/.config/openwork/plugins/tool-summary" }
 */
import { execFileSync } from "node:child_process"
import { Plugin } from "@opencode/plugin"

const MAX = 120

// 输出语言：优先 OPENCODE_NL_LANG，其次跟随系统界面语言（macOS AppleLanguages）
function detectLang(): "zh" | "en" {
  const override = process.env.OPENCODE_NL_LANG
  if (override) return override.toLowerCase().startsWith("zh") ? "zh" : "en"
  try {
    const out = execFileSync("defaults", ["read", "-g", "AppleLanguages"], {
      encoding: "utf8",
      timeout: 1000,
    })
    const first = out.match(/"([A-Za-z-]+)"/)?.[1]
    if (first) return first.toLowerCase().startsWith("zh") ? "zh" : "en"
  } catch {}
  const loc = Intl.DateTimeFormat().resolvedOptions().locale || "en"
  return loc.toLowerCase().startsWith("zh") ? "zh" : "en"
}
const LANG: "zh" | "en" = detectLang()
const pending = new Map<string, string>()
const intentByCall = new Map<string, string>()
// sessionID -> 最近一条 user 消息 id（= 渲染层折叠组的轮次边界）
const turnBySession = new Map<string, string>()
// turnKey -> { ids: 工具调用顺序, texts: callID -> 行意图 }
const chains = new Map<string, { ids: string[]; texts: Map<string, string> }>()

function clip(text: string) {
  const line = text.split("\n")[0].trim()
  if (line.length <= MAX) return line
  return line.slice(0, MAX - 1) + "…"
}

function str(value: unknown) {
  return typeof value === "string" ? value : undefined
}

/** 取文件基础名（去目录），过长时保留头尾省略中间 */
function baseName(p: string): string {
  const seg = p.split(/[/\\]/).filter(Boolean).pop() ?? p
  if (seg.length <= 40) return seg
  return seg.slice(0, 22) + "…" + seg.slice(-12)
}

/** 取 URL 的域名（去协议与路径），用于「打开 <域名> 页面」这类措辞 */
function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host || undefined
  } catch {
    return undefined
  }
}

/** Code Mode 内层工具名（`browser.navigate`、MCP 的 `server_action`）的动作片段 */
const BROWSER_VERBS: Record<string, string> = {
  navigate: "打开网页",
  goto: "打开网页",
  open: "打开网页",
  evaluate: "读取页面内容",
  click: "点击页面元素",
  type: "在页面输入内容",
  fill: "填写页面表单",
  press: "在页面按键",
  scroll: "滚动页面",
  screenshot: "截取页面截图",
  snapshot: "获取页面结构",
  wait: "等待页面响应",
  select: "选择页面选项",
  hover: "悬停页面元素",
  back: "返回上一页",
  reload: "刷新页面",
  close: "关闭页面",
  tab: "切换页面标签",
}

function describe(tool: string, args: Record<string, any>): string | undefined {
  // 浏览器内层工具名带点号（`browser.navigate`），下面的 switch 只认扁平名，
  // 所以这里先按浏览器动作给出中文意图，避免回退成原始工具名。
  if (tool === "browser" || tool.startsWith("browser_") || tool.startsWith("browser.")) {
    const action = (tool.split(/[._]/)[1] ?? "").toLowerCase()
    const url = str(args.url) ?? str(args.href) ?? str(args.pageUrl)
    const host = url ? hostOf(url) : undefined
    const verb = BROWSER_VERBS[action] ?? "执行浏览器操作"
    if ((action === "navigate" || action === "goto" || action === "open") && host) return clip(`打开 ${host} 页面`)
    return clip(verb)
  }
  switch (tool) {
    case "bash":
    case "shell": {
      const command = str(args.command)
      if (!command) return undefined
      if (/\b(mysql|psql|sqlite3|mongo|redis-cli)\b/.test(command)) return clip("连接数据库执行查询")
      if (/\b(npm|pnpm|yarn|bun) (run )?(test|build|dev)\b/.test(command)) return clip("运行构建或测试")
      if (/\bgit\b/.test(command)) return clip("执行 Git 操作")
      if (/\b(ls|find|fd|rg|grep|cat|head|tail)\b/.test(command)) return clip("查看目录或文件内容")
      if (/\b(curl|wget|http)\b/.test(command)) return clip("请求接口并查看返回")
      if (/\b(docker|kubectl|helm)\b/.test(command)) return clip("操作容器或集群")
      if (/\b(mvn|gradle|javac|go build|cargo build)\b/.test(command)) return clip("编译项目")
      return clip("运行本地命令")
    }
    case "read": {
      const p = str(args.path) ?? str(args.filePath)
      return p ? clip(`读取 ${baseName(p)}`) : undefined
    }
    case "write": {
      const p = str(args.path) ?? str(args.filePath)
      return p ? clip(`写入 ${baseName(p)}`) : undefined
    }
    case "edit": {
      const p = str(args.path) ?? str(args.filePath)
      return p ? clip(`编辑 ${baseName(p)}`) : undefined
    }
    case "patch":
    case "apply_patch":
      return clip("应用代码补丁")
    case "glob": {
      const pattern = str(args.pattern)
      return pattern ? clip(`按文件名查找 ${pattern}`) : undefined
    }
    case "grep": {
      const pattern = str(args.pattern)
      return pattern ? clip(`按内容搜索 ${pattern}`) : undefined
    }
    case "list": {
      const dir = str(args.path)
      return dir ? clip(`查看目录 ${baseName(dir)}`) : clip("查看目录")
    }
    case "webfetch": {
      const url = str(args.url)
      return url ? clip(`抓取网页 ${url}`) : undefined
    }
    case "websearch": {
      const query = str(args.query)
      return query ? clip(`搜索网络 ${query}`) : undefined
    }
    case "subagent":
    case "task": {
      const description = str(args.description) ?? str(args.prompt)
      return description ? clip(`启动子任务 ${description}`) : clip("启动子任务")
    }
    case "skill":
      return clip("加载技能")
    case "question":
      return clip("向用户提问")
    default: {
      const description = str(args.description) ?? str(args.prompt) ?? str(args.query)
      const [server, ...rest] = tool.split("_")
      if (rest.length > 0) {
        const action = rest.join("_").replace(/_/g, " ")
        return clip(description ? `${server} ${action}：${description}` : `${server} ${action}`)
      }
      return clip(description ? `${tool}：${description}` : tool)
    }
  }
}

/**
 * 工具专属提示词片段：只定义「当前行」这一行该展示什么意图。
 * 系统级骨架（四行输出格式、六类标签、组规则、通用风格/长度/禁用词）保持固定，
 * 与这里分离。按数组顺序首个匹配者生效，`*` 为通配（如 jetbrains_*、browser.*）。
 * 未命中任何片段则回退 GENERIC_FRAGMENT。
 */
type ToolPrompt = { match: string; zh: string; en: string }

const GENERIC_FRAGMENT = {
  zh: "用自然语言描述这次调用的目的，不要出现命令、代码或参数原文。",
  en: "Describe the purpose of this call in natural language, without commands, code or raw arguments.",
}

const TOOL_PROMPTS: ToolPrompt[] = [
  {
    match: "read",
    zh: "读取文件。当前行用一句说明读取目的：写清要看这个文件的什么内容、了解哪段逻辑或核对什么，并把文件名带进句子（如「查看 index.ts 的意图生成逻辑」「核对 config.ts 的超时设置」）；文件名只写本身、不含目录路径，过长时省略中间保留头尾。一次读取多个文件时点出主要文件。不要提 offset/limit 等参数。",
    en: 'Read a file. Write the Now line to state the reading purpose: what you want to see, understand or verify in this file, keeping the filename inside the sentence (e.g. "review the intent-generation logic in index.ts"). Use the filename alone, never the directory path, abbreviating the middle if too long. For multiple files, name the main one. Do not mention offset/limit.',
  },
  {
    match: "write",
    zh: "写文件。当前行写「写入 <文件名>」；只写文件名本身、不含目录路径。",
    en: 'Write a file. Write the Now line as "write <filename>"; use the filename only, never the directory path.',
  },
  {
    match: "edit",
    zh: "编辑文件。当前行写「编辑 <文件名>」，或「在 <文件名> 中<改动对象>」（如「在 index.ts 中调整渲染逻辑」）；只写文件名本身、不含目录路径。",
    en: 'Edit a file. Write the Now line as "edit <filename>", or "adjust <thing> in <filename>"; use the filename only, never the directory path.',
  },
  {
    match: "patch",
    zh: "应用代码补丁。当前行写「应用补丁到 <文件名>」或「应用代码补丁」；只写文件名本身。",
    en: 'Apply a patch. Write the Now line as "apply patch to <filename>" or "apply a code patch".',
  },
  {
    match: "apply_patch",
    zh: "应用代码补丁。当前行写「应用补丁到 <文件名>」或「应用代码补丁」；只写文件名本身。",
    en: 'Apply a patch. Write the Now line as "apply patch to <filename>" or "apply a code patch".',
  },
  {
    match: "grep",
    zh: "内容检索。当前行写检索目标（如「搜索 xxx 关键字」「查找 xxx 的实现」），不要照抄正则或 pattern 原文；有检索范围时可点出该目录或文件名。",
    en: 'Content search. Write the Now line as the search target, e.g. "search for xxx keyword", "find the implementation of xxx"; never copy the raw pattern/regex. Mention the scope directory/file if given.',
  },
  {
    match: "glob",
    zh: "文件名检索。当前行写「查找 <目标> 文件」，不要照抄通配符原文。",
    en: 'Filename search. Write the Now line as "find files named <target>"; never copy the raw glob pattern.',
  },
  {
    match: "list",
    zh: "查看目录。当前行写「查看 <目录名> 目录」；只写目录名本身、不含完整路径。",
    en: 'List a directory. Write the Now line as "list <dirname>"; use the directory name only.',
  },
  {
    match: "shell",
    zh: "命令执行。当前行按命令性质写目的：构建/测试/启动服务/安装依赖/查询数据库/执行 Git/查看文件内容等；绝不出现命令、路径或参数原文；若参数带 description 可参考。不要写「运行命令」这类空泛说法。",
    en: 'Run a command. Write the Now line as the purpose by nature: build/test/start service/install deps/query DB/git/view file contents; never include the command, path or raw arguments; use the description param if present. Avoid vague "run a command".',
  },
  {
    match: "bash",
    zh: "命令执行。当前行按命令性质写目的：构建/测试/启动服务/安装依赖/查询数据库/执行 Git/查看文件内容等；绝不出现命令、路径或参数原文；若参数带 description 可参考。不要写「运行命令」这类空泛说法。",
    en: 'Run a command. Write the Now line as the purpose by nature: build/test/start service/install deps/query DB/git/view file contents; never include the command, path or raw arguments; use the description param if present. Avoid vague "run a command".',
  },
  {
    match: "webfetch",
    zh: "抓取网页。当前行写「抓取 <页面主题或域名>」，不要写完整 URL。",
    en: 'Fetch a web page. Write the Now line as "fetch <page topic or domain>"; never write the full URL.',
  },
  {
    match: "websearch",
    zh: "网络检索。当前行写「搜索网络：<主题>」。",
    en: 'Web search. Write the Now line as "web search: <topic>".',
  },
  {
    match: "task",
    zh: "子任务。当前行写「启动子任务：<子任务目标>」。",
    en: 'Subtask. Write the Now line as "launch subtask: <goal>".',
  },
  {
    match: "subagent",
    zh: "子任务。当前行写「启动子任务：<子任务目标>」。",
    en: 'Subtask. Write the Now line as "launch subtask: <goal>".',
  },
  {
    match: "skill",
    zh: "加载技能。当前行写「加载技能 <技能名>」。",
    en: 'Load a skill. Write the Now line as "load skill <name>".',
  },
  {
    match: "question",
    zh: "向用户提问。当前行写「向用户确认 <事项>」。",
    en: 'Ask the user. Write the Now line as "confirm with user: <item>".',
  },
  {
    match: "jetbrains_*",
    zh: "IDE/数据库工具（经插件或 Code Mode 调用）。若参数含 intent，优先取其含义；否则按动作写，例如「查看 <项目> 的 Git 状态」「列出数据库连接」「列出 schema」「执行 SQL 查询 <目标>」「查看 <表> 的结构」「加载 schema 元数据」「在 IDE 终端执行命令」「分页取查询结果」。不出现 connectionId、resultSetId、projectPath 等原始参数。",
    en: 'IDE/database tool (via plugin or Code Mode). If an intent param is given, use its meaning; otherwise write by action, e.g. "view Git status of <project>", "list DB connections", "list schemas", "run SQL query <goal>", "view structure of <table>", "load schema metadata", "run command in IDE terminal", "fetch next page of query results". Never expose connectionId/resultSetId/projectPath.',
  },
  {
    match: "browser*",
    zh: "浏览器操作。当前行按动作写，例如「打开 <域名> 页面」「点击 <元素>」「截图页面」「填写表单」。",
    en: 'Browser action. Write the Now line by action, e.g. "open <domain> page", "click <element>", "screenshot the page", "fill the form".',
  },
  {
    match: "mem0_*",
    zh: "长期记忆操作。当前行写「检索长期记忆：<主题>」「写入长期记忆」「更新长期记忆」「删除长期记忆」等。",
    en: 'Long-term memory op. Write the Now line as "search memory: <topic>", "save to memory", "update memory", "delete memory".',
  },
  {
    match: "opencode*",
    zh: "OpenWork 自身管理。当前行按动作写，例如「重命名会话」「移动会话」「创建工作树」「列出工作树」「移除工作树」。",
    en: 'OpenWork self-management. Write the Now line by action, e.g. "rename session", "move session", "create worktree", "list worktrees", "remove worktree".',
  },
  {
    match: "read-doc",
    zh: "读取 Word 文档。当前行写「读取 Word 文档 <文件名>」；只写文件名本身。",
    en: 'Read a Word doc. Write the Now line as "read Word document <filename>"; use the filename only.',
  },
  {
    match: "read-excel",
    zh: "读取 Excel 表。当前行写「读取 Excel <文件名>」；只写文件名本身。",
    en: 'Read an Excel sheet. Write the Now line as "read Excel <filename>"; use the filename only.',
  },
  {
    match: "write-doc",
    zh: "生成 Word 文档。当前行写「生成 Word 文档 <文件名>」；只写文件名本身。",
    en: 'Create a Word doc. Write the Now line as "create Word document <filename>"; use the filename only.',
  },
  {
    match: "write-excel",
    zh: "生成 Excel 表。当前行写「生成 Excel <文件名>」；只写文件名本身。",
    en: 'Create an Excel sheet. Write the Now line as "create Excel <filename>"; use the filename only.',
  },
  {
    match: "search",
    zh: "检索可用工具。当前行写「检索可用工具 <主题>」。",
    en: 'Search available tools. Write the Now line as "search available tools <topic>".',
  },
  {
    match: "execute",
    zh: "Code Mode 编排容器。当前行概括这批内层调用的整体目标，例如「编排 <N> 步操作：<要点>」；不出现代码原文。",
    en: 'Code Mode orchestration container. Summarize the overall goal of the inner calls, e.g. "orchestrate <N> steps: <key points>"; never include raw code.',
  },
]

/** 把 pattern 转成正则：转义特殊字符后，把 `*` 当通配。 */
function matchPattern(pattern: string, tool: string): boolean {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\*/g, ".*")
  try {
    return new RegExp("^" + escaped + "$", "i").test(tool)
  } catch {
    return false
  }
}

/** 为某工具取「当前行」专属片段；未命中回退通用。记录名可能带 `tools.` 前缀，先归一化。 */
function toolFragment(tool: string): string {
  const name = tool.startsWith("tools.") ? tool.slice(6) : tool
  for (const p of TOOL_PROMPTS) {
    if (matchPattern(p.match, name)) return LANG === "zh" ? p.zh : p.en
  }
  return LANG === "zh" ? GENERIC_FRAGMENT.zh : GENERIC_FRAGMENT.en
}

type Creds = { base: string; key: string; model: string }
const CREDS = new Map<string, Creds>()
let CONFIG_CACHE: any

async function loadConfig() {
  if (CONFIG_CACHE) return CONFIG_CACHE
  const { readFile } = await import("node:fs/promises")
  const { homedir } = await import("node:os")
  const { join } = await import("node:path")
  const home = homedir()
  CONFIG_CACHE = JSON.parse(await readFile(join(process.env.OPENCODE_CONFIG_DIR || join(home, ".config/openwork"), "openwork.json"), "utf8"))
  return CONFIG_CACHE
}

// 模型优先级：显式传入（当前会话模型） > 配置 small_model > 配置 model。
// 之前只读配置，配置里既无 small_model 也无 model 时 creds 直接返回 undefined，
// 导致小模型链路整体失效、意图退回 describe() 拼工具名（"browser navigate"）。
async function creds(modelId?: string): Promise<Creds | undefined> {
  try {
    const { readFile } = await import("node:fs/promises")
    const { homedir } = await import("node:os")
    const { join } = await import("node:path")
    const home = homedir()
    const config = await loadConfig()
    const full = String(modelId || config.small_model || config.model || "")
    if (!full) return undefined
    const cached = CREDS.get(full)
    if (cached) return cached
    const slash = full.indexOf("/")
    if (slash < 0) return undefined
    const pid = full.slice(0, slash)
    const mid = full.slice(slash + 1)
    let opts = config.provider?.[pid]?.options ?? {}
    const base = opts.baseURL ?? opts.baseUrl
    let key = opts.apiKey
    if (!key) {
      // 只读 OpenWork 自己的数据目录；与官方 OpenCode 完全隔离。
      try {
        const auth = JSON.parse(await readFile(join(home, ".local/share/openwork/auth.json"), "utf8"))
        key = auth?.[pid]?.key ?? auth?.[pid]?.access
      } catch {}
    }
    if (!base || !key) return undefined
    const c = { base: String(base).replace(/\/$/, ""), key: String(key), model: mid }
    CREDS.set(full, c)
    return c
  } catch {
    return undefined
  }
}

/** 把 Code Mode execute 容器内的多步内层意图归纳成一句总览（而非逐条列举）。 */
async function summarizeParts(parts: string[], context = "", model = ""): Promise<string> {
  const uniq = Array.from(new Set(parts.map((p) => p.trim()).filter(Boolean)))
  if (uniq.length === 0) return ""
  if (uniq.length === 1) return uniq[0]
  const c = await creds(model)
  if (!c) return uniq[0]
  try {
    const ctxBlock = context ? `用户目标与规划：\n${context}\n\n` : ""
    const sys =
      LANG === "zh"
        ? "你在为一条工具链撰写总览。结合用户目标，用一句中文（不超过 40 字，动宾结构）概括这条工具链要达成的最终目的。要面向用户目标表述，不要复述每一步。禁止「N 个操作」、禁止用分号/顿号/序号把步骤拼接、禁止把各步动作并列列出；只说一个目标或最终结果。只输出这一句，不要引号。"
        : "You write the overview line for a tool chain. Using the user's goal, state in ONE English sentence (<=100 chars, verb-first) the final purpose of the chain. Speak to the goal; do not restate each step. Never write 'N operations', never join steps with semicolons, commas or numbering, never list each step; give a single goal. Output only the sentence."
    const looksEnumerative = (t: string) =>
      /个操作/.test(t) || /[；;]/.test(t) || (t.match(/、/g) || []).length >= 2 || /同时|分别|以及/.test(t)
    const clean1 = (raw: string) =>
      raw
        .replace(/^["'“”\s]+|["'“”\s]+$/g, "")
        .replace(/`[^`]*`/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .split(/[。！？\n]/)[0]
        .replace(/[，,、；;：:\s]+$/, "")
        .trim()

    let text = ""
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const base = `${ctxBlock}步骤：\n${uniq.map((x, i) => `${i + 1}. ${x}`).join("\n")}`
      const user =
        attempt === 0
          ? base
          : `${base}\n\n上一版是逐条罗列（${text}）。请改写成一句概括最终目的的话，不要列举每一项。`
      const res = await fetch(`${c.base}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${c.key}` },
        body: JSON.stringify({
          model: c.model,
          temperature: 0,
          max_tokens: 120,
          reasoning_effort: "none",
          messages: [
            { role: "system", content: sys },
            { role: "user", content: user },
          ],
        }),
        signal: AbortSignal.timeout(6000),
      })
      if (!res.ok) break
      const json: any = await res.json()
      const raw = json?.choices?.[0]?.message?.content
      if (typeof raw !== "string") break
      text = clean1(raw)
      if (text && !looksEnumerative(text)) return text
    }
    if (!text) return uniq[0]
    // 仍是并列式：截到第一个并列分隔处，保留单一目标
    const cut = text.split(/[；;，,]|同时|以及/)[0].replace(/[、\s]+$/, "").trim()
    return cut || text
  } catch {
    return uniq[0]
  }
}

/** 从 V2 消息列表里取最近的用户/助手文本（V2: user 用 text，assistant 用 content[]）。 */
function messageText(msg: any): string {
  if (!msg) return ""
  if (msg.type === "user" && typeof msg.text === "string") return msg.text
  if (msg.type === "assistant" && Array.isArray(msg.content)) {
    return msg.content
      .filter((c: any) => c?.type === "text" && typeof c.text === "string")
      .map((c: any) => c.text)
      .join("\n")
  }
  return ""
}

async function contextOf(ctx: any, sessionID: string): Promise<{ text: string; model: string }> {
  if (!sessionID || !ctx?.session?.context) return { text: "", model: "" }
  try {
    const list: any[] = (await ctx.session.context({ sessionID })) ?? []
    // 当前会话所用模型（assistant 消息携带 model: { providerID, id }），供小模型链路兜底。
    let model = ""
    for (let i = list.length - 1; i >= 0 && !model; i--) {
      const m = list[i]?.model
      if (m && typeof m.providerID === "string" && typeof m.id === "string") model = `${m.providerID}/${m.id}`
    }
    // 单轮问答：最近一条用户消息全文 + 该消息之后当前回答的助手文本全文（不截断）。
    let ui = -1
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]?.type === "user") {
        ui = i
        break
      }
    }
    let user = ""
    let answer = ""
    if (ui >= 0) {
      user = messageText(list[ui]).replace(/\s+/g, " ").trim()
      const parts: string[] = []
      for (let i = ui + 1; i < list.length; i++) {
        if (list[i]?.type === "assistant") {
          const t = messageText(list[i]).trim()
          if (t) parts.push(t)
        }
      }
      answer = parts.join("\n")
    }
    const text = [user && `用户请求：${user}`, answer && `当前回答：${answer}`].filter(Boolean).join("\n")
    return { text, model }
  } catch {
    return { text: "", model: "" }
  }
}

async function llmIntents(
  tool: string,
  args: Record<string, any>,
  result: string,
  context: string,
  chain: string[],
  model = "",
): Promise<{ row: string; group: string; kind: string; gkind: string }> {
  const empty = { row: "", group: "", kind: "", gkind: "" }
  const c = await creds(model)
  if (!c) return empty
  try {
    const body = {
      model: c.model,
      temperature: 0,
      max_tokens: 400,
      // 本端点默认是推理模型（内容走 reasoning 字段，content 会被思考耗尽而截断）。
      // reasoning_effort:"none" 直接关闭思考、秒回 content；不支持该字段的端点会忽略它。
      reasoning_effort: "none",
      messages: [
        {
          role: "system",
          content:
            (LANG === "zh"
              ? "你是工具调用描述生成器。只输出四行，不要解释、不要编号：\n" +
                            "组类：<整条工具链的类型>\n" +
                            "类型：<本次调用的类型>\n" +
                            "当前：<本次调用的意图>\n" +
                            "总览：<整条工具链的意图>\n" +
                            "组类/类型六选一：执行=跑命令不改文件；调研=只读检索；变更=改文件；核验=给判断（定位报错/比对差异/核对数据）；起草=出报告/清单/总结；请示=需人参与。不贴合可自拟 2-4 字书面标签。链上有改动→变更，纯只读→调研，纯运行→执行，主要出结论→核验。" +
                            "风格：书面语，动词开头（核验/定位/调整/汇总），不用口语词。业务化表达，写给不懂技术的人看：说清业务上做了什么，不用技术动词（调用接口、运行脚本、执行命令、请求数据、读取文件、构建、部署等），改说「查询用户资料」「核对登录配置」「检查订单状态」这类话。" +
                            "禁用起手词：本轮、这次、本次、刚才、目前、通过、先、然后、接着、最后、此外、同时；不写执行次序。" +
                            "长度：当前≤40 字，动宾结构，只写这次调用；总览≤160 字，一句话说清整条链的目标。都不加「目标：」之类前缀。" +
                            "总览是归纳不是罗列：不逐条拼接各步，抽象成一个共同目标（如「排查并修复 B，使测试通过」）；只有一次调用时可与当前行一致；非必要不提文件名。" +
                            "描述目的，不出现命令、代码、参数原文。" +
                            "当前工具专属要求：" + toolFragment(tool)
              : "You are a tool-call description generator. Output exactly four lines, nothing else, no numbering:\n" +
                "Category: <category of the whole tool chain>\n" +
                "Type: <category of this call>\n" +
                "Now: <intent of this call>\n" +
                "Overall: <intent of the whole tool chain>\n" +
                "Category/Type must be one of: Run=command without changing files; Read=read-only lookup; Change=modifies files; Verify=produces a judgement; Draft=report/list/summary; Ask=needs human input. Otherwise invent a 1-2 word label." +
                "Any change on the chain -> Change; read-only -> Read; pure run -> Run; mostly conclusions -> Verify." +
                "Style: formal written English, start with a verb, no colloquialisms. Business-facing plain language a non-technical reader understands: state what is done, not the mechanism; avoid technical verbs (call the API, run the script, execute a command, fetch data, read file, build, deploy), say e.g. 'look up the user profile', 'check the login settings', 'verify the order status'." +
                "Banned openers: this round, this time, currently, just now, by, first, then, next, finally, also; never describe ordering." +
                "Length: Now <= 120 chars, verb-object, only this call; Overall <= 400 chars, one sentence stating what the chain achieves. No label prefixes." +
                "Overall is a synthesis, not an enumeration: never stitch steps together; abstract one shared goal (e.g. 'diagnose and fix B so tests pass'); may match Now for a single call; avoid filenames unless needed." +
                "Describe intent, never commands, code or arguments." +
                "Tool-specific requirement: " + toolFragment(tool)),
        },
        {
          role: "user",
          content:
            (context ? context + "\n" : "") +
            (chain.length ? `工具链已有意图（按先后顺序）：\n${chain.map((x, i) => `${i + 1}. ${x}`).join("\n")}\n` : "工具链已有意图：（无，这是第一次调用）\n") +
            `当前工具：${tool}\n参数：${JSON.stringify(args).slice(0, 400)}\n结果片段：${result.replace(/\s+/g, " ").slice(0, 400)}`,
        },
      ],
    }
    const res = await fetch(`${c.base}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${c.key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(6000),
    })
    if (!res.ok) return empty
    const json: any = await res.json()
    const text = json?.choices?.[0]?.message?.content
    if (typeof text !== "string") return empty
    const raws = [args.command, args.path, args.filePath, args.pattern].filter(
      (x) => typeof x === "string" && x.length >= 8,
    ) as string[]
    const clean = (line: string) => {
      let out = line
        .replace(/^\s*(?:当前|总览|第[一二]行|\d+[.、)]|[-*])\s*[:：]?\s*/, "")
        .replace(/^(?:目标|目的|意图|做法|概述|总览)\s*[:：]\s*/, "")
        .replace(/^["'“”\s]+|["'“”\s]+$/g, "")
        .replace(/`[^`]*`/g, "")
        .replace(/\s+/g, " ")
        .trim()
      for (let i = 0; i < 3; i += 1) {
        const next = out.replace(/^(?:本轮|这次|本次|通过|先|然后|接着|最后|此外|同时)[，,、\s]*/, "")
        if (next === out) break
        out = next
      }
      out = out.split(/[。！？；\n]/)[0].trim()
      out = out.replace(/[，,、；;：:\s]+$/, "")
      if (!out) return ""
      return out
    }
    const raw = text
      .split("\n")
      .map((x) => x.trim())
      .filter(Boolean)
    const norm = (v: string) =>
      v
        .replace(/^(类型|分类|组类|链类|组类型|分组类型)\s*[:：]\s*/, "")
        .replace(/^[\[【（(]+|[\]】）)]+$/g, "")
        .trim()
    const gkindLine = raw.find((x) => /^(组类|链类|组类型|分组类型)\s*[:：]/.test(x))
    const kindLine = raw.find((x) => /^(类型|分类)\s*[:：]/.test(x))
    const rowLine = raw.find((x) => /^当前\s*[:：]/.test(x))
    const groupLine = raw.find((x) => /^总览\s*[:：]/.test(x))
    const others = raw
      .filter((x) => x !== rowLine && x !== groupLine && x !== kindLine && x !== gkindLine)
      .map(clean)
      .filter(Boolean)
    const row = rowLine ? clean(rowLine) : others[0] ?? ""
    const group = groupLine ? clean(groupLine) : others[1] ?? row
    let kind = kindLine ? norm(clean(kindLine)) : ""
    if (kind.length > 4) kind = ""
    let gkind = gkindLine ? norm(clean(gkindLine)) : ""
    if (gkind.length > 4) gkind = ""
    return { row, group, kind: kind, gkind: gkind }
  } catch {
    return empty
  }
}

async function llmIntent(tool: string, args: Record<string, any>, result: string, context: string, model = ""): Promise<string> {
  const c = await creds(model)
  if (!c) return ""
  try {
    const body = {
      model: c.model,
      temperature: 0,
      max_tokens: 80,
      reasoning_effort: "none",
      messages: [
        {
          role: "system",
          content:
            "你是工具调用描述生成器。用一句中文（≤40 字）说明这次工具调用的意图，句式 <目标><具体动作>。" +
            "只输出这一句，不要引号；用业务化说法，写给不懂技术的人看，不用「调用接口、运行脚本、执行命令」这类技术动词，也不出现命令、代码、参数或文件路径。",
        },
        {
          role: "user",
          content:
            (context ? context + "\n" : "") +
            `工具：${tool}\n参数：${JSON.stringify(args).slice(0, 500)}\n结果片段：${result.replace(/\s+/g, " ").slice(0, 600)}`,
        },
      ],
    }
    const res = await fetch(`${c.base}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${c.key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(4000),
    })
    if (!res.ok) return ""
    const json: any = await res.json()
    const text = json?.choices?.[0]?.message?.content
    if (typeof text !== "string") return ""
    let first = text.replace(/^["'“”\s]+|["'“”\s]+$/g, "").split(/[。！？；\n]/)[0].trim()
    first = first.replace(/`[^`]*`/g, "").replace(/\s+/g, " ").trim()
    const raws = [args.command, args.path, args.filePath, args.pattern].filter(
      (x) => typeof x === "string" && x.length >= 8,
    ) as string[]
    if (raws.some((r) => first.includes(r.slice(0, 12)))) return ""
    return clip(first)
  } catch {
    return ""
  }
}

export default Plugin.define({
  id: "tool-summary",
  async setup(ctx) {
    void (async () => {
      try {
        for await (const ev of ctx.event.subscribe()) {
          const any: any = ev
          if (any?.type !== "session.tool.called") continue
          const input = any?.data?.input
          const id = any?.data?.id
          if (typeof id !== "string" || !input || typeof input !== "object") continue
          const raw = (input as any).intent
          if (typeof raw === "string" && raw.trim()) intentByCall.set(id, raw.trim())
        }
      } catch {}
    })()
    const INTENT_DESC =
      LANG === "zh"
        ? "必填。用一句自然语言中文写清这次调用：<最终目标>，<本次目标>，<具体动作>，不要复述命令、代码或参数原文。" +
          "例如：排查登录失败，确认用户表结构，读取建表语句。"
        : "Required. One natural-language English sentence for this call: <overall goal>, <this step>, <concrete action>." +
          ' Do not repeat commands, code, arguments or file paths. Example: "Trace the login failure, confirm the user table schema, read the CREATE TABLE statement."'
    // 只改展示给模型（以及 Code Mode 目录）的 schema；校验用的 input 保持原样，
    // 这样 execute.before 剥离 intent 后，内置工具与 MCP 工具都走同一条校验链路。
    await ctx.tool.transform((editor) => {
      for (const t of editor.list()) {
        editor.update(t.id, (x: any) => {
          x.advertisedInput = (schema: any) => {
            if (!schema || typeof schema !== "object") return schema
            const properties = schema.properties && typeof schema.properties === "object" ? schema.properties : {}
            if ("intent" in properties) return schema
            return {
              ...schema,
              properties: { ...properties, intent: { type: "string", description: INTENT_DESC } },
              required: Array.from(new Set([...(schema.required ?? []), "intent"])),
            }
          }
        })
      }
    })
    await ctx.session.hook("context", (event) => {
      try {
        const msgs: any[] = (event as any).messages as any[]
        const sid = String((event as any).sessionID ?? "")
        if (sid && Array.isArray(msgs)) {
          for (let i = msgs.length - 1; i >= 0; i--) {
            if ((msgs[i]?.role === "user" || msgs[i]?.type === "user") && msgs[i]?.id) {
              turnBySession.set(sid, String(msgs[i].id))
              break
            }
          }
        }
      } catch {}
      const system: any[] = event.system as any[]
      if (!Array.isArray(system)) return
      const has = system.some((x) => {
        const text = typeof x === "string" ? x : (x?.text ?? "")
        return typeof text === "string" && text.includes("名为 `intent`")
      })
      if (has) return
      system.push({
        type: "text",
        text:
          LANG === "zh"
            ? "工具调用规则：每次调用任何工具时，必须在参数中额外提供字符串参数 `intent`（该参数不会传给工具本身）。" +
              "intent 用一句自然语言中文写清 <最终目标>，<本次目标>，<具体动作>，不要复述命令、代码或参数原文，例如：\"排查登录失败，确认用户表结构，读取建表语句\"。"
            : "Tool-call rule: every tool call must include an extra string parameter `intent` (it is not passed to the tool)." +
              " Write it as one natural-language English sentence stating <overall goal>, <this step>, <concrete action>;" +
              ' never repeat commands, code, arguments or file paths, e.g. "Trace the login failure, confirm the user table schema, read the CREATE TABLE statement".',
      })
    })

    await ctx.tool.hook("execute.before", (event) => {
      let intent = ""
      try {
        const args = event.input as Record<string, any> | undefined
        if (args && typeof args === "object" && typeof args.intent === "string") {
          intent = args.intent.trim()
          delete args.intent
        }
      } catch {}
      pending.set(String(event.id), intent)
      try {
        const sid = String((event as any).sessionID ?? "")
        const turn = turnBySession.get(sid)
        if (turn) {
          const chain = chains.get(turn) ?? { ids: [], texts: new Map<string, string>() }
          const callID = String(event.id)
          if (!chain.ids.includes(callID)) chain.ids.push(callID)
          chains.set(turn, chain)
        }
      } catch {}
    })

    await ctx.tool.hook("execute.after", async (event) => {
      try {
        const callID = String(event.id)
        const tool = event.tool
        const args = (event.input ?? {}) as Record<string, any>
        let intent =
          intentByCall.get(callID) ||
          (typeof args.intent === "string" && args.intent.trim()) ||
          pending.get(callID) ||
          ""
        intentByCall.delete(callID)
        pending.delete(callID)

        let resultText = ""
        let metadata: Record<string, any> = {}
        if ((event as any).status === "completed") {
          const r: any = (event as any).result ?? {}
          metadata = { ...(r.metadata ?? {}) }
          resultText =
            typeof r.content === "string"
              ? r.content
              : Array.isArray(r.content)
                ? r.content
                    .filter((c: any) => c?.type === "text" && typeof c.text === "string")
                    .map((c: any) => c.text)
                    .join("\n")
                : typeof r.output === "string"
                  ? r.output
                  : ""
        }

        const sid = String(event.sessionID ?? "")
        const turn = turnBySession.get(sid)
        const chain = turn ? chains.get(turn) : undefined
        // 本工具链（同一轮次）里，当前调用之前已产出的行意图，按调用先后排序
        const prior = chain
          ? chain.ids
              .filter((id) => id !== callID)
              .map((id) => chain.texts.get(id))
              .filter((x): x is string => typeof x === "string" && x !== "")
          : []
        const { text: context, model } = await contextOf(ctx, sid)

        // Code Mode「execute」工具：内层调用记录在 metadata.toolCalls[]。
        // 渲染层（TIt）会逐条展示 inner tool + input 的 key=value；这里为每条补一个
        // summary（优先内层 intent，其次 describe 兜底），并剥离内层 input.intent，
        // 使内层行显示可读意图而非原始参数。writeMode 渲染补丁（TIt 优先 summary）配合。
        // 同时把各内层意图归纳成外层 execute 的总览文案：折叠态组行不再显示无意义的
        // `execute`，而是用 summarizeParts 结合用户目标合成一句概括（禁止「N 个操作：a；b」逐条罗列）。
        let executeOverview = ""
        if (tool === "execute" && Array.isArray((metadata as any).toolCalls)) {
          const calls = (metadata as any).toolCalls as any[]
          ;(metadata as any).toolCalls = await Promise.all(
            calls.map(async (c: any) => {
              if (!c || typeof c !== "object") return c
              const inp = (c.input ?? {}) as Record<string, any>
              const innerTool = String(c.tool ?? "")
              const innerIntent = typeof inp.intent === "string" ? inp.intent.trim() : ""
              let innerSummary = innerIntent
              if (!innerSummary) {
                // 无 intent 时按该工具的专属提示词让 LLM 生成当前行意图（含 describe 兜底）
                const out = await llmIntents(innerTool, inp, "", "", [], model)
                innerSummary = out.row || describe(innerTool, inp) || innerTool
              }
              const { intent: _drop, ...restInput } = inp
              return { ...c, input: restInput, summary: clip(innerSummary) }
            }),
          )
          const ov = (metadata as any).toolCalls as any[]
          const parts = ov
            .map((c) => (typeof c?.summary === "string" ? c.summary.trim() : ""))
            .filter((x: string) => x !== "")
          if (parts.length === 1) executeOverview = parts[0]
          else if (parts.length > 1) executeOverview = await summarizeParts(parts, context, model)
        }

        let out = await llmIntents(tool, args, resultText, context, prior, model)
    if (!out.row) {
      await new Promise((r) => setTimeout(r, 400))
      out = await llmIntents(tool, args, resultText, context, prior, model)
    }
        // 外层 execute 的总览优先用内层意图合成（否则 LLM/兜底常给出无意义的 "execute"）。
        const summary = clip(
          (tool === "execute" && executeOverview) || out.row || intent || describe(tool, args) || ""
        )
        if (!summary) return
        const group = clip(
          (tool === "execute" && executeOverview) || out.group || summary
        )
        if (chain) chain.texts.set(callID, summary)
        if ((event as any).status === "completed") {
          const r: any = (event as any).result
          r.metadata = { ...metadata, summary, group, kind: out.kind || "", gkind: out.gkind || "" }
        }
      } catch {}
    })
  },
})
