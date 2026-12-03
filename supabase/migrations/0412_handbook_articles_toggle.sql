begin;
set local search_path = pg_catalog, public;

-- Wissensdatenbank: Anleitungen aus den Handbüchern pro Mandant ein- oder
-- ausblenden. Ausgeblendet werden sie archiviert (nicht gelöscht); beim
-- Einblenden veröffentlicht der Handbuch-Abgleich sie wieder in der aktuellen
-- Fassung. Ändern darf, wer Wissensartikel verwalten oder veröffentlichen
-- bzw. die Mandanteneinstellungen verwalten darf.

alter table public.tenant_settings
  add column if not exists handbook_articles_enabled boolean not null default true;

create or replace function public.sync_handbook_articles(
  p_tenant_id uuid default null
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_tenant uuid;
  v_sie boolean;
  v_source public.handbook_articles%rowtype;
  v_existing public.knowledge_articles%rowtype;
  v_article_id uuid;
  v_body text;
  v_hash text;
  v_revision integer;
  v_changed integer := 0;
  v_count integer;
begin
  for v_tenant in
    select tenant.id
    from public.tenants tenant
    where (p_tenant_id is null or tenant.id = p_tenant_id)
      and tenant.workspace_kind = 'organization'
    order by tenant.id
  loop
    -- Ausgeblendet: alle Handbuch-Artikel archivieren. Der Null-Hash sorgt
    -- dafür, dass sie beim Einblenden wieder veröffentlicht werden.
    if exists (
      select 1 from public.tenant_settings setting
      where setting.tenant_id = v_tenant
        and not setting.handbook_articles_enabled
    ) then
      update public.knowledge_articles article
      set status = 'archived',
          handbook_hash = '00000000000000000000000000000000',
          updated_at = timezone('utc', now())
      where article.tenant_id = v_tenant
        and article.handbook_slug is not null
        and article.status <> 'archived';
      get diagnostics v_count = row_count;
      v_changed := v_changed + v_count;
      continue;
    end if;

    v_sie := public.tenant_formality(v_tenant) = 'sie';

    for v_source in
      select * from public.handbook_articles order by sort_order, slug
    loop
      v_body := case when v_sie then coalesce(v_source.body_sie, v_source.body)
                     else v_source.body end;
      v_hash := md5(v_source.title || E'\n' || v_source.visibility::text || E'\n' || v_body);

      select * into v_existing
      from public.knowledge_articles article
      where article.tenant_id = v_tenant
        and article.handbook_slug = v_source.slug
      for update;

      if not found then
        insert into public.knowledge_articles (
          tenant_id, title, slug, visibility, status, current_revision,
          published_revision, published_at, handbook_slug, handbook_hash
        ) values (
          v_tenant, v_source.title, v_source.slug, v_source.visibility,
          'published', 1, 1, now(), v_source.slug, v_hash
        )
        returning id into v_article_id;
        insert into public.knowledge_article_revisions (
          article_id, revision, body, summary, title_snapshot
        ) values (
          v_article_id, 1, v_body, 'Aus dem Handbuch übernommen', v_source.title
        );
        v_changed := v_changed + 1;
      elsif v_existing.handbook_hash is distinct from v_hash then
        v_revision := v_existing.current_revision + 1;
        update public.knowledge_articles
        set title = v_source.title,
            visibility = v_source.visibility,
            status = 'published',
            current_revision = v_revision,
            published_revision = v_revision,
            published_at = now(),
            handbook_hash = v_hash,
            updated_at = timezone('utc', now())
        where id = v_existing.id;
        insert into public.knowledge_article_revisions (
          article_id, revision, body, summary, title_snapshot
        ) values (
          v_existing.id, v_revision, v_body, 'Aus dem Handbuch aktualisiert',
          v_source.title
        );
        v_changed := v_changed + 1;
      end if;
    end loop;

    update public.knowledge_articles article
    set status = 'archived',
        handbook_hash = '00000000000000000000000000000000',
        updated_at = timezone('utc', now())
    where article.tenant_id = v_tenant
      and article.handbook_slug is not null
      and article.status <> 'archived'
      and not exists (
        select 1
        from public.handbook_articles source
        where source.slug = article.handbook_slug
      );
  end loop;
  return v_changed;
end;
$$;

revoke all on function public.sync_handbook_articles(uuid)
  from public, anon, authenticated;
grant execute on function public.sync_handbook_articles(uuid) to service_role;

-- Darf die aufrufende Person die Handbuch-Artikel ein- oder ausblenden?
create or replace function public.can_toggle_handbook_articles(p_tenant_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select public.has_tenant_permission(p_tenant_id, 'knowledge.manage')
      or public.has_tenant_permission(p_tenant_id, 'knowledge.publish')
      or public.has_tenant_permission(p_tenant_id, 'tenant.settings.manage');
$$;
revoke all on function public.can_toggle_handbook_articles(uuid)
  from public, anon, authenticated;

-- Stand für die Wissensdatenbank: eingeblendet? darf ändern? wie viele?
create or replace function public.handbook_articles_setting(p_tenant_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not exists (
    select 1 from public.tenant_memberships membership
    where membership.tenant_id = p_tenant_id
      and membership.user_id = auth.uid()
  ) then
    raise exception 'tenant_access_denied' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'enabled', coalesce((
      select setting.handbook_articles_enabled
      from public.tenant_settings setting
      where setting.tenant_id = p_tenant_id
    ), true),
    'canChange', public.can_toggle_handbook_articles(p_tenant_id),
    'available', (select count(*)::integer from public.handbook_articles)
  );
end;
$$;
revoke all on function public.handbook_articles_setting(uuid) from public, anon;
grant execute on function public.handbook_articles_setting(uuid) to authenticated;

-- Ein- oder ausblenden; der Abgleich archiviert bzw. veröffentlicht sofort.
create or replace function public.set_handbook_articles_enabled(
  p_tenant_id uuid,
  p_enabled boolean
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_changed integer;
begin
  if p_enabled is null then
    raise exception 'invalid_request' using errcode = '22023';
  end if;
  if not public.can_toggle_handbook_articles(p_tenant_id) then
    raise exception 'handbook_toggle_denied' using errcode = '42501';
  end if;
  update public.tenant_settings
  set handbook_articles_enabled = p_enabled,
      updated_at = timezone('utc', now())
  where tenant_id = p_tenant_id;
  if not found then
    raise exception 'tenant_settings_missing' using errcode = 'P0002';
  end if;
  v_changed := public.sync_handbook_articles(p_tenant_id);
  insert into public.audit_logs (
    tenant_id, actor_id, action, entity_type, entity_id, severity, metadata
  ) values (
    p_tenant_id, auth.uid(), 'knowledge.handbook_articles_toggled',
    'tenant', p_tenant_id, 'info',
    jsonb_build_object('enabled', p_enabled, 'changed', v_changed)
  );
  return jsonb_build_object('enabled', p_enabled, 'changed', v_changed);
end;
$$;
revoke all on function public.set_handbook_articles_enabled(uuid, boolean)
  from public, anon;
grant execute on function public.set_handbook_articles_enabled(uuid, boolean)
  to authenticated;

commit;
