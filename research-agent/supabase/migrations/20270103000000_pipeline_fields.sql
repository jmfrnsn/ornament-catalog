-- Milestone 7: claims record what they are about, conflicts gain place and
-- basis, and runs keep their per-sub-question summaries and gaps.
alter table claims add column if not exists record_id text references source_records(id) on delete restrict;
alter table claims add column if not exists claim_type text check (
  claim_type is null or claim_type in ('date', 'maker', 'design_source', 'place_made', 'place_published', 'number', 'other')
);
alter table claims add column if not exists subject text check (subject is null or length(subject) > 0);
alter table claims add column if not exists value text check (value is null or length(value) > 0);
alter table claims add column if not exists sub_question_ids text[] not null default '{}';

alter table conflicts drop constraint if exists conflicts_dimension_check;
alter table conflicts add constraint conflicts_dimension_check check (
  dimension in ('date', 'attribution', 'place', 'basis', 'number', 'interpretation')
);

-- One line of a sub-question's summary. It may only restate the claims it lists.
create table if not exists findings (
  run_id           uuid not null references runs(id) on delete cascade,
  sub_question_id  text not null,
  position         int  not null check (position >= 0),
  text             text not null check (length(text) > 0),
  claim_ids        text[] not null check (cardinality(claim_ids) >= 1),
  primary key (run_id, sub_question_id, position)
);

create table if not exists gaps (
  id               bigint generated always as identity primary key,
  run_id           uuid not null references runs(id) on delete cascade,
  kind             text not null check (kind in ('source_error', 'manual_import', 'no_results', 'thin_evidence', 'dropped_claim', 'unsupported_field')),
  message          text not null check (length(message) > 0),
  source_id        text,
  sub_question_id  text
);

alter table findings enable row level security;
alter table gaps     enable row level security;
