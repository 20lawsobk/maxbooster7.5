/**
 * How customers reach support. The address comes from the SUPPORT_EMAIL setting
 * when the site is built; without one, every link leads to the Help page.
 */
export function supportEmail(): string {
  return (import.meta.env.VITE_SUPPORT_EMAIL ?? "").trim();
}

export function supportHref(subject?: string): string {
  const address = supportEmail();
  if (!address) return "/help";
  return `mailto:${address}${subject ? `?subject=${encodeURIComponent(subject)}` : ""}`;
}

export function supportLabel(): string {
  return supportEmail() || "our Help page";
}

export function SupportLink({ subject, className }: { subject?: string; className?: string }) {
  return (
    <a href={supportHref(subject)} className={className}>
      {supportLabel()}
    </a>
  );
}
