/** Boxy's mascot, an open box with a face, on a 64×64 canvas. `assets/logo.svg` holds the same artwork; keep them in sync. */
export function MascotArt() {
  return (
    <>
      <g strokeLinejoin="round" strokeWidth="3">
        <path d="M12 24 5 14 24 11 31 23Z" fill="#FDBA74" stroke="#FDBA74" />
        <path d="M52 24 59 14 40 11 33 23Z" fill="#FDBA74" stroke="#FDBA74" />
      </g>
      <rect x="9" y="23" width="46" height="34" rx="8" fill="#F97316" />
      <ellipse cx="24" cy="38" rx="3.4" ry="4.4" fill="#431407" />
      <ellipse cx="40" cy="38" rx="3.4" ry="4.4" fill="#431407" />
      <path
        d="M27.5 46.5Q32 50.5 36.5 46.5"
        fill="none"
        stroke="#431407"
        strokeWidth="2.8"
        strokeLinecap="round"
      />
    </>
  );
}
