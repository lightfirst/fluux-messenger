/**
 * EasyTier IP 信标协议测试（bridge.ts 纯函数部分）。
 *
 * 覆盖：
 * - parseEtIpBeacon：新协议 <etip xmlns="urn:fluuxtier:ip:1"/>、旧协议 [ET-IP] body、
 *   历史消息（<delay> / MAM 包装）一律忽略（需求四）、非法 ip 拒收；
 * - 连接类型（v11.4）：conn 属性解析/非法值拒收/旧客户端无属性；图标映射；
 *   UA 判定安卓版 📱；选择器文本图标前缀；store 成对维护；
 * - 展示选择器：房间成员昵称映射优先、真实 JID 回退（需求三），延迟/丢包按 IP 匹配。
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { xml } from '@xmpp/client'
import type { Element } from '@xmpp/client'
import {
  ET_IP_XMLNS,
  connTypeIcon,
  detectSelfConnFromUa,
  isIpv4,
  parseConnType,
  parseEtIpBeacon,
  selectEtDisplayForJid,
  selectEtDisplayForRoomNick,
  selectEtDisplayForRoomMember,
  selectEtSelfDisplayText,
  selectSelfConn,
  useEtBridgeStore,
} from './bridge'

/** 用户实测线上 stanza（onelight12345 在房间 456 内广播 10.170.41.175） */
function realWorldBeacon(): Element {
  return xml(
    'message',
    {
      from: '456@conference.supernode.kozow.com/onelight12345',
      to: 'onelight123@supernode.kozow.com/fluux-wwutkq',
      type: 'groupchat',
      id: 'etip-mwex0khj-fbtti9',
      xmlns: 'jabber:client',
    },
    xml('etip', { xmlns: ET_IP_XMLNS, ip: '10.170.41.175' }),
    xml('no-copy', { xmlns: 'urn:xmpp:hints' }),
    xml('occupant-id', { id: 'g20AAAAgXWGZ', xmlns: 'urn:xmpp:occupant-id:0' }),
    xml('stanza-id', { id: '1794570622434628', xmlns: 'urn:xmpp:sid:0', by: '456@conference.supernode.kozow.com' }),
    xml('no-permanent-store', { xmlns: 'urn:xmpp:hints' }),
  )
}

describe('isIpv4', () => {
  it('接受合法 IPv4', () => {
    expect(isIpv4('10.170.41.175')).toBe(true)
    expect(isIpv4('0.0.0.0')).toBe(true)
    expect(isIpv4('255.255.255.255')).toBe(true)
  })

  it('拒绝非法值', () => {
    expect(isIpv4('')).toBe(false)
    expect(isIpv4('10.170.41')).toBe(false)
    expect(isIpv4('10.170.41.256')).toBe(false)
    expect(isIpv4('10.170.41.01')).toBe(false) // 前导零
    expect(isIpv4('abc')).toBe(false)
    expect(isIpv4('10.170.41.175.2')).toBe(false)
  })
})

describe('parseEtIpBeacon — 新协议 <etip/>', () => {
  it('解析用户实测的房间信标 stanza', () => {
    const beacon = parseEtIpBeacon(realWorldBeacon())
    expect(beacon).not.toBeNull()
    expect(beacon!.ip).toBe('10.170.41.175')
    expect(beacon!.from).toBe('456@conference.supernode.kozow.com/onelight12345')
    expect(beacon!.type).toBe('groupchat')
  })

  it('解析一对一信标（type 缺省为 chat）', () => {
    const stanza = xml(
      'message',
      { from: 'peer@supernode.kozow.com/resA', to: 'me@supernode.kozow.com/x', type: 'chat' },
      xml('etip', { xmlns: ET_IP_XMLNS, ip: '10.170.0.9' }),
    )
    const beacon = parseEtIpBeacon(stanza)
    expect(beacon).not.toBeNull()
    expect(beacon!.type).toBe('chat')
    expect(beacon!.ip).toBe('10.170.0.9')
  })

  it('ip 非法时返回 null', () => {
    const stanza = xml(
      'message',
      { from: '456@conference.supernode.kozow.com/n1', type: 'groupchat' },
      xml('etip', { xmlns: ET_IP_XMLNS, ip: '999.1.1.1' }),
    )
    expect(parseEtIpBeacon(stanza)).toBeNull()
  })

  it('etip 命名空间不匹配时不认（避免伪造/冲突）', () => {
    const stanza = xml(
      'message',
      { from: '456@conference.supernode.kozow.com/n1', type: 'groupchat' },
      xml('etip', { xmlns: 'urn:other:ns', ip: '10.0.0.1' }),
    )
    expect(parseEtIpBeacon(stanza)).toBeNull()
  })
})

