import type { JoinHistoryOrder } from '../core/types/room'

type ReplayCopy = { timestamp: Date | number; joinHistoryOrder?: JoinHistoryOrder }

/** Learn an order from replay without moving a row to the end of an established tie on redelivery. */
export function firstJoinHistoryOrder(timestamp: Date | number, a: ReplayCopy, b: ReplayCopy): JoinHistoryOrder | undefined {
  const first = +a.timestamp === +timestamp ? a.joinHistoryOrder : undefined
  const second = +b.timestamp === +timestamp ? b.joinHistoryOrder : undefined
  return !first || (second && second[1] < first[1]) ? second : first
}
