/**
 * Chat is hidden unless this is switched on at build time (VITE_CHAT_ENABLED=true).
 * Production does not set it yet, so merging this code changes nothing for staff
 * until the launch. The per-person pilot switch comes with the launch work.
 */
export const CHAT_ENABLED = import.meta.env.VITE_CHAT_ENABLED === 'true'
