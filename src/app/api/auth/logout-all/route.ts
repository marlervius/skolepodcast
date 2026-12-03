import { NextResponse } from "next/server";
import { clearSessionCookie, handle, requireTeacher } from "@/lib/auth";
import { bumpTeacherTokenVersion } from "@/lib/db";

/** Logger ut alle enheter og tilbakekaller alle utstedte tilkoblingsnøkler til Chrome-utvidelsen. */
export async function POST() {
  return handle(async () => {
    const teacher = await requireTeacher();
    await bumpTeacherTokenVersion(teacher.id);
    return clearSessionCookie(NextResponse.json({ ok: true }));
  });
}
