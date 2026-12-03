"use client";

import {
  BookOpen, Check, Copy, ExternalLink, FileAudio, FileVideo, KeyRound, Languages, Link2, LoaderCircle,
  LogOut, Plus, QrCode, Rss, Sparkles, Trash2, UploadCloud,
} from "lucide-react";
import Image from "next/image";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { StudyNotesView } from "@/components/StudyNotesView";
import {
  ACCEPTED_MEDIA_FILES, AUDIO_EXTENSION_REGEX, pauseMainPlayer,
  readMediaDuration, VIDEO_EXTENSION_REGEX,
} from "@/lib/media";
import { cleanNotebookFilename, parseNotebookStudyNotes } from "@/lib/notebooklm";
import { COURSE_COLORS, DEFAULT_COLOR, parseEmbedUrl, type Course, type Episode, type Topic } from "@/lib/types";
import { durationLabel, messageFrom, studioJson, studioRequest, uploadMedia } from "./api";
import { formatBytes, isWavFile } from "./audioCompress";
import { StudioModal } from "./StudioModal";

type DialogProps = {
  close: () => void;
  saved: (message: string, course?: Course) => void | Promise<void>;
};

function FormActions({
  busy, close, action, danger = false, disabled = false,
}: {
  busy: boolean;
  close: () => void;
  action: string;
  danger?: boolean;
  disabled?: boolean;
}) {
  return (
    <div className="studio-dialog-actions">
      <button type="button" className="studio-button" onClick={close} disabled={busy}>Avbryt</button>
      <button
        type="submit"
        className={`studio-button ${danger ? "studio-button--danger" : "studio-button--primary"}`}
        disabled={busy || disabled}
      >
        {busy && <LoaderCircle size={16} className="studio-spinner" />}
        {action}
      </button>
    </div>
  );
}

function useSave() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);

  async function run(task: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await task();
    } catch (failure) {
      setError(messageFrom(failure));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return { busy, error, run };
}

export function CourseDialog({ course, close, saved }: DialogProps & { course?: Course }) {
  const { busy, error, run } = useSave();
  const [color, setColor] = useState<string>(course?.accent_color || DEFAULT_COLOR);
  const [allowLiveVoice, setAllowLiveVoice] = useState<boolean>(course?.allow_live_voice !== false);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    void run(async () => {
      const result = await studioRequest<{ course: Course }>(
        course ? `/api/courses/${course.id}` : "/api/courses",
        studioJson(course ? "PATCH" : "POST", { ...data, accent_color: color, allow_live_voice: allowLiveVoice }),
      );
      await saved(course ? "Fagrommet er oppdatert." : "Fagrommet er opprettet.", result.course);
    });
  }

  return (
    <StudioModal title={course ? "Rediger fagrom" : "Nytt fagrom"} busy={busy} close={close}>
      <form className="studio-form" onSubmit={submit}>
        <label>Tittel<input name="title" defaultValue={course?.title} placeholder="F.eks. Historie VG3" required maxLength={100} /></label>
        <div className="studio-form-row">
          <label>Fag<input name="subject" defaultValue={course?.subject} placeholder="Historie" required maxLength={80} /></label>
          <label>Klasse<input name="class_label" defaultValue={course?.class_label} placeholder="VG3" maxLength={40} /></label>
        </div>
        <label>Beskrivelse<textarea name="description" defaultValue={course?.description} rows={3} maxLength={1200} /></label>
        <label>
          NotebookLM-lenke <span className="studio-optional">valgfritt</span>
          <input name="notebook_url" type="url" defaultValue={course?.notebook_url} placeholder="https://notebooklm.google.com/notebook/…" maxLength={500} />
          <small>Gir deg én snarvei rett til notatboka der du lager podkaster og videoer for faget.</small>
        </label>
        <label>
          Klassekode <span className="studio-optional">{course ? "" : "valgfritt"}</span>
          <input name="code" className="studio-code-input" defaultValue={course?.code} placeholder="HIST-VG3" autoCapitalize="characters" maxLength={32} spellCheck={false} />
          {!course && <small>La feltet stå tomt for å få en automatisk kode.</small>}
        </label>
        <fieldset className="studio-colors">
          <legend>Fagfarge</legend>
          <div>
            {COURSE_COLORS.map(({ name, value }) => {
              const selected = color.toLowerCase() === value.toLowerCase();
              return (
                <label key={value} title={name} style={{ backgroundColor: value }}>
                  <input type="radio" name="color_choice" value={value} checked={selected} onChange={() => setColor(value)} aria-label={name} />
                  {selected && <Check size={17} aria-hidden="true" />}
                </label>
              );
            })}
          </div>
        </fieldset>
        <label className="studio-nb-check">
          <input
            type="checkbox"
            checked={allowLiveVoice}
            onChange={(e) => setAllowLiveVoice(e.target.checked)}
          />
          <span>
            <strong>Tillat stemmeveileder og live klasseromstolk</strong>
            <small>Lar elevene snakke med «Rekk opp hånda», øve til muntlig og bruke sanntidstolk i dette fagrommet.</small>
          </span>
        </label>
        {error && <p className="studio-error" role="alert">{error}</p>}
        <FormActions busy={busy} close={close} action={course ? "Lagre endringer" : "Opprett fagrom"} />
      </form>
    </StudioModal>
  );
}

