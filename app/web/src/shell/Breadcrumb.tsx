// Top-bar path from the current route and shared data; the leaf title is named by the page via usePathTitle.
import { createContext, Fragment, useContext, useEffect, type Dispatch, type SetStateAction } from "react";
import { useRoute } from "../router.ts";
import { breadcrumbSegments } from "./breadcrumb.ts";
import { useData } from "./data.tsx";

export type PathTitleToken = { title: string };
export const PathTitleContext = createContext<Dispatch<SetStateAction<PathTitleToken | undefined>>>(() => {});

/** A page names the last path segment (lesson, Sintesi, exercise, session title); undefined = not loaded yet. */
export function usePathTitle(title: string | undefined): void {
  const set = useContext(PathTitleContext);
  useEffect(() => {
    if (title === undefined) return;
    const token = { title };
    set(token);
    return () => set((cur) => (cur === token ? undefined : cur));
  }, [title, set]);
}

export function Breadcrumb({ leaf }: { leaf?: string }) {
  const route = useRoute();
  const { courses, standaloneLessons, sessions } = useData();
  const segments = breadcrumbSegments(route, { courses, standaloneLessons, sessions }, leaf);

  return (
    <nav aria-label="Percorso" className="flex min-w-0 items-center gap-1 text-xs">
      {segments.map((seg, i) => {
        const isLast = i === segments.length - 1;
        const cls = isLast
          ? "min-w-0 truncate font-medium text-foreground"
          : seg.href
            ? `${i === 0 ? "font-medium" : "max-w-[16rem]"} shrink-0 truncate text-muted-foreground hover:text-foreground`
            : "max-w-[16rem] truncate text-muted-foreground";
        return (
          <Fragment key={i}>
            {i > 0 && (
              <span aria-hidden="true" className="shrink-0 text-muted-foreground">
                ›
              </span>
            )}
            {seg.href ? (
              <a href={seg.href} aria-current={isLast ? "page" : undefined} className={cls} title={seg.label}>
                {seg.label}
              </a>
            ) : (
              <span aria-current={isLast ? "page" : undefined} className={cls} title={seg.label}>
                {seg.label}
              </span>
            )}
          </Fragment>
        );
      })}
    </nav>
  );
}
