import { NextResponse } from "next/server";
import { currentTeacher, handle } from "@/lib/auth";

export const dynamic = "force-dynamic";

export async function GET() {
  return handle(async () => {
    const teacher = await currentTeacher();
    return NextResponse.json({
      teacher: teacher
        ? { id: teacher.id, name: teacher.name, email: teacher.email, created_at: teacher.created_at }
        : null,
    });
  });
}
