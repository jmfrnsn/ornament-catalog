"use client";

import Link from "next/link";
import { useEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { OrnamentImage } from "@/components/ornaments/OrnamentImage";
import type { OrnamentFigure } from "@/lib/ornaments/figure-catalog";
import { specimenMeta } from "@/lib/ornaments/specimen-meta";

const PHONE_QUERY = "(max-width: 767px)";
const PANEL_FIELDS = new Set(["By", "Date", "Origin"]);
/** Matches the close transition in globals.css. */
const PANEL_EXIT_MS = 420;

/**
 * Keeps the last open key for the length of the close transition, so the
 * panel can slide out with its content instead of vanishing.
 */
export function useLingeringKey(key: string | null) {
  const [shown, setShown] = useState(key);
  if (key !== null && key !== shown) setShown(key);
  useEffect(() => {
    if (key !== null) return;
    const timer = window.setTimeout(() => setShown(null), PANEL_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [key]);
  return shown;
}

function subscribePhone(onChange: () => void) {
  const query = window.matchMedia(PHONE_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

/** Phones get a bottom sheet portaled to <body>, clear of transformed ancestors. */
function useIsPhone() {
  return useSyncExternalStore(subscribePhone, () => window.matchMedia(PHONE_QUERY).matches, () => false);
}

/**
 * Shared right-hand panel for list, grid and globe. Esc closes it.
 */
export function SpecimenPanel({
  label,
  onClose,
  onBack,
  backLabel,
  closing = false,
  children,
}: {
  label: string;
  onClose: () => void;
  onBack?: () => void;
  backLabel?: string;
  /** True while the panel plays its close transition. */
  closing?: boolean;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const isSheet = useIsPhone();
  const panelRef = useRef<HTMLElement>(null);
  // A sticky panel starts below the page header, then rises to the top as the page
  // scrolls. Sizing it to the visible space keeps its bottom on the viewport edge.
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel || isSheet || panel.closest(".ornament-geo-layout")) return;
    let frame = 0;
    const fit = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const top = Math.max(panel.getBoundingClientRect().top, 0);
        panel.style.setProperty("--panel-height", `${window.innerHeight - top}px`);
      });
    };
    fit();
    // Measure again once the view's entrance animation has settled.
    const settle = window.setTimeout(fit, 600);
    window.addEventListener("scroll", fit, { passive: true });
    window.addEventListener("resize", fit);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(settle);
      window.removeEventListener("scroll", fit);
      window.removeEventListener("resize", fit);
    };
  }, [isSheet]);

  const panel = (
    <aside ref={panelRef} className={`ornament-panel${isSheet ? " is-sheet" : ""}${closing ? " is-closing" : ""}`} aria-label={label} data-testid="specimen-panel">
      <div className="ornament-panel-bar">
        {onBack ? (
          <button type="button" className="ornament-panel-action" aria-label={`Back to ${backLabel}`} onClick={onBack}>
            ←
          </button>
        ) : null}
        <h2 className="ornament-panel-title" title={label}>{label}</h2>
        <button
          type="button"
          className="ornament-panel-action"
          aria-label="Close panel"
          onClick={onClose}
        >
          Close
        </button>
      </div>
      <div className="ornament-panel-body">{children}</div>
    </aside>
  );

  if (!isSheet) return panel;
  return createPortal(
    <>
      <div className={`ornament-panel-scrim${closing ? " is-closing" : ""}`} aria-hidden onClick={onClose} />
      {panel}
    </>,
    document.body,
  );
}

export function SpecimenDetail({ figure, embed = false }: { figure: OrnamentFigure; embed?: boolean }) {
  const { source } = figure;
  // The panel keeps the essentials; era shows in the filters and the collection in its link.
  const meta = specimenMeta(figure).filter(
    (entry) => PANEL_FIELDS.has(entry.label) || (entry.label === "Collection" && !source.url),
  );

  return (
    <article className="ornament-panel-detail" data-testid={`specimen-detail-${source.id}`}>
      <div className="ornament-panel-image">
        {source.imageUrl ? (
          <OrnamentImage
            key={source.id}
            src={source.imageUrl}
            alt={source.title}
            fill
            sizes="(max-width: 767px) 90vw, 40vw"
            className="object-contain"
          />
        ) : null}
      </div>
      <footer className="ornament-panel-foot">
        <dl className="ornament-panel-meta">
          {meta.map((entry) => (
            <div key={entry.label} className={entry.label === "By" ? "is-wide" : undefined}>
              <dt>{entry.label}</dt>
              <dd>{entry.value}</dd>
            </div>
          ))}
        </dl>
        <div className="ornament-panel-links">
          <Link href={`/sources/${source.id}${embed ? "?embed=1" : ""}`} className="ornament-panel-link">
            Full page →
          </Link>
          {source.url ? (
            <a href={source.url} target="_blank" rel="noreferrer" className="ornament-panel-link">
              {source.type || "Source"} ↗
            </a>
          ) : null}
        </div>
      </footer>
    </article>
  );
}

/** Opens in place on a plain click; modifier clicks still open the record page. */
export function isPlainClick(event: MouseEvent) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}
