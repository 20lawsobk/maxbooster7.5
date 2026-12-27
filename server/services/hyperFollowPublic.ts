/**
 * What visitors of a pre-save page may see and change.
 *
 * A campaign row also holds the owner's id, the statistics and the fans' email
 * addresses. None of that may reach the public page, so the public view is
 * built field by field instead of removing private fields from the row.
 */
type Links = Record<string, any>;

export const MAX_FAN_EMAILS = 50_000;

/** Only ordinary web links: never "javascript:" or other schemes. */
export function webLink(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

const text = (value: unknown, limit: number) => (typeof value === "string" ? value.slice(0, limit) : "");
const color = (value: unknown, fallback: string) =>
  typeof value === "string" && /^#[0-9a-f]{3,8}$/i.test(value) ? value : fallback;

export function publicCampaign(page: { title: string; slug: string; imageUrl?: string | null; links?: unknown }) {
  const links = (page.links ?? {}) as Links;
  const image = page.imageUrl ?? null;
  return {
    title: page.title,
    slug: page.slug,
    imageUrl: image && (/^\/(?!\/)/.test(image) ? image : webLink(image)),
    artistName: text(links.artistName, 200),
    description: text(links.description, 5_000),
    collectEmails: links.collectEmails === true,
    platforms: (Array.isArray(links.platforms) ? links.platforms : [])
      .filter((item: Links) => item?.enabled && typeof item.id === "string")
      .map((item: Links) => ({ id: item.id as string, name: text(item.name, 100), url: webLink(item.url) })),
    socialLinks: (Array.isArray(links.socialLinks) ? links.socialLinks : [])
      .map((item: Links) => ({ platform: text(item?.platform, 50), url: webLink(item?.url) }))
      .filter((item: { url: string | null }) => item.url !== null),
    theme: {
      primaryColor: color(links.theme?.primaryColor, "#6366f1"),
      backgroundColor: color(links.theme?.backgroundColor, "#1e1b4b"),
      textColor: color(links.theme?.textColor, "#ffffff"),
      buttonStyle: ["rounded", "square", "pill"].includes(links.theme?.buttonStyle) ? links.theme.buttonStyle as string : "rounded",
    },
  };
}

export interface CampaignVisit {
  eventType: "pageView" | "preSave" | "emailSignup" | "platformClick";
  platform?: string;
  email?: string;
}

/** The campaign's data after one visit. Repeats and unknown platforms change nothing. */
export function applyVisit(stored: unknown, visit: CampaignVisit): Links {
  const links = { ...((stored ?? {}) as Links) };
  const analytics = { pageViews: 0, preSaves: 0, emailSignups: 0, platformClicks: {}, ...links.analytics };
  if (visit.eventType === "pageView") analytics.pageViews += 1;
  if (visit.eventType === "preSave") analytics.preSaves += 1;
  if (visit.eventType === "platformClick" &&
    (links.platforms ?? []).some((item: Links) => item?.enabled && item.id === visit.platform)) {
    analytics.platformClicks = { ...analytics.platformClicks, [visit.platform!]: (analytics.platformClicks[visit.platform!] ?? 0) + 1 };
  }
  if (visit.eventType === "emailSignup" && visit.email && links.collectEmails === true) {
    const email = visit.email.trim().toLowerCase();
    const list: string[] = links.emailList ?? [];
    if (!list.some((item) => item.toLowerCase() === email) && list.length < MAX_FAN_EMAILS) {
      links.emailList = [...list, email];
      analytics.emailSignups += 1;
    }
  }
  return { ...links, analytics };
}

/** The owner's view: the row plus the numbers and fan emails its screens show. */
export function ownerCampaign<T extends { slug: string; links?: unknown }>(page: T, origin: string) {
  const links = (page.links ?? {}) as Links;
  const analytics = links.analytics ?? {};
  return {
    ...page,
    releaseId: (links.releaseId as string | undefined) ?? null,
    url: `${origin}/pre-save/${encodeURIComponent(page.slug)}`,
    isActive: true,
    pageViews: Number(analytics.pageViews) || 0,
    preSaves: Number(analytics.preSaves) || 0,
    clicks: Object.values(analytics.platformClicks ?? {}).reduce((sum: number, count) => sum + (Number(count) || 0), 0),
    collectEmails: links.collectEmails === true,
    fanEmails: (links.emailList as string[] | undefined) ?? [],
  };
}

/** Totals for all of an artist's pages. A visitor "converts" by opening a music link or signing up. */
export function campaignTotals(pages: ReturnType<typeof ownerCampaign>[]) {
  const total = (pick: (page: (typeof pages)[number]) => number) => pages.reduce((sum, page) => sum + pick(page), 0);
  const views = total((page) => page.pageViews);
  const clicks = total((page) => page.clicks);
  const actions = clicks + total((page) => page.fanEmails.length);
  const platforms = new Map<string, number>();
  for (const page of pages) {
    const counts = ((page as { links?: unknown }).links as Links | undefined)?.analytics?.platformClicks ?? {};
    for (const [name, count] of Object.entries(counts)) platforms.set(name, (platforms.get(name) ?? 0) + (Number(count) || 0));
  }
  return {
    totalClicks: clicks,
    totalPresaves: total((page) => page.preSaves),
    conversionRate: views > 0 ? Math.min(100, (actions / views) * 100) : 0,
    topPlatforms: [...platforms].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([platform, count]) => ({ platform, clicks: count })),
  };
}
