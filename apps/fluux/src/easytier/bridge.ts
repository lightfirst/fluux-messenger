import { create } from 'zustand'
import type { Element } from '@xmpp/client'

/**
 * EasyTier 宿主桥（EasyTier host bridge）。
 *
 * Fluux 作为 iframe 内嵌在 EasyTier 宿主（easytier-gui）里运行时，通过
 * window.postMessage 与宿主通信：
 *
 *   iframe → 宿主
 *     { type: 'fluux:hello' }                      模块加载完成，请求已保存凭据
 *     { type: 'fluux:login', jid, password, server } 登录成功（宿主据此启动组网并保存密码）
 *     { type: 'fluux:logout' }                     用户退出登录（宿主停止组网）
 *     { type: 'fluux:allowedips', ips: string[] }  当前允许互通的组网 IP 集合
 *                                                  （v11：宿主用它与 EasyTier peer
 *                                                  列表做差集，推导丢弃名单：peer 中
 *                                                  不属于在线联系人/已加入房间成员的
 *                                                  IP 丢弃；随 presence / 进退房 /
 *                                                  新 IP 实时增删）
 *     { type: 'fluux:firewall', ips, ports }       「防火墙」面板手动丢弃条目
 *                                                  （需求八-v11：独立叠加进丢弃
 *                                                  名单，bridge 就绪与登录时上报）
 *
 *   宿主 → iframe
 *     { type: 'fluux:credentials', jid?, password?, server? } 已保存凭据（自动填充/自动登录）
 *     { type: 'fluux:netip', ip, conn? }           自身 EasyTier 虚拟 IP（null = 组网已停止）
 *                                                  与连接类型（v11.4：wired/wifi，安卓
 *                                                  由 UA 判定不走此字段）
 *     { type: 'fluux:netstats', peers: [{ ip, hostname, latency_ms, loss_rate }] }
 *                                                  全体 peer 的 IP/延迟/丢包（列表展示用）
 *
 * IP 信标（<etip xmlns="urn:fluuxtier:ip:1" ip=... conn=.../> / 旧版 [ET-IP] body）见
 * useEasyTierBridge.ts；本文件只负责状态与协议。
 */

/** IP 广播消息的 body 前缀，如 `[ET-IP]10.0.0.2`（旧版协议，兼容解析旧客户端） */
export const ET_IP_MESSAGE_PREFIX = '[ET-IP]'

export const ET_IP_BODY_REGEX = /^\[ET-IP\]\s*(\d{1,3}(?:\.\d{1,3}){3})\s*$/

/**
 * IP 信标自定义载荷命名空间（新版协议，无消息气泡）：
 * `<etip xmlns="urn:fluuxtier:ip:1" ip="10.0.0.2"/>`。
 * 与 SDK 侧 core/namespaces.ts 的 NS_ETIP 保持一致。
 */
export const ET_IP_XMLNS = 'urn:fluuxtier:ip:1'

// ---------------------------------------------------------------------------
// 连接类型（v11.4 网络状态图标）：成员列表/联系人在 IP 前缀设备连接图标
// ---------------------------------------------------------------------------

/** 成员设备连接类型：有线 / 无线 WiFi / 移动网络或安卓版 */
export type EtConnType = 'wired' | 'wifi' | 'mobile'

/** 连接类型 → 前缀图标（需求：有线 🖥️ / WiFi 📶 / 安卓版 📱） */
export const ET_CONN_ICONS: Record<EtConnType, string> = {
  wired: '🖥️',
  wifi: '📶',
  mobile: '📱',
}

export function connTypeIcon(conn: EtConnType | null | undefined): string {
  return conn ? ET_CONN_ICONS[conn] : ''
}

/** 解析 etip conn 属性 / 宿主下发的连接类型字符串（非法值返回 null） */
export function parseConnType(value: unknown): EtConnType | null {
  return value === 'wired' || value === 'wifi' || value === 'mobile' ? value : null
}

/**
 * 从 UA 判断自身连接类型：安卓版 WebView 一律按 📱 处理（需求如此，
 * 不再区分 WiFi / 移动数据）；桌面 WebView2 返回 null，连接类型由宿主
 * 检测（有线/WiFi）后经 fluux:netip 下发。
 */
