-- Milestone 4: sub-queries can name a maker, and records at different
-- institutions can be linked as possible impressions of one design. Links
-- never merge records; each keeps its own dates and attributions.
alter table sub_queries add column if not exists maker text check (maker is null or length(maker) > 0);

create table if not exists related_links (
  id           text not null,
  run_id       uuid not null references runs(id) on delete cascade,
  kind         text not null check (kind = 'related_impression'),
  record_a     text not null references source_records(id) on delete cascade,
  record_b     text not null references source_records(id) on delete cascade,
  basis        text[] not null check (cardinality(basis) >= 1 and basis <@ array['maker', 'title', 'catalogue_number']),
  evidence     jsonb not null check (jsonb_typeof(evidence) = 'array' and jsonb_array_length(evidence) >= 2),
  primary key (run_id, id),
  check (record_a <> record_b)
);

alter table related_links enable row level security;
