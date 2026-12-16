import { useEffect } from 'react'
import { connectionStore, getBareJid, getResource, rosterStore, roomStore, useConnectionStatus } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'
import type { Element } from '@xmpp/client'
import { getSession } from '@/utils/sessionStorage'
import {
  announceLogin,
  installHostMessageListener,
  isEmbeddedInHost,
  parseEtIpBeacon,
  reportAllowedIps,
  selectSelfConn,
  useEtBridgeStore,
} from './bridge'

/**
 * EasyTier × Fluux 集成主 hook（App.tsx 挂载一次）。
 *
 * 1. 安装宿主 postMessage 监听（凭据下发 / 虚拟 IP / 延迟丢包数据）。
 * 2. 连接上线后向宿主上报登录（宿主据此启动 EasyTier 组网）。
 * 3. 通过 XMPP 把自己的组网 IP 与连接类型（v11.4：wired/wifi/mobile，用于成员
 *    列表 🖥️/📶/📱 图标）以「无气泡信标」广播给：
 *    - 全部在线联系人（一对一 chat）
 *    - 所有已加入房间（groupchat，服务器分发给全体成员）
 *    载荷：`<etip xmlns="urn:fluuxtier:ip:1" ip=... conn=.../>`（无 body，不渲染气泡；
 *    带 no-copy / no-permanent-store，不进离线存储与 MAM 档案），
 *    发送走 SDK 的 client.messages.sendIpBeacon()。
 *    广播时机：自身 IP/连接类型变化、连接上线、联系人上线、加入房间、收到对方 IP
 *    （回发收敛）、房间周期性重播（照顾后进房的人）。
 * 4. 解析收到的 IP 信标（实时 stanza；带 <delay> 的历史回放 / MAM 补传
 *    一律忽略，需求四）：一对一按发送者 bare JID 映射；房间内按
 *    「房间 + 昵称」映射（需求三：直接用对方发来的 IP 信息匹配，不走 JID），
 *    真实 JID 可见时同时记一份 bare JID 映射供 1:1 回退与 ACL 兼容。
 *    （信标消息由 SDK 层拦截，不进聊天气泡，见 Chat.ts 的 etip 分支。）
 * 5. 动态 ACL（需求六/需求八-v11）：维护「允许互通 IP」集合 = 在线联系人已报 IP ∪
 *    已加入房间其他成员已报 IP（昵称映射优先，真实 JID 回退），随联系人离线 /
 *    自己退出房间 / 其他成员退出房间 / 收到新 IP 实时增删，并上报宿主。
 *    v11 宿主用它从 EasyTier peer 列表推导丢弃名单：不在集合内的 peer IP
 *    （陌生人）被 ACL 丢弃（默认放行 + 丢弃名单模型）。
 */