export function detectSelfConnFromUa(ua: string | null | undefined): EtConnType | null {
  return typeof ua === 'string' && /Android/i.test(ua) ? 'mobile' : null
}

export interface EtPeerStat {
  latency_ms?: number
  loss_rate?: number // 0-100
}

export interface EtHostPeer {
  ip?: string
  hostname?: string
  latency_ms?: number
  loss_rate?: number
}

export interface EtHostCredentials {
  jid: string
  password: string
  server?: string
}

/**
 * JID → EasyTier hostname 清洗规则。
 * 必须与宿主侧 easytier-gui/src/fluux/config.ts 的 sanitizeJid 完全一致：
 * 小写化、非法字符替换为 '-'、截断 32 字符（EasyTier get_hostname 同样截断 32）。
 */
export function sanitizeJidForHostname(jid: string): string {
  return jid
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
}

/** 是否运行在 iframe 内（EasyTier 宿主） */
export function isEmbeddedInHost(): boolean {
  try {
    return typeof window !== 'undefined' && window.self !== window.top
  } catch {
    return true
  }
}

export function postToHost(msg: Record<string, unknown>): void {
  if (!isEmbeddedInHost()) return
  try {
    window.parent.postMessage(msg, '*')
  } catch (e) {
    console.error('[et] postToHost failed', e)
  }
}

export interface EtBridgeState {
  /** 宿主下发的已保存凭据，LoginScreen 消费一次（自动填充 + 自动登录） */
  pendingCredentials: EtHostCredentials | null
  /** 自身 EasyTier 虚拟 IP；null = 组网未运行 */
  ownIp: string | null
  /** 自身连接类型（宿主检测下发；安卓由 UA 判定不经此处） */
  ownConn: EtConnType | null
  /** 联系人/成员 bare JID → 组网 IP（来自 XMPP IP 广播与 MUC 房间消息） */
  peerIps: Record<string, string>
  /** 联系人/成员 bare JID → 连接类型（随 IP 信标广播，v11.4） */
  peerConns: Record<string, EtConnType>
  /** 匿名房间：roomJid → 房间昵称 → 组网 IP（真实 JID 不可见时按昵称映射，需求五） */
  peerIpsByNick: Record<string, Record<string, string>>
  /** 匿名房间：roomJid → 房间昵称 → 连接类型（与 peerIpsByNick 同键维护） */
  peerConnsByNick: Record<string, Record<string, EtConnType>>
  /** 虚拟 IP → 延迟/丢包（宿主 netstats） */
  statsByIp: Record<string, EtPeerStat>
  /** EasyTier hostname → 延迟/丢包（XMPP 未知 IP 时的兜底匹配） */
  statsByHostname: Record<string, EtPeerStat>
  /** 本次连接已向宿主上报过登录的 bare JID（去重） */
  announcedLoginJid: string | null

  setPendingCredentials: (creds: EtHostCredentials | null) => void
  consumePendingCredentials: () => void
  setOwnIp: (ip: string | null) => void
  setOwnConn: (conn: EtConnType | null) => void
  ingestNetStats: (peers: EtHostPeer[]) => void
  setPeerIp: (jid: string, ip: string | null, conn?: EtConnType | null) => void
  setPeerIpByNick: (roomJid: string, nick: string, ip: string | null, conn?: EtConnType | null) => void
  clearRoomNickIps: (roomJid: string) => void
  clearPeerIps: () => void
  setAnnouncedLoginJid: (jid: string | null) => void
}

