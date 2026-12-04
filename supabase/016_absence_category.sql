-- 결시 사유를 고르게(인정결·생리 인정결·질병결·미인정결·기타결·미분류). 지금까지 적은 사유 글은 메모(reason)로 남긴다.
-- 비율(인정점)은 학업성적관리규정 확인 뒤에 넣는다.
alter table public.absences add column category text not null default '미분류'
  check (category in ('인정결', '생리 인정결', '질병결', '미인정결', '기타결', '미분류'));
alter table public.final_scores add column absent_category text;

drop function public.admin_set_absent(int, text, boolean, text);
-- 미응시 처리(사유 고르기·메모 선택) / 해제(해제 사유 필수)
create function public.admin_set_absent(p_round int, p_student_no text, p_on boolean, p_reason text, p_category text default null) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r public.rounds; a public.attempts; v_before int; v_after int;
begin
  perform private.require_admin();
  if p_on and coalesce(p_category, '') not in ('인정결', '생리 인정결', '질병결', '미인정결', '기타결', '미분류') then raise exception 'CATEGORY_REQUIRED'; end if;
  if not p_on and coalesce(trim(p_reason), '') = '' then raise exception 'REASON_REQUIRED'; end if;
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
    insert into public.absences (round_no, student_no, reason, category, auto, created_by)
    values (p_round, p_student_no, nullif(trim(coalesce(p_reason, '')), ''), p_category, false, auth.uid())
    on conflict (round_no, student_no) do update set reason = excluded.reason, category = excluded.category, auto = false, created_by = excluded.created_by;
  else
    delete from public.absences where round_no = p_round and student_no = p_student_no;
  end if;
  insert into public.audit_log (actor, action, detail)
  values (auth.uid(), case when p_on then 'absent_on' else 'absent_off' end,
          jsonb_build_object('round', p_round, 'student', p_student_no, 'reason', trim(coalesce(p_reason, '')), 'category', p_category,
                             'raw', a.score, 'before', v_before, 'after', v_after));
  return jsonb_build_object('ok', true, 'before', v_before, 'after', v_after);
end $$;

