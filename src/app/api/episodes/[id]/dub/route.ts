import { Modality } from "@google/genai";
import { NextResponse } from "next/server";
import { clientIp, handle, HttpError, limitAttemptsPersistent, readJson, text } from "@/lib/auth";
import { getEpisode, getEpisodeVariant, updateEpisodeVariantAudio } from "@/lib/db";
import {
  createLiveEphemeralToken,
  GEMINI_LIVE_TRANSLATE_MODEL,
  geminiClient,
  isTransientGeminiError,
  mapGeminiError,
} from "@/lib/gemini";
import {
  ADAPTATION_LANGUAGES,
  ADAPTATION_MODES,
  chunkPodcastTurns,
  PODCAST_MODELS,
  type AdaptationLanguage,
  type AdaptationMode,
  type TtsTurnInput,
} from "@/lib/podcast";
import { confirmDubUpload, createDubUpload } from "@/lib/storage";
import type { EpisodeVariant } from "@/lib/types";

export const maxDuration = 60;

const SAMPLE_RATE = 24_000;
const VALID_LANGS = new Set<string>(ADAPTATION_LANGUAGES.map((l) => l.id));
const VALID_MODES = new Set<string>(ADAPTATION_MODES.map((m) => m.id));

type Context = { params: Promise<{ id: string }> };

function buildTurnsForVariant(variant: EpisodeVariant): TtsTurnInput[] {
  if (Array.isArray(variant.transcript) && variant.transcript.length > 0) {
    return variant.transcript
      .map((seg) => ({
        speaker: seg.speaker === "B" ? ("B" as const) : ("A" as const),
        text: seg.text.trim(),
      }))
      .filter((t) => t.text.length > 0);
  }
  const summaryText = [variant.title, variant.description, variant.study_notes]
    .map((s) => s.replace(/^[•*-]\s*/gm, "").trim())
    .filter(Boolean)
    .join(". ");
  return summaryText ? [{ speaker: "A", text: summaryText }] : [];
}

/**
 * Cachet lyd-dubbing av en episode til valgt språk eller nivå (f.eks. ukrainsk, arabisk, enklere norsk).
 * - Har episoden tilpasset transkripsjon: genererer krystallklar lyd via Gemini 3.8 TTS og cacher .m4a i Supabase Storage.
 * - Er episoden en opplastet lydfil uten transkripsjon: støtter sanntids dubbing med Gemini Live Translate som deretter caches.
 */
