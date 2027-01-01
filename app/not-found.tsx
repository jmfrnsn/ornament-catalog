import type { Metadata } from "next";
import Link from "next/link";

import { OrnamentLayout } from "@/components/ornaments/OrnamentLayout";

export const metadata: Metadata = { title: "Not found" };

export default function NotFound() {
  return (
    <OrnamentLayout>
      <div className="flex min-h-[50svh] flex-col items-start justify-center gap-5">
        <p className="font-mono text-[11px] font-light uppercase tracking-[0.06em] text-ink/80">
          404 · Not in the catalog
        </p>
        <h1 className="max-w-[20ch] font-serif text-2xl leading-[1.15] tracking-[-0.03em] text-ink md:text-[2rem]">
          This page isn’t in the catalog.
        </h1>
        <Link
          href="/"
          className="font-mono text-[11px] font-light uppercase tracking-[0.06em] text-ink/80 underline underline-offset-4 transition-colors hover:text-ink"
        >
          ← Ornament Research Catalog
        </Link>
      </div>
    </OrnamentLayout>
  );
}
