import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { xml } from '@xmpp/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createStoreBindings } from '../bindings/storeBindings'
import { adminStore } from '../stores/adminStore'
import { blockingStore } from '../stores/blockingStore'
import { chatStore } from '../stores/chatStore'
import { connectionStore } from '../stores/connectionStore'
import { consoleStore } from '../stores/consoleStore'
import { eventsStore } from '../stores/eventsStore'
import { ignoreStore } from '../stores/ignoreStore'
import { roomStore } from '../stores/roomStore'
import { rosterStore } from '../stores/rosterStore'
import { deserializeReadPointer, makeReadPointer, serializeReadPointer } from '../stores/shared/readPointer'
import * as cache from '../utils/messageCache'
import { _resetStorageScopeForTesting, setStorageScopeJid } from '../utils/storageScope'
import { createDefaultStoreBindings } from './defaultStoreBindings'
import type { ModuleDependencies } from './modules/BaseModule'
import { Chat } from './modules/Chat'
import { MAM } from './modules/MAM'
import { createPresenceReader } from './presenceReader'
import { createMockClient } from './sideEffects.testHelpers'
import { createMockRoom } from './test-utils'

const ROOM = 'discussion@conference.localhost'
// The first three stanzas of one tied millisecond in the ejabberd 24.12 lab replay.
const replay = () => [
  ['post-9', 'Discussion post 9', '2026-12-14T13:57:19.416013Z'],
  ['post-10', 'Discussion post 10', '2026-12-14T13:57:19.416089Z'],
  ['post-11', 'Discussion post 11', '2026-12-14T13:57:19.416143Z'],
].map(([id, body, stamp]) => xml('message', { from: `${ROOM}/Bob`, type: 'groupchat', id },
  xml('body', {}, body), xml('delay', { xmlns: 'urn:xmpp:delay', from: ROOM, stamp })))
const openRoom = () => roomStore.getState().addRoom({ ...createMockRoom(ROOM, { joined: true, nickname: 'Alice' }), supportsMAM: false })
let chat: Chat
let unbind: () => void

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory()
  cache._resetDBForTesting()
  setStorageScopeJid('alice@localhost')
  openRoom()
  const client = createMockClient()
  unbind = createStoreBindings(client, () => ({
    admin: adminStore.getState(), blocking: blockingStore.getState(), chat: chatStore.getState(),
    connection: connectionStore.getState(), console: consoleStore.getState(), events: eventsStore.getState(),
    ignore: ignoreStore.getState(), room: roomStore.getState(), roster: rosterStore.getState(),
  }))
  const deps: ModuleDependencies = {
    stores: createDefaultStoreBindings(), presence: createPresenceReader(), getXmpp: () => null,
    getCurrentJid: () => 'alice@localhost/desktop', emit: client._emit, emitSDK: client._emitSDK,
    sendStanza: async () => { throw new Error('Unexpected stanza send') },
    sendIQ: async () => { throw new Error('Unexpected IQ send') },
  }
  chat = new Chat(deps, new MAM(deps))
})

afterEach(() => {
  unbind()
  roomStore.getState().reset()
  _resetStorageScopeForTesting()
  cache._resetDBForTesting()
})

// FLM-1117: discussion history is shown in posting order even when JS dates tie.
it('shows a rapid history replay in posting order before and after a cache reload', async () => {
  for (const stanza of replay()) chat.handle(stanza)
  await roomStore.getState().waitForMessageArrivals(ROOM)
  const ids = ['post-9', 'post-10', 'post-11']
  expect(roomStore.getState().messages.get(ROOM)?.map(message => message.id)).toEqual(ids)
  expect(roomStore.getState().rooms.get(ROOM)?.unreadCount).toBe(0)

  await vi.waitFor(async () => expect(await cache.getMessageCount('room', ROOM)).toBe(3))
  expect((await cache.getMessages('room', ROOM, { latest: true, limit: 2 })).map(message => message.id))
    .toEqual(['post-10', 'post-11'])
  roomStore.getState().reset()
  openRoom()
  await roomStore.getState().loadMessagesFromCache(ROOM)
  expect(roomStore.getState().messages.get(ROOM)?.map(message => message.id)).toEqual(ids)
})

// FLM-1117: ordering the displayed burst must also keep a saved read boundary at the same post.
it('counts only the posts after the saved position inside a same-millisecond replay', async () => {
  for (const stanza of replay()) chat.handle(stanza)
  await roomStore.getState().waitForMessageArrivals(ROOM)
  await vi.waitFor(async () => expect(await cache.getMessageCount('room', ROOM)).toBe(3))
  const first = roomStore.getState().getMessage(ROOM, 'post-9')!
  const order = deserializeReadPointer(JSON.parse(JSON.stringify(serializeReadPointer(makeReadPointer(first, 'room')))))!.order
  const countAfter = () => cache.countUnreadInArchive('room', ROOM, { pointer: order, floor: first.timestamp })
  expect(await countAfter()).toEqual({ unread: 2 })

  roomStore.getState().reset()
  openRoom()
  chat.handle(replay()[0])
  await roomStore.getState().waitForMessageArrivals(ROOM)
  expect(await countAfter()).toEqual({ unread: 2 })
})
