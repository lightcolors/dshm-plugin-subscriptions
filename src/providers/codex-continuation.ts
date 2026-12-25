import { createHash, type Hash } from 'node:crypto'
import type { ResponsesRequestInput, ResponsesStreamEvent } from '../translate/responses.js'

export type CodexBody = Record<string, unknown> & Pick<ResponsesRequestInput, 'input'>

/** Connection-local only. Do not retain prompts, attachments or tool arguments. */
export interface Continuation {
  id: string
  length: number
  digest: string
}

function startPrefix({ input: _input, ...settings }: CodexBody) {
  return createHash('sha256').update(JSON.stringify(settings))
}

// Only the active turn owns this state. Never put a live Hash on the connection.
interface PreparedTurn {
  request: CodexBody
  savedBytes: number
  checked?: { hash: Hash; length: number }
}

export function prepareContinuation(body: CodexBody, previous?: Continuation): PreparedTurn {
  if (!previous || body.input.length <= previous.length || 'previous_response_id' in body) {
    return { request: body, savedBytes: 0 }
  }
  const hash = startPrefix(body)
  let prefixBytes = 0
  for (let i = 0; i < previous.length; i++) {
    const json = JSON.stringify(body.input[i])
    hash.update('\n').update(json)
    // The tail is nonempty, so each removed item also removes one comma.
    prefixBytes += Buffer.byteLength(json) + 1
  }
  const checked = { hash, length: previous.length }
  // Even on a miss this is the prefix of the CURRENT body, not the old one.
  if (hash.copy().digest('hex') !== previous.digest) return { request: body, savedBytes: 0, checked }
  const request = { ...body, previous_response_id: previous.id, input: body.input.slice(previous.length) }
  const idBytes = Buffer.byteLength(`,"previous_response_id":${JSON.stringify(previous.id)}`)
  return { request, savedBytes: prefixBytes - idBytes, checked }
}

/** Match the same input shapes as toResponsesInput, not the server's output IDs. */
export function completedPrefix(body: CodexBody, response: ResponsesStreamEvent['response'],
  checked?: PreparedTurn['checked']): Continuation | undefined {
  if (!response || typeof response.id !== 'string' || !response.id || response.id.length > 512
    || response.error || (response.status && response.status !== 'completed') || !Array.isArray(response.output)) return
  const output: CodexBody['input'] = []
  for (const item of response.output) {
    if (!item || (item.status && item.status !== 'completed')) return
    // Codex never replays reasoning as plaintext. It remains on this connection.
    if (item.type === 'reasoning') continue
    if (item.type === 'message' && item.role === 'assistant' && Array.isArray(item.content) && item.content.length) {
      const content = []
      for (const part of item.content) {
        if (part?.type !== 'output_text' || typeof part.text !== 'string') return
        content.push({ type: 'output_text', text: part.text })
      }
      output.push({ type: 'message', role: 'assistant', content })
    } else if (item.type === 'function_call' && typeof item.call_id === 'string' && item.call_id
      && typeof item.name === 'string' && item.name && typeof item.arguments === 'string') {
      output.push({ type: 'function_call', call_id: item.call_id, name: item.name, arguments: item.arguments })
    } else return // No lossless history representation; next turn must send the full body.
  }
  if (!output.length) return
  const hash = checked?.hash ?? startPrefix(body)
  for (let i = checked?.length ?? 0; i < body.input.length; i++) hash.update('\n').update(JSON.stringify(body.input[i]))
  for (const item of output) hash.update('\n').update(JSON.stringify(item))
  return { id: response.id, length: body.input.length + output.length, digest: hash.digest('hex') }
}
