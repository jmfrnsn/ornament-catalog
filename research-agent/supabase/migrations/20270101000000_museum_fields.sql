-- Museum records: reuse terms as the institution states them, and passages
-- that quote one named field of a structured record.
alter table source_records add column if not exists rights jsonb
  check (rights is null or (jsonb_typeof(rights) = 'object'
    and rights->>'status' in ('public_domain', 'cc0', 'restricted', 'unknown')
    and length(rights->>'field') > 0 and length(rights->>'value') > 0));

alter table passages drop constraint if exists passages_locator_kind_check;
alter table passages add constraint passages_locator_kind_check
  check (locator_kind in ('page', 'section', 'ocr_region', 'abstract', 'span', 'field'));
