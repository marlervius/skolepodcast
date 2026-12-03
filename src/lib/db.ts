import { randomUUID } from "node:crypto";
import { HttpError } from "./auth";
import { DEMO_COURSE_ID, DEMO_EMAIL, DEMO_TEACHER_ID, demoCourse, demoEpisodes, demoTopics } from "./demo";
import { check, supabase } from "./supabase";
import type {
  Course,
  CourseSummary,
  Episode,
  EpisodeEventType,
  EpisodeVariant,
  MediaType,
  Teacher,
  Topic,
  TranscriptSegment,
} from "./types";

function isMissingColumn(error: { code?: string; message?: string } | null, columnPattern: RegExp) {
  if (!error) return false;
  return (error.code === "42703" || error.code === "PGRST204") && columnPattern.test(error.message ?? "");
}

function isMissingRelationOrFn(error: { code?: string; message?: string } | null) {
  if (!error) return false;
  return (
    error.code === "42P01" ||
    error.code === "42883" ||
    error.code === "PGRST202" ||
    error.code === "PGRST205" ||
    /does not exist|could not find the (?:table|function)/i.test(error.message ?? "")
  );
}

function isMissingNotebookColumn(error: { code?: string; message?: string } | null) {
  return isMissingColumn(error, /notebook_url/i);
}

function throwNotebookMigrationHint(): never {
  throw new HttpError(500, "Databasen må oppdateres for NotebookLM-lenker. Kjør supabase/schema.sql i Supabase SQL Editor.");
}

/*
 * Datalaget. Alt går via Supabase (PostgreSQL) med service role-nøkkelen.
 * Tabellene og visningen course_summaries er definert i supabase/schema.sql.
 */

let seeded: Promise<void> | null = null;

/** Henter klienten og sørger for at eksempelfaget finnes. Seedingen kjøres én gang per serverinstans. */
async function db() {
  const client = supabase();
  seeded ??= seedDemo().catch((error) => {
    seeded = null;
    throw error;
  });
  await seeded;
  return client;
}

/**
 * Legger inn eksempelfaget Historie VG3 hvis det mangler, og oppgraderer gamle .wav-demolenker til .m4a.
 * Demokontoen får et passord-hash som aldri kan stemme, så ingen kan logge inn på den.
 */
async function seedDemo() {
  const client = supabase();
  const existing = check(await client.from("teachers").select("id").eq("id", DEMO_TEACHER_ID).maybeSingle());
  if (existing) {
    // Oppgrader eksisterende demokopier fra .wav til komprimerte .m4a-filer.
    const demoRowsRes = await client
      .from("episodes")
      .select("id, media_url")
      .eq("course_id", DEMO_COURSE_ID);
    if (!demoRowsRes.error && Array.isArray(demoRowsRes.data)) {
      const stale = demoRowsRes.data.filter(
        (row) => typeof row.media_url === "string" && /^\/demo\/historie-\d+\.wav$/.test(row.media_url),
      );
      await Promise.all(
        stale.map((row) =>
          client
            .from("episodes")
            .update({ media_url: row.media_url.replace(/\.wav$/, ".m4a") })
            .eq("id", row.id),
        ),
      );
    }
    return;
  }
  const ignore = { onConflict: "id", ignoreDuplicates: true };
  check(await client.from("teachers").upsert({ id: DEMO_TEACHER_ID, name: "Demolærer Historie", email: DEMO_EMAIL, password_hash: "!" }, ignore));
  check(await client.from("courses").upsert({ id: DEMO_COURSE_ID, teacher_id: DEMO_TEACHER_ID, ...demoCourse }, ignore));
  check(await client.from("topics").upsert(demoTopics, ignore));
  check(await client.from("episodes").upsert(demoEpisodes, ignore));
}

/* ---------- Lærere ---------- */

const TEACHER_FIELDS_V2 = "id, name, email, token_version, created_at";
const TEACHER_FIELDS_V1 = "id, name, email, created_at";

