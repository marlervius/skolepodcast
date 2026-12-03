import type { Course, Episode } from "./types";

/** Rømmer XML-spesialtegn trygt for RSS 2.0 / iTunes-strømmer. */
export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function guessEnclosureMime(mediaUrl: string, mediaType: Episode["media_type"]): string {
  const lower = mediaUrl.toLowerCase().split("?")[0];
  if (lower.endsWith(".m4a")) return "audio/mp4";
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  if (lower.endsWith(".wav")) return "audio/wav";
  if (lower.endsWith(".ogg")) return "audio/ogg";
  if (lower.endsWith(".aac")) return "audio/aac";
  if (lower.endsWith(".flac")) return "audio/flac";
  if (lower.endsWith(".mp4")) return "video/mp4";
  if (lower.endsWith(".webm")) return "video/webm";
  if (lower.endsWith(".mov")) return "video/quicktime";
  return mediaType === "video" ? "video/mp4" : "audio/mp4";
}

function resolveAbsoluteUrl(url: string, origin: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  return new URL(url.startsWith("/") ? url : `/${url}`, origin).href;
}

function formatItunesDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${minutes}:${String(secs).padStart(2, "0")}`;
}

/**
 * Genererer en gyldig RSS 2.0 + iTunes podkast-strøm for et fagrom,
 * slik at elever kan abonnere direkte i Apple Podcasts, Pocket Casts m.fl.
 */
export function buildCourseRssFeed(course: Course, origin: string): string {
  const cleanOrigin = origin.replace(/\/+$/, "");
  const courseLink = `${cleanOrigin}/fag/${encodeURIComponent(course.code)}`;
  const feedLink = `${courseLink}/feed.xml`;
  const coverUrl = `${cleanOrigin}/icons/icon-512.png`;
  const author = course.teacher_name || "Lytterom";
  const channelDesc =
    course.description ||
    `Podkaster og undervisningsinnhold i ${course.subject}${course.class_label ? ` (${course.class_label})` : ""} fra Lytterom.`;

  const items = [...course.topics]
    .sort((a, b) => a.sort_order - b.sort_order)
    .flatMap((topic, topicIdx) =>
      [...topic.episodes]
        .sort((a, b) => a.sort_order - b.sort_order)
        .filter((ep) => ep.media_type !== "embed" && Boolean(ep.media_url))
        .map((ep, epIdx) => ({
          ep,
          topicTitle: topic.title,
          season: topicIdx + 1,
          episodeNumber: epIdx + 1,
        })),
    );

  const itemsXml = items
    .map(({ ep, topicTitle, season, episodeNumber }) => {
      const mediaUrl = resolveAbsoluteUrl(ep.media_url, cleanOrigin);
      const mime = guessEnclosureMime(ep.media_url, ep.media_type);
      const pubDate = ep.created_at ? new Date(ep.created_at).toUTCString() : new Date().toUTCString();
      const fullDescription = [
        `Kapittel ${season}: ${topicTitle}`,
        ep.description,
        ep.study_notes ? `\nNøkkelpunkter:\n${ep.study_notes}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");

      return [
        "    <item>",
        `      <title>${escapeXml(ep.title)}</title>`,
        `      <guid isPermaLink="false">${escapeXml(`lytterom:${course.id}:${ep.id}`)}</guid>`,
        `      <link>${escapeXml(courseLink)}</link>`,
        `      <description>${escapeXml(fullDescription)}</description>`,
        `      <pubDate>${escapeXml(pubDate)}</pubDate>`,
        `      <enclosure url="${escapeXml(mediaUrl)}" length="0" type="${escapeXml(mime)}" />`,
        `      <itunes:author>${escapeXml(author)}</itunes:author>`,
        `      <itunes:summary>${escapeXml(ep.description || topicTitle)}</itunes:summary>`,
        `      <itunes:duration>${escapeXml(formatItunesDuration(ep.duration_seconds))}</itunes:duration>`,
        `      <itunes:season>${season}</itunes:season>`,
        `      <itunes:episode>${episodeNumber}</itunes:episode>`,
        "      <itunes:explicit>false</itunes:explicit>",
        "    </item>",
      ].join("\n");
    })
    .join("\n");

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom">',
    "  <channel>",
    `    <title>${escapeXml(course.title)}</title>`,
    `    <link>${escapeXml(courseLink)}</link>`,
    `    <atom:link href="${escapeXml(feedLink)}" rel="self" type="application/rss+xml" />`,
    `    <description>${escapeXml(channelDesc)}</description>`,
    "    <language>nb</language>",
    "    <generator>Lytterom</generator>",
    `    <itunes:author>${escapeXml(author)}</itunes:author>`,
    `    <itunes:subtitle>${escapeXml(course.subject + (course.class_label ? ` · ${course.class_label}` : ""))}</itunes:subtitle>`,
    `    <itunes:summary>${escapeXml(channelDesc)}</itunes:summary>`,
    `    <itunes:image href="${escapeXml(coverUrl)}" />`,
    '    <itunes:category text="Education" />',
    "    <itunes:explicit>false</itunes:explicit>",
    itemsXml,
    "  </channel>",
    "</rss>",
  ]
    .filter(Boolean)
    .join("\n");
}
