"use client";

import { useEffect, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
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

/** Shared right-hand panel for list, grid and globe. Esc closes it. */
export function SpecimenPanel({
  label,
  onClose,
  onBack,
  backLabel,
  children,
}: {
  label: string;
  onClose: () => void;
  onBack?: () => void;
  backLabel?: string;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const isPhone = useIsPhone();

  const panel = (
    <aside className={`ornament-panel${isPhone ? " is-sheet" : ""}`} aria-label={label} data-testid="specimen-panel">
      <div className="ornament-panel-bar">
        {onBack ? (
          <button type="button" className="ornament-panel-action" onClick={onBack}>
            ← {backLabel}
          </button>
        ) : (
          <span className="ornament-panel-title">{label}</span>
        )}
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

  if (!isPhone) return panel;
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

export function SpecimenDetail({ figure }: { figure: OrnamentFigure }) {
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
      <div className="ornament-panel-image">
        {source.imageUrl ? (
          <OrnamentImage
            key={source.id}
            src={source.imageUrl}
            alt={source.title}
            fill
            sizes="(max-width: 767px) 90vw, 34vw"
            className="object-contain"
          />
        ) : null}
      </div>
      <div className="ornament-panel-text">
        <h2 className="ornament-panel-heading">{source.title}</h2>
        <dl className="ornament-panel-meta">
          {meta.map((entry) => (
            <div key={entry.label}>
              <dt>{entry.label}</dt>
              <dd>{entry.value}</dd>
            </div>
          ))}
        </dl>
        {source.url ? (
          <a href={source.url} target="_blank" rel="noreferrer" className="ornament-panel-link">
            View object at {source.type || "source"} →
          </a>
        ) : null}
      </div>
    </article>
  );
}

/** Opens in place on a plain click; modifier clicks still open the record page. */
export function isPlainClick(event: MouseEvent) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}
