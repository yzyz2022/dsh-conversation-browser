// Bounded tool output: keep the model's context small, but leave the full
// value on disk when the caller really needs it.
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const clipText = (value, maxChars) => {
  const text = typeof value === 'string' ? value : String(value ?? '')
  if (!(maxChars > 0) || text.length <= maxChars) return text
  return text.slice(0, maxChars) + `\n…[+${text.length - maxChars} chars]`
}

/**
 * @returns {{value: unknown, truncated?: number, full?: string}}
 * A large value comes back as a clipped preview plus the path of the full
 * value. `maxChars <= 0` disables clipping.
 */
export async function boundValue(value, maxChars, { prefix = 'dsh-cdp' } = {}) {
  if (!(maxChars > 0) || value === undefined) return { value }
  let text
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value)
  } catch {
    text = String(value)
  }
  if (text === undefined || text.length <= maxChars) return { value }
  const full = join(
    tmpdir(),
    `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${typeof value === 'string' ? 'txt' : 'json'}`
  )
  try {
    await writeFile(full, text)
  } catch {
    return { value: clipText(text, maxChars), truncated: text.length - maxChars }
  }
  let preview = clipText(text, maxChars)
  // For prose/outlines, cut at a line boundary instead of mid-line.
  if (typeof value === 'string' && text.includes('\n')) {
    const cut = text.slice(0, maxChars)
    const nl = cut.lastIndexOf('\n')
    if (nl > Math.floor(maxChars * 0.6)) preview = cut.slice(0, nl) + `\n…[+${text.length - nl} chars]`
  }
  return { value: preview, truncated: text.length - maxChars, full }
}
