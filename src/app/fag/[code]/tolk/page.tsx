import type { Metadata } from "next";
import Link from "next/link";
import { LiveInterpreterClient } from "@/components/LiveInterpreterClient";
import { getCourseSummaryByCode } from "@/lib/db";
import { normalizeCode, toPublicCourse } from "@/lib/types";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ code: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const code = normalizeCode(decodeURIComponent((await params).code));
  const course = code ? await getCourseSummaryByCode(code).catch(() => null) : null;
  return {
    title: course ? `Live tolk · ${course.title}` : "Live klasseromstolk",
    description: "Sanntids oversettelse av undervisningen med lyd og undertekster — uten elevinnlogging.",
  };
}

export default async function CourseInterpreterPage({ params }: Props) {
  const code = normalizeCode(decodeURIComponent((await params).code));
  const course = code ? await getCourseSummaryByCode(code).catch(() => null) : null;

  if (!course) {
    return (
      <div className="page">
        <div className="empty empty--page">
          <h1>Fant ikke fagrommet</h1>
          <p>Sjekk at klassekoden er skrevet riktig.</p>
          <Link className="button button--primary" href="/mine-fag">Til Mine fag</Link>
        </div>
      </div>
    );
  }

  return <LiveInterpreterClient course={toPublicCourse(course)} />;
}
