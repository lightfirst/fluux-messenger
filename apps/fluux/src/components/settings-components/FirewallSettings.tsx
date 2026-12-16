import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Plus, X, Globe, Hash, ShieldBan } from 'lucide-react'
import { TextInput } from '../ui/TextInput'
import { SettingsSection } from '@/components/ui/SettingsSection'
import {
  isEmbeddedInHost,
  loadFirewallConfig,
  normalizeFirewallConfig,
  reportFirewall,
  saveFirewallConfig,
  validateFirewallEntry,
  type EtFirewallConfig,
} from '@/easytier/bridge'

/**
 * 「防火墙」设置面板（需求八-v11）。
 *
 * 手动维护需要丢弃的 IP / 端口条目：
 * - 输入自动识别类型：合法 IPv4 → IP 条目；1-65535 数字 → 端口条目；其余报错；
 * - 条目带类型徽标，可单个移除；
 * - 持久化在 localStorage（fluux_firewall_v1），重启应用自动恢复；
 * - 运行在 EasyTier 宿主内时，增删立即上报宿主并热更 ACL（实例不停）。
 */
export function FirewallSettings() {
  const { t } = useTranslation()
  const [config, setConfig] = useState<EtFirewallConfig>(() => normalizeFirewallConfig(loadFirewallConfig()))
  const [entry, setEntry] = useState('')
  const [error, setError] = useState<string | null>(null)

  /** 持久化 + 上报宿主（非嵌入式运行时上报为 no-op） */
  const applyConfig = (next: EtFirewallConfig): void => {
    const normalized = normalizeFirewallConfig(next)
    setConfig(normalized)
    saveFirewallConfig(normalized)
    if (isEmbeddedInHost()) reportFirewall(normalized)
  }

  const handleAdd = (): void => {
    const parsed = validateFirewallEntry(entry)
    if (!parsed) {
      setError(t('settings.firewall.invalidEntry'))
      return
    }
    const list = parsed.kind === 'ip' ? config.ips : config.ports
    if (list.includes(parsed.value)) {
      setError(t('settings.firewall.duplicate'))
      return
    }
    applyConfig(parsed.kind === 'ip'
      ? { ips: [...config.ips, parsed.value], ports: config.ports }
      : { ips: config.ips, ports: [...config.ports, parsed.value] })
    setEntry('')
    setError(null)
  }

  const handleRemove = (kind: 'ip' | 'port', value: string): void => {
    applyConfig(kind === 'ip'
      ? { ips: config.ips.filter((ip) => ip !== value), ports: config.ports }
      : { ips: config.ips, ports: config.ports.filter((port) => port !== value) })
  }

  const entries: Array<{ kind: 'ip' | 'port', value: string }> = [
    ...config.ips.map((value) => ({ kind: 'ip' as const, value })),
    ...config.ports.map((value) => ({ kind: 'port' as const, value })),
  ]

  return (
    <section className="w-full max-w-md" data-testid="firewall-settings">
      <SettingsSection description={t('settings.firewall.description')}>
        {/* 添加条目 */}
        <div className="mb-4 p-3 rounded-lg border border-fluux-border bg-fluux-bg">
          <div className="flex items-center gap-2">
            <TextInput
              type="text"
              value={entry}
              onChange={(e) => { setEntry(e.target.value); setError(null) }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  handleAdd()
                }
              }}
              placeholder={t('settings.firewall.placeholder')}
              aria-label={t('settings.firewall.placeholder')}
              className="flex-1 px-3 py-2 rounded-lg border-2 border-fluux-hover bg-fluux-bg
                         text-fluux-text placeholder:text-fluux-muted
                         focus:border-fluux-brand focus:outline-none transition-colors"
            />
            <button
              type="button"
              onClick={handleAdd}
              disabled={!entry.trim()}
              className="flex items-center gap-1.5 px-3 py-2 text-sm text-white
                         bg-fluux-red hover:bg-fluux-red/90 rounded-lg transition-colors
                         disabled:opacity-50"
            >
              <Plus className="size-4" />
              {t('settings.firewall.add')}
            </button>
          </div>
          {error && <p className="text-sm text-fluux-error mt-2">{error}</p>}
          <p className="text-xs text-fluux-muted mt-2">{t('settings.firewall.hint')}</p>
        </div>

        {/* 条目列表 */}
        {entries.length === 0 ? (
          <div className="text-center py-8">
            <ShieldBan className="size-12 text-fluux-muted mx-auto mb-3 opacity-50" />
            <p className="text-fluux-muted">{t('settings.firewall.empty')}</p>
          </div>
        ) : (
          <div className="space-y-2" data-testid="firewall-entries">
            {entries.map(({ kind, value }) => (
              <div
                key={`${kind}-${value}`}
                className="flex items-center gap-3 p-3 rounded-lg border border-fluux-border bg-fluux-bg hover:bg-fluux-hover transition-colors"
              >
                {kind === 'ip'
                  ? <Globe className="size-4 shrink-0 text-fluux-muted" />
                  : <Hash className="size-4 shrink-0 text-fluux-muted" />}
                <span className="flex-1 min-w-0 font-medium text-fluux-text truncate">{value}</span>
                <span
                  className={`px-2 py-0.5 text-xs rounded-full border ${
                    kind === 'ip'
                      ? 'text-fluux-brand border-fluux-brand/40'
                      : 'text-fluux-muted border-fluux-hover'
                  }`}
                >
                  {t(kind === 'ip' ? 'settings.firewall.ipBadge' : 'settings.firewall.portBadge')}
                </span>
                <button
                  type="button"
                  onClick={() => handleRemove(kind, value)}
                  aria-label={t('settings.firewall.remove')}
                  className="p-1.5 text-fluux-muted hover:text-fluux-text rounded-lg
                             hover:bg-fluux-muted/30 transition-colors"
                >
                  <X className="size-4" />
                </button>
              </div>
            ))}
          </div>
        )}
      </SettingsSection>
    </section>
  )
}
