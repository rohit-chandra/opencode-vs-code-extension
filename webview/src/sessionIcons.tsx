import type { JSX } from 'preact';

/** The icons of session states, the card after a reload and math blocks (24-unit paths, like the mocks). */
type P = { size?: number; class?: string; filled?: boolean };
const svg = (path: JSX.Element) =>
  function Icon({ size = 14, class: cls, filled }: P) {
    return (
      <svg class={`icon ${cls ?? ''}`} width={size} height={size} viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        {path}
      </svg>
    );
  };

export const IconStar = svg(<path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z" />);
export const IconHold = svg(
  <>
    <rect x="6" y="5" width="4" height="14" rx="1" />
    <rect x="14" y="5" width="4" height="14" rx="1" />
  </>,
);
export const IconDone = svg(<path d="M5 12l5 5L20 7" />);
export const IconAsked = svg(
  <>
    <circle cx="12" cy="12" r="9" />
    <path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.3-1 1-1 1.7v.5M12 17v.5" />
  </>,
);
export const IconTriangle = svg(
  <>
    <path d="M12 3l10 18H2z" />
    <path d="M12 10v5M12 18v.5" />
  </>,
);
export const IconResume = svg(
  <>
    <path d="M20 11a8 8 0 0 0-14-5L4 8" />
    <path d="M4 3v5h5" />
    <path d="M4 13a8 8 0 0 0 14 5l2-2" />
    <path d="M20 21v-5h-5" />
  </>,
);
