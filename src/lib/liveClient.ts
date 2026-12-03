"use client";

/**
 * Gjenbrukbar nettlesermotor for Gemini Live API (WebSocket + ephemeral tokens).
 * Støtter:
 * - Mikrofonopptak → 16 kHz 16-bit mono PCM (base64 i 100 ms-bolker)
 * - Sømløs avspilling av 24 kHz 16-bit mono PCM med barge-in (avbrytelse på `interrupted`)
 * - Live input- og output-transkripsjon
 * - Lyd-til-lyd-oversettelse av eksisterende lydfiler via Live Translate
 */

const LIVE_CONSTRAINED_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";

export const LIVE_INPUT_SAMPLE_RATE = 16_000;
export const LIVE_OUTPUT_SAMPLE_RATE = 24_000;

export type LiveSessionState = "idle" | "connecting" | "connected" | "closed" | "error";

export type LiveSessionCallbacks = {
  onState?: (state: LiveSessionState) => void;
  onInputTranscript?: (text: string) => void;
  onOutputTranscript?: (text: string) => void;
  onTurnComplete?: () => void;
  onMicLevel?: (level: number) => void;
  onModelSpeaking?: (speaking: boolean) => void;
  onError?: (message: string) => void;
};

export type LiveSessionOptions = {
  token: string;
  model: string;
  setup: Record<string, unknown>;
  /** Sett til false hvis brukeren kun vil lese sanntids-undertekster uten lydutgang. */
  playOutputAudio?: boolean;
  /** Kalles for hver 24 kHz PCM-lydblokk fra modellen (brukes bl.a. ved lyd-dubbing). */
  onAudioChunk?: (pcm24k: Uint8Array) => void;
  callbacks?: LiveSessionCallbacks;
};

/* ---------- PCM- og base64-hjelpere (rene funksjoner som også testes i node:test) ---------- */

/** Konverterer Float32 [-1, 1] til 16-bit signed little-endian PCM og nedsampler til targetSampleRate. */
export function float32ToPcm16(
  input: Float32Array,
  sourceSampleRate: number,
  targetSampleRate = LIVE_INPUT_SAMPLE_RATE,
): Int16Array {
  if (!input.length) return new Int16Array(0);
  if (sourceSampleRate === targetSampleRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }

  const ratio = sourceSampleRate / targetSampleRate;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += input[j];
      count++;
    }
    const sample = count > 0 ? sum / count : input[Math.min(start, input.length - 1)];
    const clamped = Math.max(-1, Math.min(1, sample));
    out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return out;
}

