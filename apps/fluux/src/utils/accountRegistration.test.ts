/**
 * accountRegistration 单元测试：XEP-0077 注册客户端。
 *
 * 用 FakeWebSocket 模拟 ejabberd 的 XMPP-over-WebSocket 行为
 * （RFC 7395 framing：open → features → iq → close），
 * 覆盖成功注册、用户名冲突、分片消息拼接与本地输入校验。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { registerAccount, validateRegistrationInput, RegistrationError } from './accountRegistration'

// SDK 端点发现直接 stub：测试聚焦注册流程本身
vi.mock('@fluux/sdk', () => ({
  discoverWebSocket: vi.fn(async () => 'wss://chat.example.com:5443/ws'),
}))

const NS_FRAMING = 'urn:ietf:params:xml:ns:xmpp-framing'
const NS_STREAM = 'http://etherx.jabber.org/streams'
const NS_STANZAS = 'urn:ietf:params:xml:ns:xmpp-stanzas'

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  url: string
  readyState = 0
  sent: string[] = []
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null

  constructor(url: string) {
    FakeWebSocket.instances.push(this)
    this.url = url
  }

  send(data: string) { this.sent.push(data) }
  close() {
    if (this.closed) return
    this.closed = true
    this.readyState = 3
    this.onclose?.()
  }
  // —— 测试辅助（模拟服务器）——
  serverOpen() { this.readyState = 1; this.onopen?.() }
  serverSend(xml: string) { this.onmessage?.({ data: xml }) }
  serverError() { this.onerror?.() }
}

/** 复用一套标准服务器对话 */
/** 等待 registerAccount 创建连接（端点解析是异步的）后取最新一个 socket */
async function lastSocket(): Promise<FakeWebSocket> {
  return await vi.waitFor(() => {
    const s = FakeWebSocket.instances.at(-1)
    if (!s) throw new Error('no FakeWebSocket created')
    return s
  })
}

const OPEN_FROM_SERVER = `<open xmlns='${NS_FRAMING}' from='chat.example.com' id='abc123' version='1.0' xml:lang='en'/>`
const FEATURES = `<stream:features xmlns:stream='${NS_STREAM}'>` +
  `<mechanisms xmlns='urn:ietf:params:xml:ns:xmpp-sasl'><mechanism>SCRAM-SHA-1</mechanism></mechanisms>` +
  `<register xmlns='http://jabber.org/features/iq-register'/>` +
  `</stream:features>`

beforeEach(() => {
  FakeWebSocket.instances = []
  // @ts-expect-error replace global for the test
  globalThis.WebSocket = FakeWebSocket
})

afterEach(() => {
  vi.useRealTimers()
})

describe('validateRegistrationInput', () => {
  it('接受合法输入', () => {
    expect(validateRegistrationInput('chat.example.com', 'alice', 'pw')).toBeNull()
  })
  it('拒绝非法域名', () => {
    expect(validateRegistrationInput('', 'alice', 'pw')).toBe('domainInvalid')
    expect(validateRegistrationInput('bad domain', 'alice', 'pw')).toBe('domainInvalid')
    expect(validateRegistrationInput('a@b', 'alice', 'pw')).toBe('domainInvalid')
  })
  it('拒绝非法用户名', () => {
    expect(validateRegistrationInput('chat.example.com', '', 'pw')).toBe('usernameInvalid')
    expect(validateRegistrationInput('chat.example.com', 'a b', 'pw')).toBe('usernameInvalid')
    expect(validateRegistrationInput('chat.example.com', 'a@b', 'pw')).toBe('usernameInvalid')
    expect(validateRegistrationInput('chat.example.com', 'a/b', 'pw')).toBe('usernameInvalid')
  })
  it('拒绝空密码', () => {
    expect(validateRegistrationInput('chat.example.com', 'alice', '')).toBe('passwordMismatch')
  })
})

