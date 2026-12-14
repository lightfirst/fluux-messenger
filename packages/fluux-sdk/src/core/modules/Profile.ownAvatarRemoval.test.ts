// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { xml, type Element } from '@xmpp/client'
import { IDBFactory } from 'fake-indexeddb'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { XMPPClient, getInternalSurfaceForTesting } from '../XMPPClient'
import { NS_AVATAR_DATA, NS_AVATAR_METADATA, NS_PUBSUB } from '../namespaces'
import { connectionStore } from '../../stores/connectionStore'
import { _resetDBForTesting, getAvatarHash, revokeAllBlobUrls } from '../../utils/avatarCache'

const OWN = 'alex@example.com'
const photo = readFileSync(new URL('../../../../../apps/fluux/public/demo/avatar-self.webp', import.meta.url))
const hash = createHash('sha1').update(photo).digest('hex')
const avatarItem = (node: string, payload: Element) => xml('iq', { type: 'result' },
  xml('pubsub', { xmlns: NS_PUBSUB }, xml('items', { node }, xml('item', { id: hash }, payload))))
const currentMetadata = () => avatarItem(NS_AVATAR_METADATA,
  xml('metadata', { xmlns: NS_AVATAR_METADATA }, xml('info', { id: hash, type: 'image/webp', bytes: String(photo.length) })))

class ConnectedClient extends XMPPClient {
  constructor() {
    super({ debug: false })
    this.currentJid = `${OWN}/desktop`
  }
}

// Reported behavior: removal from another device must clear the account picture without reloading.
describe('live own avatar removal', () => {
  let client: XMPPClient

  beforeEach(async () => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    _resetDBForTesting()
    client = new ConnectedClient()
    vi.spyOn(client, 'sendIQ').mockImplementation(async stanza => {
      const node = stanza.getChild('pubsub', NS_PUBSUB)?.getChild('items')?.attrs.node
      if (node === NS_AVATAR_METADATA) return currentMetadata()
      if (node === NS_AVATAR_DATA) return avatarItem(NS_AVATAR_DATA,
        xml('data', { xmlns: NS_AVATAR_DATA }, photo.toString('base64')))
      throw new Error(`Unexpected IQ: ${stanza}`)
    })
    await client.profile.fetchOwnAvatar()
    expect(connectionStore.getState().ownAvatarHash).toBe(hash)
    expect(await getAvatarHash(OWN)).toBe(hash)
  })

  afterEach(() => {
    client.destroy()
    connectionStore.getState().reset()
    revokeAllBlobUrls()
    _resetDBForTesting()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function receiveItem(from: string, ...payload: Element[]) {
    getInternalSurfaceForTesting(client).pubsub.handle(xml('message', { from, type: 'headline' },
      xml('event', { xmlns: `${NS_PUBSUB}#event` }, xml('items', { node: NS_AVATAR_METADATA },
        xml('item', { id: 'current' }, ...payload)))))
  }

  it('clears the account picture and its cached hash without restoring it from an older read', async () => {
    const reply = Promise.withResolvers<Element>()
    vi.mocked(client.sendIQ).mockReturnValueOnce(reply.promise)
    const olderRead = client.profile.fetchOwnAvatar()
    try {
      receiveItem(OWN, xml('metadata', { xmlns: NS_AVATAR_METADATA }))
      expect(connectionStore.getState()).toMatchObject({ ownAvatar: null, ownAvatarHash: null })
      await expect.poll(() => getAvatarHash(OWN)).toBeNull()
    } finally {
      reply.resolve(currentMetadata())
      await olderRead
    }
    expect(connectionStore.getState()).toMatchObject({ ownAvatar: null, ownAvatarHash: null })
    expect(await getAvatarHash(OWN)).toBeNull()
  })

  it('retains the picture when an own notice omits its metadata', async () => {
    const ownAvatar = connectionStore.getState().ownAvatar
    receiveItem(OWN)
    expect(connectionStore.getState()).toMatchObject({ ownAvatar, ownAvatarHash: hash })
    expect(await getAvatarHash(OWN)).toBe(hash)
  })
})