function normalizeTeacher(row: (Teacher & { token_version?: number }) | null): Teacher | null {
  if (!row) return null;
  return { ...row, token_version: typeof row.token_version === "number" ? row.token_version : 1 };
}

export async function createTeacher(name: string, email: string, passwordHash: string): Promise<Teacher> {
  const client = await db();
  const res = await client
    .from("teachers")
    .insert({ id: randomUUID(), name, email, password_hash: passwordHash })
    .select(TEACHER_FIELDS_V2)
    .single();
  if (isMissingColumn(res.error, /token_version/i)) {
    const fallback = check(
      await client
        .from("teachers")
        .insert({ id: randomUUID(), name, email, password_hash: passwordHash })
        .select(TEACHER_FIELDS_V1)
        .single(),
    ) as Teacher;
    return { ...fallback, token_version: 1 };
  }
  return normalizeTeacher(check(res) as Teacher)!;
}

export async function getTeacher(id: string): Promise<Teacher | null> {
  const client = await db();
  const res = await client.from("teachers").select(TEACHER_FIELDS_V2).eq("id", id).maybeSingle();
  if (isMissingColumn(res.error, /token_version/i)) {
    return normalizeTeacher(check(await client.from("teachers").select(TEACHER_FIELDS_V1).eq("id", id).maybeSingle()) as Teacher | null);
  }
  return normalizeTeacher(check(res) as Teacher | null);
}

export async function findTeacherByEmail(email: string): Promise<(Teacher & { password_hash: string }) | null> {
  const client = await db();
  const row = check(await client.from("teachers").select("*").eq("email", email.toLowerCase()).maybeSingle()) as
    | (Teacher & { password_hash: string })
    | null;
  if (!row) return null;
  return { ...row, token_version: typeof row.token_version === "number" ? row.token_version : 1 };
}

export async function findTeacherWithPasswordById(id: string): Promise<(Teacher & { password_hash: string }) | null> {
  const client = await db();
  const row = check(await client.from("teachers").select("*").eq("id", id).maybeSingle()) as
    | (Teacher & { password_hash: string })
    | null;
  if (!row) return null;
  return { ...row, token_version: typeof row.token_version === "number" ? row.token_version : 1 };
}

/** Oppdaterer passordet og øker token_version slik at alle tidligere sesjoner og utvidelsesnøkler ugyldiggjøres. */
export async function updateTeacherPassword(id: string, passwordHash: string): Promise<number> {
  const client = await db();
  const current = await getTeacher(id);
  const nextVersion = (current?.token_version ?? 1) + 1;
  const res = await client.from("teachers").update({ password_hash: passwordHash, token_version: nextVersion }).eq("id", id);
  if (isMissingColumn(res.error, /token_version/i)) {
    check(await client.from("teachers").update({ password_hash: passwordHash }).eq("id", id));
    return 1;
  }
  check(res);
  return nextVersion;
}

/** Øker token_version for å logge ut alle enheter og tilbakekalle alle utstedte utvidelsesnøkler. */
export async function bumpTeacherTokenVersion(id: string): Promise<number> {
  const client = await db();
  const current = await getTeacher(id);
  const nextVersion = (current?.token_version ?? 1) + 1;
  const res = await client.from("teachers").update({ token_version: nextVersion }).eq("id", id);
  if (isMissingColumn(res.error, /token_version/i)) {
    return 1;
  }
  check(res);
  return nextVersion;
}

/* ---------- Persistent rate-limiting ---------- */

export async function checkPersistentRateLimit(
  key: string,
  max: number,
  windowMs: number,
): Promise<{ allowed: boolean; retryAfterMs: number } | null> {
  try {
    const client = supabase();
    const res = await client.rpc("check_rate_limit", { p_key: key, p_max: max, p_window_ms: windowMs });
    if (res.error) {
      if (isMissingRelationOrFn(res.error)) return null;
      console.error("[rate-limit]", res.error.message);
      return null;
    }
    const row = Array.isArray(res.data) ? res.data[0] : res.data;
    if (!row || typeof row.allowed !== "boolean") return null;
    return { allowed: row.allowed, retryAfterMs: Number(row.retry_after_ms) || 0 };
  } catch {
    return null;
  }
}

