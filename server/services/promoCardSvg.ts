/**
 * Layout for release promo cards. Kept free of image libraries so the geometry,
 * escaping and colour handling can be tested without a native renderer.
 */

export interface PromoCardOptions {
  width: number;
  height: number;
  backgroundColor: string;
  textColor: string;
  accentColor: string;
  artistName: string;
  trackTitle: string;
  releaseDate?: string;
  customText?: string | null;
  coverArtUrl?: string | null;
}

export interface ArtworkBox {
  left: number;
  top: number;
  size: number;
}

const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** Colours come from the request body and are written into SVG attributes. */
export function safeColor(value: unknown, fallback: string): string {
  return typeof value === "string" && HEX_COLOR.test(value) ? value : fallback;
}

export function escapeXml(text: string): string {
  return text
    // Control characters are illegal in XML and make the renderer reject the file.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function wrapLines(
  text: string,
  maxChars: number,
  maxLines: number,
): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";
  for (const original of words) {
    let word = original;
    while ([...word].length > maxChars) {
      if (current) {
        lines.push(current);
        current = "";
      }
      lines.push([...word].slice(0, maxChars).join(""));
      word = [...word].slice(maxChars).join("");
    }
    const candidate = current ? `${current} ${word}` : word;
    if ([...candidate].length <= maxChars) current = candidate;
    else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  const last = [...kept[maxLines - 1]].slice(0, Math.max(1, maxChars - 1));
  kept[maxLines - 1] = `${last.join("").trimEnd()}…`;
  return kept;
}

const isWide = (width: number, height: number) => width > height * 1.2;

export function promoCardArtworkBox(width: number, height: number): ArtworkBox {
  const margin = Math.round(Math.min(width, height) * 0.08);
  if (isWide(width, height)) {
    return { left: margin, top: margin, size: height - margin * 2 };
  }
  const size = Math.round(
    Math.min(width - margin * 2, height * (height > width * 1.4 ? 0.5 : 0.56)),
  );
  return { left: Math.round((width - size) / 2), top: margin, size };
}

export function buildPromoCardSvg(
  options: PromoCardOptions,
  { hasArtwork }: { hasArtwork: boolean },
): string {
  const { width, height } = options;
  const background = safeColor(options.backgroundColor, "#1a1a2e");
  const text = safeColor(options.textColor, "#ffffff");
  const accent = safeColor(options.accentColor, "#4ecdc4");
  const box = promoCardArtworkBox(width, height);
  const wide = isWide(width, height);
  const margin = box.top;

  const textLeft = wide ? box.left + box.size + margin : margin;
  const textWidth = width - textLeft - margin;
  const textTop = wide ? margin : box.top + box.size + Math.round(margin * 0.7);
  const available = height - textTop - margin;

  const details = [options.artistName, options.releaseDate]
    .filter(Boolean)
    .join("  ·  ");

  // Shrink the type until the whole text block fits the space beside or below
  // the artwork; long titles must not run off the card.
  let unit = Math.min(textWidth / 11, available / 4);
  let blocks: Array<{ line: string; size: number; color: string; bold: boolean }> = [];
  for (let attempt = 0; attempt < 16; attempt++) {
    const chars = (size: number) => Math.max(4, Math.floor(textWidth / (size * 0.62)));
    const titleSize = unit;
    const bodySize = Math.max(14, unit * 0.46);
    blocks = [
      ...wrapLines(options.trackTitle, chars(titleSize), 3).map((line) => ({
        line, size: titleSize, color: text, bold: true,
      })),
      ...wrapLines(details, chars(bodySize), 2).map((line) => ({
        line, size: bodySize, color: accent, bold: false,
      })),
      ...wrapLines(options.customText ?? "", chars(bodySize * 0.9), 3).map((line) => ({
        line, size: bodySize * 0.9, color: text, bold: false,
      })),
    ];
    const total = blocks.reduce((sum, block) => sum + block.size * 1.3, 0);
    if (total <= available) break;
    unit *= 0.88;
  }

  const blockHeight = blocks.reduce((sum, block) => sum + block.size * 1.3, 0);
  let y = textTop + Math.max(0, (available - blockHeight) / 2);
  const lines = blocks
    .map((block) => {
      y += block.size * 1.3;
      return `<text x="${textLeft}" y="${(y - block.size * 0.3).toFixed(1)}" font-family="Inter, DejaVu Sans, Arial, sans-serif" font-size="${block.size.toFixed(1)}" font-weight="${block.bold ? 700 : 400}" fill="${block.color}">${escapeXml(block.line)}</text>`;
    })
    .join("");

  const initial = escapeXml([...options.artistName.trim()][0]?.toUpperCase() ?? "");
  const placeholder = hasArtwork
    ? ""
    : `<rect x="${box.left}" y="${box.top}" width="${box.size}" height="${box.size}" fill="${accent}"/>` +
      `<text x="${box.left + box.size / 2}" y="${box.top + box.size * 0.68}" text-anchor="middle" font-family="Inter, DejaVu Sans, Arial, sans-serif" font-size="${box.size * 0.55}" font-weight="700" fill="${background}">${initial}</text>`;

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<rect width="${width}" height="${height}" fill="${background}"/>${placeholder}${lines}</svg>`
  );
}
