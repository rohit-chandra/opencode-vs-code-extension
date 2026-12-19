import type { JSX } from 'preact';

type P = { size?: number; class?: string };
const svg = (path: JSX.Element, viewBox = '0 0 16 16') =>
  function Icon({ size = 16, class: cls }: P) {
    return (
      <svg class={`icon ${cls ?? ''}`} width={size} height={size} viewBox={viewBox} fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        {path}
      </svg>
    );
  };

export const IconPlus = svg(<path d="M8 3v10M3 8h10" />);
export const IconClock = svg(
  <>
    <circle cx="8" cy="8" r="5.5" />
    <path d="M8 5v3.2l2 1.3" />
  </>,
);
/** Two chain links: carry something from one place into another. */
export const IconLink = svg(
  <>
    <path d="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2.2-2.2a2.6 2.6 0 0 0-3.7-3.7l-.8.8" />
    <path d="M9.2 6.8a2.6 2.6 0 0 0-3.7 0L3.3 9a2.6 2.6 0 0 0 3.7 3.7l.8-.8" />
  </>,
);
export const IconHistory = svg(
  <>
    <path d="M2.5 8a5.5 5.5 0 1 0 1.7-4" />
    <path d="M2.5 2.5v2.8h2.8M8 5v3.2l2 1.3" />
  </>,
);
export const IconFolder = svg(<path d="M2 4.5a1 1 0 0 1 1-1h3l1.5 1.5H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1Z" />);
export const IconOpen = svg(
  <>
    <path d="M9.5 3H13v3.5M13 3 7.5 8.5" />
    <path d="M6.5 4H4a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V9.5" />
  </>,
);
export const IconLock = svg(
  <>
    <path d="M4.5 7.5h7a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1V8.5a1 1 0 0 1 1-1Z" />
    <path d="M5.5 7.5v-2a2.5 2.5 0 0 1 5 0v2" />
  </>,
);
export const IconPlug = svg(
  <>
    <path d="M6 2v3M10 2v3M4 5h8v2.5a4 4 0 0 1-8 0V5Z" />
    <path d="M8 11.5V14" />
  </>,
);
export const IconChart = svg(<path d="M2.5 13.5h11M4.5 11V7.5M8 11V3.5M11.5 11V6" />);
export const IconClip = svg(<path d="M12.5 7.5 8 12a3 3 0 0 1-4.2-4.2l5-5a2 2 0 0 1 2.8 2.8l-5 5a1 1 0 0 1-1.4-1.4L9.5 5" />);
export const IconSend = svg(<path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />);
export const IconStop = svg(<rect x="4" y="4" width="8" height="8" rx="1.2" fill="currentColor" stroke="none" />);
export const IconChevron = svg(<path d="m4 6 4 4 4-4" />);
export const IconClose = svg(<path d="m4 4 8 8M12 4l-8 8" />);
export const IconCheck = svg(<path d="m3 8.5 3.2 3L13 4.5" />);
export const IconCopy = svg(
  <>
    <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
    <path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" />
  </>,
);
export const IconShield = svg(<path d="M8 1.8 13 3.6v4c0 3.1-2.1 5.4-5 6.6-2.9-1.2-5-3.5-5-6.6v-4L8 1.8Z" />);
export const IconZap = svg(<path d="M9 1.8 3.5 9H8l-1 5.2L12.5 7H8l1-5.2Z" />);
export const IconUser = svg(
  <>
    <circle cx="8" cy="5.5" r="2.5" />
    <path d="M3 13.5a5 5 0 0 1 10 0" />
  </>,
);
export const IconTrash = svg(<path d="M3 4.5h10M6.5 4.5v-2h3v2M4.5 4.5l.6 8.5h5.8l.6-8.5M6.8 7v4M9.2 7v4" />);
/** A curved arrow back: go back to this point. */
export const IconRewind = svg(<path d="M6 3 3 6l3 3M3.2 6h6.3a3.5 3.5 0 0 1 0 7H7" />);
/** One line splitting into two: a new session from this point. */
export const IconFork = svg(
  <>
    <circle cx="4.5" cy="3.5" r="1.5" />
    <circle cx="4.5" cy="12.5" r="1.5" />
    <circle cx="11.5" cy="5.5" r="1.5" />
    <path d="M4.5 5v6M11.5 7c0 2.5-7 1.5-7 4" />
  </>,
);
/** A circled "i": details about something. */
export const IconInfo = svg(
  <>
    <circle cx="8" cy="8" r="5.5" />
    <path d="M8 7.4v3.2M8 5.3v.1" />
  </>,
);
export const IconBookmark = svg(<path d="M4.5 2.5h7v11L8 10.7l-3.5 2.8v-11Z" />);
export const IconPencil = svg(<path d="m10.5 3 2.5 2.5L6 12.5l-3 .5.5-3L10.5 3Z" />);
export const IconRefresh = svg(
  <>
    <path d="M13.5 8a5.5 5.5 0 0 1-9.6 3.7M2.5 8a5.5 5.5 0 0 1 9.6-3.7" />
    <path d="M12.3 1.8v2.7H9.6M3.7 14.2v-2.7h2.7" />
  </>,
);
export const IconGear = svg(
  <>
    <circle cx="8" cy="8" r="2" />
    <path d="M8 1.8v1.7M8 12.5v1.7M1.8 8h1.7M12.5 8h1.7M3.6 3.6l1.2 1.2M11.2 11.2l1.2 1.2M12.4 3.6l-1.2 1.2M4.8 11.2l-1.2 1.2" />
  </>,
);
export const IconKey = svg(
  <>
    <circle cx="5" cy="11" r="2.5" />
    <path d="m7 9 6-6M10.5 5.5l1.5 1.5M12 4l1.5 1.5" />
  </>,
);
export const IconFile = svg(<path d="M4 2.5h5l3 3v8H4v-11ZM9 2.5v3h3" />);
export const IconImage = svg(
  <>
    <rect x="2.5" y="3" width="11" height="10" rx="1.5" />
    <path d="m3 11 3-3 2.5 2.5L10.5 8l3 3" />
    <circle cx="6" cy="6" r="1" />
  </>,
);
export const IconTool = svg(<path d="M9.5 2.5a3.5 3.5 0 0 0-3.3 4.7L2.5 11v2.5H5l3.8-3.7a3.5 3.5 0 0 0 4.4-4.6L11 7.4 8.6 5l2.2-2.2a3.5 3.5 0 0 0-1.3-.3Z" />);
export const IconBrain = svg(
  <>
    <path d="M8 3.2c-.8-1-2.6-1-3.2.3-1.4.2-2 1.8-1.2 2.9-.9.9-.6 2.6.7 3 .1 1.4 1.7 2.1 2.8 1.3L8 10" />
    <path d="M8 3.2c.8-1 2.6-1 3.2.3 1.4.2 2 1.8 1.2 2.9.9.9.6 2.6-.7 3-.1 1.4-1.7 2.1-2.8 1.3L8 10M8 3.2V13" />
  </>,
);
export const IconInsert = svg(<path d="M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10" />);
export const IconSearch = svg(
  <>
    <circle cx="7" cy="7" r="4" />
    <path d="m10 10 3.5 3.5" />
  </>,
);
export const IconWarn = svg(<path d="M8 2.5 14 13H2L8 2.5ZM8 6.5v3M8 11.3v.2" />);
export const IconEye = svg(
  <>
    <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z" />
    <circle cx="8" cy="8" r="1.8" />
  </>,
);
/** A terminal window with a prompt: a command is run. */
export const IconTerminal = svg(
  <>
    <rect x="2" y="3" width="12" height="10" rx="1.5" />
    <path d="m5 6.5 2 1.5-2 1.5M8.5 10H11" />
  </>,
);
export const IconGlobe = svg(
  <>
    <circle cx="8" cy="8" r="5.5" />
    <path d="M2.5 8h11M8 2.5c1.8 1.6 2.6 3.4 2.6 5.5S9.8 11.9 8 13.5C6.2 11.9 5.4 10.1 5.4 8S6.2 4.1 8 2.5Z" />
  </>,
);
/** A checklist: the agent's plan or to-do list. */
export const IconList = svg(<path d="m2.5 4.5 1 1 1.8-2M2.5 9.5l1 1 1.8-2M8 4.5h5.5M8 9.5h5.5M8 13h5.5" />);
/** A head and shoulders with a spark: work handed to a sub-agent. */
export const IconAgent = svg(
  <>
    <circle cx="7" cy="5.5" r="2.5" />
    <path d="M2.5 13.5c.6-2.4 2.3-3.6 4.5-3.6s3.9 1.2 4.5 3.6M12.5 2v3M11 3.5h3" />
  </>,
);
/** A key cap with a slash: commands and settings. */
export const IconSlash = svg(
  <>
    <rect x="2.5" y="2.5" width="11" height="11" rx="2.2" />
    <path d="M9.3 5.2 6.7 10.8" />
  </>,
);
/** Two quote marks: put this text into the next message. */
export const IconQuote = svg(<path d="M3.5 4.5h3.5v3.5H3.5zM7 8c0 2-.9 3.2-2.6 3.7M9 4.5h3.5v3.5H9zM12.5 8c0 2-.9 3.2-2.6 3.7" />);
/** A question in a circle: ask apart from the conversation. */
export const IconAside = svg(
  <>
    <circle cx="8" cy="8" r="5.8" />
    <path d="M6.4 6.4a1.7 1.7 0 1 1 2.4 1.6c-.5.2-.8.6-.8 1.1v.4M8 11.3v.2" />
  </>,
);
/** A small sun: the computer is kept awake. */
export const IconAwake = svg(
  <>
    <circle cx="8" cy="8" r="2.6" />
    <path d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M3.6 12.4l1-1M11.4 4.6l1-1" />
  </>,
);
/** An arrow up to a bar: hand a message to the agent now, while it works ("Steer now"). */
export const IconSteer = svg(
  <>
    <path d="M2.5 8h8M7.5 4.5 11 8l-3.5 3.5" />
    <path d="M13.5 3.5v9" />
  </>,
);
/** Lines waiting their turn: the queue of messages sent while a reply is written. */
export const IconQueue = svg(
  <>
    <path d="M2.5 4h11M2.5 8h7M2.5 12h4.5" />
    <path d="m11 10.5 2 1.5-2 1.5" />
  </>,
);
/** Six dots: a handle to drag something to another place in a list. */
export const IconGrip = svg(
  <>
    <circle cx="6" cy="4" r=".6" />
    <circle cx="10" cy="4" r=".6" />
    <circle cx="6" cy="8" r=".6" />
    <circle cx="10" cy="8" r=".6" />
    <circle cx="6" cy="12" r=".6" />
    <circle cx="10" cy="12" r=".6" />
  </>,
);
/** A cat's head in a circle, like GitHub's mark, drawn in outline. */
export const IconGithub = svg(
  <>
    <circle cx="8" cy="8" r="6" />
    <path d="M6.3 13.7v-1.9a1.4 1.4 0 0 1 .4-1.1c-1.6-.2-3-.8-3-3a2.4 2.4 0 0 1 .6-1.6 2.2 2.2 0 0 1 .1-1.6s.5-.2 1.7.6a5.6 5.6 0 0 1 3 0c1.2-.8 1.7-.6 1.7-.6a2.2 2.2 0 0 1 .1 1.6 2.4 2.4 0 0 1 .6 1.6c0 2.2-1.4 2.8-3 3a1.4 1.4 0 0 1 .4 1.1v1.9" />
  </>,
);
/** A page with lines of text: a document such as a PDF. */
export const IconDocument = svg(<path d="M4 2.5h5l3 3v8H4v-11ZM9 2.5v3h3M6 8.5h4M6 11h2.5" />);
/** Rays from a point: a suggestion. */
export const IconSpark = svg(<path d="M8 2v2.5M8 11.5V14M2 8h2.5M11.5 8H14M3.8 3.8l1.7 1.7M10.5 10.5l1.7 1.7M3.8 12.2l1.7-1.7M10.5 5.5l1.7-1.7" />);

