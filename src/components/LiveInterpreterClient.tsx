"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft, Headphones, Languages, LoaderCircle, Mic, MicOff, PhoneOff, ShieldCheck, Volume2, VolumeX,
} from "lucide-react";
import { GeminiLiveClient, type LiveSessionState } from "@/lib/liveClient";
import { pauseMainPlayer } from "@/lib/media";
import { formatTimecode, type CourseSummary } from "@/lib/types";

const LANGUAGES = [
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
] as const;

type CaptionEntry = {
  id: number;
  original: string;
  translated: string;
};

export function LiveInterpreterClient({ course }: { course: CourseSummary }) {
  const [targetLang, setTargetLang] = useState("uk");
  const [playAudio, setPlayAudio] = useState(true);
  const [state, setState] = useState<LiveSessionState>("idle");
  const [muted, setMuted] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [remaining, setRemaining] = useState(0);
  const [error, setError] = useState("");
  const [entries, setEntries] = useState<CaptionEntry[]>([]);
  const [liveOriginal, setLiveOriginal] = useState("");
  const [liveTranslated, setLiveTranslated] = useState("");

  const clientRef = useRef<GeminiLiveClient | null>(null);
  const origRef = useRef("");
  const transRef = useRef("");
  const seqRef = useRef(0);
  const feedEndRef = useRef<HTMLDivElement | null>(null);

  const stopSession = () => {
    clientRef.current?.close();
    clientRef.current = null;
    setState("idle");
    setMuted(false);
    setMicLevel(0);
    setRemaining(0);
    setLiveOriginal("");
    setLiveTranslated("");
    origRef.current = "";
    transRef.current = "";
  };

  useEffect(() => {
    return () => {
      clientRef.current?.close();
      clientRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (state !== "connected" || remaining <= 0) return;
    const timer = window.setInterval(() => {
      setRemaining((prev) => {
        if (prev <= 1) {
          stopSession();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, remaining > 0]);

  useEffect(() => {
    feedEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [entries, liveOriginal, liveTranslated]);

  async function startSession() {
    if (state === "connecting" || state === "connected") return;
    pauseMainPlayer();
    setError("");
    setState("connecting");

    try {
      const res = await fetch(`/api/courses/${encodeURIComponent(course.code)}/interpreter-token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target_language: targetLang }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.error || "Kunne ikke starte klasseromstolk akkurat nå.");
      }

      const client = new GeminiLiveClient({
        token: data.token,
        model: data.model,
        setup: data.setup || {},
        playOutputAudio: playAudio,
        callbacks: {
          onState: (next) => {
            setState(next);
            if (next === "closed") {
              clientRef.current = null;
              setMicLevel(0);
            }
          },
          onMicLevel: (lvl) => setMicLevel(lvl),
          onInputTranscript: (chunk) => {
            origRef.current = `${origRef.current}${chunk}`.trimStart();
            setLiveOriginal(origRef.current);
          },
          onOutputTranscript: (chunk) => {
            transRef.current = `${transRef.current}${chunk}`.trimStart();
            setLiveTranslated(transRef.current);
          },
          onTurnComplete: () => {
            const orig = origRef.current.trim();
            const trans = transRef.current.trim();
            if (orig || trans) {
              setEntries((prev) => [...prev.slice(-40), { id: ++seqRef.current, original: orig, translated: trans }]);
            }
            origRef.current = "";
            transRef.current = "";
            setLiveOriginal("");
            setLiveTranslated("");
          },
          onError: (msg) => setError(msg),
        },
      });

      clientRef.current = client;
      await client.connect(true);
      setRemaining(Number(data.max_seconds) || 600);
    } catch (err) {
      stopSession();
      setError(err instanceof Error ? err.message : "Kunne ikke koble til Gemini Live Translate.");
    }
  }

  const active = state === "connecting" || state === "connected";
  const accent = { "--accent": course.accent_color || "#C0563B" } as React.CSSProperties;
  const disabledByTeacher = course.allow_live_voice === false;
  const selectedLang = LANGUAGES.find((l) => l.code === targetLang) ?? LANGUAGES[0];

  return (
    <div className="page interpreter-page" style={accent}>
      <Link href={`/fag/${encodeURIComponent(course.code)}`} className="back-link">
        <ArrowLeft size={17} /> Tilbake til {course.title}
      </Link>

      <header className="interpreter-head">
        <p className="eyebrow eyebrow--accent">
          <Languages size={14} style={{ verticalAlign: "-2px", marginRight: 5 }} />
          Live klasseromstolk · Gemini Live Translate
        </p>
        <h1>{course.title}</h1>
        <p className="course-description">
          Følg undervisningen i sanntid med oversatt stemme i øreproppene og direkte undertekster på ditt språk.
        </p>
      </header>

      <div className="interpreter-privacy">
        <ShieldCheck size={17} />
        <span>
          <strong>100 % personvern:</strong> Ingen innlogging. Lyd strømmes kun i sanntid og lagres aldri på serveren.
        </span>
      </div>

      {disabledByTeacher ? (
        <div className="empty">
          <h2>Skrudd av i dette fagrommet</h2>
          <p>Læreren har skrudd av stemmeveileder og live klasseromstolk for {course.title}.</p>
        </div>
      ) : (
        <section className="interpreter-card">
          <div className="interpreter-controls">
            <label className="interpreter-lang-field">
              <span>Oversett undervisningen til</span>
              <select
                value={targetLang}
                disabled={active}
                onChange={(e) => setTargetLang(e.target.value)}
              >
                {LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.native} — {lang.label}
                  </option>
                ))}
              </select>
            </label>

            <button
              type="button"
              className="button"
              aria-pressed={playAudio}
              onClick={() => {
                const next = !playAudio;
                setPlayAudio(next);
                clientRef.current?.setPlayOutputAudio(next);
              }}
            >
              {playAudio ? <Volume2 size={17} /> : <VolumeX size={17} />}
              {playAudio ? "Lyd + tekst" : "Kun undertekster"}
            </button>
          </div>

          {!active ? (
            <div className="interpreter-start-box">
              <button
                type="button"
                className="button button--accent interpreter-start-btn"
                onClick={() => void startSession()}
              >
                <Mic size={19} /> Start tolk ({selectedLang.native})
              </button>
              <p className="interpreter-tip">
                <Headphones size={15} /> Tips: Bruk ørepropper hvis du har lyd på, så mikrofonen bare hører læreren.
              </p>
            </div>
          ) : (
            <div className="interpreter-live-bar">
              <div className="interpreter-live-status">
                <span className="interpreter-dot" />
                <strong>
                  {state === "connecting"
                    ? "Kobler til Gemini Live Translate …"
                    : muted
                      ? "Mikrofon satt på pause"
                      : `Tolker direkte til ${selectedLang.label}`}
                </strong>
                {remaining > 0 && <time>{formatTimecode(remaining)}</time>}
              </div>

              <div className="interpreter-meter" aria-hidden="true">
                <span style={{ width: `${Math.max(6, Math.round(micLevel * 100))}%` }} />
              </div>

              <div className="interpreter-live-actions">
                <button
                  type="button"
                  className="button"
                  disabled={state !== "connected"}
                  onClick={() => {
                    const next = !muted;
                    setMuted(next);
                    clientRef.current?.setMuted(next);
                  }}
                >
                  {muted ? <MicOff size={16} /> : <Mic size={16} />}
                  {muted ? "Gjenoppta" : "Pause mik"}
                </button>
                <button type="button" className="button interpreter-stop-btn" onClick={stopSession}>
                  <PhoneOff size={16} /> Stopp tolk
                </button>
              </div>
            </div>
          )}

          {error && (
            <p className="interpreter-error" role="alert">
              {error}
            </p>
          )}

          <div className="interpreter-feed" role="log" aria-live="polite" aria-label="Sanntids oversettelse">
            {entries.length === 0 && !liveOriginal && !liveTranslated ? (
              <p className="interpreter-placeholder">
                {state === "connecting" ? (
                  <>
                    <LoaderCircle size={16} className="spin" /> Klargjør sanntidsoversettelse …
                  </>
                ) : active ? (
                  "Lytter … Undertekster dukker opp her så snart læreren snakker."
                ) : (
                  "Trykk «Start tolk» for å høre og lese undervisningen oversatt i sanntid."
                )}
              </p>
            ) : (
              <>
                {entries.map((entry) => (
                  <article key={entry.id} className="interpreter-entry">
                    {entry.original && <p className="interpreter-orig">{entry.original}</p>}
                    {entry.translated && <p className="interpreter-trans">{entry.translated}</p>}
                  </article>
                ))}
                {(liveOriginal || liveTranslated) && (
                  <article className="interpreter-entry interpreter-entry--live">
                    {liveOriginal && <p className="interpreter-orig">{liveOriginal}</p>}
                    {liveTranslated && <p className="interpreter-trans">{liveTranslated}</p>}
                  </article>
                )}
              </>
            )}
            <div ref={feedEndRef} />
          </div>
        </section>
      )}
    </div>
  );
}
