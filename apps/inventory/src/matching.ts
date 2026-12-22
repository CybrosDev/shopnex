// Pairs the store's stock events with the orders behind them. The store sends the two separately and names neither in the
// other, so variant, quantity and time are all there is to go by.
export type Timed = {
  id: string
  variantId: string
  quantity: number
  at: Date
  /**
   * For a candidate timed by an order event. The store sends that after the stock event, before it lets another order
   * have the variant: so the candidate is never before its event
   */
  followsEvent?: boolean
}

/**
 * Closest pairs first, each side used once. The time of an order event is exact, so those candidates go before the
 * others, however close these are. Equal distances go to the earlier candidate, then the lower id
 */
export function matchNearest(
  events: Timed[],
  candidates: Timed[],
  windowMs = 10_000,
): { eventId: string; candidateId: string }[] {
  const pairs = events
    .flatMap((event) =>
      candidates
        .filter((c) => c.variantId === event.variantId && c.quantity === event.quantity)
        .filter((c) => !c.followsEvent || c.at >= event.at)
        .map((candidate) => ({ event, candidate, distance: Math.abs(+event.at - +candidate.at) })),
    )
    .filter((p) => p.distance <= windowMs)
    .sort(
      (a, b) =>
        Number(b.candidate.followsEvent ?? false) - Number(a.candidate.followsEvent ?? false) ||
        a.distance - b.distance ||
        +a.candidate.at - +b.candidate.at ||
        compare(a.candidate.id, b.candidate.id) ||
        compare(a.event.id, b.event.id),
    )
  const usedEvents = new Set<string>()
  const usedCandidates = new Set<string>()
  return pairs.flatMap(({ event, candidate }) => {
    if (usedEvents.has(event.id) || usedCandidates.has(candidate.id)) return []
    usedEvents.add(event.id)
    usedCandidates.add(candidate.id)
    return [{ eventId: event.id, candidateId: candidate.id }]
  })
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
