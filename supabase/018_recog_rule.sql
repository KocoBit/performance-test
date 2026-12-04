-- 학업성적관리규정 제15조 1.가(결시 사유에 따른 인정점 비율)를 결시 사유에 연결.
--   100%: 인정결 / 80%: 생리 인정결·질병결(증빙)·기타결(가족 봉양·간병 등 부득이한 개인사정)
--   미인정결: 학년 최하점의 차하점(-1점) — 비율이 아니라 이번 회차 응시 학생 최종 점수의 최저점 - 1
--   미분류: 규칙 없음(사유를 골라야 확정 가능)
-- absences.recog_ratio 는 교사 직접 지정(위원회 예외 등). 있으면 규칙 대신 기준점 × 지정 비율.
-- 소수 셋째 자리에서 반올림해 둘째 자리까지(제15조 1.나 ※).

create or replace function private.recog(p_round int, p_student text) returns jsonb
language plpgsql stable set search_path = '' as $$
declare v_base numeric; v_rank int; v_detail text; v_over numeric; v_cat text; v_bs int;
        v_rule text; v_ratio numeric; v_low numeric; v_point numeric; v_basis text;
begin
  select recog_ratio, category into v_over, v_cat from public.absences where round_no = p_round and student_no = p_student;
  select base_score into v_bs from public.rounds where round_no = p_round;
  -- 1순위: 같은 과목 다른 회차(영역)에서 받은 최종 점수의 평균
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
    -- 2순위: 직전 학기 유사과목 수행평가 평균(업로드)
    select score into v_base from public.prev_scores where student_no = p_student;
    if v_base is not null then
      v_rank := 2; v_detail := '직전 학기 유사과목 수행평가 평균';
    else
      -- 3순위: 이번 회차 나머지 학생 최종 점수 평균
      select avg(case when ab.student_no is not null then private.makeup_score(a.score, v_bs) else a.score end) into v_base
        from public.attempts a
        join public.students s2 on s2.student_no = a.student_no and not s2.excluded
        left join public.absences ab on ab.round_no = a.round_no and ab.student_no = a.student_no
       where a.round_no = p_round and a.status = 'submitted' and a.student_no <> p_student;
      v_rank := 3; v_detail := '이번 학기 ' || p_round || '회 나머지 학생 최종 점수 평균';
    end if;
  end if;
  v_base := trim_scale(round(v_base, 2));

  -- 학년 최하점(이번 회차 응시 학생 최종 점수 중 최저)
  select min(case when ab.student_no is not null then private.makeup_score(a.score, v_bs) else a.score end) into v_low
    from public.attempts a
    join public.students s2 on s2.student_no = a.student_no and not s2.excluded
    left join public.absences ab on ab.round_no = a.round_no and ab.student_no = a.student_no
   where a.round_no = p_round and a.status = 'submitted';

  v_rule := case v_cat when '인정결' then '100' when '생리 인정결' then '80' when '질병결' then '80' when '기타결' then '80'
                       when '미인정결' then 'low' else null end;
  if v_over is not null then
    v_ratio := v_over;
    v_point := case when v_base is null then null else round(v_base * v_over / 100, 2) end;
    v_basis := '인정점 ' || v_rank || '순위: ' || v_detail || ' → 기준점 ' || v_base || ' × ' || trim_scale(v_over) || '%(교사 지정) = ' || trim_scale(v_point);
  elsif v_rule = 'low' then
    v_point := case when v_low is null then null else v_low - 1 end;
    v_basis := '인정점(미인정결): 학년 최하점 ' || trim_scale(v_low) || ' - 1 = ' || trim_scale(v_point);
  elsif v_rule is not null then
    v_ratio := v_rule::numeric;
    v_point := case when v_base is null then null else round(v_base * v_ratio / 100, 2) end;
    v_basis := '인정점 ' || v_rank || '순위: ' || v_detail || ' → 기준점 ' || v_base || ' × ' || v_rule || '%(' || v_cat || ') = ' || trim_scale(v_point);
  end if;
  return jsonb_build_object('rank', v_rank, 'base', v_base, 'detail', v_detail, 'category', coalesce(v_cat, '미분류'),
    'rule', v_rule, 'override', v_over is not null, 'ratio', trim_scale(v_ratio), 'low', trim_scale(v_low),
    'point', trim_scale(v_point), 'basis', v_basis);
end $$;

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
      'makeup_open', exists (select 1 from public.makeup_sessions where class_no = p_class and is_open)
                     and exists (select 1 from st where not excluded and absent and not taken),
      'in_progress', (select coalesce(jsonb_agg(a.student_no order by a.student_no), '[]') from public.attempts a join public.students s using (student_no)
                       where a.round_no = p_round and s.class_no = p_class and a.status = 'in_progress'),
      'no_record', (select coalesce(jsonb_agg(student_no order by student_no), '[]') from st where not excluded and not taken and not absent),
      'base_applied', (select coalesce(jsonb_agg(jsonb_build_object('student_no', student_no) || private.recog(p_round, student_no) order by student_no), '[]')
                         from st where not excluded and not taken and absent),
      'makeup_taken', (select count(*) from st where not excluded and taken and absent),
      'normal', (select count(*) from st where not excluded and taken and not absent),
      'recog_missing', (select coalesce(jsonb_agg(student_no order by student_no), '[]') from st
                        where not excluded and not taken and absent and (private.recog(p_round, student_no) ->> 'point') is null),
      'uncategorized', (select coalesce(jsonb_agg(st.student_no order by st.student_no), '[]') from st
                         join public.absences ab on ab.round_no = p_round and ab.student_no = st.student_no
                        where not st.excluded and ab.category = '미분류'),
      'excluded', (select coalesce(jsonb_agg(jsonb_build_object('student_no', student_no, 'enrollment', enrollment, 'note', note, 'taken', taken) order by student_no), '[]') from st where excluded))
      from (select 1) one);
end $$;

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
              else (g.v ->> 'point')::numeric end,
         case when s.excluded then '대상 아님'
              when at.id is not null and ab.student_no is not null then '미응시 후 응시(90%)'
              when at.id is not null then '응시'
              else g.v ->> 'basis' end
    from public.students s
    left join public.attempts at on at.round_no = p_round and at.student_no = s.student_no and at.status = 'submitted'
    left join public.absences ab on ab.round_no = p_round and ab.student_no = s.student_no
    cross join lateral (select case when at.id is null and ab.student_no is not null and not s.excluded then private.recog(p_round, s.student_no) end as v) g
   where s.class_no = p_class;
  get diagnostics n = row_count;
  insert into public.class_finals (round_no, class_no, finalized_by, finalized_email)
  values (p_round, p_class, auth.uid(), (select email from public.admins where user_id = auth.uid()));
  insert into public.audit_log (actor, action, detail)
  values (auth.uid(), 'finalize', jsonb_build_object('round', p_round, 'class', p_class, 'students', n,
          'recog', jsonb_array_length(c -> 'base_applied'), 'makeup_taken', c -> 'makeup_taken'));
  return jsonb_build_object('ok', true, 'students', n);
end $$;