export function pcm16ToFloat32(pcmBytes: Uint8Array): Float32Array {
  const sampleCount = Math.floor(pcmBytes.byteLength / 2);
  const out = new Float32Array(sampleCount);
  const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Kontrollerer en sanntids WebSocket-sesjon mot Gemini Live API i nettleseren.
 */
export class GeminiLiveClient {
  private ws: WebSocket | null = null;
  private micStream: MediaStream | null = null;
  private captureCtx: AudioContext | null = null;
  private processorNode: ScriptProcessorNode | null = null;
  private playbackCtx: AudioContext | null = null;
  private scheduledSources = new Set<AudioBufferSourceNode>();
  private nextPlayTime = 0;
  private muted = false;
  private playAudio = true;
  private closed = false;
  private pcmBuffer: Int16Array[] = [];
  private pcmBufferedSamples = 0;
  private readonly options: LiveSessionOptions;
  private readonly callbacks: LiveSessionCallbacks;
  private readonly onAudioChunk?: (pcm24k: Uint8Array) => void;

  constructor(options: LiveSessionOptions) {
    this.options = options;
    this.callbacks = options.callbacks ?? {};
    this.onAudioChunk = options.onAudioChunk;
    this.playAudio = options.playOutputAudio ?? true;
  }

  setMuted(muted: boolean) {
    if (this.muted === muted) return;
    this.muted = muted;
    if (muted) {
      this.flushBufferedMic();
      this.sendJson({ realtimeInput: { audioStreamEnd: true } });
      this.callbacks.onMicLevel?.(0);
    }
  }

  setPlayOutputAudio(enabled: boolean) {
    this.playAudio = enabled;
    if (!enabled) this.stopPlaybackQueue();
  }

  async connect(withMicrophone = true): Promise<void> {
    this.closed = false;
    this.callbacks.onState?.("connecting");

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      throw new Error("Nettleseren støtter ikke Web Audio API.");
    }

    if (withMicrophone) {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("Mikrofon er ikke tilgjengelig i denne nettleseren (krever HTTPS).");
      }
      try {
        this.micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
      } catch {
        throw new Error("Fikk ikke tilgang til mikrofonen. Gi tillatelse i nettleseren og prøv igjen.");
      }
    }

    this.playbackCtx = new AudioCtx({ sampleRate: LIVE_OUTPUT_SAMPLE_RATE });
    if (this.playbackCtx.state === "suspended") {
      await this.playbackCtx.resume().catch(() => undefined);
    }

    const wsUrl = `${LIVE_CONSTRAINED_WS_BASE}?access_token=${encodeURIComponent(this.options.token)}`;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      const fail = (message: string) => {
        if (!settled) {
          settled = true;
          reject(new Error(message));
        } else {
          this.callbacks.onError?.(message);
        }
      };

      ws.onopen = () => {
        const modelPath = this.options.model.startsWith("models/")
          ? this.options.model
          : `models/${this.options.model}`;
        this.sendJson({
          setup: {
            model: modelPath,
            ...this.options.setup,
          },
        });
      };

      ws.onmessage = async (event) => {
        try {
          const textData =
            typeof event.data === "string"
              ? event.data
              : event.data instanceof Blob
                ? await event.data.text()
                : "";
          if (!textData) return;
          const msg = JSON.parse(textData) as Record<string, unknown>;

          if ("setupComplete" in msg && !settled) {
            settled = true;
            this.callbacks.onState?.("connected");
            if (withMicrophone) this.startMicCapture(AudioCtx);
            resolve();
            return;
          }

          this.handleServerMessage(msg);
        } catch (err) {
          console.error("[live-client] parse error", err);
        }
      };

      ws.onerror = () => {
        fail("Kunne ikke koble til Gemini Live akkurat nå. Prøv igjen.");
      };

      ws.onclose = (ev) => {
        const reason = ev.reason || "";
        if (!settled) {
          fail(reason ? `Tilkoblingen ble avvist: ${reason}` : "Tilkoblingen til Gemini Live ble lukket før oppstart.");
        } else if (!this.closed) {
          this.callbacks.onState?.("closed");
          if (ev.code !== 1000 && reason) {
            this.callbacks.onError?.(`Økten ble avsluttet: ${reason}`);
          }
        }
        this.cleanupMedia();
      };
    });
  }

  /** Sender en tekstmelding inn i en pågående Live-sesjon (f.eks. en startreplikk for muntlig høring). */
  sendText(text: string) {
    this.sendJson({ realtimeInput: { text } });
  }

  /** Sender en ferdig 16 kHz PCM-lydblokk (brukes ved fil-oversettelse). */
  sendPcm16Chunk(pcm: Int16Array) {
    if (!pcm.length) return;
    const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    this.sendJson({
      realtimeInput: {
        audio: {
          mimeType: `audio/pcm;rate=${LIVE_INPUT_SAMPLE_RATE}`,
          data: bytesToBase64(bytes),
        },
      },
    });
  }

  sendAudioStreamEnd() {
    this.sendJson({ realtimeInput: { audioStreamEnd: true } });
  }

  close() {
    this.closed = true;
    try {
      this.ws?.close(1000, "closed by user");
    } catch {
      /* Ignorer */
    }
    this.ws = null;
    this.cleanupMedia();
    this.callbacks.onState?.("closed");
  }

  private sendJson(payload: object) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private startMicCapture(AudioCtx: typeof AudioContext) {
    if (!this.micStream) return;
    const ctx = new AudioCtx();
    this.captureCtx = ctx;
    const source = ctx.createMediaStreamSource(this.micStream);
    // 2048 samples (~42 ms ved 48 kHz) buffres opp til ~100 ms bolker ved 16 kHz (1600 samples).
    const processor = ctx.createScriptProcessor(2048, 1, 1);
    this.processorNode = processor;

    const silentGain = ctx.createGain();
    silentGain.gain.value = 0;

    processor.onaudioprocess = (event) => {
      if (this.muted || this.closed) return;
      const input = event.inputBuffer.getChannelData(0);

      // Beregn RMS lydnivå for visuell tilbakemelding.
      let sumSq = 0;
      for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
      const rms = Math.min(1, Math.sqrt(sumSq / Math.max(1, input.length)) * 4.5);
      this.callbacks.onMicLevel?.(rms);

      const pcm16 = float32ToPcm16(input, ctx.sampleRate, LIVE_INPUT_SAMPLE_RATE);
      this.pcmBuffer.push(pcm16);
      this.pcmBufferedSamples += pcm16.length;

      if (this.pcmBufferedSamples >= 1600) {
        this.flushBufferedMic();
      }
    };

    source.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(ctx.destination);
  }

  private flushBufferedMic() {
    if (!this.pcmBufferedSamples) return;
    const merged = new Int16Array(this.pcmBufferedSamples);
    let offset = 0;
    for (const part of this.pcmBuffer) {
      merged.set(part, offset);
      offset += part.length;
    }
    this.pcmBuffer = [];
    this.pcmBufferedSamples = 0;
    this.sendPcm16Chunk(merged);
  }

  private handleServerMessage(msg: Record<string, unknown>) {
    const serverContent = msg.serverContent as Record<string, unknown> | undefined;
    if (!serverContent) return;

    if (serverContent.interrupted === true) {
      this.stopPlaybackQueue();
    }

    const inputTrans = serverContent.inputTranscription as { text?: string } | undefined;
    if (inputTrans?.text) {
      this.callbacks.onInputTranscript?.(inputTrans.text);
    }

    const outputTrans = serverContent.outputTranscription as { text?: string } | undefined;
    if (outputTrans?.text) {
      this.callbacks.onOutputTranscript?.(outputTrans.text);
    }

    const modelTurn = serverContent.modelTurn as { parts?: Array<{ inlineData?: { data?: string; mimeType?: string } }> } | undefined;
    if (Array.isArray(modelTurn?.parts)) {
      for (const part of modelTurn.parts) {
        const b64 = part.inlineData?.data;
        if (b64) {
          const bytes = base64ToBytes(b64);
          this.onAudioChunk?.(bytes);
          if (this.playAudio) this.enqueuePcm24k(bytes);
        }
      }
    }

    if (serverContent.turnComplete === true) {
      this.callbacks.onTurnComplete?.();
    }
  }

  private enqueuePcm24k(bytes: Uint8Array) {
    const ctx = this.playbackCtx;
    if (!ctx || bytes.byteLength < 2) return;
    if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);

    const floatData = pcm16ToFloat32(bytes);
    const buffer = ctx.createBuffer(1, floatData.length, LIVE_OUTPUT_SAMPLE_RATE);
    buffer.getChannelData(0).set(floatData);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);

    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.02, this.nextPlayTime);
    this.nextPlayTime = startAt + buffer.duration;

    this.scheduledSources.add(source);
    this.callbacks.onModelSpeaking?.(true);

    source.onended = () => {
      this.scheduledSources.delete(source);
      if (this.scheduledSources.size === 0) {
        this.callbacks.onModelSpeaking?.(false);
      }
    };

    source.start(startAt);
  }

  private stopPlaybackQueue() {
    for (const src of this.scheduledSources) {
      try {
        src.stop();
      } catch {
        /* Allerede stoppet */
      }
    }
    this.scheduledSources.clear();
    this.nextPlayTime = 0;
    this.callbacks.onModelSpeaking?.(false);
  }

  private cleanupMedia() {
    this.stopPlaybackQueue();
    this.callbacks.onMicLevel?.(0);
    if (this.processorNode) {
      this.processorNode.onaudioprocess = null;
      this.processorNode.disconnect();
      this.processorNode = null;
    }
    if (this.micStream) {
      for (const track of this.micStream.getTracks()) track.stop();
      this.micStream = null;
    }
    if (this.captureCtx) {
      void this.captureCtx.close().catch(() => undefined);
      this.captureCtx = null;
    }
    if (this.playbackCtx) {
      void this.playbackCtx.close().catch(() => undefined);
      this.playbackCtx = null;
    }
  }
}

