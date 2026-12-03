import { NextResponse } from "next/server";
import { clientIp, handle, HttpError, limitAttemptsPersistent, readJson } from "@/lib/auth";
import { getEpisode, recordEpisodeEvent } from "@/lib/db";
import type { EpisodeEventType } from "@/lib/types";

const ALLOWED_EVENTS = new Set<EpisodeEventType>(["play", "complete", "rewind"]);

type Context = { params: Promise<{ id: string }> };

/**
 * Mottar 100 % anonyme avspillingshendelser (avspilling, fullføring, tilbakespoling).
 * Lagrer aldri IP-adresse, cookies, enhets-ID eller personopplysninger — kun aggregater for læreren.
 */
export async function POST(request: Request, { params }: Context) {
  return handle(async () => {
    const { id } = await params;
    await limitAttemptsPersistent(`telemetry-ip:${clientIp(request)}`, 240, 60 * 60_000);

    const body = await readJson(request);
    const eventType = String(body.event_type || "") as EpisodeEventType;
    if (!ALLOWED_EVENTS.has(eventType)) {
      throw new HttpError(400, "Ugyldig hendelsestype.");
    }

    const episode = await getEpisode(id);
    if (!episode) return new NextResponse(null, { status: 204 });

    const positionSec = Math.max(0, Math.min(86_400, Math.round(Number(body.position_seconds) || 0)));
    await recordEpisodeEvent(episode.course_id, episode.id, eventType, positionSec);
    return new NextResponse(null, { status: 204 });
  });
}
