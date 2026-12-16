/**
 * XMPP 带内注册（XEP-0077 In-Band Registration，需求五-v6）。
 *
 * 设计要点：
 * - 独立连接：注册用一条专用 WebSocket 短连接完成，不影响已登录会话
 *   （登录会话由 SDK 管理，本模块不触碰 SDK 状态）。
 * - 零依赖：不引 @xmpp/client（该依赖只声明在 fluux-sdk 包内）。注册流程
 *   只需要 stream 头 + 两个 IQ，用原生 WebSocket + DOMParser 即可完成。
 * - 地址约定：只填域名时默认走 5443 端口的 WebSocket（ejabberd 约定），
 *   依次尝试标准路径；完整 ws(s):// 地址原样优先，路径不对时自动补试同源
 *   标准路径（/ws ↔ /xmpp ↔ /xmpp-websocket），无需用户手改。
 *   v11.5：补上 /xmpp-websocket（Prosody 默认路径），并在注册结果里
 *   返回实际生效的 WebSocket 地址，登录表单直接复用，避免二次试错。
 *   v11.6：先对每个候选地址做一次 HTTP GET 预探测（ejabberd 的 http_ws
 *   处理器带 Access-Control-Allow-Origin: *，跨域 fetch 可读状态码），
 *   只对确认存在的路径发起 WebSocket 握手 —— 服务器明确返回 404 时不再
 *   开 socket（F12 里不再出现一串 404），并把每个候选的实际返回以
 *   details 列表带给 UI 直接展示：「服务器可达但路径不对」与「服务器
 *   不可达」从此在界面上就能区分，无需开控制台。
 *   v11.7：改用 RFC 7395 `<open/>` 帧协议。WebSocket 上的 XMPP 必须用
 *   自闭合 <open/> 元素开启流（经典未闭合 <stream:stream> 头在逐帧解析的
 *   服务端是 not-well-formed，ejabberd 直接回 <stream:error> 并断流 ——
 *   v11.6 用户在 supernode.kozow.com 上的真实故障，沙箱对比实验实锤）。
 *   同时：流错误（host-unknown / not-well-formed / policy-violation…）
 *   提取条件名后以非重试的 stream-error 码抛出，不再伪装成 network
 *   浪费其余候选；每次 WebSocket 尝试的结果（握手失败/断开/流错误）
 *   也并入 details 诊断表。
 * - 错误分类与 i18n 的 login.registerErrors.* 键一一对应。
 */

export const REGISTER_TIMEOUT_MS = 15000

export type XmppRegisterErrorCode =
  | 'malformed'
  | 'conflict'
  | 'not-acceptable'
  | 'not-allowed'
  | 'unavailable'
  | 'constraint'
  | 'timeout'
  | 'network'
  /** v11.6：HTTP GET 预探测全部无应答（WebSocket 也全部网络层失败） */
  | 'server-unreachable'
  /** v11.6：服务器可达，但所有候选 WebSocket 路径都被明确拒绝（404/410） */
  | 'ws-path-not-found'
  /** v11.7：服务器以 <stream:error> 明确拒绝注册流（条件名见 details） */
  | 'stream-error'
  | 'unknown'

/**
 * 携带分类错误码的注册失败（code 对应 i18n 键 login.registerErrors.<code>）。
 * details（v11.6）：逐候选地址的探测/连接结果（纯数据行，不参与翻译），
 * UI 直接展示，让用户不用开 F12 就能看到每个地址的实际返回。
 */
export class XmppRegisterError extends Error {
  code: XmppRegisterErrorCode
  details?: string[]
  constructor(code: XmppRegisterErrorCode, message?: string, details?: string[]) {
    super(message ?? code)
    this.name = 'XmppRegisterError'
    this.code = code
    if (details && details.length > 0) this.details = details
  }
}

/** 用户名：字母 / 数字 / . _ -（保守集合，与 UI 提示一致；不以 . 或 - 开头结尾） */
const USERNAME_REGEX = /^[a-zA-Z0-9._-]+$/

/** 域名（不含端口/路径/scheme）：至少两段，每段字母数字与连字符 */
const DOMAIN_REGEX = /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$/