export function TopicDialog({ course, topic, close, saved }: DialogProps & { course: Course; topic?: Topic }) {
  const { busy, error, run } = useSave();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    void run(async () => {
      await studioRequest(
        topic ? `/api/topics/${topic.id}` : `/api/courses/${course.id}/topics`,
        studioJson(topic ? "PATCH" : "POST", data),
      );
      await saved(topic ? "Kapittelet er oppdatert." : "Kapittelet er opprettet.");
    });
  }

  return (
    <StudioModal title={topic ? "Rediger kapittel" : "Nytt kapittel"} busy={busy} close={close}>
      <form className="studio-form" onSubmit={submit}>
        <label>Tittel<input name="title" defaultValue={topic?.title} placeholder="F.eks. Mellomkrigstiden" required maxLength={100} /></label>
        <label>Beskrivelse<textarea name="description" defaultValue={topic?.description} rows={3} maxLength={1200} /></label>
        <label>
          NotebookLM-lenke <span className="studio-optional">valgfritt</span>
          <input name="notebook_url" type="url" defaultValue={topic?.notebook_url} placeholder="https://notebooklm.google.com/notebook/…" maxLength={500} />
          <small>Bruk denne hvis kapittelet har en egen notatbok i NotebookLM.</small>
        </label>
        {error && <p className="studio-error" role="alert">{error}</p>}
        <FormActions busy={busy} close={close} action={topic ? "Lagre endringer" : "Opprett kapittel"} />
      </form>
    </StudioModal>
  );
}

const currentMedia = {
  audio: { icon: FileAudio, label: "Lydfil" },
  video: { icon: FileVideo, label: "Videofil" },
  embed: { icon: Link2, label: "YouTube- eller Vimeo-video" },
} as const;

