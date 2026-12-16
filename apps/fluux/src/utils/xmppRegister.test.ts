import { afterEach, describe, it, expect, vi } from 'vitest'
import {
  buildRegisterIq,
  classifyProbeStatus,
  expandWebSocketUrlCandidates,
  extractIqErrorChild,
  extractStreamErrorCondition,
  isAuthOrStreamFailure,
  mapIqErrorChild,
  parseRegisterServerDomain,
  parseStreamBuffer,
  registerXmppAccount,
  resolveRegisterWebSocketUrls,
  validateRegisterUsername,
  XmppRegisterError,
} from './xmppRegister'

describe('validateRegisterUsername', () => {
  it('accepts letters, digits, dot, underscore and dash', () => {
    expect(validateRegisterUsername('alice')).toBe('alice')
    expect(validateRegisterUsername('Alice_1.x-2')).toBe('Alice_1.x-2')
  })

  it('trims surrounding whitespace', () => {
    expect(validateRegisterUsername('  bob  ')).toBe('bob')
  })

  it('rejects empty, illegal chars and edge separators', () => {
    expect(validateRegisterUsername('')).toBeNull()
    expect(validateRegisterUsername('a b')).toBeNull()
    expect(validateRegisterUsername('用户')).toBeNull()
    expect(validateRegisterUsername('.alice')).toBeNull()
    expect(validateRegisterUsername('alice.')).toBeNull()
    expect(validateRegisterUsername('-alice')).toBeNull()
    expect(validateRegisterUsername('alice-')).toBeNull()
  })
})

describe('parseRegisterServerDomain', () => {
  it('accepts bare domains and domain:port', () => {
    expect(parseRegisterServerDomain('chat.example.com')).toBe('chat.example.com')
    expect(parseRegisterServerDomain('chat.example.com:5443')).toBe('chat.example.com')
  })

  it('accepts full ws(s):// urls and ignores paths', () => {
    expect(parseRegisterServerDomain('wss://chat.example.com:5443/ws')).toBe('chat.example.com')
    expect(parseRegisterServerDomain('ws://chat.example.com/xmpp')).toBe('chat.example.com')
  })

  it('rejects non-domains', () => {
    expect(parseRegisterServerDomain('')).toBeNull()
    expect(parseRegisterServerDomain('not a domain')).toBeNull()
    expect(parseRegisterServerDomain('wss://bad host/ws')).toBeNull()
  })
})

describe('expandWebSocketUrlCandidates', () => {
  it('tries ejabberd default port 5443 with /ws, /xmpp then /xmpp-websocket for a bare domain', () => {
    expect(expandWebSocketUrlCandidates('chat.example.com')).toEqual([
      'wss://chat.example.com:5443/ws',
      'wss://chat.example.com:5443/xmpp',
      'wss://chat.example.com:5443/xmpp-websocket',
    ])
  })

  it('honours an explicit port', () => {
    expect(expandWebSocketUrlCandidates('chat.example.com:7443')).toEqual([
      'wss://chat.example.com:7443/ws',
      'wss://chat.example.com:7443/xmpp',
      'wss://chat.example.com:7443/xmpp-websocket',
    ])
  })

  it('keeps the entered url first, then probes same-origin standard paths (v11.5 wrong-path self-heal)', () => {
    // 用户照抄了别的服务器的 /xmpp，而自己的 ejabberd 只有 /ws：
    // 第一个候选原样直连，失败后自动补试 /ws，无需手改。
    expect(expandWebSocketUrlCandidates('wss://supernode.example.com:5443/xmpp')).toEqual([
      'wss://supernode.example.com:5443/xmpp',
      'wss://supernode.example.com:5443/ws',
      'wss://supernode.example.com:5443/xmpp-websocket',
    ])
  })

  it('keeps the entered path when it is already a standard one', () => {
    expect(expandWebSocketUrlCandidates('wss://chat.example.com/ws')).toEqual([
      'wss://chat.example.com/ws',
      'wss://chat.example.com/xmpp',
      'wss://chat.example.com/xmpp-websocket',
    ])
  })

  it('preserves the insecure ws:// scheme and query string of the entered url', () => {
    // 带 query 的地址与同名标准路径不去重（token 可能是服务端要求的一部分）
    expect(expandWebSocketUrlCandidates('ws://127.0.0.1:7070/ws?token=abc')).toEqual([
      'ws://127.0.0.1:7070/ws?token=abc',
      'ws://127.0.0.1:7070/ws',
      'ws://127.0.0.1:7070/xmpp',
      'ws://127.0.0.1:7070/xmpp-websocket',
    ])
  })

  it('normalises trailing slashes so entered path and standard path deduplicate', () => {
    expect(expandWebSocketUrlCandidates('wss://chat.example.com:5443/ws/')).toEqual([
      'wss://chat.example.com:5443/ws',
      'wss://chat.example.com:5443/xmpp',
      'wss://chat.example.com:5443/xmpp-websocket',
    ])
  })

  it('returns empty for invalid input', () => {
    expect(expandWebSocketUrlCandidates('')).toEqual([])
    expect(expandWebSocketUrlCandidates('no space allowed')).toEqual([])
    expect(expandWebSocketUrlCandidates('wss://bad host/ws')).toEqual([])
  })
})

