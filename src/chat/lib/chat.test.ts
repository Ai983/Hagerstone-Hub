import { describe, expect, it } from 'vitest'
import { toChatError } from './api'
import { extractMentions, mentionQueryAt, splitBody, tickState } from './format'
import { applyGapFill, applyIncoming, mergeMessages, type MessageList } from './messages'
import type { Conversation, Message } from '../types'

function msg(id: string, seq: number | null, extra: Partial<Message> = {}): Message {
  return {
    id, conversation_id: 'c1', seq, sender_id: 'me', bot: null, kind: 'text', body: id, reply_to: null,
    forwarded: false, mention_all: false, mentions: [], attachments: [], reactions: [], meta: {},
    created_at: `2026-12-23T10:00:${String(seq ?? 59).padStart(2, '0')}Z`, edited_at: null,
    edited_by_admin: false, deleted: false, deleted_by_admin: false, ...extra,
  }
}
function list(items: Message[], topSeq: number): MessageList {
  return { items, topSeq, hasOlder: false, loadingOlder: false, loaded: true }
}
const conv = (over: Partial<Conversation>) =>
  ({ member_count: 2, others_read_seq: 0, others_delivered_seq: 0, ...over }) as Conversation

describe('ticks', () => {
  it('shows a clock until the server has the message', () => {
    expect(tickState(msg('a', null, { local: 'sending' }), conv({}))).toBe('sending')
  })
  it('shows failed when the server refused it', () => {
    expect(tickState(msg('a', null, { local: 'failed' }), conv({}))).toBe('failed')
  })
  it('one tick, two grey, two blue follow the watermarks', () => {
    expect(tickState(msg('a', 5), conv({ others_delivered_seq: 4, others_read_seq: 4 }))).toBe('sent')
    expect(tickState(msg('a', 5), conv({ others_delivered_seq: 5, others_read_seq: 4 }))).toBe('delivered')
    expect(tickState(msg('a', 5), conv({ others_delivered_seq: 9, others_read_seq: 5 }))).toBe('read')
  })
  it('a chat with only yourself is read at once', () => {
    expect(tickState(msg('a', 1), conv({ member_count: 1 }))).toBe('read')
  })
})

describe('message list', () => {
  it('keeps saved messages in seq order and unsent ones last', () => {
    const out = mergeMessages([msg('p', null, { local: 'sending' }), msg('b', 2)], [msg('a', 1), msg('c', 3)])
    expect(out.map((m) => m.id)).toEqual(['a', 'b', 'c', 'p'])
  })
  it('a confirmed send replaces the unsent copy instead of duplicating it', () => {
    const start = list([msg('a', 1), msg('p', null, { local: 'sending' })], 1)
    const res = applyIncoming(start, msg('p', 2))
    expect(res.gap).toBe(false)
    expect(res.list.items.map((m) => [m.id, m.seq, m.local])).toEqual([['a', 1, undefined], ['p', 2, undefined]])
    expect(res.list.topSeq).toBe(2)
  })
  it('the same message arriving twice is shown once', () => {
    const once = applyIncoming(list([msg('a', 1)], 1), msg('b', 2)).list
    const twice = applyIncoming(once, msg('b', 2)).list
    expect(twice.items.map((m) => m.id)).toEqual(['a', 'b'])
  })
  it('a jump in seq is reported as a gap and nothing is shown out of order', () => {
    const start = list([msg('a', 1)], 1)
    const res = applyIncoming(start, msg('d', 4))
    expect(res.gap).toBe(true)
    expect(res.list).toBe(start)
  })
  it('filling the gap brings in what was missed, in order', () => {
    const filled = applyGapFill(list([msg('a', 1)], 1), [msg('b', 2), msg('c', 3), msg('d', 4)], 0)
    expect(filled.items.map((m) => m.seq)).toEqual([1, 2, 3, 4])
    expect(filled.topSeq).toBe(4)
  })
  it('an edit of a message hidden for this person does not make it reappear', () => {
    const start = list([msg('a', 1), msg('c', 3)], 3) // seq 2 was "deleted for me"
    const res = applyIncoming(start, msg('b', 2, { body: 'edited' }))
    expect(res.list.items.map((m) => m.id)).toEqual(['a', 'c'])
  })
  it('ignores live messages for a chat that is not loaded on this device', () => {
    const closed: MessageList = { items: [], topSeq: 0, hasOlder: false, loadingOlder: false, loaded: false }
    expect(applyIncoming(closed, msg('a', 7))).toEqual({ list: closed, gap: false })
  })
})

describe('mentions', () => {
  it('finds the word being typed after @', () => {
    expect(mentionQueryAt('hello @Rav', 10)).toEqual({ query: 'Rav', start: 6 })
    expect(mentionQueryAt('@', 1)).toEqual({ query: '', start: 0 })
  })
  it('does not treat an email address as a mention', () => {
    expect(mentionQueryAt('mail ai@hager', 13)).toBeNull()
  })
  it('only counts people still named in the final text', () => {
    const picked = [{ id: '1', name: 'Ravi Kumar' }, { id: '2', name: 'Meena' }]
    expect(extractMentions('@Ravi Kumar please check', picked)).toEqual({ ids: ['1'], all: false })
    expect(extractMentions('@all site visit at 4', picked)).toEqual({ ids: [], all: true })
  })
  it('highlights mentions and links, leaves the rest as text', () => {
    const parts = splitBody('@Ravi Kumar see https://hub.hagerstone.com/chat.', ['Ravi Kumar'], false)
    expect(parts).toEqual([
      { text: '@Ravi Kumar', kind: 'mention' },
      { text: ' see ', kind: 'text' },
      { text: 'https://hub.hagerstone.com/chat', kind: 'link' },
      { text: '.', kind: 'text' },
    ])
  })
})

describe('errors', () => {
  it('a server refusal is permanent and keeps its message', () => {
    const e = toChatError({ code: '42501', message: 'chat: you are not in this chat' })
    expect(e.permanent).toBe(true)
    expect(e.message).toBe('You are not in this chat')
  })
  it('a network failure is retried, never shown as refused', () => {
    expect(toChatError({ message: 'TypeError: Failed to fetch' }).permanent).toBe(false)
    expect(toChatError({ code: '', message: 'Bad Gateway' }).permanent).toBe(false)
    expect(toChatError({ code: '57014', message: 'canceling statement due to statement timeout' }).permanent).toBe(false)
  })
})