/**
 * Strømmer en eksisterende episode-lydfil gjennom en Gemini Live Translate-sesjon
 * og returnerer den oversatte 24 kHz PCM-lyden som ArrayBuffer-bolker.
 * Brukes som reserve for opplastede lydfiler som ikke har lagret transkripsjon.
 */
export async function translateAudioUrlViaLive({
  audioUrl,
  token,
  model,
  targetLanguageCode,
  onProgress,
  signal,
}: {
  audioUrl: string;
  token: string;
  model: string;
  targetLanguageCode: string;
  onProgress?: (pct: number, label: string) => void;
  signal?: AbortSignal;
}): Promise<ArrayBuffer[]> {
  onProgress?.(5, "Henter original lydfil …");
  const res = await fetch(audioUrl, { signal });
  if (!res.ok) throw new Error("Kunne ikke hente originallyden for oversettelse.");
  const rawBuf = await res.arrayBuffer();

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) throw new Error("Nettleseren støtter ikke Web Audio API.");

  onProgress?.(15, "Klargjør lyd for Gemini Live Translate …");
  const ctx = new AudioCtx();
  let decoded: AudioBuffer;
  try {
    decoded = await ctx.decodeAudioData(rawBuf.slice(0));
  } finally {
    await ctx.close().catch(() => undefined);
  }

  // Miks til mono 16 kHz PCM
  const monoLen = Math.max(1, Math.ceil(decoded.duration * LIVE_INPUT_SAMPLE_RATE));
  const offline = new OfflineAudioContext(1, monoLen, LIVE_INPUT_SAMPLE_RATE);
  const src = offline.createBufferSource();
  src.buffer = decoded;
  src.connect(offline.destination);
  src.start(0);
  const rendered = await offline.startRendering();
  const pcm16 = float32ToPcm16(rendered.getChannelData(0), LIVE_INPUT_SAMPLE_RATE, LIVE_INPUT_SAMPLE_RATE);

  const outputChunks: ArrayBuffer[] = [];
  let lastOutputAt = Date.now();

  const client = new GeminiLiveClient({
    token,
    model,
    playOutputAudio: false,
    setup: {
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      generationConfig: {
        responseModalities: ["AUDIO"],
        translationConfig: {
          targetLanguageCode,
          echoTargetLanguage: true,
        },
      },
    },
    onAudioChunk: (bytes) => {
      lastOutputAt = Date.now();
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      outputChunks.push(copy.buffer);
    },
  });

  const onAbort = () => client.close();
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    onProgress?.(22, "Kobler til Gemini Live Translate …");
    await client.connect(false);

    // Send 100 ms-bolker (1600 samples) i kontrollert tempo (~3x sanntid) slik at strømmen ikke overbelastes.
    const samplesPerChunk = 1600;
    const totalChunks = Math.ceil(pcm16.length / samplesPerChunk);
    for (let i = 0; i < totalChunks; i++) {
      if (signal?.aborted) throw new DOMException("Avbrutt", "AbortError");
      const slice = pcm16.subarray(i * samplesPerChunk, Math.min(pcm16.length, (i + 1) * samplesPerChunk));
      client.sendPcm16Chunk(slice);
      if (i % 8 === 0) {
        const pct = 25 + Math.round((i / Math.max(1, totalChunks)) * 60);
        onProgress?.(pct, `Oversetter lyd (${Math.round((i / Math.max(1, totalChunks)) * 100)} %) …`);
      }
      await new Promise((r) => setTimeout(r, 32));
    }

    client.sendAudioStreamEnd();
    onProgress?.(88, "Fullfører lydoversettelse …");

    // Vent til modellen har stilnet i 2,5 sek (maks 12 sek venting etter strømslutt).
    const waitStart = Date.now();
    while (Date.now() - waitStart < 12_000) {
      if (signal?.aborted) throw new DOMException("Avbrutt", "AbortError");
      if (outputChunks.length > 0 && Date.now() - lastOutputAt > 2_500) break;
      await new Promise((r) => setTimeout(r, 250));
    }

    if (!outputChunks.length) {
      throw new Error("Gemini Live Translate returnerte ingen oversatt lyd. Prøv igjen.");
    }
    return outputChunks;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    client.close();
  }
}
