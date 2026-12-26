-- Adds the memory-type taxonomy from docs/CONVENTIONS.md (user/feedback/project/reference)
-- as an explicit column. Nullable: existing rows and callers that don't pass `type` yet
-- (pre argus-config#106 cutover) are unaffected. See docs/decisions/adr-002-mcp-dual-write-path.md.
-- `type` gates whether memory_remember/memory_forget also write the CONTEXT disk mirror.
do $$ begin
  create type memory_type as enum ('user', 'feedback', 'project', 'reference');
exception
  when duplicate_object then null;
end $$;

alter table memories add column if not exists type memory_type;
