import { NextResponse } from "next/server";
import { handle, HttpError, limitAttemptsPersistent, requireTeacher } from "@/lib/auth";
import { geminiClient, isTransientGeminiError, mapGeminiError } from "@/lib/gemini";
import { MAX_SOURCE_CHARS } from "@/lib/podcast";

export const maxDuration = 60;

// Hold under Vercels ~4,5 MB forespørselsgrense.
const MAX_EXTRACT_BYTES = 4 * 1024 * 1024;

const DOCUMENT_MIMES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".ppt": "application/vnd.ms-powerpoint",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
  ".csv": "text/csv",
};

const IMAGE_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".gif": "image/gif",
};

const TEXT_EXTENSIONS = new Set([".txt", ".md", ".markdown"]);
const EXTRACT_MODELS = ["gemini-4-hydrogen", "gemini-3.5-flash-lite"] as const;

function getExtension(filename: string) {
  const match = filename.toLowerCase().match(/\.[a-z0-9]+$/);
  return match ? match[0] : "";
}

/**
 * Leser inn fagstoff fra PDF, PowerPoint, Word-dokument, bilde (f.eks. tavle eller bokside)
 * eller ren tekstfil og returnerer ren, strukturert kildetekst klar for Podcast Creator.
 */
export async function POST(request: Request) {
  return handle(async () => {
    const teacher = await requireTeacher();
    await limitAttemptsPersistent(`podcast-extract:${teacher.id}`, 40, 60 * 60_000);

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      throw new HttpError(400, "Kunne ikke lese filen. Prøv igjen.");
    }

    const file = form.get("file");
    if (!(file instanceof File)) throw new HttpError(400, "Velg en fil først.");
    if (file.size <= 0) throw new HttpError(400, "Filen er tom.");
    if (file.size > MAX_EXTRACT_BYTES) {
      throw new HttpError(413, "Filen er for stor (maks 4 MB for direkte dokumentimport).");
    }

    const ext = getExtension(file.name);
    const suggestedTitle = file.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim().slice(0, 120);

    if (TEXT_EXTENSIONS.has(ext) || file.type.startsWith("text/")) {
      const content = (await file.text()).trim().slice(0, MAX_SOURCE_CHARS);
      if (!content) throw new HttpError(400, "Tekstfilen inneholdt ingen lesbar tekst.");
      return NextResponse.json({ text: content, suggested_title: suggestedTitle });
    }

    const docMime = DOCUMENT_MIMES[ext] || (Object.values(DOCUMENT_MIMES).includes(file.type) ? file.type : "");
    const imgMime = IMAGE_MIMES[ext] || (Object.values(IMAGE_MIMES).includes(file.type) ? file.type : "");
    if (!docMime && !imgMime) {
      throw new HttpError(415, "Støtter PDF, PPTX, DOCX, TXT, MD og bilder (PNG, JPG, WEBP, HEIC).");
    }

    const base64 = Buffer.from(await file.arrayBuffer()).toString("base64");
    const mediaBlock = docMime
      ? ({ type: "document", mime_type: docMime, data: base64 } as const)
      : ({ type: "image", mime_type: imgMime, data: base64 } as const);

    const promptText = imgMime
      ? "Trekk ut alt faglig innhold, tekst, begreper, tall, diagrammer og sammenhenger fra dette bildet (f.eks. lærebokside eller tavlenotater) til ren, ryddig tekst som en faglærer kan bruke som grunnlag for en undervisningspodkast. Behold fagbegreper, årstall og nøkkelfakta nøyaktig. Ikke legg til nye fakta som ikke står på bildet."
      : "Trekk ut alt sentralt faglig innhold, overskrifter, begreper, fakta, årstall, eksempler og sammenhenger fra dette dokumentet til ryddig, strukturert tekst som grunnlag for en undervisningspodkast. Fjern sidetall, topp-/bunntekst og dekor. Behold alle viktige fakta nøyaktig og ikke legg til nye fakta.";

    try {
      const client = geminiClient("v1beta");
      let interaction: Awaited<ReturnType<typeof client.interactions.create>> | null = null;
      let lastError: unknown;

      for (const model of EXTRACT_MODELS) {
        try {
          interaction = await client.interactions.create({
            model,
            store: false,
            input: [
              {
                type: "user_input",
                content: [
                  mediaBlock,
                  { type: "text", text: promptText },
                ],
              },
            ],
          });
          break;
        } catch (err) {
          lastError = err;
          if (!isTransientGeminiError(err)) throw err;
        }
      }

      if (!interaction) throw lastError ?? new Error("Ingen svar fra Gemini.");

      const extracted = (interaction.output_text || "").trim().slice(0, MAX_SOURCE_CHARS);
      if (!extracted) {
        throw new HttpError(422, "Fant ingen lesbar tekst i filen. Prøv en annen fil eller lim inn teksten direkte.");
      }

      return NextResponse.json({
        text: extracted,
        suggested_title: suggestedTitle,
      });
    } catch (error) {
      mapGeminiError(error);
    }
  });
}
