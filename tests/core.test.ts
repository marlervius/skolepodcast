import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hashPassword, verifyPassword } from "../src/lib/password.ts";
import {
  formatDuration,
  formatTimecode,
  normalizeCode,
  parseEmbedUrl,
  sanitizeTranscript,
  toPublicCourse,
  type Course,
} from "../src/lib/types.ts";
import { parseStudyNotes } from "../src/lib/media.ts";
import { cleanNotebookFilename, parseNotebookStudyNotes, parseNotebookUrl } from "../src/lib/notebooklm.ts";
import {
  buildTimedTranscript,
  chunkPodcastTurns,
  estimateDurationSeconds,
  parseDirectScript,
} from "../src/lib/podcast.ts";
import { buildCourseRssFeed, escapeXml } from "../src/lib/rss.ts";
import { muxAacToM4a, pcmChunksToWavFile } from "../src/components/studio/audioCompress.ts";
import { base64ToBytes, bytesToBase64, float32ToPcm16, pcm16ToFloat32 } from "../src/lib/liveClient.ts";

describe("password hashing (scrypt)", () => {
  it("hashes and verifies passwords safely", async () => {
    const hash = await hashPassword("hemmelig-passord-123");
    assert.ok(hash.includes(":"));
    assert.equal(await verifyPassword("hemmelig-passord-123", hash), true);
    assert.equal(await verifyPassword("feil-passord", hash), false);
    assert.equal(await verifyPassword("anything", "!"), false);
  });
});

describe("types & sanitization", () => {
  it("normalizes class codes consistently", () => {
    assert.equal(normalizeCode("  hist vg3  "), "HIST-VG3");
    assert.equal(normalizeCode("norsk_2b!!"), "NORSK-2B");
    assert.equal(normalizeCode("Årsprøve Øst"), "ÅRSPRØVE-ØST");
  });

  it("parses privacy-friendly YouTube and Vimeo embed URLs", () => {
    assert.equal(
      parseEmbedUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
      "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
    );
    assert.equal(
      parseEmbedUrl("https://youtu.be/dQw4w9WgXcQ?t=12"),
      "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
    );
    assert.equal(
      parseEmbedUrl("https://vimeo.com/123456789"),
      "https://player.vimeo.com/video/123456789",
    );
    assert.equal(parseEmbedUrl("javascript:alert(1)"), null);
    assert.equal(parseEmbedUrl("https://evil.example/embed/123"), null);
  });

  it("strips private teacher fields from public courses", () => {
    const course: Course = {
      id: "c1",
      teacher_id: "t-secret",
      teacher_name: "Kari Lærer",
      title: "Historie VG3",
      subject: "Historie",
      class_label: "VG3",
      description: "Beskrivelse",
      code: "HIST-VG3",
      accent_color: "#C0563B",
      notebook_url: "https://notebooklm.google.com/notebook/abc",
      episode_count: 1,
      topic_count: 1,
      topics: [
        {
          id: "tp1",
          course_id: "c1",
          title: "Kapittel 1",
          description: "",
          notebook_url: "https://notebooklm.google.com/notebook/def",
          sort_order: 0,
          episodes: [
            {
              id: "ep1",
              topic_id: "tp1",
              course_id: "c1",
              title: "Episode 1",
              description: "Desc",
              study_notes: "• Punkt",
              source_context: "HEMMELIG KILDETEKST",
              transcript: [{ index: 1, speaker: "A", text: "Hei", start_sec: 0, end_sec: 3 }],
              media_type: "audio",
              media_url: "/demo/historie-1.m4a",
              embed_url: "",
              duration_seconds: 80,
              sort_order: 0,
            },
          ],
        },
      ],
    };
    const pub = toPublicCourse(course);
    assert.equal(pub.teacher_id, "");
    assert.equal(pub.notebook_url, undefined);
    assert.equal(pub.topics[0].notebook_url, undefined);
    assert.equal(pub.topics[0].episodes[0].source_context, undefined);
    assert.equal(pub.topics[0].episodes[0].transcript?.length, 1);
  });

  it("sanitizes transcript segments and formats durations", () => {
    const cleaned = sanitizeTranscript([
      { speaker: "A", speaker_name: "Nora", text: "Hei alle!", start_sec: 0, end_sec: 4.25 },
      { speaker: "B", text: "   ", start_sec: 4, end_sec: 5 },
      { speaker: "B", text: "Velkommen", start_sec: 4.3, end_sec: 2 },
    ]);
    assert.equal(cleaned.length, 2);
    assert.equal(cleaned[0].index, 1);
    assert.equal(cleaned[1].end_sec, 4.3); // end_sec clamped >= start_sec
    assert.equal(formatDuration(45), "45 sek");
    assert.equal(formatDuration(125), "2 min");
    assert.equal(formatTimecode(3665), "1:01:05");
  });
});

describe("podcast chunking & synced transcript timing", () => {
  it("chunks long scripts safely and computes accurate timestamps", () => {
    const turns = [
      { speaker: "A" as const, text: "Dette er første replikk i episoden." },
      { speaker: "B" as const, text: "Og her svarer vert nummer to med litt mer tekst for å forklare temaet grundig." },
    ];
    const chunks = chunkPodcastTurns(turns, 950, 6);
    assert.equal(chunks.length, 1);

    // 10 seconds of 24 kHz 16-bit mono PCM = 24000 * 2 * 10 = 480000 bytes
    const timed = buildTimedTranscript(chunks, [480_000], 24_000, 220, "Nora", "Henrik");
    assert.equal(timed.length, 2);
    assert.equal(timed[0].start_sec, 0);
    assert.equal(timed[0].speaker_name, "Nora");
    assert.equal(timed[1].speaker_name, "Henrik");
    assert.ok(timed[1].start_sec > 0 && timed[1].end_sec === 10);
    assert.ok(estimateDurationSeconds(turns) >= 5);
  });

  it("parses direct dialogue scripts", () => {
    const parsed = parseDirectScript("Nora: Hei!\nHenrik: Hallo alle sammen!", "dialogue", "Nora", "Henrik");
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].speaker, "A");
    assert.equal(parsed[1].speaker, "B");
  });
});