/* ---------- Fagrom ---------- */

function summaries() {
  return supabase().from("course_summaries").select("*");
}

export async function listTeacherCourses(teacherId: string): Promise<CourseSummary[]> {
  await db();
  return check(await summaries().eq("teacher_id", teacherId).order("created_at", { ascending: false }));
}

export type TeacherCourseWithTopics = CourseSummary & {
  topics: { id: string; title: string; notebook_url?: string }[];
};

export async function listTeacherCoursesWithTopics(teacherId: string): Promise<TeacherCourseWithTopics[]> {
  const client = await db();
  const courses = await listTeacherCourses(teacherId);
  if (!courses.length) return [];
  const ids = courses.map((course) => course.id);
  const topicsRes = await client.from("topics").select("*").in("course_id", ids).order("sort_order").order("created_at");
  const topicRows: Omit<Topic, "episodes">[] = check(topicsRes);
  return courses.map((course) => ({
    ...course,
    topics: topicRows
      .filter((topic) => topic.course_id === course.id)
      .map((topic) => ({ id: topic.id, title: topic.title, notebook_url: topic.notebook_url ?? "" })),
  }));
}
export async function getCourseSummariesByCodes(codes: string[]): Promise<CourseSummary[]> {
  if (!codes.length) return [];
  await db();
  const order = codes.map((code) => code.toUpperCase());
  const rows: CourseSummary[] = check(await summaries().in("code", order));
  return rows.sort((a, b) => order.indexOf(a.code.toUpperCase()) - order.indexOf(b.code.toUpperCase()));
}
export async function getCourseSummaryByCode(code: string): Promise<CourseSummary | null> {
  await db();
  return check(await summaries().eq("code", code.toUpperCase()).maybeSingle());
}
async function getCourseSummary(id: string): Promise<CourseSummary | null> {
  await db();
  return check(await summaries().eq("id", id).maybeSingle());
}

async function withContent(summary: CourseSummary | null): Promise<Course | null> {
  if (!summary) return null;
  const client = await db();
  const [topics, episodes] = await Promise.all([
    client.from("topics").select("*").eq("course_id", summary.id).order("sort_order").order("created_at"),
    client.from("episodes").select("*").eq("course_id", summary.id).order("sort_order").order("created_at"),
  ]);
  const topicRows: Omit<Topic, "episodes">[] = check(topics);
  const episodeRows: Episode[] = check(episodes);
  return {
    ...summary,
    topics: topicRows.map((topic) => ({ ...topic, episodes: episodeRows.filter((episode) => episode.topic_id === topic.id) })),
  };
}
export async function getCourse(id: string) {
  return withContent(await getCourseSummary(id));
}
export async function getCourseByCode(code: string) {
  return withContent(await getCourseSummaryByCode(code));
}
export async function isCodeTaken(code: string, exceptId = "") {
  const client = await db();
  const rows: { id: string }[] = check(await client.from("courses").select("id").eq("code", code.toUpperCase()).neq("id", exceptId).limit(1));
  return rows.length > 0;
}

export type CourseInput = {
  title: string;
  subject: string;
  class_label: string;
  description: string;
  code: string;
  accent_color: string;
  notebook_url?: string;
  allow_live_voice?: boolean;
};

