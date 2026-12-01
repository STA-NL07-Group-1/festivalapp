// Lijn-iconen voor het menu van het portal (24×24, currentColor), dezelfde stijl als in de app.
import type { SVGProps } from 'react'

const PATHS = {
  sos: ['M12 3 2 20h20z', 'M12 10v4M12 17h.01'],
  meldingen: ['M3 11v3a1 1 0 0 0 1 1h3l5 4V6L7 10H4a1 1 0 0 0-1 1z', 'M16 9a4 4 0 0 1 0 6M19 6a8 8 0 0 1 0 12'],
  kalender: ['M3 5h18v16H3z', 'M3 10h18M8 3v4M16 3v4'],
  kaartpunten: ['M12 21s-7-6.2-7-11.5A7 7 0 0 1 19 9.5C19 14.8 12 21 12 21z', 'M12 7a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z'],
  info: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 11v6M12 7.5h.01'],
  gevonden: ['M4 8h16v12H4z', 'M9 8V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3', 'M4 13h16'],
  drukte: ['M4 20V10M10 20V4M16 20v-7M22 20H2'],
  tickets: ['M3 8a2 2 0 0 0 0 4v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4a2 2 0 0 0 0-4V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2z', 'M14 4v16'],
  gebruikers: ['M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', 'M4 21a8 8 0 0 1 16 0'],
  team: ['M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z', 'M2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6 6 0 0 1 3.5 6'],
  festival: ['M3 20 12 4l9 16z', 'M9 20l3-6 3 6'],
} satisfies Record<string, string[]>

export type NavIconName = keyof typeof PATHS

export function NavIcon({ name, ...props }: SVGProps<SVGSVGElement> & { name: NavIconName }) {
  return (
    <svg
      width={20}
      height={20}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {PATHS[name].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  )
}
