-- Apply once in the Supabase SQL Editor after the base FindBack schema.
-- Private answers stay in items.private_details; browser clients only receive the question.

alter table public.items alter column user_id drop not null;
alter table public.verifications alter column claimant_id drop not null;
revoke all on table public.items from anon, authenticated;

create or replace view public.findback_public_items as
select id, item_type, title, description, category, image_url,
       location, item_date, status, created_at
from public.items;
grant select on public.findback_public_items to anon, authenticated;

create table if not exists public.report_owner_tokens (
  item_id uuid primary key references public.items(id) on delete cascade,
  token_hash text not null,
  created_at timestamptz not null default now()
);
alter table public.report_owner_tokens enable row level security;

create table if not exists public.item_status_history (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references public.items(id) on delete cascade,
  previous_status text,
  new_status text not null,
  changed_by uuid references auth.users(id) on delete set null,
  changed_at timestamptz not null default now()
);

alter table public.item_status_history enable row level security;
grant select on public.item_status_history to anon, authenticated;

do $$
begin
  create policy findback_public_status_history
    on public.item_status_history for select to anon, authenticated
    using (true);
exception when duplicate_object then null;
end
$$;

create or replace function public.record_item_status_change()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.item_status_history (item_id, previous_status, new_status, changed_by)
    values (new.id, null, new.status::text, auth.uid());
  elsif old.status is distinct from new.status then
    insert into public.item_status_history (item_id, previous_status, new_status, changed_by)
    values (new.id, old.status::text, new.status::text, auth.uid());
  end if;
  return new;
end;
$$;

drop trigger if exists findback_track_item_status on public.items;
create trigger findback_track_item_status
after insert or update of status on public.items
for each row execute function public.record_item_status_change();

do $$
begin
  create policy findback_public_match_read
    on public.matches for select to anon, authenticated
    using (true);
exception when duplicate_object then null;
end
$$;

grant select on public.matches to anon, authenticated;

