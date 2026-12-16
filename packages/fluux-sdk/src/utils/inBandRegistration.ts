/**
 * XEP-0077: In-Band Registration over a dedicated WebSocket stream (RFC 7395).
 *
 * Account creation happens BEFORE any credentials exist, so it cannot reuse the
 * logged-in client: this module opens a short-lived, unauthenticated XMPP
 * stream on its own WebSocket, performs the register get/set round-trip and
 * closes the stream again.
 *
 * Flow per endpoint:
 * 1. `new WebSocket(url, 'xmpp')` and send the RFC 7395 `<open/>` framing
 *    element addressed to the XMPP domain (vhost).
 * 2. On the server's `<open/>` confirmation, send
 *    `<iq type='get'><query xmlns='jabber:iq:register'/></iq>` to read the
 *    registration form (also detects a server with registration disabled).
 * 3. Submit `<iq type='set'>` with username/password — mirroring the announced
 *    shape (plain fields or a `jabber:x:data` form).
 * 4. A `<iq type='result'/>` completes the registration; an error iq is mapped
 *    to a typed {@link RegistrationError}.
 *
 * Definitive server answers (conflict, not-acceptable, …) are final; transport
 * failures (cannot connect, timeout) make {@link registerInBandAccount} try the
 * next endpoint candidate.
 *
 * @see https://xmpp.org/extensions/xep-0077.html
 * @see https://datatracker.ietf.org/doc/html/rfc7395
 * @module utils/inBandRegistration
 */
import { parse as parseXml, Element } from 'ltx'
import { NS_REGISTER, NS_DATA_FORMS } from '../core/namespaces'

/** RFC 7395 WebSocket framing namespace. */
const NS_FRAMING = 'urn:ietf:params:xml:ns:xmpp-framing'
/** RFC 6120 stanza error condition namespace. */
const NS_STANZAS = 'urn:ietf:params:xml:ns:xmpp-stanzas'

/** Default budget for the whole register get/set round-trip on one endpoint. */
export const IN_BAND_REGISTRATION_TIMEOUT_MS = 15000

/** The single WebSocket subprotocol mandated by RFC 7395. */
const WS_SUBPROTOCOL = 'xmpp'

/**
 * Why a registration attempt failed. The reason drives both the user-facing
 * message and the endpoint-retry decision in {@link registerInBandAccount}.
 */
export type RegistrationFailureReason =
  /** The requested account already exists on the server. */
  | 'conflict'
  /** Username or password rejected by the server's registration policy. */
  | 'not-acceptable'
  /** The server refuses new registrations (closed, forbidden, unavailable). */
  | 'not-allowed'
  /** The server requires fields this client cannot fill (CAPTCHA, email…). */
  | 'unsupported-fields'
  /** The username does not pass local node validation. */
  | 'invalid-username'
  /** The endpoint URL or stream target is unusable. */
  | 'invalid-url'
  /** The endpoint could not be reached or died mid-registration. */
  | 'network'
  /** The server did not complete the round-trip within the budget. */
  | 'timeout'
  /** The server answered in a way this flow cannot interpret. */
  | 'protocol'

/**
 * Failures that justify trying the next endpoint candidate. Everything else is
 * a definitive answer from a reachable server and is surfaced as-is.
 */
const TRANSPORT_REASONS: ReadonlySet<RegistrationFailureReason> = new Set([
  'network',
  'timeout',
  'invalid-url',
])

/**
 * A registration failure with a typed reason, the raw stanza condition (when
 * one arrived) and any human-readable text the server attached.
 */
export class RegistrationError extends Error {
  readonly reason: RegistrationFailureReason
  readonly condition?: string
  readonly serverText?: string

  constructor(
    reason: RegistrationFailureReason,
    message: string,
    condition?: string,
    serverText?: string
  ) {
    super(message)
    this.name = 'RegistrationError'
    this.reason = reason
    this.condition = condition
    this.serverText = serverText
  }
}