/**
 * 标准 WebSocket 路径（按优先级）：ejabberd 约定 /ws、通用 /xmpp、
 * Prosody 默认 /xmpp-websocket。域名形式与完整地址兜底都按此顺序探测。
 */
export const STANDARD_WEBSOCKET_PATHS = ['/ws', '/xmpp', '/xmpp-websocket']

/**
 * 校验并归一化用户名；非法返回 null（调用方报 malformed）。
 * 不强制小写：服务器对 localpart 大小写的处理以服务器为准。
 */
export function validateRegisterUsername(username: string): string | null {
  const value = username.trim()
  if (!value || value.length > 1023) return null
  if (!USERNAME_REGEX.test(value)) return null
  if (value.startsWith('.') || value.startsWith('-') || value.endsWith('.') || value.endsWith('-')) return null
  return value
}

/**
 * 解析注册目标域名。server 允许三种形态：
 *   域名 / 域名:端口 / 完整 ws(s):// 地址。返回 null = 形态非法（malformed）。
 */
export function parseRegisterServerDomain(server: string): string | null {
  const value = server.trim()
  if (!value) return null
  if (/^wss?:\/\//i.test(value)) {
    try {
      const url = new URL(value)
      return DOMAIN_REGEX.test(url.hostname) ? url.hostname : null
    } catch {
      return null
    }
  }
  // 去掉可能误粘贴的路径
  const hostPart = value.split('/')[0].trim()
  const host = hostPart.includes(':') ? hostPart.split(':')[0] : hostPart
  return DOMAIN_REGEX.test(host) ? host : null
}

/**
 * 把用户输入展开为按优先级排列的 WebSocket 连接候选地址：
 * - 完整 ws(s):// 地址：原样优先（含用户自定义路径），随后自动补试同源
 *   （同协议+主机+端口）的标准路径 —— 用户照抄了别的服务器的 /xmpp 路径
 *   而自己的服务器是 /ws 时，无需手改即可连上（F12 里表现为第一个地址 404
 *   后自动换下一个）；
 * - 域名 / 域名:端口：默认 5443 端口（ejabberd 约定），依次尝试标准路径；
 * - 形态非法返回空数组（调用方报 malformed）。
 */
export function expandWebSocketUrlCandidates(server: string): string[] {
  const value = server.trim()
  if (!value) return []
  if (/^wss?:\/\//i.test(value)) {
    let url: URL
    try {
      url = new URL(value)
    } catch {
      return []
    }
    const search = url.search
    const path = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '')
    const candidates = [url.origin + path + search]
    for (const standardPath of STANDARD_WEBSOCKET_PATHS) {
      const candidate = url.origin + standardPath
      if (!candidates.includes(candidate)) candidates.push(candidate)
    }
    return candidates
  }
  // 去掉可能误粘贴的路径
  const hostPart = value.split('/')[0].trim()
  const port = hostPart.includes(':') ? hostPart.split(':')[1] : '5443'
  const host = hostPart.includes(':') ? hostPart.split(':')[0] : hostPart
  if (!DOMAIN_REGEX.test(host)) return []
  return STANDARD_WEBSOCKET_PATHS.map((path) => `wss://${host}:${port}${path}`)
}

/**
 * 注册连接候选地址（按优先级）。见 {@link expandWebSocketUrlCandidates}。
 */
export function resolveRegisterWebSocketUrls(server: string): string[] {
  return expandWebSocketUrlCandidates(server)
}

// ---------------------------------------------------------------------------
// v11.6：候选地址 HTTP GET 预探测（诊断 + 挑选可用路径）
// ---------------------------------------------------------------------------

/** 单个候选地址的预探测结果 */
export interface WebSocketPathProbe {
  url: string
  /** HTTP 状态码；请求本身失败（DNS/CORS/离线）为 null */
  status: number | null
  verdict: 'alive' | 'dead' | 'unknown'
  /** 响应体前若干字符（ejabberd 的 http_ws 说明页可据此进一步确认） */
  bodyHint?: string
}