describe('resolveRegisterWebSocketUrls', () => {
  it('delegates to expandWebSocketUrlCandidates', () => {
    expect(resolveRegisterWebSocketUrls('chat.example.com')).toEqual(
      expandWebSocketUrlCandidates('chat.example.com'),
    )
    expect(resolveRegisterWebSocketUrls('wss://chat.example.com/xmpp')).toEqual(
      expandWebSocketUrlCandidates('wss://chat.example.com/xmpp'),
    )
  })
})

describe('isAuthOrStreamFailure (v11.5 login retry classifier)', () => {
  it('marks SASL / auth failures as non-retryable', () => {
    expect(isAuthOrStreamFailure(new Error('SASL error: not-authorized'))).toBe(true)
    expect(isAuthOrStreamFailure(new Error('authentication failed: invalid-authzid'))).toBe(true)
    expect(isAuthOrStreamFailure(new Error('credentials-expired'))).toBe(true)
  })

  it('marks stream-level errors as non-retryable (the path itself works)', () => {
    expect(isAuthOrStreamFailure(new Error('stream:error <host-unknown/>'))).toBe(true)
    expect(isAuthOrStreamFailure(new Error('Bridge closed: policy-violation'))).toBe(true)
  })

  it('marks user cancellation as non-retryable', () => {
    expect(isAuthOrStreamFailure(new Error('ConnectionCancelledError'))).toBe(true)
    expect(isAuthOrStreamFailure(new Error('request aborted by disconnect'))).toBe(true)
  })

  it('lets transport-level failures retry (wrong path, handshake 404, timeout)', () => {
    expect(isAuthOrStreamFailure(new Error('WebSocket connection failed: Unexpected response code: 404'))).toBe(false)
    expect(isAuthOrStreamFailure(new Error('Connection attempt timed out'))).toBe(false)
    expect(isAuthOrStreamFailure('websocket closed')).toBe(false)
  })
})

describe('buildRegisterIq', () => {
  it('builds a get query', () => {
    expect(buildRegisterIq('r1', 'get', 'alice', 'pw')).toBe(
      "<iq type='get' id='r1'><query xmlns='jabber:iq:register'/></iq>",
    )
  })

  it('builds a set query with escaped credentials', () => {
    const iq = buildRegisterIq('r2', 'set', 'ali<ce', "p&w")
    expect(iq).toBe(
      "<iq type='set' id='r2'><query xmlns='jabber:iq:register'>"
      + '<username>ali&lt;ce</username><password>p&amp;w</password></query></iq>',
    )
  })
})