export interface InBandRegistrationOptions {
  /**
   * Ordered WebSocket endpoint candidates (e.g. from
   * `resolveWebSocketUrlCandidates`); tried in order until one registers.
   */
  websocketUrls: string[]
  /** XMPP domain (vhost) for the stream `to` attribute, e.g. 'example.com'. */
  domain: string
  /** Local part of the account to create; lower-cased before use. */
  username: string
  /** Password for the new account. */
  password: string
  /** Overall budget per endpoint (default {@link IN_BAND_REGISTRATION_TIMEOUT_MS}). */
  timeoutMs?: number
  /** Observer for protocol-level diagnostics (sent/received XML summaries). */
  onLog?: (message: string) => void
}

export interface InBandRegistrationResult {
  domain: string
  username: string
  /** Bare JID of the freshly created account. */
  jid: string
  /** The endpoint that performed the registration. */
  endpoint: string
}

/**
 * Local username (node) validation, mirroring the practical intersection of
 * nodeprep across servers: lowercase letters, digits, dot, underscore, hyphen.
 * The server re-validates authoritatively.
 */
export function isUsernameNodeValid(username: string): boolean {
  return /^[a-z0-9._-]{1,1023}$/.test(username)
}

/**
 * Register a new account via XEP-0077 on the first reachable endpoint.
 *
 * Definitive server answers short-circuit the candidate list; transport
 * failures move on to the next candidate. Throws the last error when every
 * candidate failed.
 */
