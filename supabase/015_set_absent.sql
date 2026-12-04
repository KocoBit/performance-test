-- 미응시 처리·해제를 교사가 사유와 함께 하도록(기록 남김). 확정된 반은 잠금 트리거가 막는다.
create or replace function public.admin_set_absent(p_round int, p_student_no text, p_on boolean, p_reason text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r public.rounds; a public.attempts; v_before int; v_after int;
begin
  perform private.require_admin();
  if coalesce(trim(p_reason), '') = '' then raise exception 'REASON_REQUIRED'; end if;
  if private.student_locked(p_round, p_student_no) then raise exception 'ROUND_FINALIZED'; end if;
  if not p_on and not exists (select 1 from public.absences where round_no = p_round and student_no = p_student_no) then
    return jsonb_build_object('ok', true, 'unchanged', true);
  end if;
  select * into r from public.rounds where round_no = p_round;
  select * into a from public.attempts where round_no = p_round and student_no = p_student_no and status = 'submitted';
  if a.id is not null then
    v_before := case when exists (select 1 from public.absences where round_no = p_round and student_no = p_student_no)
                     then private.makeup_score(a.score, r.base_score) else a.score end;
    v_after := case when p_on then private.makeup_score(a.score, r.base_score) else a.score end;
  end if;
  if p_on then
    insert into public.absences (round_no, student_no, reason, auto, created_by)
    values (p_round, p_student_no, trim(p_reason), false, auth.uid())
    on conflict (round_no, student_no) do update set reason = excluded.reason, auto = false, created_by = excluded.created_by;
  else
    delete from public.absences where round_no = p_round and student_no = p_student_no;
  end if;
  insert into public.audit_log (actor, action, detail)
  values (auth.uid(), case when p_on then 'absent_on' else 'absent_off' end,
          jsonb_build_object('round', p_round, 'student', p_student_no, 'reason', trim(p_reason),
                             'raw', a.score, 'before', v_before, 'after', v_after));
  return jsonb_build_object('ok', true, 'before', v_before, 'after', v_after);
end $$;
revoke execute on function public.admin_set_absent(int, text, boolean, text) from public, anon;
grant execute on function public.admin_set_absent(int, text, boolean, text) to authenticated;
