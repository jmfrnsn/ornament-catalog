-- Provenance-first research agent: initial schema.
-- Mirrors src/schemas.ts. Records and passages are shared across runs;
-- claims and conflicts belong to one run.

create table if not exists runs (
  id            uuid primary key,
  question      text not null check (length(question) > 0),
  created_at    timestamptz not null default now(),
  config        jsonb not null default '{}'::jsonb
);

create table if not exists sub_queries (
  run_id        uuid not null references runs(id) on delete cascade,
  id            text not null,
  position      int  not null,
  text          text not null check (length(text) > 0),
  route         text[] not null check (cardinality(route) >= 1),
  keywords      text[] not null check (cardinality(keywords) >= 1),
  date_start    text check (date_start ~ '^\d{4}(-\d{2}(-\d{2})?)?$'),
  date_end      text check (date_end   ~ '^\d{4}(-\d{2}(-\d{2})?)?$'),
  place         text,
  primary key (run_id, id)
);

create table if not exists source_records (
  id               text primary key,
  source_id        text not null,
  title            text not null check (length(title) > 0),
  creators         text[] not null default '{}',
  -- An exact date has date_start = date_end. A range records source uncertainty.
  date_start       text check (date_start ~ '^\d{4}(-\d{2}(-\d{2})?)?$'),
  date_end         text check (date_end   ~ '^\d{4}(-\d{2}(-\d{2})?)?$'),
  url              text not null,
  doi              text unique check (doi is null or (doi ~ '^10\.\d{4,9}/\S+$' and doi = lower(doi))),
  open_access_url  text,
  source_links     jsonb not null check (jsonb_typeof(source_links) = 'array' and jsonb_array_length(source_links) >= 1),
  raw_metadata     jsonb not null default '{}'::jsonb,
  retrieved_at     timestamptz not null,
  check ((date_start is null) = (date_end is null)),
  check (date_start is null or date_start <= date_end)
);

create index if not exists source_records_title_idx on source_records (lower(title));

-- Which records each sub-query retrieved, in rank order.
create table if not exists run_records (
  run_id        uuid not null,
  sub_query_id  text not null,
  record_id     text not null references source_records(id) on delete cascade,
  rank          int  not null,
  primary key (run_id, sub_query_id, record_id),
  foreign key (run_id, sub_query_id) references sub_queries(run_id, id) on delete cascade
);

create table if not exists passages (
  id              text primary key,
  record_id       text not null references source_records(id) on delete cascade,
  text            text not null check (length(text) > 0),
  locator_kind    text not null check (locator_kind in ('page', 'section', 'ocr_region', 'abstract', 'span')),
  locator_value   text not null,
  char_start      int  not null check (char_start >= 0),
  char_end        int  not null,
  is_ocr          boolean not null default false,
  retrieved_from  text not null,
  check (char_end > char_start),
  check (char_end - char_start = length(text))
);

create index if not exists passages_record_idx on passages (record_id);

create table if not exists claims (
  id          text primary key,
  run_id      uuid not null references runs(id) on delete cascade,
  statement   text not null check (length(statement) > 0),
  confidence  text not null check (confidence in ('supported', 'partial', 'unsupported')),
  notes       text
);

create index if not exists claims_run_idx on claims (run_id);

create table if not exists claim_passages (
  claim_id    text not null references claims(id) on delete cascade,
  passage_id  text not null references passages(id) on delete restrict,
  primary key (claim_id, passage_id)
);

create table if not exists claim_quotes (
  id          bigint generated always as identity primary key,
  claim_id    text not null,
  passage_id  text not null,
  quote       text not null check (length(quote) > 0),
  -- A quote may only come from a passage the claim cites.
  foreign key (claim_id, passage_id) references claim_passages(claim_id, passage_id) on delete cascade
);

-- Defense in depth for the hard rule: a quote must be an exact substring of its passage.
create or replace function enforce_verbatim_quote() returns trigger
language plpgsql as $$
declare
  passage_text text;
begin
  select p.text into passage_text from passages p where p.id = new.passage_id;
  if passage_text is null then
    raise exception 'passage % does not exist', new.passage_id;
  end if;
  if strpos(passage_text, new.quote) = 0 then
    raise exception 'quote is not a verbatim substring of passage %', new.passage_id;
  end if;
  return new;
end;
$$;

drop trigger if exists claim_quotes_verbatim on claim_quotes;
create trigger claim_quotes_verbatim
  before insert or update on claim_quotes
  for each row execute function enforce_verbatim_quote();

-- Stored passage text is immutable once quoted, so a quote can never drift from its source.
create or replace function forbid_quoted_passage_edit() returns trigger
language plpgsql as $$
begin
  if new.text is distinct from old.text and exists (select 1 from claim_quotes q where q.passage_id = old.id) then
    raise exception 'passage % is quoted by a claim and its text cannot change', old.id;
  end if;
  return new;
end;
$$;

drop trigger if exists passages_immutable_when_quoted on passages;
create trigger passages_immutable_when_quoted
  before update on passages
  for each row execute function forbid_quoted_passage_edit();

create table if not exists conflicts (
  id           text primary key,
  run_id       uuid not null references runs(id) on delete cascade,
  dimension    text not null check (dimension in ('date', 'attribution', 'number', 'interpretation')),
  description  text not null check (length(description) > 0)
);

create table if not exists conflict_claims (
  conflict_id  text not null references conflicts(id) on delete cascade,
  claim_id     text not null references claims(id) on delete cascade,
  primary key (conflict_id, claim_id)
);

-- RLS on with no policies: only the service role (used by the CLI) can read or write.
alter table runs            enable row level security;
alter table sub_queries     enable row level security;
alter table source_records  enable row level security;
alter table run_records     enable row level security;
alter table passages        enable row level security;
alter table claims          enable row level security;
alter table claim_passages  enable row level security;
alter table claim_quotes    enable row level security;
alter table conflicts       enable row level security;
alter table conflict_claims enable row level security;