export function EpisodeDialog({
  course, topic, episode, initialFile, maxUploadMb, close, saved,
}: DialogProps & { course: Course; topic: Topic; episode?: Episode; initialFile?: File; maxUploadMb: number }) {
  const { busy, error, run } = useSave();
  const [replacing, setReplacing] = useState(false);
  const showMedia = !episode || replacing;
  const [mode, setMode] = useState<"file" | "link">("file");
  const [file, setFile] = useState<File>();
  const [fileError, setFileError] = useState("");
  const [compressWav, setCompressWav] = useState(true);
  const [title, setTitle] = useState(episode?.title || "");
  const [description, setDescription] = useState(episode?.description || "");
  const [studyNotes, setStudyNotes] = useState(episode?.study_notes || "");
  const [showPasteBox, setShowPasteBox] = useState(false);
  const [rawPaste, setRawPaste] = useState("");
  const [pasteNotice, setPasteNotice] = useState("");
  const [lastFileTitle, setLastFileTitle] = useState("");
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [uploadStage, setUploadStage] = useState("");
  const filePicker = useRef<HTMLInputElement>(null);
  const duration = useRef<Promise<number>>(Promise.resolve(0));

  function chooseFile(selection: File) {
    setFileError("");
    if (!AUDIO_EXTENSION_REGEX.test(selection.name) && !VIDEO_EXTENSION_REGEX.test(selection.name)) {
      setFileError("Velg en lyd- eller videofil i et av formatene som er oppgitt.");
      return;
    }
    const maxRawBytes = isWavFile(selection) ? Math.max(maxUploadMb * 5, 250) * 1024 * 1024 : maxUploadMb * 1024 * 1024;
    if (selection.size > maxRawBytes) {
      setFileError(`Filen er for stor. Maks størrelse er ${maxUploadMb} MB. Lengre videoer kan legges på YouTube og lenkes inn.`);
      return;
    }
    setFile(selection);
    const filename = cleanNotebookFilename(selection.name);
    if (!title.trim() || title === lastFileTitle) setTitle(filename);
    setLastFileTitle(filename);
    duration.current = readMediaDuration(selection);
  }

  useEffect(() => {
    if (initialFile) chooseFile(initialFile);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialFile]);

  function applyNotebookPaste() {
    const parsed = parseNotebookStudyNotes(rawPaste);
    if (!parsed.description && !parsed.studyNotes) return;
    if (parsed.description && !description.trim()) setDescription(parsed.description);
    if (parsed.studyNotes) {
      setStudyNotes((prev) => (prev.trim() ? `${prev.trim()}\n\n${parsed.studyNotes}` : parsed.studyNotes));
    }
    setRawPaste("");
    setShowPasteBox(false);
    setPasteNotice("Fylt ut fra NotebookLM.");
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    const uploading = showMedia && mode === "file";
    if (uploading && !file) {
      setFileError("Velg en fil for å fortsette.");
      return;
    }

    void run(async () => {
      try {
        let fields: Record<string, unknown> = {
          ...values,
          title,
          description,
          study_notes: studyNotes,
        };
        if (uploading && file) {
          let fileToUpload = file;
          let measuredDuration = 0;

          if (compressWav && isWavFile(file)) {
            setUploadStage("Komprimerer WAV-lyd fra NotebookLM …");
            setProgress(0);
            const { compressAudioForUpload } = await import("./audioCompress");
            const result = await compressAudioForUpload(file, setUploadStage);
            fileToUpload = result.file;
            measuredDuration = result.durationSeconds;
            if (result.compressed) {
              setUploadStage(`Laster opp (${formatBytes(result.originalBytes)} → ${formatBytes(result.finalBytes)})`);
            } else {
              setUploadStage("Laster opp");
            }
          } else {
            setUploadStage("Laster opp");
            setProgress(0);
          }

          if (fileToUpload.size > maxUploadMb * 1024 * 1024) {
            throw new Error(`Filen er for stor (${formatBytes(fileToUpload.size)}). Maks størrelse er ${maxUploadMb} MB. Lengre videoer kan legges på YouTube og lenkes inn.`);
          }

          const uploadPath = await uploadMedia(fileToUpload, course.id, setProgress);
          const finalDuration = measuredDuration || (await duration.current);
          fields = { ...fields, upload_path: uploadPath, duration_seconds: finalDuration };
        }
        if (episode) {
          await studioRequest(`/api/episodes/${episode.id}`, studioJson("PATCH", fields));
        } else {
          await studioRequest("/api/episodes", studioJson("POST", { ...fields, course_id: course.id, topic_id: topic.id }));
        }
        await saved(episode ? "Episoden er oppdatert." : "Episoden er publisert.");
      } finally {
        setProgress(null);
        setUploadStage("");
      }
    });
  }

  function toggleReplace() {
    setReplacing((value) => !value);
    setFile(undefined);
    setFileError("");
    duration.current = Promise.resolve(0);
  }

  const FileIcon = file && VIDEO_EXTENSION_REGEX.test(file.name) ? FileVideo : FileAudio;
  const current = episode ? currentMedia[episode.media_type] : null;
  const wavSelected = Boolean(file && isWavFile(file));

  const mediaFields = showMedia && (
    <>
      <div className="studio-mode-switch" role="group" aria-label="Mediekilde">
        <button type="button" aria-pressed={mode === "file"} disabled={busy} onClick={() => setMode("file")}><UploadCloud size={16} /> Last opp fil</button>
        <button type="button" aria-pressed={mode === "link"} disabled={busy} onClick={() => setMode("link")}><Link2 size={16} /> YouTube / Vimeo</button>
      </div>
      {mode === "file" ? (
        <>
          <div
            className={`studio-dropzone${dragging ? " studio-dropzone--active" : ""}`}
            onDragOver={(event) => {
              event.preventDefault();
              if (!busy) setDragging(true);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
            }}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              const selected = event.dataTransfer.files[0];
              if (selected && !busy) chooseFile(selected);
            }}
          >
            <input
              hidden
              type="file"
              accept={ACCEPTED_MEDIA_FILES}
              ref={filePicker}
              disabled={busy}
              onChange={(event) => {
                const selected = event.currentTarget.files?.[0];
                if (selected) chooseFile(selected);
                event.currentTarget.value = "";
              }}
            />
            {file ? <FileIcon size={27} /> : <UploadCloud size={27} />}
            <strong>{file ? `${file.name} (${formatBytes(file.size)})` : "Dra en lyd- eller videofil fra NotebookLM hit"}</strong>
            <button type="button" className="studio-button" disabled={busy} onClick={() => filePicker.current?.click()}>
              {file ? "Velg en annen fil" : "Velg fil"}
            </button>
            <small>MP3, M4A, WAV, OGG, AAC, FLAC, MP4, WEBM og MOV, maks {maxUploadMb} MB (WAV fra NotebookLM komprimeres automatisk).</small>
            {fileError && <p className="studio-error" role="alert">{fileError}</p>}
          </div>
          {wavSelected && (
            <label className="studio-nb-check">
              <input type="checkbox" checked={compressWav} disabled={busy} onChange={(e) => setCompressWav(e.target.checked)} />
              <span>
                <strong>Komprimer WAV til M4A før opplasting</strong>
                <small>Anbefalt for NotebookLM — krymper filen til en brøkdel og gjør strømming raskere for elevene.</small>
              </span>
            </label>
          )}
        </>
      ) : (
        <label>Videolenke<input name="embed_url" type="url" placeholder="https://www.youtube.com/watch?v=…" required /></label>
      )}
    </>
  );

  return (
    <StudioModal title={episode ? "Rediger episode" : "Ny episode"} busy={busy} close={close}>
      <form className="studio-form" onSubmit={submit}>
        {!episode && mediaFields}
        <label>Tittel<input name="title" value={title} onChange={(event) => setTitle(event.target.value)} required maxLength={140} /></label>
        {episode && (
          <label>
            Kapittel
            <select name="topic_id" defaultValue={episode.topic_id}>
              {course.topics.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
            </select>
          </label>
        )}

        <div className="studio-nb-paste-bar">
          <button
            type="button"
            className="studio-nb-link-btn"
            aria-expanded={showPasteBox}
            onClick={() => { setShowPasteBox((v) => !v); setPasteNotice(""); }}
          >
            <Sparkles size={15} /> {showPasteBox ? "Skjul NotebookLM-import" : "Lim inn studieguide / notater fra NotebookLM"}
          </button>
          {pasteNotice && <span className="studio-nb-copied">{pasteNotice}</span>}
        </div>
        {showPasteBox && (
          <div className="studio-nb-paste-box">
            <textarea
              rows={4}
              value={rawPaste}
              onChange={(e) => setRawPaste(e.target.value)}
              placeholder="Lim inn tekst fra Study Guide, Briefing Doc eller chatten i NotebookLM …"
            />
            <div className="studio-nb-paste-actions">
              <small>Markdown ryddes automatisk og fyller ut beskrivelse + nøkkelpunkter.</small>
              <button type="button" className="studio-button" disabled={!rawPaste.trim()} onClick={applyNotebookPaste}>
                Fyll ut automatisk
              </button>
            </div>
          </div>
        )}

        <label>Beskrivelse<textarea name="description" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={1600} /></label>
        <label>Nøkkelpunkter og refleksjonsspørsmål<textarea name="study_notes" rows={4} value={studyNotes} onChange={(e) => setStudyNotes(e.target.value)} maxLength={8000} /></label>
        {episode && current && (
          <section className="studio-replace" aria-label="Lyd eller video">
            <div className="studio-replace-current">
              <current.icon size={18} aria-hidden />
              <span><small>Nå</small>{current.label}{episode.duration_seconds > 0 && ` · ${durationLabel(episode.duration_seconds)}`}</span>
              <button type="button" className="studio-button" aria-expanded={replacing} disabled={busy} onClick={toggleReplace}>
                {replacing ? "Behold nåværende" : "Bytt fil eller lenke"}
              </button>
            </div>
            {replacing && (
              <>
                {mediaFields}
                <p className="studio-muted">
                  Elevene beholder fremdriften sin i episoden.{episode.media_type !== "embed" && " Den gamle filen slettes når du lagrer."}
                </p>
              </>
            )}
          </section>
        )}
        {progress !== null && (
          <div className="studio-upload-progress" role="status">
            <span>{progress === 100 ? (episode ? "Lagrer endringene" : "Lagrer episoden") : (uploadStage || "Laster opp")}</span>
            <span>{progress} %</span>
            <progress value={progress} max={100} aria-label="Opplasting" />
          </div>
        )}
        {error && <p className="studio-error" role="alert">{error}</p>}
        <FormActions busy={busy} close={close} action={episode ? "Lagre endringer" : "Publiser episode"} />
      </form>
    </StudioModal>
  );
}

