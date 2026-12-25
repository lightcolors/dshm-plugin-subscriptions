import type { Hash } from 'node:crypto'

// Only split large strings in the plain wire records emitted by toResponsesInput.
// This is for local prefix checks, never for constructing a network payload.
const CHUNK = 32 * 1024
const LARGE = 128 * 1024

function large(value: unknown): boolean {
  return typeof value === 'string' && value.length >= LARGE
}

function largeItem(item: Record<string, unknown>): boolean {
  if (item.type === 'function_call_output') return large(item.output)
  return item.type === 'message' && Array.isArray(item.content)
    && item.content.some(part => large(part?.text) || large(part?.image_url))
}

function plainStrings(value: unknown, content?: unknown[]): boolean {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype || 'toJSON' in value) return false
  for (const key of Object.keys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key)!
    if (key === 'content' && content && field.value === content) continue
    if (typeof field.value !== 'string') return false
  }
  return true
}

function canSplit(item: Record<string, unknown>): boolean {
  const content = item.content
  if (!Array.isArray(content)) return plainStrings(item)
  if (!plainStrings(item, content) || 'toJSON' in content) return false
  for (let i = 0; i < content.length; i++) {
    if (!plainStrings(Object.getOwnPropertyDescriptor(content, i)?.value)) return false
  }
  return true
}

/** Feed exactly JSON.stringify(item) and optionally count UTF-8 bytes. Keep the
 * ordinary path for small items, unknown shapes and custom JSON semantics. */
export function prefixItem(hash: Hash, item: Record<string, unknown>, countBytes = false): number {
  hash.update('\n')
  if (!largeItem(item) || !canSplit(item)) {
    const json = JSON.stringify(item)
    hash.update(json)
    return countBytes ? Buffer.byteLength(json) : 0
  }
  return splitItem(hash, item, countBytes)
}

function splitItem(hash: Hash, item: Record<string, unknown>, countBytes: boolean): number {
  let bytes = 0
  function write(s: string) {
    hash.update(s)
    if (countBytes) bytes += Buffer.byteLength(s)
  }
  function string(value: string) {
    if (!large(value)) return write(JSON.stringify(value))
    write('"')
    // Base64 data URLs need no escaping. Avoid allocating a second copy.
    const plain = !/["\\\u0000-\u001f\ud800-\udfff]/u.test(value)
    for (let start = 0; start < value.length;) {
      let end = Math.min(start + CHUNK, value.length)
      // A split pair would be escaped as two isolated surrogates by stringify.
      const last = value.charCodeAt(end - 1)
      if (end < value.length && last >= 0xd800 && last <= 0xdbff) end--
      const chunk = value.slice(start, end)
      write(plain ? chunk : JSON.stringify(chunk).slice(1, -1))
      start = end
    }
    write('"')
  }
  function record(value: Record<string, unknown>) {
    write('{')
    let first = true
    for (const key of Object.keys(value)) {
      if (!first) write(',')
      first = false
      write(JSON.stringify(key) + ':')
      const field = value[key]
      if (Array.isArray(field)) {
        write('[')
        for (let i = 0; i < field.length; i++) {
          if (i) write(',')
          record(field[i])
        }
        write(']')
      } else string(field as string)
    }
    write('}')
  }
  record(item)
  return bytes
}
