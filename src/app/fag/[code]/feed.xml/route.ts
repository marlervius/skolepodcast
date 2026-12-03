import { getCourseByCode } from "@/lib/db";
import { buildCourseRssFeed } from "@/lib/rss";
import { normalizeCode, toPublicCourse } from "@/lib/types";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ code: string }> };

/** Privat podkast-RSS-strøm for et fagrom (støttes av Apple Podcasts, Pocket Casts m.fl.). */
export async function GET(request: Request, { params }: Context) {
  const { code: rawCode } = await params;
  const code = normalizeCode(decodeURIComponent(rawCode));
  if (!code) return new Response("Ugyldig klassekode", { status: 400 });

  const course = await getCourseByCode(code);
  if (!course) return new Response("Fant ikke fagrommet", { status: 404 });

  const url = new URL(request.url);
  const xml = buildCourseRssFeed(toPublicCourse(course), url.origin);

  return new Response(xml, {
    status: 200,
    headers: {
      "Content-Type": "application/rss+xml; charset=utf-8",
      "Cache-Control": "public, max-age=300",
    },
  });
}
