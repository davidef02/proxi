// Pure path calculation for the top-bar breadcrumb from the current route and shared app data.
import { ANKI_GUIDE_TITLE, type Route } from "../router.ts";
import type { CourseLesson, CourseOverview, SessionSummary } from "../../../shared/protocol.ts";
import { APP_NAME } from "../../../shared/identity.mjs";

export const STANDALONE_COURSE = "lezioni-singole";
export const STANDALONE_LABEL = "Lezioni singole";

export interface Segment {
  label: string;
  href?: string;
}

export interface PathData {
  courses?: CourseOverview[];
  standaloneLessons?: CourseLesson[];
  sessions: SessionSummary[];
}

function courseTitle(data: PathData, slug: string): string {
  return data.courses?.find((c) => c.slug === slug)?.title ?? slug;
}

function courseMiddle(data: PathData, slug: string): Segment {
  return slug === STANDALONE_COURSE
    ? { label: STANDALONE_LABEL }
    : { label: courseTitle(data, slug), href: `#/c/${slug}` };
}

function lessonTitle(data: PathData, path: string): string | undefined {
  for (const c of data.courses ?? []) {
    const hit = c.lessons.find((l) => l.lessonPath === path) ?? c.orphans.find((l) => l.lessonPath === path);
    if (hit) return hit.title;
  }
  return data.standaloneLessons?.find((l) => l.lessonPath === path)?.title;
}

function fileSlug(path: string): string {
  return (path.split("/").pop() ?? path).replace(/\.html$/, "");
}

function sessionTitle(data: PathData, id: string): string {
  return data.sessions.find((s) => s.id === id)?.title ?? id;
}

export function breadcrumbSegments(route: Route, data: PathData, leaf?: string): Segment[] {
  const root: Segment = { label: APP_NAME, href: "#/" };
  switch (route.name) {
    case "home":
      return [root];
    case "ankiGuide":
      return [root, { label: ANKI_GUIDE_TITLE }];
    case "course":
      return [root, { label: courseTitle(data, route.slug) }];
    case "lesson":
    case "reference": {
      const leafLabel =
        route.name === "lesson"
          ? (leaf ?? lessonTitle(data, route.path) ?? fileSlug(route.path))
          : `Sintesi: ${leaf ?? fileSlug(route.path)}`;
      const m = route.path.match(/^courses\/([^/]+)\//);
      return m ? [root, courseMiddle(data, m[1]), { label: leafLabel }] : [root, { label: leafLabel }];
    }
    case "exercise": {
      const middle = route.sessionId
        ? { label: sessionTitle(data, route.sessionId), href: `#/s/${route.sessionId}` }
        : courseMiddle(data, route.course);
      return [root, middle, { label: leaf ?? route.exercise }];
    }
    case "session": {
      const s = data.sessions.find((x) => x.id === route.id);
      const leafLabel = leaf ?? s?.title ?? route.id;
      const course = s?.config.course;
      return course ? [root, courseMiddle(data, course), { label: leafLabel }] : [root, { label: leafLabel }];
    }
  }
}
