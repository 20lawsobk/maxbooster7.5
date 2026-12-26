/** Row checks shared by bulk /validate and /schedule. Pure. */
export interface BulkRow {
  platform: string;
  content: string;
  scheduledAt?: string;
}
export interface BulkIssue {
  index: number;
  field: string;
  message: string;
}

export const PLATFORM_LIMITS: Readonly<Record<string, number>> = {
  twitter: 280,
  threads: 500,
  instagram: 2200,
  tiktok: 2200,
  linkedin: 3000,
  youtube: 5000,
  facebook: 63206,
};

export function checkBulkPosts(
  posts: readonly BulkRow[],
  now = Date.now(),
): { errors: BulkIssue[]; warnings: Array<Omit<BulkIssue, "field">> } {
  const errors: BulkIssue[] = [];
  const warnings: Array<Omit<BulkIssue, "field">> = [];
  posts.forEach((post, index) => {
    const platform = post.platform.trim().toLowerCase();
    const limit = Object.hasOwn(PLATFORM_LIMITS, platform)
      ? PLATFORM_LIMITS[platform]
      : undefined;
    if (!limit)
      errors.push({
        index,
        field: "platform",
        message: `Platform must be one of: ${Object.keys(PLATFORM_LIMITS).join(", ")}`,
      });
    if (!post.content.trim())
      errors.push({ index, field: "content", message: "Content is required" });
    else if (limit && post.content.length > limit)
      errors.push({
        index,
        field: "content",
        message: `Content exceeds the ${limit} character limit for ${platform}`,
      });
    if (post.scheduledAt === undefined) return;
    const at = Date.parse(post.scheduledAt);
    if (Number.isNaN(at))
      errors.push({ index, field: "scheduledAt", message: "Invalid date" });
    else if (at < now)
      errors.push({
        index,
        field: "scheduledAt",
        message: "Scheduled time must be in the future",
      });
    else if (at - now < 5 * 60_000)
      warnings.push({ index, message: "Less than 5 minutes from now" });
  });
  return { errors, warnings };
}

/** A batch's progress is read from its posts, so it can never drift from them. */
export function summarizeBatch(
  stored: string | null,
  statuses: readonly (string | null)[],
) {
  const count = (...names: string[]) =>
    statuses.filter((status) => names.includes(status ?? "")).length;
  const successfulPosts = count("published", "completed");
  const failedPosts = count("failed", "partially_failed");
  const cancelledPosts = count("cancelled");
  const processedPosts = successfulPosts + failedPosts + cancelledPosts;
  const done = statuses.length > 0 && processedPosts === statuses.length;
  return {
    totalPosts: statuses.length,
    processedPosts,
    successfulPosts,
    failedPosts,
    cancelledPosts,
    status:
      stored === "cancelled" ? "cancelled" : done ? "completed" : "processing",
  };
}
