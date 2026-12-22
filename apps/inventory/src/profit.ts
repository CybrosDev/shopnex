// The rules of the profit figures: what an order brought in, and which moments a report covers. Money is in minor units.

/** What a line brought in, without tax. Never below zero */
export function lineRevenue(
  line: { unitPriceMinor: number; quantity: number; discountMinor: number },
  order: { taxesIncluded: boolean; taxLines: { ratePercent: number }[] },
): number {
  const charged = Math.max(0, line.unitPriceMinor * line.quantity - line.discountMinor)
  if (!order.taxesIncluded) return charged
  const rate = order.taxLines.reduce((sum, tax) => sum + tax.ratePercent, 0)
  return Math.round((charged * 100) / (100 + rate))
}

/** The part of an order's refunds that was for its products: the rest gave back tax and shipping. Never above the revenue */
export const refundShare = (refundedMinor: number, revenueMinor: number, totalMinor: number): number =>
  totalMinor === 0 ? 0 : Math.min(revenueMinor, Math.round((refundedMinor * revenueMinor) / totalMinor))

const DAY_MS = 86_400_000

/** 30 days in a time zone, up to and with today or `to` (YYYY-MM-DD) */
export function last30Days(tz: string, to = new Date().toLocaleDateString('sv-SE', { timeZone: tz })) {
  return { from: new Date(Date.parse(to) - 29 * DAY_MS).toISOString().slice(0, 10), to }
}

/** Whole days in a time zone, `from` and `to` (YYYY-MM-DD) included. An unknown time zone means UTC */
export function dayRange(from: string, to: string, tz: string): { start: Date; end: Date } {
  // The zone's clock at a moment, as if it were UTC
  const clock = (at: number) => Date.parse(`${new Date(at).toLocaleString('sv-SE', { timeZone: tz })}Z`)
  try {
    clock(0)
  } catch {
    return dayRange(from, to, 'UTC')
  }
  // The first moment of that date. The clock can change that day, also at midnight, so try the offsets around it
  const startOf = (midnight: number) => {
    const starts = [midnight - DAY_MS, midnight + DAY_MS].map((at) => midnight - (clock(at) - at))
    return new Date(Math.min(...starts.filter((at) => clock(at) >= midnight)))
  }
  return { start: startOf(Date.parse(from)), end: startOf(Date.parse(to) + DAY_MS) }
}