export async function registerInBandAccount(
  options: InBandRegistrationOptions
): Promise<InBandRegistrationResult> {
  const domain = options.domain.trim().toLowerCase()
  if (!domain || /\s|[/@?#]/.test(domain)) {
    throw new RegistrationError('invalid-url', `Invalid XMPP domain: "${options.domain}"`)
  }
  const username = options.username.trim().toLowerCase()
  if (!isUsernameNodeValid(username)) {
    throw new RegistrationError(
      'invalid-username',
      `Invalid username: "${options.username}". Use lowercase letters, digits, dot, underscore or hyphen.`
    )
  }
  if (!options.password) {
    throw new RegistrationError('not-acceptable', 'Password must not be empty.')
  }

  let lastError: unknown
  for (const endpoint of options.websocketUrls) {
    try {
      return await registerOnEndpoint(endpoint, domain, username, options.password, options.timeoutMs, options.onLog)
    } catch (error) {
      lastError = error
      // A definitive answer came from a reachable server: it stands, the other
      // endpoints would only repeat it or register elsewhere.
      if (error instanceof RegistrationError && !TRANSPORT_REASONS.has(error.reason)) throw error
    }
  }
  throw lastError instanceof Error ? lastError : new Error('In-band registration failed')
}

/** Stream-level element names that carry the `stream:` prefix over WebSocket. */
function isStreamPrefixed(name: string, local: string): boolean {
  return name === local || name === `stream:${local}`
}

/**
 * Map a stanza error condition to a typed failure reason.
 *
 * Host/vhost-level conditions mean this endpoint cannot serve the domain at
 * all, so they map to 'network' and the caller tries the next candidate.
 * Registration-disabled conditions are definitive answers: the server is
 * reachable and the other candidates would answer the same way.
 */
function conditionToReason(condition: string): RegistrationFailureReason {
  switch (condition) {
    case 'conflict':
      return 'conflict'
    case 'not-acceptable':
      return 'not-acceptable'
    case 'service-unavailable':
    case 'feature-not-implemented':
    case 'item-not-found':
    case 'not-allowed':
    case 'registration-required':
    case 'policy-violation':
    case 'resource-constraint':
    case 'internal-server-error':
    case 'forbidden':
      return 'not-allowed'
    case 'host-gone':
    case 'host-unknown':
    case 'remote-server-not-found':
    case 'remote-server-timeout':
      return 'network'
    default:
      return 'protocol'
  }
}

/** Human-facing English summary of a mapped failure (the UI localizes further). */
function reasonMessage(reason: RegistrationFailureReason, condition?: string, serverText?: string): string {
  const detail = serverText ? `: ${serverText}` : condition ? ` (${condition})` : ''
  switch (reason) {
    case 'conflict': return `The username is already taken${detail}`
    case 'not-acceptable': return `The server rejected the username or password${detail}`
    case 'not-allowed': return `The server does not allow this registration${detail}`
    case 'unsupported-fields': return `The server requires extra verification this client does not support${detail}`
    case 'invalid-username': return `Invalid username${detail}`
    case 'invalid-url': return `Invalid server address${detail}`
    case 'network': return `Could not reach the server${detail}`
    case 'timeout': return `The server did not answer in time${detail}`
    case 'protocol': return `The server sent an unexpected response${detail}`
  }
}

/** Extract (condition, serverText) from an error iq and build the typed error. */
function iqToRegistrationError(iq: Element): RegistrationError {
  const error = iq.getChild('error')
  let condition: string | undefined
  let serverText: string | undefined
  if (error) {
    for (const child of error.children) {
      if (!(child instanceof Element)) continue
      if (!condition && child.attrs.xmlns === NS_STANZAS) {
        condition = child.name
      } else if (child.name === 'text' && child.attrs.xmlns === NS_STANZAS) {
        const text = child.getText()
        if (text) serverText = text
      }
    }
  }
  const reason = conditionToReason(condition ?? '')
  return new RegistrationError(reason, reasonMessage(reason, condition, serverText), condition, serverText)
}

/**
 * Run the full registration round-trip on one endpoint.
 *
 * Resolves with the created account; rejects with a {@link RegistrationError}.
 * The socket is always closed before the promise settles.
 */
function registerOnEndpoint(
  endpoint: string,
  domain: string,
  username: string,
  password: string,
  timeoutMs: number = IN_BAND_REGISTRATION_TIMEOUT_MS,
  onLog?: (message: string) => void
): Promise<InBandRegistrationResult> {
  return new Promise<InBandRegistrationResult>((resolve, reject) => {
    let socket: WebSocket
    try {
      socket = new WebSocket(endpoint, WS_SUBPROTOCOL)
    } catch {
      reject(new RegistrationError('invalid-url', reasonMessage('invalid-url'), undefined, endpoint))
      return
    }

    const log = (message: string) => { try { onLog?.(message) } catch { /* logging must not break registration */ } }

    let settled = false
    let openConfirmed = false
    let phase: 'form' | 'submit' | null = null
    let currentIqId: string | null = null
    let iqSeq = 0

    const finish = (error?: RegistrationError) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.onopen = null
      socket.onmessage = null
      socket.onerror = null
      socket.onclose = null
      try { socket.close() } catch { /* already closed */ }
      if (error) reject(error)
      else resolve({ domain, username, jid: `${username}@${domain}`, endpoint })
    }

    const timer = setTimeout(() => {
      finish(new RegistrationError('timeout', reasonMessage('timeout')))
    }, timeoutMs)

    const send = (element: Element) => {
      log(`IBR -> ${element.toString()}`)
      socket.send(element.toString())
    }

    const sendOpen = () => {
      send(new Element('open', { xmlns: NS_FRAMING, to: domain, version: '1.0' }))
    }

    const sendFormRequest = () => {
      const id = `fluux-ibr-${++iqSeq}`
      currentIqId = id
      phase = 'form'
      const iq = new Element('iq', { type: 'get', id, to: domain })
      iq.cnode(new Element('query', { xmlns: NS_REGISTER }))
      send(iq)
    }

    /** Submit the account, mirroring the shape the server announced. */
    const sendSubmission = (useDataForm: boolean) => {
      const id = `fluux-ibr-${++iqSeq}`
      currentIqId = id
      phase = 'submit'
      const query = new Element('query', { xmlns: NS_REGISTER })
      if (useDataForm) {
        const x = new Element('x', { xmlns: NS_DATA_FORMS, type: 'submit' })
        const field = (name: string, value: string) => {
          x.c('field', { var: name }).c('value').t(value)
        }
        field('username', username)
        field('password', password)
        query.cnode(x)
      } else {
        query.c('username').t(username)
        query.c('password').t(password)
      }
      const iq = new Element('iq', { type: 'set', id, to: domain })
      iq.cnode(query)
      send(iq)
    }

    /** Fields a fresh account can legitimately fill without extra user data. */
    const SUPPORTED_FIELDS = new Set(['username', 'password'])

    const handleFormResult = (iq: Element) => {
      const query = iq.getChild('query', NS_REGISTER)
      if (!query) {
        finish(new RegistrationError('protocol', reasonMessage('protocol')))
        return
      }
      if (query.getChild('registered')) {
        finish(new RegistrationError('conflict', reasonMessage('conflict'), 'registered'))
        return
      }
      if (query.getChild('captcha')) {
        finish(new RegistrationError('unsupported-fields', reasonMessage('unsupported-fields'), 'captcha'))
        return
      }
      const x = query.getChild('x', NS_DATA_FORMS)
      const dataForm = x && x.attrs.type === 'form' ? x : null
      if (dataForm) {
        const required = dataForm.getChildren('field').filter((field) => field.getChild('required'))
        const unsupported = required.filter((field) => !SUPPORTED_FIELDS.has(String(field.attrs.var ?? '')))
        if (unsupported.length > 0) {
          const names = unsupported.map((field) => String(field.attrs.var ?? '?')).join(', ')
          finish(new RegistrationError('unsupported-fields', reasonMessage('unsupported-fields'), names))
          return
        }
      }
      sendSubmission(!!dataForm)
    }

    const handleIq = (iq: Element) => {
      if (iq.attrs.id !== currentIqId) return
      const type = String(iq.attrs.type ?? '')
      if (type === 'result') {
        if (phase === 'form') { handleFormResult(iq); return }
        if (phase === 'submit') { finish(); return }
        return
      }
      if (type === 'error') {
        finish(iqToRegistrationError(iq))
      }
    }

    const handleMessage = (event: MessageEvent) => {
      if (typeof event.data !== 'string') return
      log(`IBR <- ${event.data}`)
      let element: Element | null = null
      try {
        element = parseXml(event.data.trim())
      } catch {
        element = null
      }
      if (!element) {
        // A frame that is not one well-formed element: only the stream open is
        // recognized here (some servers bundle <open/> with the features, and
        // an RFC 6120-style <stream:stream/> header never closes cleanly).
        if (!openConfirmed && /<(?:open|stream:open|stream:stream)[\s>]/.test(event.data)) {
          openConfirmed = true
          sendFormRequest()
        }
        return
      }
      const name = element.name
      if (!openConfirmed) {
        if (isStreamPrefixed(name, 'open') || name === 'stream:stream') {
          openConfirmed = true
          sendFormRequest()
        }
        return
      }
      if (isStreamPrefixed(name, 'features')) return
      if (isStreamPrefixed(name, 'close')) {
        finish(new RegistrationError('network', 'The server closed the stream before registration completed'))
        return
      }
      if (isStreamPrefixed(name, 'error')) {
        finish(new RegistrationError('network', `The server reported a stream error: ${element.toString()}`))
        return
      }
      if (name === 'iq') {
        handleIq(element)
      }
    }

    socket.onopen = () => { sendOpen() }
    socket.onmessage = handleMessage
    socket.onerror = () => {
      finish(new RegistrationError('network', reasonMessage('network'), undefined, endpoint))
    }
    socket.onclose = () => {
      finish(new RegistrationError('network', 'The connection closed before registration completed'))
    }
  })
}
