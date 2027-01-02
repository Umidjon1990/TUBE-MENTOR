// U-Meet 3D ikonlari.
// Qotmaslik uchun: hech qanday SVG filtr, blur yoki animatsiya yo'q. 3D ko'rinish uchta qatlamdan:
// pastga siljigan to'q "soya" (hajm), rangli gradient (asosiy) va tepadagi oq yaltiroq (gloss).
// Gradientlar sahifada bir marta (<IconDefs/>) e'lon qilinadi — har bir ikon ularga havola qiladi.
import { memo, type ReactNode } from "react";

export type Tone = "blue" | "green" | "red" | "violet" | "cyan" | "amber" | "pink" | "teal" | "slate";
const TONES: Record<Tone, [string, string]> = {
  blue: ["#8fd0ff", "#2f6bff"],
  green: ["#8af5bd", "#10a862"],
  red: ["#ffa3ad", "#e3284a"],
  violet: ["#cdb6ff", "#6a45ff"],
  cyan: ["#9ff6ff", "#0ea5d6"],
  amber: ["#ffe391", "#f08c00"],
  pink: ["#ffbde6", "#dc3d98"],
  teal: ["#98f7df", "#0c9f82"],
  slate: ["#f1f4fb", "#8c96b3"],
};

export function IconDefs() {
  return (
    <svg width="0" height="0" style={{ position: "absolute" }} aria-hidden="true" focusable="false">
      <defs>
        {Object.entries(TONES).map(([k, [a, b]]) => (
          <linearGradient key={k} id={`g-${k}`} x1="0" y1="0" x2="0.35" y2="1">
            <stop offset="0" stopColor={a} />
            <stop offset="1" stopColor={b} />
          </linearGradient>
        ))}
        <linearGradient id="g-gloss" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity=".75" />
          <stop offset=".42" stopColor="#fff" stopOpacity=".12" />
          <stop offset=".5" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
        <linearGradient id="g-logo" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#a78bfa" />
          <stop offset=".5" stopColor="#5b6cff" />
          <stop offset="1" stopColor="#22d3ee" />
        </linearGradient>
      </defs>
    </svg>
  );
}

const W = "rgba(255,255,255,.95)"; // ikon ichidagi oq detal
type G = (p: string) => ReactNode; // p — bo'yoq (gradient, soya yoki gloss)
const S = (d: string, p: string, w = 4) => <path d={d} fill="none" stroke={p} strokeWidth={w} strokeLinecap="round" strokeLinejoin="round" />;
const slash = (p: string) => S("M9 9l30 30", p, 4.5);

const mic: G = (p) => (
  <>
    <rect x="16.5" y="4" width="15" height="26" rx="7.5" fill={p} />
    {S("M10 22a14 14 0 0 0 28 0", p)}
    {S("M24 36v6M17 43h14", p)}
  </>
);
const cam: G = (p) => (
  <>
    <rect x="3" y="12" width="29" height="24" rx="7" fill={p} />
    <path d="M34.5 21.5l9-5.5c.7-.4 1.5.1 1.5.9v14.2c0 .8-.8 1.3-1.5.9l-9-5.5z" fill={p} stroke={p} strokeWidth="2" strokeLinejoin="round" />
  </>
);
const bubble = "M9 6h30a6 6 0 0 1 6 6v17a6 6 0 0 1-6 6H23l-9.5 8.2c-.7.6-1.5.1-1.5-.7V35H9a6 6 0 0 1-6-6V12a6 6 0 0 1 6-6z";