create or replace function public.create_item_report(
  p_item_type text,
  p_title text,
  p_category text,
  p_description text,
  p_location text,
  p_item_date date,
  p_image_url text,
  p_private_details text,
  p_owner_token text
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_private jsonb;
  v_item_id uuid;
begin
  if p_item_type not in ('lost', 'found')
    or nullif(btrim(p_title), '') is null
    or nullif(btrim(p_category), '') is null
    or nullif(btrim(p_description), '') is null
    or nullif(btrim(p_location), '') is null
    or p_item_date is null
    or p_item_date > current_date
  then
    raise exception 'Report details are invalid';
  end if;

  begin
    v_private := p_private_details::jsonb;
  exception when invalid_text_representation then
    raise exception 'Private verification details must be valid JSON';
  end;
  if jsonb_typeof(v_private) <> 'object'
    or nullif(btrim(v_private ->> 'question'), '') is null
    or nullif(btrim(v_private ->> 'answer'), '') is null
    or length(v_private ->> 'question') > 180
    or length(v_private ->> 'answer') > 180
  then
    raise exception 'A private verification question and answer are required';
  end if;
  if length(p_title) > 100
    or length(p_description) > 1000
    or length(p_category) > 80
    or length(p_location) > 120
    or length(coalesce(p_image_url, '')) > 500
  then
    raise exception 'One or more report fields exceed their allowed length';
  end if;
  if length(coalesce(p_owner_token, '')) < 32 then
    raise exception 'A report owner token is required';
  end if;

  insert into public.items (
    user_id, item_type, title, description, category, image_url,
    location, item_date, private_details, status
  )
  values (
    auth.uid(), p_item_type, btrim(p_title), btrim(p_description), btrim(p_category),
    nullif(p_image_url, ''), btrim(p_location), p_item_date,
    p_private_details, 'open'
  )
  returning id into v_item_id;

  insert into public.report_owner_tokens (item_id, token_hash)
  values (v_item_id, encode(sha256(convert_to(p_owner_token, 'UTF8')), 'hex'));

  return v_item_id;
end;
$$;

create or replace function public.close_item_report(
  p_item_id uuid,
  p_owner_token text
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_token_hash text;
  v_status text;
begin
  select token_hash into v_token_hash
  from public.report_owner_tokens
  where item_id = p_item_id;

  if not found or v_token_hash is distinct from encode(sha256(convert_to(coalesce(p_owner_token, ''), 'UTF8')), 'hex') then
    return false;
  end if;

  select status::text into v_status
  from public.items where id = p_item_id for update;
  if not found or v_status in ('returned', 'claimed', 'closed') then
    return false;
  end if;

  update public.items set status = 'closed' where id = p_item_id;
  update public.matches
  set status = 'rejected'
  where status::text = 'pending'
    and (lost_item_id = p_item_id or found_item_id = p_item_id);

  update public.items other_report
  set status = 'open'
  where other_report.status::text = 'matched'
    and other_report.id in (
      select lost_item_id from public.matches where found_item_id = p_item_id
      union
      select found_item_id from public.matches where lost_item_id = p_item_id
    )
    and other_report.id <> p_item_id
    and not exists (
      select 1
      from public.matches active_match
      where active_match.status::text in ('pending', 'verified')
        and (active_match.lost_item_id = other_report.id or active_match.found_item_id = other_report.id)
    );

  return true;
end;
$$;

create or replace function public.create_potential_match(
  p_lost_item_id uuid,
  p_found_item_id uuid,
  p_confidence integer
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_lost_type text;
  v_found_type text;
  v_lost_status text;
  v_found_status text;
  v_lost_title text;
  v_found_title text;
  v_lost_description text;
  v_found_description text;
  v_lost_category text;
  v_found_category text;
  v_lost_location text;
  v_found_location text;
  v_lost_date date;
  v_found_date date;
  v_lost_text text;
  v_found_text text;
  v_text_similarity numeric := 0;
  v_location_similarity numeric := 0;
  v_category_similarity numeric := 0;
  v_date_similarity numeric := 0;
  v_word_overlap integer := 0;
  v_word_union integer := 0;
  v_server_confidence integer;
  v_reasons text[] := array[]::text[];
  v_reasoning text;
  v_match_id uuid;
begin
  if p_confidence < 0 or p_confidence > 100 then
    raise exception 'Invalid match details';
  end if;

  select item_type::text, status::text, title, description, category, location, item_date
    into v_lost_type, v_lost_status, v_lost_title, v_lost_description,
         v_lost_category, v_lost_location, v_lost_date
  from public.items where id = p_lost_item_id;
  select item_type::text, status::text, title, description, category, location, item_date
    into v_found_type, v_found_status, v_found_title, v_found_description,
         v_found_category, v_found_location, v_found_date
  from public.items where id = p_found_item_id;

  if v_lost_type is distinct from 'lost'
    or v_found_type is distinct from 'found'
    or v_lost_status in ('closed', 'returned')
    or v_found_status in ('closed', 'returned')
  then
    raise exception 'Reports are not an eligible lost/found pair';
  end if;

  v_lost_text := lower(coalesce(v_lost_title, '') || ' ' || coalesce(v_lost_description, ''));
  v_found_text := lower(coalesce(v_found_title, '') || ' ' || coalesce(v_found_description, ''));

  select count(*) into v_word_overlap
  from (
    select lower(word) as word
    from regexp_split_to_table(v_lost_text, '[^[:alnum:]]+') as tokens(word)
    where length(word) > 2
    intersect
    select lower(word) as word
    from regexp_split_to_table(v_found_text, '[^[:alnum:]]+') as tokens(word)
    where length(word) > 2
  ) shared_words;

  select count(*) into v_word_union
  from (
    select lower(word) as word
    from regexp_split_to_table(v_lost_text, '[^[:alnum:]]+') as tokens(word)
    where length(word) > 2
    union
    select lower(word) as word
    from regexp_split_to_table(v_found_text, '[^[:alnum:]]+') as tokens(word)
    where length(word) > 2
  ) all_words;

  if v_word_union > 0 then
    v_text_similarity := v_word_overlap::numeric / v_word_union;
  end if;

  select count(*) into v_word_overlap
  from (
    select lower(word) as word
    from regexp_split_to_table(lower(coalesce(v_lost_location, '')), '[^[:alnum:]]+') as tokens(word)
    where length(word) > 2
    intersect
    select lower(word) as word
    from regexp_split_to_table(lower(coalesce(v_found_location, '')), '[^[:alnum:]]+') as tokens(word)
    where length(word) > 2
  ) shared_locations;

  select count(*) into v_word_union
  from (
    select lower(word) as word
    from regexp_split_to_table(lower(coalesce(v_lost_location, '')), '[^[:alnum:]]+') as tokens(word)
    where length(word) > 2
    union
    select lower(word) as word
    from regexp_split_to_table(lower(coalesce(v_found_location, '')), '[^[:alnum:]]+') as tokens(word)
    where length(word) > 2
  ) all_locations;

  if v_word_union > 0 then
    v_location_similarity := v_word_overlap::numeric / v_word_union;
  end if;
  if lower(coalesce(v_lost_category, '')) = lower(coalesce(v_found_category, '')) then
    v_category_similarity := 1;
  end if;
  v_date_similarity := greatest(0::numeric, 1 - abs(v_lost_date - v_found_date)::numeric / 30);
  v_server_confidence := round(
    v_text_similarity * 55
    + v_category_similarity * 20
    + v_location_similarity * 15
    + v_date_similarity * 10
  )::integer;

  if v_server_confidence < 30
    or (v_text_similarity < 0.1 and v_location_similarity < 0.2)
    or abs(p_confidence - v_server_confidence) > 5
  then
    raise exception 'The reports do not meet the matching threshold';
  end if;

  if v_text_similarity >= 0.15 then
    v_reasons := array_append(v_reasons, 'the descriptions share details');
  end if;
  if v_category_similarity = 1 then
    v_reasons := array_append(v_reasons, 'both are listed as ' || v_lost_category);
  end if;
  if v_location_similarity >= 0.2 then
    v_reasons := array_append(v_reasons, 'the locations are similar');
  end if;
  if abs(v_lost_date - v_found_date) <= 7 then
    v_reasons := array_append(v_reasons, 'the dates are close');
  end if;
  v_reasoning := case
    when cardinality(v_reasons) > 0
      then 'Possible match because ' || array_to_string(v_reasons, ', ') || '.'
    else 'Some report details overlap; compare the items carefully.'
  end;

  select id into v_match_id
  from public.matches
  where lost_item_id = p_lost_item_id and found_item_id = p_found_item_id
  limit 1;
  if v_match_id is not null then
    return v_match_id;
  end if;

  insert into public.matches (lost_item_id, found_item_id, confidence, reasoning, status)
  values (p_lost_item_id, p_found_item_id, v_server_confidence, v_reasoning, 'pending')
  returning id into v_match_id;

  update public.items set status = 'matched'
  where id in (p_lost_item_id, p_found_item_id) and status::text = 'open';

  return v_match_id;
end;
$$;

create or replace function public.get_verification_question(p_match_id uuid)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_private_details text;
  v_payload jsonb;
begin
  select lost.private_details into v_private_details
  from public.matches m
  join public.items lost on lost.id = m.lost_item_id
  where m.id = p_match_id and m.status::text in ('pending', 'verified');

  if not found or v_private_details is null then
    raise exception 'No verification question is available for this match';
  end if;

  begin
    v_payload := v_private_details::jsonb;
  exception when invalid_text_representation then
    raise exception 'This report needs a valid private verification question';
  end;
  return nullif(btrim(v_payload ->> 'question'), '');
end;
$$;

create or replace function public.verify_item_ownership(
  p_match_id uuid,
  p_question text,
  p_answer text
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_match_status text;
  v_private_details text;
  v_payload jsonb;
  v_expected_question text;
  v_expected_answer text;
  v_correct boolean;
  v_attempt_count integer;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_match_id::text, 0));

  select m.status::text, lost.private_details
    into v_match_status, v_private_details
  from public.matches m
  join public.items lost on lost.id = m.lost_item_id
  where m.id = p_match_id
  for update of m;

  if not found or v_match_status in ('rejected', 'returned') then
    raise exception 'This match is not available for verification';
  end if;

  select count(*) into v_attempt_count
  from public.verifications where match_id = p_match_id;
  if v_attempt_count >= 10 then
    raise exception 'This match has reached its verification attempt limit';
  end if;

  begin
    v_payload := v_private_details::jsonb;
  exception when invalid_text_representation then
    v_payload := '{}'::jsonb;
  end;
  v_expected_question := v_payload ->> 'question';
  v_expected_answer := v_payload ->> 'answer';
  v_correct :=
    v_expected_question is not null
    and v_expected_answer is not null
    and lower(btrim(coalesce(p_question, ''))) = lower(btrim(v_expected_question))
    and lower(btrim(coalesce(p_answer, ''))) = lower(btrim(v_expected_answer));

  insert into public.verifications (match_id, claimant_id, question, answer_hash, verified)
  values (
    p_match_id,
    auth.uid(),
    left(coalesce(p_question, ''), 500),
    encode(sha256(convert_to(coalesce(p_answer, ''), 'UTF8')), 'hex'),
    v_correct
  );

  if v_correct then
    update public.matches set status = 'verified' where id = p_match_id;
    update public.items
    set status = 'claimed'
    where id in (
      select lost_item_id from public.matches where id = p_match_id
      union
      select found_item_id from public.matches where id = p_match_id
    ) and status::text in ('open', 'matched');
  end if;

  return v_correct;
end;
$$;

create or replace function public.complete_item_return(
  p_match_id uuid,
  p_question text,
  p_answer text
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_verified boolean;
  v_match_status text;
begin
  v_verified := public.verify_item_ownership(p_match_id, p_question, p_answer);
  if not v_verified then
    return false;
  end if;

  select status::text into v_match_status
  from public.matches where id = p_match_id for update;
  if v_match_status <> 'verified' then
    raise exception 'Verify ownership before recording a return';
  end if;

  update public.items
  set status = 'returned'
  where id in (
    select lost_item_id from public.matches where id = p_match_id
    union
    select found_item_id from public.matches where id = p_match_id
  ) and status::text in ('claimed', 'matched');

  return true;
end;
$$;

revoke all on function public.create_potential_match(uuid, uuid, integer) from public;
revoke all on function public.create_item_report(text, text, text, text, text, date, text, text, text) from public;
revoke all on function public.close_item_report(uuid, text) from public;
revoke all on function public.get_verification_question(uuid) from public;
revoke all on function public.verify_item_ownership(uuid, text, text) from public;
revoke all on function public.complete_item_return(uuid, text, text) from public;
grant execute on function public.create_potential_match(uuid, uuid, integer) to anon, authenticated;
grant execute on function public.create_item_report(text, text, text, text, text, date, text, text, text) to anon, authenticated;
grant execute on function public.close_item_report(uuid, text) to anon, authenticated;
grant execute on function public.get_verification_question(uuid) to anon, authenticated;
grant execute on function public.verify_item_ownership(uuid, text, text) to anon, authenticated;
grant execute on function public.complete_item_return(uuid, text, text) to anon, authenticated;

do $$
begin
  create policy findback_upload_item_images
    on storage.objects for insert to anon, authenticated
    with check (
      bucket_id = 'item-images'
      and metadata ->> 'mimetype' in ('image/jpeg', 'image/png', 'image/webp')
      and case
        when (metadata ->> 'size') ~ '^[0-9]+$'
          then (metadata ->> 'size')::bigint <= 5242880
        else false
      end
    );
exception when duplicate_object then null;
end
$$;

do $$
begin
  create policy findback_sign_item_images
    on storage.objects for select to anon, authenticated
    using (bucket_id = 'item-images');
exception when duplicate_object then null;
end
$$;
