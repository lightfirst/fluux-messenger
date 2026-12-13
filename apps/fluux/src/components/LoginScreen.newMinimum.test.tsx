import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { XMPPProvider, connectionStore } from '@fluux/sdk'
import { XMPPClient } from '@fluux/sdk/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import en from '@/i18n/locales/en.json'
import { setPlatformForTesting } from '@/platform'
import { useAdvancedModeStore } from '@/stores/advancedModeStore'
import { readStoredConnectionMinimum, resetConnectionMinimumForTesting, saveConnectionMinimum, setMinimumRetirement } from '@/utils/connectionMinimum'
import { loadNativeMinimumLevels, resetNativeMinimumLevelsForTesting } from '@/utils/nativeMinimumLevels'
import { saveSession } from '@/utils/sessionStorage'
import { LoginScreen } from './LoginScreen'

vi.unmock('@fluux/sdk')
const native = vi.hoisted(() => ({ levels: Promise.resolve([1, 2]) }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: () => native.levels }))
vi.mock('@/utils/keychain', () => ({ hasSavedCredentials: () => false, getCredentials: async () => null }))

const first = 'alex@xmpp.fixture.test'
const second = 'second@xmpp.fixture.test'
const websocket = 'wss://xmpp.fixture.test/xmpp-websocket'
const i18n = createInstance()
await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
let restorePlatform: () => void
let client: XMPPClient

beforeEach(() => {
  restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'linux' })
  localStorage.clear()
  sessionStorage.clear()
  connectionStore.getState().reset()
  useAdvancedModeStore.getState().setAdvancedMode(false)
  resetConnectionMinimumForTesting()
  resetNativeMinimumLevelsForTesting()
  native.levels = Promise.resolve([1, 2])
  client = new XMPPClient()
})
afterEach(async () => {
  cleanup()
  await client.disconnect()
  restorePlatform()
})

async function login() {
  const attempts: { jid: string; server: string; stored: number | null }[] = []
  vi.spyOn(client, 'connect').mockImplementation(async ({ jid, server }) => {
    attempts.push({ jid, server, stored: readStoredConnectionMinimum(jid) })
  })
  render(<I18nextProvider i18n={i18n}><XMPPProvider client={client}><LoginScreen /></XMPPProvider></I18nextProvider>)
  const jid = screen.getByLabelText(en.login.jidLabel)
  await waitFor(() => expect(jid).toBeEnabled())
  return { attempts, jid, clickConnect: () => fireEvent.click(screen.getByRole('button', { name: en.login.connect })) }
}
const floor = () => screen.getByRole('combobox', { name: en.connectionMinimum.label })
const setJid = (input: HTMLElement, value = first) => fireEvent.change(input, { target: { value } })
const password = () => fireEvent.change(screen.getByLabelText(en.login.passwordLabel), { target: { value: 'fixture-password' } })

