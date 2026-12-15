const paths = {
  list: 'M8 5h13 M8 12h13 M8 19h13 M3 5h.01 M3 12h.01 M3 19h.01',
  folder: 'M3 7V4h6l3 3h9v13H3Z',
  user: 'M20 21v-2a8 8 0 0 0-16 0v2 M12 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8',
  message: 'M21 15a3 3 0 0 1-3 3H9l-5 3V6a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3Z M8 8h9 M8 12h6',
  left: 'm15 5-7 7 7 7',
  right: 'm9 5 7 7-7 7',
  sun: 'M12 8a4 4 0 1 1 0 8 4 4 0 0 1 0-8 M12 2v2 M12 20v2 M2 12h2 M20 12h2 M5 5l1.5 1.5 M17.5 17.5 19 19 M5 19l1.5-1.5 M17.5 6.5 19 5',
  moon: 'M20.6 13.2A8.6 8.6 0 0 1 10.8 3.4 8.6 8.6 0 1 0 20.6 13.2Z',
  grid: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  terminal: 'm5 6 6 6-6 6 M14 18h5',
  bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9 M9 21h6',
  arrow: 'M4 12h16 m-6-6 6 6-6 6',
  shield: 'm12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6z m-4 9 3 3 5-6',
  expand: 'M8 3H3v5 m13-5h5v5 M3 16v5h5 m13-5v5h-5',
  search: 'M16 16l5 5 M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0',
  refresh: 'M20 7v5h-5 M4 17v-5h5 M6 6a8 8 0 0 1 14 6 M18 18A8 8 0 0 1 4 12',
  check: 'm5 12 4 4L19 6',
  activity: 'M3 12h4l3-7 4 14 3-7h4',
  alert: 'm12 3 10 18H2z M12 9v5 M12 17h.01',
  info: 'M12 11v6 M12 7h.01 M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0',
  circleAlert: 'M12 7v6 M12 17h.01 M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0',
} as const
export function WorkbenchIcon({ name }: { name: keyof typeof paths }) {
  return <svg className="dc-wb-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]}/></svg>
}
