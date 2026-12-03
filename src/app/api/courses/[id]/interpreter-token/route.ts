import { Modality } from "@google/genai";
import { NextResponse } from "next/server";
import { clientIp, handle, HttpError, limitAttemptsPersistent, readJson, text } from "@/lib/auth";
import { getCourse, getCourseSummaryByCode } from "@/lib/db";
import { createLiveEphemeralToken, GEMINI_LIVE_TRANSLATE_MODEL, mapGeminiError } from "@/lib/gemini";
import { normalizeCode } from "@/lib/types";

export const maxDuration = 30;

const INTERPRETER_LANGUAGES: ReadonlyArray<{ code: string; label: string; native: string }> = [
  { code: "uk", label: "Ukrainsk", native: "Українська" },
  { code: "ar", label: "Arabisk", native: "العربية" },
  { code: "pl", label: "Polsk", native: "Polski" },
  { code: "so", label: "Somali", native: "Soomaali" },
  { code: "en", label: "Engelsk", native: "English" },
  { code: "fa", label: "Persisk / Dari", native: "فارسی / دری" },
  { code: "ti", label: "Tigrinja", native: "ትግርኛ" },
  { code: "tr", label: "Tyrkisk", native: "Türkçe" },
  { code: "es", label: "Spansk", native: "Español" },
  { code: "de", label: "Tysk", native: "Deutsch" },
  { code: "fr", label: "Fransk", native: "Français" },
  { code: "nb", label: "Norsk (bokmål)", native: "Norsk" },
];

const VALID_CODES = new Set(INTERPRETER_LANGUAGES.map((l) => l.code));

type Context = { params: Promise<{ id: string }> };

/**
 * Utsteder et kortlevd, låst engangstoken for «Live klasseromstolk» (Gemini Live Translate).
 * Tar imot enten fagrommets ID eller klassekode. Elever trenger ingen innlogging.
 */
export async function POST(request: Request, { params }: Context) {
  return handle(async () => {
    const { id: rawIdOrCode } = await params;
    const ip = clientIp(request);
    await limitAttemptsPersistent(`interpreter-ip:${ip}`, 15, 60 * 60_000);

    const decoded = decodeURIComponent(rawIdOrCode);
    const course = (await getCourseSummaryByCode(normalizeCode(decoded))) || (await getCourse(decoded));
    if (!course) throw new HttpError(404, "Fant ikke fagrommet.");
    if (course.allow_live_voice === false) {
      throw new HttpError(403, "Læreren har skrudd av stemmeveileder og live tolk i dette fagrommet.");
    }

    const body = await readJson(request).catch(() => ({} as Record<string, unknown>));
    const targetLanguage = text(body.target_language, 12).toLowerCase() || "uk";
    if (!VALID_CODES.has(targetLanguage)) {
      throw new HttpError(400, "Språket støttes ikke ennå.");
    }

    const langObj = INTERPRETER_LANGUAGES.find((l) => l.code === targetLanguage)!;
    const contextHint = `Du tolker undervisning i faget ${course.subject}${course.class_label ? ` (${course.class_label})` : ""} — fagrommet «${course.title}» — til ${langObj.label}. Oversett naturlig, tydelig og nøyaktig for en elev i klasserommet, og bevar viktige fagbegreper presist.`;

    try {
      const expireTime = new Date(Date.now() + 10 * 60_000).toISOString();
      const newSessionExpireTime = new Date(Date.now() + 60_000).toISOString();

      const token = await createLiveEphemeralToken({
        uses: 1,
        expireTime,
        newSessionExpireTime,
        liveConnectConstraints: {
          model: GEMINI_LIVE_TRANSLATE_MODEL,
          config: {
            responseModalities: [Modality.AUDIO],
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            systemInstruction: {
              parts: [{ text: contextHint }],
            },
            translationConfig: {
              targetLanguageCode: targetLanguage,
              echoTargetLanguage: true,
            },
          },
        },
      });

      return NextResponse.json({
        token,
        model: GEMINI_LIVE_TRANSLATE_MODEL,
        target_language: targetLanguage,
        max_seconds: 600,
        expires_at: expireTime,
        setup: {
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          generationConfig: {
            responseModalities: ["AUDIO"],
            translationConfig: {
              targetLanguageCode: targetLanguage,
              echoTargetLanguage: true,
            },
          },
        },
      });
    } catch (error) {
      mapGeminiError(error);
    }
  });
}