describe("study notes & NotebookLM helpers", () => {
  it("splits bullets and reflection questions", () => {
    const blocks = parseStudyNotes("• Første punkt\n• Andre punkt\n\nRefleksjon: Hvorfor skjedde dette?");
    assert.equal(blocks[0].kind, "bullets");
    assert.equal(blocks[1].kind, "reflection");
  });

  it("validates NotebookLM URLs and cleans filenames/notes", () => {
    assert.equal(parseNotebookUrl("notebooklm.google.com/notebook/123"), "https://notebooklm.google.com/notebook/123");
    assert.equal(parseNotebookUrl("https://evil.com/notebook/123"), null);
    assert.equal(cleanNotebookFilename("Audio Overview - Den kalde krigen (1).wav"), "Den kalde krigen");
    const parsed = parseNotebookStudyNotes("Dette er en ganske lang innledning som forklarer temaet godt.\n\n* Første punkt\n* Andre punkt");
    assert.ok(parsed.description.length > 20);
    assert.ok(parsed.studyNotes.includes("• Første punkt"));
  });
});

describe("RSS feed generation", () => {
  it("escapes XML safely and generates valid iTunes RSS 2.0", () => {
    assert.equal(escapeXml(`A & B <C> "D"`), "A &amp; B &lt;C&gt; &quot;D&quot;");
    const course: Course = {
      id: "c1",
      teacher_id: "",
      teacher_name: "Ola & Kari",
      title: "Historie <VG3>",
      subject: "Historie",
      class_label: "VG3",
      description: "Pensum på øret",
      code: "HIST-VG3",
      accent_color: "#C0563B",
      episode_count: 1,
      topic_count: 1,
      topics: [
        {
          id: "tp1",
          course_id: "c1",
          title: "Kapittel 1",
          description: "",
          sort_order: 0,
          episodes: [
            {
              id: "ep1",
              topic_id: "tp1",
              course_id: "c1",
              title: "Mellomkrigstiden & 1929",
              description: "Kort forklaring",
              study_notes: "• Børskrakket",
              media_type: "audio",
              media_url: "/demo/historie-1.m4a",
              embed_url: "",
              duration_seconds: 82,
              sort_order: 0,
            },
          ],
        },
      ],
    };
    const xml = buildCourseRssFeed(course, "https://lytterom.no");
    assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
    assert.ok(xml.includes("<title>Historie &lt;VG3&gt;</title>"));
    assert.ok(xml.includes('url="https://lytterom.no/demo/historie-1.m4a"'));
    assert.ok(xml.includes('type="audio/mp4"'));
    assert.ok(xml.includes("<itunes:duration>1:22</itunes:duration>"));
  });
});

describe("audio muxing (WAV & faststart M4A)", () => {
  it("produces a valid RIFF/WAVE header from PCM chunks", () => {
    const pcm = new ArrayBuffer(4800);
    const wav = pcmChunksToWavFile([pcm, pcm], 24_000, "test-ep", 100);
    assert.equal(wav.name, "test-ep.wav");
    // 44 header + 4800 + 4800 + 100ms silence (2400 samples * 2 bytes = 4800)
    assert.equal(wav.size, 44 + 4800 + 4800 + 4800);
  });

  it("muxes AAC chunks into a faststart M4A container with moov before mdat", () => {
    const fakeFrame = new Uint8Array([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c]);
    const buf = muxAacToM4a({
      chunks: [fakeFrame, fakeFrame],
      sampleRate: 44100,
      channels: 1,
      audioSpecificConfig: new Uint8Array([0x12, 0x08]),
      bitrate: 96_000,
    });
    const text = Buffer.from(buf).toString("latin1");
    const ftypIdx = text.indexOf("ftyp");
    const moovIdx = text.indexOf("moov");
    const mdatIdx = text.indexOf("mdat");
    assert.ok(ftypIdx >= 0, "missing ftyp box");
    assert.ok(moovIdx > ftypIdx, "missing moov box");
    assert.ok(mdatIdx > moovIdx, "moov must precede mdat for faststart seeking");
  });
});

describe("Gemini Live PCM & base64 audio utilities", () => {
  it("downsamples 48kHz Float32 to 16kHz PCM16 and round-trips to Float32", () => {
    const input = new Float32Array(480); // 10 ms at 48 kHz
    for (let i = 0; i < input.length; i++) input[i] = Math.sin((i / 48) * Math.PI * 2) * 0.5;
    const pcm16 = float32ToPcm16(input, 48_000, 16_000);
    assert.equal(pcm16.length, 160); // 10 ms at 16 kHz

    const bytes = new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
    const b64 = bytesToBase64(bytes);
    const decodedBytes = base64ToBytes(b64);
    assert.equal(decodedBytes.byteLength, bytes.byteLength);

    const floats = pcm16ToFloat32(decodedBytes);
    assert.equal(floats.length, 160);
    assert.ok(floats.every((v) => v >= -1 && v <= 1));
  });
});