describe('registerAccount 成功流程', () => {
  it('open → features → iq set → result → close，返回完整 JID', async () => {
    const p = registerAccount({ domain: 'chat.example.com', username: 'alice', password: 'pw' })
    const ws = await lastSocket()
    expect(ws.url).toBe('wss://chat.example.com:5443/ws')

    ws.serverOpen()
    // 第一帧：RFC 7395 open（带 to 与 version）
    expect(ws.sent[0]).toContain('<open')
    expect(ws.sent[0]).toContain(`xmlns="${NS_FRAMING}"`)
    expect(ws.sent[0]).toContain('to="chat.example.com"')
    expect(ws.sent[0]).toContain('version="1.0"')

    // 服务器确认 open 并下发 features（声明 XEP-0077 支持）
    ws.serverSend(OPEN_FROM_SERVER)
    ws.serverSend(FEATURES)
    await vi.waitFor(() => expect(ws.sent.length).toBeGreaterThanOrEqual(2))

    // 注册 iq：set + username/password
    const iq = ws.sent.find((s) => s.includes("<iq type='set'")) ?? ws.sent.find((s) => s.includes('<iq type="set"'))
    expect(iq).toBeDefined()
    expect(iq).toContain('jabber:iq:register')
    expect(iq).toContain('<username>alice</username>')
    expect(iq).toContain('<password>pw</password>')
    expect(iq).toContain('to=\'chat.example.com\'')

    // 服务器接受注册
    ws.serverSend("<iq type='result' id='fluux-reg-1'/>")
    const result = await p
    expect(result.jid).toBe('alice@chat.example.com')
    expect(result.service).toBe('wss://chat.example.com:5443/ws')
    expect(result.advertised).toBe(true)
    // 结束时发送 close 帧
    expect(ws.sent.at(-1)).toContain(`<close xmlns="${NS_FRAMING}"`)
    expect(ws.closed).toBe(true)
  })

  it('跨 WebSocket 消息分片的 stanza 能正确拼接解析', async () => {
    const p = registerAccount({ domain: 'chat.example.com', username: 'bob', password: 'pw' })
    const ws = await lastSocket()
    ws.serverOpen()
    ws.serverSend(OPEN_FROM_SERVER)
    ws.serverSend(FEATURES)
    await vi.waitFor(() => expect(ws.sent.length).toBeGreaterThanOrEqual(2))

    // result iq 分两片到达（罕见但规范允许）
    ws.serverSend("<iq type='res")
    ws.serverSend("ult' id='fluux-reg-1'/>")
    const result = await p
    expect(result.jid).toBe('bob@chat.example.com')
  })

  it('一条消息携带多个元素（open + features 同帧）也能解析', async () => {
    const p = registerAccount({ domain: 'chat.example.com', username: 'carol', password: 'pw' })
    const ws = await lastSocket()
    ws.serverOpen()
    ws.serverSend(OPEN_FROM_SERVER + FEATURES)
    await vi.waitFor(() => expect(ws.sent.length).toBeGreaterThanOrEqual(2))
    ws.serverSend("<iq type='result' id='fluux-reg-1'/>")
    const result = await p
    expect(result.jid).toBe('carol@chat.example.com')
  })
})