describe('stream buffer parsing (DOM)', () => {
  it('parses partial stream data with wrapped root', () => {
    const doc = parseStreamBuffer(
      "<stream:stream from='example.com' version='1.0'>"
      + "<iq type='result' id='reg-get-1'><query xmlns='jabber:iq:register'/></iq>",
    )
    expect(doc).not.toBeNull()
    const iq = Array.from(doc!.getElementsByTagName('iq')).find((el) => el.getAttribute('id') === 'reg-get-1')
    expect(iq?.getAttribute('type')).toBe('result')
  })

  it('returns null for incomplete or malformed xml', () => {
    // strict XML：截断的标签报 parsererror → 返回 null 等待更多数据；
    // 游离文本等解析器差异输入不在此断言（由 REGISTER_TIMEOUT_MS 兜底）
    expect(parseStreamBuffer("<iq type='res")).toBeNull()
    expect(parseStreamBuffer("<stream:stream from='x'><iq type='res")).toBeNull()
  })

  it('strips RFC 7395 open/close framing elements from the buffer (v11.7)', () => {
    const doc = parseStreamBuffer(
      "<open xmlns='urn:ietf:params:xml:ns:xmpp-framing' from='x' version='1.0'/>"
      + "<iq type='result' id='reg-get-1'/>"
      + "<close xmlns='urn:ietf:params:xml:ns:xmpp-framing'/>",
    )
    expect(doc).not.toBeNull()
    expect(doc!.getElementsByTagName('open')).toHaveLength(0)
    expect(doc!.getElementsByTagName('close')).toHaveLength(0)
    expect(doc!.getElementsByTagName('iq')).toHaveLength(1)
  })

  it('extracts the stream error condition, skipping the human-readable text (v11.7)', () => {
    const fragment = "<stream:error xmlns:stream='http://etherx.jabber.org/streams'>"
      + "<text xml:lang='en' xmlns='urn:ietf:params:xml:ns:xmpp-streams'>not well-formed</text>"
      + "<not-well-formed xmlns='urn:ietf:params:xml:ns:xmpp-streams'/></stream:error>"
    expect(extractStreamErrorCondition(fragment)).toBe('not-well-formed')
    expect(extractStreamErrorCondition("<stream:error><host-unknown xmlns='urn:ietf:params:xml:ns:xmpp-stanzas'/></stream:error>")).toBe('host-unknown')
    expect(extractStreamErrorCondition('no error here')).toBe('stream error')
    // 未闭合片段（分帧到达中）：仍能提取条件
    expect(extractStreamErrorCondition("<stream:error><policy-violation ")).toBe('policy-violation')
  })

  it('extracts the defined error child from an error iq', () => {
    const doc = parseStreamBuffer(
      "<iq type='error' id='reg-set-1'>"
      + "<error type='cancel'><conflict xmlns='urn:ietf:params:xml:ns:xmpp-stanzas'/></error></iq>",
    )!
    const iq = Array.from(doc.getElementsByTagName('iq')).find((el) => el.getAttribute('id') === 'reg-set-1')!
    expect(extractIqErrorChild(iq)).toBe('conflict')
    expect(mapIqErrorChild('conflict')).toBe('conflict')
    expect(mapIqErrorChild('service-unavailable')).toBe('unavailable')
    expect(mapIqErrorChild('policy-violation')).toBe('constraint')
    expect(mapIqErrorChild(null)).toBe('unknown')
  })
})

describe('XmppRegisterError', () => {
  it('carries the error code', () => {
    const err = new XmppRegisterError('conflict', 'taken')
    expect(err.code).toBe('conflict')
    expect(err.message).toBe('taken')
    expect(err.name).toBe('XmppRegisterError')
  })
})

// ---------------------------------------------------------------------------
// v11.5：候选地址轮试与胜出 URL（模拟 WebSocket 的端到端注册流程）
// ---------------------------------------------------------------------------

/** 最小 WebSocket 桩：记录 URL 与发送内容，测试代码手动驱动服务端应答 */
class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  url: string
  readyState = FakeWebSocket.CONNECTING
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null
  sent: string[] = []
  // 服务端已应答的阶段标记（由测试通过 pump 控制）
  answeredFeatures = false
  answeredGet = false
  answeredSet = false
  /** set 阶段返回的 iq（默认 result，测试可改为 error） */
  setAnswer = "<iq xmlns='jabber:client' type='result' id='reg-set-1'/>"

  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.()
  }

  // ---- 测试驱动辅助（扮演服务端） ----

  open(): void {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.()
  }

  message(text: string): void {
    this.onmessage?.({ data: text })
  }

  /** 按 registerOverSocket 的阶段推进，回放服务端应答（RFC 7395：<open/> 后跟 features） */
  pump(): void {
    const all = this.sent.join('\n')
    if (!this.answeredFeatures) {
      this.answeredFeatures = true
      this.message(
        "<open xmlns='urn:ietf:params:xml:ns:xmpp-framing' from='chat.example.com' version='1.0' xml:lang='en'/>"
        + "<stream:features><mechanisms xmlns='urn:ietf:params:xml:ns:xmpp-sasl'><mechanism>PLAIN</mechanism></mechanisms></stream:features>",
      )
    } else if (!this.answeredGet && all.includes("<iq type='get' id='reg-get-1'>")) {
      this.answeredGet = true
      this.message("<iq xmlns='jabber:client' type='result' id='reg-get-1'><query xmlns='jabber:iq:register'/></iq>")
    } else if (!this.answeredSet && all.includes("<iq type='set' id='reg-set-1'>")) {
      this.answeredSet = true
      this.message(this.setAnswer)
    }
    // 未匹配则等待下一次 send 后再 pump
  }
}