/** Two columns side by side: comparing models. */
export const IconCompare = svg(
  <>
    <rect x="2.5" y="3" width="4.5" height="10" rx="1" />
    <rect x="9" y="3" width="4.5" height="10" rx="1" />
  </>,
);
/** A git branch: a worktree session. */
export const IconBranch = svg(
  <>
    <circle cx="4.5" cy="3.5" r="1.5" />
    <circle cx="4.5" cy="12.5" r="1.5" />
    <circle cx="11.5" cy="5.5" r="1.5" />
    <path d="M4.5 5v6M11.5 7c0 2.5-2 3.5-7 4" />
  </>,
);
/** Two branches joining: merge. */
export const IconMerge = svg(
  <>
    <circle cx="4.5" cy="3.5" r="1.5" />
    <circle cx="4.5" cy="12.5" r="1.5" />
    <circle cx="11.5" cy="10.5" r="1.5" />
    <path d="M4.5 5v6M4.5 5c0 3 3 5.5 5.5 5.5" />
  </>,
);

/** An hourglass: a turn that only waits for something running in the background. */
export const IconHourglass = svg(
  <>
    <path d="M4.5 2.5h7M4.5 13.5h7" />
    <path d="M5.2 2.5c0 3 2.8 3.6 2.8 5.5s-2.8 2.5-2.8 5.5M10.8 2.5c0 3-2.8 3.6-2.8 5.5s2.8 2.5 2.8 5.5" />
  </>,
);
export const IconMic = svg(
  <>
    <rect x="5.5" y="1.5" width="5" height="8.5" rx="2.5" />
    <path d="M3 7.5a5 5 0 0 0 10 0M8 12.5v2" />
  </>,
);
