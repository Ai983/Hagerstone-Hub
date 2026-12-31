// The one door every Hagerstone Chat AI job goes through.
//
// Today the door leads to Claude (text) and to a speech-to-text service (voice
// notes). When the company runs its own model, only this file changes: the jobs
// that call ask() and hear() stay as they are.
//
// Keys come from the functions environment (ANTHROPIC_API_KEY, OPENAI_API_KEY).
// They are never logged and never sent to the browser.

import Anthropic from 'npm:@anthropic-ai/sdk@1.25.0'
import { jsonSchemaOutputFormat } from 'npm:@anthropic-ai/sdk@1.25.0/helpers/json-schema'

// US dollars per million tokens: [input, output, cache read, cache write].
const PRICES: Record<string, [number, number, number, number]> = {
  'claude-opus-5-6': [4, 20, 0.2, 5],
  'claude-sonnet-5-6': [2, 10, 0.1, 2.5],
  'claude-haiku-5-5': [0.1, 0.5, 0.01, 0.125],
}
// Speech to text, US dollars per minute of sound (rounded up a little).
const STT_PER_MINUTE = 0.006

export type Meter = {
  model: string
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  cost_usd: number
  steps: number
}

export function newMeter(model: string): Meter {
  return { model, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0, steps: 0 }
}

type Usage = {
  input_tokens?: number | null
  output_tokens?: number | null
  cache_read_input_tokens?: number | null
  cache_creation_input_tokens?: number | null
}

export function addUsage(meter: Meter, model: string, u: Usage | null | undefined) {
  const p = PRICES[model] ?? PRICES['claude-opus-5-6']
  const inp = u?.input_tokens ?? 0
  const out = u?.output_tokens ?? 0
  const read = u?.cache_read_input_tokens ?? 0
  const write = u?.cache_creation_input_tokens ?? 0
  meter.input_tokens += inp
  meter.output_tokens += out
  meter.cache_read_tokens += read
  meter.cache_write_tokens += write
  meter.cost_usd += (inp * p[0] + out * p[1] + read * p[2] + write * p[3]) / 1_000_000
  meter.steps += 1
}

let client: Anthropic | null = null
export function claude(): Anthropic {
  if (!client) client = new Anthropic({ timeout: 150_000, maxRetries: 2 }) // reads ANTHROPIC_API_KEY
  return client
}

export type AskInput = {
  model: string
  effort: 'low' | 'medium' | 'high' | 'xhigh'
  system: string
  messages: Anthropic.Beta.BetaMessageParam[]
  tools?: Anthropic.Beta.BetaToolUnion[]
  maxTokens?: number
}

/** One call to the model. The caller owns the loop and must check stop_reason. */
export async function ask(meter: Meter, input: AskInput): Promise<Anthropic.Beta.BetaMessage> {
  // If the model declines a question for safety reasons, the service may answer
  // with its fallback model inside the same call. The small model has no fallback.
  const fallback = !input.model.includes('haiku')
  const res = await claude().beta.messages.create({
    model: input.model,
    max_tokens: input.maxTokens ?? 16000,
    // The long, unchanging briefing is cached: later calls pay about a twentieth for it.
    system: [{ type: 'text', text: input.system, cache_control: { type: 'ephemeral' } }],
    // And so is the conversation so far: each further step of the same question re-reads
    // the earlier steps from the cache instead of paying for them in full again.
    cache_control: { type: 'ephemeral' },
    messages: input.messages,
    ...(input.tools?.length ? { tools: input.tools } : {}),
    output_config: { effort: input.effort },
    ...(fallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
  })
  addUsage(meter, input.model, res.usage)
  return res
}

export function textOf(res: Anthropic.Beta.BetaMessage): string {
  return res.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim()
}

/**
 * One call that must come back as JSON of a given shape (no tools, no loop).
 * Used by the small jobs: reading a group chat, writing a summary.
 */
export async function askJson<T>(
  meter: Meter,
  input: { model: string; effort: 'low' | 'medium' | 'high'; system: string; user: string; schema: Record<string, unknown>; maxTokens?: number },
): Promise<T> {
  const res = await claude().messages.parse({
    model: input.model,
    max_tokens: input.maxTokens ?? 8000,
    system: [{ type: 'text', text: input.system, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: input.user }],
    output_config: {
      effort: input.effort,
      // deno-lint-ignore no-explicit-any
      format: jsonSchemaOutputFormat(input.schema as any),
    },
  })
  addUsage(meter, input.model, res.usage)
  // A refusal, a cut-off answer or a shape the service could not keep: nothing usable.
  if (res.stop_reason !== 'end_turn' || res.parsed_output == null) {
    throw new Error('the AI gave no usable result (' + res.stop_reason + ')')
  }
  return res.parsed_output as T
}

/** A reason a person can read, for a failed call. Never includes a key or a request body. */
export function plainError(e: unknown): string {
  if (e instanceof Anthropic.APIError) {
    if (e.status === 429) return 'the AI service is busy (rate limit)'
    if (e.status === 401 || e.status === 403) return 'the AI key was refused'
    if (e.status && e.status >= 500) return 'the AI service had a problem'
    return `the AI service refused the request (${e.status ?? 'no status'})`
  }
  if (e instanceof Anthropic.APIConnectionError) return 'could not reach the AI service'
  return e instanceof Error ? e.message.slice(0, 300) : 'unknown error'
}

/**
 * Turns a voice note into text. Hindi, English or a mix of both.
 * Returns '' when no words could be made out.
 */
export async function hear(
  meter: Meter,
  sound: Blob,
  fileName: string,
  model: string,
  seconds: number,
): Promise<string> {
  const key = Deno.env.get('OPENAI_API_KEY')
  if (!key) throw new Error('the voice key is not set on the server')
  const tryModel = async (m: string) => {
    const form = new FormData()
    form.append('file', new File([sound], fileName, { type: sound.type || 'audio/mp4' }))
    form.append('model', m)
    form.append(
      'prompt',
      'A manager at Hagerstone, an interiors and construction company in India, asks about company data. ' +
        'Hindi and English may be mixed. Words: attendance, punch in, imprest, purchase order, PO, PR, RFQ, GRN, site, vendor.',
    )
    return await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      signal: AbortSignal.timeout(90_000),
    })
  }
  let res = await tryModel(model)
  if ((res.status === 400 || res.status === 404) && model !== 'whisper-1') {
    await res.body?.cancel()
    res = await tryModel('whisper-1')
  }
  if (!res.ok) {
    await res.body?.cancel()
    throw new Error(`the voice service refused the voice note (${res.status})`)
  }
  const data = await res.json()
  meter.cost_usd += (Math.max(1, seconds) / 60) * STT_PER_MINUTE
  return String(data?.text ?? '').trim()
}