describe('classifyProbeStatus (v11.6 HTTP pre-probe verdicts)', () => {
  it('marks 2xx and upgrade-required statuses as alive', () => {
    expect(classifyProbeStatus(200)).toBe('alive')
    expect(classifyProbeStatus(204)).toBe('alive')
    // Prosody 对普通 GET 返回 400（只接受升级握手）——路径存在，不能误杀
    expect(classifyProbeStatus(400)).toBe('alive')
    expect(classifyProbeStatus(405)).toBe('alive')
    expect(classifyProbeStatus(426)).toBe('alive')
  })

  it('marks 404/410 as dead and everything else as unknown', () => {
    expect(classifyProbeStatus(404)).toBe('dead')
    expect(classifyProbeStatus(410)).toBe('dead')
    expect(classifyProbeStatus(301)).toBe('unknown')
    expect(classifyProbeStatus(401)).toBe('unknown')
    expect(classifyProbeStatus(500)).toBe('unknown')
  })
})

describe('registerXmppAccount (candidates and winning url)', () => {
  afterEach(() => {
    FakeWebSocket.instances = []
    vi.unstubAllGlobals()
  })

  it('retries the next candidate after a transport failure and reports the winning url', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    stubProbeFetch(() => ({ status: 200 }))
    // 用户填了完整地址但路径是 /xmpp（服务器实际只有 /ws）——v11.5 前的场景必失败
    const promise = registerXmppAccount({
      username: 'alice',
      password: 'pw',
      server: 'wss://chat.example.com:5443/xmpp',
    })

    // 第 1 条连接（/xmpp）：握手失败（404 → onerror）
    await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    FakeWebSocket.instances[0].onerror?.()

    // 第 2 条连接（/ws）：完整走通 features → get → set
    await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBe(2))
    const second = FakeWebSocket.instances[1]
    expect(second.url).toBe('wss://chat.example.com:5443/ws')
    second.open()
    second.pump()
    second.pump()
    second.pump()

    const result = await promise
    expect(result.jid).toBe('alice@chat.example.com')
    expect(result.domain).toBe('chat.example.com')
    expect(result.websocketUrl).toBe('wss://chat.example.com:5443/ws')
  })

  it('stops retrying when the server explicitly rejects the registration (conflict)', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    stubProbeFetch(() => ({ status: 200 }))
    const promise = registerXmppAccount({
      username: 'alice',
      password: 'pw',
      server: 'chat.example.com',
    })

    await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    const first = FakeWebSocket.instances[0]
    first.setAnswer =
      "<iq xmlns='jabber:client' type='error' id='reg-set-1'>"
      + "<error type='cancel'><conflict xmlns='urn:ietf:params:xml:ns:xmpp-stanzas'/></error></iq>"
    first.open()
    first.pump()
    first.pump()
    first.pump()

    await expect(promise).rejects.toMatchObject({ code: 'conflict' })
    // 服务器明确答复后不再换地址重试
    expect(FakeWebSocket.instances.length).toBe(1)
  })

  it('exposes every attempted url through the candidate list order', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    stubProbeFetch(() => ({ status: 200 }))
    const promise = registerXmppAccount({
      username: 'bob',
      password: 'pw',
      server: 'chat.example.com:7443',
    })

    // 三个候选全部失败（网络层）→ 最后抛出 network
    for (let i = 0; i < 3; i++) {
      await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBe(i + 1))
      FakeWebSocket.instances[i].onerror?.()
    }
    await expect(promise).rejects.toMatchObject({ code: 'network' })
    expect(FakeWebSocket.instances.map((ws) => ws.url)).toEqual([
      'wss://chat.example.com:7443/ws',
      'wss://chat.example.com:7443/xmpp',
      'wss://chat.example.com:7443/xmpp-websocket',
    ])
  })
})