export async function createCourse(teacherId: string, input: CourseInput, firstTopicTitle: string) {
  const client = await db();
  const id = randomUUID();
  const insertRes = await client.from("courses").insert({ id, teacher_id: teacherId, ...input });
  if (isMissingNotebookColumn(insertRes.error)) {
    if (input.notebook_url) throwNotebookMigrationHint();
    const { notebook_url: _, ...withoutNotebook } = input;
    void _;
    check(await client.from("courses").insert({ id, teacher_id: teacherId, ...withoutNotebook }));
  } else {
    check(insertRes);
  }
  const topic = await client.from("topics").insert({ id: randomUUID(), course_id: id, title: firstTopicTitle, description: "", sort_order: 0 });
  if (topic.error) {
    await client.from("courses").delete().eq("id", id);
    check(topic);
  }
  return (await getCourse(id))!;
}
export async function updateCourse(id: string, input: Partial<CourseInput>) {
  const client = await db();
  const fields = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
  if (Object.keys(fields).length) {
    const updateRes = await client.from("courses").update(fields).eq("id", id);
    if (isMissingNotebookColumn(updateRes.error)) {
      if (input.notebook_url) throwNotebookMigrationHint();
      const { notebook_url: _, ...withoutNotebook } = fields;
      void _;
      if (Object.keys(withoutNotebook).length) check(await client.from("courses").update(withoutNotebook).eq("id", id));
    } else {
      check(updateRes);
    }
  }
  return (await getCourse(id))!;
}
/** Sletter fagrommet og returnerer adressene til opplastede filer som må ryddes bort. */
export async function deleteCourse(id: string) {
  const client = await db();
  const rows: { media_url: string }[] = check(await client.from("episodes").select("media_url").eq("course_id", id));
  check(await client.from("courses").delete().eq("id", id));
  return rows.map((row) => row.media_url);
}
export async function courseOwner(id: string) {
  const client = await db();
  const row: { teacher_id: string } | null = check(await client.from("courses").select("teacher_id").eq("id", id).maybeSingle());
  return row?.teacher_id ?? null;
}

/* ---------- Kapitler ---------- */

async function nextSortOrder(table: "topics" | "episodes", parentColumn: "course_id" | "topic_id", parentId: string) {
  const client = await db();
  const rows: { sort_order: number }[] = check(await client.from(table).select("sort_order").eq(parentColumn, parentId).order("sort_order", { ascending: false }).limit(1));
  return rows.length ? rows[0].sort_order + 1 : 0;
}

export async function createTopic(courseId: string, title: string, description: string, notebookUrl = "") {
  const client = await db();
  const sort_order = await nextSortOrder("topics", "course_id", courseId);
  const baseRow = { id: randomUUID(), course_id: courseId, title, description, sort_order };
  const row = notebookUrl ? { ...baseRow, notebook_url: notebookUrl } : baseRow;
  const insertRes = await client.from("topics").insert(row).select("*").single();
  if (isMissingNotebookColumn(insertRes.error)) {
    if (notebookUrl) throwNotebookMigrationHint();
    return check(await client.from("topics").insert(baseRow).select("*").single()) as Omit<Topic, "episodes">;
  }
  return check(insertRes) as Omit<Topic, "episodes">;
}
export async function getTopic(id: string): Promise<Omit<Topic, "episodes"> | null> {
  const client = await db();
  return check(await client.from("topics").select("*").eq("id", id).maybeSingle());
}
export async function updateTopic(id: string, input: { title?: string; description?: string; notebook_url?: string }) {
  const client = await db();
  const fields = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
  if (Object.keys(fields).length) {
    const updateRes = await client.from("topics").update(fields).eq("id", id);
    if (isMissingNotebookColumn(updateRes.error)) {
      if (input.notebook_url) throwNotebookMigrationHint();
      const { notebook_url: _, ...withoutNotebook } = fields;
      void _;
      if (Object.keys(withoutNotebook).length) check(await client.from("topics").update(withoutNotebook).eq("id", id));
    } else {
      check(updateRes);
    }
  }
  return (await getTopic(id))!;
}
export async function deleteTopic(id: string) {
  const client = await db();
  const rows: { media_url: string }[] = check(await client.from("episodes").select("media_url").eq("topic_id", id));
  check(await client.from("topics").delete().eq("id", id));
  return rows.map((row) => row.media_url);
}

