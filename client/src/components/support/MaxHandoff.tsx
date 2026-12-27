import { useState, type FormEvent } from "react";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";

export type Handoff =
  | { type: "team"; label: string; subject: string; category: string; priority: string }
  | { type: "page"; label: string; href: string };

const field = "w-full rounded border border-gray-600 bg-[#1a1a1a] px-2 py-1.5 text-sm text-white placeholder:text-gray-400";

/** The buttons under one of Max's answers, and the message form behind them. */
export function MaxHandoff({ handoffs, draft, signedIn }: { handoffs: Handoff[]; draft: string; signedIn: boolean }) {
  const [, navigate] = useLocation();
  const [writing, setWriting] = useState<Extract<Handoff, { type: "team" }> | null>(null);
  const [message, setMessage] = useState(draft);
  const [email, setEmail] = useState("");
  const [state, setState] = useState<"idle" | "sending">("idle");
  const [error, setError] = useState("");
  const [sent, setSent] = useState<{ message: string; ticketId: string | null } | null>(null);

  if (sent) {
    return (
      <div role="status" className="rounded-lg border border-green-600/60 bg-green-950/40 p-3 text-sm text-green-100">
        {sent.message}
        {sent.ticketId && (
          <button type="button" className="mt-1 block underline" onClick={() => navigate(`/support/tickets/${sent.ticketId}`)}>
            Open my ticket
          </button>
        )}
      </div>
    );
  }

  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (!writing) return;
    setState("sending");
    setError("");
    try {
      const response = await fetch("/api/assistant/team", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          message, subject: writing.subject, category: writing.category, priority: writing.priority,
          ...(signedIn ? {} : { email }),
        }),
      });
      const result = await response.json().catch(() => ({}));
      if (response.ok) setSent(result);
      else setError(result.error ?? "Your message was not sent. Please try again.");
    } catch {
      setError("Your message was not sent. Please check your connection and try again.");
    } finally {
      setState("idle");
    }
  };

  if (!writing) {
    return (
      <div className="flex flex-wrap gap-1.5">
        {handoffs.map((item) => (
          <Button key={item.label} type="button" variant="outline" size="sm"
            className="h-auto min-h-8 whitespace-normal border-cyan-500/50 bg-transparent text-xs text-cyan-200 hover:bg-cyan-500/10"
            onClick={() => (item.type === "page" ? navigate(item.href) : setWriting(item))}>
            {item.label}
          </Button>
        ))}
      </div>
    );
  }

  return (
    <form onSubmit={send} className="space-y-2 rounded-lg border border-gray-700 bg-[#252525] p-3 text-sm text-gray-100" data-testid="max-team-form">
      <p className="font-medium">{writing.subject}</p>
      {!signedIn && (
        <label className="block">Your email address
          <input type="email" required maxLength={254} autoComplete="email" value={email}
            onChange={(event) => setEmail(event.target.value)} className={field} />
        </label>
      )}
      <label className="block">Your message
        <textarea required rows={5} maxLength={5000} value={message}
          onChange={(event) => setMessage(event.target.value)} className={field} />
      </label>
      <p className="text-xs text-gray-400">Never include a password, a code or a card number.</p>
      {error && <p role="alert" className="text-red-300">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={state === "sending"}>{state === "sending" ? "Sending…" : "Send"}</Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setWriting(null)}>Cancel</Button>
      </div>
    </form>
  );
}
