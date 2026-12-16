/**
 * XEP-0077 In-Band Registration（账号注册）。
 *
 * 独立于登录连接的一条临时 XMPP 会话：与登录使用完全相同的 WebSocket 端点
 * 解析策略（显式 wss:// URL → XEP-0156 发现 → wss://{domain}/ws 兜底），
 * 打开流后直接发送注册 iq，拿到 result/error 即关闭，不影响已登录会话。
 *
 * 传输层为 XMPP over WebSocket（RFC 7395）：连接后发送 <open/> 帧代替
 * TCP 的 <stream:stream> 前奏，关闭时发送 <close/> 帧。响应解析用浏览器
 * 原生 DOMParser（<wrap> 包裹法）：XMPP over WebSocket 的服务器
 * （ejabberd 在内）按帧发送完整 stanza；遇到跨帧分片时解析会报
 * parsererror，此时把数据留在缓冲区等下一个 WS 消息拼接后重试。
 */

import { discoverWebSocket } from '@fluux/sdk'

/** RFC 7395 framing 命名空间（<open>/<close>） */
const NS_FRAMING = 'urn:ietf:params:xml:ns:xmpp-framing'
/** stanza 错误条件命名空间 */
const NS_STANZAS = 'urn:ietf:params:xml:ns:xmpp-stanzas'
/** stream 特性/错误命名空间 */
const NS_STREAM = 'http://etherx.jabber.org/streams'
/** XEP-0077 stream features 中 <register/> 特性的命名空间 */
const NS_FEATURE_IQ_REGISTER = 'http://jabber.org/features/iq-register'

/** 单次 XEP-0156 发现超时（与登录的快速发现一致量级） */
const DISCOVERY_TIMEOUT_MS = 8000
/** 收到 <open/> 确认后等待 stream features 的上限：features 是礼仪性检查，
 *  某些服务器不按序发送时不无限等待 */
const FEATURES_WAIT_TIMEOUT_MS = 2500

export type RegistrationErrorCode =
  /** 用户名已被占用（<conflict/>） */
  | 'conflict'
  /** 服务器禁止客户端注册（<not-allowed/>/<forbidden/>） */
  | 'not-allowed'
  /** 服务器不支持 XEP-0077（<service-unavailable/> 等） */
  | 'unsupported'
  /** 输入不合法 / 请求被拒（<not-acceptable/> 等） */
  | 'malformed'
  /** WebSocket 连接失败或中途断开 */
  | 'network'
  /** 服务器未在时限内响应 */
  | 'timeout'
  /** 用户在等待期间主动取消 */
  | 'cancelled'
  /** 其他错误 */
  | 'unknown'

export class RegistrationError extends Error {
  readonly code: RegistrationErrorCode
  /** 服务器原始错误条件名（可用于诊断展示，如 'conflict'） */
  readonly condition?: string

  constructor(code: RegistrationErrorCode, message: string, condition?: string) {
    super(message)
    this.name = 'RegistrationError'
    this.code = code
    this.condition = condition
  }
}

export interface RegisterAccountOptions {
  /** XMPP 域（JID @ 之后的部分，注册到的虚拟域） */
  domain: string
  /** 用户名（node 部分，不含 @ 和域名） */
  username: string
  /** 密码 */
  password: string
  /**
   * 显式 WebSocket 服务地址（wss://host:port/path 或 ws://…）。
   * 缺省时按登录同款策略解析：XEP-0156 发现 → wss://{domain}/ws。
   * tcp:// / tls:// 是原生代理专用语法，网页端不可用，会明确报错。
   */
  service?: string
  /** 整体超时毫秒数，默认 20000 */
  timeoutMs?: number
  /** 流 xml:lang（缺省 'en'） */
  lang?: string
  /** 取消钩子：返回 true 时中止并抛 cancelled */
  isCancelled?: () => boolean
}