describe('registerAccount 错误映射', () => {
  async function runServer(sideEffect: (ws: FakeWebSocket) => void): Promise<unknown> {
    const p = registerAccount({ domain: 'chat.example.com', username: 'dave', password: 'pw' }).then(
      () => null,
      (e) => e,
    )
    const ws = await lastSocket()
    ws.serverOpen()
    ws.serverSend(OPEN_FROM_SERVER)
    ws.serverSend(FEATURES)
    await vi.waitFor(() => expect(ws.sent.length).toBeGreaterThanOrEqual(2))
    sideEffect(ws)
    return await p
  }

  it('conflict → 用户名已占用', async () => {
    const err = await runServer((ws) => {
      ws.serverSend(
        `<iq type='error' id='fluux-reg-1'><error type='cancel'>` +
        `<conflict xmlns='${NS_STANZAS}'/></error></iq>`,
      )
    }) as RegistrationError
    expect(err).toBeInstanceOf(RegistrationError)
    expect(err.code).toBe('conflict')
    expect(err.condition).toBe('conflict')
  })

  it('not-allowed → 服务器禁止注册', async () => {
    const err = await runServer((ws) => {
      ws.serverSend(
        `<iq type='error' id='fluux-reg-1'><error type='cancel'>` +
        `<not-allowed xmlns='${NS_STANZAS}'/></error></iq>`,
      )
    }) as RegistrationError
    expect(err.code).toBe('not-allowed')
  })

  it('service-unavailable → 不支持注册', async () => {
    const err = await runServer((ws) => {
      ws.serverSend(
        `<iq type='error' id='fluux-reg-1'><error type='cancel'>` +
        `<service-unavailable xmlns='${NS_STANZAS}'/></error></iq>`,
      )
    }) as RegistrationError
    expect(err.code).toBe('unsupported')
  })

  it('stream:error → unknown 并携带条件', async () => {
    const p = registerAccount({ domain: 'wrong.example.com', username: 'erin', password: 'pw' }).then(
      () => null,
      (e) => e,
    )
    const ws = await lastSocket()
    ws.serverOpen()
    ws.serverSend(
      `<stream:error xmlns:stream='${NS_STREAM}'>` +
      `<host-unknown xmlns='${NS_STANZAS}'/>` +
      `<text xmlns='${NS_STANZAS}'>host unknown</text></stream:error>`,
    )
    const err = await p as RegistrationError
    expect(err).toBeInstanceOf(RegistrationError)
    expect(err.condition).toBe('host-unknown')
  })

  it('WebSocket 连接失败 → network', async () => {
    const p = registerAccount({
      domain: 'chat.example.com',
      username: 'frank',
      password: 'pw',
      service: 'wss://unreachable.example.com/ws',
    }).then(() => null, (e) => e)
    const ws = await lastSocket()
    expect(ws.url).toBe('wss://unreachable.example.com/ws')
    ws.serverError()
    const err = await p as RegistrationError
    expect(err.code).toBe('network')
  })

  it('超时未响应 → timeout', async () => {
    vi.useFakeTimers()
    const p = registerAccount({
      domain: 'chat.example.com',
      username: 'grace',
      password: 'pw',
      timeoutMs: 1000,
    }).then(() => null, (e) => e)
    const ws = await lastSocket()
    ws.serverOpen()
    ws.serverSend(OPEN_FROM_SERVER)
    // features 用 2500ms 礼仪等待先于整体 deadline？不——整体 1000ms 先到
    await vi.advanceTimersByTimeAsync(1100)
    const err = await p as RegistrationError
    expect(err.code).toBe('timeout')
  })

  it('取消钩子触发 → cancelled', async () => {
    let cancelled = false
    const p = registerAccount({
      domain: 'chat.example.com',
      username: 'heidi',
      password: 'pw',
      isCancelled: () => cancelled,
    }).then(() => null, (e) => e)
    const ws = await lastSocket()
    ws.serverOpen()
    cancelled = true
    const err = await p as RegistrationError
    expect(err.code).toBe('cancelled')
  })
})

describe('registerAccount 输入防御', () => {
  it('tcp:// tls:// 服务地址在网页端明确报错', async () => {
    const p = registerAccount({
      domain: 'chat.example.com',
      username: 'ivan',
      password: 'pw',
      service: 'tls://chat.example.com:5223',
    }).then(() => null, (e) => e)
    const err = await p as RegistrationError
    expect(err.code).toBe('malformed')
  })

  it('非法用户名在本地被拒绝（不发网络请求）', async () => {
    const p = registerAccount({
      domain: 'chat.example.com',
      username: 'bad user',
      password: 'pw',
    }).then(() => null, (e) => e)
    const err = await p as RegistrationError
    expect(err.code).toBe('malformed')
    expect(FakeWebSocket.instances.length).toBe(0)
  })
})
