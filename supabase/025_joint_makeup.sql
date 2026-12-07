-- 합동 추가 응시: 여러 반을 한 교실에 모아 입장 암호 하나로 연다.
-- 반별 세션(makeup_sessions)은 그대로 두고 같은 암호를 넣기만 한다.
-- 학생 입장·점수 계산·결시 사유·반별 확정은 바꾸지 않는다.
create function public.admin_makeup_open_many(p_classes int[], p_final boolean default false) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare v_pin text; c int; v_cls int[];
begin
  perform private.require_admin();
  select array_agg(distinct x order by x) into v_cls from unnest(p_classes) x where x between 1 and 30;
  if v_cls is null then raise exception 'NO_CLASS'; end if;
  v_pin := private.rand_digits(4);
  foreach c in array v_cls loop
    insert into public.makeup_sessions (class_no, is_open, pin, opened_at, started_at, closed_at, final)
    values (c, true, v_pin, now(), null, null, coalesce(p_final, false))
    on conflict (class_no) do update set is_open = true, pin = excluded.pin, opened_at = now(), started_at = null, closed_at = null, final = excluded.final;
  end loop;
  insert into public.audit_log (actor, action, detail)
  values (auth.uid(), 'makeup_open', jsonb_build_object('classes', to_jsonb(v_cls), 'final', coalesce(p_final, false), 'joint', true));
  return jsonb_build_object('ok', true, 'pin', v_pin, 'final', coalesce(p_final, false), 'classes', to_jsonb(v_cls));
end $$;
revoke execute on function public.admin_makeup_open_many(int[], boolean) from public, anon;
grant execute on function public.admin_makeup_open_many(int[], boolean) to authenticated;