export function ShareDialog({ course, close }: { course: Course; close: () => void }) {
  const [link, setLink] = useState("");
  const [rssLink, setRssLink] = useState("");
  const [copyState, setCopyState] = useState<"idle" | "copied" | "fallback">("idle");
  const [rssCopied, setRssCopied] = useState(false);
  const linkField = useRef<HTMLInputElement>(null);
  const path = `/fag/${encodeURIComponent(course.code)}`;
  const rssPath = `${path}/feed.xml`;

  useEffect(() => {
    setLink(new URL(path, window.location.origin).href);
    setRssLink(new URL(rssPath, window.location.origin).href);
  }, [path, rssPath]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setCopyState("copied");
    } catch {
      linkField.current?.select();
      setCopyState(document.execCommand("copy") ? "copied" : "fallback");
    }
  }

  async function copyRss() {
    try {
      await navigator.clipboard.writeText(rssLink);
      setRssCopied(true);
      window.setTimeout(() => setRssCopied(false), 2500);
    } catch {
      /* Ignorer */
    }
  }

  return (
    <StudioModal title="Del med klassen" close={close} wide>
      <div className="studio-share">
        <div className="studio-share-description">
          <QrCode size={22} />
          <h3>{course.title}</h3>
          <p>Be elevene skanne koden med mobilkameraet eller skrive inn klassekoden i Lytterom.</p>
        </div>
        <div className="studio-qr">
          {link && <Image unoptimized src={`/api/qr?code=${encodeURIComponent(course.code)}`} width={256} height={256} alt={`QR-kode til ${course.title}`} />}
        </div>
        <div className="studio-share-code"><span>Klassekode</span><strong>{course.code}</strong></div>
        <label className="studio-share-link">Elevlenke<input ref={linkField} readOnly value={link} onFocus={(event) => event.currentTarget.select()} /></label>
        <label className="studio-share-link">
          Podkast-RSS (Apple Podcasts / Pocket Casts)
          <input readOnly value={rssLink} onFocus={(event) => event.currentTarget.select()} />
        </label>
        <div className="studio-share-actions">
          <button type="button" className="studio-button studio-button--primary" onClick={copy} disabled={!link}>
            {copyState === "copied" ? <Check size={16} /> : <Copy size={16} />}
            {copyState === "copied" ? "Lenke kopiert" : "Kopier elevlenke"}
          </button>
          <button type="button" className="studio-button" onClick={copyRss} disabled={!rssLink}>
            {rssCopied ? <Check size={16} /> : <Rss size={16} />}
            {rssCopied ? "RSS kopiert" : "Kopier RSS-strøm"}
          </button>
          <a className="studio-button" href={path} target="_blank" rel="noreferrer"><ExternalLink size={16} /> Se som elev</a>
          {course.allow_live_voice !== false && (
            <a className="studio-button" href={`${path}/tolk`} target="_blank" rel="noreferrer"><Languages size={16} /> Live tolk</a>
          )}
        </div>
        {copyState === "fallback" && <p role="status">Lenken er markert. Kopier den med tastaturet.</p>}
      </div>
    </StudioModal>
  );
}

