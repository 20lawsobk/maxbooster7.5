import { useState, type FormEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";

const field = "mt-1 w-full rounded border border-gray-300 bg-white px-3 py-2 text-gray-900 dark:border-gray-600 dark:bg-gray-800 dark:text-white";

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="block text-sm font-medium text-gray-800 dark:text-gray-200">{label}{children}</label>;
}

const statements = [
  ["goodFaithStatement", "I believe in good faith that this use is not allowed by the copyright owner, their agent, or the law."],
  ["accuracyStatement", "The information in this notice is accurate."],
  ["perjuryStatement", "Under penalty of perjury, I am the copyright owner or allowed to act for the owner."],
] as const;

/** The last part of a Max Booster link names the song, beat or page it shows. */
export function contentIdFromLink(link: string): string {
  try {
    const parts = new URL(link).pathname.split("/").filter(Boolean);
    return decodeURIComponent(parts.at(-1) ?? "") || link.slice(0, 500);
  } catch {
    return link.slice(0, 500);
  }
}

/** Files a copyright notice through /api/dmca/notice. No account needed. */
export function CopyrightNoticeForm() {
  const [state, setState] = useState<"idle" | "sending">("idle");
  const [error, setError] = useState("");
  const [number, setNumber] = useState<string | null>(null);

  if (number) {
    return (
      <p role="status" className="rounded-lg bg-green-50 p-4 text-green-900 dark:bg-green-950 dark:text-green-100">
        Your notice is recorded. Please keep this number: <strong className="break-all">{number}</strong>
      </p>
    );
  }

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? "").trim();
    setState("sending");
    setError("");
    try {
      const response = await fetch("/api/dmca/notice", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          type: "takedown",
          contentId: contentIdFromLink(text("infringingUrl")),
          contentType: text("contentType"),
          infringingUrl: text("infringingUrl"),
          originalWorkUrl: text("originalWorkUrl"),
          originalWorkDescription: text("originalWorkDescription"),
          claimantName: text("claimantName"),
          claimantEmail: text("claimantEmail"),
          claimantAddress: text("claimantAddress"),
          claimantPhone: text("claimantPhone") || undefined,
          signature: text("signature"),
          ...Object.fromEntries(statements.map(([name]) => [name, form.get(name) === "on"])),
        }),
      });
      const result = await response.json().catch(() => ({}));
      if (response.ok && result.notice?.id) setNumber(String(result.notice.id));
      else setError(response.status === 429 ? "Too many notices from this connection. Please try again in an hour."
        : "Your notice was not recorded. Please check each field, especially the links, and try again.");
    } catch {
      setError("Your notice was not recorded. Please check your connection and try again.");
    } finally {
      setState("idle");
    }
  };

  return (
    <form onSubmit={submit} className="space-y-4" data-testid="copyright-notice-form">
      <Field label="Link to the copy on Max Booster"><input name="infringingUrl" type="url" required maxLength={2000} className={field} /></Field>
      <Field label="What is it?">
        <select name="contentType" className={field}>
          <option value="track">Song or beat</option>
          <option value="artwork">Artwork</option>
          <option value="video">Video</option>
          <option value="other">Something else</option>
        </select>
      </Field>
      <Field label="Link to your original work"><input name="originalWorkUrl" type="url" required maxLength={2000} className={field} /></Field>
      <Field label="Describe your work (title, artist, year)"><textarea name="originalWorkDescription" rows={3} maxLength={5000} className={field} /></Field>
      <Field label="Your full name"><input name="claimantName" required maxLength={500} autoComplete="name" className={field} /></Field>
      <Field label="Your email address"><input name="claimantEmail" type="email" required maxLength={254} autoComplete="email" className={field} /></Field>
      <Field label="Your postal address"><textarea name="claimantAddress" rows={2} required maxLength={1000} autoComplete="street-address" className={field} /></Field>
      <Field label="Your phone number"><input name="claimantPhone" type="tel" maxLength={50} autoComplete="tel" className={field} /></Field>
      {statements.map(([name, label]) => (
        <label key={name} className="flex gap-3 text-sm text-gray-800 dark:text-gray-200">
          <input name={name} type="checkbox" required className="mt-1" />
          <span>{label}</span>
        </label>
      ))}
      <Field label="Signature (type your full name)"><input name="signature" required maxLength={500} className={field} /></Field>
      {error && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{error}</p>}
      <Button type="submit" disabled={state === "sending"}>{state === "sending" ? "Sending…" : "Send notice"}</Button>
    </form>
  );
}
