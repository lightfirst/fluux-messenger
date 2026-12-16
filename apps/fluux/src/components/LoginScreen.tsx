import { withdrawCertificateReview } from '@/utils/certificateTrust'
import { LoginMinimumConnectionLevel } from './MinimumConnectionLevel'
import { acceptSavedMinimum, commitConnectionMinimum, holdForMinimumSaves, MINIMUM_STORAGE_ERROR, MINIMUM_STORAGE_UNAVAILABLE, subscribeConnectionMinimum } from '@/utils/connectionMinimum'
import { availableMinimumLevels, nativeLevelDiscoveryUnconfirmed, useAvailableMinimumLevels, useNativeLevelDiscoveryUnconfirmed, useNativeLevelsPending } from '@/utils/nativeMinimumLevels'
import { LAST_LOGIN_JID as STORAGE_KEY_JID, loginMinimum, retainPreviousLoginMinimum } from '@/utils/loginMinimum'
import { prepareNativePushAccount } from '@/hooks/useNativePush'
import { reportStartupShell, isStartupRecoveryDisconnect } from '@/utils/startupRecovery'
import { useState, useEffect, useRef, useCallback, useSyncExternalStore } from 'react'
import { TextInput } from './ui/TextInput'
import { useTranslation } from 'react-i18next'
import { BrandMark } from './brand/BrandMark'
import { detectRenderLoop } from '@/utils/renderLoopDetector'
import { useConnectionStatus, useConnectionActions, useXMPPContext, deleteFastToken, classifyConnectionError, validateBareJid, connectionStore } from '@fluux/sdk'
import { expandWebSocketUrlCandidates, isAuthOrStreamFailure, registerXmppAccount, XmppRegisterError, type XmppRegisterErrorCode } from '@/utils/xmppRegister'
import { Loader2, KeyRound, Eye, EyeOff, Wrench, UserPlus, ArrowLeft } from 'lucide-react'
import { saveSession } from '@/utils/sessionStorage'
import { onSignInAccepted } from '@/utils/signInAccepted'
import { getResource } from '@/utils/xmppResource'
import { hasSavedCredentials, getCredentials, saveCredentials, deleteCredentials } from '@/utils/keychain'
import { platform } from '@/platform'
import { getConnectionServerOptions } from '@/config/wellKnownServers'
import { useWindowDrag } from '@/hooks'
import { clearStartupReconnectCancellation, getReconnectIntent, isStartupReconnectAllowed } from '@/utils/reconnectIntent'
import { isShuttingDown } from '@/utils/appShutdown'
import { prewarmOpenpgpUnlock } from '@/utils/openpgpPrewarm'
import { ensureDeepLinkRouter } from '@/utils/deepLinkRouter'
import { LoginErrorPanel } from './LoginErrorPanel'
import { Toggle } from '@/components/ui/Toggle'
import { useAdvancedModeStore } from '@/stores/advancedModeStore'
import { useLoginPrefillStore } from '@/stores/loginPrefillStore'
import { useLoginPrefillDeepLink } from '@/hooks/useLoginPrefillDeepLink'
import { useToastStore } from '@/stores/toastStore'
import { normalizeWebSocketAddress } from '@/utils/webSocketAddress'
import { useEtBridgeStore } from '@/easytier/bridge'

const STORAGE_KEY_SERVER = 'xmpp-last-server'
const STORAGE_KEY_REMEMBER = 'xmpp-remember-me'

/**
 * Display label for a link-supplied custom server, shown in the calm note.
 * Returns the URL host when parseable (e.g. `tls://chat.example.com:5223` ->
 * `chat.example.com:5223`), otherwise the raw value (bare domain, `host:port`).
 */
function serverHostLabel(server: string): string {
  try {
    return new URL(server).host || server
  } catch {
    return server
  }
}

interface LoginScreenProps {
  /** Tab coordination: checks if another tab already holds this JID */
  claimConnection?: (jid: string) => Promise<boolean>
}

