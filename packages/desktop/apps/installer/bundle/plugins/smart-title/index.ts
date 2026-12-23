/**
 * Local smart-title plugin (self-contained replacement for @hyakt/@tarquinen forks)
 * — OpenCode V2 版
 *
 * V1 → V2 迁移要点：
 *   - 入口改为 `export default Plugin.define({ id, setup })`
 *   - 客户端改为 `ctx.session.*`，参数扁平化（`{ sessionID }` 而非 `{ path: { id } }`）
 *   - 事件由 `event: hook` 改为 `ctx.event.subscribe()`（AsyncIterable）
 *   - 主会话空闲由 `session.idle` / `session.status(idle)` 统一为 `ctx.session.hook("experimental.idle")`
 *
 * - Counts idle events per session, regenerates the title every round (everyRound)
 *   or every N idles (updateThreshold).
 * - Combines with the built-in SessionTitle generator (2.2.6+):
 *     * On the FIRST idle turn, if the built-in generator already titled the session
 *       (real, non-placeholder title, no MARK), the plugin ADOPTS it: keeps the title
 *       text and only appends the MARK — no duplicate LLM call. If the title is still
 *       the placeholder (`New session - <ISO>`) or empty, the plugin generates its own
 *       marked title.
 *     * title ends with MARK  -> plugin owns it -> regenerate per threshold (keep MARK)
 *     * title without MARK for a session already claimed -> the user removed the MARK
 *       -> stop touching that session permanently
 * - Compression (a `compaction` message in the session, or a compaction event)
 *   permanently stops auto-renaming AND strips the MARK from the title.
 * - Ownership: the MARK inside the title is the primary record; a small state file
 *   (~/.config/opencode/smart-title-state.json) remembers which sessions the plugin
 *   marked and which were declared user-named, so a manual rename (mark removal)
 *   is still honoured after a restart, and old untitled/unmarked sessions are not
 *   re-adopted. Only young unmarked sessions (age <= adoptWindowMinutes) are adopted.
 * - Generates via a temporary child session (parentID), so it works with any configured provider.
 * - Logs to ~/.config/opencode/logs/smart-title/custom-YYYY-MM-DD.log
 *
 * Config: ~/.config/opencode/smart-title.jsonc
 */
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync } from "fs"
import { join } from "path"
import { homedir } from "os"
import { Plugin } from "@opencode/plugin"

const CONFIG_DIR = process.env.OPENCODE_CONFIG_DIR || join(homedir(), ".config", "opencodework")
const CONFIG_FILE = join(CONFIG_DIR, "smart-title.jsonc")
const LOG_DIR = join(CONFIG_DIR, "logs", "smart-title")

/** 归属标记：自动生成标题的末尾后缀。持久地写在标题里，进程/服务重启后依然存在。 */
const MARK = "⟡"
const MARK_SUFFIX = ` ${MARK}`

const DEFAULT_PROMPT = `You are a title generator. Output ONLY the title, nothing else.
- One single line, <= 50 characters
- Same language as the conversation
- No quotes, no explanations, no trailing period
- Focus on the main topic the user would search for`

type Config = {
  enabled: boolean
  debug: boolean
  updateThreshold: number
  everyRound: boolean
  model?: string
  prompt?: string
  maxMessages: number
  maxCharsPerMessage: number
  includeFirstUser: boolean
  /** 首次见到未标记会话时，仅在会话创建后 N 分钟内才接管；更老的视为用户自命名 */
  adoptWindowMinutes: number
}

function stripJsonComments(s: string) {
  let out = ""
  let inStr = false
  let inLine = false
  let inBlock = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    const n = s[i + 1]
    if (inLine) {
      if (c === "\n") {
        inLine = false
        out += c
      }
      continue
    }
    if (inBlock) {
      if (c === "*" && n === "/") {
        inBlock = false
        i++
      }
      continue
    }
    if (inStr) {
      out += c
      if (c === "\\") {
        out += n ?? ""
        i++
      } else if (c === '"') inStr = false
      continue
    }
    if (c === '"') {
      inStr = true
      out += c
      continue
    }
    if (c === "/" && n === "/") {
      inLine = true
      i++
      continue
    }
    if (c === "/" && n === "*") {
      inBlock = true
      i++
      continue
    }
    out += c
  }
  return out
}

