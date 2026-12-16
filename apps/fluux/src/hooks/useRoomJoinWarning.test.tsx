import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { useRoomJoinWarning } from './useRoomJoinWarning'

// EasyTier 集成：非匿名房间确认弹窗已移除 —— confirmJoin 直接放行、
// warningDialog 恒为 null。以下用例锁定这一行为（点击房间直接进入）。

function Harness({ onResult }: { onResult: (v: boolean) => void }) {
  const { confirmJoin, warningDialog } = useRoomJoinWarning()
  return (
    <div>
      <button type="button" onClick={async () => onResult(await confirmJoin('room@conference.example.com'))}>go</button>
      {warningDialog}
    </div>
  )
}

describe('useRoomJoinWarning (EasyTier: no confirmation dialog)', () => {
  it('resolves to true immediately without any dialog', async () => {
    const onResult = vi.fn()
    render(<Harness onResult={onResult} />)

    fireEvent.click(screen.getByText('go'))

    await waitFor(() => expect(onResult).toHaveBeenCalledWith(true))
    expect(screen.queryByText('rooms.nonAnonWarningConfirm')).not.toBeInTheDocument()
    expect(screen.queryByText('common.cancel')).not.toBeInTheDocument()
  })

  it('renders no warning dialog element', () => {
    const onResult = vi.fn()
    const { container } = render(<Harness onResult={onResult} />)
    expect(container.querySelector('[role="dialog"]')).not.toBeInTheDocument()
    expect(onResult).not.toHaveBeenCalled()
  })
})