export const useEtBridgeStore = create<EtBridgeState>((set) => ({
  pendingCredentials: null,
  ownIp: null,
  ownConn: null,
  peerIps: {},
  peerConns: {},
  peerIpsByNick: {},
  peerConnsByNick: {},
  statsByIp: {},
  statsByHostname: {},
  announcedLoginJid: null,

  setPendingCredentials: creds => set({ pendingCredentials: creds }),
  consumePendingCredentials: () => set({ pendingCredentials: null }),
  setOwnIp: ip => set({ ownIp: ip }),
  setOwnConn: conn => set({ ownConn: conn }),
  ingestNetStats: (peers) => {
    const statsByIp: Record<string, EtPeerStat> = {}
    const statsByHostname: Record<string, EtPeerStat> = {}
    for (const peer of peers) {
      const stat: EtPeerStat = {}
      if (typeof peer.latency_ms === 'number' && Number.isFinite(peer.latency_ms)) stat.latency_ms = peer.latency_ms
      if (typeof peer.loss_rate === 'number' && Number.isFinite(peer.loss_rate)) stat.loss_rate = peer.loss_rate
      if (Object.keys(stat).length === 0) continue
      if (typeof peer.ip === 'string' && peer.ip) statsByIp[peer.ip] = stat
      if (typeof peer.hostname === 'string' && peer.hostname) statsByHostname[peer.hostname.toLowerCase()] = stat
    }
    set({ statsByIp, statsByHostname })
  },
  // IP 与连接类型成对维护（conn 与 ip 同键；conn 缺省时保留旧值，兼容旧客户端信标）
  setPeerIp: (jid, ip, conn) => set((state) => {
    const bare = jid.trim().toLowerCase()
    if (!bare) return state
    const next = { ...state.peerIps }
    const nextConns = { ...state.peerConns }
    if (ip) {
      next[bare] = ip
      if (conn) nextConns[bare] = conn
    } else {
      delete next[bare]
      delete nextConns[bare]
    }
    return { peerIps: next, peerConns: nextConns }
  }),
  setPeerIpByNick: (roomJid, nick, ip, conn) => set((state) => {
    const room = roomJid.trim().toLowerCase()
    const name = nick.trim()
    if (!room || !name) return state
    const roomMap = { ...state.peerIpsByNick[room] }
    const roomConns = { ...(state.peerConnsByNick[room] ?? {}) }
    if (ip) {
      roomMap[name] = ip
      if (conn) roomConns[name] = conn
    } else {
      delete roomMap[name]
      delete roomConns[name]
    }
    const next = { ...state.peerIpsByNick }
    const nextConns = { ...state.peerConnsByNick }
    if (Object.keys(roomMap).length > 0) next[room] = roomMap
    else delete next[room]
    if (Object.keys(roomConns).length > 0) nextConns[room] = roomConns
    else delete nextConns[room]
    return { peerIpsByNick: next, peerConnsByNick: nextConns }
  }),
  clearRoomNickIps: (roomJid) => set((state) => {
    const room = roomJid.trim().toLowerCase()
    if (!room || (!state.peerIpsByNick[room] && !state.peerConnsByNick[room])) return state
    const next = { ...state.peerIpsByNick }
    const nextConns = { ...state.peerConnsByNick }
    delete next[room]
    delete nextConns[room]
    return { peerIpsByNick: next, peerConnsByNick: nextConns }
  }),
  clearPeerIps: () => set({ peerIps: {}, peerConns: {}, peerIpsByNick: {}, peerConnsByNick: {} }),
  setAnnouncedLoginJid: jid => set({ announcedLoginJid: jid }),
}))

/** 登录成功后上报宿主（按 JID 去重：SM 恢复/重连不会重复触发组网重启） */
export function announceLogin(jid: string, password?: string, server?: string): void {
  const bare = jid.trim().toLowerCase()
  if (!bare) return
  const state = useEtBridgeStore.getState()
  if (state.announcedLoginJid === bare) return
  state.setAnnouncedLoginJid(bare)
  postToHost({ type: 'fluux:login', jid: bare, password: password ?? '', server: server ?? '' })
  // 需求八-v11：重登录时重新上报防火墙手动条目（宿主每次登录会重置 ACL 状态，
  // 且 bridge 就绪时的上报只发生一次）
  reportFirewall(loadFirewallConfig())
}

/** 左下角用户状态下方显示的内容：只显示自身的组网 IP（需求如此，不带延迟） */
export function selectEtSelfIp(state: EtBridgeState): string {
  return state.ownIp ?? ''
}

/**
 * 自身连接类型：安卓 UA 优先（📱，需求如此），否则取宿主检测下发的
 * wired/wifi；两者皆无返回 null（不显示图标）。
 */
export function selectSelfConn(state: EtBridgeState): EtConnType | null {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
  return detectSelfConnFromUa(ua) ?? state.ownConn
}

/** 左下角自身行展示文本：`📶 10.0.0.2`（无 IP 返回空串） */
export function selectEtSelfDisplayText(state: EtBridgeState): string {
  const ip = selectEtSelfIp(state)
  if (!ip) return ''
  const icon = connTypeIcon(selectSelfConn(state))
  return icon ? `${icon} ${ip}` : ip
}

