import { useCallback } from 'react'

/**
 * EasyTier 集成改动：非匿名房间的加入确认提醒已移除（原 issue #37 警告弹窗）。
 *
 * `confirmJoin(roomJid)` 现在直接返回 `true`——点击房间立即进入，不再弹出
 * 「该房间会向所有人显示你的真实 JID」的确认对话。原因：
 * 1. EasyTier 宿主集成的 IP 广播映射依赖非匿名房间中成员的真实 JID；
 * 2. 新建房间已默认非匿名（MUC.createRoom / configureQuickChat 强制提交
 *    `muc#roomconfig_whois='anyone'`），匿名兜底纠正见 useEasyTierBridge；
 * 3. 每次进房前的 disco#info 往返 + 确认弹窗打断流程。
 *
 * 保留原有 API 形状（confirmJoin / warningDialog），全部调用点无需修改。
 *
 * @example
 * const { confirmJoin, warningDialog } = useRoomJoinWarning()
 * if (!(await confirmJoin(roomJid))) return  // 恒为 true，直接 join
 * await joinRoom(roomJid, nickname)
 */
export function useRoomJoinWarning() {
  const confirmJoin = useCallback(async (_roomJid: string): Promise<boolean> => true, [])

  // 原确认弹窗已移除：恒为 null，调用点的 JSX 渲染无副作用。
  const warningDialog = null

  return { confirmJoin, warningDialog }
}