/** Flytter et kapittel eller en episode ett steg opp eller ned blant søsknene. */
async function move(table: "topics" | "episodes", parentColumn: "course_id" | "topic_id", id: string, direction: "up" | "down") {
  const client = await db();
  const item: Record<string, string> | null = check(await client.from(table).select(parentColumn).eq("id", id).maybeSingle());
  if (!item) return;
  const siblings: { id: string; sort_order: number }[] = check(
    await client.from(table).select("id, sort_order").eq(parentColumn, item[parentColumn]).order("sort_order").order("created_at"),
  );
  const index = siblings.findIndex((sibling) => sibling.id === id);
  const target = direction === "up" ? index - 1 : index + 1;
  if (index < 0 || target < 0 || target >= siblings.length) return;
  const reordered = [...siblings];
  [reordered[index], reordered[target]] = [reordered[target], reordered[index]];
  const changed = reordered
    .map((sibling, order) => ({ id: sibling.id, nextOrder: order, prevOrder: sibling.sort_order }))
    .filter((entry) => entry.prevOrder !== entry.nextOrder);
  await Promise.all(
    changed.map(async (entry) => check(await client.from(table).update({ sort_order: entry.nextOrder }).eq("id", entry.id))),
  );
}
export async function moveTopic(id: string, direction: "up" | "down") {
  await move("topics", "course_id", id, direction);
}

/* ---------- Episoder ---------- */

export type EpisodeInput = {
  topic_id: string;
  course_id: string;
  title: string;
  description: string;
  study_notes: string;
  transcript?: TranscriptSegment[];
  source_context?: string;
  media_type: MediaType;
  media_url: string;
  embed_url: string;
  duration_seconds: number;
};

export async function createEpisode(input: EpisodeInput) {
  const client = await db();
  const id = randomUUID();
  const sort_order = await nextSortOrder("episodes", "topic_id", input.topic_id);
  const row = { id, ...input, sort_order };
  const res = await client.from("episodes").insert(row).select("*").single();
  if (isMissingColumn(res.error, /transcript|source_context/i)) {
    const { transcript: _t, source_context: _s, ...legacyRow } = row;
    void _t;
    void _s;
    return check(await client.from("episodes").insert(legacyRow).select("*").single()) as Episode;
  }
  return check(res) as Episode;
}
export async function getEpisode(id: string): Promise<Episode | null> {
  const client = await db();
  return check(await client.from("episodes").select("*").eq("id", id).maybeSingle());
}
export type EpisodeUpdate = Partial<Pick<Episode,
  "title" | "description" | "study_notes" | "transcript" | "source_context" | "topic_id" | "media_type" | "media_url" | "embed_url" | "duration_seconds">>;

export async function updateEpisode(id: string, input: EpisodeUpdate) {
  const client = await db();
  const { topic_id: topicId, ...rest } = input;
  const fields: Record<string, unknown> = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined));
  if (topicId !== undefined) {
    const current = await getEpisode(id);
    if (current && current.topic_id !== topicId) {
      fields.topic_id = topicId;
      fields.sort_order = await nextSortOrder("episodes", "topic_id", topicId);
    }
  }
  if (Object.keys(fields).length) {
    const res = await client.from("episodes").update(fields).eq("id", id);
    if (isMissingColumn(res.error, /transcript|source_context/i)) {
      const { transcript: _t, source_context: _s, ...legacyFields } = fields;
      void _t;
      void _s;
      if (Object.keys(legacyFields).length) check(await client.from("episodes").update(legacyFields).eq("id", id));
    } else {
      check(res);
    }
    // Rydd cachede språk-/nivåvarianter dersom tekstinnholdet i episoden endres.
    if ("title" in fields || "description" in fields || "study_notes" in fields || "transcript" in fields) {
      await deleteEpisodeVariants(id).catch(() => undefined);
    }
  }
  return (await getEpisode(id))!;
}
export async function moveEpisode(id: string, direction: "up" | "down") {
  await move("episodes", "topic_id", id, direction);
}
export async function deleteEpisode(id: string) {
  const client = await db();
  const episode = await getEpisode(id);
  check(await client.from("episodes").delete().eq("id", id));
  return episode?.media_url ?? "";
}

