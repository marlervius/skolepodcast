import { NextResponse } from "next/server";
import { handle, requireCourseOwner } from "@/lib/auth";
import { getCourseInsights } from "@/lib/db";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

/** Returnerer anonym klasseromsinnsikt (lyttetall, fullføringsgrad og forvirrings-heatmap) for fagrommets eier. */
export async function GET(_request: Request, { params }: Context) {
  return handle(async () => {
    const { id } = await params;
    await requireCourseOwner(id);
    const insights = await getCourseInsights(id);
    return NextResponse.json({ insights });
  });
}