export interface RegisterAccountResult {
  /** 注册成功的完整 JID：username@domain */
  jid: string
  /** 实际使用的 WebSocket 地址 */
  service: string
  /** 服务器注册表单声明的字段（如 username/password/email），诊断用 */
  formFields: string[]
  /** 服务器 features 中是否显式声明了 in-band registration 支持 */
  advertised: boolean
}

/** XML 文本转义（username/password/domain 进入 stanza 前） */
function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** 本地预校验：把明显的非法输入挡在网络之前，返回错误消息 key（i18n 用），null 表示通过 */
export function validateRegistrationInput(
  domain: string,
  username: string,
  password: string,
): 'domainInvalid' | 'usernameInvalid' | 'passwordMismatch' | null {
  if (!domain || !/^[A-Za-z0-9](?:[A-Za-z0-9.\-]*[A-Za-z0-9])?$/.test(domain)) {
    return 'domainInvalid'
  }
  if (!username || !/^[^@\s/&<>"']+$/u.test(username) || username.length > 1023) {
    return 'usernameInvalid'
  }
  if (!password) {
    return 'passwordMismatch' // 密码为空按不一致处理（UI 侧required 也会拦截）
  }
  return null
}

/** 把用户填写的服务地址解析为可用的 WebSocket URL（与登录同款策略） */
async function resolveService(domain: string, service?: string): Promise<string> {
  const trimmed = service?.trim() ?? ''
  if (trimmed) {
    if (/^wss?:\/\//i.test(trimmed)) return trimmed
    if (/^(tcp|tls):\/\//i.test(trimmed)) {
      throw new RegistrationError(
        'malformed',
        `tcp:// tls:// are native-proxy only and cannot be used from the web client: ${trimmed}`,
      )
    }
    // 裸域名：交给发现流程（用户可能把域名填在服务地址里）
  }
  const discovered = await discoverWebSocket(trimmed || domain, DISCOVERY_TIMEOUT_MS).catch(() => null)
  if (discovered) return discovered
  // 兜底：ejabberd 默认 WebSocket 路径
  return `wss://${trimmed || domain}/ws`
}

interface ServerErrorInfo {
  code: RegistrationErrorCode
  condition?: string
  text?: string
}

/** 将 stanza/stream 错误条件映射为注册错误码 */
function mapCondition(condition: string): RegistrationErrorCode {
  switch (condition) {
    case 'conflict':
      return 'conflict'
    case 'not-allowed':
    case 'forbidden':
    case 'registration-required':
      return 'not-allowed'
    case 'service-unavailable':
    case 'feature-not-implemented':
      return 'unsupported'
    case 'not-acceptable':
    case 'bad-request':
    case 'jid-malformed':
      return 'malformed'
    case 'remote-server-not-found':
    case 'remote-server-timeout':
      return 'network'
    default:
      return 'unknown'
  }
}

/** 从 <error> 元素提取条件与可选文本（<text/> 是人类可读描述，不是条件） */
function errorInfoFromElement(el: Element): ServerErrorInfo {
  const conditions = el.getElementsByTagNameNS(NS_STANZAS, '*')
  let condition: string | undefined
  for (let i = 0; i < conditions.length; i++) {
    const c = conditions[i]
    if (c && c.localName && c.localName !== 'text') {
      condition = c.localName
      break
    }
  }
  let text: string | undefined
  const texts = el.getElementsByTagNameNS(NS_STANZAS, 'text')
  if (texts.length > 0 && texts[0]) text = texts[0].textContent?.trim() || undefined
  if (!condition) {
    return { code: 'unknown', text }
  }
  return { code: mapCondition(condition), condition, text }
}

/**
 * 执行 XEP-0077 注册。
 *
 * @throws {RegistrationError} 任何失败都以带 code 的 RegistrationError 抛出
 */
export async function registerAccount(opts: RegisterAccountOptions): Promise<RegisterAccountResult> {
  const domain = opts.domain.trim()
  const username = opts.username.trim()
  const lang = opts.lang ?? 'en'
  const timeoutMs = opts.timeoutMs ?? 20000

  const invalid = validateRegistrationInput(domain, username, opts.password)
  if (invalid) {
    throw new RegistrationError('malformed', `Invalid registration input: ${invalid}`)
  }

  const service = await resolveService(domain, opts.service)

  return await new Promise<RegisterAccountResult>((resolve, reject) => {
    let settled = false
    let streamOpened = false
    let iqSent = false
    let closeSent = false
    let buffer = ''
    let advertised = false
    const formFields: string[] = []

    let ws: WebSocket | null = null
    let deadline: ReturnType<typeof setTimeout> | null = null
    let featuresWait: ReturnType<typeof setTimeout> | null = null
    let cancelledPoll: ReturnType<typeof setInterval> | null = null

    const cleanupTimers = () => {
      if (deadline) { clearTimeout(deadline); deadline = null }
      if (featuresWait) { clearTimeout(featuresWait); featuresWait = null }
      if (cancelledPoll) { clearInterval(cancelledPoll); cancelledPoll = null }
    }

    const settle = (fn: () => void) => {
      if (settled) return
      settled = true
      cleanupTimers()
      try { ws?.close() } catch { /* ignore */ }
      fn()
    }

    const finishError = (code: RegistrationErrorCode, message: string, condition?: string) => {
      settle(() => reject(new RegistrationError(code, message, condition)))
    }

    const sendRaw = (xml: string) => {
      try {
        ws?.send(xml)
      } catch (e) {
        finishError('network', `WebSocket send failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    }

    const sendCloseFrame = () => {
      if (closeSent) return
      closeSent = true
      sendRaw(`<close xmlns="${NS_FRAMING}"/>`)
    }

    /** 发送注册 iq（type=set）。直接携带 username/password：XEP-0077 允许
     *  跳过表单获取（iq-get），ejabberd 的 mod_register 默认即接受。 */
    const sendRegisterIq = () => {
      if (iqSent || settled) return
      iqSent = true
      sendRaw(
        `<iq type='set' id='fluux-reg-1' to='${xmlEscape(domain)}'>` +
        `<query xmlns='jabber:iq:register'>` +
        `<username>${xmlEscape(username)}</username>` +
        `<password>${xmlEscape(opts.password)}</password>` +
        `</query></iq>`,
      )
    }

    const handleIq = (el: Element) => {
      const type = el.getAttribute('type')
      if (type === 'result') {
        // 注册表单回显字段（如有）：诊断用
        const queries = el.getElementsByTagNameNS('jabber:iq:register', 'query')
        if (queries.length > 0 && queries[0]) {
          for (let i = 0; i < queries[0].children.length; i++) {
            const child = queries[0].children[i]
            if (child && child.localName) formFields.push(child.localName)
          }
        }
        const jid = `${username}@${domain}`
        sendCloseFrame()
        settle(() => resolve({ jid, service, formFields, advertised }))
        return
      }
      if (type === 'error') {
        const errs = el.getElementsByTagNameNS(NS_STANZAS, '*')
        let info: ServerErrorInfo | null = null
        // <error> 是 iq 的直接子元素；getElementsByTagNameNS 会命中其下的条件元素
        for (let i = 0; i < errs.length; i++) {
          const c = errs[i]
          if (c && c.localName && c.namespaceURI === NS_STANZAS && c.localName !== 'text') {
            info = { code: mapCondition(c.localName), condition: c.localName }
            const texts = c.getElementsByTagNameNS(NS_STANZAS, 'text')
            if (texts.length > 0 && texts[0]) info.text = texts[0].textContent?.trim() || undefined
            break
          }
        }
        if (!info) info = { code: 'unknown' }
        sendCloseFrame()
        finishError(info.code, info.text || `Server rejected registration (${info.condition || 'unknown'})`, info.condition)
      }
    }

    const handleStanza = (el: Element) => {
      const name = el.localName
      const ns = el.namespaceURI
      if (name === 'open' && ns === NS_FRAMING) {
        streamOpened = true
        // 给 features 一个宽限期，超时也照常注册（礼仪性等待，非协议必需）
        if (!featuresWait) {
          featuresWait = setTimeout(() => {
            featuresWait = null
            if (!settled && streamOpened && !iqSent) sendRegisterIq()
          }, FEATURES_WAIT_TIMEOUT_MS)
        }
        return
      }
      if (name === 'features' && ns === NS_STREAM) {
        // 显式声明 XEP-0077 支持时记录（未声明也继续尝试，兼容老网关）
        advertised = el.getElementsByTagNameNS(NS_FEATURE_IQ_REGISTER, 'register').length > 0
        // 顺手收集服务器注册表单字段（只有显式 <register/> 特性时才声明字段）
        if (!iqSent) sendRegisterIq()
        return
      }
      if (name === 'iq') {
        handleIq(el)
        return
      }
      if (name === 'error') {
        // stream:error（域名未知、策略拒绝等）：条件是它的直接子元素
        const info = errorInfoFromElement(el)
        sendCloseFrame()
        finishError(
          info.code === 'unknown' ? 'unknown' : info.code,
          info.text || `Stream error during registration (${info.condition || 'unknown'})`,
          info.condition,
        )
        return
      }
      if (name === 'close' && ns === NS_FRAMING) {
        if (!settled) finishError('network', 'Server closed the stream before registration completed')
      }
    }

    /** <wrap> 包裹法解析缓冲区：成功 → 逐个处理顶层元素并清空缓冲；
     *  parsererror → 数据不完整（跨帧分片），保留待下一消息拼接重试 */
    const processBuffer = () => {
      if (!buffer.trim() || settled) return
      // 防御：剥离可能出现在流首的 XML 声明（包裹后位置非法会导致永久解析失败）
      const cleaned = buffer.replace(/^\s*<\?xml[\s\S]*?\?>\s*/i, '')
      let doc: XMLDocument
      try {
        doc = new DOMParser().parseFromString(
          `<wrap xmlns:stream="${NS_STREAM}">${cleaned}</wrap>`,
          'text/xml',
        )
      } catch {
        return // 留缓冲等更多数据
      }
      if (doc.getElementsByTagName('parsererror').length > 0) return
      buffer = ''
      const children = Array.from(doc.documentElement.children)
      for (const child of children) {
        if (settled) return
        handleStanza(child)
      }
    }

    try {
      ws = new WebSocket(service)
    } catch (e) {
      finishError('network', `Could not open WebSocket: ${e instanceof Error ? e.message : String(e)}`)
      return
    }

    deadline = setTimeout(() => {
      finishError('timeout', `Registration timed out after ${timeoutMs}ms`)
    }, timeoutMs)

    // 用户取消轮询（表单关闭/切换模式时调用方置 isCancelled）
    if (opts.isCancelled) {
      cancelledPoll = setInterval(() => {
        if (opts.isCancelled?.()) finishError('cancelled', 'Registration cancelled')
      }, 150)
    }

    ws.onopen = () => {
      if (settled) return
      sendRaw(
        `<open xmlns="${NS_FRAMING}" to="${xmlEscape(domain)}" version="1.0" xml:lang="${xmlEscape(lang)}"/>`,
      )
    }

    ws.onmessage = (ev: MessageEvent) => {
      if (settled) return
      const data = typeof ev.data === 'string' ? ev.data : ''
      if (!data) return
      buffer += data
      processBuffer()
    }

    ws.onerror = () => {
      if (settled) return
      finishError('network', `WebSocket error connecting to ${service}`)
    }

    ws.onclose = () => {
      if (settled) return
      finishError('network', 'Connection closed before registration completed')
    }
  })
}