function loadConfig(): Config {
  const base: Config = {
    enabled: true,
    debug: false,
    updateThreshold: 5,
    everyRound: false,
    maxMessages: 30,
    maxCharsPerMessage: 1500,
    includeFirstUser: true,
    adoptWindowMinutes: 60,
  }
  try {
    if (!existsSync(CONFIG_FILE)) return base
    const raw = readFileSync(CONFIG_FILE, "utf8")
    const parsed = JSON.parse(stripJsonComments(raw).replace(/,(\s*[}\]])/g, "$1"))
    return {
      enabled: parsed.enabled ?? base.enabled,
      debug: parsed.debug ?? base.debug,
      updateThreshold: Number(parsed.updateThreshold) > 0 ? Number(parsed.updateThreshold) : base.updateThreshold,
      everyRound: parsed.everyRound === false ? false : base.everyRound,
      model: typeof parsed.model === "string" ? parsed.model : undefined,
      prompt: typeof parsed.prompt === "string" ? parsed.prompt : undefined,
      maxMessages: Number(parsed.maxMessages) > 0 ? Number(parsed.maxMessages) : base.maxMessages,
      maxCharsPerMessage:
        Number(parsed.maxCharsPerMessage) > 0 ? Number(parsed.maxCharsPerMessage) : base.maxCharsPerMessage,
      includeFirstUser: parsed.includeFirstUser === false ? false : base.includeFirstUser,
      adoptWindowMinutes:
        Number(parsed.adoptWindowMinutes) > 0 ? Number(parsed.adoptWindowMinutes) : base.adoptWindowMinutes,
    }
  } catch {
    return base
  }
}

/** 标题是否带归属标记 */
function hasMark(title: string | undefined | null): boolean {
  if (typeof title !== "string") return false
  return title.trimEnd().endsWith(MARK)
}

/** 去掉可能存在的归属标记，得到纯标题文本 */
function stripMark(title: string | undefined | null): string {
  if (typeof title !== "string") return ""
  let t = title.trimEnd()
  if (t.endsWith(MARK)) t = t.slice(0, -MARK.length).trimEnd()
  return t
}

/** 给标题加上归属标记（先剥离旧标记，避免重复） */
function withMark(title: string): string {
  return `${stripMark(title)}${MARK_SUFFIX}`
}

/** 内置 SessionTitle 生成器的占位标题（尚未真正命名） */
const FALLBACK_RE = /^(New session|Child session) - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
function isFallbackTitle(title: string | undefined | null): boolean {
  if (typeof title !== "string") return true
  const t = title.trim()
  return t.length === 0 || FALLBACK_RE.test(t)
}

function makeLogger(debug: boolean) {
  const file = () => {
    const d = new Date().toISOString().slice(0, 10)
    return join(LOG_DIR, `custom-${d}.log`)
  }
  const write = (level: string, component: string, message: string, data?: unknown) => {
    if (level === "DEBUG" && !debug) return
    try {
      if (!existsSync(LOG_DIR)) mkdirSync(LOG_DIR, { recursive: true })
      const line = JSON.stringify({ ts: new Date().toISOString(), level, component, message, data })
      appendFileSync(file(), line + "\n")
    } catch {
      /* never break the plugin */
    }
  }
  return {
    info: (c: string, m: string, d?: unknown) => write("INFO", c, m, d),
    debug: (c: string, m: string, d?: unknown) => write("DEBUG", c, m, d),
    error: (c: string, m: string, d?: unknown) => write("ERROR", c, m, d),
  }
}

/** V2 消息：user 用 text，assistant 用 content[] */
function textOf(msg: any): string {
  if (!msg) return ""
  if (typeof msg.text === "string") return msg.text.trim()
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((c: any) => c?.type === "text" && typeof c.text === "string")
      .map((c: any) => c.text)
      .join("\n")
      .trim()
  }
  return ""
}

function parseModel(spec?: string): { providerID: string; id: string } | undefined {
  if (!spec) return undefined
  const i = spec.indexOf("/")
  if (i <= 0) return undefined
  return { providerID: spec.slice(0, i), id: spec.slice(i + 1) }
}

