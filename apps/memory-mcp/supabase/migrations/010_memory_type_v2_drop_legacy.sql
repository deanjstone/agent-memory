-- context#213: memory type enum v1 -> v2. Step 2 of 2 — drops the v1 values.
--
-- RUN ONLY AFTER every row has been re-typed by the data migration. Postgres
-- cannot drop an enum value, so the type is rebuilt with exactly the eight v2
-- values and the column is cast across. A row still holding 'user', 'feedback'
-- or 'project' makes the USING cast fail with "invalid input value for enum
-- memory_type" and the whole migration aborts — that failure is the intended
-- guard against dropping a vocabulary that is still in use. Do not "fix" it by
-- adding a CASE here; re-type the rows instead.
--
-- Dependents checked: only memories.type uses memory_type. No function, view or
-- index references it (search_memories_semantic returns no type column; the
-- fts generated column covers key/content/tags only), so nothing else needs
-- dropping and recreating around the swap.
alter type memory_type rename to memory_type_v1;

create type memory_type as enum (
  'fact',
  'preference',
  'pattern',
  'decision',
  'tension',
  'question',
  'methodology',
  'reference'
);

alter table memories
  alter column type type memory_type using type::text::memory_type;

drop type memory_type_v1;
