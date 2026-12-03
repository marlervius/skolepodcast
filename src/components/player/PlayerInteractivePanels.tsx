"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  FileText, Hand, Languages, LoaderCircle, Play, RotateCcw, Search, Send, Sparkles, X,
} from "lucide-react";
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

/* ---------- «Rekk opp hånda» — Interaktiv studie-veileder ---------- */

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
  onResume,
}: {
  episode: Episode;
  position: number;
  isPlaying: boolean;
  onResume: () => void;
}) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setMessages([]);
    setInput("");
    setError("");
  }, [episode.id]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [messages, busy]);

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
    void askQuestion(input);
  }

  return (
    <section className={styles.panelCard} aria-label="Rekk opp hånda — spør om episoden">
      <div className={styles.panelHead}>
        <h3><Hand size={15} aria-hidden="true" /> Rekk opp hånda</h3>
        {!isPlaying && episode.media_type !== "embed" && (
          <button type="button" className={styles.resumePill} onClick={onResume}>
            <Play size={12} fill="currentColor" /> Fortsett ({formatTimecode(position)})
          </button>
        )}
      </div>

      <p className={styles.askHint}>
        Lurer du på et begrep eller noe som nettopp ble forklart? Spør her — svaret holder seg til denne episoden og lagres ikke.
      </p>

      {messages.length === 0 && (
        <div className={styles.quickPrompts}>
          {QUICK_QUESTIONS.map((q) => (
            <button key={q} type="button" className={styles.quickPromptBtn} disabled={busy} onClick={() => void askQuestion(q)}>
              <Sparkles size={13} aria-hidden="true" /> {q}
            </button>
          ))}
        </div>
      )}

      {messages.length > 0 && (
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
          placeholder="Skriv spørsmålet ditt …"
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

/* ---------- On-demand språk- og nivåtilpasning ---------- */

export function AdaptationBar({
  episode,
  variant,
  onVariantChange,
}: {
  episode: Episode;
  variant: EpisodeVariant | null;
  onVariantChange: (next: EpisodeVariant | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [language, setLanguage] = useState<AdaptationLanguage>("nb");
  const [mode, setMode] = useState<AdaptationMode>("standard");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setLanguage("nb");
    setMode("standard");
    setError("");
    onVariantChange(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [episode.id]);

  async function apply(nextLang: AdaptationLanguage, nextMode: AdaptationMode) {
    setLanguage(nextLang);
    setMode(nextMode);
    setError("");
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

  const isAdapted = Boolean(variant && variant.variant_key !== "nb:standard");
  const activeLangLabel = ADAPTATION_LANGUAGES.find((l) => l.id === language)?.label ?? "Norsk";
  const activeModeLabel = ADAPTATION_MODES.find((m) => m.id === mode)?.label ?? "Vanlig nivå";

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
            {isAdapted ? `${activeLangLabel} · ${activeModeLabel}` : "Tilpass språk eller nivå"}
          </span>
        </button>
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