export function LoginScreen({ claimConnection }: LoginScreenProps) {
  useEffect(() => { void reportStartupShell() }, [])
  detectRenderLoop('LoginScreen')
  const { t, i18n } = useTranslation()
  const { status, error, errorKind, discoveryFailure } = useConnectionStatus()
  const { connect } = useConnectionActions()
  const loginFormRef = useRef<HTMLFormElement>(null)
  const { client } = useXMPPContext()
  const { dragRegionProps } = useWindowDrag()

  // A refused hold happens before Connect, so nothing else would show why sign-in stopped.
  const showMinimumNotSaved = (error: Error): never => {
    connectionStore.getState().setError(error.message)
    throw error
  }

  // Workaround: On macOS, the WRY/WKWebView can lose native event delivery
  // after large DOM changes (ChatLayout → LoginScreen). When this happens,
  // the webview renders and runs JS, but mouse/keyboard events don't arrive —
  // even Cmd+Opt+I (DevTools) stops working.
  //
  // The only reliable fix is to reload the webview, which resets WRY's native
  // event pipeline. We detect post-disconnect transitions via a sessionStorage
  // flag (set by App.tsx when status='online'). The key uses a '__wry_' prefix
  // so it survives clearLocalData() which only removes 'fluux:' prefixed keys.
  // After reload, the flag is gone (cleared here before reload) → no loop.
  // See: https://github.com/tauri-apps/wry/issues/184
  useEffect(() => {
    if (!platform().needsWebviewReloadBeforeRelogin) return
    // Not while quitting: this mount is the app tearing down, not a live
    // disconnect the user has to keep interacting with. Reloading here destroys
    // the JS context that still owes the shutdown handler its `stop_xmpp_proxy`
    // / `exit_app` calls, downgrading a clean quit to Rust's 2s force-exit.
    if (isShuttingDown() || isStartupRecoveryDisconnect()) return
    const flag = sessionStorage.getItem('__wry_was_online')
    if (!flag) return

    // Clear the flag before reload to prevent infinite reload loop.
    sessionStorage.removeItem('__wry_was_online')
    console.log('[Fluux] Reloading webview to restore native event delivery after disconnect')
    window.location.reload()
  }, [])

  const [scrolled, setScrolled] = useState(false)
  const [jid, setJid] = useState('')

  // Whether the JID field has been blurred at least once — only then do we show
  // the malformed-shape hint, so the user isn't nagged mid-typing.
  const [jidTouched, setJidTouched] = useState(false)
  const [password, setPassword] = useState('')
  const [server, setServer] = useState('')
  const [reviewAttempt, setReviewAttempt] = useState(0)
  const approvalInFlight = useRef<{ account: string; challenge: string } | null>(null)
  const withdrawInFlight = useCallback(async () => {
    const active = approvalInFlight.current
    approvalInFlight.current = null
    if (active) await withdrawCertificateReview(active.account, active.challenge)
  }, [])
  const formRevision = useRef(0)
  const retireFormAttempt = useCallback(() => {
    formRevision.current++
    if (platform().shell !== 'mobile') return
    setReviewAttempt(value => value + 1)
    void withdrawInFlight().catch(() => undefined)
  }, [withdrawInFlight])
  const [rememberMe, setRememberMe] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [showServerField, setShowServerField] = useState(false)
  const passwordInputRef = useRef<HTMLInputElement>(null)
  const [loadedFromKeychain, setLoadedFromKeychain] = useState(false)
  const [credentialsModified, setCredentialsModified] = useState(false)
  const [usesKeychain, setUsesKeychain] = useState(false)
  const [isLoadingCredentials, setIsLoadingCredentials] = useState(true)
  const [isSavingDefault, setIsSavingDefault] = useState(false)
  const savingDefault = useRef(false)

  // Prevent double-execution in React StrictMode
  const hasLoadedCredentials = useRef(false)
  const hasAutoConnected = useRef(false)

  // Advanced mode: the login switch flips the flag that unlocks the XMPP console.
  const advancedMode = useAdvancedModeStore((s) => s.advancedMode)
  const setAdvancedMode = useAdvancedModeStore((s) => s.setAdvancedMode)
  // Off would hide a field that holds an address sign-in still uses, with no other reason
  // keeping it shown, so the switch stays on and disabled rather than conceal it.
  // Same nonempty test as getConnectionServerOptions, so a whitespace override is protected too.
  const advancedModeHidesServerContent = advancedMode && !showServerField && server !== ''

  // Login prefill from an xmpp: deep link (desktop) or URL params (web).
  useLoginPrefillDeepLink()
  const prefill = useLoginPrefillStore((s) => s.prefill)
  const clearPrefill = useLoginPrefillStore((s) => s.clearPrefill)
  // Host of a link-supplied custom server, shown as a calm note under the field.
  const [linkServerHost, setLinkServerHost] = useState<string | null>(null)
  // A link-supplied resource overrides getResource() at submit time.
  const linkResourceRef = useRef<string | undefined>(undefined)
  // Set once a link prefill has been applied to the form (the store entry is
  // one-shot), so the credential load below still knows a link owns the form.
  const linkPrefillAppliedRef = useRef(false)

  // Check if running in Tauri and load credentials
  useEffect(() => {
    // Skip if already loaded (StrictMode protection)
    if (hasLoadedCredentials.current) {
      setIsLoadingCredentials(false)
      return
    }
    hasLoadedCredentials.current = true

    const loadCredentials = async () => {
      if (isStartupRecoveryDisconnect()) {
        setIsLoadingCredentials(false)
        return
      }
      const usesKeychain = platform().nativeKeychain
      setUsesKeychain(usesKeychain)

      // Load remember me preference
      const savedRemember = localStorage.getItem(STORAGE_KEY_REMEMBER)
      if (savedRemember === 'true') {
        setRememberMe(true)
      }

      // Check if a link prefill is present (xmpp: deep link or URL params).
      // If so, we'll let the prefill effect handle the JID/server seed — no flash.
      // A link prefill represents explicit intent for a (possibly different)
      // account, so do not auto-load / auto-connect saved keychain credentials.
      const linkOwnsForm = () => linkPrefillAppliedRef.current || !!useLoginPrefillStore.getState().prefill
      let hasLinkPrefill = linkOwnsForm()
      // Desktop, iOS: a link that opened the app is read before the keychain
      // is consulted (bounded wait), so it wins over the saved account.
      if (!hasLinkPrefill && platform().hasDeepLinkEvents) {
        await ensureDeepLinkRouter()
        hasLinkPrefill = linkOwnsForm()
      }

      // Load JID and server from localStorage first (fast, no prompt)
      // Skip if a link prefill is present; it will override these values.
      const savedJid = localStorage.getItem(STORAGE_KEY_JID)
      const savedServer = localStorage.getItem(STORAGE_KEY_SERVER)
      if (!hasLinkPrefill) {
        if (savedJid) setJid(savedJid.trim())
        // Native proxy hosts also restore TCP targets and bare domains.
        if (savedServer && (platform().nativeXmppProxy || normalizeWebSocketAddress(savedServer) !== null)) {
          setServer(savedServer)
        }
      }

      // Try to load credentials from keychain (Tauri only)
      // Only check keychain if we previously saved credentials (avoids prompt on first run)
      if (usesKeychain && hasSavedCredentials() && !hasLinkPrefill) {
        // Wait for browser to paint the login screen before triggering keychain prompt
        // Double requestAnimationFrame ensures the paint has completed
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))

        const credentials = await getCredentials()
        if (credentials) {
          setJid(credentials.jid.trim())
          setPassword(credentials.password)
          setServer(credentials.server || '')
          setLoadedFromKeychain(true)
          setRememberMe(true)
          setIsLoadingCredentials(false)
          return
        }
      }

      setIsLoadingCredentials(false)
    }

    void loadCredentials().catch((error) => {
      console.error('[LoginScreen] Failed to load credentials:', error)
      setIsLoadingCredentials(false)
    })
  }, [])

  // Show server field if a saved server value was loaded
  useEffect(() => {
    if (!isLoadingCredentials && server) {
      setShowServerField(true)
    }
  }, [isLoadingCredentials, server])

  // Apply a login prefill (xmpp: link / URL params). Runs after the localStorage
  // and keychain seeds, so the link wins. One-shot: cleared after applying.
  useEffect(() => {
    if (!prefill) return
    linkPrefillAppliedRef.current = true
    if (prefill.jid || prefill.server || prefill.resource) retireFormAttempt()
    if (prefill.jid) setJid(prefill.jid.trim())
    if (prefill.server) {
      setServer(prefill.server)
      setShowServerField(true)
      setLinkServerHost(serverHostLabel(prefill.server))
    }
    if (prefill.resource) linkResourceRef.current = prefill.resource
    if (prefill.lang) void i18n.changeLanguage(prefill.lang)
    // Suppress any in-flight or subsequent keychain auto-connect: the link
    // represents explicit intent for (possibly) a different account, so the
    // saved-credentials auto-connect must not race with the prefilled JID.
    hasAutoConnected.current = true
    clearPrefill()
  }, [prefill, clearPrefill, i18n, retireFormAttempt])

  // EasyTier 宿主（iframe）自动登录：宿主通过 fluux:credentials 下发已保存的
  // 账号密码，这里自动填充表单并登录一次（成功登录过则重启后免手动输入）。
  const etPendingCredentials = useEtBridgeStore((s) => s.pendingCredentials)
  const etConsumePendingCredentials = useEtBridgeStore((s) => s.consumePendingCredentials)
  useEffect(() => {
    if (!etPendingCredentials) return
    // 凭据加载（localStorage/密钥链）完成后再动作
    if (isLoadingCredentials || loadedFromKeychain) return
    if (status === 'connecting' || status === 'online') {
      // 会话已在恢复/已在线：自动登录无需进行
      etConsumePendingCredentials()
      return
    }
    if (status === 'error') return // 等用户手动处理
    if (getReconnectIntent() === 'logged-out') {
      etConsumePendingCredentials()
      return
    }
    if (isShuttingDown() || isStartupRecoveryDisconnect()) return
    // 深链 prefill 优先
    if (prefill || linkPrefillAppliedRef.current) return

    const creds = etPendingCredentials
    etConsumePendingCredentials()
    hasAutoConnected.current = true
    // 预填表单（登录失败时用户可直接修改重试）
    setJid(creds.jid)
    if (creds.server) {
      setServer(creds.server)
      setShowServerField(true)
    }
    setPassword(creds.password)
    setRememberMe(true)

    const autoLogin = async () => {
      const serverOptions = getConnectionServerOptions(creds.jid, creds.server || '')
      try {
        if (claimConnection && !(await claimConnection(creds.jid))) return
        void prewarmOpenpgpUnlock(creds.jid)
        const resource = getResource()
        await prepareNativePushAccount(creds.jid)
        await connect({ jid: creds.jid, password: creds.password, ...serverOptions, resource, lang: i18n.language, disableSmKeepalive: platform().hasNativeConnectionKeepalive, rememberSession: true })
        // 与手动登录一致：保存会话，支持页面内重载自动恢复
        saveSession(creds.jid, creds.password, serverOptions.server)
      } catch {
        // 错误由连接状态展示；表单已预填，等待用户修改/重试
      }
    }
    void autoLogin()
  }, [etPendingCredentials, isLoadingCredentials, loadedFromKeychain, status, prefill, claimConnection, connect, i18n.language, etConsumePendingCredentials])


  // Handle authentication errors + auto-reveal server field on non-auth errors
  useEffect(() => {
    if (!error) return

    // NOTE: We deliberately do NOT delete the saved keychain password on a
    // `not-authorized` error. A `not-authorized` is not proof the stored
    // password is wrong: the SDK maps both a genuine SASL credential rejection
    // and a transient, server-side stream-level <stream:error>not-authorized to
    // the same error string (they are indistinguishable here). Wiping the
    // keychain on a hiccup left users re-entering their password on every
    // restart (issue #907). The credential is instead kept and prefilled so the
    // user can retry or correct it; it is only removed on explicit user action
    // (logout, or unchecking "Remember me") or replaced on a successful login
    // with modified credentials.

    // Clear FAST token on auth failure (web) — prevents stale token from
    // triggering auto-connect loops on next tab open
    if ((errorKind ?? classifyConnectionError(error)) === 'auth') {
      const savedJid = localStorage.getItem(STORAGE_KEY_JID)
      if (savedJid) {
        deleteFastToken(savedJid)
      }
    }

    // Reveal server field on connection errors that aren't auth failures,
    // so the user can manually specify a server address
    if ((errorKind ?? classifyConnectionError(error)) !== 'auth') {
      setShowServerField(true)
    }
  }, [error, errorKind, loadedFromKeychain, usesKeychain])

  // Keyboard shortcut: Cmd+, (Mac) / Ctrl+, (other) toggles server field
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === ',' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        setShowServerField(prev => !prev)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])


  // Auto-connect when credentials are loaded from keychain
  useEffect(() => {
    // Only auto-connect once, when credentials are loaded from keychain
    if (hasAutoConnected.current) return
    if (isLoadingCredentials) return
    if (!loadedFromKeychain) return
    const loginJid = jid.trim()
    if (!loginJid || !password) return
    if (status === 'connecting' || status === 'online') return
    // A terminal failure brought this form up. The startup reconnect and its
    // one keychain retry (useSessionPersistence) already spent this episode's
    // automatic attempt, so the form only offers the credentials and waits
    // for the user instead of sending the same password a third time.
    if (status === 'error') {
      hasAutoConnected.current = true
      return
    }
    // Cancellation keeps credentials, and logout cleanup can leave them behind.
    // Neither permits automatic startup, but explicit submission remains eligible.
    if (!isStartupReconnectAllowed()) return
    // Quitting is not logging out, so the intent above is still 'active' — but
    // a connection opened now is killed by the exit seconds later, leaving a
    // ghost session on the server until it times out. `hasAutoConnected` cannot
    // catch this: shutdown routes here as a *fresh mount*, so the ref is reset.
    if (isShuttingDown() || isStartupRecoveryDisconnect()) return

    // Mark as auto-connected to prevent loops
    hasAutoConnected.current = true

    // Trigger connection with keychain credentials
    const autoConnect = async () => {
      const serverOptions = getConnectionServerOptions(loginJid, server)
      const actualServer = serverOptions.server
      try {
        const minimumSaved = holdForMinimumSaves(loginJid)
        // Check if another tab already holds this JID
        if (claimConnection && !(await claimConnection(loginJid))) return
        // Start the Argon2id unlock (~500 ms) now so it overlaps with
        // the XMPP login round-trip instead of blocking the user's
        // first fingerprint / encrypted send after `online`.
        void prewarmOpenpgpUnlock(loginJid)
        const resource = getResource()
        await prepareNativePushAccount(loginJid)
        // Save session for auto-reconnect on page reload, as soon as the server
        // accepts the sign-in: a password changed later then replaces it.
        const stopSaving = onSignInAccepted(client, loginJid, () => saveSession(loginJid, password, actualServer))
        try {
          await minimumSaved().catch(showMinimumNotSaved)
          await connect({ jid: loginJid, password, ...serverOptions, resource, lang: i18n.language, disableSmKeepalive: platform().hasNativeConnectionKeepalive, rememberSession: true })
        } catch (error) {
          stopSaving()
          throw error
        }
      } catch {
        // Error is handled in hook
        // Don't reset hasAutoConnected - user must click Connect to retry
      }
    }

    void autoConnect()
  }, [isLoadingCredentials, loadedFromKeychain, jid, password, server, status, connect, client, i18n.language, claimConnection])

  const isConnecting = status === 'connecting'
  const isLoading = isLoadingCredentials || isConnecting || isSavingDefault

  // 带内注册（需求五-v6）：独立短连接在服务器上创建新账号，不影响已登录会话
  // ---------------------------------------------------------------------------
  const [mode, setMode] = useState<'login' | 'register'>('login')  // 原导出损坏行已修复：[mode, setMode]
  const [regUsername, setRegUsername] = useState('')
  const [regPassword, setRegPassword] = useState('')
  const [regConfirm, setRegConfirm] = useState('')
  const [regServer, setRegServer] = useState('')
  const [regBusy, setRegBusy] = useState(false)
  const [regError, setRegError] = useState<XmppRegisterErrorCode | 'mismatch' | null>(null)
  /** v11.6：逐候选地址的探测/连接结果（纯诊断数据，错误消息下方直接展示） */
  const [regDetails, setRegDetails] = useState<string[]>([])
  const [regSuccess, setRegSuccess] = useState(false)

  const enterRegisterMode = () => {
    // 服务器预填：优先取登录表单的服务器，其次从 JID 域名推导
    if (!regServer) {
      const domainFromJid = jid.includes('@') ? jid.split('@')[1]?.trim() : ''
      setRegServer(server || domainFromJid || '')
    }
    setRegError(null)
    setRegDetails([])
    setRegSuccess(false)
    setMode('register')
  }

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault()
    if (regPassword !== regConfirm) {
      setRegError('mismatch')
      return
    }
    setRegBusy(true)
    setRegError(null)
    setRegDetails([])
    try {
      const result = await registerXmppAccount({
        username: regUsername,
        password: regPassword,
        server: regServer,
      })
      // 注册成功：账号密码预填回登录表单，用户点「连接」直接登录。
      // 服务器字段回填实际注册成功的 WebSocket 地址（v11.5）：用户填错
      // 路径时注册模块已自动换到正确地址，这里直接复用胜出者，
      // 避免登录时再用错误路径连一次（F12 里的 404 二次出现）。
      setJid(result.jid)
      setPassword(regPassword)
      setServer(result.websocketUrl)
      setCredentialsModified(true)
      setRegSuccess(true)
      setMode('login')
    } catch (err) {
      setRegError(err instanceof XmppRegisterError ? err.code : 'unknown')
      if (err instanceof XmppRegisterError && err.details) setRegDetails(err.details)
    } finally {
      setRegBusy(false)
    }
  }
  // A numbered attempt may be waiting for the native answer; the floor stays changeable meanwhile.
  const nativeLevelsPending = useNativeLevelsPending()
  const levels = useAvailableMinimumLevels()
  const discoveringLevels = useNativeLevelDiscoveryUnconfirmed()
  const nativeLogin = platform().nativeXmppProxy
  const accountMinimum = useSyncExternalStore(subscribeConnectionMinimum, () => nativeLogin ? loginMinimum(jid) : 0)
  const defaultLevel = accountMinimum === null && levels.includes(1) ? 1 : undefined
  const waitingForDefault = accountMinimum === null && discoveringLevels
  const webSocketBlocked = (defaultLevel ?? accountMinimum ?? 0) > 0 && normalizeWebSocketAddress(server) !== null
  const advancedSwitchDisabled = isLoading || advancedModeHidesServerContent

  // Local JID shape validation (UX_REVIEW §1.4) — gates Connect and shows
  // inline help on a malformed shape, before any network round-trip.
  const jidValidation = validateBareJid(jid)
  const showJidError = jidTouched && !jidValidation.valid && jidValidation.reason === 'malformed'

  const submitLogin = async (certificateApproval?: string, revision = formRevision.current) => {
    const loginJid = jid.trim()
    const formStillCurrent = () => {
      const pendingLink = useLoginPrefillStore.getState().prefill
      return formRevision.current === revision
        && !pendingLink?.jid && !pendingLink?.server && !pendingLink?.resource
        && (!certificateApproval || approvalInFlight.current?.challenge === certificateApproval)
    }
    if (!formStillCurrent() || savingDefault.current) return
    const currentMinimum = nativeLogin ? loginMinimum(loginJid) : 0
    if (currentMinimum === null && nativeLevelDiscoveryUnconfirmed()) return
    const showUnreadableMinimum = (value: number | null): boolean => {
      if ((value ?? 0) >= 0) return false
      connectionStore.getState().setError(value === MINIMUM_STORAGE_UNAVAILABLE ? MINIMUM_STORAGE_ERROR
        : 'Minimum connection level is invalid or unsupported', 'connection-policy')
      return true
    }
    if (showUnreadableMinimum(currentMinimum)) return
    const applyDefault = currentMinimum === null && availableMinimumLevels().includes(1)
    if ((applyDefault || (currentMinimum ?? 0) > 0) && normalizeWebSocketAddress(server) !== null) return
    acceptSavedMinimum(loginJid)
    const minimumSaved = holdForMinimumSaves(loginJid)

    if (applyDefault) {
      savingDefault.current = true
      setIsSavingDefault(true)
      try {
        await minimumSaved()
        if (!formStillCurrent()) return
        // An explicit choice that settled during submission wins over the default.
        const minimum = loginMinimum(loginJid)
        if (showUnreadableMinimum(minimum)) return
        if (minimum === null) await commitConnectionMinimum(loginJid, 1)
      } catch {
        if (formStillCurrent()) connectionStore.getState().setError('Minimum connection level was not saved; choose it again before connecting', 'connection-policy')
        return
      } finally {
        savingDefault.current = false
        setIsSavingDefault(false)
      }
    }
    if (!formStillCurrent()) return

    const serverOptions = getConnectionServerOptions(loginJid, server)
    const primaryServer = serverOptions.server
    let actualServer = primaryServer

    if (nativeLogin) retainPreviousLoginMinimum(loginJid)
    // Save JID and server for next time
    // Store the resolved server (not the raw input) so FAST token auto-reconnect
    // can use it even when the server field was left empty (hidden by default).
    localStorage.setItem(STORAGE_KEY_JID, loginJid)
    localStorage.setItem(STORAGE_KEY_SERVER, actualServer || server)

    // Save remember me preference
    localStorage.setItem(STORAGE_KEY_REMEMBER, rememberMe ? 'true' : 'false')

    // Handle keychain storage (Tauri only)
    // Use local variable since React state updates are async
    const shouldSaveToKeychain = usesKeychain && rememberMe && (!loadedFromKeychain || credentialsModified)

    if (usesKeychain) {
      if (!rememberMe && loadedFromKeychain) {
        // User unchecked "Remember me" - delete stored credentials
        try {
          await deleteCredentials()
          setLoadedFromKeychain(false)
        } catch (err) {
          console.error('Failed to delete credentials from keychain:', err)
        }
      }
    }

    // Delete FAST token when user opts out of "Remember Me"
    if (!rememberMe && loginJid) {
      deleteFastToken(loginJid)
    }

    try {
      // Check if another tab already holds this JID
      if (claimConnection && !(await claimConnection(loginJid))) return
      if (!formStillCurrent()) return
      // Kick off the Argon2id unlock before the socket connects so the
      // KDF (~500 ms) overlaps with the TCP/TLS/XMPP handshake.
      void prewarmOpenpgpUnlock(loginJid)
      const resource = linkResourceRef.current || getResource()
      await prepareNativePushAccount(loginJid)
      if (!formStillCurrent()) return
      const rememberPassword = async () => {
        try {
          await saveCredentials(loginJid, password, actualServer || null)
          setLoadedFromKeychain(true)
        } catch (err) {
          console.error('Failed to save credentials to keychain:', err)
          // Signed in, but the password is not remembered (#1224): say so
          // rather than let Remember me look like it worked. This form is gone
          // once online, so the chat view's toasts show it until dismissed.
          useToastStore.getState().addToast('error', t('login.keychainSaveFailed'), 0)
        }
      }
      // Save the password as soon as the server accepts the sign-in, not once
      // the setup after it is done: a password changed meanwhile replaces it.
      const stopSaving = onSignInAccepted(client, loginJid, ({ authentication }) => {
        // Save session for auto-reconnect on page reload
        saveSession(loginJid, password, actualServer)
        // A successful FAST login does not validate the password entered in the form.
        if (shouldSaveToKeychain && authentication?.method === 'password') void rememberPassword()
      })
      try {
        // Re-enable fallback without letting the form start a parallel keychain attempt.
        hasAutoConnected.current = true
        clearStartupReconnectCancellation()
        await minimumSaved().catch(showMinimumNotSaved)
        if (!formStillCurrent()) { stopSaving(); return }

        // v11.5 服务器路径自愈：完整 ws(s):// 地址填错路径（如照抄了别的
        // 服务器的 /xmpp 而自己的 ejabberd 是 /ws）时，SDK 会原样直连并
        // 报 404。这里把地址展开成候选列表（原样优先，同源标准路径兜底），
        // 连不上且不是认证/流层错误时自动换下一个路径；胜出者回写
        // localStorage，下次登录直接命中。域名形式先走 SDK 常规解析
        // （XEP-0156 发现 → defaultWebSocketUrl 猜测），失败后再试显式 5443 路径。
        const pathCandidates = expandWebSocketUrlCandidates(actualServer)
        const candidates = actualServer && !/^wss?:\/\//i.test(actualServer)
          ? [actualServer, ...pathCandidates]
          : (pathCandidates.length > 0 ? pathCandidates : [actualServer])
        let lastError: unknown = null
        for (const candidate of candidates) {
          try {
            // 先写再连：onSignInAccepted 回调在 connect 内部触发，
            // 需要看到当前尝试的地址（连上即胜出者）
            actualServer = candidate
            if (!formStillCurrent()) { stopSaving(); return }
            await connect({ jid: loginJid, password, ...serverOptions, server: candidate, resource, lang: i18n.language, disableSmKeepalive: platform().hasNativeConnectionKeepalive, rememberSession: rememberMe, ...(certificateApproval ? { certificateApproval } : {}) })
            if (candidate !== primaryServer) {
              // 换路径后连上了：把胜出地址持久化，下次直接命中
              localStorage.setItem(STORAGE_KEY_SERVER, candidate)
            }
            lastError = null
            break
          } catch (error) {
            lastError = error
            // 服务器已应答（认证/流层错误）或用户取消：地址没错，换路径无意义
            if (isAuthOrStreamFailure(error)) break
          }
        }
        if (lastError) {
          stopSaving()
          throw lastError
        }
      } catch (error) {
        stopSaving()
        throw error
      }
    } catch {
      // Error is handled in hook
    }
  }

  return (
    <div className="login-surface edge-top h-full bg-fluux-bg overflow-y-auto relative" onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 0)}>
      <div className="login-frost" data-scrolled={scrolled} aria-hidden="true" />
      {/* Window drag region - covers top area for title bar */}
      <div className="absolute top-0 inset-x-0 h-8" {...dragRegionProps} />
      {/* The viewport owns the glow so it also paints behind the mobile status bar.
          The native iPhone hides this layer: .login-surface draws the glow as its own
          background there, because this fixed layer stops at the inset line. */}
      <div
        className="login-glow-layer pointer-events-none fixed inset-x-0 top-0 h-80 z-0"
        style={{ background: 'radial-gradient(60% 100% at 50% 0%, color-mix(in srgb, var(--fluux-bg-accent), transparent 88%), transparent 70%)' }}
        aria-hidden="true"
      />
      {/* min-h-full + centering keeps the card centered when there is room, but
          lets the container scroll to every field on short viewports (e.g. a
          phone in landscape with the keyboard open). */}
      <div className="min-h-full flex items-center justify-center p-4 relative z-10">
        <div className="relative w-full max-w-md">
        {/* Logo / Header */}
        <div className="text-center mb-8">
          <BrandMark className="mb-4" />
          <h1 className="text-3xl font-semibold font-display tracking-tight text-fluux-text">{t('login.title')}</h1>
          <p className="text-fluux-muted mt-2">{t('login.subtitle')}</p>
        </div>

            {/* 注册成功提示（回到登录表单后展示，用户编辑表单即消失） */}
      {regSuccess && (
        <div className="mb-4 p-3 rounded-lg border border-fluux-brand/40 bg-fluux-brand/10 text-sm text-fluux-text">
          {t('login.registerSuccess')}
        </div>
      )}

      {/* 登录表单 / 注册表单（带内注册，需求五-v6） */}
      {mode === 'register' ? (
        <form onSubmit={handleRegister} name="register" className="bg-fluux-sidebar rounded-lg p-6 space-y-4 border border-[color:var(--fluux-surface-divider)] shadow-[var(--fluux-shadow-overlay)]">
          <p className="text-xs text-fluux-muted">{t('login.registerHint')}</p>
          {/* 用户名 */}
          <div>
            <label htmlFor="reg-username" className="block text-xs font-semibold text-fluux-muted uppercase mb-2">
              {t('login.usernameLabel')}
            </label>
            <TextInput
              id="reg-username"
              type="text"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={regUsername}
              onChange={(e) => { setRegUsername(e.target.value); setRegError(null) }}
              placeholder={t('login.usernamePlaceholder')}
              required
              disabled={regBusy}
              autoFocus
              className="w-full px-3 py-2 bg-fluux-bg text-fluux-text rounded
                         border border-fluux-border focus:border-fluux-brand
                         focus-visible:ring-2 focus-visible:ring-fluux-brand/50
                         placeholder:text-fluux-muted disabled:opacity-50"
            />
          </div>
          {/* 密码 */}
          <div>
            <label htmlFor="reg-password" className="block text-xs font-semibold text-fluux-muted uppercase mb-2">
              {t('login.passwordLabel')}
            </label>
            <input
              id="reg-password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="new-password"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={regPassword}
              onChange={(e) => { setRegPassword(e.target.value); setRegError(null) }}
              required
              disabled={regBusy}
              className="w-full px-3 py-2 bg-fluux-bg text-fluux-text rounded
                         border border-fluux-border focus:border-fluux-brand
                         focus-visible:ring-2 focus-visible:ring-fluux-brand/50
                         placeholder:text-fluux-muted disabled:opacity-50"
            />
          </div>
          {/* 确认密码 */}
          <div>
            <label htmlFor="reg-confirm" className="block text-xs font-semibold text-fluux-muted uppercase mb-2">
              {t('login.passwordConfirmLabel')}
            </label>
            <input
              id="reg-confirm"
              type={showPassword ? 'text' : 'password'}
              autoComplete="new-password"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={regConfirm}
              onChange={(e) => { setRegConfirm(e.target.value); setRegError(null) }}
              required
              disabled={regBusy}
              className="w-full px-3 py-2 bg-fluux-bg text-fluux-text rounded
                         border border-fluux-border focus:border-fluux-brand
                         focus-visible:ring-2 focus-visible:ring-fluux-brand/50
                         placeholder:text-fluux-muted disabled:opacity-50"
            />
          </div>
          {/* 注册服务器 */}
          <div>
            <label htmlFor="reg-server" className="block text-xs font-semibold text-fluux-muted uppercase mb-2">
              {t('login.registerServerLabel')}
            </label>
            <TextInput
              id="reg-server"
              type="text"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={regServer}
              onChange={(e) => { setRegServer(e.target.value); setRegError(null) }}
              placeholder={t('login.serverPlaceholder')}
              disabled={regBusy}
              className="w-full px-3 py-2 bg-fluux-bg text-fluux-text rounded
                         border border-fluux-border focus:border-fluux-brand
                         focus-visible:ring-2 focus-visible:ring-fluux-brand/50
                         placeholder:text-fluux-muted disabled:opacity-50"
            />
            <p className="text-xs text-fluux-muted mt-1">{t('login.registerServerHint')}</p>
          </div>
          {/* 注册错误（含 v11.6 逐地址诊断表：不用开 F12 就能看到每个地址的实际返回） */}
          {regError && (
            <div className="space-y-2">
              <p className="text-sm text-fluux-error">{t(`login.registerErrors.${regError}`)}</p>
              {regDetails.length > 0 && (
                <pre className="text-xs leading-5 text-fluux-muted bg-fluux-bg rounded p-2
                               border border-fluux-border overflow-x-auto whitespace-pre font-mono">{regDetails.join('\n')}</pre>
              )}
            </div>
          )}
          {/* 注册按钮 */}
          <button
            type="submit"
            disabled={regBusy || !regUsername.trim() || !regPassword || !regConfirm}
            className="w-full py-2.5 bg-fluux-brand hover:bg-fluux-brand-hover
                       text-fluux-text-on-accent font-medium rounded transition-colors
                       disabled:opacity-50 disabled:cursor-not-allowed
                       flex items-center justify-center gap-2"
          >
            {regBusy ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                {t('login.registering')}
              </>
            ) : (
              <>
                <UserPlus className="size-4" />
                {t('login.registerAction')}
              </>
            )}
          </button>
        </form>
      ) : (
        <form ref={loginFormRef} onSubmit={e => {
          e.preventDefault()
          setRegSuccess(false)
          if (platform().shell !== 'mobile') { void submitLogin(); return }
          setReviewAttempt(value => value + 1)
          const revision = formRevision.current
          void withdrawInFlight().then(() => submitLogin(undefined, revision)).catch(() => undefined)
        }} name="login" className="bg-fluux-sidebar rounded-xl p-7 space-y-4 border border-[color:var(--fluux-surface-divider)] shadow-[var(--fluux-shadow-overlay)]">
          {/* JID Field */}
          <div>
            <label htmlFor="jid" className="block text-sm font-medium text-fluux-text mb-1.5">
              {t('login.jidLabel')}
            </label>
            <TextInput
              id="jid"
              name="username"
              type="text"
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={jid}
              onChange={(e) => {
                retireFormAttempt()
                setJid(e.target.value)
                setCredentialsModified(true)
                // Drop the link-supplied resource when the user edits the JID:
                // the resource was bound to the prefilled account and must not
                // carry over to a manually entered (different) account.
                linkResourceRef.current = undefined
              }}
              onBlur={() => setJidTouched(true)}
              placeholder={t('login.jidPlaceholder')}
              required
              disabled={isLoading}
              aria-invalid={showJidError}
              aria-describedby={showJidError ? 'jid-error' : undefined}
              className={`w-full px-3 py-2.5 bg-fluux-bg text-fluux-text rounded-lg
                         border
                         placeholder:text-fluux-muted disabled:opacity-50
                         ${showJidError ? 'border-fluux-red' : 'border-fluux-border'}`}
            />
            {showJidError && (
              <p id="jid-error" className="text-xs text-fluux-error mt-1">
                {t('login.jidInvalid')}
              </p>
            )}
          </div>

          {/* Password Field */}
          <div>
            <label htmlFor="password" className="block text-sm font-medium text-fluux-text mb-1.5">
              {t('login.passwordLabel')}
            </label>
            <div className="relative">
              <input
                ref={passwordInputRef}
                id="password"
                name="password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={password}
                onChange={(e) => {
                  retireFormAttempt()
                  setPassword(e.target.value)
                  setCredentialsModified(true)
                }}
                required
                disabled={isLoading}
                className="w-full px-3 py-2.5 pe-10 bg-fluux-bg text-fluux-text rounded-lg
                           border border-fluux-border
                           placeholder:text-fluux-muted disabled:opacity-50"
              />
              <button
                type="button"
                tabIndex={-1}
                onClick={() => {
                  setShowPassword(!showPassword)
                  // Keep focus on the password input after toggling
                  passwordInputRef.current?.focus()
                }}
                disabled={isLoading}
                className="absolute end-2 top-1/2 -translate-y-1/2 p-1 text-fluux-muted hover:text-fluux-text
                           disabled:opacity-50 disabled:cursor-not-allowed transition-colors tap-target"
                aria-label={showPassword ? t('login.hidePassword') : t('login.showPassword')}
              >
                {showPassword ? (
                  <EyeOff className="size-5" />
                ) : (
                  <Eye className="size-5" />
                )}
              </button>
            </div>
          </div>

          {/* Remember Me */}
          <div className="flex items-center gap-3">
            <input
              id="remember"
              type="checkbox"
              checked={rememberMe}
              onChange={(e) => setRememberMe(e.target.checked)}
              disabled={isLoading}
              className="size-4 shrink-0 rounded border border-fluux-border bg-fluux-bg
                         checked:bg-fluux-brand checked:border-fluux-brand"
            />
            <label htmlFor="remember" className="min-w-0 flex-1 text-sm text-fluux-text flex items-center gap-2">
              <KeyRound className="size-4 shrink-0 text-fluux-muted" />
              <span>
                {t('login.rememberMe')}
                <span className="block sm:inline sm:ms-1 text-xs text-fluux-muted">
                  {t(usesKeychain ? 'login.storedInKeychain' : 'login.staySignedIn')}
                </span>
              </span>
            </label>
          </div>

          {/* Advanced mode switch on its own row: the server field opens directly after it, so
              reading and Tab order reach the field it reveals. The label spans the row so touch
              screens get a 44 px target around the small switch; it activates the switch only
              while the switch is enabled. The same flag gates the XMPP console. */}
          <label
            htmlFor="login-advanced-mode"
            className={`flex items-center justify-between gap-3 touch:min-h-11 text-sm text-fluux-text ${advancedSwitchDisabled ? 'cursor-not-allowed' : 'cursor-pointer'}`}
          >
            <span className="min-w-0 flex-1 flex items-center gap-2">
              <Wrench className="size-4 shrink-0 text-fluux-muted" />
              <span>{t('login.advancedMode')}</span>
            </span>
            <Toggle
              id="login-advanced-mode"
              checked={advancedMode}
              onChange={setAdvancedMode}
              disabled={advancedSwitchDisabled}
            />
          </label>

          {/* Server field — shown when advanced mode is on, or auto-revealed by
              a saved server, a deep-link prefill, or a non-auth connect error. */}
          {(showServerField || advancedMode) && (
            <div>
              <label htmlFor="server" className="block text-sm font-medium text-fluux-text mb-1.5">
                {t('login.serverLabel')}
              </label>
              <TextInput
                id="server"
                type="text"
                value={server}
                onChange={(e) => {
                  retireFormAttempt()
                  setServer(e.target.value)
                  setCredentialsModified(true)
                }}
                placeholder={platform().nativeXmppProxy ? t('login.serverPlaceholderDesktop') : t('login.serverPlaceholder')}
                disabled={isLoading}
                className="w-full px-3 py-2.5 bg-fluux-bg text-fluux-text rounded-lg
                           border border-fluux-border
                           placeholder:text-fluux-muted disabled:opacity-50"
              />
              <p className="text-xs text-fluux-muted mt-1">
                {platform().nativeXmppProxy ? t('login.serverHintDesktop') : t('login.serverHint')}
              </p>
              {linkServerHost && (
                <p className="text-xs text-fluux-muted mt-1">
                  {t('login.linkSetServer', { host: linkServerHost })}
                </p>
              )}
            </div>
          )}

          {/* After the server field in DOM and Tab order, under the Advanced mode switch that reveals it. */}
          <LoginMinimumConnectionLevel jid={jid} disabled={isSavingDefault || (isLoading && !nativeLevelsPending)}
            defaultLevel={defaultLevel} waitingForDefault={waitingForDefault} webSocketBlocked={webSocketBlocked} minimumProblem={accountMinimum !== null && accountMinimum < 0 ? accountMinimum : undefined} />

          {/* Keychain indicator */}
          {loadedFromKeychain && (
            <div className="flex items-center gap-2 text-xs text-fluux-green">
              <KeyRound className="size-3" />
              {t('login.credentialsLoaded')}
            </div>
          )}

          {/* Error Message */}
          {error && (
            <LoginErrorPanel key={platform().shell === 'mobile' ? JSON.stringify([server, reviewAttempt]) : undefined} kind={errorKind ?? classifyConnectionError(error)} rawError={error} discoveryFailure={discoveryFailure}
              account={jidValidation.valid ? jid.trim() : undefined} onCancelApproval={challenge => {
                if (approvalInFlight.current?.challenge === challenge) approvalInFlight.current = null
              }} onRetry={approval => {
                if (!approval) loginFormRef.current?.requestSubmit()
                else {
                  const attempt = { account: jid.trim(), challenge: approval }
                  const retired = withdrawInFlight()
                  approvalInFlight.current = attempt
                  void (async () => {
                    try {
                      await retired
                      if (approvalInFlight.current === attempt) await submitLogin(approval)
                    } finally {
                      if (approvalInFlight.current === attempt) approvalInFlight.current = null
                      await withdrawCertificateReview(attempt.account, approval)
                    }
                  })().catch(() => undefined)
                }
              }} />
          )}

          {/* Submit Button */}
          <button
            type="submit"
            disabled={isLoading || !jidValidation.valid || !password || waitingForDefault || webSocketBlocked}
            className="w-full py-3 bg-fluux-brand hover:bg-fluux-brand-hover
                       text-fluux-text-on-accent font-semibold rounded-lg transition-colors
                       disabled:opacity-50 disabled:cursor-not-allowed
                       flex items-center justify-center gap-2"
          >
            {isConnecting ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                {t('login.connecting')}
              </>
            ) : (
              t('login.connect')
            )}
          </button>
        </form>
      )}

        {/* 注册入口 / 返回登录 */}
        <div className="text-center mt-4">
          {mode === 'register' ? (
            <button
              type="button"
              onClick={() => { setMode('login'); setRegError(null) }}
              disabled={regBusy}
              className="inline-flex items-center gap-1.5 text-sm text-fluux-brand hover:underline disabled:opacity-50"
            >
              <ArrowLeft className="size-4" />
              {t('login.backToLogin')}
            </button>
          ) : (
            <button
              type="button"
              onClick={enterRegisterMode}
              className="inline-flex items-center gap-1.5 text-sm text-fluux-brand hover:underline"
            >
              <UserPlus className="size-4" />
              {t('login.noAccount')}
            </button>
          )}
        </div>

        </div>
      </div>
    </div>
  )
}
