import styles from "./brand.module.css";

// Geometry from assets/brand/everon-symbol.svg. Only the arrow follows the theme.
function Horizon({ rising = false }: { rising?: boolean }) {
  const sun = <path d="M48 145A68 68 0 0 1 184 145Z" fill="#C93D32" />;
  return (
    <>
      {rising ? <g className={styles.horizon}>{sun}</g> : sun}
      <path d="M25 140H197V128L226 151L197 174V162H25Z" fill="currentColor" />
    </>
  );
}

// The adjoining status text announces the action. Keep the mark decorative.
export function EveronSpinner() {
  return (
    <svg className={styles.spinner} data-everon-spinner="" aria-hidden="true"
      viewBox="16 16 216 216" width="16" height="16">
      <Horizon rising />
    </svg>
  );
}

export function EveronMark({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 240 240" width="32" height="32" aria-hidden="true">
      <Horizon />
    </svg>
  );
}

// Outlined lettering keeps the lockup stable across desktop and browser fonts.
export function EveronLogo({ className, tagline = false }: { className?: string; tagline?: boolean }) {
  return (
    <svg
      className={className}
      role="img"
      aria-label={tagline ? "Everon · The next horizon is always open" : "Everon"}
      viewBox={tagline ? "0 0 800 180" : "0 0 800 136"}
      fill="currentColor"
    >
      <g transform="translate(0 7) scale(1.22) translate(-25 -77)">
        <Horizon />
      </g>
      <path d="M348 22H407V36H365V68H404V82H365V118H407V132H348Z" />
      <path d="M413 49H431L448 101Q450 108 452 118Q454 108 456 101L473 49H491L461 132H443Z" />
      <path fillRule="evenodd" d="M566 94H514Q515 120 539 120Q550 120 562 114V128Q551 134 537 134C511 134 497 118 497 91C497 64 510 47 533 47C555 47 566 62 566 85ZM514 82H549Q549 60 532 60Q516 60 514 82Z" />
      <path d="M582 49H595L598 64H599Q608 47 623 47L631 48L629 64Q625 63 620 63C607 63 599 75 599 90V132H582Z" />
      <path fillRule="evenodd" d="M675 47C698 47 712 64 712 90C712 118 698 134 675 134S638 118 638 90C638 63 652 47 675 47ZM675 61Q655 61 655 90Q655 120 675 120Q695 120 695 90Q695 61 675 61Z" />
      <path d="M729 49H742L745 61H746Q753 47 771 47Q798 47 798 77V132H781V80Q781 61 765 61Q746 61 746 89V132H729Z" />
      {tagline && (
        <text x="341" y="176" fill="#C93D32" fontFamily="system-ui, sans-serif" fontSize="18"
          letterSpacing="3.5" textLength="427" lengthAdjust="spacing">
          THE NEXT HORIZON IS ALWAYS OPEN
        </text>
      )}
    </svg>
  );
}
