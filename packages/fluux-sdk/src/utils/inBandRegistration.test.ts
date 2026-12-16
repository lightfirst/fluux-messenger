/**
 * XEP-0077 In-Band Registration over WebSocket — unit tests.
 *
 * The WebSocket global is replaced with a scripted fake so each test can drive
 * the stream frame by frame, exactly as an ejabberd RFC 7395 endpoint would.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  registerInBandAccount,
  isUsernameNodeValid,
  RegistrationError,
} from './inBandRegistration'

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3

  readyState = FakeWebSocket.CONNECTING
  sent: string[] = []
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null

  constructor(public url: string, public protocol?: string) {
    FakeWebSocket.instances.push(this)
  }

  send(data: string) { this.sent.push(data) }
  close() {
    if (this.closed) return
    this.closed = true
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.()
  }

  // Test drivers
  open() {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.()
  }
  receive(text: string) { this.onmessage?.({ data: text }) }
  transportError() { this.onerror?.() }
}

const realWebSocket = globalThis.WebSocket

describe('inBandRegistration', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    FakeWebSocket.instances = []
    vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  /** Drive the standard opening handshake for the latest socket. */
  const handshake = (openFrame = "<open xmlns='urn:ietf:params:xml:ns:xmpp-framing' to='example.com' version='1.0'/>") => {
    const socket = FakeWebSocket.instances.at(-1)!
    socket.open()
    socket.receive(openFrame)
    return socket
  }

  it('validates username nodes locally', () => {
    expect(isUsernameNodeValid('thatlight')).toBe(true)
    expect(isUsernameNodeValid('user.name-1_x')).toBe(true)
    expect(isUsernameNodeValid('User')).toBe(false)
    expect(isUsernameNodeValid('a b')).toBe(false)
    expect(isUsernameNodeValid('')).toBe(false)
  })

  it('performs the full get/set round-trip with plain fields', async () => {
    const done = registerInBandAccount({
      websocketUrls: ['wss://example.com:5443/ws'],
      domain: 'example.com',
      username: 'ThatLight',
      password: 'secret',
    })

    const socket = handshake()
    expect(socket.protocol).toBe('xmpp')
    expect(socket.sent[0]).toContain("<open xmlns=\"urn:ietf:params:xml:ns:xmpp-framing\" to=\"example.com\"")
    expect(socket.sent[1]).toContain("type=\"get\"")
    expect(socket.sent[1]).toContain("xmlns=\"jabber:iq:register\"")

    socket.receive("<iq type='result' id='fluux-ibr-1'><query xmlns='jabber:iq:register'><instructions>Choose a username and password</instructions><username/><password/></query></iq>")

    await vi.advanceTimersByTimeAsync(0)
    expect(socket.sent[2]).toContain('type="set"')
    expect(socket.sent[2]).toContain('<username>thatlight</username>')
    expect(socket.sent[2]).toContain('<password>secret</password>')

    socket.receive("<iq type='result' id='fluux-ibr-2'/>")
    await expect(done).resolves.toEqual({
      domain: 'example.com',
      username: 'thatlight',
      jid: 'thatlight@example.com',
      endpoint: 'wss://example.com:5443/ws',
    })
  })

  it('mirrors a jabber:x:data registration form', async () => {
    const done = registerInBandAccount({
      websocketUrls: ['wss://example.com:5443/ws'],
      domain: 'example.com',
      username: 'alice',
      password: 'pw',
    })
    const socket = handshake()
    socket.receive("<iq type='result' id='fluux-ibr-1'><query xmlns='jabber:iq:register'><x xmlns='jabber:x:data' type='form'><field var='username' type='text-single'><required/><value/></field><field var='password' type='text-private'><required/></field></x></query></iq>")

    await vi.advanceTimersByTimeAsync(0)
    expect(socket.sent[2]).toContain("xmlns=\"jabber:x:data\" type=\"submit\"")
    expect(socket.sent[2]).toContain("<field var=\"username\"><value>alice</value></field>")
    expect(socket.sent[2]).toContain("<field var=\"password\"><value>pw</value></field>")

    socket.receive("<iq type='result' id='fluux-ibr-2'/>")
    await expect(done).resolves.toBeTruthy()
  })

  it('maps a conflict error and does not try further endpoints', async () => {
    const done = registerInBandAccount({
      websocketUrls: ['wss://a.example/ws', 'wss://b.example/ws'],
      domain: 'example.com',
      username: 'taken',
      password: 'pw',
    })
    const socket = handshake()
    socket.receive("<iq type='result' id='fluux-ibr-1'><query xmlns='jabber:iq:register'><username/><password/></query></iq>")
    await vi.advanceTimersByTimeAsync(0)
    socket.receive("<iq type='error' id='fluux-ibr-2'><error type='cancel' code='409'><conflict xmlns='urn:ietf:params:xml:ns:xmpp-stanzas'/></error></iq>")

    await expect(done).rejects.toMatchObject({ reason: 'conflict' })
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('rejects with not-allowed when registration is disabled', async () => {
    const done = registerInBandAccount({
      websocketUrls: ['wss://example.com:5443/ws'],
      domain: 'example.com',
      username: 'alice',
      password: 'pw',
    })
    const socket = handshake()
    socket.receive("<iq type='error' id='fluux-ibr-1'><error type='cancel' code='503'><service-unavailable xmlns='urn:ietf:params:xml:ns:xmpp-stanzas'/></error></iq>")
    await expect(done).rejects.toMatchObject({ reason: 'not-allowed', condition: 'service-unavailable' })
  })

  it('surfaces server-provided error text on not-acceptable', async () => {
    const done = registerInBandAccount({
      websocketUrls: ['wss://example.com:5443/ws'],
      domain: 'example.com',
      username: 'alice',
      password: 'x',
    })
    const socket = handshake()
    socket.receive("<iq type='result' id='fluux-ibr-1'><query xmlns='jabber:iq:register'><username/><password/></query></iq>")
    await vi.advanceTimersByTimeAsync(0)
    socket.receive("<iq type='error' id='fluux-ibr-2'><error type='modify' code='406'><not-acceptable xmlns='urn:ietf:params:xml:ns:xmpp-stanzas'/><text xmlns='urn:ietf:params:xml:ns:xmpp-stanzas'>Passwords must be at least 8 characters</text></error></iq>")
    const error = await done.catch((e) => e)
    expect(error).toBeInstanceOf(RegistrationError)
    expect(error.reason).toBe('not-acceptable')
    expect(error.serverText).toBe('Passwords must be at least 8 characters')
  })

  it('tries the next endpoint on a transport failure and succeeds there', async () => {
    const done = registerInBandAccount({
      websocketUrls: ['wss://dead.example/ws', 'wss://live.example:5443/ws'],
      domain: 'example.com',
      username: 'alice',
      password: 'pw',
    })
    await vi.advanceTimersByTimeAsync(0)
    const dead = FakeWebSocket.instances[0]
    dead.transportError()

    await vi.advanceTimersByTimeAsync(0)
    const live = handshake()
    expect(live.url).toBe('wss://live.example:5443/ws')
    live.receive("<iq type='result' id='fluux-ibr-1'><query xmlns='jabber:iq:register'><username/><password/></query></iq>")
    await vi.advanceTimersByTimeAsync(0)
    live.receive("<iq type='result' id='fluux-ibr-2'/>")
    await expect(done).resolves.toMatchObject({ endpoint: 'wss://live.example:5443/ws' })
  })

  it('rejects unsupported required fields without registering', async () => {
    const done = registerInBandAccount({
      websocketUrls: ['wss://example.com:5443/ws'],
      domain: 'example.com',
      username: 'alice',
      password: 'pw',
    })
    const socket = handshake()
    socket.receive("<iq type='result' id='fluux-ibr-1'><query xmlns='jabber:iq:register'><x xmlns='jabber:x:data' type='form'><field var='username'><required/></field><field var='password'><required/></field><field var='captcha'><required/></field></x></query></iq>")
    await expect(done).rejects.toMatchObject({ reason: 'unsupported-fields' })
  })

  it('rejects an invalid username before opening any socket', async () => {
    const done = registerInBandAccount({
      websocketUrls: ['wss://example.com:5443/ws'],
      domain: 'example.com',
      username: 'Bad User!',
      password: 'pw',
    })
    await expect(done).rejects.toMatchObject({ reason: 'invalid-username' })
    expect(FakeWebSocket.instances).toHaveLength(0)
  })

  it('times out when the server never answers', async () => {
    const done = registerInBandAccount({
      websocketUrls: ['wss://example.com:5443/ws'],
      domain: 'example.com',
      username: 'alice',
      password: 'pw',
      timeoutMs: 1000,
    })
    const assertion = expect(done).rejects.toMatchObject({ reason: 'timeout' })
    handshake()
    await vi.advanceTimersByTimeAsync(1000)
    await assertion
  })

  it('treats an early <close/> as a network failure', async () => {
    const done = registerInBandAccount({
      websocketUrls: ['wss://example.com:5443/ws'],
      domain: 'example.com',
      username: 'alice',
      password: 'pw',
    })
    const assertion = expect(done).rejects.toMatchObject({ reason: 'network' })
    const socket = handshake()
    socket.receive("<close xmlns='urn:ietf:params:xml:ns:xmpp-framing'/>")
    await assertion
  })
})
