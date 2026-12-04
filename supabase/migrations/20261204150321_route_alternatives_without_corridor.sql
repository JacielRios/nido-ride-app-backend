-- Drivers now choose one of Google's alternative routes from the ITNL instead
-- of a pilot avenue. A ride or favorite without corridor_id is valid when it
-- keeps the ITNL departure and its drop-offs are active catalog stops; the
-- callers (create_ride_v2, update_ride_v2, upsert_favorite_route) still check
-- every selected stop against the stored route geometry within 500 m.
-- Legacy clients that send corridor_id keep the previous avenue rules.
begin;

create or replace function private.validate_pilot_corridor(p_payload jsonb)
returns uuid language plpgsql set search_path='' as $$
declare v_corridor uuid:=nullif(p_payload->>'corridor_id','')::uuid;
  v_ids uuid[]; v_campus uuid;
begin
  if auth.uid() is null then raise exception 'No autenticado'; end if;
  if v_corridor is not null then
    perform 1 from public.transport_corridors c where c.corridor_id=v_corridor and c.active for share;
    if not found then
      raise exception 'Selecciona una avenida activa';
    end if;
  end if;
  select stop_id into v_campus from public.transport_stops where external_id='krow-initial-stop-2' and active and stop_type <> 'dropoff_only';
  select array_agg(value::uuid) into v_ids from jsonb_array_elements_text(coalesce(p_payload->'transport_stop_ids','[]'::jsonb));
  perform 1 from public.transport_stops where stop_id=any(v_ids) for share;
  if v_campus is null or not coalesce(v_campus=any(v_ids),false) or coalesce(cardinality(v_ids),0)<2 then
    raise exception 'Selecciona al menos una parada de descenso y conserva la salida del ITNL';
  end if;
  if cardinality(v_ids)<>(select count(distinct id) from unnest(v_ids) id) then
    raise exception 'Las paradas no pueden repetirse';
  end if;
  if v_corridor is null then
    -- Route alternative: drop-offs are active stops other than the ITNL departure points.
    if exists(
      select 1 from unnest(v_ids) id where id<>v_campus and not exists(
        select 1 from public.transport_stops ts
        where ts.stop_id=id and ts.active and ts.external_id not like 'krow-initial-stop-%'
      )
    ) then raise exception 'Las paradas seleccionadas no están activas en la ruta elegida'; end if;
  elsif exists(
    select 1 from unnest(v_ids) id where id<>v_campus and not exists(
      select 1 from public.transport_stops ts where ts.stop_id=id and ts.active and ts.corridor_id=v_corridor
    )
  ) then raise exception 'Las paradas seleccionadas no pertenecen a la avenida activa'; end if;
  return v_corridor;
end;
$$;

revoke all on function private.validate_pilot_corridor(jsonb) from public, anon, authenticated;

commit;
