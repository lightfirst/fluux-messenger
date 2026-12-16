import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { FirewallSettings } from './FirewallSettings'
import { validateFirewallEntry, normalizeFirewallConfig } from '@/easytier/bridge'

// Mock i18n（键名 → 简短英文文案，与渲染断言对应）
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      const translations: Record<string, string> = {
        'settings.firewall.description': 'Drop traffic for the entries below.',
        'settings.firewall.placeholder': 'IP address or port',
        'settings.firewall.add': 'Add',
        'settings.firewall.hint': 'IP or port, 1-65535.',
        'settings.firewall.invalidEntry': 'Enter a valid IPv4 address or a port (1-65535).',
        'settings.firewall.duplicate': 'Entry already exists.',
        'settings.firewall.empty': 'No entries.',
        'settings.firewall.ipBadge': 'IP',
        'settings.firewall.portBadge': 'Port',
        'settings.firewall.remove': 'Remove',
      }
      return translations[key] || key
    },
  }),
}))

// Mock bridge：记录持久化与上报调用；localStorage 用内存 Map 模拟
const store = new Map<string, string>()
const saved: Array<unknown> = []
const reported: Array<unknown> = []

vi.mock('@/easytier/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/easytier/bridge')>()
  return {
    ...actual,
    isEmbeddedInHost: () => true,
    loadFirewallConfig: () => {
      const raw = store.get('fluux_firewall_v1')
      return raw ? JSON.parse(raw) : { ips: [], ports: [] }
    },
    saveFirewallConfig: (cfg: unknown) => {
      saved.push(cfg)
      store.set('fluux_firewall_v1', JSON.stringify(cfg))
    },
    reportFirewall: (cfg: unknown) => {
      reported.push(cfg)
    },
  }
})

describe('firewall entry validation (bridge helpers)', () => {
  it('accepts a valid IPv4 as an ip entry', () => {
    expect(validateFirewallEntry('10.170.41.9')).toEqual({ kind: 'ip', value: '10.170.41.9' })
  })

  it('accepts a numeric port and strips leading zeros', () => {
    expect(validateFirewallEntry('45000')).toEqual({ kind: 'port', value: '45000' })
    expect(validateFirewallEntry('080')).toEqual({ kind: 'port', value: '80' })
  })

  it('rejects invalid ips, out-of-range ports and other text', () => {
    expect(validateFirewallEntry('999.9.9.9')).toBeNull()
    expect(validateFirewallEntry('65536')).toBeNull()
    expect(validateFirewallEntry('0')).toBeNull()
    expect(validateFirewallEntry('-1')).toBeNull()
    expect(validateFirewallEntry('bad')).toBeNull()
    expect(validateFirewallEntry('')).toBeNull()
  })

  it('normalizes config: dedupes, filters invalid, keeps categories separate', () => {
    const cfg = normalizeFirewallConfig({ ips: ['10.0.0.9', '10.0.0.9', '300.1.1.1'], ports: ['080', '45000', '99999'] })
    expect(cfg).toEqual({ ips: ['10.0.0.9'], ports: ['80', '45000'] })
  })
})

describe('FirewallSettings', () => {
  beforeEach(() => {
    store.clear()
    saved.length = 0
    reported.length = 0
    vi.clearAllMocks()
  })

  it('shows the empty state when no entries exist', () => {
    render(<FirewallSettings />)
    expect(screen.getByText('No entries.')).toBeInTheDocument()
  })

  it('adds a valid ip entry with an ip badge and persists it', () => {
    render(<FirewallSettings />)
    const input = screen.getByPlaceholderText('IP address or port')
    fireEvent.change(input, { target: { value: '10.170.41.9' } })
    fireEvent.click(screen.getByText('Add'))

    expect(screen.getByText('10.170.41.9')).toBeInTheDocument()
    expect(screen.getByText('IP')).toBeInTheDocument()
    expect(saved).toHaveLength(1)
    expect(reported).toHaveLength(1)
  })

  it('adds a valid port entry with a port badge', () => {
    render(<FirewallSettings />)
    const input = screen.getByPlaceholderText('IP address or port')
    fireEvent.change(input, { target: { value: '45000' } })
    fireEvent.click(screen.getByText('Add'))

    expect(screen.getByText('45000')).toBeInTheDocument()
    expect(screen.getByText('Port')).toBeInTheDocument()
  })

  it('shows an error for invalid input and does not persist it', () => {
    render(<FirewallSettings />)
    const input = screen.getByPlaceholderText('IP address or port')
    fireEvent.change(input, { target: { value: '999.9.9.9' } })
    fireEvent.click(screen.getByText('Add'))

    expect(screen.getByText('Enter a valid IPv4 address or a port (1-65535).')).toBeInTheDocument()
    expect(screen.getByText('No entries.')).toBeInTheDocument()
    expect(saved).toHaveLength(0)
    expect(reported).toHaveLength(0)
  })

  it('shows an error for duplicate entries', () => {
    render(<FirewallSettings />)
    const input = screen.getByPlaceholderText('IP address or port')
    fireEvent.change(input, { target: { value: '10.0.0.9' } })
    fireEvent.click(screen.getByText('Add'))
    fireEvent.change(input, { target: { value: '10.0.0.9' } })
    fireEvent.click(screen.getByText('Add'))

    expect(screen.getByText('Entry already exists.')).toBeInTheDocument()
    expect(screen.getAllByText('10.0.0.9')).toHaveLength(1)
  })

  it('removes an entry and reports the updated config', () => {
    store.set('fluux_firewall_v1', JSON.stringify({ ips: ['10.0.0.9'], ports: [] }))
    render(<FirewallSettings />)
    expect(screen.getByText('10.0.0.9')).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('Remove'))
    expect(screen.getByText('No entries.')).toBeInTheDocument()
    expect(reported).toHaveLength(1)
    expect(reported[0]).toEqual({ ips: [], ports: [] })
  })

  it('adds on Enter key press', () => {
    render(<FirewallSettings />)
    const input = screen.getByPlaceholderText('IP address or port')
    fireEvent.change(input, { target: { value: '45000' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(screen.getByText('45000')).toBeInTheDocument()
    expect(reported).toHaveLength(1)
  })
})
