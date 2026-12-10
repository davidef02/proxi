import { lazy, Suspense } from "react";
import { useRoute } from "./router.ts";
import { Shell } from "./shell/Shell.tsx";
import { CoursePage } from "./pages/CoursePage.tsx";

const MapPage = lazy(() => import("./map/MapPage.tsx").then((m) => ({ default: m.MapPage })));
const SessionPage = lazy(() => import("./session/SessionPage.tsx").then((m) => ({ default: m.SessionPage })));
const LessonPage = lazy(() => import("./lesson/LessonPage.tsx").then((m) => ({ default: m.LessonPage })));
const ReferencePage = lazy(() => import("./lesson/DocBody.tsx").then((m) => ({ default: m.ReferencePage })));
const ExercisePage = lazy(() => import("./exercise/ExercisePage.tsx").then((m) => ({ default: m.ExercisePage })));
const AnkiGuidePage = lazy(() => import("./pages/AnkiGuidePage.tsx").then((m) => ({ default: m.AnkiGuidePage })));

export function App() {
  const route = useRoute();
  return (
    <Shell>
      <Suspense fallback={null}>
        {route.name === "home" && <MapPage />}
        {route.name === "course" && <CoursePage key={route.slug} slug={route.slug} />}
        {route.name === "session" && <SessionPage key={route.id} id={route.id} />}
        {route.name === "lesson" && <LessonPage key={route.path} path={route.path} node={route.node} />}
        {route.name === "reference" && <ReferencePage key={route.path} path={route.path} />}
        {route.name === "exercise" && <ExercisePage key={`${route.course}/${route.exercise}`} course={route.course} exercise={route.exercise} sessionId={route.sessionId} />}
        {route.name === "ankiGuide" && <AnkiGuidePage />}
      </Suspense>
    </Shell>
  );
}
