"use client";

import { useEffect, useState } from "react";
import { BarChart3, CheckCircle2, Flame, Hand, Headphones, Info, LoaderCircle, RotateCcw, ShieldCheck } from "lucide-react";
import type { CourseInsights } from "@/lib/db";
import { formatTimecode, type Course } from "@/lib/types";
import { messageFrom, studioRequest } from "./api";
import { StudioModal } from "./StudioModal";

export function InsightsDialog({ course, close }: { course: Course; close: () => void }) {
  const [insights, setInsights] = useState<CourseInsights | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoading(true);
    setError("");
    studioRequest<{ insights: CourseInsights }>(`/api/courses/${encodeURIComponent(course.id)}/insights`)
      .then((res) => setInsights(res.insights))
      .catch((failure) => setError(messageFrom(failure)))
      .finally(() => setLoading(false));
  }, [course.id]);

  return (
    <StudioModal title={`Klasseromsinnsikt · ${course.title}`} close={close} wide>
      <div className="studio-insights">
        <div className="studio-insights-privacy">
          <ShieldCheck size={17} />
          <span>
            <strong>100 % anonymt:</strong> Viser bare samlede tall per episode — ingen elevnavn, kontoer eller IP-adresser lagres.
          </span>
        </div>

        {loading && (
          <div className="studio-loading" style={{ padding: "36px 16px" }}>
            <LoaderCircle className="studio-spinner" size={22} /> Henter innsikt …
          </div>
        )}

        {error && <p className="studio-error" role="alert">{error}</p>}

        {!loading && insights && !insights.schema_ready && (
          <div className="studio-pod-notice" role="status">
            <Info size={18} />
            <div>
              <strong>Databasen må oppdateres</strong>
              <p>Kjør oppdatert <code>supabase/schema.sql</code> i Supabase SQL Editor for å aktivere anonym klasseromsinnsikt.</p>
            </div>
          </div>
        )}

        {!loading && insights && insights.schema_ready && (
          <>
            <div className="studio-insights-kpis">
              <div className="studio-kpi">
                <Headphones size={16} />
                <strong>{insights.total_plays}</strong>
                <span>Avspillinger</span>
              </div>
              <div className="studio-kpi">
                <CheckCircle2 size={16} />
                <strong>{insights.total_completions}</strong>
                <span>Fullført</span>
              </div>
              <div className="studio-kpi">
                <RotateCcw size={16} />
                <strong>{insights.total_rewinds}</strong>
                <span>Tilbakespolinger</span>
              </div>
              <div className="studio-kpi">
                <Hand size={16} />
                <strong>{insights.total_questions}</strong>
                <span>Rekk opp hånda</span>
              </div>
            </div>

            {insights.episodes.length === 0 ? (
              <p className="studio-muted">Ingen episoder i dette fagrommet ennå.</p>
            ) : (
              <ol className="studio-insights-list">
                {insights.episodes.map((ep) => (
                  <li key={ep.episode_id} className="studio-insights-item">
                    <div className="studio-insights-head">
                      <div>
                        <small>{ep.topic_title}</small>
                        <h3>{ep.title}</h3>
                      </div>
                      <span className="studio-insights-rate">
                        <BarChart3 size={14} /> {ep.plays} avspillinger · {ep.completion_rate} % fullført
                      </span>
                    </div>

                    <div className="studio-insights-bar" aria-hidden="true">
                      <span style={{ width: `${ep.completion_rate}%` }} />
                    </div>

                    {ep.hotspots.length > 0 ? (
                      <div className="studio-hotspots">
                        <span className="studio-hotspots-label">
                          <Flame size={14} /> Punkter klassen spolte tilbake eller spurte om:
                        </span>
                        <ul>
                          {ep.hotspots.map((spot) => (
                            <li key={spot.bucket_sec}>
                              <time>{formatTimecode(spot.bucket_sec)}</time>
                              <div className="studio-hotspot-body">
                                <span className="studio-hotspot-counts">
                                  {spot.rewinds > 0 && `${spot.rewinds} tilbakespoling${spot.rewinds === 1 ? "" : "er"}`}
                                  {spot.rewinds > 0 && spot.questions > 0 && " · "}
                                  {spot.questions > 0 && `${spot.questions} spørsmål`}
                                </span>
                                {spot.snippet && <q>{spot.snippet}…</q>}
                              </div>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : (
                      <p className="studio-insights-quiet">Ingen tilbakespolings- eller spørsmålstopper registrert ennå.</p>
                    )}
                  </li>
                ))}
              </ol>
            )}
          </>
        )}
      </div>
    </StudioModal>
  );
}
