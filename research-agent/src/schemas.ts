import { z } from "zod";

/** ISO 8601 calendar date at year, month, or day precision. */
export const IsoPartialDate = z
  .string()
  .regex(/^\d{4}(-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?)?$/, "expected YYYY, YYYY-MM, or YYYY-MM-DD");

/** A single date, or a range when the source is uncertain (e.g. "1910s" becomes 1910 to 1919). */
export const RecordDate = z.union([
  IsoPartialDate,
  z
    .object({ start: IsoPartialDate, end: IsoPartialDate })
    .refine((r) => r.start <= r.end, { message: "range start must not be after end" }),
]);
export type RecordDate = z.infer<typeof RecordDate>;

/** Bare, lowercased DOI with no resolver prefix. */
export const Doi = z
  .string()
  .regex(/^10\.\d{4,9}\/\S+$/, "expected a bare DOI like 10.1234/abc")
  .refine((d) => d === d.toLowerCase(), { message: "DOI must be lowercased" });

export const AdapterId = z.string().regex(/^[a-z][a-z0-9-]*$/, "adapter ids are lowercase kebab-case");

export const SourceLink = z.object({
  source_id: AdapterId,
  external_id: z.string().min(1),
  url: z.string().url(),
});
export type SourceLink = z.infer<typeof SourceLink>;

/**
 * What the holding institution says about reuse, kept as the institution states it.
 * `field` and `value` are the source's own field name and value, verbatim.
 */
export const Rights = z.object({
  status: z.enum(["public_domain", "cc0", "restricted", "unknown"]),
  field: z.string().min(1),
  value: z.string().min(1),
  /** Exceptions the source attaches, e.g. AIC licenses `description` as CC-BY. */
  note: z.string().min(1).nullable(),
});
export type Rights = z.infer<typeof Rights>;

export const SourceRecord = z.object({
  id: z.string().min(1),
  source_id: AdapterId,
  title: z.string().min(1),
  creators: z.array(z.string().min(1)),
  /** Normalized date for sorting and filtering; null when the source gives none. */
  date: RecordDate.nullable(),
  /** The date exactly as the source prints it ("c. 1796", "1540 after"). Never reworded. */
  date_text: z.string().min(1).nullable(),
  /** Place as the source states it, verbatim. Never inferred. */
  place_text: z.string().min(1).nullable(),
  url: z.string().url(),
  doi: Doi.nullable(),
  open_access_url: z.string().url().nullable(),
  image_url: z.string().url().nullable(),
  /** Museum reuse terms for the object record and image. Null for sources without them. */
  rights: Rights.nullable(),
  /** Every adapter that returned this work. Dedupe merges these; it never drops one. */
  source_links: z.array(SourceLink).min(1),
  raw_metadata: z.record(z.unknown()),
  retrieved_at: z.string().datetime(),
});
export type SourceRecord = z.infer<typeof SourceRecord>;

export const Locator = z.object({
  /** `field`: one named field of a structured record; `value` names the field path. */
  kind: z.enum(["page", "section", "ocr_region", "abstract", "span", "field"]),
  value: z.string().min(1),
});

export const CharOffsets = z
  .object({ start: z.number().int().min(0), end: z.number().int().min(1) })
  .refine((o) => o.end > o.start, { message: "end must be greater than start" });

export const Passage = z
  .object({
    id: z.string().min(1),
    record_id: z.string().min(1),
    /** Verbatim text. Never normalized, corrected, or summarized. */
    text: z.string().min(1),
    locator: Locator,
    /** Offsets into the source document text this passage was cut from. */
    char_offsets: CharOffsets,
    /** True for newspaper OCR: spelling and word breaks may be machine errors. */
    is_ocr: z.boolean(),
    retrieved_from: z.string().url(),
  })
  .refine((p) => p.char_offsets.end - p.char_offsets.start === p.text.length, {
    message: "char_offsets span must equal text length",
    path: ["char_offsets"],
  });
export type Passage = z.infer<typeof Passage>;

export const Quote = z.object({
  passage_id: z.string().min(1),
  /** Must be an exact substring of the cited passage's text. See provenance.ts. */
  text: z.string().min(1),
});
export type Quote = z.infer<typeof Quote>;

export const Confidence = z.enum(["supported", "partial", "unsupported"]);

/**
 * What a claim is about, so verification can apply type rules and conflicts
 * compare like with like. `place_made` is where an object was produced;
 * `place_published` is where a print or book was issued.
 */
export const ClaimType = z.enum(["date", "maker", "design_source", "place_made", "place_published", "number", "other"]);
export type ClaimType = z.infer<typeof ClaimType>;

