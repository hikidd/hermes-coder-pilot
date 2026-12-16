import { useId } from 'react'

export function WorkspaceFolder() {
  const id = useId()
  return <svg className="dc-workspace-folder" aria-hidden="true" viewBox="0 0 134 92" fill="none">
    <defs>
      <linearGradient id={`${id}-back`} x2=".25" y2="1">
        <stop stopColor="#b4caff"/><stop offset=".48" stopColor="#737bd1"/><stop offset="1" stopColor="#574faf"/>
      </linearGradient>
      <linearGradient id={`${id}-front`} x1=".08" y1="0" x2=".88" y2="1">
        <stop stopColor="#c1d3ff"/><stop offset=".42" stopColor="#9aa9ed"/><stop offset="1" stopColor="#726ccd"/>
      </linearGradient>
      <linearGradient id={`${id}-edge`} x2=".3" y2="1">
        <stop stopColor="#fff"/><stop offset="1" stopColor="#bdbaff" stopOpacity=".5"/>
      </linearGradient>
      <radialGradient id={`${id}-shadow`}>
        <stop stopColor="#1a135b" stopOpacity=".18"/><stop offset="1" stopColor="#26176c" stopOpacity="0"/>
      </radialGradient>
    </defs>
    <ellipse cx="69" cy="77" rx="53" ry="10" fill={`url(#${id}-shadow)`}/>
    <g transform="rotate(-5 67 46)">
      <path d="M30 67 26 24Q25 17 32 17H50Q53 17 56 20L61 25H94Q101 25 101 32L99 68Q99 74 92 74H37Q31 74 30 67Z" fill={`url(#${id}-back)`} stroke={`url(#${id}-edge)`}/>
      <g className="dc-folder-papers">
        <rect x="35" y="29" width="58" height="36" rx="4" transform="rotate(-5 35 29)" fill="#abb7ff" stroke="#d4dcff"/>
        <g transform="rotate(6 66 46)">
          <rect x="38" y="28" width="58" height="35" rx="4" fill="#f5f7ff"/>
          <path d="M45 34H65M45 38H83" stroke="#b1c4ff" strokeWidth="2" strokeLinecap="round"/>
        </g>
      </g>
      <g>
        <path d="M31 67 35 45Q36 39 43 39H104Q111 39 109 46L102 69Q101 75 94 75H37Q30 75 31 67Z" fill={`url(#${id}-front)`} stroke={`url(#${id}-edge)`} strokeWidth="1.2"/>
        <path d="M33 65 37 45Q38 41 43 41H103" stroke="white" strokeOpacity=".4" strokeLinecap="round"/>
        <path d="m61 51 5 5-7 5m10 0h8" fill="none" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"/>
      </g>
    </g>
  </svg>
}
