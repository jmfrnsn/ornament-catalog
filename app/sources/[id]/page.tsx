import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { OrnamentEmbedScope } from "@/components/ornaments/OrnamentEmbedScope";
import { OrnamentImage } from "@/components/ornaments/OrnamentImage";
import { OrnamentLayout } from "@/components/ornaments/OrnamentLayout";
import { toOrnamentFigures } from "@/lib/ornaments/figure-catalog";
import { specimenMeta } from "@/lib/ornaments/specimen-meta";
import {
  getExportedSource,
  loadOrnamentSourcesExport,
} from "@/lib/ornaments/sources-export";

type SourceDetailPageProps = {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ embed?: string }>;
};

export function generateStaticParams() {
  return loadOrnamentSourcesExport().sources.map((source) => ({
    id: source.id,
  }));
}

export async function generateMetadata({
  params,
}: SourceDetailPageProps): Promise<Metadata> {
  const { id } = await params;
  const source = getExportedSource(id);
  if (!source) {
    return { title: "Not found" };
  }

  return {
    title: source.title,
    description: `${source.creator}, ${source.year}. ${source.era}${
      source.region ? `, ${source.region}` : ""
    }.`,
  };
}

export default async function OrnamentSourceDetailPage({
  params,
  searchParams,
}: SourceDetailPageProps) {
  const { id } = await params;
  const { embed } = await searchParams;
  const isEmbed = embed === "1";
  const source = getExportedSource(id);
  if (!source) {
    notFound();
  }

  const [figure] = toOrnamentFigures([source]);
  const meta = specimenMeta(figure);
  const catalogHref = isEmbed ? "/?embed=1" : "/";

  const body = (
    <OrnamentLayout embed={isEmbed}>
      <nav className="mb-8 font-mono text-[11px] font-light uppercase leading-[1.55] tracking-[0.06em] md:mb-10">
        <Link href={catalogHref} className="text-ink/80 transition-colors hover:text-ink">
          ← Ornament Research Catalog
        </Link>
      </nav>

      <article className="ornament-record">
        <div className="ornament-record-image">
          {source.imageUrl ? (
            <OrnamentImage
              src={source.imageUrl}
              alt={source.title}
              width={0}
              height={0}
              priority
              sizes="(max-width: 1024px) 100vw, 55vw"
              className="h-auto max-h-[70svh] w-full object-contain object-left-top lg:max-h-[78svh] lg:w-auto lg:max-w-full"
            />
          ) : (
            <p className="font-mono text-[11px] uppercase tracking-[0.06em] text-ink/80">No image</p>
          )}
        </div>

        <div className="ornament-record-body">
          <h1 className="font-serif text-2xl leading-[1.15] tracking-[-0.03em] text-ink text-balance md:text-[2rem]">
            {source.title}
          </h1>
          <dl className="ornament-panel-meta">
            {meta.map((entry) => (
              <div key={entry.label} className={entry.label === "By" ? "is-wide" : undefined}>
                <dt>{entry.label}</dt>
                <dd>{entry.value}</dd>
              </div>
            ))}
          </dl>
          {source.url ? (
            <div className="ornament-panel-links">
              <a href={source.url} target="_blank" rel="noreferrer" className="ornament-panel-link">
                {source.type || "Source"} ↗
              </a>
            </div>
          ) : null}
        </div>
      </article>
    </OrnamentLayout>
  );

  if (isEmbed) {
    return (
      <OrnamentEmbedScope className="h-full min-h-full w-full max-w-full bg-paper text-ink">
        {body}
      </OrnamentEmbedScope>
    );
  }

  return body;
}
