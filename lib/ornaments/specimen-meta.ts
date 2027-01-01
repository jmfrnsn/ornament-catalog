import type { OrnamentFigure } from "./figure-catalog";
import { locateFigure } from "./geography";

function originText(figure: OrnamentFigure) {
  const { region, attribution } = locateFigure(figure);
  if (!region) return "Not stated";
  return attribution?.basis && attribution.basis !== "Catalog region"
    ? `${region.name}, ${attribution.basis}`
    : region.name;
}

/** The fields shown for a specimen, in the same order and wording everywhere. */
export function specimenMeta(figure: OrnamentFigure) {
  const { source } = figure;
  return [
    { label: "By", value: source.creator },
    { label: "Date", value: source.year },
    { label: "Era", value: source.era },
    { label: "Origin", value: originText(figure) },
    { label: "Collection", value: source.type },
  ].filter((entry) => entry.value?.trim());
}