export default Plugin.define({
  id: "smart-title",
  async setup(ctx) {
    const config = loadConfig()
    if (!config.enabled) return
    const log = makeLogger(config.debug)

    // sessionID -> 上次生成标题时的用户轮次（进程内；仅用于节流，重启后按首轮重新触发一次，无害）
    const lastRegenTurns = new Map<string, number>()
    const lastSeenMsg = new Map<string, string>()
    // 本进程内已认领（写过标记）的会话：认领后标记消失 = 用户改名/删标记 → 永不再碰
    const claimed = new Set<string>()
    // 本进程内已判定压缩的会话：压缩后永不再认领（避免去标记后被当新会话重新认领）
    const compacted = new Set<string>()

    // ── 持久化归属状态 ────────────────────────────────────────────────
    // 标题里的 ⟡ 是主凭证，但仅靠它无法在重启后区分两种情况：
    //   (a) 用户手动删掉 ⟡（应当永久停止）
    //   (b) 本进程第一次见到的、内置标题器命名的老会话（不能覆盖用户可能自己起的名字）
    // 因此额外落一个状态文件：记录「哪些会话写过 ⟡」与「哪些已判定为用户自命名」。
    type Rec = { t?: string; owned?: boolean; stop?: boolean; at: number }
    const STATE_FILE = join(CONFIG_DIR, "smart-title-state.json")
    let state: Record<string, Rec> = {}
    try {
      if (existsSync(STATE_FILE)) {
        const parsed = JSON.parse(readFileSync(STATE_FILE, "utf8"))
        if (parsed && typeof parsed.sessions === "object" && parsed.sessions) state = parsed.sessions
      }
    } catch (e: any) {
      log.debug("state", "load failed", { error: e?.message ?? String(e) })
    }

    function saveState() {
      try {
        const now = Date.now()
        for (const id of Object.keys(state)) {
          if (now - (state[id]?.at ?? 0) > 120 * 24 * 3600_000) delete state[id]
        }
        const ids = Object.keys(state)
        if (ids.length > 2000) {
          ids.sort((a, b) => (state[a]?.at ?? 0) - (state[b]?.at ?? 0))
          for (const id of ids.slice(0, ids.length - 2000)) delete state[id]
        }
        writeFileSync(STATE_FILE, JSON.stringify({ v: 1, sessions: state }))
      } catch (e: any) {
        log.debug("state", "save failed", { error: e?.message ?? String(e) })
      }
    }

    /** 记录「插件拥有该会话标题」，并同步进程内 claimed */
    function own(sessionID: string, title: string) {
      const r = state[sessionID] ?? { at: 0 }
      r.t = title
      r.owned = true
      r.stop = false
      r.at = Date.now()
      state[sessionID] = r
      claimed.add(sessionID)
      saveState()
    }

    /** 永久停止管理该会话（持久化，重启后依然生效） */
    function stopManaging(sessionID: string, why: string, title?: string) {
      const r = state[sessionID] ?? { at: 0 }
      r.stop = true
      r.at = Date.now()
      if (typeof title === "string") r.t = title
      state[sessionID] = r
      saveState()
      log.info("skip", why, { sessionID, title })
    }

    const isStopped = (sessionID: string) => state[sessionID]?.stop === true
    const wasOwned = (sessionID: string) => claimed.has(sessionID) || state[sessionID]?.owned === true

    /** 会话已被压缩：剥离标题标记并放弃管理 */
    async function releaseCompacted(sessionID: string, source: string) {
      compacted.add(sessionID)
      if (!isStopped(sessionID)) {
        const r = state[sessionID] ?? { at: 0 }
        r.stop = true
        r.at = Date.now()
        state[sessionID] = r
        saveState()
      }
      try {
        const session: any = await ctx.session.get({ sessionID } as any)
        const title: string | undefined = session?.title
        if (hasMark(title)) {
          await ctx.session.update({ sessionID, title: stripMark(title) })
          log.info("release", "compacted, mark stripped, stop auto renaming", { sessionID, source })
        } else {
          log.debug("release", "compacted (no mark), skip", { sessionID, source })
        }
      } catch (e: any) {
        log.debug("release", "compacted release failed", { sessionID, error: e?.message ?? String(e) })
      }
    }

    log.info("init", "loaded", {
      threshold: config.everyRound ? 1 : config.updateThreshold,
      model: config.model ?? "(session default)",
      mark: MARK,
      directory: ctx.location?.directory,
    })

    async function listMessages(sessionID: string): Promise<any[]> {
      const list: any = (await ctx.session.context({ sessionID } as any)) ?? []
      return Array.isArray(list) ? list : []
    }

    async function buildContext(sessionID: string) {
      const msgs = (await listMessages(sessionID)).filter((m: any) => m?.type === "user" || m?.type === "assistant")

      const fmt = (m: any) => {
        const role = m.type === "user" ? "User" : "Assistant"
        const t = textOf(m)
        return t ? `${role}: ${t.slice(0, config.maxCharsPerMessage)}` : ""
      }

      const firstUser = config.includeFirstUser ? msgs.find((m: any) => m.type === "user" && textOf(m)) : undefined
      const firstText = firstUser ? fmt(firstUser) : ""

      const tail = msgs.filter((m: any) => m !== firstUser).slice(-config.maxMessages)
      const body = tail.map(fmt).filter(Boolean).join("\n\n")

      const parts = [firstText && `[开场]\n${firstText}`, body && (firstText ? `[最近对话]\n${body}` : body)].filter(
        Boolean,
      )
      const context = parts.join("\n\n")
      log.debug("context", "built", {
        sessionID,
        messages: tail.length + (firstUser ? 1 : 0),
        chars: context.length,
      })
      return context
    }

    async function regenerate(sessionID: string) {
      const t0 = Date.now()
      let childID: string | undefined
      try {
        const context = await buildContext(sessionID)
        if (!context) {
          log.info("regen", "no context, skip", { sessionID })
          return
        }
        const created: any = await ctx.session.create({ parentID: sessionID, title: "smart-title" } as any)
        childID = created?.id
        if (!childID) {
          log.error("regen", "child session create failed", { sessionID, created })
          return
        }
        log.debug("regen", "child created", { sessionID, childID })

        const model = parseModel(config.model)
        await ctx.session.prompt({
          sessionID: childID,
          text: `${config.prompt ?? DEFAULT_PROMPT}\n\n<conversation>\n${context}\n</conversation>\n\nOutput the title now:`,
          ...(model ? { model } : {}),
        } as any)

        const THINK_RE = new RegExp("<" + "think[^>]*>[\\s\\S]*?<" + "/think>", "gi")
        const clean = (s: string) =>
          s
            .replace(THINK_RE, "")
            .split("\n")
            .map((x: string) => x.trim().replace(/^["'#\-*\s]+|["'\s]+$/g, ""))
            .find((x: string) => x.length > 0) ?? ""

        const head = (config.prompt ?? DEFAULT_PROMPT).slice(0, 20)
        let raw = ""

        // 轮询子会话，直到 assistant 消息落库
        for (let i = 0; i < 20 && !raw; i++) {
          await new Promise((r) => setTimeout(r, 500))
          const list = await listMessages(childID)
          const assistant = list.filter((m: any) => m?.type === "assistant")
          const last = assistant[assistant.length - 1]
          const txt = textOf(last)
          if (txt && !txt.startsWith(head)) raw = clean(txt)
          if (i === 19) {
            log.debug("regen", "child messages", {
              total: list.length,
              assistants: assistant.length,
              preview: txt.slice(0, 80),
            })
          }
        }

        if (!raw) {
          log.error("regen", "empty title from model", { sessionID })
          return
        }
        const title = raw.length > 100 ? raw.slice(0, 97) + "..." : raw
        const marked = withMark(title)
        await ctx.session.update({ sessionID, title: marked })
        log.info("regen", "title updated", { sessionID, title: marked, ms: Date.now() - t0 })
      } catch (e: any) {
        log.error("regen", "failed", { sessionID, error: e?.message ?? String(e) })
      } finally {
        if (childID) {
          try {
            await ctx.session.remove({ sessionID: childID })
          } catch (e: any) {
            log.debug("regen", "child cleanup failed", { childID, error: e?.message ?? String(e) })
          }
        }
      }
    }

    async function handleIdle(sessionID: string, source: string) {
      let list: any[] = []
      try {
        list = await listMessages(sessionID)
      } catch (e: any) {
        log.debug("event", "message probe failed", { sessionID, error: e?.message ?? String(e) })
      }
      const lastMsgID = list[list.length - 1]?.id ?? ""
      if (lastMsgID && lastSeenMsg.get(sessionID) === lastMsgID) {
        log.debug("event", "duplicate idle ignored", { sessionID, source })
        return
      }
      if (lastMsgID) lastSeenMsg.set(sessionID, lastMsgID)
      log.debug("event", "idle", { sessionID, source })

      // 压缩 → 剥离标记并永久停止
      if (compacted.has(sessionID) || list.some((m: any) => m?.type === "compaction")) {
        await releaseCompacted(sessionID, "compaction message found")
        return
      }

      let session: any
      try {
        session = await ctx.session.get({ sessionID } as any)
      } catch (e: any) {
        log.debug("event", "session get failed", { sessionID, error: e?.message ?? String(e) })
        return
      }
      if (session?.parentID) {
        log.debug("event", "subagent session, skip", { sessionID })
        return
      }

      const title: string = typeof session?.title === "string" ? session.title : ""
      const hasOwnMark = hasMark(title)

      // 用户轮次
      const userTurns = list.filter((m: any) => m?.type === "user").length
      const step = config.everyRound ? 1 : Math.max(2, config.updateThreshold)
      const last = lastRegenTurns.get(sessionID)

      // 判定顺序：标记 → 已停止记录 → 曾拥有但标记丢失（用户改名）→ 首次见到（受限接管）
      if (hasOwnMark) {
        const r = state[sessionID]
        if (!r?.owned || r.t !== title || r.stop) own(sessionID, title)
        else claimed.add(sessionID)
      } else if (isStopped(sessionID)) {
        log.debug("skip", "session already stopped, ignore", { sessionID, title })
        return
      } else if (wasOwned(sessionID)) {
        // 曾写过 ⟡，现在标记没了 → 用户手动改名/删标记 → 永久停止（持久化，重启后依然生效）
        stopManaging(sessionID, "mark removed by user, stop auto renaming", title)
        return
      }

      if (!hasOwnMark) {
        // 首次见到、未认领、未停止：内置标题器（SessionTitle）通常已给出标题，直接接管——
        // 原样保留标题、仅追加归属标记，避免与内置器重复生成；若仍是占位则自行生成。
        // 不要求 userTurns<=1（首个 idle 可能迟到）；但只接管“年轻”会话：
        // 老会话未带标记时无法区分「内置器命名」与「用户自己改名」，一律视为用户自命名并停止。
        const created = Number((session as any)?.time?.created ?? 0)
        const ageMin = created > 0 ? (Date.now() - created) / 60_000 : Number.POSITIVE_INFINITY
        if (last !== undefined || ageMin > config.adoptWindowMinutes) {
          stopManaging(
            sessionID,
            "unmarked session out of adopt window, treat as user-named",
            title
          )
          return
        }
        const clean = stripMark(title)
        if (!isFallbackTitle(clean)) {
          try {
            const marked = withMark(clean)
            await ctx.session.update({ sessionID, title: marked })
            own(sessionID, marked)
            lastRegenTurns.set(sessionID, userTurns)
            log.info("count", "adopt unmarked session (first sight)", {
              sessionID,
              userTurns,
              title: clean,
              ageMin: Math.round(ageMin),
            })
          } catch (e: any) {
            log.debug("count", "adopt update failed", { sessionID, error: e?.message ?? String(e) })
          }
          return
        }
        own(sessionID, "")
        lastRegenTurns.set(sessionID, userTurns)
        log.info("count", "claim unmarked session (first sight, placeholder title)", { sessionID, userTurns })
        await regenerate(sessionID)
        return
      }

      // 有标记：归插件所有，按阈值更新
      if (last === undefined) {
        lastRegenTurns.set(sessionID, userTurns)
        log.info("count", "baseline set (owned)", { sessionID, userTurns, step })
        return
      }
      const due = userTurns - last >= step
      log.info("count", "idle turn", { sessionID, userTurns, last, step, due })
      if (!due) return
      log.info("count", "threshold reached", { sessionID, userTurns, last, step })
      lastRegenTurns.set(sessionID, userTurns)
      await regenerate(sessionID)
    }

    // 主会话即将空闲（V2 专用钩子，已排除子会话/中断等情形）
    await ctx.session.hook("experimental.idle", async (event) => {
      try {
        await handleIdle(String(event.sessionID), "experimental.idle")
      } catch (e: any) {
        log.error("event", "idle handler failed", { error: e?.message ?? String(e) })
      }
    })

    // 消费事件流：
    //   - compaction 事件 → 剥离标记并停止
    //   - session.updated/renamed → 若标题被人工改成不含标记 → 停止（删除已认领记录）
    void (async () => {
      try {
        for await (const ev of ctx.event.subscribe()) {
          try {
            const type = (ev as any)?.type
            if (typeof type === "string" && type.toLowerCase().includes("compact")) {
              const props: any = (ev as any)?.properties ?? {}
              const id = props.sessionID ?? props.info?.id ?? props.session?.id ?? (ev as any)?.data?.id
              if (typeof id === "string") await releaseCompacted(id, type)
              continue
            }
            if (type === "session.updated" || type === "session.renamed") {
              const info = (ev as any)?.properties?.info ?? (ev as any)?.properties?.session ?? (ev as any)?.data
              const id = info?.id
              if (!id || info?.parentID) continue
              const newTitle: string = typeof info?.title === "string" ? info.title : ""
              // 曾认领过、现在标记没了 → 用户改名/删标记 → 永久停止
              if (!compacted.has(id) && !hasMark(newTitle) && wasOwned(id)) {
                stopManaging(id, "mark removed by user (event), stop auto renaming", newTitle)
              }
            }
          } catch (e: any) {
            log.error("event", "handler failed", { error: e?.message ?? String(e) })
          }
        }
      } catch (e: any) {
        log.error("event", "subscribe failed", { error: e?.message ?? String(e) })
      }
    })()
  },
})
