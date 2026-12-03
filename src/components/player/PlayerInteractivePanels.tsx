"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  FileText, GraduationCap, Hand, Headphones, Languages, LoaderCircle, Mic, MicOff,
  PhoneOff, Play, RotateCcw, Search, Send, Sparkles, Volume2, X,
} from "lucide-react";
import { GeminiLiveClient, translateAudioUrlViaLive, type LiveSessionState } from "@/lib/liveClient";
import {
  ADAPTATION_LANGUAGES,
  ADAPTATION_MODES,
  type AdaptationLanguage,
  type AdaptationMode,
} from "@/lib/podcast";
import { formatTimecode, type Episode, type EpisodeVariant, type TranscriptSegment } from "@/lib/types";
import styles from "./Player.module.css";

/* ---------- Synkronisert transkripsjon (Read-along) ---------- */

export function TranscriptPanel({
  segments,
  position,
  onSeek,
  isAdapted,
}: {
  segments: TranscriptSegment[];
  position: number;
  onSeek: (seconds: number) => void;
  isAdapted: boolean;
}) {
  const [query, setQuery] = useState("");
  const activeRef = useRef<HTMLButtonElement | null>(null);

  const activeIndex = useMemo(() => {
    for (let i = segments.length - 1; i >= 0; i--) {
      if (position >= segments[i].start_sec - 0.3) return segments[i].index;
    }
    return segments[0]?.index ?? -1;
  }, [segments, position]);

  useEffect(() => {
    if (!query && activeRef.current) {
      activeRef.current.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [activeIndex, query]);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return segments;
    return segments.filter(
      (s) => s.text.toLowerCase().includes(needle) || (s.speaker_name || "").toLowerCase().includes(needle),
    );
  }, [segments, query]);

  return (
    <section className={styles.panelCard} aria-label="Synkronisert tekst">
      <div className={styles.panelHead}>
        <h3>
          <FileText size={15} aria-hidden="true" /> Følg teksten
          {isAdapted && <span className={styles.adaptedPill}>Tilpasset</span>}
        </h3>
        <span className={styles.mutedSmall}>{segments.length} replikker</span>
      </div>

      <label className={styles.transcriptSearch}>
        <Search size={14} aria-hidden="true" />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Søk i episoden eller hopp til begrep …"
          aria-label="Søk i transkripsjonen"
        />
        {query && (
          <button type="button" onClick={() => setQuery("")} aria-label="Tøm søk">
            <X size={13} />
          </button>
        )}
      </label>

      {visible.length ? (
        <ol className={styles.transcriptList}>
          {visible.map((seg) => {
            const isCurrent = seg.index === activeIndex;
            return (
              <li key={seg.index}>
                <button
                  ref={isCurrent ? activeRef : null}
                  type="button"
                  className={`${styles.transcriptItem}${isCurrent ? ` ${styles.transcriptItemActive}` : ""}`}
                  onClick={() => onSeek(seg.start_sec)}
                >
                  <div className={styles.transcriptMeta}>
                    <span className={seg.speaker === "B" ? styles.speakerB : styles.speakerA}>
                      {seg.speaker_name || (seg.speaker === "B" ? "Vert 2" : "Vert 1")}
                    </span>
                    <time>{formatTimecode(seg.start_sec)}</time>
                  </div>
                  <p>{seg.text}</p>
                </button>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className={styles.emptyNotes}>Ingen replikker passet med søket.</p>
      )}
    </section>
  );
}

/* ---------- «Rekk opp hånda» — Tekstchat + Gemini Live Stemmesamtale & Muntlig høring ---------- */

type ChatMessage = { role: "user" | "assistant"; text: string; atSec?: number };

const QUICK_QUESTIONS = [
  "Forklar det som nettopp ble sagt litt enklere",
  "Gi et konkret hverdagseksempel på dette",
  "Gi meg to korte kontrollspørsmål om dette",
];

export function RaiseHandPanel({
  episode,
  position,
  isPlaying,
  allowLiveVoice,
  onPauseMain,
  onResume,
}: {
  episode: Episode;
  position: number;
  isPlaying: boolean;
  allowLiveVoice: boolean;
  onPauseMain: () => void;
  onResume: () => void;
}) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const endRef = useRef<HTMLDivElement | null>(null);

  // Sanntids stemmesamtale (Gemini Live)
  const liveRef = useRef<GeminiLiveClient | null>(null);
  const [liveState, setLiveState] = useState<LiveSessionState>("idle");
  const [liveMode, setLiveMode] = useState<"tutor" | "quiz">("tutor");
  const [liveMuted, setLiveMuted] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [modelSpeaking, setModelSpeaking] = useState(false);
  const [liveRemaining, setLiveRemaining] = useState(0);
  const [liveUserDraft, setLiveUserDraft] = useState("");
  const [liveModelDraft, setLiveModelDraft] = useState("");
  const userDraftRef = useRef("");
  const modelDraftRef = useRef("");

  const stopLive = () => {
    liveRef.current?.close();
    liveRef.current = null;
    setLiveState("idle");
    setLiveMuted(false);
    setMicLevel(0);
    setModelSpeaking(false);
    setLiveRemaining(0);
    setLiveUserDraft("");
    setLiveModelDraft("");
    userDraftRef.current = "";
    modelDraftRef.current = "";
  };

  useEffect(() => {
    stopLive();
    setMessages([]);
    setInput("");
    setError("");
    return () => {
      liveRef.current?.close();
      liveRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [episode.id]);

  useEffect(() => {
    if (liveState !== "connected" || liveRemaining <= 0) return;
    const timer = window.setInterval(() => {
      setLiveRemaining((prev) => {
        if (prev <= 1) {
          stopLive();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveState, liveRemaining > 0]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [messages, busy, liveUserDraft, liveModelDraft]);

  async function startLiveVoice(mode: "tutor" | "quiz") {
    if (liveState === "connecting" || liveState === "connected") return;
    setError("");
    onPauseMain();
    setLiveMode(mode);
    setLiveState("connecting");

    try {
      const res = await fetch(`/api/episodes/${encodeURIComponent(episode.id)}/live-token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          position_seconds: Math.round(position),
          mode,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.error || "Kunne ikke starte stemmesamtale akkurat nå.");
      }

      const client = new GeminiLiveClient({
        token: data.token,
        model: data.model,
        setup: data.setup || {},
        callbacks: {
          onState: (next) => {
            setLiveState(next);
            if (next === "closed") {
              liveRef.current = null;
              setModelSpeaking(false);
              setMicLevel(0);
            }
          },
          onMicLevel: (lvl) => setMicLevel(lvl),
          onModelSpeaking: (speaking) => setModelSpeaking(speaking),
          onInputTranscript: (chunk) => {
            userDraftRef.current = `${userDraftRef.current}${chunk}`.trimStart();
            setLiveUserDraft(userDraftRef.current);
          },
          onOutputTranscript: (chunk) => {
            if (userDraftRef.current.trim()) {
              const finalizedUser = userDraftRef.current.trim();
              userDraftRef.current = "";
              setLiveUserDraft("");
              setMessages((prev) => [...prev, { role: "user", text: finalizedUser, atSec: Math.round(position) }]);
            }
            modelDraftRef.current = `${modelDraftRef.current}${chunk}`.trimStart();
            setLiveModelDraft(modelDraftRef.current);
          },
          onTurnComplete: () => {
            if (userDraftRef.current.trim()) {
              const finalizedUser = userDraftRef.current.trim();
              userDraftRef.current = "";
              setLiveUserDraft("");
              setMessages((prev) => [...prev, { role: "user", text: finalizedUser, atSec: Math.round(position) }]);
            }
            if (modelDraftRef.current.trim()) {
              const finalizedModel = modelDraftRef.current.trim();
              modelDraftRef.current = "";
              setLiveModelDraft("");
              setMessages((prev) => [...prev, { role: "assistant", text: finalizedModel }]);
            }
          },
          onError: (msg) => setError(msg),
        },
      });

      liveRef.current = client;
      await client.connect(true);
      setLiveRemaining(Number(data.max_seconds) || 180);

      if (mode === "quiz") {
        client.sendText("Hei! Jeg er klar for en kort muntlig høring i denne episoden. Still meg første spørsmål.");
      }
    } catch (err) {
      stopLive();
      setError(err instanceof Error ? err.message : "Kunne ikke koble til stemmeveilederen.");
    }
  }

  async function askQuestion(questionText: string) {
    const trimmed = questionText.trim();
    if (!trimmed || busy) return;
    setError("");
    const userMsg: ChatMessage = { role: "user", text: trimmed, atSec: Math.round(position) };
    const nextHistory = [...messages, userMsg];
    setMessages(nextHistory);
    setInput("");
    setBusy(true);

    try {
      const response = await fetch(`/api/episodes/${encodeURIComponent(episode.id)}/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question: trimmed,
          position_seconds: Math.round(position),
          history: messages.slice(-6).map((m) => ({ role: m.role, text: m.text })),
        }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(data?.error || "Kunne ikke få svar akkurat nå. Prøv igjen.");
      }
      setMessages((prev) => [...prev, { role: "assistant", text: String(data.answer || "") }]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Noe gikk galt. Prøv igjen.");
    } finally {
      setBusy(false);
    }
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (liveState === "connected" && liveRef.current && input.trim()) {
      const txt = input.trim();
      setMessages((prev) => [...prev, { role: "user", text: txt, atSec: Math.round(position) }]);
      liveRef.current.sendText(txt);
      setInput("");
      return;
    }
    void askQuestion(input);
  }

  const liveActive = liveState === "connecting" || liveState === "connected";

  return (
    <section className={styles.panelCard} aria-label="Rekk opp hånda — spør om episoden">
      <div className={styles.panelHead}>
        <h3><Hand size={15} aria-hidden="true" /> Rekk opp hånda</h3>
        {!isPlaying && !liveActive && episode.media_type !== "embed" && (
          <button type="button" className={styles.resumePill} onClick={onResume}>
            <Play size={12} fill="currentColor" /> Fortsett ({formatTimecode(position)})
          </button>
        )}
      </div>

      {allowLiveVoice && (
        <div className={`${styles.liveCard}${liveActive ? ` ${styles.liveCardActive}` : ""}`}>
          {!liveActive ? (
            <>
              <div className={styles.liveCardText}>
                <strong>Snakk rett med podkasten (Gemini Live)</strong>
                <small>Still spørsmål høyt i hodetelefonene eller øv til muntlig prøve.</small>
              </div>
              <div className={styles.liveActionRow}>
                <button
                  type="button"
                  className={styles.livePrimaryBtn}
                  onClick={() => void startLiveVoice("tutor")}
                >
                  <Mic size={15} /> Snakk med veileder
                </button>
                <button
                  type="button"
                  className={styles.liveSecondaryBtn}
                  onClick={() => void startLiveVoice("quiz")}
                >
                  <GraduationCap size={15} /> Øv til muntlig
                </button>
              </div>
            </>
          ) : (
            <div className={styles.liveActiveBody}>
              <div className={styles.liveStatusRow}>
                <span className={styles.liveStatusPill}>
                  <span className={styles.liveDot} />
                  {liveState === "connecting"
                    ? "Kobler til …"
                    : modelSpeaking
                      ? "Veilederen snakker …"
                      : liveMuted
                        ? "Mikrofon dempet"
                        : liveMode === "quiz"
                          ? "Muntlig høring · lytter"
                          : "Lytter på deg …"}
                </span>
                {liveRemaining > 0 && <time className={styles.liveTimer}>{formatTimecode(liveRemaining)}</time>}
              </div>

              <div className={styles.liveMeter} aria-hidden="true">
                <span style={{ width: `${Math.max(8, Math.round(micLevel * 100))}%` }} />
              </div>

              <div className={styles.liveActionRow}>
                <button
                  type="button"
                  className={styles.liveSecondaryBtn}
                  disabled={liveState !== "connected"}
                  onClick={() => {
                    const next = !liveMuted;
                    setLiveMuted(next);
                    liveRef.current?.setMuted(next);
                  }}
                >
                  {liveMuted ? <MicOff size={15} /> : <Mic size={15} />}
                  {liveMuted ? "Slå på lyd" : "Demp mik"}
                </button>
                <button
                  type="button"
                  className={styles.liveEndBtn}
                  onClick={() => {
                    stopLive();
                  }}
                >
                  <PhoneOff size={15} /> Avslutt samtale
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {!liveActive && messages.length === 0 && (
        <>
          <p className={styles.askHint}>
            Eller skriv et spørsmål under — svaret holder seg til denne episoden og lagres ikke.
          </p>
          <div className={styles.quickPrompts}>
            {QUICK_QUESTIONS.map((q) => (
              <button key={q} type="button" className={styles.quickPromptBtn} disabled={busy} onClick={() => void askQuestion(q)}>
                <Sparkles size={13} aria-hidden="true" /> {q}
              </button>
            ))}
          </div>
        </>
      )}

      {(messages.length > 0 || liveUserDraft || liveModelDraft) && (
        <div className={styles.chatList} role="log" aria-live="polite">
          {messages.map((msg, idx) => (
            <div
              key={idx}
              className={msg.role === "user" ? styles.chatBubbleUser : styles.chatBubbleAssistant}
            >
              {msg.role === "user" && typeof msg.atSec === "number" && (
                <small className={styles.chatTime}>Ved {formatTimecode(msg.atSec)}</small>
              )}
              <p>{msg.text}</p>
            </div>
          ))}
          {liveUserDraft && (
            <div className={styles.chatBubbleUser}>
              <small className={styles.chatTime}>Du snakker …</small>
              <p>{liveUserDraft}</p>
            </div>
          )}
          {liveModelDraft && (
            <div className={styles.chatBubbleAssistant}>
              <p>{liveModelDraft}</p>
            </div>
          )}
          {busy && (
            <div className={styles.chatBubbleAssistant}>
              <span className={styles.chatLoading}><LoaderCircle size={14} className="spin" /> Tenker …</span>
            </div>
          )}
          <div ref={endRef} />
        </div>
      )}

      {error && <p className={styles.inlineError} role="alert">{error}</p>}

      <form className={styles.askForm} onSubmit={handleSubmit}>
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={liveActive ? "Eller skriv en melding inn i samtalen …" : "Skriv spørsmålet ditt …"}
          maxLength={600}
          disabled={busy}
          aria-label="Still et spørsmål om episoden"
        />
        <button type="submit" disabled={busy || !input.trim()} aria-label="Send spørsmål">
          {busy ? <LoaderCircle size={16} className="spin" /> : <Send size={16} />}
        </button>
      </form>
    </section>
  );
}

/* ---------- On-demand språk- og nivåtilpasning + Cachet lyd-dubbing ---------- */

export function AdaptationBar({
  episode,
  variant,
  useDubAudio,
  onVariantChange,
  onToggleDubAudio,
}: {
  episode: Episode;
  variant: EpisodeVariant | null;
  useDubAudio: boolean;
  onVariantChange: (next: EpisodeVariant | null) => void;
  onToggleDubAudio: (enabled: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [language, setLanguage] = useState<AdaptationLanguage>("nb");
  const [mode, setMode] = useState<AdaptationMode>("standard");
  const [busy, setBusy] = useState(false);
  const [dubStatus, setDubStatus] = useState("");
  const [dubProgress, setDubProgress] = useState<number | null>(null);
  const [error, setError] = useState("");
  const dubAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    dubAbortRef.current?.abort();
    setLanguage("nb");
    setMode("standard");
    setError("");
    setDubStatus("");
    setDubProgress(null);
    onVariantChange(null);
    onToggleDubAudio(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [episode.id]);

  async function apply(nextLang: AdaptationLanguage, nextMode: AdaptationMode) {
    dubAbortRef.current?.abort();
    setLanguage(nextLang);
    setMode(nextMode);
    setError("");
    setDubStatus("");
    setDubProgress(null);
    onToggleDubAudio(false);
    if (nextLang === "nb" && nextMode === "standard") {
      onVariantChange(null);
      return;
    }

    setBusy(true);
    try {
      const response = await fetch(`/api/episodes/${encodeURIComponent(episode.id)}/adapt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ language: nextLang, mode: nextMode }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(data?.error || "Kunne ikke tilpasse episoden akkurat nå.");
      }
      onVariantChange(data.variant as EpisodeVariant);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Kunne ikke tilpasse episoden.");
    } finally {
      setBusy(false);
    }
  }

  async function generateDubAudio() {
    if (!variant || busy) return;
    setError("");
    setBusy(true);
    setDubProgress(4);
    setDubStatus("Klargjør dubbet lyd …");
    const controller = new AbortController();
    dubAbortRef.current = controller;

    try {
      const prepRes = await fetch(`/api/episodes/${encodeURIComponent(episode.id)}/dub`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "prepare", language, mode }),
        signal: controller.signal,
      });
      const prep = await prepRes.json().catch(() => null);
      if (!prepRes.ok) throw new Error(prep?.error || "Kunne ikke klargjøre lyd.");

      if (prep.status === "ready" && prep.audio_url) {
        onVariantChange({ ...variant, audio_url: prep.audio_url });
        onToggleDubAudio(true);
        return;
      }

      const pcmChunks: ArrayBuffer[] = [];
      let sampleRate = 24_000;

      if (prep.status === "live_translate") {
        const translated = await translateAudioUrlViaLive({
          audioUrl: episode.media_url,
          token: prep.token,
          model: prep.model,
          targetLanguageCode: prep.target_language_code,
          signal: controller.signal,
          onProgress: (pct, label) => {
            setDubProgress(Math.min(82, pct));
            setDubStatus(label);
          },
        });
        pcmChunks.push(...translated);
      } else if (prep.status === "tts_chunks") {
        const count = Number(prep.chunk_count) || 0;
        for (let i = 0; i < count; i++) {
          setDubStatus(`Leser inn del ${i + 1} av ${count} …`);
          setDubProgress(Math.round(10 + (i / Math.max(1, count)) * 68));
          const chunkRes = await fetch(`/api/episodes/${encodeURIComponent(episode.id)}/dub`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "tts_chunk", language, mode, chunk_index: i }),
            signal: controller.signal,
          });
          if (!chunkRes.ok) {
            const errJson = await chunkRes.json().catch(() => null);
            throw new Error(errJson?.error || "Kunne ikke generere lydbolk.");
          }
          sampleRate = Number(chunkRes.headers.get("X-Audio-Sample-Rate")) || 24_000;
          pcmChunks.push(await chunkRes.arrayBuffer());
        }
      } else {
        throw new Error("Ukjent svar fra lyd-dubbing.");
      }

      setDubProgress(84);
      setDubStatus("Komprimerer til M4A …");
      const { compressAudioForUpload, pcmChunksToWavFile } = await import("@/components/studio/audioCompress");
      const wavFile = pcmChunksToWavFile(pcmChunks, sampleRate, `dub-${language}-${mode}`, 200);
      const compressed = await compressAudioForUpload(wavFile, (lbl) => setDubStatus(lbl));
      const finalFile = compressed.file;
      const ext = finalFile.name.toLowerCase().endsWith(".wav") ? ".wav" : ".m4a";

      setDubProgress(92);
      setDubStatus("Lagrer i cachen for hele klassen …");
      const ticketRes = await fetch(`/api/episodes/${encodeURIComponent(episode.id)}/dub`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "upload_ticket", language, mode, extension: ext }),
        signal: controller.signal,
      });
      const ticket = await ticketRes.json().catch(() => null);
      if (!ticketRes.ok) throw new Error(ticket?.error || "Kunne ikke lagre dubbet lyd.");

      const putRes = await fetch(ticket.upload_url, {
        method: "PUT",
        headers: {
          "Content-Type": ticket.content_type,
          "Cache-Control": "max-age=31536000",
          "x-upsert": "true",
        },
        body: finalFile,
        signal: controller.signal,
      });
      if (!putRes.ok) throw new Error("Opplasting av dubbet lyd mislyktes.");

      const commitRes = await fetch(`/api/episodes/${encodeURIComponent(episode.id)}/dub`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "commit", language, mode, upload_path: ticket.upload_path }),
        signal: controller.signal,
      });
      const committed = await commitRes.json().catch(() => null);
      if (!commitRes.ok || !committed?.audio_url) {
        throw new Error(committed?.error || "Kunne ikke aktivere dubbet lyd.");
      }

      onVariantChange({ ...variant, audio_url: committed.audio_url });
      onToggleDubAudio(true);
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        setError(err instanceof Error ? err.message : "Kunne ikke lage dubbet lyd.");
      }
    } finally {
      dubAbortRef.current = null;
      setBusy(false);
      setDubStatus("");
      setDubProgress(null);
    }
  }

  const isAdapted = Boolean(variant && variant.variant_key !== "nb:standard");
  const activeLangLabel = ADAPTATION_LANGUAGES.find((l) => l.id === language)?.label ?? "Norsk";
  const activeModeLabel = ADAPTATION_MODES.find((m) => m.id === mode)?.label ?? "Vanlig nivå";
  const hasDubAudio = Boolean(variant?.audio_url);

  return (
    <div className={styles.adaptWrap}>
      <div className={styles.adaptHead}>
        <button
          type="button"
          className={`${styles.adaptToggle}${isAdapted ? ` ${styles.adaptToggleActive}` : ""}`}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {busy ? <LoaderCircle size={14} className="spin" /> : <Languages size={14} />}
          <span>
            {isAdapted ? `${activeLangLabel} · ${activeModeLabel}` : "Tilpass språk, nivå eller lyd"}
          </span>
        </button>

        {isAdapted && episode.media_type !== "embed" && (
          hasDubAudio ? (
            <button
              type="button"
              className={`${styles.dubBtn}${useDubAudio ? ` ${styles.dubBtnActive}` : ""}`}
              disabled={busy}
              onClick={() => onToggleDubAudio(!useDubAudio)}
            >
              <Volume2 size={13} />
              {useDubAudio ? "Spiller oversatt lyd" : "Lytt på valgt språk"}
            </button>
          ) : (
            <button
              type="button"
              className={styles.dubBtn}
              disabled={busy}
              onClick={() => void generateDubAudio()}
            >
              {busy ? <LoaderCircle size={13} className="spin" /> : <Headphones size={13} />}
              Lag lyd på valgt språk
            </button>
          )
        )}

        {isAdapted && (
          <button
            type="button"
            className={styles.adaptReset}
            disabled={busy}
            onClick={() => void apply("nb", "standard")}
          >
            <RotateCcw size={12} /> Original
          </button>
        )}
      </div>

      {dubStatus && (
        <div className={styles.dubProgressBox} role="status">
          <span>{dubStatus}</span>
          {dubProgress !== null && <progress value={dubProgress} max={100} />}
        </div>
      )}

      {open && (
        <div className={styles.adaptControls}>
          <label>
            <span>Språk</span>
            <select
              value={language}
              disabled={busy}
              onChange={(e) => void apply(e.target.value as AdaptationLanguage, mode)}
            >
              {ADAPTATION_LANGUAGES.map((l) => (
                <option key={l.id} value={l.id}>{l.label}</option>
              ))}
            </select>
          </label>
          <label>
            <span>Nivå</span>
            <select
              value={mode}
              disabled={busy}
              onChange={(e) => void apply(language, e.target.value as AdaptationMode)}
            >
              {ADAPTATION_MODES.map((m) => (
                <option key={m.id} value={m.id}>{m.label}</option>
              ))}
            </select>
          </label>
          {error && <p className={styles.inlineError} role="alert">{error}</p>}
        </div>
      )}
    </div>
  );
}