describe('parseEtIpBeacon — 旧协议 [ET-IP] body 兼容', () => {
  it('解析旧版 body 广播', () => {
    const stanza = xml(
      'message',
      { from: 'peer@supernode.kozow.com', type: 'chat' },
      xml('body', {}, '[ET-IP]10.0.0.2'),
    )
    const beacon = parseEtIpBeacon(stanza)
    expect(beacon).not.toBeNull()
    expect(beacon!.ip).toBe('10.0.0.2')
  })
})

describe('连接类型（v11.4 网络状态图标）', () => {
  const ROOM = '456@conference.supernode.kozow.com'

  it('parseConnType：合法值透传，非法值拒收', () => {
    expect(parseConnType('wired')).toBe('wired')
    expect(parseConnType('wifi')).toBe('wifi')
    expect(parseConnType('mobile')).toBe('mobile')
    expect(parseConnType('bluetooth')).toBeNull()
    expect(parseConnType('')).toBeNull()
    expect(parseConnType(undefined)).toBeNull()
    expect(parseConnType(42)).toBeNull()
  })

  it('connTypeIcon：有线 🖥️ / WiFi 📶 / 安卓版 📱 / 未知无图标', () => {
    expect(connTypeIcon('wired')).toBe('🖥️')
    expect(connTypeIcon('wifi')).toBe('📶')
    expect(connTypeIcon('mobile')).toBe('📱')
    expect(connTypeIcon(null)).toBe('')
    expect(connTypeIcon(undefined)).toBe('')
  })

  it('detectSelfConnFromUa：安卓版一律 📱，桌面交由宿主检测', () => {
    expect(detectSelfConnFromUa(
      'Mozilla/5.0 (Linux; Android 13; M2102K1C) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
    )).toBe('mobile')
    expect(detectSelfConnFromUa(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0',
    )).toBeNull()
    expect(detectSelfConnFromUa(null)).toBeNull()
    expect(detectSelfConnFromUa('')).toBeNull()
  })

  it('信标携带 conn 属性时解析出连接类型', () => {
    const stanza = xml(
      'message',
      { from: `${ROOM}/alice`, type: 'groupchat' },
      xml('etip', { xmlns: ET_IP_XMLNS, ip: '10.170.41.175', conn: 'wifi' }),
    )
    const beacon = parseEtIpBeacon(stanza)
    expect(beacon).not.toBeNull()
    expect(beacon!.conn).toBe('wifi')
  })

  it('信标无 conn / 非法 conn：旧客户端兼容（conn 缺省）', () => {
    const noConn = parseEtIpBeacon(realWorldBeacon())
    expect(noConn).not.toBeNull()
    expect(noConn!.conn).toBeUndefined()

    const badConn = parseEtIpBeacon(xml(
      'message',
      { from: `${ROOM}/alice`, type: 'groupchat' },
      xml('etip', { xmlns: ET_IP_XMLNS, ip: '10.170.41.175', conn: 'token-ring' }),
    ))
    expect(badConn).not.toBeNull()
    expect(badConn!.conn).toBeUndefined()
  })

  it('setPeerIp 成对维护 conn；旧信标（无 conn）保留旧值', () => {
    const s = useEtBridgeStore.getState()
    s.clearPeerIps()
    s.setPeerIp('peer@x.com', '10.0.0.3', 'wifi')
    expect(useEtBridgeStore.getState().peerConns['peer@x.com']).toBe('wifi')
    // 旧版本客户端重播同一 IP 但不带 conn：不丢图标
    s.setPeerIp('peer@x.com', '10.0.0.3')
    expect(useEtBridgeStore.getState().peerConns['peer@x.com']).toBe('wifi')
    // 新信标变更 conn：同步更新（设备从 WiFi 换到有线）
    s.setPeerIp('peer@x.com', '10.0.0.3', 'wired')
    expect(useEtBridgeStore.getState().peerConns['peer@x.com']).toBe('wired')
    // 清除 IP 同时清除 conn
    s.setPeerIp('peer@x.com', null)
    expect(useEtBridgeStore.getState().peerConns['peer@x.com']).toBeUndefined()
  })

  it('setPeerIpByNick 成对维护 conn；clearRoomNickIps 一并清理', () => {
    const s = useEtBridgeStore.getState()
    s.clearPeerIps()
    s.setPeerIpByNick(ROOM, 'alice', '10.0.0.4', 'mobile')
    expect(useEtBridgeStore.getState().peerConnsByNick[ROOM]?.alice).toBe('mobile')
    s.setPeerIpByNick(ROOM, 'alice', '10.0.0.4')
    expect(useEtBridgeStore.getState().peerConnsByNick[ROOM]?.alice).toBe('mobile')
    s.clearRoomNickIps(ROOM)
    expect(useEtBridgeStore.getState().peerConnsByNick[ROOM]).toBeUndefined()
  })

  it('选择器文本带图标前缀：📶 10.170.41.175 · 23ms · 1%', () => {
    const s = useEtBridgeStore.getState()
    s.clearPeerIps()
    s.ingestNetStats([{ ip: '10.170.41.175', latency_ms: 23, loss_rate: 1 }])
    s.setPeerIpByNick(ROOM, 'onelight12345', '10.170.41.175', 'wifi')
    const info = selectEtDisplayForRoomNick(useEtBridgeStore.getState(), ROOM, 'onelight12345')
    expect(info.conn).toBe('wifi')
    expect(info.text).toBe('📶 10.170.41.175 · 23ms · 1%')
  })

  it('无 conn 的成员仍显示 IP/延迟/丢包（旧客户端兼容）', () => {
    const s = useEtBridgeStore.getState()
    s.clearPeerIps()
    s.ingestNetStats([{ ip: '10.170.41.173', latency_ms: 45.5, loss_rate: 0 }])
    s.setPeerIp('peer@x.com', '10.170.41.173')
    const info = selectEtDisplayForJid(useEtBridgeStore.getState(), 'peer@x.com')
    expect(info.conn).toBeNull()
    expect(info.text).toBe('10.170.41.173 · 45.5ms · 0%')
  })

  it('selectSelfConn：安卓 UA 优先，桌面回退宿主下发的 conn', () => {
    const s = useEtBridgeStore.getState()
    s.setOwnConn('wifi')
    expect(selectSelfConn(useEtBridgeStore.getState())).toBe('wifi') // jsdom UA 非 Android
    s.setOwnConn(null)
    expect(selectSelfConn(useEtBridgeStore.getState())).toBeNull()
  })

  it('selectEtSelfDisplayText：🖥️ 10.x 自身行；未知类型不占位', () => {
    const s = useEtBridgeStore.getState()
    s.setOwnIp('10.170.41.176')
    s.setOwnConn('wired')
    expect(selectEtSelfDisplayText(useEtBridgeStore.getState())).toBe('🖥️ 10.170.41.176')
    s.setOwnConn(null)
    expect(selectEtSelfDisplayText(useEtBridgeStore.getState())).toBe('10.170.41.176')
    s.setOwnIp(null)
    expect(selectEtSelfDisplayText(useEtBridgeStore.getState())).toBe('')
  })

  it('clearPeerIps 同时清空连接类型映射', () => {
    const s = useEtBridgeStore.getState()
    s.setPeerIp('peer@y.com', '10.0.0.5', 'mobile')
    s.clearPeerIps()
    expect(useEtBridgeStore.getState().peerConns).toEqual({})
    expect(useEtBridgeStore.getState().peerConnsByNick).toEqual({})
  })
})