export const Claim = z
  .object({
    id: z.string().min(1),
    run_id: z.string().uuid(),
    statement: z.string().min(1),
    passage_ids: z.array(z.string().min(1)).min(1),
    quotes: z.array(Quote).min(1),
    confidence: Confidence,
    notes: z.string().nullable(),
    /** The record the claim was drawn from. A claim never mixes records. */
    record_id: z.string().min(1).optional(),
    type: ClaimType.optional(),
    /** "record" for the record's own object, otherwise a short name such as a maker. */
    subject: z.string().min(1).optional(),
    /** The claimed value, copied from the quote, e.g. "1540 after" or "Antwerp". */
    value: z.string().min(1).nullable().optional(),
    sub_question_ids: z.array(z.string().min(1)).optional(),
  })
  .refine((c) => c.quotes.every((q) => c.passage_ids.includes(q.passage_id)), {
    message: "every quote must come from a cited passage",
    path: ["quotes"],
  });
export type Claim = z.infer<typeof Claim>;

/** One line of a sub-question's summary. It restates only the claims it lists. */
export const Finding = z.object({
  sub_question_id: z.string().min(1),
  text: z.string().min(1),
  claim_ids: z.array(z.string().min(1)).min(1),
});
export type Finding = z.infer<typeof Finding>;

/** `basis`: what a work is after or copied from, e.g. "after Cornelis Bos". */
export const ConflictDimension = z.enum(["date", "attribution", "place", "basis", "number", "interpretation"]);
export type ConflictDimension = z.infer<typeof ConflictDimension>;

export const Conflict = z.object({
  id: z.string().min(1),
  run_id: z.string().uuid(),
  claim_ids: z.array(z.string().min(1)).min(2),
  dimension: ConflictDimension,
  description: z.string().min(1),
});
export type Conflict = z.infer<typeof Conflict>;

/** Why two records at different institutions may show the same design. */
export const RelatedBasis = z.enum(["maker", "title", "catalogue_number"]);
export type RelatedBasis = z.infer<typeof RelatedBasis>;

/**
 * A candidate link between two records, for a person to judge. Both records
 * stay separate, with their own dates and attributions, so disagreements stay visible.
 */
export const RelatedLink = z
  .object({
    id: z.string().min(1),
    kind: z.literal("related_impression"),
    record_ids: z.tuple([z.string().min(1), z.string().min(1)]),
    basis: z.array(RelatedBasis).min(1),
    /** The record text each basis rests on, verbatim from the named field or passage. */
    evidence: z
      .array(z.object({ record_id: z.string().min(1), basis: RelatedBasis, field: z.string().min(1), text: z.string().min(1) }))
      .min(2),
  })
  .refine((l) => l.record_ids[0] !== l.record_ids[1], { message: "a record cannot be related to itself" });
export type RelatedLink = z.infer<typeof RelatedLink>;

export const SubQuery = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  route: z.array(AdapterId).min(1),
  keywords: z.array(z.string().min(1)).min(1),
  date_range: z.object({ start: IsoPartialDate, end: IsoPartialDate }).optional(),
  place: z.string().min(1).optional(),
  /** A maker's name, for sources that search makers separately from keywords (Rijksmuseum). */
  maker: z.string().min(1).optional(),
});
export type SubQuery = z.infer<typeof SubQuery>;

/** Where a plan came from, and for catalog plans, the object to fetch directly. */
export const Plan = z.object({
  question: z.string().min(1),
  mode: z.enum(["question", "catalog_source"]),
  catalog_source_id: z.string().optional(),
  /** The catalog object's own museum record, fetched by id rather than searched for. */
  seed: z.object({ source_id: AdapterId, external_id: z.string().min(1) }).optional(),
  sub_questions: z.array(SubQuery).min(3).max(8),
});
export type Plan = z.infer<typeof Plan>;

/** Something the run could not cover. Reported in the Gaps section, never hidden. */
export const Gap = z.object({
  kind: z.enum(["source_error", "manual_import", "no_results", "thin_evidence", "dropped_claim", "unsupported_field", "needs_model"]),
  message: z.string().min(1),
  source_id: z.string().optional(),
  sub_question_id: z.string().optional(),
});
export type Gap = z.infer<typeof Gap>;

export const Run = z.object({
  id: z.string().uuid(),
  question: z.string().min(1),
  sub_questions: z.array(SubQuery).min(3).max(8),
  created_at: z.string().datetime(),
  config: z.record(z.unknown()),
});
export type Run = z.infer<typeof Run>;
