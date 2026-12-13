import { getBareJid } from '@fluux/sdk'
import { canonicalAccount, readStoredConnectionMinimum } from './connectionMinimum'

export const LAST_LOGIN_JID = 'xmpp-last-jid'
const legacyPrefix = 'fluux:tls-legacy-account:'
const legacyLocalScopes = ['xmpp-chat-storage:', 'fluux-room-drafts:', 'fluux:fast-token:']
const legacySessionScope = 'xmpp-session:'

function accountOrNull(jid: string | null): string | null {
  try { return jid ? canonicalAccount(jid) : null } catch { return null }
}

function legacyKey(account: string): string {
  return legacyPrefix + encodeURIComponent(account)
}

function hasAccountScope(keys: string[], prefixes: string[], account: string): boolean {
  return keys.some(key => {
    const prefix = prefixes.find(prefix => key.startsWith(prefix))
    return prefix !== undefined && accountOrNull(key.slice(prefix.length)) === account
  })
}

/** A null result is an unrecognized account, not the legacy No minimum or a saved zero. */
export function loginMinimum(jid: string): number | null {
  const account = accountOrNull(jid)
  if (!account) return 0
  try {
    const saved = readStoredConnectionMinimum(jid)
    if (saved !== null) return saved
    const entered = getBareJid(jid.trim())
    const known = account === accountOrNull(localStorage.getItem(LAST_LOGIN_JID))
      || localStorage.getItem(legacyKey(account)) !== null
      // Native-backed entries aren't enumerable on iPhone, and key(index) rebuilds the key list.
      || legacyLocalScopes.some(prefix => localStorage.getItem(prefix + account) !== null || localStorage.getItem(prefix + entered) !== null)
      || hasAccountScope(Object.keys(localStorage), legacyLocalScopes, account)
      || hasAccountScope(Object.keys(sessionStorage), [legacySessionScope], account)
    return known ? 0 : null
  } catch { return -1 }
}

/** Keep the old login prefill's account recognizable when another account replaces it. */
export function retainPreviousLoginMinimum(nextJid: string): void {
  const previous = accountOrNull(localStorage.getItem(LAST_LOGIN_JID))
  if (previous && previous !== accountOrNull(nextJid) && loginMinimum(previous) === 0
    && readStoredConnectionMinimum(previous) === null) {
    localStorage.setItem(legacyKey(previous), '')
  }
}
