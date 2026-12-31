-- Source wording kept verbatim alongside normalized values, for catalogs whose
-- dates read "c. 1796" or "1540 after" and whose places carry a stated basis.
alter table source_records add column if not exists date_text  text check (date_text  is null or length(date_text)  > 0);
alter table source_records add column if not exists place_text text check (place_text is null or length(place_text) > 0);
alter table source_records add column if not exists image_url  text;