/** 退出登录上报宿主（宿主停止组网）；同时清空本端网络状态 */
export function announceLogout(): void {
  const state = useEtBridgeStore.getState()
  state.setAnnouncedLoginJid(null)
  state.setOwnIp(null)
  state.clearPeerIps()
  postToHost({ type: 'fluux:logout' })
}

/**
 * 上报当前允许互通的组网 IP 集合（需求六）。
 * ips = 在线联系人已报 IP ∪ 已加入房间其他成员已报 IP（真实 JID 或匿名昵称映射）。
 * 集合由 useEasyTierBridge 在 presence / 进退房 / 收到新 IP 时重算后调用本函数；
 * v11 宿主用该集合与 EasyTier peer 列表做差集：不在集合内的 peer IP 进入
 * 丢弃名单（默认放行 + 丢弃名单模型）。
 */
export function reportAllowedIps(ips: string[]): void {
  postToHost({ type: 'fluux:allowedips', ips })
}

// ---------------------------------------------------------------------------
// 防火墙（需求八-v11）：手动丢弃条目（IP / 端口）的存储、校验与上报
// ---------------------------------------------------------------------------

/** 「防火墙」面板的手动丢弃配置（与宿主侧 FluuxFirewallConfig 同构） */
export interface EtFirewallConfig {
  ips: string[]
  ports: string[]
}

const FIREWALL_STORAGE_KEY = 'fluux_firewall_v1'

const PORT_REGEX = /^\d+$/

/**
 * 校验单条防火墙输入（需求八）：合法 IPv4 → IP 条目；1-65535 数字 → 端口条目
 * （去前导零）；其余返回 null（调用方报错，如 999.9.9.9 / 65536 / -1）。
 */
export function validateFirewallEntry(raw: string): { kind: 'ip' | 'port', value: string } | null {
  const value = raw.trim()
  if (!value) return null
  if (isIpv4(value)) return { kind: 'ip', value }
  if (PORT_REGEX.test(value)) {
    const n = Number(value)
    if (Number.isInteger(n) && n >= 1 && n <= 65535) return { kind: 'port', value: String(n) }
  }
  return null
}

/** 防火墙配置归一化：逐条校验 + 去重（非法条目静默滤掉，存储层最后一道防线） */
export function normalizeFirewallConfig(cfg: Partial<EtFirewallConfig> | null | undefined): EtFirewallConfig {
  const ips = new Set<string>()
  const ports = new Set<string>()
  for (const raw of Array.isArray(cfg?.ips) ? cfg!.ips : []) {
    if (typeof raw !== 'string') continue
    const entry = validateFirewallEntry(raw)
    if (entry?.kind === 'ip') ips.add(entry.value)
  }
  for (const raw of Array.isArray(cfg?.ports) ? cfg!.ports : []) {
    if (typeof raw !== 'string') continue
    const entry = validateFirewallEntry(raw)
    if (entry?.kind === 'port') ports.add(entry.value)
  }
  return { ips: [...ips].sort(), ports: [...ports].sort((a, b) => Number(a) - Number(b)) }
}

/** 从 localStorage 读取防火墙配置（损坏/缺失时返回空配置） */
export function loadFirewallConfig(): EtFirewallConfig {
  try {
    const raw = localStorage.getItem(FIREWALL_STORAGE_KEY)
    if (!raw) return { ips: [], ports: [] }
    return normalizeFirewallConfig(JSON.parse(raw) as Partial<EtFirewallConfig>)
  } catch (e) {
    console.error('[et] load firewall config failed', e)
    return { ips: [], ports: [] }
  }
}

/** 持久化防火墙配置到 localStorage */
export function saveFirewallConfig(cfg: EtFirewallConfig): void {
  try {
    localStorage.setItem(FIREWALL_STORAGE_KEY, JSON.stringify(normalizeFirewallConfig(cfg)))
  } catch (e) {
    console.error('[et] save firewall config failed', e)
  }
}

/**
 * 向宿主上报手动丢弃条目（需求八）：宿主将其独立叠加进 ACL 丢弃名单
 * （即使 IP 日后成为联系人/房间成员也依然丢弃）。增删条目后立即调用，
 * 宿主热更运行实例 ACL（实例不停、VPN 不断）。
 */
