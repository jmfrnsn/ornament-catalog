-- No-key mode: sources left out because reading them needs an AI model are
-- reported as gaps of kind 'needs_model'.
alter table gaps drop constraint if exists gaps_kind_check;
alter table gaps add constraint gaps_kind_check check (
  kind in ('source_error', 'manual_import', 'no_results', 'thin_evidence', 'dropped_claim', 'unsupported_field', 'needs_model')
);