export async function POST(request: Request, { params }: Context) {
  return handle(async () => {
    const { id } = await params;
    const episode = await getEpisode(id);
    if (!episode) throw new HttpError(404, "Fant ikke episoden.");

    const body = await readJson(request);
    const action = text(body.action, 32) || "prepare";
    const language = (VALID_LANGS.has(String(body.language)) ? String(body.language) : "nb") as AdaptationLanguage;
    const mode = (VALID_MODES.has(String(body.mode)) ? String(body.mode) : "standard") as AdaptationMode;
    const variantKey = `${language}:${mode}`;

    if (variantKey === "nb:standard") {
      return NextResponse.json({ status: "ready", audio_url: episode.media_url });
    }

    const variant = await getEpisodeVariant(episode.id, variantKey);
    const ip = clientIp(request);

    if (action === "prepare") {
      if (variant?.audio_url) {
        return NextResponse.json({ status: "ready", audio_url: variant.audio_url });
      }

      const hasTranscript = Boolean(variant && Array.isArray(variant.transcript) && variant.transcript.length > 0);
      // Hvis episoden mangler transkripsjon, er lyd/video og målspråket er et annet språk -> bruk Live Translate!
      if (!hasTranscript && episode.media_type !== "embed" && episode.media_url && language !== "nb" && mode === "standard") {
        await limitAttemptsPersistent(`dub-live-ip:${ip}`, 15, 60 * 60_000);
        try {
          const expireTime = new Date(Date.now() + 8 * 60_000).toISOString();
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
                translationConfig: {
                  targetLanguageCode: language,
                  echoTargetLanguage: true,
                },
              },
            },
          });
          return NextResponse.json({
            status: "live_translate",
            token,
            model: GEMINI_LIVE_TRANSLATE_MODEL,
            target_language_code: language,
            variant_key: variantKey,
          });
        } catch (error) {
          mapGeminiError(error);
        }
      }

      if (!variant) {
        throw new HttpError(400, "Velg språk eller nivå først slik at teksten blir klargjort før lydgenerering.");
      }

      const turns = buildTurnsForVariant(variant);
      if (!turns.length) {
        throw new HttpError(400, "Fant ingen tekst å lese inn for denne varianten.");
      }

      const chunks = chunkPodcastTurns(turns);
      return NextResponse.json({
        status: "tts_chunks",
        chunk_count: chunks.length,
        variant_key: variantKey,
      });
    }

    if (action === "tts_chunk") {
      await limitAttemptsPersistent(`dub-tts-ip:${ip}`, 80, 60 * 60_000);
      if (!variant) throw new HttpError(404, "Fant ikke den tilpassede teksten for denne episoden.");

      const turns = buildTurnsForVariant(variant);
      const chunks = chunkPodcastTurns(turns);
      const chunkIndex = Math.round(Number(body.chunk_index));
      if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= chunks.length) {
        throw new HttpError(400, "Ugyldig bolknummer.");
      }

      const chunkTurns = chunks[chunkIndex];
      const speakersPresent = new Set(chunkTurns.map((t) => t.speaker));
      const useMultiSpeaker = speakersPresent.size > 1;
      const singleVoice = speakersPresent.has("B") && !speakersPresent.has("A") ? "Puck" : "Kore";

      const content = chunkTurns.map((turn) => ({
        type: "text" as const,
        text: turn.text,
        annotations: [
          {
            type: "speech_metadata" as const,
            ...(useMultiSpeaker ? { speaker: turn.speaker === "B" ? "VertB" : "VertA" } : {}),
            style: "warm and clear",
          },
        ],
      }));

      const speechConfig = useMultiSpeaker
        ? {
            speakers: [
              { speaker: "VertA", voice: "Kore" },
              { speaker: "VertB", voice: "Puck" },
            ],
          }
        : [{ voice: singleVoice }];

      const ttsModels = [PODCAST_MODELS.fast.id, PODCAST_MODELS.standard.id];

      try {
        const client = geminiClient("v1beta");
        let interaction: Awaited<ReturnType<typeof client.interactions.create>> | null = null;
        let lastError: unknown;

        for (const model of ttsModels) {
          try {
            interaction = await client.interactions.create({
              model,
              input: [{ type: "user_input", content }],
              store: false,
              response_format: {
                type: "audio",
                mime_type: "audio/l16",
                sample_rate: SAMPLE_RATE,
              },
              generation_config: {
                speech_config: speechConfig,
              },
            });
            break;
          } catch (err) {
            lastError = err;
            if (!isTransientGeminiError(err)) throw err;
          }
        }

        if (!interaction) throw lastError ?? new Error("Ingen svar fra Google TTS.");
        const base64Audio = interaction.output_audio?.data;
        if (!base64Audio) throw new HttpError(502, "Google TTS returnerte ingen lyd. Prøv igjen.");

        const pcm = Buffer.from(base64Audio, "base64");
        return new Response(new Uint8Array(pcm), {
          status: 200,
          headers: {
            "Content-Type": "application/octet-stream",
            "Cache-Control": "no-store",
            "X-Audio-Sample-Rate": String(SAMPLE_RATE),
          },
        });
      } catch (error) {
        mapGeminiError(error);
      }
    }

    if (action === "upload_ticket") {
      await limitAttemptsPersistent(`dub-upload-ip:${ip}`, 20, 60 * 60_000);
      const ext = body.extension === ".wav" ? ".wav" : ".m4a";
      const ticket = await createDubUpload(episode.id, variantKey, ext);
      return NextResponse.json(ticket, { status: 201 });
    }

    if (action === "commit") {
      const uploadPath = text(body.upload_path, 200);
      if (!uploadPath) throw new HttpError(400, "Mangler opplastingssti.");
      const audioUrl = await confirmDubUpload(episode.id, variantKey, uploadPath);
      await updateEpisodeVariantAudio(episode.id, variantKey, audioUrl);
      return NextResponse.json({ status: "ready", audio_url: audioUrl });
    }

    throw new HttpError(400, "Ukjent handling.");
  });
}
