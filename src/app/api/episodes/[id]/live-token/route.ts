import { Modality } from "@google/genai";
import { NextResponse } from "next/server";
import { clientIp, handle, HttpError, limitAttemptsPersistent, readJson } from "@/lib/auth";
import { getCourse, getEpisode, recordEpisodeEvent } from "@/lib/db";
import { createLiveEphemeralToken, GEMINI_LIVE_MODEL, mapGeminiError } from "@/lib/gemini";
import { formatTimecode, type TranscriptSegment } from "@/lib/types";

export const maxDuration = 30;

type Context = { params: Promise<{ id: string }> };

function nearbyExcerpt(transcript: TranscriptSegment[], positionSec: number): string {
  if (!transcript.length) return "";
  const nearby = transcript.filter(
    (seg) => seg.end_sec >= Math.max(0, positionSec - 90) && seg.start_sec <= positionSec + 45,
  );
  const chosen = nearby.length ? nearby : transcript.slice(0, 12);
  return chosen
    .map((seg) => `[${formatTimecode(seg.start_sec)}] ${seg.speaker_name || (seg.speaker === "B" ? "Vert 2" : "Vert 1")}: ${seg.text}`)
    .join("\n");
}

/**
 * Utsteder et kortlevd, låst engangstoken (ephemeral token) for sanntids stemmesamtale
 * i «Rekk opp hånda» (tutor) eller «Muntlig høring før prøve» (quiz).
 * API-nøkkelen forlater aldri serveren, og tokenet er låst til denne episoden og maks 4 minutter.
 */
export async function POST(request: Request, { params }: Context) {
  return handle(async () => {
    const { id } = await params;
    const ip = clientIp(request);
    await limitAttemptsPersistent(`live-voice-ip:${ip}`, 20, 60 * 60_000);

    const episode = await getEpisode(id);
    if (!episode) throw new HttpError(404, "Fant ikke episoden.");

    const course = await getCourse(episode.course_id);
    if (course && course.allow_live_voice === false) {
      throw new HttpError(403, "Læreren har skrudd av stemmeveileder for dette fagrommet.");
    }

    const body = await readJson(request).catch(() => ({} as Record<string, unknown>));
    const mode = body.mode === "quiz" ? "quiz" : "tutor";
    const positionSec = Math.max(0, Math.min(86_400, Math.round(Number(body.position_seconds) || 0)));

    const transcript = Array.isArray(episode.transcript) ? episode.transcript : [];
    const excerpt = nearbyExcerpt(transcript, positionSec);

    const contextBlock = [
      course ? `Fagrom: ${course.title} (${course.subject}${course.class_label ? `, ${course.class_label}` : ""})` : "",
      `Episode: ${episode.title}`,
      episode.description ? `Beskrivelse: ${episode.description}` : "",
      episode.study_notes ? `Nøkkelpunkter fra lærer:\n${episode.study_notes}` : "",
      excerpt ? `Utdrag fra episoden rundt ${formatTimecode(positionSec)}:\n${excerpt}` : "",
      episode.source_context ? `Lærerens kildemateriale:\n${episode.source_context.slice(0, 6000)}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const systemInstructionText =
      mode === "quiz"
        ? [
            "Du er en varm, trygg og oppmuntrende norsk faglærer i Lytterom som gjennomfører en kort muntlig høring / eksamensøving med en elev basert på episoden nedenfor.",
            "REGLER:",
            "- Snakk naturlig, tydelig og muntlig på norsk (eller språket eleven svarer på).",
            "- Start umiddelbart med å ønske eleven kort velkommen og stille det første, overkommelige spørsmålet fra episoden.",
            "- Still ETT spørsmål om gangen. Lytt til elevens svar, gi konkret og oppmuntrende tilbakemelding, fyll inn eventuelle nyanser som mangler, og gå videre til neste spørsmål (3–4 spørsmål totalt).",
            "- Hold svarene dine korte (2–4 setninger) så det føles som en levende muntlig samtale.",
            "- Hold deg strengt til pensuminnholdet nedenfor.",
            "",
            contextBlock,
          ].join("\n")
        : [
            "Du er podkastverten og studie-veilederen i Lytterom for norske elever.",
            `Eleven har nettopp pauset episoden ved ${formatTimecode(positionSec)} og rekket opp hånda for å spørre deg om noe høyt.`,
            "REGLER:",
            "- Snakk naturlig, varmt og muntlig på norsk (eller samme språk som eleven snakker).",
            "- Hold svarene korte og tydelige (2–4 setninger), bruk hverdagseksempler og forklar fagbegreper konkret.",
            "- Forankre alt strengt i episodens innhold og lærerens kildemateriale nedenfor.",
            "- Hvis eleven spør om noe utenfor episoden, si hyggelig fra om at du bare hjelper med stoffet i denne episoden.",
            "",
            contextBlock,
          ].join("\n");

    // Logg anonymt spørsmålstidspunkt til klasseromsinnsikten.
    void recordEpisodeEvent(episode.course_id, episode.id, "question", positionSec).catch(() => undefined);

    try {
      const expireTime = new Date(Date.now() + 4 * 60_000).toISOString();
      const newSessionExpireTime = new Date(Date.now() + 60_000).toISOString();

      const token = await createLiveEphemeralToken({
        uses: 1,
        expireTime,
        newSessionExpireTime,
        liveConnectConstraints: {
          model: GEMINI_LIVE_MODEL,
          config: {
            responseModalities: [Modality.AUDIO],
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: "Aoede",
                },
              },
            },
            systemInstruction: {
              parts: [{ text: systemInstructionText }],
            },
          },
        },
      });

      return NextResponse.json({
        token,
        model: GEMINI_LIVE_MODEL,
        mode,
        max_seconds: 180,
        expires_at: expireTime,
        setup: {
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: "Aoede",
                },
              },
            },
          },
        },
      });
    } catch (error) {
      mapGeminiError(error);
    }
  });
}