export function AccountDialog({ close, onLoggedOutAll }: { close: () => void; onLoggedOutAll: () => void }) {
  const { busy, error, run } = useSave();
  const [notice, setNotice] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");

  function submitPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setNotice("");
    if (newPassword !== confirmPassword) {
      setNotice("");
      return;
    }
    void run(async () => {
      await studioRequest("/api/auth/password", studioJson("POST", {
        current_password: currentPassword,
        new_password: newPassword,
      }));
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setNotice("Passordet er oppdatert, og alle andre enheter/utvidelsesnøkler er logget ut.");
    });
  }

  function logoutAll() {
    setNotice("");
    void run(async () => {
      await studioRequest("/api/auth/logout-all", { method: "POST" });
      onLoggedOutAll();
    });
  }

  const mismatch = confirmPassword.length > 0 && newPassword !== confirmPassword;

  return (
    <StudioModal title="Konto og sikkerhet" close={close} busy={busy}>
      <form className="studio-form" onSubmit={submitPassword}>
        <label>
          Nåværende passord
          <input
            type="password"
            autoComplete="current-password"
            required
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
          />
        </label>
        <label>
          Nytt passord
          <input
            type="password"
            autoComplete="new-password"
            required
            minLength={8}
            maxLength={200}
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
          />
          <small>Minst 8 tegn. Gamle innlogginger og utvidelsesnøkler blir automatisk ugyldige.</small>
        </label>
        <label>
          Gjenta nytt passord
          <input
            type="password"
            autoComplete="new-password"
            required
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
          />
        </label>
        {mismatch && <p className="studio-error" role="alert">Passordene er ikke like.</p>}
        {error && <p className="studio-error" role="alert">{error}</p>}
        {notice && <p className="studio-nb-copied" role="status">{notice}</p>}
        <div className="studio-dialog-actions">
          <button
            type="button"
            className="studio-button studio-button--ghost-danger"
            disabled={busy}
            onClick={logoutAll}
          >
            <LogOut size={15} /> Logg ut alle enheter
          </button>
          <button
            type="submit"
            className="studio-button studio-button--primary"
            disabled={busy || mismatch || newPassword.length < 8 || !currentPassword}
          >
            {busy ? <LoaderCircle size={15} className="studio-spinner" /> : <KeyRound size={15} />}
            Bytt passord
          </button>
        </div>
      </form>
    </StudioModal>
  );
}