describe('parseEtIpBeacon — 历史消息一律忽略（需求四）', () => {
  it('带 <delay> 的房间历史回放不认', () => {
    const stanza = xml(
      'message',
      { from: '456@conference.supernode.kozow.com/old', type: 'groupchat' },
      xml('delay', { xmlns: 'urn:xmpp:delay', stamp: '2026-01-01T00:00:00.000Z', from: '456@conference.supernode.kozow.com' }),
      xml('etip', { xmlns: ET_IP_XMLNS, ip: '10.170.41.173' }),
    )
    expect(parseEtIpBeacon(stanza)).toBeNull()
  })

  it('带 <delay> 的旧协议 body 历史同样不认', () => {
    const stanza = xml(
      'message',
      { from: 'peer@supernode.kozow.com', type: 'chat' },
      xml('delay', { xmlns: 'urn:xmpp:delay', stamp: '2026-01-01T00:00:00.000Z' }),
      xml('body', {}, '[ET-IP]10.0.0.2'),
    )
    expect(parseEtIpBeacon(stanza)).toBeNull()
  })

  it('MAM 结果包装（外层 type=result + mam:2 result）不认', () => {
    const stanza = xml(
      'message',
      { from: '456@conference.supernode.kozow.com', type: 'result' },
      xml('result', { xmlns: 'urn:xmpp:mam:2', queryid: 'q1', id: '100' },
        xml('forwarded', { xmlns: 'urn:xmpp:forward:0' },
          xml('delay', { xmlns: 'urn:xmpp:delay', stamp: '2026-01-01T00:00:00.000Z' }),
          xml('message', { xmlns: 'jabber:client', from: '456@conference.supernode.kozow.com/old', type: 'groupchat' },
            xml('etip', { xmlns: ET_IP_XMLNS, ip: '10.170.41.173' })),
        ),
      ),
    )
    expect(parseEtIpBeacon(stanza)).toBeNull()
  })

  it('普通聊天消息不是信标', () => {
    const stanza = xml(
      'message',
      { from: 'peer@supernode.kozow.com', type: 'chat' },
      xml('body', {}, 'hello'),
    )
    expect(parseEtIpBeacon(stanza)).toBeNull()
  })

  it('非 message stanza 与缺 from 的 message 返回 null', () => {
    expect(parseEtIpBeacon(xml('presence', { from: 'a@b' }))).toBeNull()
    expect(parseEtIpBeacon(xml('message', { type: 'groupchat' },
      xml('etip', { xmlns: ET_IP_XMLNS, ip: '10.0.0.1' })))).toBeNull()
  })
})

