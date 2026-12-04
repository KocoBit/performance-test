-- 끝까지 미응시 학생의 인정점(학업성적관리규정): 1순위 다른 회차 최종 점수 → 2순위 직전 학기 유사과목(업로드) → 3순위 이번 회차 나머지 학생 평균.
-- 인정점 = 기준점 × 결시 사유별 비율(%). 반올림·짝수 맞춤·기본점 보장 없이 계산값 그대로(소수 둘째 자리까지).
alter table public.absences add column recog_ratio numeric(5,2) check (recog_ratio between 0 and 100);
alter table public.final_scores alter column final_score type numeric(6,2);

create table public.prev_scores (
  student_no text primary key references public.students on delete cascade,
  score numeric(6,2) not null check (score between 0 and 100),
  detail jsonb,
  uploaded_at timestamptz not null default now(),
  uploaded_by uuid
);
alter table public.prev_scores enable row level security;
revoke all on public.prev_scores from anon;
revoke insert, update, delete on public.prev_scores from authenticated;
create policy admin_read on public.prev_scores for select to authenticated using (public.is_admin());

create function private.recog(p_round int, p_student text) returns jsonb
language plpgsql stable set search_path = '' as $$
declare v_base numeric; v_rank int; v_detail text; v_ratio numeric; v_bs int;
begin
  select recog_ratio into v_ratio from public.absences where round_no = p_round and student_no = p_student;
  -- 1순위: 같은 과목 다른 회차(영역)에서 받은 최종 점수
  select avg(case when ab.student_no is not null then private.makeup_score(a.score, rr.base_score) else a.score end),
         string_agg(a.round_no || '회 ' || trim_scale(case when ab.student_no is not null then private.makeup_score(a.score, rr.base_score) else a.score end::numeric), ', ' order by a.round_no)
    into v_base, v_detail
    from public.attempts a
    join public.rounds rr on rr.round_no = a.round_no
    left join public.absences ab on ab.round_no = a.round_no and ab.student_no = a.student_no
   where a.student_no = p_student and a.status = 'submitted' and a.round_no <> p_round;
  if v_base is not null then
    v_rank := 1; v_detail := '다른 회차 최종 점수(' || v_detail || ')';
  else
    select score into v_base from public.prev_scores where student_no = p_student;
    if v_base is not null then
      v_rank := 2; v_detail := '직전 학기 유사과목 수행평가 평균';
    else
      select base_score into v_bs from public.rounds where round_no = p_round;
      select avg(case when ab.student_no is not null then private.makeup_score(a.score, v_bs) else a.score end) into v_base
        from public.attempts a
        join public.students s2 on s2.student_no = a.student_no and not s2.excluded
        left join public.absences ab on ab.round_no = a.round_no and ab.student_no = a.student_no
       where a.round_no = p_round and a.status = 'submitted' and a.student_no <> p_student;
      v_rank := 3; v_detail := '이번 학기 ' || p_round || '회 나머지 학생 최종 점수 평균';
    end if;
  end if;
  v_base := trim_scale(round(v_base, 2));
  return jsonb_build_object('rank', v_rank, 'base', v_base, 'detail', v_detail, 'ratio', trim_scale(v_ratio),
    'point', case when v_ratio is null or v_base is null then null else trim_scale(round(v_base * v_ratio / 100, 2)) end);
end $$;

-- 교사: 회차의 끝까지 미응시 학생 인정점 목록(자동 판단)
create function public.admin_recog(p_round int) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
begin
  perform private.require_admin();
  return (select coalesce(jsonb_agg(jsonb_build_object('student_no', s.student_no, 'class_no', s.class_no, 'category', ab.category)
                                  || private.recog(p_round, s.student_no) order by s.student_no), '[]')
            from public.absences ab join public.students s using (student_no)
           where ab.round_no = p_round and not s.excluded
             and not exists (select 1 from public.attempts a where a.round_no = p_round and a.student_no = s.student_no and a.status = 'submitted'));
end $$;

-- 교사: 결시 사유별 비율(%) 입력
create function public.admin_set_recog_ratio(p_round int, p_student_no text, p_ratio numeric) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
begin
  perform private.require_admin();
  if p_ratio is not null and (p_ratio < 0 or p_ratio > 100) then raise exception 'BAD_INPUT'; end if;
  if private.student_locked(p_round, p_student_no) then raise exception 'ROUND_FINALIZED'; end if;
  update public.absences set recog_ratio = p_ratio where round_no = p_round and student_no = p_student_no;
  if not found then raise exception 'NOT_ABSENT'; end if;
  insert into public.audit_log (actor, action, detail)
  values (auth.uid(), 'recog_ratio', jsonb_build_object('round', p_round, 'student', p_student_no, 'ratio', p_ratio));
  return jsonb_build_object('ok', true) || private.recog(p_round, p_student_no);
