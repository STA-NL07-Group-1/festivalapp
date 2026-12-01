// Rekenwerk voor de kalender, los van het scherm zodat het te testen is.
import type { Performance } from '../api/client'
import { festivalDay } from './format'

/** Groepeer optredens per festivaldag (gesorteerd). */
export function groupByDay(performances: Performance[]): Map<string, Performance[]> {
  const days = new Map<string, Performance[]>()
  for (const p of [...performances].sort((a, b) => a.startsAt.localeCompare(b.startsAt))) {
    const day = festivalDay(p.startsAt)
    if (!days.has(day)) days.set(day, [])
    days.get(day)!.push(p)
  }
  return days
}

export function isLive(p: Performance, now: number): boolean {
  return p.status !== 'geannuleerd' && Date.parse(p.startsAt) <= now && now < Date.parse(p.endsAt)
}

/** Een regel in "Mijn dag": een optreden, vrije tijd ertussen, of twee optredens die overlappen. */
export type DayItem =
  | { kind: 'act'; performance: Performance }
  | { kind: 'free'; minutes: number }
  | { kind: 'clash'; first: Performance; second: Performance }

/**
 * Zet je eigen optredens van één dag op volgorde, met daartussen hoeveel tijd je vrij hebt
 * of een waarschuwing als het volgende optreden al begint voordat het vorige klaar is.
 * Geannuleerde optredens tellen niet mee voor vrije tijd en overlap.
 */
export function dayPlan(performances: Performance[]): DayItem[] {
  const sorted = [...performances].sort((a, b) => a.startsAt.localeCompare(b.startsAt))
  const items: DayItem[] = []
  let previous: Performance | null = null
  for (const p of sorted) {
    if (previous && p.status !== 'geannuleerd') {
      const gap = Math.round((Date.parse(p.startsAt) - Date.parse(previous.endsAt)) / 60_000)
      if (gap < 0) items.push({ kind: 'clash', first: previous, second: p })
      else if (gap > 0) items.push({ kind: 'free', minutes: gap })
    }
    items.push({ kind: 'act', performance: p })
    if (p.status !== 'geannuleerd' && (!previous || Date.parse(p.endsAt) > Date.parse(previous.endsAt))) previous = p
  }
  return items
}