// FLM-1551: target Level 1 only for newly added accounts on supporting native builds;
// preserve legacy and explicit choices, and let people opt out before WebSocket sign-in.
describe('new native account minimum', () => {
  it('shows Level 1 without Advanced mode and saves it before the connection starts', async () => {
    await loadNativeMinimumLevels()
    const { attempts, jid, clickConnect } = await login()
    setJid(jid)
    expect(screen.getByRole('switch', { name: en.login.advancedMode })).not.toBeChecked()
    expect(floor()).toHaveValue('1')
    expect(readStoredConnectionMinimum(first)).toBeNull()
    password()
    clickConnect()
    await waitFor(() => expect(attempts).toEqual([{ jid: first, server: 'xmpp.fixture.test', stored: 1 }]))
  })

  it('requires an explicit No minimum choice before submitting a WebSocket address', async () => {
    await loadNativeMinimumLevels()
    const { attempts, jid, clickConnect } = await login()
    setJid(jid)
    password()
    fireEvent.click(screen.getByRole('switch', { name: en.login.advancedMode }))
    fireEvent.change(screen.getByLabelText(en.login.serverLabel), { target: { value: websocket } })
    expect(screen.getByRole('status')).toHaveTextContent(en.connectionMinimum.webSocketChoice)
    expect(screen.getByRole('button', { name: en.login.connect })).toBeDisabled()
    fireEvent.submit(jid.closest('form')!)
    expect(attempts).toEqual([])
    expect(readStoredConnectionMinimum(first)).toBeNull()
    fireEvent.change(floor(), { target: { value: '0' } })
    await waitFor(() => expect(floor()).toHaveValue('0'))
    expect(attempts).toEqual([])
    clickConnect()
    await waitFor(() => expect(attempts).toEqual([{ jid: first, server: websocket, stored: 0 }]))
  })

  it('keeps the previous account at implicit No minimum after switching accounts', async () => {
    localStorage.setItem('xmpp-last-jid', 'Alex@XMPP.fixture.test')
    await loadNativeMinimumLevels()
    const { attempts, jid, clickConnect } = await login()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    setJid(jid, second)
    password()
    clickConnect()
    await waitFor(() => expect(attempts).toEqual([{ jid: second, server: 'xmpp.fixture.test', stored: 1 }]))
    await act(async () => { await client.disconnect() })
    setJid(jid)
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    clickConnect()
    await waitFor(() => expect(attempts[1]).toEqual({ jid: first, server: 'xmpp.fixture.test', stored: null }))
  })

  it('recognizes a legacy session under another spelling without requiring a login prefill', async () => {
    saveSession('Alex@XMPP.fixture.test', 'fixture-password', 'xmpp.fixture.test')
    await loadNativeMinimumLevels()
    const { attempts, jid, clickConnect } = await login()
    setJid(jid)
    password()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    clickConnect()
    await waitFor(() => expect(attempts[0]?.stored).toBeNull())
  })

  it.each([0, 2])('keeps an explicit saved floor of %d', async level => {
    await loadNativeMinimumLevels()
    saveConnectionMinimum(first, level)
    const { attempts, jid, clickConnect } = await login()
    setJid(jid)
    password()
    clickConnect()
    await waitFor(() => expect(attempts[0]?.stored).toBe(level))
  })

  it.each(['unsupported native', 'web'])('leaves %s sign-in without a new floor', async where => {
    if (where === 'web') {
      restorePlatform()
      restorePlatform = setPlatformForTesting({ shell: 'web', os: 'other' })
    } else native.levels = Promise.resolve([])
    await loadNativeMinimumLevels()
    const { attempts, jid, clickConnect } = await login()
    setJid(jid)
    password()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    clickConnect()
    await waitFor(() => expect(attempts[0]?.stored).toBeNull())
  })

  it('waits for capability unless the person explicitly picks No minimum', async () => {
    let answer!: (levels: number[]) => void
    native.levels = new Promise(resolve => { answer = resolve })
    const loading = loadNativeMinimumLevels()
    try {
      const { attempts, jid, clickConnect } = await login()
      setJid(jid)
      password()
      expect(screen.getByRole('status')).toHaveTextContent(en.connectionMinimum.checkingLevels)
      expect(screen.getByRole('button', { name: en.login.connect })).toBeDisabled()
      fireEvent.click(screen.getByRole('button', { name: en.connectionMinimum.none }))
      await waitFor(() => expect(floor()).toHaveValue('0'))
      clickConnect()
      await waitFor(() => expect(attempts[0]?.stored).toBe(0))
      await act(async () => { answer([1, 2]); await loading })
      expect(floor()).toHaveValue('0')
    } finally { answer([]); await loading }
  })

  it('does not send a connection attempt if saving the new floor is refused', async () => {
    await loadNativeMinimumLevels()
    const { attempts, jid, clickConnect } = await login()
    setJid(jid)
    password()
    setMinimumRetirement({ begin: async () => { throw new Error('Could not revoke the previous notification snapshot') }, end: () => {} })
    clickConnect()
    await screen.findByText(en.connectionMinimum.refusal.notSaved.title)
    expect(attempts).toEqual([])
    expect(readStoredConnectionMinimum(first)).toBeNull()
    expect(floor()).toHaveValue('1')
  })
})
