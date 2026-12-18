-- Per-account custom brand rules. Applied after the role and revision migrations.
create table if not exists public.brandguard_rules (
  owner_id uuid not null references auth.users (id) on delete cascade,
  preset_id text not null,
  rules jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (owner_id, preset_id),
  check (length(preset_id) between 1 and 100),
  check (jsonb_typeof(rules) = 'object')
);

create or replace function public.brandguard_set_rules_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists brandguard_rules_updated_at on public.brandguard_rules;
create trigger brandguard_rules_updated_at
before update on public.brandguard_rules
for each row execute function public.brandguard_set_rules_updated_at();

alter table public.brandguard_rules enable row level security;
revoke all on table public.brandguard_rules from public, anon, authenticated;
grant select, insert, update, delete on table public.brandguard_rules to service_role;

revoke all on function public.brandguard_set_rules_updated_at() from public, anon, authenticated;