describe('展示选择器（需求三：昵称直连匹配优先，JID 回退）', () => {
  const ROOM = '456@conference.supernode.kozow.com'

  beforeEach(() => {
    const s = useEtBridgeStore.getState()
    s.clearPeerIps()
    s.setOwnIp('10.170.41.176')
    s.ingestNetStats([
      { ip: '10.170.41.175', latency_ms: 23, loss_rate: 1 },
      { ip: '10.170.41.173', latency_ms: 45.5, loss_rate: 0 },
    ])
  })

  it('房间昵称映射 → IP + 延迟 + 丢包', () => {
    useEtBridgeStore.getState().setPeerIpByNick(ROOM, 'onelight12345', '10.170.41.175')
    const info = selectEtDisplayForRoomNick(useEtBridgeStore.getState(), ROOM, 'onelight12345')
    expect(info.ip).toBe('10.170.41.175')
    expect(info.text).toBe('10.170.41.175 · 23ms · 1%')
  })

  it('房间成员选择器：昵称映射优先于 JID 映射', () => {
    const s = useEtBridgeStore.getState()
    s.setPeerIpByNick(ROOM, 'onelight12345', '10.170.41.175')
    s.setPeerIp('peer@supernode.kozow.com', '10.170.41.173')
    const info = selectEtDisplayForRoomMember(
      useEtBridgeStore.getState(), ROOM, 'onelight12345', 'peer@supernode.kozow.com')
    expect(info.ip).toBe('10.170.41.175')
  })

  it('房间成员选择器：昵称无信标时回退真实 JID 映射', () => {
    useEtBridgeStore.getState().setPeerIp('peer@supernode.kozow.com', '10.170.41.173')
    const info = selectEtDisplayForRoomMember(
      useEtBridgeStore.getState(), ROOM, 'onelight12345', 'peer@supernode.kozow.com')
    expect(info.ip).toBe('10.170.41.173')
    expect(info.text).toBe('10.170.41.173 · 45.5ms · 0%')
  })

  it('一对一 JID 选择器：无统计时只显示 IP', () => {
    useEtBridgeStore.getState().setPeerIp('peer@supernode.kozow.com', '10.9.9.9')
    const info = selectEtDisplayForJid(useEtBridgeStore.getState(), 'peer@supernode.kozow.com')
    expect(info.text).toBe('10.9.9.9')
  })

  it('无任何映射时为空（UI 不占位）', () => {
    const info = selectEtDisplayForRoomMember(
      useEtBridgeStore.getState(), ROOM, 'stranger', undefined)
    expect(info.text).toBe('')
    expect(info.ip).toBeNull()
  })
})