/* ---------- Språk- og nivåvarianter (cache per episode) ---------- */

export async function getEpisodeVariant(episodeId: string, variantKey: string): Promise<EpisodeVariant | null> {
  const client = await db();
  const res = await client
    .from("episode_variants")
    .select("*")
    .eq("episode_id", episodeId)
    .eq("variant_key", variantKey)
    .maybeSingle();
  if (isMissingRelationOrFn(res.error)) return null;
  return check(res) as EpisodeVariant | null;
}

export async function saveEpisodeVariant(variant: Omit<EpisodeVariant, "id" | "created_at">): Promise<EpisodeVariant> {
  const client = await db();
  const row = { id: randomUUID(), ...variant };
  const res = await client
    .from("episode_variants")
    .upsert(row, { onConflict: "episode_id,variant_key" })
    .select("*")
    .single();
  if (isMissingRelationOrFn(res.error)) {
    return row;
  }
  return check(res) as EpisodeVariant;
}

export async function updateEpisodeVariantAudio(
  episodeId: string,
  variantKey: string,
  audioUrl: string,
): Promise<EpisodeVariant | null> {
  const client = await db();
  const res = await client
    .from("episode_variants")
    .update({ audio_url: audioUrl })
    .eq("episode_id", episodeId)
    .eq("variant_key", variantKey)
    .select("*")
    .maybeSingle();
  if (isMissingRelationOrFn(res.error) || isMissingColumn(res.error, /audio_url/i)) return null;
  return check(res) as EpisodeVariant | null;
}

export async function deleteEpisodeVariants(episodeId: string): Promise<void> {
  const client = await db();
  const res = await client.from("episode_variants").delete().eq("episode_id", episodeId);
  if (res.error && !isMissingRelationOrFn(res.error)) {
    console.error("[episode_variants]", res.error.message);
  }
}

/* ---------- Anonym klasseromsinnsikt ---------- */

export async function recordEpisodeEvent(
  courseId: string,
  episodeId: string,
  eventType: EpisodeEventType,
  bucketSec = 0,
): Promise<void> {
  const client = await db();
  const clampedBucket = Math.max(0, Math.min(86_400, Math.floor(bucketSec / 15) * 15));
  const res = await client.from("episode_events").insert({
    course_id: courseId,
    episode_id: episodeId,
    event_type: eventType,
    bucket_sec: clampedBucket,
  });
  if (res.error && !isMissingRelationOrFn(res.error)) {
    console.error("[episode_events]", res.error.message);
  }
}

export type EpisodeHotspot = {
  bucket_sec: number;
  rewinds: number;
  questions: number;
  score: number;
  snippet: string;
};

export type EpisodeInsight = {
  episode_id: string;
  title: string;
  topic_title: string;
  duration_seconds: number;
  plays: number;
  completions: number;
  completion_rate: number;
  rewinds: number;
  questions: number;
  hotspots: EpisodeHotspot[];
};

export type CourseInsights = {
  course_id: string;
  total_plays: number;
  total_completions: number;
  total_questions: number;
  total_rewinds: number;
  schema_ready: boolean;
  episodes: EpisodeInsight[];
};

