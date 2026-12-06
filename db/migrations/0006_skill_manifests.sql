-- MCP Skills extension (io.modelcontextprotocol/skills). Each skill stores a
-- manifest of its files (path, encoding, raw byte size, SHA-256 of the raw
-- bytes: UTF-8 text as stored, base64 assets decoded) and the start of its
-- SKILL.md, maintained by triggers whenever files change. Listing reads only
-- these columns, never the bundle. db/functions/baseline.sql mirrors the
-- functions. Every statement is re-runnable.
ALTER TABLE "strap_skills" ADD COLUMN IF NOT EXISTS "manifest" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "strap_skills" ADD COLUMN IF NOT EXISTS "skill_md_head" text;--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.strap_skill_file_manifest(p_files jsonb) RETURNS jsonb
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'path', b.path,
      'encoding', b.encoding,
      'size', octet_length(b.bytes),
      'sha256', encode(sha256(b.bytes), 'hex')
    ) order by b.position), '[]'::jsonb)
  from (select e.value->>'path' as path, e.value->>'encoding' as encoding, e.position,
      case e.value->>'encoding'
        when 'base64' then decode(e.value->>'content', 'base64')
        else convert_to(e.value->>'content', 'UTF8')
      end as bytes
    from jsonb_array_elements(p_files) with ordinality as e(value, position)) b;
$$;
--> statement-breakpoint

-- The head holds 16400 characters: enough for a frontmatter block at the
-- 16 KiB limit (MAX_SKILL_FRONTMATTER_BYTES) plus its delimiters.
CREATE OR REPLACE FUNCTION public.strap_skill_refresh_manifest() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  new.manifest := public.strap_skill_file_manifest(new.files);
  new.skill_md_head := (select left(f.value->>'content', 16400) from jsonb_array_elements(new.files) f
    where f.value->>'path' = 'SKILL.md' and f.value->>'encoding' = 'utf8' limit 1);
  return new;
end;
$$;
--> statement-breakpoint

CREATE OR REPLACE TRIGGER strap_skills_manifest_insert BEFORE INSERT ON public.strap_skills
  FOR EACH ROW EXECUTE FUNCTION public.strap_skill_refresh_manifest();
--> statement-breakpoint
-- Archiving rewrites files with the same value; skip rehashing then.
CREATE OR REPLACE TRIGGER strap_skills_manifest_update BEFORE UPDATE OF files ON public.strap_skills
  FOR EACH ROW WHEN (old.files IS DISTINCT FROM new.files)
  EXECUTE FUNCTION public.strap_skill_refresh_manifest();
--> statement-breakpoint

UPDATE public.strap_skills SET manifest = public.strap_skill_file_manifest(files),
  skill_md_head = (select left(f.value->>'content', 16400) from jsonb_array_elements(files) f
    where f.value->>'path' = 'SKILL.md' and f.value->>'encoding' = 'utf8' limit 1);
--> statement-breakpoint

-- One page of active skills ordered by name (byte order), each with its stored
-- manifest and SKILL.md head. p_after is the last name of the previous page.
-- Checks current membership like strap_skills_read; archived skills are never
-- returned.
CREATE OR REPLACE FUNCTION public.strap_skill_manifests(p_user_id uuid, p_strap_id uuid, p_name text DEFAULT NULL::text, p_after text DEFAULT NULL::text, p_limit integer DEFAULT NULL::integer) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_role text;
  v_skills jsonb;
  v_last text;
begin
  perform 1 from public.creeds where id = p_strap_id for share;
  select role into v_role from public.creed_members
    where creed_id = p_strap_id and user_id = p_user_id for share;
  if v_role is null then raise exception 'Skill library access denied.' using errcode = '42501'; end if;
  if p_limit is not null and (p_limit < 1 or p_limit > 250) then
    raise exception 'A page size of 1 to 250 skills is required.' using errcode = '22023';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
        'name', page.name, 'revision', page.revision,
        'skillMdHead', page.skill_md_head, 'files', page.manifest
      ) order by page.name collate "C"), '[]'::jsonb),
      max(page.name collate "C")
    into v_skills, v_last
  from (
    select s.name, s.revision, s.skill_md_head, s.manifest
    from public.strap_skills s
    where s.strap_id = p_strap_id and not s.archived
      and (p_name is null or s.name = p_name)
      and (p_after is null or s.name collate "C" > p_after collate "C")
    order by s.name collate "C"
    limit p_limit
  ) page;
  return jsonb_build_object('skills', v_skills, 'hasMore',
    p_limit is not null and v_last is not null and exists (
      select 1 from public.strap_skills s
        where s.strap_id = p_strap_id and not s.archived
          and (p_name is null or s.name = p_name)
          and s.name collate "C" > v_last collate "C"));
end;
$$;
--> statement-breakpoint

-- One file of an active skill, as stored: UTF-8 text or canonical base64. These
-- are the bytes the manifest's size and digest cover.
CREATE OR REPLACE FUNCTION public.strap_skill_file(p_user_id uuid, p_strap_id uuid, p_name text, p_path text) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_role text;
  v_file jsonb;
begin
  perform 1 from public.creeds where id = p_strap_id for share;
  select role into v_role from public.creed_members
    where creed_id = p_strap_id and user_id = p_user_id for share;
  if v_role is null then raise exception 'Skill library access denied.' using errcode = '42501'; end if;
  select jsonb_build_object('path', f.value->>'path', 'content', f.value->>'content',
      'encoding', f.value->>'encoding', 'revision', s.revision)
    into v_file
    from public.strap_skills s cross join lateral jsonb_array_elements(s.files) f
    where s.strap_id = p_strap_id and s.name = p_name and not s.archived
      and f.value->>'path' = p_path
    limit 1;
  if v_file is null then raise exception 'Skill file not found.' using errcode = 'P0002'; end if;
  return v_file;
end;
$$;
