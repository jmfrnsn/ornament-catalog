"use client";

import Link from "next/link";
import { useCallback, useRef, useState } from "react";
import { motion } from "motion/react";

import { ArchiveSourceButton } from "@/components/ornaments/ArchiveSourceButton";
import { OrnamentImage } from "@/components/ornaments/OrnamentImage";
import { isPlainClick, SpecimenDetail, SpecimenPanel, useLingeringKey } from "@/components/ornaments/SpecimenPanel";
import {
  SlidingHighlightList,
  useSlidingHighlight,
} from "@/components/shared/SlidingHighlightRows";
import type { OrnamentFigure } from "@/lib/ornaments/figure-catalog";

type IndexListViewProps = {
  figures: OrnamentFigure[];
  isAdmin: boolean;
  onArchiveChange: (sourceId: string, nextArchived: boolean) => void;
  reduceMotion?: boolean;
  embed?: boolean;
};

function sourceHref(sourceId: string, embed: boolean) {
  return embed
    ? `/sources/${sourceId}?embed=1`
    : `/sources/${sourceId}`;
}

function shortEra(era: string) {
  return (
    era
      .replace(/\s*\([^)]*\)\s*/g, "")
      .replace(/\.$/, "")
      .trim() || "Unknown"
  );
}

function cellText(value: string | null | undefined) {
  const trimmed = value?.trim();
  return trimmed ? trimmed : "Unknown";
}

function IndexListRow({
  figure,
  index,
  open,
  isAdmin,
  reduceMotion,
  embed,
  onOpen,
  onArchiveChange,
}: {
  figure: OrnamentFigure;
  index: number;
  open: boolean;
  onOpen: () => void;
  isAdmin: boolean;
  reduceMotion: boolean;
  embed: boolean;
  onArchiveChange: (sourceId: string, nextArchived: boolean) => void;
}) {
  const linkRef = useRef<HTMLAnchorElement>(null);
  const { setActiveRow } = useSlidingHighlight();
  const creator = figure.source.creator
    ?.trim()
    .replace(/^Anonymous,\s*/i, "");

  const activate = () => setActiveRow(linkRef.current);

  return (
    <motion.li
      initial={reduceMotion ? false : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{
        duration: 0.35,
        delay: reduceMotion ? 0 : Math.min(index * 0.018, 0.4),
        ease: [0.22, 1, 0.36, 1],
      }}
      className={`ornament-index-list-row group relative${open ? " is-open" : ""}`}
    >
      <Link
        ref={linkRef}
        href={sourceHref(figure.source.id, embed)}
        className="ornament-index-list-link relative z-[1]"
        aria-current={open ? "true" : undefined}
        aria-label={figure.source.title}
        onMouseEnter={activate}
        onFocus={activate}
        onClick={(event) => {
          if (!isPlainClick(event)) return;
          event.preventDefault();
          onOpen();
        }}
      >
        <span className="ornament-index-list-lead">
          <span className="ornament-index-list-num">{index + 1}</span>
          <span className="ornament-index-list-thumb">
            {figure.source.imageUrl ? (
              <OrnamentImage
                src={figure.source.imageUrl}
                alt=""
                fill
                sizes="40px"
                className="object-contain"
              />
            ) : (
              <span className="block h-full w-full bg-ink/5" />
            )}
          </span>
        </span>

        <span className="ornament-index-list-meta">
          {shortEra(figure.source.era)}
        </span>
        <span className="ornament-index-list-meta">
          {cellText(figure.source.year)}
        </span>
        <span className="ornament-index-list-meta max-lg:hidden truncate">
          {cellText(creator)}
        </span>
      </Link>

      {isAdmin ? (
        <div className="absolute right-2 top-1/2 z-10 -translate-y-1/2 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
          <ArchiveSourceButton
            sourceId={figure.source.id}
            archived={figure.source.notionStatus === "Archived"}
            onCompleted={(nextArchived) =>
              onArchiveChange(figure.source.id, nextArchived)
            }
          />
        </div>
      ) : null}
    </motion.li>
  );
}

export function IndexListView({
  figures,
  isAdmin,
  onArchiveChange,
  reduceMotion = false,
  embed = false,
}: IndexListViewProps) {
  const [openId, setOpenId] = useState<string | null>(null);
  const openFigure = figures.find((figure) => figure.source.id === openId) ?? null;
  const shownId = useLingeringKey(openFigure?.source.id ?? null);
  const shownFigure = figures.find((figure) => figure.source.id === shownId) ?? null;
  const closePanel = useCallback(() => setOpenId(null), []);

  return (
    <div className="ornament-index-list">
      <div className={`ornament-index-list-frame${openFigure ? " is-open" : ""}`}>
        <div className="ornament-index-list-main">
          <div className="ornament-index-list-cols" aria-hidden="true">
            <span />
            <span>Era</span>
            <span>Year</span>
            <span className="max-lg:hidden">By</span>
          </div>

          <SlidingHighlightList className="ornament-index-list-rows">
            {figures.map((figure, index) => (
              <IndexListRow
                key={figure.source.id}
                figure={figure}
                index={index}
                open={figure.source.id === openFigure?.source.id}
                isAdmin={isAdmin}
                reduceMotion={reduceMotion}
                embed={embed}
                onOpen={() => setOpenId(figure.source.id === openFigure?.source.id ? null : figure.source.id)}
                onArchiveChange={onArchiveChange}
              />
            ))}
          </SlidingHighlightList>
        </div>

        <div className="ornament-panel-slot">
          {shownFigure ? (
            <SpecimenPanel label={shownFigure.source.title} onClose={closePanel} closing={!openFigure}>
              <SpecimenDetail key={shownFigure.source.id} figure={shownFigure} embed={embed} />
            </SpecimenPanel>
          ) : null}
        </div>
      </div>
    </div>
  );
}