// ---------------------------------------------------------------------------
// v11.6：HTTP GET 预探测 —— 挑路径、免 404 噪声、给出可直接展示的诊断
// ---------------------------------------------------------------------------

/** fetch 探测桩：按 URL 返回状态码（'throw' 模拟无应答/CORS 拦截），未命中默认 200 */
function stubProbeFetch(byUrl: (url: string) => { status: number } | 'throw' | undefined): void {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const spec = byUrl(String(input))
    if (spec === 'throw') throw new TypeError('Failed to fetch')
    const status = spec?.status ?? 200
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => 'ejabberd ejabberd_http_ws',
    }
  }))
}

describe('registerXmppAccount (v11.6 probe diagnostics)', () => {
  afterEach(() => {
    FakeWebSocket.instances = []
    vi.unstubAllGlobals()
  })

  it('skips all WebSocket attempts and reports a path diagnosis when every candidate answers 404', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    stubProbeFetch(() => ({ status: 404 }))
    await expect(
      registerXmppAccount({ username: 'alice', password: 'pw', server: 'chat.example.com' }),
    ).rejects.toMatchObject({
      code: 'ws-path-not-found',
      details: [
        'wss://chat.example.com:5443/ws → HTTP 404 (path not found)',
        'wss://chat.example.com:5443/xmpp → HTTP 404 (path not found)',
        'wss://chat.example.com:5443/xmpp-websocket → HTTP 404 (path not found)',
      ],
    })
    // F12 里不再出现一串 404：根本没开任何 WebSocket
    expect(FakeWebSocket.instances).toHaveLength(0)
  })

  it('opens the WebSocket only on the probed-alive path and skips the 404 ones', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    stubProbeFetch((url) => (url.endsWith('/ws') ? { status: 200 } : { status: 404 }))
    // 用户照抄了别处的 /xmpp；探测发现 /ws 才是活路径 → 直接连 /ws，无 404 噪声
    const promise = registerXmppAccount({
      username: 'alice',
      password: 'pw',
      server: 'wss://chat.example.com:5443/xmpp',
    })

    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1))
    const only = FakeWebSocket.instances[0]
    expect(only.url).toBe('wss://chat.example.com:5443/ws')
    only.open()
    only.pump()
    only.pump()
    only.pump()

    const result = await promise
    expect(result.websocketUrl).toBe('wss://chat.example.com:5443/ws')
  })

  it('treats HTTP 400 upgrade-required as an existing path (Prosody behavior)', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    stubProbeFetch((url) => (url.endsWith('/xmpp-websocket') ? { status: 400 } : { status: 404 }))
    const promise = registerXmppAccount({ username: 'bob', password: 'pw', server: 'chat.example.com' })

    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1))
    const only = FakeWebSocket.instances[0]
    expect(only.url).toBe('wss://chat.example.com:5443/xmpp-websocket')
    only.open()
    only.pump()
    only.pump()
    only.pump()

    await expect(promise).resolves.toMatchObject({ websocketUrl: 'wss://chat.example.com:5443/xmpp-websocket' })
  })

  it('falls back to legacy candidate rotation when probes get no answer, then reports unreachable', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    // fetch 全部失败（CORS/CSP/断网）：探测不可判定 → 退回 v11.5 轮试
    stubProbeFetch(() => 'throw')
    const promise = registerXmppAccount({ username: 'bob', password: 'pw', server: 'chat.example.com:7443' })
    for (let i = 0; i < 3; i++) {
      await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBe(i + 1))
      FakeWebSocket.instances[i].onerror?.()
    }
    // WebSocket 也不可达 + 探测无应答 → 服务器不可达（而非笼统的 network）
    await expect(promise).rejects.toMatchObject({ code: 'server-unreachable' })
    expect(FakeWebSocket.instances.map((ws) => ws.url)).toEqual([
      'wss://chat.example.com:7443/ws',
      'wss://chat.example.com:7443/xmpp',
      'wss://chat.example.com:7443/xmpp-websocket',
    ])
  })

  it('keeps code network with the full probe table when an alive path still fails at the WebSocket layer', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    stubProbeFetch((url) => (url.endsWith('/ws') ? { status: 200 } : { status: 404 }))
    const promise = registerXmppAccount({ username: 'bob', password: 'pw', server: 'chat.example.com' })
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1))
    FakeWebSocket.instances[0].onerror?.()

    const err: XmppRegisterError = await promise.then(
      () => { throw new Error('expected rejection') },
      (e: XmppRegisterError) => e,
    )
    expect(err.code).toBe('network')
    // 诊断表 = 探测行 + 每次 WebSocket 尝试的实际结果（v11.7）
    expect(err.details).toEqual([
      'wss://chat.example.com:5443/ws → HTTP 200 (path exists)',
      'wss://chat.example.com:5443/xmpp → HTTP 404 (path not found)',
      'wss://chat.example.com:5443/xmpp-websocket → HTTP 404 (path not found)',
      'wss://chat.example.com:5443/ws → websocket error (handshake or transport)',
    ])
  })
})