-- 결시 사유만 바꾸기
create function public.admin_set_absent_category(p_round int, p_student_no text, p_category text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare old text;
begin
  perform private.require_admin();
  if coalesce(p_category, '') not in ('인정결', '생리 인정결', '질병결', '미인정결', '기타결', '미분류') then raise exception 'CATEGORY_REQUIRED'; end if;
  if private.student_locked(p_round, p_student_no) then raise exception 'ROUND_FINALIZED'; end if;
  select category into old from public.absences where round_no = p_round and student_no = p_student_no;
  if not found then raise exception 'NOT_ABSENT'; end if;
  update public.absences set category = p_category where round_no = p_round and student_no = p_student_no;
  insert into public.audit_log (actor, action, detail)
  values (auth.uid(), 'absent_category', jsonb_build_object('round', p_round, 'student', p_student_no, 'from', old, 'to', p_category));
  return jsonb_build_object('ok', true);
end $$;

-- 확정 전 점검: 결시 사유 미분류 학생 알림
create or replace function public.admin_finalize_check(p_round int, p_class int) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare v record;
begin
  perform private.require_admin();
  for v in select a.id from public.attempts a join public.students s using (student_no)
            where a.round_no = p_round and s.class_no = p_class and a.status = 'in_progress' loop
    perform private.finalize_if_expired(v.id);
  end loop;
  return (
    with st as (
      select s.student_no, s.enrollment, s.note, s.excluded,
             exists (select 1 from public.attempts a where a.round_no = p_round and a.student_no = s.student_no and a.status = 'submitted') as taken,
             exists (select 1 from public.absences ab where ab.round_no = p_round and ab.student_no = s.student_no) as absent
        from public.students s where s.class_no = p_class)
    select jsonb_build_object('ok', true,
      'finalized', private.class_locked(p_round, p_class),
      'session_open', exists (select 1 from public.class_sessions where round_no = p_round and class_no = p_class and is_open),
      -- 3차시는 이 반에서 이 회차를 아직 볼 학생이 있을 때만 막는다
      'makeup_open', exists (select 1 from public.makeup_sessions where class_no = p_class and is_open)
                     and exists (select 1 from st where not excluded and absent and not taken),
      'in_progress', (select coalesce(jsonb_agg(a.student_no order by a.student_no), '[]') from public.attempts a join public.students s using (student_no)
                       where a.round_no = p_round and s.class_no = p_class and a.status = 'in_progress'),
      'no_record', (select coalesce(jsonb_agg(student_no order by student_no), '[]') from st where not excluded and not taken and not absent),
      'base_applied', (select coalesce(jsonb_agg(student_no order by student_no), '[]') from st where not excluded and not taken and absent),
      'makeup_taken', (select count(*) from st where not excluded and taken and absent),
      'normal', (select count(*) from st where not excluded and taken and not absent),
      'uncategorized', (select coalesce(jsonb_agg(st.student_no order by st.student_no), '[]') from st
                         join public.absences ab on ab.round_no = p_round and ab.student_no = st.student_no
                        where not st.excluded and ab.category = '미분류'),
      'excluded', (select coalesce(jsonb_agg(jsonb_build_object('student_no', student_no, 'enrollment', enrollment, 'note', note, 'taken', taken) order by student_no), '[]') from st where excluded))
      from (select 1) one);
end $$;

-- 확정: 결시 사유도 함께 저장
create or replace function public.admin_finalize(p_round int, p_class int) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare c jsonb; r public.rounds; n int;
begin
  perform private.require_admin();
  if private.class_locked(p_round, p_class) then raise exception 'ALREADY_FINALIZED'; end if;
  c := public.admin_finalize_check(p_round, p_class);
  if (c ->> 'session_open')::boolean or (c ->> 'makeup_open')::boolean
     or jsonb_array_length(c -> 'in_progress') > 0 or jsonb_array_length(c -> 'no_record') > 0 then
    raise exception 'FINAL_BLOCKED';
  end if;
  select * into r from public.rounds where round_no = p_round;
  delete from public.final_scores f using public.students s
   where f.round_no = p_round and f.student_no = s.student_no and s.class_no = p_class;
  insert into public.final_scores (round_no, student_no, class_no, enrollment, excluded, taken, correct, total, raw_score, absent, absent_category, final_score, basis)
  select p_round, s.student_no, s.class_no, s.enrollment, s.excluded, at.id is not null, at.correct_count,
         case when at.id is not null then jsonb_array_length(at.items) end, at.score, ab.student_no is not null, ab.category,
         case when s.excluded then null
              when at.id is not null and ab.student_no is not null then private.makeup_score(at.score, r.base_score)
              when at.id is not null then at.score
              when ab.student_no is not null then r.base_score end,
         case when s.excluded then '대상 아님'
              when at.id is not null and ab.student_no is not null then '미응시 후 응시(90%)'
              when at.id is not null then '응시'
              else '끝까지 미응시(기본점)' end
    from public.students s
    left join public.attempts at on at.round_no = p_round and at.student_no = s.student_no and at.status = 'submitted'
    left join public.absences ab on ab.round_no = p_round and ab.student_no = s.student_no
   where s.class_no = p_class;
  get diagnostics n = row_count;
  insert into public.class_finals (round_no, class_no, finalized_by, finalized_email)
  values (p_round, p_class, auth.uid(), (select email from public.admins where user_id = auth.uid()));
  insert into public.audit_log (actor, action, detail)
  values (auth.uid(), 'finalize', jsonb_build_object('round', p_round, 'class', p_class, 'students', n,
          'base_applied', jsonb_array_length(c -> 'base_applied'), 'makeup_taken', c -> 'makeup_taken'));
  return jsonb_build_object('ok', true, 'students', n);
end $$;

revoke execute on function public.admin_set_absent(int, text, boolean, text, text) from public, anon;
revoke execute on function public.admin_set_absent_category(int, text, text) from public, anon;
grant execute on function public.admin_set_absent(int, text, boolean, text, text) to authenticated;
grant execute on function public.admin_set_absent_category(int, text, text) to authenticated;
