import type { ReactNode } from "react";

/** The existing item icon doubles as a keyboard and touch accessible chat action. */
export function ChatAbout({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label="Chat about this"
      title="Chat about this"
      onClick={onClick}
      className="-m-1 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md hover:bg-panel focus-visible:outline-2 focus-visible:outline-accent"
    >
      {children}
    </button>
  );
}