export function reportFirewall(cfg: EtFirewallConfig): void {
  const normalized = normalizeFirewallConfig(cfg)
  postToHost({ type: 'fluux:firewall', ips: normalized.ips, ports: normalized.ports })
}

// ---------------------------------------------------------------------------
// IP 信标 stanza 解析（纯函数，便于单测）
// ---------------------------------------------------------------------------

const IPV4_REGEX = /^(\d{1,3})(?:\.(\d{1,3})){3}$/

export interface EtIpBeacon {
  /** 发送者的 EasyTier 虚拟 IPv4 */
  ip: string
  /** 发送者完整 JID：groupchat 为 room@conf/nick，chat 为对方 bare/full JID */
  from: string
  /** stanza 类型：'groupchat' | 'chat' */
  type: 'groupchat' | 'chat'
  /** 发送者连接类型（v11.4 起新客户端广播；旧客户端无此属性） */
  conn?: EtConnType
}

/** IPv4 字符串校验（每段 0-255） */
export function isIpv4(value: string): boolean {
  if (!IPV4_REGEX.test(value)) return false
  return value.split('.').every((part) => {
    const n = Number(part)
    return Number.isInteger(n) && n >= 0 && n <= 255 && String(n) === part
  })
}

/**
 * 从 message stanza 中解析 EasyTier IP 信标。
 *
 * 新协议：`<etip xmlns="urn:fluuxtier:ip:1" ip=.../>`；旧协议兼容：
 * body 为 `[ET-IP]<ip>`。两种形式都要求 ip 是合法 IPv4。
 *
 * 返回 null 的情形（调用方直接忽略该 stanza）：
 * - 不是携带信标的 message；
 * - 带有任何 `<delay/>`（XEP-0203 房间历史回放 / XEP-0184 旧式延迟）或被
 *   MAM（`<result xmlns="urn:xmpp:mam:...">`）包装的历史补传 —— 需求四：
 *   进房时忽略历史 IP 信息，只认实时信标；
 * - ip 非法。
 */
export function parseEtIpBeacon(stanza: Element): EtIpBeacon | null {
  if (stanza.name !== 'message') return null
  // 历史消息一律忽略：房间历史回放/MAM 补传都带 <delay>，MAM 结果外层
  // 是 <message type='result'><result xmlns='urn:xmpp:mam:2'>…包装。
  if (stanza.getChild('delay')) return null
  if (stanza.getChild('result', 'urn:xmpp:mam:2')) return null
  if (stanza.getChild('result', 'urn:xmpp:mam:1')) return null

  const from = String(stanza.attrs.from ?? '').trim()
  if (!from) return null
  const rawType = String(stanza.attrs.type ?? 'chat')
  const type = rawType === 'groupchat' ? 'groupchat' : 'chat'

  // 新协议：自定义命名空间载荷（无 body，不渲染气泡）；
  // conn 属性为发送者连接类型（v11.4 起新客户端广播，旧客户端无此属性）
  const etip = stanza.getChild('etip', ET_IP_XMLNS)
  if (etip) {
    const ip = typeof etip.attrs.ip === 'string' ? etip.attrs.ip.trim() : ''
    if (!isIpv4(ip)) return null
    const conn = parseConnType(etip.attrs.conn)
    return conn ? { ip, from, type, conn } : { ip, from, type }
  }

  // 旧协议兼容：body 前缀 [ET-IP]（旧版本客户端仍按此广播）
  const body = stanza.getChildText('body')?.trim() ?? ''
  const match = ET_IP_BODY_REGEX.exec(body)
  if (match) return { ip: match[1], from, type }
  return null
}

// ---------------------------------------------------------------------------
// 供 UI 使用的展示选择器
// ---------------------------------------------------------------------------

export interface EtDisplayInfo {
  text: string
  ip: string | null
  /** 对方连接类型（v11.4；null = 未知，不显示图标） */
  conn: EtConnType | null
}

/** 组装 `📶 10.0.0.2 · 23ms · 1%` 这样的展示文本（无数据时返回空串） */
export function selectEtDisplayForJid(state: EtBridgeState, jid: string | null | undefined): EtDisplayInfo {
  const bare = (jid ?? '').trim().toLowerCase()
  if (!bare) return { text: '', ip: null, conn: null }
  const ip = state.peerIps[bare] ?? null
  const stat = (ip !== null && state.statsByIp[ip]) || state.statsByHostname[sanitizeJidForHostname(bare)]
  if (!ip && !stat) return { text: '', ip: null, conn: null }
  return formatEtDisplay(ip, stat, state.peerConns[bare])
}

