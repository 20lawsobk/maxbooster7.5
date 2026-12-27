import { useEffect, type ReactNode } from "react";

/**
 * Max, the built-in assistant, is the way to reach support. Any link or button
 * can open the chat with openMax("a question"). Links also work on their own:
 * /help?ask=... opens the chat when the page loads.
 */
type Listener = (question: string, details: string) => void;
let listener: Listener | null = null;
let waiting: [question: string, details: string] | null = null;

/** `details` is ready-made text for a message to the team, such as an error report. */
export function openMax(question = "", details = ""): void {
  if (listener) listener(question, details);
  else waiting = [question, details]; // the chat loads after the page and picks this up
}

export function maxHref(question = ""): string {
  return `/help?ask=${encodeURIComponent(question)}`;
}

/** Used by the chat window itself. */
export function useMaxOpener(open: Listener): void {
  useEffect(() => {
    listener = open;
    const address = new URLSearchParams(window.location.search).get("ask");
    if (waiting) open(...waiting);
    else if (address !== null) {
      open(address.slice(0, 300), "");
      window.history.replaceState(window.history.state, "", window.location.pathname);
    }
    waiting = null;
    return () => {
      listener = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

export function AskMax({ question, className, children = "Max, our assistant" }: {
  question?: string;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <a
      href={maxHref(question)}
      className={className}
      onClick={(event) => {
        event.preventDefault();
        openMax(question);
      }}
    >
      {children}
    </a>
  );
}