export function PreviewDialog({ episode, close }: { episode: Episode; close: () => void }) {
  const [error, setError] = useState(false);
  const safeEmbed = episode.media_type === "embed" ? parseEmbedUrl(episode.embed_url || episode.media_url) : null;

  useEffect(() => {
    pauseMainPlayer();
  }, []);

  return (
    <StudioModal title="Testavspilling" close={close} wide>
      <section className="studio-preview">
        <h3>{episode.title}</h3>
        {episode.description && <p>{episode.description}</p>}
        {episode.media_type === "audio" && (
          <audio src={episode.media_url} controls preload="metadata" onPlay={pauseMainPlayer} onError={() => setError(true)} />
        )}
        {episode.media_type === "video" && (
          <video src={episode.media_url} controls playsInline preload="metadata" onPlay={pauseMainPlayer} onError={() => setError(true)} />
        )}
        {episode.media_type === "embed" && (
          safeEmbed ? (
            <iframe src={safeEmbed} title={episode.title} allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowFullScreen />
          ) : (
            <p className="studio-error">Videolenken er ugyldig eller støttes ikke.</p>
          )
        )}
        {error && <p className="studio-error" role="alert">Nettleseren kunne ikke spille av denne filen.</p>}
        {episode.study_notes?.trim() && (
          <div className="studio-preview-notes">
            <BookOpen size={18} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <strong>Nøkkelpunkter og refleksjonsspørsmål</strong>
              <div style={{ marginTop: 8 }}>
                <StudyNotesView notes={episode.study_notes} />
              </div>
            </div>
          </div>
        )}
      </section>
    </StudioModal>
  );
}

export function DeleteDialog({
  title, detail, kind, endpoint, close, saved,
}: DialogProps & { title: string; detail: string; kind: "fagrom" | "kapittel" | "episode"; endpoint: string }) {
  const { busy, error, run } = useSave();
  const result = { fagrom: "Fagrommet", kapittel: "Kapittelet", episode: "Episoden" }[kind];

  return (
    <StudioModal title={`Slett ${kind}`} close={close} busy={busy}>
      <form className="studio-form" onSubmit={(event) => {
        event.preventDefault();
        void run(async () => {
          await studioRequest(endpoint, { method: "DELETE" });
          await saved(`${result} er slettet.`);
        });
      }}>
        <p className="studio-delete-text"><Trash2 size={19} /><strong>{title}</strong></p>
        <p className="studio-delete-detail">{detail}</p>
        {error && <p className="studio-error" role="alert">{error}</p>}
        <FormActions busy={busy} close={close} action={`Slett ${kind}`} danger />
      </form>
    </StudioModal>
  );
}

export function AddButton({ children, onClick, primary = false }: { children: ReactNode; onClick: () => void; primary?: boolean }) {
  return <button className={`studio-button${primary ? " studio-button--primary" : ""}`} onClick={onClick}><Plus size={17} /> {children}</button>;
}
