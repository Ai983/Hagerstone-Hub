import { openDB, type IDBPDatabase } from 'idb'
import type { OutboxItem } from '../types'

/**
 * Messages typed on this device that the server has not confirmed yet.
 * Kept in the browser's own database so they survive a refresh, a closed tab
 * or a dead network, and are sent as soon as the connection is back.
 *
 * One database per signed-in person, so a shared computer never sends one
 * person's queued messages under another person's login.
 */
let dbPromise: Promise<IDBPDatabase> | null = null
let dbOwner: string | null = null
/** Used when the browser refuses IndexedDB (private windows on some phones). */
const memory = new Map<string, OutboxItem>()
let useMemory = false

function db(owner: string): Promise<IDBPDatabase> {
  if (!dbPromise || dbOwner !== owner) {
    dbOwner = owner
    dbPromise = openDB(`hs-chat-${owner}`, 1, {
      upgrade(d) {
        if (!d.objectStoreNames.contains('outbox')) d.createObjectStore('outbox', { keyPath: 'id' })
      },
    })
  }
  return dbPromise
}

export const outbox = {
  async all(owner: string): Promise<OutboxItem[]> {
    let items: OutboxItem[]
    if (useMemory) {
      items = [...memory.values()]
    } else {
      try {
        items = (await (await db(owner)).getAll('outbox')) as OutboxItem[]
      } catch {
        useMemory = true
        items = [...memory.values()]
      }
    }
    return items.sort((a, b) => a.created_at.localeCompare(b.created_at))
  },

  async put(owner: string, item: OutboxItem): Promise<void> {
    memory.set(item.id, item)
    if (useMemory) return
    try {
      await (await db(owner)).put('outbox', item)
    } catch {
      useMemory = true
    }
  },

  async remove(owner: string, id: string): Promise<void> {
    memory.delete(id)
    if (useMemory) return
    try {
      await (await db(owner)).delete('outbox', id)
    } catch {
      useMemory = true
    }
  },

  /** Forget the open database handle (on sign-out). Queued messages stay stored for that person. */
  reset(): void {
    dbPromise = null
    dbOwner = null
    memory.clear()
    useMemory = false
  },
}
