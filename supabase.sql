create table if not exists public.books (
  id text primary key,
  owner uuid not null references auth.users (id) on delete cascade,
  book jsonb not null,
  updated_at timestamptz not null default now()
);

alter table public.books enable row level security;

grant select, insert, update, delete on table public.books to authenticated;

drop policy if exists "Users can read their own books" on public.books;
create policy "Users can read their own books"
  on public.books for select
  using (auth.uid() = owner);

drop policy if exists "Users can create their own books" on public.books;
create policy "Users can create their own books"
  on public.books for insert
  with check (auth.uid() = owner);

drop policy if exists "Users can update their own books" on public.books;
create policy "Users can update their own books"
  on public.books for update
  using (auth.uid() = owner)
  with check (auth.uid() = owner);

drop policy if exists "Users can delete their own books" on public.books;
create policy "Users can delete their own books"
  on public.books for delete
  using (auth.uid() = owner);

create table if not exists public.rate_limit_events (
  bucket text not null,
  requested_at timestamptz not null default clock_timestamp()
);

create index if not exists rate_limit_events_bucket_requested_at_idx
  on public.rate_limit_events (bucket, requested_at desc);

alter table public.rate_limit_events enable row level security;
revoke all on table public.rate_limit_events from public, anon, authenticated;

create or replace function public.consume_rate_limit(
  p_keys text[],
  p_limit integer,
  p_window_seconds integer
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  key_value text;
  request_count bigint;
  is_limited boolean := false;
  checked_at timestamptz := clock_timestamp();
begin
  if p_keys is null
    or cardinality(p_keys) < 1
    or cardinality(p_keys) > 2
    or p_limit < 1
    or p_window_seconds < 1
    or p_window_seconds > 86400
    or exists (select 1 from unnest(p_keys) as key_item where length(key_item) > 160)
  then
    raise exception 'Invalid rate limit parameters';
  end if;

  for key_value in
    select distinct key_item from unnest(p_keys) as key_item order by key_item
  loop
    perform pg_advisory_xact_lock(hashtextextended(key_value, 0));
  end loop;

  for key_value in
    select distinct key_item from unnest(p_keys) as key_item order by key_item
  loop
    select count(*) into request_count
      from public.rate_limit_events
      where bucket = key_value
        and requested_at > checked_at - make_interval(secs => p_window_seconds);
    if request_count >= p_limit then
      is_limited := true;
    end if;
  end loop;

  if not is_limited then
    insert into public.rate_limit_events (bucket, requested_at)
      select distinct key_item, checked_at
      from unnest(p_keys) as key_item;
  end if;

  if random() < 0.02 then
    delete from public.rate_limit_events
      where requested_at < checked_at - make_interval(secs => p_window_seconds * 2);
  end if;

  return is_limited;
end;
$$;

revoke all on function public.consume_rate_limit(text[], integer, integer) from public, anon, authenticated;
grant execute on function public.consume_rate_limit(text[], integer, integer) to service_role;

create table if not exists public.book_share_links (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null references auth.users (id) on delete cascade,
  book_id text not null references public.books (id) on delete cascade,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  unique (owner, book_id)
);

alter table public.book_share_links enable row level security;
revoke all on table public.book_share_links from public, anon, authenticated;

create or replace function public.create_book_share_link(
  p_book_id text,
  p_token_hash text,
  p_expires_days integer
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  caller_id uuid := auth.uid();
  share_id uuid;
begin
  if caller_id is null
    or p_book_id is null
    or length(p_book_id) > 120
    or p_token_hash is null
    or p_token_hash !~ '^[0-9a-f]{64}$'
    or p_expires_days is null
    or p_expires_days not between 1 and 30
  then
    raise exception 'Invalid share link parameters';
  end if;

  if not exists (
    select 1 from public.books
    where id = p_book_id
      and owner = caller_id
      and (book->'deletedAt' is null or book->'deletedAt' = 'null'::jsonb or book->>'deletedAt' = '0')
  ) then
    raise exception 'Book not found';
  end if;

  insert into public.book_share_links as share (owner, book_id, token_hash, expires_at)
    values (caller_id, p_book_id, p_token_hash, clock_timestamp() + make_interval(days => p_expires_days))
    on conflict (owner, book_id) do update
      set token_hash = excluded.token_hash,
          created_at = clock_timestamp(),
          expires_at = excluded.expires_at
    returning share.id into share_id;

  return share_id;
end;
$$;

create or replace function public.revoke_book_share_link(p_book_id text)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog
as $$
begin
  if auth.uid() is null or p_book_id is null or length(p_book_id) > 120 then
    raise exception 'Invalid share link request';
  end if;

  delete from public.book_share_links
    where owner = auth.uid()
      and book_id = p_book_id;
  return found;
end;
$$;

create or replace function public.get_shared_book(p_token_hash text)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog
as $$
  select jsonb_build_object(
    'title', b.book->'title',
    'author', b.book->'author',
    'genre', b.book->'genre',
    'language', b.book->'language',
    'chapters', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'title', chapter.value->'title',
          'summary', chapter.value->'summary',
          'text', chapter.value->'text'
        ) order by chapter.ordinality
      )
      from jsonb_array_elements(
        case when jsonb_typeof(b.book->'chapters') = 'array'
          then b.book->'chapters'
          else '[]'::jsonb
        end
      ) with ordinality as chapter(value, ordinality)
    ), '[]'::jsonb)
  )
  from public.book_share_links as share
  join public.books as b on b.id = share.book_id and b.owner = share.owner
  where p_token_hash ~ '^[0-9a-f]{64}$'
    and share.token_hash = p_token_hash
    and share.expires_at > statement_timestamp()
    and (
      b.book->'deletedAt' is null
      or b.book->'deletedAt' = 'null'::jsonb
      or b.book->>'deletedAt' = '0'
    )
  limit 1
$$;

revoke all on function public.create_book_share_link(text, text, integer) from public, anon, authenticated;
revoke all on function public.revoke_book_share_link(text) from public, anon, authenticated;
revoke all on function public.get_shared_book(text) from public, anon, authenticated;
grant execute on function public.create_book_share_link(text, text, integer) to authenticated;
grant execute on function public.revoke_book_share_link(text) to authenticated;
grant execute on function public.get_shared_book(text) to anon, authenticated;