/**
 * HTTP 状态码 → 路径是否可用。
 * - 2xx：路径存在且响应正常（ejabberd http_ws 对普通 GET 返回说明页）；
 * - 400/405/426：路径存在，只是要求 WebSocket 升级头（Prosody 的行为）——
 *   必须视为「可用」，否则会误杀 Prosody 服务器；
 * - 404/410：服务器明确表示没有这条路径（v11.5 用户场景的元凶）；
 * - 其余（重定向链尾、5xx、401 等）无法判定 → unknown，照旧尝试。
 */
export function classifyProbeStatus(status: number): WebSocketPathProbe['verdict'] {
  if (status >= 200 && status < 300) return 'alive'
  if (status === 400 || status === 405 || status === 426) return 'alive'
  if (status === 404 || status === 410) return 'dead'
  return 'unknown'
}

/**
 * 对单个候选地址发一次 HTTP GET（wss→https / ws→http）。
 * 探测永不抛错：任何失败都折叠为 verdict 'unknown'，由调用方回退到
 * v11.5 的 WebSocket 轮试行为（fetch 被 CORS/CSP 拦住时 WebSocket 仍可用，
 * 因为 WebSocket 不受同源策略约束）。
 */
export async function probeWebSocketPath(url: string, timeoutMs = 8000): Promise<WebSocketPathProbe> {
  const httpUrl = url.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(httpUrl, {
      signal: controller.signal,
      redirect: 'follow',
      headers: { Accept: 'text/html, */*' },
    })
    let bodyHint: string | undefined
    try {
      bodyHint = (await response.text()).slice(0, 120)
    } catch { /* 读取失败不影响判定 */ }
    return { url, status: response.status, verdict: classifyProbeStatus(response.status), bodyHint }
  } catch {
    return { url, status: null, verdict: 'unknown' }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 对全部候选地址并行探测（去重后），保持候选优先级顺序。
 */
export async function probeRegisterTargets(server: string, timeoutMs?: number): Promise<WebSocketPathProbe[]> {
  const candidates = resolveRegisterWebSocketUrls(server)
  return Promise.all(candidates.map((url) => probeWebSocketPath(url, timeoutMs)))
}

/** 把探测结果格式化成 UI 可直接展示的数据行（不翻译，纯诊断数据） */
export function formatProbeDetails(probes: WebSocketPathProbe[]): string[] {
  return probes.map((p) => {
    const status = p.status === null ? 'no HTTP answer' : `HTTP ${p.status}`
    const note = p.verdict === 'dead'
      ? ' (path not found)'
      : p.verdict === 'alive'
        ? ' (path exists)'
        : ''
    return `${p.url} → ${status}${note}`
  })
}

/**
 * 「不要换地址重试」的错误判定：错误文本表明 XMPP/SASL 层已经应答
 * （说明 WebSocket 路径本身是通的，换路径重试没有意义且徒增等待），
 * 或属于用户主动取消。大小写不敏感，子串匹配。
 *
 * 标记与 SDK 的 AUTH_STREAM_ERROR_MARKERS 对齐，另加常见流错误条件与
 * ConnectionCancelledError 名字。
 */
const NON_RETRYABLE_ERROR_MARKERS = [
  // SASL / 认证失败：凭据问题，不是地址问题
  'not-authorized',
  'invalid-authzid',
  'invalid-mechanism',
  'mechanism-too-weak',
  'credentials-expired',
  'temporary-auth-failure',
  'sasl',
  // 流层错误：服务器已应答，WebSocket 通路没问题
  'stream:error',
  'host-unknown',
  'host-gone',
  'see-other-host',
  'policy-violation',
  'not-well-formed',
  'xml-not-well-formed',
  'conflict',
  // 用户主动取消
  'cancel',
  'abort',
]

export function isAuthOrStreamFailure(error: unknown): boolean {
  const text = (error instanceof Error ? `${error.name} ${error.message}` : String(error)).toLowerCase()
  return NON_RETRYABLE_ERROR_MARKERS.some((marker) => text.includes(marker))
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** 构造 jabber:iq:register 的 get/set IQ（字符串拼接，避免引入 xml 构建器） */
export function buildRegisterIq(id: string, type: 'get' | 'set', username: string, password: string): string {
  const body = type === 'set'
    ? `<query xmlns='jabber:iq:register'><username>${xmlEscape(username)}</username><password>${xmlEscape(password)}</password></query>`
    : `<query xmlns='jabber:iq:register'/>`
  return `<iq type='${type}' id='${xmlEscape(id)}'>${body}</iq>`
}

/** 从错误 iq（DOM Element）中提取定义错误子元素名（如 conflict / not-acceptable） */
export function extractIqErrorChild(iq: Element): string | null {
  for (const child of Array.from(iq.children)) {
    if (child.tagName.toLowerCase() !== 'error') continue
    for (const sub of Array.from(child.children)) {
      const name = sub.tagName.toLowerCase()
      if (name !== 'text') return name
    }
  }
  return null
}

/** XEP-0077 服务器错误子元素 → 分类错误码 */
export function mapIqErrorChild(child: string | null): XmppRegisterErrorCode {
  switch (child) {
    case 'conflict': return 'conflict'
    case 'not-acceptable': return 'not-acceptable'
    case 'not-allowed': return 'not-allowed'
    case 'service-unavailable': return 'unavailable'
    case 'resource-constraint':
    case 'policy-violation': return 'constraint'
    case 'remote-server-not-found':
    case 'remote-server-timeout': return 'timeout'
    default: return 'unknown'
  }
}

/**
 * DOMParser 解析增量 XML 缓冲；失败（数据不完整/格式非法）返回 null。
 *
 * 流头 `<stream:stream …>` 在整个会话期间都是未闭合标签，strict XML 解析器
 * （浏览器 DOMParser 同样严格）会报 "opening and ending tag mismatch" 并给出
 * parsererror —— 所以先剥掉 XML 声明、流头与流尾，只保留 stanza 序列，
 * 再补根节点与命名空间解析。缓冲尾部被截断的标签同样报错 → 返回 null，
 * 调用方等待下一段数据。
 */
export function parseStreamBuffer(buffer: string): Document | null {
  const body = buffer
    .replace(/<\?xml[^?]*\?>/g, '')
    .replace(/<stream:stream\b[^>]*>/g, '')
    .replace(/<\/stream:stream\s*>/g, '')
    // RFC 7395 帧元素（<open/> 与 <close/>）：服务器应答中的流开/关标记，
    // 不是 stanza；成对形式一并兼容（防御性，标准实现均为空元素）
    .replace(/<open\b[^>]*>[\s\S]*?<\/open>/g, '')
    .replace(/<close\b[^>]*>[\s\S]*?<\/close>/g, '')
    .replace(/<open\b[^>]*\/?>/g, '')
    .replace(/<close\b[^>]*\/?>/g, '')
  const wrapped = `<root xmlns='jabber:client' xmlns:stream='http://etherx.jabber.org/streams'>${body}</root>`
  const doc = new DOMParser().parseFromString(wrapped, 'text/xml')
  if (doc.getElementsByTagName('parsererror').length > 0) return null
  return doc
}

/**
 * 从服务器的 <stream:error> 片段提取条件名（如 not-well-formed /
 * host-unknown / policy-violation）。<text> 子元素是人类可读描述，跳过；
 * 找不到条件元素时返回 'stream error'。输入可以是完整片段或累积缓冲。
 */
export function extractStreamErrorCondition(fragment: string): string {
  const m = fragment.match(/<stream:error\b[\s\S]*?(?:<\/stream:error>|$)/i)
  if (!m) return 'stream error'
  const inner = m[0]
    .replace(/^<stream:error\b[^>]*>/i, '')
    .replace(/<text\b[\s\S]*?<\/text>/gi, '')
  const cond = inner.match(/<([a-zA-Z][a-zA-Z0-9-]*)\b/)
  return cond ? cond[1] : 'stream error'
}

export interface RegisterAccountParams {
  username: string
  password: string
  /** 服务器：域名 / 域名:端口 / 完整 ws(s):// 地址 */
  server: string
  timeoutMs?: number
}

export interface RegisterAccountResult {
  /** 注册成功后的 bare JID：username@domain */
  jid: string
  domain: string
  /** 实际注册成功的 WebSocket 地址（候选列表中的胜出者），登录表单可直接复用 */
  websocketUrl: string
}

/**
 * 在独立 WebSocket 连接上完成 XEP-0077 带内注册。
 * 失败抛 XmppRegisterError（code 与 i18n 键对应）。
 */
export async function registerXmppAccount({ username, password, server, timeoutMs = REGISTER_TIMEOUT_MS }: RegisterAccountParams): Promise<RegisterAccountResult> {
  const name = validateRegisterUsername(username)
  if (!name) throw new XmppRegisterError('malformed', 'invalid username')
  if (!password) throw new XmppRegisterError('malformed', 'empty password')
  const domain = parseRegisterServerDomain(server)
  if (!domain) throw new XmppRegisterError('malformed', 'invalid server')
  const candidates = resolveRegisterWebSocketUrls(server)
  if (candidates.length === 0) throw new XmppRegisterError('malformed', 'invalid server url')

  // v11.6：先探测（一条 HTTP GET 换掉一串 F12 里的 404）。
  // 探测全部 unknown（fetch 被拦/无网络）时 ordered === candidates，
  // 行为与 v11.5 的纯轮试完全一致。
  const probes = await probeRegisterTargets(server)
  const probeByUrl = new Map(probes.map((p) => [p.url, p]))
  const alive = candidates.filter((u) => probeByUrl.get(u)?.verdict === 'alive')
  const unknown = candidates.filter((u) => probeByUrl.get(u)?.verdict === 'unknown')
  const sawDead = candidates.some((u) => probeByUrl.get(u)?.verdict === 'dead')
  const details = formatProbeDetails(probes)

  // 所有候选都被服务器明确拒绝（404/410）：不再开任何 WebSocket ——
  // 握手注定 404，徒增控制台噪声与等待。直接给出可操作的诊断。
  if (alive.length === 0 && unknown.length === 0 && sawDead) {
    throw new XmppRegisterError('ws-path-not-found', 'all websocket paths rejected by server', details)
  }

  // 可用路径优先，未判定路径兜底；被明确 404 的路径不再尝试。
  const ordered = [...alive, ...unknown]
  let lastError: XmppRegisterError = new XmppRegisterError('network', 'no candidate attempted')
  // v11.7：每次 WebSocket 尝试的实际结果（握手失败/断开/流错误），并入诊断表
  const wsNotes: string[] = []
  const withNotes = (e: XmppRegisterError): XmppRegisterError =>
    new XmppRegisterError(e.code, e.message, [...details, ...wsNotes])

  for (const url of ordered) {
    try {
      await registerOverSocket(url, domain, name, password, timeoutMs)
      return { jid: `${name}@${domain}`, domain, websocketUrl: url }
    } catch (e) {
      if (e instanceof XmppRegisterError) {
        wsNotes.push(`${url} → ${e.message}`)
        // 服务器明确答复的错误（conflict/not-acceptable/stream-error/...）
        // 不再换地址重试 —— 路径已通，是注册本身被拒
        if (e.code !== 'network') throw withNotes(e)
        lastError = withNotes(e)
      } else {
        wsNotes.push(`${url} → ${String(e)}`)
        lastError = new XmppRegisterError('network', String(e), [...details, ...wsNotes])
      }
    }
  }

  // 全部失败：按探测结果细分错误，details 带给 UI。
  // - 有可用路径但 WS 仍失败 / 混合 unknown+dead → network（附诊断表）；
  // - 探测与 WS 全都无应答 → server-unreachable（服务器根本没连上）。
  lastError.details ??= [...details, ...wsNotes]
  if (probes.every((p) => p.verdict === 'unknown')) {
    throw new XmppRegisterError('server-unreachable', 'no answer from any candidate', [...details, ...wsNotes])
  }
  throw lastError
}

function registerOverSocket(url: string, domain: string, username: string, password: string, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let ws: WebSocket
    try {
      ws = new WebSocket(url)
    } catch {
      reject(new XmppRegisterError('network', 'websocket construct failed'))
      return
    }

    let buffer = ''
    let settled = false
    let opened = false
    let stage: 'features' | 'get' | 'set' = 'features'
    const GET_ID = 'reg-get-1'
    const SET_ID = 'reg-set-1'

    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      // RFC 7395 收尾：先发 <close/> 帧再关 socket（尽力而为，失败忽略）
      try { ws.send("<close xmlns='urn:ietf:params:xml:ns:xmpp-framing'/>") } catch { /* 非 OPEN 态 */ }
      try { ws.close(1000) } catch { /* 已关闭 */ }
      fn()
    }

    const fail = (code: XmppRegisterErrorCode, message?: string): void =>
      finish(() => reject(new XmppRegisterError(code, message)))

    const timer = setTimeout(() => fail('timeout', 'register timeout'), timeoutMs)

    /** 在缓冲中查找指定 id 的 iq 应答；返回 'result' | 'error' | null（未到） */
    const findIqAnswer = (id: string): 'result' | 'error' | null => {
      const doc = parseStreamBuffer(buffer)
      if (!doc) return null
      const iq = Array.from(doc.getElementsByTagName('iq')).find((el) => el.getAttribute('id') === id)
      if (!iq) return null
      const type = iq.getAttribute('type')
      if (type === 'result') return 'result'
      if (type === 'error') {
        fail(mapIqErrorChild(extractIqErrorChild(iq)))
        return 'error'
      }
      return null
    }

    ws.onopen = () => {
      opened = true
      // RFC 7395 §3.3：WebSocket 绑定必须用自闭合 <open/> 元素开启流。
      // 经典未闭合 <stream:stream> 头在逐帧解析的服务端（标准实现如
      // ejabberd）是 not-well-formed —— v11.6 用户实测故障的根因。
      // 域名已被 DOMAIN_REGEX 限制，防御性转义。
      const safeDomain = domain.replace(/[<>&"']/g, '')
      ws.send(`<open xmlns='urn:ietf:params:xml:ns:xmpp-framing' to='${safeDomain}' version='1.0' xml:lang='en' xmlns:stream='http://etherx.jabber.org/streams'/>`)
    }

    ws.onmessage = (event) => {
      if (settled) return
      const text = typeof event.data === 'string'
        ? event.data
        : new TextDecoder().decode(event.data as ArrayBuffer)
      buffer += text

      // 流错误：服务器已明确拒绝注册流（RFC 7395 帧下常见条件：
      // not-well-formed / host-unknown / policy-violation...）。路径本身
      // 已通，换地址重试毫无意义 —— 提取条件名以非重试的 stream-error 抛出。
      if (text.includes('<stream:error')) {
        const condition = extractStreamErrorCondition(buffer)
        fail('stream-error', `stream error: ${condition}`)
        return
      }

      // 流头到达 → 发寄存器查询
      if (stage === 'features') {
        const doc = parseStreamBuffer(buffer)
        if (!doc) return // 数据不完整，等下一段
        const hasFeatures = doc.getElementsByTagName('stream:features').length > 0
          || Array.from(doc.getElementsByTagName('features')).length > 0
        if (!hasFeatures) return
        stage = 'get'
        ws.send(buildRegisterIq(GET_ID, 'get', username, password))
        return
      }

      // 查询应答 → 发注册请求
      if (stage === 'get') {
        if (findIqAnswer(GET_ID) !== 'result') return
        stage = 'set'
        ws.send(buildRegisterIq(SET_ID, 'set', username, password))
        return
      }

      // 注册应答
      if (stage === 'set') {
        if (findIqAnswer(SET_ID) !== 'result') return
        finish(() => resolve())
      }
    }

    ws.onerror = () => {
      fail('network', 'websocket error (handshake or transport)')
    }

    ws.onclose = () => {
      // 结果到达前被关闭：网络层失败（结果到达时已 settled）。
      // 区分握手失败与建立后断开，便于诊断表定位问题层。
      fail('network', opened ? 'closed before registration answer' : 'websocket handshake failed')
    }
  })
}