export async function getCourseInsights(courseId: string): Promise<CourseInsights> {
  const client = await db();
  const course = await getCourse(courseId);
  if (!course) {
    return {
      course_id: courseId,
      total_plays: 0,
      total_completions: 0,
      total_questions: 0,
      total_rewinds: 0,
      schema_ready: true,
      episodes: [],
    };
  }

  const eventsRes = await client
    .from("episode_events")
    .select("episode_id, event_type, bucket_sec")
    .eq("course_id", courseId)
    .order("created_at", { ascending: false })
    .limit(20_000);

  if (isMissingRelationOrFn(eventsRes.error)) {
    return {
      course_id: courseId,
      total_plays: 0,
      total_completions: 0,
      total_questions: 0,
      total_rewinds: 0,
      schema_ready: false,
      episodes: [],
    };
  }

  const rows = check(eventsRes) as Array<{ episode_id: string; event_type: EpisodeEventType; bucket_sec: number }>;

  const statsMap = new Map<
    string,
    {
      plays: number;
      completions: number;
      rewinds: number;
      questions: number;
      buckets: Map<number, { rewinds: number; questions: number }>;
    }
  >();

  let totalPlays = 0;
  let totalCompletions = 0;
  let totalQuestions = 0;
  let totalRewinds = 0;

  for (const row of rows) {
    let entry = statsMap.get(row.episode_id);
    if (!entry) {
      entry = { plays: 0, completions: 0, rewinds: 0, questions: 0, buckets: new Map() };
      statsMap.set(row.episode_id, entry);
    }
    if (row.event_type === "play") {
      entry.plays++;
      totalPlays++;
    } else if (row.event_type === "complete") {
      entry.completions++;
      totalCompletions++;
    } else if (row.event_type === "rewind") {
      entry.rewinds++;
      totalRewinds++;
      const b = entry.buckets.get(row.bucket_sec) ?? { rewinds: 0, questions: 0 };
      b.rewinds++;
      entry.buckets.set(row.bucket_sec, b);
    } else if (row.event_type === "question") {
      entry.questions++;
      totalQuestions++;
      const b = entry.buckets.get(row.bucket_sec) ?? { rewinds: 0, questions: 0 };
      b.questions++;
      entry.buckets.set(row.bucket_sec, b);
    }
  }

  const episodes: EpisodeInsight[] = [];
  for (const topic of course.topics) {
    for (const ep of topic.episodes) {
      const s = statsMap.get(ep.id);
      const plays = s?.plays ?? 0;
      const completions = s?.completions ?? 0;
      const rewinds = s?.rewinds ?? 0;
      const questions = s?.questions ?? 0;
      const completionRate = plays > 0 ? Math.min(100, Math.round((completions / plays) * 100)) : 0;

      const transcript = Array.isArray(ep.transcript) ? ep.transcript : [];
      const hotspots: EpisodeHotspot[] = s
        ? Array.from(s.buckets.entries())
            .map(([bucketSec, counts]) => {
              const matchingTurn = transcript.find(
                (seg) => bucketSec >= Math.max(0, seg.start_sec - 5) && bucketSec <= seg.end_sec + 10,
              );
              return {
                bucket_sec: bucketSec,
                rewinds: counts.rewinds,
                questions: counts.questions,
                score: counts.rewinds + counts.questions * 2,
                snippet: matchingTurn ? matchingTurn.text.slice(0, 140) : "",
              };
            })
            .filter((h) => h.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, 4)
        : [];

      episodes.push({
        episode_id: ep.id,
        title: ep.title,
        topic_title: topic.title,
        duration_seconds: ep.duration_seconds,
        plays,
        completions,
        completion_rate: completionRate,
        rewinds,
        questions,
        hotspots,
      });
    }
  }

  return {
    course_id: courseId,
    total_plays: totalPlays,
    total_completions: totalCompletions,
    total_questions: totalQuestions,
    total_rewinds: totalRewinds,
    schema_ready: true,
    episodes,
  };
}

/** Enkel spørring som holder Supabase-prosjektet aktivt (brukes av den daglige cron-jobben). */
export async function ping() {
  const client = await db();
  check(await client.from("courses").select("id").limit(1));
}
