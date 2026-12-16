import { useEtBridgeStore, selectEtDisplayForRoomMember, selectEtDisplayForJid } from './bridge'

/**
 * 联系人/房间成员名字下方的小字：`10.0.0.2 · 23ms · 1%`。
 * 数据来自 XMPP IP 信标（IP 本体）与宿主下发的 EasyTier 延迟/丢包统计。
 * 无数据显示为空（不占位）。
 *
 * 两种取值模式：
 * - jid 模式（只传 jid）：按联系人 bare JID 查映射（一对一、联系人列表）。
 * - 房间成员模式（传 roomJid + nick，jid 可选）：需求三——优先按「对方在
 *   房间内直接发来的 IP 信息」（房间 + 昵称映射）匹配，不走 JID；昵称尚无
 *   信标时回退 bare JID 映射（1:1 广播已建立的）。
 */
export function EtIpLine({
  jid,
  roomJid,
  nick,
  className = '',
}: {
  jid?: string | null
  roomJid?: string | null
  nick?: string | null
  className?: string
}) {
  const text = useEtBridgeStore((state) => {
    if (roomJid && nick) return selectEtDisplayForRoomMember(state, roomJid, nick, jid).text
    return selectEtDisplayForJid(state, jid).text
  })
  if (!text) return null
  return (
    <p className={`truncate text-xs text-fluux-muted ${className}`} title={text}>{text}</p>
  )
}