// ---------------------------------------------------------------------------
// v11.7：RFC 7395 <open/> 帧 —— WebSocket 绑定唯一合法的流开启方式
// ---------------------------------------------------------------------------

describe('registerXmppAccount (v11.7 RFC 7395 framing)', () => {
  afterEach(() => {
    FakeWebSocket.instances = []
    vi.unstubAllGlobals()
  })

  it('opens the stream with a self-closing <open/> frame and closes with <close/>', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    stubProbeFetch(() => ({ status: 200 }))
    const promise = registerXmppAccount({ username: 'alice', password: 'pw', server: 'chat.example.com' })
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1))
    const ws = FakeWebSocket.instances[0]
    ws.open()
    // 第一帧必须是 RFC 7395 自闭合 <open/>，不再是经典 <stream:stream> 头
    expect(ws.sent[0]).toContain("<open xmlns='urn:ietf:params:xml:ns:xmpp-framing'")
    expect(ws.sent[0]).toContain("to='chat.example.com'")
    expect(ws.sent[0].trim().endsWith('/>')).toBe(true)
    expect(ws.sent[0]).not.toContain('<stream:stream')
    expect(ws.sent[0]).not.toContain('<?xml')
    ws.pump()
    ws.pump()
    ws.pump()
    await promise
    expect(ws.sent[ws.sent.length - 1]).toContain("<close xmlns='urn:ietf:params:xml:ns:xmpp-framing'")
  })

  it('reports stream-error with the extracted condition and stops without retrying other paths', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    stubProbeFetch(() => ({ status: 200 }))
    const promise = registerXmppAccount({ username: 'alice', password: 'pw', server: 'chat.example.com' })
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1))
    const ws = FakeWebSocket.instances[0]
    ws.open()
    ws.message("<open xmlns='urn:ietf:params:xml:ns:xmpp-framing' from='chat.example.com' version='1.0' xml:lang='en'/>")
    ws.message("<stream:error xmlns:stream='http://etherx.jabber.org/streams'><text xml:lang='en' xmlns='urn:ietf:params:xml:ns:xmpp-streams'>not well-formed</text><not-well-formed xmlns='urn:ietf:params:xml:ns:xmpp-streams'/></stream:error>")

    const err: XmppRegisterError = await promise.then(
      () => { throw new Error('expected rejection') },
      (e: XmppRegisterError) => e,
    )
    expect(err.code).toBe('stream-error')
    expect(err.message).toContain('not-well-formed')
    // 流错误 = 路径已通、注册本身被拒：不再换地址重试
    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(err.details).toEqual(expect.arrayContaining([
      expect.stringContaining('HTTP 200 (path exists)'),
      expect.stringContaining('stream error: not-well-formed'),
    ]))
  })

  it('labels a close-before-open failure as a handshake failure in the diagnostics', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    stubProbeFetch(() => ({ status: 200 }))
    const promise = registerXmppAccount({ username: 'bob', password: 'pw', server: 'chat.example.com' })
    // 三个候选全部「未 open 就被关」→ 逐个驱动
    for (let i = 0; i < 3; i++) {
      await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBe(i + 1))
      FakeWebSocket.instances[i].close() // 未 open 就被关：握手层失败
    }
    const err: XmppRegisterError = await promise.then(
      () => { throw new Error('expected rejection') },
      (e: XmppRegisterError) => e,
    )
    expect(err.code).toBe('network')
    expect(err.details).toEqual(expect.arrayContaining([
      expect.stringContaining('websocket handshake failed'),
    ]))
  })
})
