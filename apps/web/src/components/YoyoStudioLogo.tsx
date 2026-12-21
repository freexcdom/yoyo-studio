/* oxlint-disable shadcn/no-raw-colors -- fixed brand logo artwork palette */
import { useId, type SVGProps } from "react";

export function YoyoStudioLogo(props: SVGProps<SVGSVGElement>) {
  const id = useId();
  const bgGradientId = `${id}-bg`;
  const beakGradientId = `${id}-beak`;

  return (
    <svg {...props} viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id={bgGradientId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#172033" />
          <stop offset="100%" stopColor="#0B101B" />
        </linearGradient>
        <linearGradient id={beakGradientId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#FBBF24" />
          <stop offset="100%" stopColor="#F97316" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="15" fill={`url(#${bgGradientId})`} />
      <path d="M16 44 C16 29 22 18 33 18 C39 18 42 22 42 26 L29 28 L29 44 Z" fill="#F8FAFC" />
      <path
        d="M35 23 L52 26 C52 35 45 43 34 43 C29 43 27 38 29 31 Z"
        fill={`url(#${beakGradientId})`}
      />
      <circle cx="31" cy="24" r="2.2" fill="#0F172A" />
      <path
        d="M46 13 L47.6 16.4 L51 18 L47.6 19.6 L46 23 L44.4 19.6 L41 18 L44.4 16.4 Z"
        fill="#FDE047"
      />
    </svg>
  );
}