/**
 * 匿名房间的展示选择器（需求五）：按房间昵称取组网 IP，再取延迟/丢包。
 * IP 本体来自对方在房间内的 ET-IP 广播（昵称映射），延迟/丢包来自宿主 netstats。
 */
export function selectEtDisplayForRoomNick(
  state: EtBridgeState,
  roomJid: string | null | undefined,
  nick: string | null | undefined,
): EtDisplayInfo {
  const room = (roomJid ?? '').trim().toLowerCase()
  const name = (nick ?? '').trim()
  if (!room || !name) return { text: '', ip: null, conn: null }
  const ip = state.peerIpsByNick[room]?.[name] ?? null
  if (!ip) return { text: '', ip: null, conn: null }
  return formatEtDisplay(ip, state.statsByIp[ip], state.peerConnsByNick[room]?.[name])
}

/**
 * 房间成员展示选择器（需求三）：优先按「对方在房间内直接发来的 IP 信息」
 * （房间 + 昵称映射）匹配，不经过 JID；该昵称尚无信标时才回退按真实 JID
 * 的映射（1:1 广播已建立的映射）。延迟/丢包按 IP 匹配宿主 netstats。
 */
export function selectEtDisplayForRoomMember(
  state: EtBridgeState,
  roomJid: string | null | undefined,
  nick: string | null | undefined,
  bareJid?: string | null,
): EtDisplayInfo {
  const byNick = selectEtDisplayForRoomNick(state, roomJid, nick)
  if (byNick.text) return byNick
  return selectEtDisplayForJid(state, bareJid)
}

function formatEtDisplay(ip: string | null, stat: EtPeerStat | undefined, conn?: EtConnType | null): EtDisplayInfo {
  const parts: string[] = []
  if (ip) parts.push(ip)
  if (stat?.latency_ms !== undefined) parts.push(`${stat.latency_ms}ms`)
  if (stat?.loss_rate !== undefined) parts.push(`${stat.loss_rate}%`)
  const joined = parts.join(' · ')
  const icon = connTypeIcon(conn)
  return { text: icon ? `${icon} ${joined}` : joined, ip: ip ?? null, conn: conn ?? null }
}

// ---------------------------------------------------------------------------
// 宿主消息监听（模块级安装一次）
// ---------------------------------------------------------------------------

let hostListenerInstalled = false

export function installHostMessageListener(): void {
  if (hostListenerInstalled || typeof window === 'undefined') return
  if (!isEmbeddedInHost()) return
  hostListenerInstalled = true

  window.addEventListener('message', (e: MessageEvent) => {
    if (e.source !== window.parent) return
    const data = e.data as {
      type?: unknown
      jid?: unknown
      password?: unknown
      server?: unknown
      ip?: unknown
      conn?: unknown
      peers?: unknown
    } | null
    if (!data || typeof data !== 'object' || typeof data.type !== 'string') return
    if (!data.type.startsWith('fluux:')) return

    const store = useEtBridgeStore.getState()
    switch (data.type) {
      case 'fluux:credentials': {
        const jid = typeof data.jid === 'string' ? data.jid.trim() : ''
        if (!jid) break
        store.setPendingCredentials({
          jid,
          password: typeof data.password === 'string' ? data.password : '',
          server: typeof data.server === 'string' && data.server ? data.server : undefined,
        })
        break
      }
      case 'fluux:netip': {
        const ip = typeof data.ip === 'string' && data.ip.trim() ? data.ip.trim() : null
        store.setOwnIp(ip)
        store.setOwnConn(parseConnType(data.conn))
        break
      }
      case 'fluux:netstats': {
        if (Array.isArray(data.peers)) store.ingestNetStats(data.peers as EtHostPeer[])
        break
      }
    }
  })

  // 通知宿主：bridge 已就绪，宿主如有保存凭据会立即下发
  postToHost({ type: 'fluux:hello' })
  // 需求八-v11：bridge 就绪即上报本地防火墙配置（宿主重启后与面板状态保持同步）
  reportFirewall(loadFirewallConfig())
}
