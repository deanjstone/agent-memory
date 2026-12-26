-- Enable pgvector extension (for optional semantic search upgrade)
create extension if not exists vector;

-- Core memories table
create table if not exists memories (
  id          uuid primary key default gen_random_uuid(),
  key         text not null unique,
  content     text not null,
  tags        text[] not null default '{}',
  embedding   vector(1536),          -- nullable; populated only if EMBEDDING_ENABLED=true
  fts         tsvector generated always as (
                to_tsvector('english', key || ' ' || content || ' ' || array_to_string(tags, ' '))
              ) stored,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- Indexes
create index if not exists memories_key_idx     on memories (key);
create index if not exists memories_tags_idx    on memories using gin (tags);
create index if not exists memories_fts_idx     on memories using gin (fts);
create index if not exists memories_embedding_idx
  on memories using ivfflat (embedding vector_cosine_ops)
  with (lists = 100);                -- used for semantic search; only effective when embedding column is populated

-- Auto-update updated_at
create or replace function set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create trigger memories_updated_at
  before update on memories
  for each row execute function set_updated_at();

-- RLS: service_role key bypasses RLS automatically in Supabase (no policy needed for it).
-- Enabling RLS with no permissive policy for anon/authenticated roles means those roles
-- are blocked from accessing this table entirely, which is the desired behaviour.
-- The policy below is intentionally a no-op for service_role but documents the intent.
create policy "deny all non-service roles"
  on memories
  as restrictive
  using (false);

-- NOTE: enable RLS AFTER creating the restrictive policy, otherwise the table
-- is briefly accessible with no restrictions during migration.
alter table memories enable row level security;