end $$;

-- 교사: 직전 학기 유사과목 점수 올리기(100점 기준 평균). p_replace면 기존 것을 지우고 새로
create function public.admin_upload_prev_scores(p_rows jsonb, p_replace boolean default false) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare v_saved int; v_unknown jsonb;
begin
  perform private.require_admin();
  if p_replace then delete from public.prev_scores; end if;
  select coalesce(jsonb_agg(x ->> 'student_no'), '[]') into v_unknown
    from jsonb_array_elements(p_rows) x where not exists (select 1 from public.students s where s.student_no = x ->> 'student_no');
  insert into public.prev_scores (student_no, score, detail, uploaded_by)
  select x ->> 'student_no', (x ->> 'score')::numeric, x -> 'detail', auth.uid()
    from jsonb_array_elements(p_rows) x
   where exists (select 1 from public.students s where s.student_no = x ->> 'student_no')
  on conflict (student_no) do update set score = excluded.score, detail = excluded.detail, uploaded_at = now(), uploaded_by = excluded.uploaded_by;
  get diagnostics v_saved = row_count;
  insert into public.audit_log (actor, action, detail) values (auth.uid(), 'prev_scores', jsonb_build_object('saved', v_saved, 'replace', p_replace));
  return jsonb_build_object('ok', true, 'saved', v_saved, 'unknown', v_unknown);
end $$;

-- 확정 전 점검: 인정점 비율이 없는 끝까지 미응시 학생 알림(확정 막음)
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
      'recog_missing', (select coalesce(jsonb_agg(st.student_no order by st.student_no), '[]') from st
                         join public.absences ab on ab.round_no = p_round and ab.student_no = st.student_no
                        where not st.excluded and not st.taken and ab.recog_ratio is null),
      'uncategorized', (select coalesce(jsonb_agg(st.student_no order by st.student_no), '[]') from st
                         join public.absences ab on ab.round_no = p_round and ab.student_no = st.student_no
                        where not st.excluded and ab.category = '미분류'),
      'excluded', (select coalesce(jsonb_agg(jsonb_build_object('student_no', student_no, 'enrollment', enrollment, 'note', note, 'taken', taken) order by student_no), '[]') from st where excluded))
      from (select 1) one);
end $$;

-- 확정: 끝까지 미응시 학생은 인정점(기본점 대신)
create or replace function public.admin_finalize(p_round int, p_class int) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare c jsonb; r public.rounds; n int;
begin
  perform private.require_admin();
  if private.class_locked(p_round, p_class) then raise exception 'ALREADY_FINALIZED'; end if;
  c := public.admin_finalize_check(p_round, p_class);
  if (c ->> 'session_open')::boolean or (c ->> 'makeup_open')::boolean
     or jsonb_array_length(c -> 'in_progress') > 0 or jsonb_array_length(c -> 'no_record') > 0
     or jsonb_array_length(c -> 'recog_missing') > 0 then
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
              when ab.student_no is not null then (private.recog(p_round, s.student_no) ->> 'point')::numeric end,
         case when s.excluded then '대상 아님'
              when at.id is not null and ab.student_no is not null then '미응시 후 응시(90%)'
              when at.id is not null then '응시'
              else (select '인정점 ' || (g ->> 'rank') || '순위: ' || (g ->> 'detail') || ' → 기준점 ' || (g ->> 'base') || ' × ' || (g ->> 'ratio') || '% = ' || (g ->> 'point')
                      from (select private.recog(p_round, s.student_no) g) q) end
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

revoke execute on function public.admin_recog(int) from public, anon;
revoke execute on function public.admin_set_recog_ratio(int, text, numeric) from public, anon;
revoke execute on function public.admin_upload_prev_scores(jsonb, boolean) from public, anon;
grant execute on function public.admin_recog(int) to authenticated;
grant execute on function public.admin_set_recog_ratio(int, text, numeric) to authenticated;
grant execute on function public.admin_upload_prev_scores(jsonb, boolean) to authenticated;