export function useEasyTierBridge(client: XMPPClient): void {
  const { status, jid: accountJid } = useConnectionStatus()

  // 安装宿主消息监听（iframe 内才会真正安装），并触发 fluux:hello
  useEffect(() => {
    if (!isEmbeddedInHost()) return // 独立网页运行：无宿主可通信
    installHostMessageListener()
  }, [])

  // 连接上线：上报登录（去重），并消费宿主凭据（已无需自动登录）；
  // 同时上报一次初始允许 IP 集合（v11：空集合 = 尚无已知联系人/房间成员，
  // 宿主据此把全部 peer 视为陌生人进入丢弃名单）
  useEffect(() => {
    if (!isEmbeddedInHost()) return // 独立网页运行：不上报宿主
    if (status !== 'online') return
    const bare = accountJid ? getBareJid(accountJid) : null
    if (!bare) return
    useEtBridgeStore.getState().consumePendingCredentials()
    reportAllowedIps([])

    // 延迟 2.5s 读取会话（saveSession 在 connect() 返回后立刻写入，
    // 此时 sessionStorage 已有最新凭据；若 LoginScreen 已上报过则此处去重跳过）
    const timer = window.setTimeout(() => {
      if (connectionStore.getState().status !== 'online') return
      const session = getSession()
      announceLogin(bare, session?.password, session?.server || undefined)
    }, 2500)
    return () => window.clearTimeout(timer)
  }, [status, accountJid])

  // 核心副作用：IP 广播 + 接收解析
  useEffect(() => {
    if (!isEmbeddedInHost()) return // 独立网页运行：不安装广播引擎（无宿主数据源）
    const unsubs: Array<() => void> = []
    const timers = new Set<ReturnType<typeof setTimeout>>()
    const intervals: Array<ReturnType<typeof setInterval>> = []

    const later = (fn: () => void, ms: number) => {
      const t = setTimeout(() => { timers.delete(t); fn() }, ms)
      timers.add(t)
    }

    const lastSentDirect = new Map<string, string>()
    const lastSentRoom = new Map<string, string>()

    const etState = () => useEtBridgeStore.getState()

    const connected = () => connectionStore.getState().status === 'online'

    /** 广播去重键：`ip` 或 `ip|conn`（连接类型变化也触发重播，v11.4） */
    const broadcastKey = (): string => {
      const st = etState()
      const ip = st.ownIp
      if (!ip) return ''
      const conn = selectSelfConn(st)
      return conn ? `${ip}|${conn}` : ip
    }

    // ------------------------------------------------------------------
    // 需求六：动态 ACL 允许 IP 集合的计算与上报
    // ------------------------------------------------------------------

    let allowedReportTimer: ReturnType<typeof setTimeout> | null = null

    /** 允许集合 = 在线联系人已报 IP ∪ 已加入房间其他成员已报 IP（昵称映射优先，真实 JID 回退） */
    function computeAllowedIps(): string[] {
      const et = etState()
      const allowed = new Set<string>()
      // ① 在线联系人的 IP
      for (const contact of rosterStore.getState().onlineContacts()) {
        const ip = et.peerIps[contact.jid]
        if (ip) allowed.add(ip)
      }
      // ② 已加入房间中其他人的 IP：直接用对方在房间内发来的 IP 信息
      //（房间 + 昵称映射，需求三；同一账号多设备各有各的 IP，昵称映射
      // 可同时保留全部设备 IP，真实 JID 映射会互相覆盖）；昵称尚无信标时
      // 回退真实 JID 映射。
      for (const room of roomStore.getState().rooms.values()) {
        if (!room.joined || !room.jid) continue
        const selfNick = room.selfOccupant?.nick
        const nickMap = et.peerIpsByNick[room.jid]
        for (const [nick, occupant] of room.occupants) {
          if (nick === selfNick) continue // 自己不入允许集合（自身 IP 不经 ACL）
          const ip = nickMap?.[nick]
            ?? (occupant.jid ? et.peerIps[getBareJid(occupant.jid)] : undefined)
          if (ip) allowed.add(ip)
        }
      }
      return [...allowed]
    }

    /** 防抖上报：presence/进退房/新 IP 短时间内的多次变化合并为一次上报 */
    function scheduleAllowedIpsReport(delayMs = 400): void {
      if (allowedReportTimer) clearTimeout(allowedReportTimer)
      allowedReportTimer = setTimeout(() => {
        allowedReportTimer = null
        reportAllowedIps(computeAllowedIps())
      }, delayMs)
    }

    async function sendIpMessage(to: string): Promise<void> {
      const st = etState()
      const ip = st.ownIp
      if (!ip) return
      try {
        // roomStore 中的 JID → groupchat（服务器分发给全体成员），否则为 1:1 chat；
        // 载荷为无气泡的 <etip xmlns="urn:fluuxtier:ip:1" ip=... conn=.../>
        //（SDK sendIpBeacon；conn = 本端连接类型，v11.4 起随信标广播）
        await client.messages.sendIpBeacon(to, ip, selectSelfConn(st))
      } catch (e) {
        console.error('[et] send ip message failed', to, e)
      }
    }

    function broadcastToContacts(force = false) {
      const key = broadcastKey()
      if (!key || !connected()) return
      for (const contact of rosterStore.getState().onlineContacts()) {
        if (!contact.jid || contact.jid === getBareJid(accountJid ?? '')) continue
        if (!force && lastSentDirect.get(contact.jid) === key) continue
        lastSentDirect.set(contact.jid, key)
        void sendIpMessage(contact.jid)
      }
    }

    function broadcastToRooms(force = false) {
      const key = broadcastKey()
      if (!key || !connected()) return
      for (const room of roomStore.getState().joinedRooms()) {
        if (!room.jid) continue
        if (!force && lastSentRoom.get(room.jid) === key) continue
        lastSentRoom.set(room.jid, key)
        void sendIpMessage(room.jid)
      }
    }

    function broadcastAll() {
      broadcastToContacts()
      broadcastToRooms()
    }

    // 自身 IP / 连接类型变化（宿主下发）：清空去重表并重新广播
    unsubs.push(useEtBridgeStore.subscribe((state, prev) => {
      if (state.ownIp === prev.ownIp && state.ownConn === prev.ownConn) return
      if (state.ownIp) {
        lastSentDirect.clear()
        lastSentRoom.clear()
        later(broadcastAll, 1000)
      }
    }))

    // 需求六：本端 IP 映射变化（收到新 IP / 清除）→ 重算允许集合上报宿主
    unsubs.push(useEtBridgeStore.subscribe((state, prev) => {
      if (state.peerIps !== prev.peerIps || state.peerIpsByNick !== prev.peerIpsByNick) {
        scheduleAllowedIpsReport()
      }
    }))

    // 连接上线：等待花名册/房间加载后广播一轮
    unsubs.push(connectionStore.subscribe((state) => {
      if (state.status === 'online') later(broadcastAll, 2500)
    }))

    // 联系人上线（offline → 其它）：补发自己的 IP；联系人离线：清除其 IP 映射
    //（展示随消失，需求六的允许集合也随之收缩，由宿主重建 ACL）
    const prevPresence = new Map<string, string>()
    unsubs.push(rosterStore.subscribe((state) => {
      const cur = new Map<string, string>()
      for (const contact of state.contacts.values()) cur.set(contact.jid, contact.presence)
      for (const [jid, presence] of cur) {
        if (presence === 'offline') continue
        if (prevPresence.get(jid) !== undefined && prevPresence.get(jid) !== 'offline') continue
        if (prevPresence.get(jid) === undefined) continue // 首次快照不算“上线”
        later(() => {
          const key = broadcastKey()
          if (!key || !connected()) return
          if (lastSentDirect.get(jid) === key) return
          const contact = rosterStore.getState().getContact(jid)
          if (!contact || contact.presence === 'offline') return
          lastSentDirect.set(jid, key)
          void sendIpMessage(jid)
        }, 1200)
      }
      // 离线（或从花名册移除）的联系人：清除其 IP 映射并触发允许集合重算
      for (const [jid, presence] of prevPresence) {
        if (presence === 'offline') continue
        if (cur.get(jid) !== undefined && cur.get(jid) !== 'offline') continue
        if (etState().peerIps[jid]) etState().setPeerIp(jid, null)
      }
      prevPresence.clear()
      for (const [k, v] of cur) prevPresence.set(k, v)
      scheduleAllowedIpsReport()
    }))

    // 加入房间：向房间广播自己的 IP；房间每 60s 周期性重播（照顾后进房成员）；
    // 成员进出房时清理昵称映射并重算允许集合（需求五/六）
    let prevJoined = new Set<string>()
    const prevOccupants = new Map<string, Set<string>>()
    unsubs.push(roomStore.subscribe((state) => {
      const joined = new Set<string>()
      for (const room of state.rooms.values()) {
        if (room.joined && room.jid) joined.add(room.jid)
      }
      for (const roomJid of joined) {
        if (prevJoined.has(roomJid)) continue
        // EasyTier 集成兑底：直接输入房间名加入不存在的房间时由服务器自动创建，
        // 沿用服务器默认配置，可能为匿名模式（成员真实 JID 不可见），导致 IP 广播
        // 无法映射到联系人。若自己是房主且 disco#info 确认房间非 muc_nonanonymous，
        // 补推 whois=anyone 使真实 JID 对所有人可见（延迟 2.5s 等 disco#info 落地）。
        later(() => {
          const room = roomStore.getState().getRoom(roomJid)
          if (!room || room.isNonAnonymous !== false) return
          if (room.selfOccupant?.affiliation !== 'owner') return
          void client.rooms.submitRoomConfig(roomJid, { 'muc#roomconfig_whois': 'anyone' }).catch(() => {})
        }, 2500)
        later(() => {
          const key = broadcastKey()
          if (!key || !connected()) return
          if (lastSentRoom.get(roomJid) === key) return
          lastSentRoom.set(roomJid, key)
          void sendIpMessage(roomJid)
        }, 1500)
      }
      // 自己退出房间：清空该房间的昵称映射（其他人退出由下面的 occupant diff 处理）
      for (const roomJid of prevJoined) {
        if (!joined.has(roomJid)) {
          etState().clearRoomNickIps(roomJid)
          prevOccupants.delete(roomJid)
        }
      }
      // 已加入房间的成员变化：清理已退房成员的匿名昵称映射，并在成员变化时
      // 重算允许集合（非匿名房间成员退出同样会让 ACL 收缩——重算时不再包含）
      for (const room of state.rooms.values()) {
        if (!room.joined || !room.jid) continue
        const nicks = new Set(room.occupants.keys())
        const prevNicks = prevOccupants.get(room.jid)
        if (!prevNicks || [...nicks].some(n => !prevNicks.has(n)) || [...prevNicks].some(n => !nicks.has(n))) {
          if (prevNicks) {
            const nickMap = etState().peerIpsByNick[room.jid]
            if (nickMap) {
              for (const nick of Object.keys(nickMap)) {
                if (!nicks.has(nick)) etState().setPeerIpByNick(room.jid, nick, null)
              }
            }
          }
          prevOccupants.set(room.jid, nicks)
          scheduleAllowedIpsReport()
        }
      }
      prevJoined = joined
    }))
    intervals.push(setInterval(() => {
      // 仅对已加入房间强制重播；一对一由“联系人上线/回发收敛”覆盖
      broadcastToRooms(true)
    }, 60_000))

    // 接收解析：IP 信标（<etip xmlns="urn:fluuxtier:ip:1"/>；兼容旧版
    // `[ET-IP]<ip>` body）。带 <delay> 的历史回放 / MAM 补传在
    // parseEtIpBeacon 内直接丢弃（需求四：进房忽略历史 IP 信息）。
    unsubs.push(client.onStanza((stanza: Element) => {
      const beacon = parseEtIpBeacon(stanza)
      if (!beacon) return
      const { ip, from, type, conn } = beacon
      const ownBare = getBareJid(accountJid ?? '')

      if (type === 'groupchat') {
        // 房间信标：from = room@conf/nick。需求三：直接用对方发来的 IP 信息
        //（房间 + 昵称）建立映射，不走 JID 匹配；真实 JID 可见时额外记一份
        // bare JID 映射（供 1:1 展示回退与 ACL）。
        const roomJid = getBareJid(from)
        const nick = getResource(from) ?? ''
        const room = roomStore.getState().getRoom(roomJid)
        if (!nick) return
        // 过滤自身回显：MUC 服务器会把自己发的 groupchat 信标反射回来。
        // 按昵称（selfOccupant）与真实 JID 双重判断，任一命中即丢弃。
        const realJid = room?.occupants.get(nick)?.jid ?? room?.nickToJidCache?.get(nick)
        if (room?.selfOccupant?.nick === nick) return
        if (realJid && getBareJid(realJid) === ownBare) return
        etState().setPeerIpByNick(roomJid, nick, ip, conn)
        if (realJid) {
          const peer = getBareJid(realJid)
          if (peer !== ownBare) etState().setPeerIp(peer, ip, conn)
        }
        return
      }

      // 一对一信标：from 即发送者（排除自身，避免 sent-carbon/回显污染映射）
      const sender = getBareJid(from)
      if (sender === ownBare) return
      etState().setPeerIp(sender, ip, conn)

      // 收敛：若对方还没有我们当前的 IP，回发一份（各自只发一次，不会循环）
      const ownKey = broadcastKey()
      if (ownKey && connected() && sender !== ownBare && lastSentDirect.get(sender) !== ownKey) {
        lastSentDirect.set(sender, ownKey)
        later(() => void sendIpMessage(sender), 800)
      }
    }))

    return () => {
      unsubs.forEach(fn => fn())
      timers.forEach(t => clearTimeout(t))
      intervals.forEach(i => clearInterval(i))
    }
    // accountJid 变化（切换账号）时重建广播引擎
  }, [client, accountJid])
}
