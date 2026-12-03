import { NextResponse } from "next/server";
import { handle, HttpError, limitAttemptsPersistent, readJson, requireTeacher, setSessionCookie } from "@/lib/auth";
import { findTeacherWithPasswordById, updateTeacherPassword } from "@/lib/db";
import { hashPassword, verifyPassword } from "@/lib/password";

/** Lar innlogget lærer bytte passord og tilbakekaller samtidig alle gamle sesjoner og utvidelsesnøkler. */
export async function POST(request: Request) {
  return handle(async () => {
    const teacher = await requireTeacher();
    await limitAttemptsPersistent(`password:${teacher.id}`, 10, 15 * 60_000);

    const body = await readJson(request);
    const currentPassword = typeof body.current_password === "string" ? body.current_password.slice(0, 200) : "";
    const nextPassword = typeof body.new_password === "string" ? body.new_password : "";

    if (!currentPassword) throw new HttpError(400, "Skriv inn nåværende passord.");
    if (nextPassword.length < 8) throw new HttpError(400, "Det nye passordet må ha minst 8 tegn.");
    if (nextPassword.length > 200) throw new HttpError(400, "Passordet er for langt.");

    const record = await findTeacherWithPasswordById(teacher.id);
    if (!record || !(await verifyPassword(currentPassword, record.password_hash))) {
      throw new HttpError(401, "Nåværende passord er feil.");
    }

    const nextVersion = await updateTeacherPassword(teacher.id, await hashPassword(nextPassword));
    return setSessionCookie(NextResponse.json({ ok: true }), teacher.id, nextVersion);
  });
}
