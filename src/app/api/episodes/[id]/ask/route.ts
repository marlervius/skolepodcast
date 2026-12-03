import { NextResponse } from "next/server";
import { clientIp, handle, HttpError, limitAttemptsPersistent, readJson, text } from "@/lib/auth";
import { getCourse, getEpisode, recordEpisodeEvent } from "@/lib/db";
import { geminiClient, isTransientGeminiError, mapGeminiError } from "@/lib/gemini";
import { formatTimecode, type TranscriptSegment } from "@/lib/types";

export const maxDuration = 45;

const ASK_MODELS = ["gemini-4-hydrogen", "gemini-3.5-flash-lite"] as const;

type Context = { params: Promise<{ id: string }> };

function extractNearbyTranscript(transcript: TranscriptSegment[], positionSec: number): string {
  if (!transcript.length) return "";
  // Finn replikkene rundt det nåværende tidspunktet (+/- 90 sekunder), pluss et kort overblikk.
  const nearby = transcript.filter(
    (seg) => seg.end_sec >= Math.max(0, positionSec - 90) && seg.start_sec <= positionSec + 45,
  );
  const chosen = nearby.length ? nearby : transcript.slice(0, 12);
  return chosen
    .map((seg) => `[${formatTimecode(seg.start_sec)}] ${seg.speaker_name || (seg.speaker === "B" ? "Vert 2" : "Vert 1")}: ${seg.text}`)
    .join("\n");
}

/**
 * «Rekk opp hånda»: Interaktiv fagveileder for elever uten innlogging.
 * Svarer kort, pedagogisk og strengt forankret i episodens innhold rundt elevens nåværende tidspunkt.
 */
export async function POST(request: Request, { params }: Context) {
  return handle(async () => {
    const { id } = await params;
    const ip = clientIp(request);
    await limitAttemptsPersistent(`ask-ip:${ip}`, 45, 60 * 60_000);
    await limitAttemptsPersistent(`ask-ep:${id}:${ip}`, 20, 60 * 60_000);

    const episode = await getEpisode(id);
    if (!episode) throw new HttpError(404, "Fant ikke episoden.");

    const body = await readJson(request);
    const question = text(body.question, 600);
    if (question.length < 2) {
      throw new HttpError(400, "Skriv et spørsmål til episoden.");
    }

    const positionSec = Math.max(0, Math.min(86_400, Math.round(Number(body.position_seconds) || 0)));
    const rawHistory = Array.isArray(body.history) ? body.history : [];
    const history = rawHistory
      .slice(-6)
      .map((item) => {
        if (!item || typeof item !== "object") return null;
        const r = item as Record<string, unknown>;
        const role = r.role === "assistant" ? "Veileder" : "Elev";
        const msg = text(r.text, 600);
        return msg ? `${role}: ${msg}` : null;
      })
      .filter((line): line is string => line !== null);

    const course = await getCourse(episode.course_id);
    const transcript = Array.isArray(episode.transcript) ? episode.transcript : [];
    const nearbyScript = extractNearbyTranscript(transcript, positionSec);

    // Logg anonymt spørsmålstidspunkt for lærerens klasseromsinnsikt (aldri spørsmålstekst eller IP).
    void recordEpisodeEvent(episode.course_id, episode.id, "question", positionSec).catch(() => undefined);

    const systemInstruction = [
      "Du er en varm, tydelig og faglig trygg studie-veileder i podkastappen Lytterom for norske elever.",
      "Eleven har nettopp pauset en undervisningsepisode og «rekket opp hånda» for å spørre om noe de ikke helt forsto.",
      "REGLER:",
      "- Svar på samme språk som eleven spør på (standard: norsk bokmål).",
      "- Hold svaret kort, konkret og muntlig (maks 3–5 korte setninger eller noen få punktlister), slik at eleven lett kan lese det på mobilen og fortsette å lytte.",
      "- Forankre svaret strengt i faget, episodens nøkkelpunkter, transkripsjonen rundt tidspunktet og lærerens kildemateriale.",
      "- Forklar fagbegreper med enkle hverdagseksempler. Ikke bare gi fasitsvar på prøvespørsmål — hjelp eleven å forstå sammenhengen.",
      "- Avslutt gjerne med ett kort, oppmuntrende oppfølgingsspørsmål hvis det passer, men ikke mas.",
      "- Hvis eleven spør om noe helt utenfor faget eller episoden, si vennlig fra om at du bare hjelper med innholdet i denne episoden.",
    ].join("\n");

    const promptParts = [
      course ? `Fagrom: ${course.title} (${course.subject}${course.class_label ? `, ${course.class_label}` : ""})` : "",
      `Episode: ${episode.title}`,
      episode.description ? `Beskrivelse: ${episode.description}` : "",
      episode.study_notes ? `Nøkkelpunkter fra lærer:\n${episode.study_notes}` : "",
      nearbyScript ? `Utdrag fra episoden rundt tidspunkt ${formatTimecode(positionSec)}:\n${nearbyScript}` : "",
      episode.source_context ? `Lærerens kildemateriale (bakgrunnsgrunnlag):\n${episode.source_context.slice(0, 8000)}` : "",
      history.length ? `Tidligere i denne samtalen:\n${history.join("\n")}` : "",
      `Elevens spørsmål (ved ${formatTimecode(positionSec)}): ${question}`,
    ].filter(Boolean);

    try {
      const client = geminiClient("v1beta");
      let interaction: Awaited<ReturnType<typeof client.interactions.create>> | null = null;
      let lastError: unknown;

      for (const model of ASK_MODELS) {
        try {
          interaction = await client.interactions.create({
            model,
            system_instruction: systemInstruction,
            input: promptParts.join("\n\n"),
            store: false,
          });
          break;
        } catch (err) {
          lastError = err;
          if (!isTransientGeminiError(err)) throw err;
        }
      }

      if (!interaction) throw lastError ?? new Error("Ingen svar fra Gemini.");
      const answer = (interaction.output_text || "").trim();
      if (!answer) {
        throw new HttpError(502, "Klarte ikke å lage et svar akkurat nå. Prøv igjen.");
      }

      return NextResponse.json({ answer });
    } catch (error) {
      mapGeminiError(error);
    }
  });
}
