// Reads what staff type into forms. Text that could mean two things is refused, never guessed.
import { parseMoney } from '@shopnex/storefront-sdk/money'
import { text } from './text'

const MAX_QUANTITY = 1_000_000
/** Commas between thousands only: "1,2" and "0,500" are decimals in much of the world */
const GROUPED = /^-?[1-9]\d{0,2}(,\d{3})+(\.\d*)?$/

/** What was asked for cannot be done. The message is for staff */
export class InputError extends Error {
  override name = 'InputError'
}

/** A whole number of units, not zero */
export function parseQuantity(
  input: unknown,
  opts: { allowNegative?: boolean } = {},
): { value: number } | { error: string } {
  const typed = typeof input === 'string' ? input.trim() : ''
  const value = /^-?\d+$/.test(typed) || GROUPED.test(typed) ? Number(typed.replaceAll(',', '')) : NaN
  if (!Number.isInteger(value) || value === 0 || typed.includes('.')) return { error: text.input.quantity }
  if (value < 0 && !opts.allowNegative) return { error: text.input.negativeQuantity }
  if (Math.abs(value) > MAX_QUANTITY) return { error: text.input.largeQuantity }
  return { value }
}

/** Minor units of the currency, null when left empty */
export function parsePrice(input: unknown, currency: string): { value: number | null } | { error: string } {
  const typed = typeof input === 'string' ? input.trim() : 'missing'
  const value = typed.includes(',') && !GROUPED.test(typed) ? NaN : parseMoney(typed, currency)
  if (value === null) return { value }
  return Number.isSafeInteger(value) && value >= 0 ? { value } : { error: text.input.price }
}
