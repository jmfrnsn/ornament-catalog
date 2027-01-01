"use client";

import Link from "next/link";
import { useEffect, useRef, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { OrnamentImage } from "@/components/ornaments/OrnamentImage";
import type { OrnamentFigure } from "@/lib/ornaments/figure-catalog";
import { locateFigure } from "@/lib/ornaments/geography";

const PHONE_QUERY = "(max-width: 767px)";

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
 * Without onClose it is a passive preview: no close control and no phone sheet.
 */
export function SpecimenPanel({
  label,
  onClose,
  onBack,
  backLabel,
  children,
}: {
  label: string;
  onClose?: () => void;
  onBack?: () => void;
  backLabel?: string;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!onClose) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const isSheet = useIsPhone() && Boolean(onClose);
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
    <aside ref={panelRef} className={`ornament-panel${isSheet ? " is-sheet" : ""}${onClose ? "" : " is-preview"}`} aria-label={label} data-testid="specimen-panel">
      <div className="ornament-panel-bar">
        {onBack ? (
          <button type="button" className="ornament-panel-action" onClick={onBack}>
            ← {backLabel}
          </button>
        ) : (
          <span className="ornament-panel-title">{label}</span>
        )}
        {onClose ? (
          <button
            type="button"
            className="ornament-panel-action"
            aria-label="Close panel"
            onClick={onClose}
          >
            Close
          </button>
        ) : null}
      </div>
      <div className="ornament-panel-body">{children}</div>
    </aside>
  );

  if (!isSheet) return panel;
  return createPortal(
    <>
      <div className="ornament-panel-scrim" aria-hidden onClick={onClose} />
      {panel}
    </>,
    document.body,
  );
}

function originText(figure: OrnamentFigure) {
  const { region, attribution } = locateFigure(figure);
  if (!region) return "Not stated";
  return attribution?.basis && attribution.basis !== "Catalog region"
    ? `${region.name}, ${attribution.basis}`
    : region.name;
}

export function SpecimenDetail({ figure, embed = false }: { figure: OrnamentFigure; embed?: boolean }) {
  const { source } = figure;
  const meta = [
    { label: "By", value: source.creator },
    { label: "Date", value: source.year },
    { label: "Era", value: source.era },
    { label: "Origin", value: originText(figure) },
    { label: "Collection", value: source.type },
  ].filter((entry) => entry.value?.trim());

  return (
    <article className="ornament-panel-detail" data-testid={`specimen-detail-${source.id}`}>
      <header className="ornament-panel-head">
        <h2 className="ornament-panel-heading">{source.title}</h2>
        <div className="ornament-panel-links">
          <Link href={`/sources/${source.id}${embed ? "?embed=1" : ""}`} className="ornament-panel-link">
            Open full page →
          </Link>
          {source.url ? (
            <a href={source.url} target="_blank" rel="noreferrer" className="ornament-panel-link">
              {source.type || "Source"} ↗
            </a>
          ) : null}
        </div>
      </header>
      <div className="ornament-panel-image">
        {source.imageUrl ? (
          <OrnamentImage
            key={source.id}
            src={source.imageUrl}
            alt={source.title}
            fill
            sizes="(max-width: 767px) 90vw, 60vw"
            className="object-contain"
          />
        ) : null}
      </div>
      <dl className="ornament-panel-meta">
        {meta.map((entry) => (
          <div key={entry.label} className={entry.label === "By" ? "is-wide" : undefined}>
            <dt>{entry.label}</dt>
            <dd>{entry.value}</dd>
          </div>
        ))}
      </dl>
    </article>
  );
}

/** Opens in place on a plain click; modifier clicks still open the record page. */
export function isPlainClick(event: MouseEvent) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}
