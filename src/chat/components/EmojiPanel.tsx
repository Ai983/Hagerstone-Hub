import { useState } from 'react'
import { t } from '../i18n'

/**
 * A small emoji picker, built in (no download, works offline). Used in the message
 * box on a computer, where there is no emoji keyboard, and for "more reactions".
 * The emojis a person uses most recently are remembered on the device.
 */
const GROUPS: { key: string; icon: string; name: string; items: string }[] = [
  {
    key: 'smileys',
    icon: '😀',
    name: 'Smileys',
    items: '😀 😃 😄 😁 😆 😅 😂 🤣 🙂 🙃 😉 😊 😇 🥰 😍 😘 😋 😛 😜 🤪 🤗 🤭 🤫 🤔 🤐 😐 😑 😶 😏 😒 🙄 😬 😌 😔 😪 😴 😷 🤒 🤕 🤢 🥵 🥶 🥴 😵 🤯 🤠 🥳 😎 🤓 🧐 😕 😟 🙁 😮 😯 😲 😳 🥺 😦 😧 😨 😰 😥 😢 😭 😱 😖 😣 😞 😓 😩 😫 🥱 😤 😡 😠 🤬 😈 💀 💩 🤡 👻',
  },
  {
    key: 'hands',
    icon: '👍',
    name: 'Hands and people',
    items: '👍 👎 👌 ✌️ 🤞 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ ✋ 🤚 🖐️ 👋 🤝 🙏 👏 🙌 👐 🤲 💪 ✍️ 🤳 👀 👂 🧠 🫡 🙋 🙆 🙅 🤷 🤦 🙇 💁 🧑‍💻 👷 👨‍🔧 👩‍🔧 🧑‍🏭 👨‍💼 👩‍💼 🕵️ 🚶 🏃 👨‍👩‍👧 👥 👤',
  },
  {
    key: 'hearts',
    icon: '❤️',
    name: 'Hearts and signs',
    items: '❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❣️ 💕 💯 ✅ ☑️ ✔️ ❌ ❎ ⭕ ❗ ❓ ⚠️ 🚫 ⛔ 🔴 🟠 🟡 🟢 🔵 ⚫ ⚪ 🔺 🔻 ➕ ➖ ➗ ✖️ ➡️ ⬅️ ⬆️ ⬇️ 🔄 🔁 🆗 🆕 🆘 💤 💢 💥 💫 ⭐ 🌟 ✨ 🔥 🎉 🎊',
  },
  {
    key: 'work',
    icon: '🏗️',
    name: 'Work and site',
    items: '🏗️ 🏢 🏭 🏠 🧱 🪵 🔨 🪚 🔧 🪛 🔩 ⚙️ 🛠️ ⛏️ 🪜 🧰 📐 📏 🚧 🦺 ⛑️ 🚜 🚚 🚛 🚗 🏍️ ✈️ 🚆 ⛽ 💡 🔌 🔋 🚿 🚰 🪟 🚪 🪑 🛋️ 🧹 🧯 📦 📋 📝 📄 📑 📊 📈 📉 📅 🗓️ ⏰ ⏳ 📌 📎 🖇️ ✂️ 🗂️ 📁 💼 🖥️ 💻 📱 ☎️ 📞 📷 🎥 🖨️ 💰 💵 💳 🧾 🔑 🔒 🔓',
  },
  {
    key: 'food',
    icon: '☕',
    name: 'Food and weather',
    items: '☕ 🍵 🥤 💧 🍽️ 🍛 🍚 🍲 🥗 🍕 🍔 🍟 🥪 🍪 🍰 🎂 🍫 🍬 🍎 🍌 🥭 🍇 🍉 ☀️ 🌤️ ⛅ 🌧️ ⛈️ 🌩️ 🌪️ 🌫️ 🌈 ❄️ 🌙 🌍 🌳 🌴 🌱 🌹 🌻 🪔 🎁 🏆 🥇 🎯 🏏 ⚽',
  },
]
const RECENT_KEY = 'hs.chat.emoji'
const RECENT_MAX = 24

function readRecent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]') as unknown
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, RECENT_MAX) : []
  } catch {
    return []
  }
}

export function EmojiPanel({ onPick, height = 240 }: { onPick: (emoji: string) => void; height?: number }) {
  const [recent, setRecent] = useState(readRecent)
  const [tab, setTab] = useState(() => (recent.length ? 'recent' : GROUPS[0].key))

  const pick = (emoji: string) => {
    const next = [emoji, ...recent.filter((x) => x !== emoji)].slice(0, RECENT_MAX)
    setRecent(next)
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)) } catch { /* private mode */ }
    onPick(emoji)
  }

  const items = tab === 'recent' ? recent : GROUPS.find((g) => g.key === tab)?.items.split(' ') ?? []
  return (
    <div className="rounded-xl bg-white border border-[#e9edef] overflow-hidden flex flex-col" style={{ height }} data-testid="emoji-panel">
      <div className="flex shrink-0 border-b border-[#f0f2f5]" role="tablist" aria-label={t('Emoji groups')}>
        {[...(recent.length ? [{ key: 'recent', icon: '🕘', name: 'Recently used' }] : []), ...GROUPS].map((g) => (
          <button
            key={g.key}
            type="button"
            role="tab"
            aria-selected={tab === g.key}
            aria-label={t(g.name)}
            title={t(g.name)}
            // keep the typing position in the message box
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setTab(g.key)}
            className={`flex-1 h-10 text-xl border-b-2 ${tab === g.key ? 'border-[#00a884] bg-[#f5f6f6]' : 'border-transparent'}`}
          >
            {g.icon}
          </button>
        ))}
      </div>
      <div className="flex-1 overflow-y-auto p-1.5 grid grid-cols-[repeat(auto-fill,minmax(40px,1fr))] content-start">
        {items.map((e) => (
          <button
            key={e}
            type="button"
            aria-label={t('Emoji {emoji}', { emoji: e })}
            onMouseDown={(ev) => ev.preventDefault()}
            onClick={() => pick(e)}
            className="h-10 rounded-lg text-2xl leading-none flex items-center justify-center hover:bg-[#f0f2f5]"
          >
            {e}
          </button>
        ))}
      </div>
    </div>
  )
}
