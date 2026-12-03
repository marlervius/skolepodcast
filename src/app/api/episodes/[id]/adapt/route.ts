import { NextResponse } from "next/server";
import { clientIp, handle, HttpError, limitAttemptsPersistent, readJson, text } from "@/lib/auth";
import { getEpisode, getEpisodeVariant, saveEpisodeVariant } from "@/lib/db";
import { geminiClient, isTransientGeminiError, mapGeminiError } from "@/lib/gemini";
import {
  ADAPTATION_LANGUAGES,
  ADAPTATION_MODES,
  type AdaptationLanguage,
  type AdaptationMode,
} from "@/lib/podcast";
import type { TranscriptSegment } from "@/lib/types";

export const maxDuration = 60;

const ADAPT_MODELS = ["gemini-4-hydrogen", "gemini-3.5-flash-lite"] as const;
const VALID_LANGS = new Set<string>(ADAPTATION_LANGUAGES.map((l) => l.id));
const VALID_MODES = new Set<string>(ADAPTATION_MODES.map((m) => m.id));

const ADAPT_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string", description: "Tilpasset episodetittel." },
    description: { type: "string", description: "Kort tilpasset beskrivelse (2–3 setninger)." },
    study_notes: {
      type: "string",
      description: "Tilpassede nøkkelpunkter (kulepunkter med '• ') og 1–2 refleksjonsspørsmål.",
    },
    adapted_turns: {
      type: "array",
      description: "Tilpasset/oversatt versjon av hver replikk i samme rekkefølge som originalen (tom liste hvis originalen ikke hadde transkripsjon).",
      items: {
        type: "object",
        properties: {
          index: { type: "integer", description: "1-basert indeks som matcher originalreplikken." },
          text: { type: "string", description: "Tilpasset/oversatt replikktekst." },
        },
        required: ["index", "text"],
      },
    },
  },
  required: ["title", "description", "study_notes", "adapted_turns"],
} as const;

type Context = { params: Promise<{ id: string }> };

/**
 * On-demand språk- og nivåtilpasning for elever (f.eks. nynorsk, ukrainsk, arabisk, enklere forklaring, 2-min oppsummering).
 * Resultatet caches i Supabase per (episode_id, variant_key), så kun første elev utløser generering.
 */
export async function POST(request: Request, { params }: Context) {
  return handle(async () => {
    const { id } = await params;
    const episode = await getEpisode(id);
    if (!episode) throw new HttpError(404, "Fant ikke episoden.");

    const body = await readJson(request);
    const language = (VALID_LANGS.has(String(body.language)) ? String(body.language) : "nb") as AdaptationLanguage;
    const mode = (VALID_MODES.has(String(body.mode)) ? String(body.mode) : "standard") as AdaptationMode;
    const variantKey = `${language}:${mode}`;

    const originalTranscript = Array.isArray(episode.transcript) ? episode.transcript : [];

    if (variantKey === "nb:standard") {
      return NextResponse.json({
        cached: true,
        variant: {
          episode_id: episode.id,
          variant_key: variantKey,
          language,
          mode,
          title: episode.title,
          description: episode.description,
          study_notes: episode.study_notes,
          transcript: originalTranscript,
        },
      });
    }

    const cached = await getEpisodeVariant(episode.id, variantKey);
    if (cached) {
      return NextResponse.json({ cached: true, variant: cached });
    }

    await limitAttemptsPersistent(`adapt-ip:${clientIp(request)}`, 25, 60 * 60_000);

    const langSpec = ADAPTATION_LANGUAGES.find((l) => l.id === language)!;
    const modeRule =
      mode === "simple"
        ? "Forenkle språket tydelig: korte, klare setninger, hverdagslige forklaringer på fagord og god lesbarhet for elever som trenger ekstra støtte."
        : mode === "summary"
          ? "Lag en stram, eksamensrettet 2-minutters oppsummering med de viktigste sammenhengene, begrepene og sjekkpunktene."
          : "Behold samme faglige dybde og struktur som originalen, men oversett og tilpass naturlig til målspråket.";

    const systemInstruction = [
      "Du er en pedagogisk fagredaktør for norske skoler i appen Lytterom.",
      `Skriv hele resultatet på ${langSpec.promptName}.`,
      `TILPASNINGSNIVÅ: ${modeRule}`,
      "VIKTIGE REGLER:",
      "- Hold deg strengt tro mot faktaene i originalepisoden. Ikke dikt opp nye fakta.",
      "- Når språket ikke er norsk, behold sentrale norske fagbegreper i parentes første gang de brukes, slik at eleven kjenner dem igjen i klasserommet og på prøver.",
      "- Hvis originalen har nummererte replikker, oversett/tilpass hver replikk og behold samme 1-baserte 'index' slik at tidsstemplene i spilleren fortsatt stemmer.",
    ].join("\n");

    const numberedTranscript = originalTranscript
      .slice(0, 80)
      .map((seg) => `#${seg.index}: ${seg.text}`)
      .join("\n");

    const prompt = [
      `Original tittel: ${episode.title}`,
      episode.description ? `Original beskrivelse: ${episode.description}` : "",
      episode.study_notes ? `Originale nøkkelpunkter:\n${episode.study_notes}` : "",
      numberedTranscript
        ? `Original transkripsjon (${originalTranscript.length} replikker):\n${numberedTranscript}`
        : "Originalen har ingen transkripsjon — returner tom liste for adapted_turns.",
    ]
      .filter(Boolean)
      .join("\n\n");

    try {
      const client = geminiClient("v1beta");
      let interaction: Awaited<ReturnType<typeof client.interactions.create>> | null = null;
      let lastError: unknown;

      for (const model of ADAPT_MODELS) {
        try {
          interaction = await client.interactions.create({
            model,
            system_instruction: systemInstruction,
            input: prompt,
            store: false,
            response_format: {
              type: "text",
              mime_type: "application/json",
              schema: ADAPT_SCHEMA,
            },
          });
          break;
        } catch (err) {
          lastError = err;
          if (!isTransientGeminiError(err)) throw err;
        }
      }

      if (!interaction) throw lastError ?? new Error("Ingen svar fra Gemini.");
      const rawText = interaction.output_text?.trim();
      if (!rawText) throw new HttpError(502, "Klarte ikke å tilpasse episoden. Prøv igjen.");

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        throw new HttpError(502, "Klarte ikke å tolke svaret fra Gemini. Prøv igjen.");
      }

      const adaptedTurnMap = new Map<number, string>();
      if (Array.isArray(parsed.adapted_turns)) {
        for (const item of parsed.adapted_turns) {
          if (!item || typeof item !== "object") continue;
          const r = item as Record<string, unknown>;
          const idx = Math.round(Number(r.index));
          const line = text(r.text, 2000);
          if (idx >= 1 && line) adaptedTurnMap.set(idx, line);
        }
      }

      const mergedTranscript: TranscriptSegment[] = originalTranscript.map((seg) => ({
        ...seg,
        text: adaptedTurnMap.get(seg.index) || seg.text,
      }));

      const saved = await saveEpisodeVariant({
        episode_id: episode.id,
        variant_key: variantKey,
        language,
        mode,
        title: text(parsed.title, 180) || episode.title,
        description: text(parsed.description, 1600) || episode.description,
        study_notes: text(parsed.study_notes, 8000) || episode.study_notes,
        transcript: mergedTranscript,
      });

      return NextResponse.json({ cached: false, variant: saved });
    } catch (error) {
      mapGeminiError(error);
    }
  });
}