const GLYPHS: Record<string, { g: G; inner?: ReactNode }> = {
  mic: { g: mic },
  micOff: { g: (p) => <>{mic(p)}{slash(p)}</> },
  cam: { g: cam, inner: <circle cx="17.5" cy="24" r="4.5" fill={W} opacity=".9" /> },
  camOff: { g: (p) => <>{cam(p)}{slash(p)}</> },
  screen: {
    g: (p) => (
      <>
        <rect x="3" y="6" width="42" height="29" rx="6" fill={p} />
        {S("M16 43h16M24 35v8", p)}
      </>
    ),
    inner: <path d="M24 12.5l-7.5 7.5h5v7h5v-7h5z" fill={W} />,
  },
  hand: {
    g: (p) => (
      <>
        <rect x="12.5" y="11" width="6" height="20" rx="3" fill={p} />
        <rect x="19.5" y="5" width="6" height="25" rx="3" fill={p} />
        <rect x="26.5" y="7" width="6" height="23" rx="3" fill={p} />
        <rect x="33.5" y="12" width="6" height="19" rx="3" fill={p} />
        <path d="M12.5 25h27v6c0 8-6 14-13.5 14S12.5 39 12.5 31z" fill={p} />
        <rect x="6" y="20" width="6" height="15" rx="3" transform="rotate(-38 9 27)" fill={p} />
      </>
    ),
  },
  chat: {
    g: (p) => <path d={bubble} fill={p} />,
    inner: (
      <>
        <circle cx="15" cy="20.5" r="2.6" fill={W} />
        <circle cx="24" cy="20.5" r="2.6" fill={W} />
        <circle cx="33" cy="20.5" r="2.6" fill={W} />
      </>
    ),
  },
  question: {
    g: (p) => <circle cx="24" cy="24" r="20" fill={p} />,
    inner: (
      <>
        {S("M18.5 18.5a5.6 5.6 0 1 1 7.8 5.2c-1.4.6-2.3 1.8-2.3 3.3V28", W, 4)}
        <circle cx="24" cy="34.5" r="2.6" fill={W} />
      </>
    ),
  },
  people: {
    g: (p) => (
      <>
        <circle cx="32.5" cy="15.5" r="6.5" fill={p} opacity=".75" />
        <path d="M27 26.5c1.7-.6 3.6-1 5.5-1 6.6 0 11.5 4.8 11.5 11.5 0 1.1-.9 2-2 2H33" fill={p} opacity=".75" />
        <circle cx="18" cy="15" r="8" fill={p} />
        <path d="M4 39c0-8 6.3-13.5 14-13.5S32 31 32 39c0 1.1-.9 2-2 2H6c-1.1 0-2-.9-2-2z" fill={p} />
      </>
    ),
  },
  sliders: {
    g: (p) => (
      <>
        {S("M6 13h36M6 24h36M6 35h36", p, 4)}
        <circle cx="16" cy="13" r="6" fill={p} />
        <circle cx="31" cy="24" r="6" fill={p} />
        <circle cx="20" cy="35" r="6" fill={p} />
      </>
    ),
    inner: (
      <>
        <circle cx="16" cy="13" r="2.2" fill={W} />
        <circle cx="31" cy="24" r="2.2" fill={W} />
        <circle cx="20" cy="35" r="2.2" fill={W} />
      </>
    ),
  },
  headset: {
    g: (p) => (
      <>
        {S("M8 30v-5a16 16 0 0 1 32 0v5", p, 4.5)}
        <rect x="4.5" y="27" width="10" height="16" rx="4.5" fill={p} />
        <rect x="33.5" y="27" width="10" height="16" rx="4.5" fill={p} />
      </>
    ),
  },
  leave: {
    g: (p) => (
      <path
        d="M4.5 27.5c10.8-10 28.2-10 39 0l-4.6 6.6c-1 1.3-2.8 1.7-4.2.9l-4.3-2.2c-1.3-.7-2-2.1-1.6-3.5l.7-3.2c-4.6-1.5-9.5-1.5-14.1 0l.7 3.2c.4 1.4-.3 2.8-1.6 3.5L10.2 35c-1.5.8-3.2.4-4.2-.9z"
        fill={p}
      />
    ),
  },
  more: {
    g: (p) => (
      <>
        <circle cx="10" cy="24" r="5.5" fill={p} />
        <circle cx="24" cy="24" r="5.5" fill={p} />
        <circle cx="38" cy="24" r="5.5" fill={p} />
      </>
    ),
  },
  send: {
    g: (p) => <path d="M44 5.5L3.5 21.3c-1 .4-1 1.9 0 2.3l12.3 4.6 4.6 12.5c.4 1 1.8 1.1 2.3.1z" fill={p} />,
    inner: S("M16 28.2L43 6", "rgba(0,0,0,.18)", 2.5),
  },
  link: {
    g: (p) => (
      <>
        {S("M20.5 27.5a8 8 0 0 0 11.3 0l7-7a8 8 0 0 0-11.3-11.3l-2 2", p, 5)}
        {S("M27.5 20.5a8 8 0 0 0-11.3 0l-7 7a8 8 0 0 0 11.3 11.3l2-2", p, 5)}
      </>
    ),
  },
  rec: {
    g: (p) => (
      <>
        <circle cx="24" cy="24" r="20" fill="none" stroke={p} strokeWidth="3.5" />
        <circle cx="24" cy="24" r="12" fill={p} />
      </>
    ),
  },
  pause: {
    g: (p) => (
      <>
        <rect x="11" y="7" width="9.5" height="34" rx="3.5" fill={p} />
        <rect x="27.5" y="7" width="9.5" height="34" rx="3.5" fill={p} />
      </>
    ),
  },
  play: { g: (p) => <path d="M14 7.5c0-1.6 1.7-2.5 3-1.7l23.5 16.5c1.2.8 1.2 2.6 0 3.4L17 42.2c-1.3.9-3-.1-3-1.7z" fill={p} /> },
  stop: { g: (p) => <rect x="8" y="8" width="32" height="32" rx="8" fill={p} /> },
  speakerOff: {
    g: (p) => (
      <>
        <path d="M5 18.5c0-1.4 1.1-2.5 2.5-2.5h6l10-8.2c1-.8 2.5-.1 2.5 1.2v30c0 1.3-1.5 2-2.5 1.2l-10-8.2h-6A2.5 2.5 0 0 1 5 29.5z" fill={p} />
        {S("M32 18l11 11M43 18L32 29", p, 4.5)}
      </>
    ),
  },
  speaker: {
    g: (p) => (
      <>
        <path d="M5 18.5c0-1.4 1.1-2.5 2.5-2.5h6l10-8.2c1-.8 2.5-.1 2.5 1.2v30c0 1.3-1.5 2-2.5 1.2l-10-8.2h-6A2.5 2.5 0 0 1 5 29.5z" fill={p} />
        {S("M32 17a10 10 0 0 1 0 14M37.5 11.5a18 18 0 0 1 0 25", p, 4)}
      </>
    ),
  },
  swap: {
    g: (p) => (
      <>
        {S("M8 17h28", p, 4.5)}
        <path d="M33 9.5l10 7.5-10 7.5z" fill={p} stroke={p} strokeWidth="2" strokeLinejoin="round" />
        {S("M40 31H12", p, 4.5)}
        <path d="M15 23.5L5 31l10 7.5z" fill={p} stroke={p} strokeWidth="2" strokeLinejoin="round" />
      </>
    ),
  },
  power: {
    g: (p) => (
      <>
        {S("M14.5 11.5a16 16 0 1 0 19 0", p, 5)}
        {S("M24 5v18", p, 5)}
      </>
    ),
  },
  expand: { g: (p) => S("M6 17V8a2 2 0 0 1 2-2h9M31 6h9a2 2 0 0 1 2 2v9M42 31v9a2 2 0 0 1-2 2h-9M17 42H8a2 2 0 0 1-2-2v-9", p, 4.5) },
  star: { g: (p) => <path d="M24 4.5l5.9 12 13.2 1.9-9.6 9.3 2.3 13.2L24 34.7l-11.8 6.2 2.3-13.2-9.6-9.3 13.2-1.9z" fill={p} stroke={p} strokeWidth="2" strokeLinejoin="round" /> },
  up: { g: (p) => <path d="M22.4 6.2c.8-.9 2.3-.9 3.1 0l14 15.7c.9 1 .2 2.6-1.2 2.6H31V40a2 2 0 0 1-2 2H19a2 2 0 0 1-2-2V24.5H9.6c-1.3 0-2-1.6-1.1-2.6z" fill={p} /> },
  check: { g: (p) => S("M8 25l10 10 22-22", p, 6) },
  pin: {
    g: (p) => (
      <>
        <path d="M16 5h16a2 2 0 0 1 1.4 3.4L30 11.8v9.5l6.6 6.6c1.3 1.3.4 3.4-1.4 3.4H12.8c-1.8 0-2.7-2.1-1.4-3.4l6.6-6.6v-9.5l-3.4-3.4A2 2 0 0 1 16 5z" fill={p} />
        {S("M24 31v12", p, 4)}
      </>
    ),
  },
  close: { g: (p) => S("M12 12l24 24M36 12L12 36", p, 5) },
  signal: {
    g: (p) => (
      <>
        <rect x="5" y="30" width="9" height="13" rx="2.5" fill={p} />
        <rect x="19.5" y="19" width="9" height="24" rx="2.5" fill={p} />
        <rect x="34" y="7" width="9" height="36" rx="2.5" fill={p} />
      </>
    ),
  },
  clock: {
    g: (p) => <circle cx="24" cy="24" r="20" fill={p} />,
    inner: S("M24 13v12l7 5", W, 4),
  },
  folder: {
    g: (p) => (
      <>
        <path d="M4 12a4 4 0 0 1 4-4h10l4 4h18a4 4 0 0 1 4 4v3H4z" fill={p} opacity=".75" />
        <path d="M4 18h40v20a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4z" fill={p} />
      </>
    ),
  },
  download: {
    g: (p) => (
      <>
        <rect x="4" y="32" width="40" height="11" rx="4" fill={p} />
        <path d="M20 4h8v16h7.5c1.4 0 2 1.6 1.1 2.6L25.5 33.4c-.8.8-2.2.8-3 0L11.4 22.6c-.9-1-.3-2.6 1.1-2.6H20z" fill={p} />
      </>
    ),
  },
  shield: {
    g: (p) => <path d="M24 3.5l17 6.3v12.5c0 10.6-7.1 19.4-17 22.2-9.9-2.8-17-11.6-17-22.2V9.8z" fill={p} />,
    inner: S("M16 24l6 6 11-12", W, 4.5),
  },
};

