import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { cookies, headers } from "next/headers";
import { NextResponse } from "next/server";
import { checkPersistentRateLimit, courseOwner, getTeacher } from "./db";
import type { Teacher } from "./types";

export const SESSION_COOKIE = "lytterom_session";
const SESSION_DAYS = 30;
let cachedSecret: string | null = null;

/**
 * Hemmeligheten som signerer innloggingscookien. Må settes i produksjon.
 * Under utvikling lages en midlertidig nøkkel, så innloggingen varer til serveren startes på nytt.
 */
function secret() {
  if (cachedSecret) return cachedSecret;
  const configured = process.env.LYTTEROM_SECRET;
  if (configured && configured.length >= 32) return (cachedSecret = configured);
  if (process.env.NODE_ENV === "production") throw new Error("LYTTEROM_SECRET må være satt (minst 32 tegn).");
  return (cachedSecret = randomBytes(48).toString("hex"));
}

function sign(payload: string) {
  return createHmac("sha256", secret()).update(payload).digest("base64url");
}

/**
 * Lager et signert sesjonstoken med versjonsnummer (`v2.<teacherId>.<tokenVersion>.<expires>.<sig>`).
 * Når læreren bytter passord eller logger ut alle enheter økes `token_version` i databasen,
 * slik at alle gamle tokens umiddelbart blir ugyldige.
 */
export function createSessionToken(teacherId: string, tokenVersion = 1) {
  const expires = Date.now() + SESSION_DAYS * 86_400_000;
  const payload = `v2.${teacherId}.${tokenVersion}.${expires}`;
  return `${payload}.${sign(payload)}`;
}

export type ParsedSession = {
  teacherId: string;
  tokenVersion: number;
};

export function parseSessionToken(token: string | undefined): ParsedSession | null {
  if (!token) return null;
  const parts = token.split(".");
  // v2-format: v2.<teacherId>.<tokenVersion>.<expires>.<signature>
  if (parts.length === 5 && parts[0] === "v2") {
    const [, teacherId, versionStr, expires, signature] = parts;
    const payload = `v2.${teacherId}.${versionStr}.${expires}`;
    const expected = Buffer.from(sign(payload));
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
    if (!(Number(expires) > Date.now())) return null;
    const tokenVersion = Number(versionStr);
    if (!Number.isInteger(tokenVersion) || tokenVersion < 1) return null;
    return { teacherId, tokenVersion };
  }
  // Bakoverkompatibelt v1-format: <teacherId>.<expires>.<signature> (gyldig kun for token_version === 1)
  if (parts.length === 3) {
    const [teacherId, expires, signature] = parts;
    const expected = Buffer.from(sign(`${teacherId}.${expires}`));
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
    if (!(Number(expires) > Date.now())) return null;
    return { teacherId, tokenVersion: 1 };
  }
  return null;
}

export function readSessionToken(token: string | undefined): string | null {
  return parseSessionToken(token)?.teacherId ?? null;
}

function isTrustedCookieContext(reqHeaders: Headers): boolean {
  const secFetchSite = reqHeaders.get("sec-fetch-site");
  if (secFetchSite === "cross-site") return false;

  const origin = reqHeaders.get("origin");
  if (!origin) return true;
  if (origin === "null") return false;

  const expectedHost = (reqHeaders.get("x-forwarded-host") || reqHeaders.get("host") || "")
    .split(",")[0]
    ?.trim()
    .toLowerCase();
  if (!expectedHost) return false;

  try {
    return new URL(origin).host.toLowerCase() === expectedHost;
  } catch {
    return false;
  }
}

async function resolveTeacherFromToken(token: string | undefined): Promise<Teacher | null> {
  const parsed = parseSessionToken(token);
  if (!parsed) return null;
  const teacher = await getTeacher(parsed.teacherId);
  if (!teacher) return null;
  const currentVersion = teacher.token_version ?? 1;
  if (parsed.tokenVersion !== currentVersion) return null;
  return teacher;
}

export async function currentTeacher(): Promise<Teacher | null> {
  const reqHeaders = await headers();
  const authHeader = reqHeaders.get("authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return resolveTeacherFromToken(authHeader.slice(7).trim());
  }

  if (!isTrustedCookieContext(reqHeaders)) return null;

  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  return resolveTeacherFromToken(token);
}

export function setSessionCookie(response: NextResponse, teacherId: string, tokenVersion = 1) {
  response.cookies.set(SESSION_COOKIE, createSessionToken(teacherId, tokenVersion), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_DAYS * 86_400,
  });
  return response;
}

export function clearSessionCookie(response: NextResponse) {
  response.cookies.set(SESSION_COOKIE, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 0,
  });
  return response;
}

/* ---------- Begrensning av forsøk (persistent i Supabase + minne-reserve) ---------- */

const attempts = new Map<string, { count: number; reset: number }>();

/** Klientens IP-adresse slik Vercel oppgir den. */
export function clientIp(request: Request) {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || request.headers.get("x-real-ip") || "ukjent";
}

function throwRateLimit(retryAfterMs: number): never {
  const minutes = Math.max(1, Math.ceil(retryAfterMs / 60_000));
  throw new HttpError(429, `For mange forsøk. Vent ${minutes} ${minutes === 1 ? "minutt" : "minutter"} og prøv igjen.`);
}

/** Synkron minne-begrenser (reserve dersom Supabase-funksjonen ikke er kjørt ennå). */
export function limitAttempts(key: string, max: number, windowMs: number) {
  const now = Date.now();
  if (attempts.size > 5000) for (const [k, v] of attempts) if (v.reset <= now) attempts.delete(k);
  const entry = attempts.get(key);
  if (!entry || entry.reset <= now) {
    attempts.set(key, { count: 1, reset: now + windowMs });
    return;
  }
  entry.count++;
  if (entry.count > max) {
    throwRateLimit(entry.reset - now);
  }
}

/**
 * Persistent rate-limiting på tvers av alle serverless-instanser via Supabase.
 * Faller smidig tilbake til minne-begrenseren dersom `rate_limits`-tabellen ennå ikke er opprettet.
 */
export async function limitAttemptsPersistent(key: string, max: number, windowMs: number) {
  const persistent = await checkPersistentRateLimit(key, max, windowMs);
  if (persistent) {
    if (!persistent.allowed) throwRateLimit(persistent.retryAfterMs);
    return;
  }
  limitAttempts(key, max, windowMs);
}

/* ---------- Felles hjelpere for API-rutene ---------- */

export function jsonError(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function requireTeacher() {
  const teacher = await currentTeacher();
  if (!teacher) throw new HttpError(401, "Du må logge inn for å gjøre dette.");
  return teacher;
}

/** Sikrer at innlogget lærer eier fagrommet. */
export async function requireCourseOwner(courseId: string) {
  const teacher = await requireTeacher();
  const owner = await courseOwner(courseId);
  if (!owner) throw new HttpError(404, "Fant ikke fagrommet.");
  if (owner !== teacher.id) throw new HttpError(403, "Du har ikke tilgang til dette fagrommet.");
  return teacher;
}

/** Kjører en API-handler og gjør kjente feil om til JSON-svar. */
export async function handle(work: () => Promise<Response>) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof HttpError) return jsonError(error.message, error.status);
    console.error(error);
    return jsonError("Noe gikk galt på serveren. Prøv igjen.", 500);
  }
}

export async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? body as Record<string, unknown> : {};
  } catch {
    throw new HttpError(400, "Ugyldig forespørsel.");
  }
}

export function text(value: unknown, max: number) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}
