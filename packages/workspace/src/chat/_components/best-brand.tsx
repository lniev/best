import { useId } from "react";
import styles from "./chat.module.css";

const upper =
  "M8 4H30.5C40.2 4 45 8.6 45 15.4C45 22.8 39.1 28.4 30.5 28.4H14.6L23.8 20H30C33.3 20 35.1 18.5 35.1 15.95C35.1 13.72 33.45 12.6 30 12.6H8Z";
const lower =
  "M8 15.6H18.6V36.2H30.4C34.4 36.2 36.3 34.75 36.3 32C36.3 29.6 34.3 28.4 30.5 28.4H18.6L27.8 20H30.6C39 20 46.3 24.4 46.3 32.35C46.3 40.5 40.4 45 30 45H8Z";

export function BestMark({ hero = false }: { hero?: boolean }) {
  const id = useId();
  return (
    <svg
      className={hero ? styles.hero : styles.emblem}
      viewBox="0 0 48 49"
      aria-hidden="true"
    >
      {hero && (
        <defs>
          {" "}
          <linearGradient id={`${id}-alloy`} x1="0" x2=".98" y1="0" y2=".82">
            <stop offset="0" stopColor="var(--metal)" />
            <stop offset=".28" stopColor="var(--shine)" />
            <stop offset=".6" stopColor="var(--shine)" />
            <stop offset="1" stopColor="var(--metal)" />
          </linearGradient>
          <linearGradient id={`${id}-turn`} x1=".12" x2=".84" y1=".63" y2=".9">
            <stop stopColor="var(--shine)" />
            <stop offset=".72" stopColor="var(--metal)" />
            <stop offset="1" stopColor="var(--fold)" />
          </linearGradient>
        </defs>
      )}
      <g transform="translate(2.6 0) skewX(-12)">
        <path
          fillRule="evenodd"
          d={lower}
          fill={hero ? `url(#${id}-turn)` : "currentColor"}
        />
        <path d={upper} fill={hero ? `url(#${id}-alloy)` : "currentColor"} />
      </g>
    </svg>
  );
}

const waves = Array.from({ length: 17 }, (_, index) => {
  const t = index / 16;
  return `M0 ${52 - 25 * t} C${46 + t * 29} ${68 - 55 * t} ${65 + t * 20} ${-4 + 86 * t} ${111 + t * 26} ${21 + 44 * t} S${175 + t * 10} ${85 - 81 * t} 214 ${40 + 18 * t}`;
});

export function Welcome() {
  const id = useId();
  return (
    <div className={styles.intro}>
      <div className={styles.art} aria-hidden="true">
        <svg
          className={styles.contours}
          viewBox="0 0 504 90"
          preserveAspectRatio="none"
        >
          <defs>
            {" "}
            <linearGradient id={`${id}-fade`}>
              <stop stopColor="currentColor" stopOpacity="0" />
              <stop offset=".27" stopColor="currentColor" stopOpacity=".74" />
              <stop offset=".68" stopColor="currentColor" />
              <stop offset="1" stopColor="currentColor" stopOpacity="0" />
            </linearGradient>
          </defs>
          <g id={`${id}-waves`} stroke={`url(#${id}-fade)`}>
            {waves.map((d) => (
              <path key={d} d={d} />
            ))}
          </g>
          <use href={`#${id}-waves`} transform="rotate(180 252 45)" />
        </svg>
        <BestMark hero />
      </div>
      <h1>今天想聊点什么？</h1>
    </div>
  );
}