export type IconName = keyof typeof GLYPHS;

/** 3D ikon. `size` — piksel. `flat` — soyasiz (juda kichik joylar uchun). */
export const Icon = memo(function Icon({ name, tone = "slate", size = 28, flat }: { name: IconName; tone?: Tone; size?: number; flat?: boolean }) {
  const def = GLYPHS[name];
  if (!def) return null;
  return (
    <svg className="i3d" width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" focusable="false">
      {!flat && <g transform="translate(0 2.4)" opacity=".38">{def.g("#04060f")}</g>}
      {def.g(`url(#g-${tone})`)}
      {def.inner}
      {!flat && <g opacity=".9">{def.g("url(#g-gloss)")}</g>}
    </svg>
  );
});

/** U-Meet logotipi: yaltiroq 3D "U" belgisi. */
export function Logo({ size = 40 }: { size?: number }) {
  return (
    <svg className="logo" width={size} height={size} viewBox="0 0 64 64" aria-label="U-Meet">
      <rect x="3" y="6" width="58" height="56" rx="18" fill="#1b1340" />
      <rect x="3" y="2" width="58" height="56" rx="18" fill="url(#g-logo)" />
      <rect x="3" y="2" width="58" height="56" rx="18" fill="url(#g-gloss)" opacity=".55" />
      <path d="M22 17v14a10 10 0 0 0 20 0V17" fill="none" stroke="rgba(10,10,40,.35)" strokeWidth="7.5" strokeLinecap="round" transform="translate(0 2)" />
      <path d="M22 17v14a10 10 0 0 0 20 0V17" fill="none" stroke="#fff" strokeWidth="7.5" strokeLinecap="round" />
      <circle cx="48.5" cy="13.5" r="4" fill="#fff" opacity=".9" />
    </svg>
  );
}

export function Brand({ size = 34, sub }: { size?: number; sub?: string }) {
  return (
    <span className="brand">
      <Logo size={size} />
      <span className="brand-text">
        <b>U-Meet</b>
        {sub && <small>{sub}</small>}
      </span>
    </span>
  );
}
