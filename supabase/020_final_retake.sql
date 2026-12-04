-- 교과협의록(2026. 12.) 반영
--  · 각 수행평가의 2차 응시(추가 응시): 원점수 × 90%
--  · 3차 응시(최종 추가 응시): 인정결 원점수 × 90%, 그 외(병결·생리결·기타결·미인정결) × 80%
--  · 공통: 소수 셋째 자리에서 반올림해 둘째 자리까지, 기본점 미만이면 기본점
--  · 최종 미응시 인정점: 인정결 기준점 × 90%(교과협의회, 규정 제14조 1.아.나), 병결·생리결·기타결 × 80%,
--    미인정결 학년 최하점 - 1, 응시 거부(출석했으나 거부) 미참여 점수 60(평가계획서 Ⅱ-3-라)

alter table public.makeup_sessions add column final boolean not null default false;
alter table public.attempts add column final_retake boolean not null default false;

alter table public.absences drop constraint absences_category_check;
alter table public.absences add constraint absences_category_check
  check (category in ('인정결', '생리 인정결', '질병결', '미인정결', '기타결', '응시 거부', '미분류'));

-- 추가 응시 점수: 3차 응시이고 인정결이 아니면 80%, 나머지 90%
create function private.makeup_score(p_score int, p_base int, p_round int, p_student text) returns numeric
language sql stable set search_path = '' as $$
  select trim_scale(greatest(p_base::numeric, round(p_score::numeric *
    case when coalesce((select final_retake from public.attempts where round_no = p_round and student_no = p_student), false)
              and coalesce((select category from public.absences where round_no = p_round and student_no = p_student), '미분류') <> '인정결'
         then 0.8 else 0.9 end, 2)));
$$;

-- 3차 응시(최종)로 열 수 있게
drop function public.admin_makeup_open(int);
create function public.admin_makeup_open(p_class int, p_final boolean default false) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare v_pin text;
begin
  perform private.require_admin();
  v_pin := private.rand_digits(4);
  insert into public.makeup_sessions (class_no, is_open, pin, opened_at, started_at, closed_at, final)
  values (p_class, true, v_pin, now(), null, null, coalesce(p_final, false))
  on conflict (class_no) do update set is_open = true, pin = excluded.pin, opened_at = now(), started_at = null, closed_at = null, final = excluded.final;
  insert into public.audit_log (actor, action, detail) values (auth.uid(), 'makeup_open', jsonb_build_object('class', p_class, 'final', coalesce(p_final, false)));
  return jsonb_build_object('ok', true, 'pin', v_pin, 'final', coalesce(p_final, false));
end $$;
revoke execute on function public.admin_makeup_open(int, boolean) from public, anon;
grant execute on function public.admin_makeup_open(int, boolean) to authenticated;

-- 기존 함수 본문 고치기(입장 때 3차 응시 표시, 점수 계산을 새 함수로, 결과에 표시값 추가)
do $$
declare d text; f text;
begin
  -- 학생 입장: 응시를 3차 응시로 표시
  d := pg_get_functiondef('public.student_makeup_enter(text,text,text,text,boolean,integer[])'::regprocedure);
  if position('update public.attempts set makeup = true where id = a.id;' in d) = 0
     or position('insert into public.attempts (round_no, student_no, items, makeup)' in d) = 0 then raise exception 'student_makeup_enter 형태가 다름'; end if;
  d := replace(d, 'update public.attempts set makeup = true where id = a.id;', 'update public.attempts set makeup = true, final_retake = ms.final where id = a.id;');
  d := replace(d, 'insert into public.attempts (round_no, student_no, items, makeup)
        values (rn, s.student_no, private.draw_items(rn), true)',
                  'insert into public.attempts (round_no, student_no, items, makeup, final_retake)
        values (rn, s.student_no, private.draw_items(rn), true, ms.final)');
  if position('true, ms.final)' in d) = 0 or position('final_retake = ms.final' in d) = 0 then raise exception 'student_makeup_enter 교체 실패'; end if;
  execute d;

  -- 점수 계산 호출을 4인자 함수로
  foreach f in array array['public.admin_results(int)', 'public.admin_set_absent(int, text, boolean, text, text)', 'public.student_result(text, text)'] loop
    d := pg_get_functiondef(f::regprocedure);
    d := regexp_replace(d, 'private\.makeup_score\((\w+)\.score, ([\w.]+)\)', 'private.makeup_score(\1.score, \2, \1.round_no, \1.student_no)', 'g');
    if f like 'public.student_result%' then d := replace(d, 'rr.round_no, rr.student_no)', 'rr.round_no, s.student_no)'); end if;
    if f like 'public.admin_results%' then
      d := replace(d, '''attempt_id'', at.id,', '''attempt_id'', at.id, ''final_retake'', coalesce(at.final_retake, false),');
    end if;
    execute d;
  end loop;

  d := pg_get_functiondef('public.admin_makeup_monitor(int)'::regprocedure);
  d := replace(d, '''makeup'', coalesce(at.makeup, false),', '''makeup'', coalesce(at.makeup, false), ''final_retake'', coalesce(at.final_retake, false),');
  execute d;
end $$;

create or replace function private.recog(p_round int, p_student text) returns jsonb
language plpgsql stable set search_path = '' as $$
declare v_base numeric; v_rank int; v_detail text; v_over numeric; v_cat text; v_bs int;
        v_rule text; v_ratio numeric; v_low numeric; v_point numeric; v_basis text;
begin
  select recog_ratio, category into v_over, v_cat from public.absences where round_no = p_round and student_no = p_student;
  select base_score into v_bs from public.rounds where round_no = p_round;
  -- 1순위: 같은 과목 다른 수행평가 최종 점수의 평균
  select avg(case when ab.student_no is not null then private.makeup_score(a.score, rr.base_score, a.round_no, a.student_no) else a.score end),
         string_agg(a.round_no || '회 ' || trim_scale(case when ab.student_no is not null then private.makeup_score(a.score, rr.base_score, a.round_no, a.student_no) else a.score end::numeric), ', ' order by a.round_no)
    into v_base, v_detail
    from public.attempts a
    join public.rounds rr on rr.round_no = a.round_no
    left join public.absences ab on ab.round_no = a.round_no and ab.student_no = a.student_no
   where a.student_no = p_student and a.status = 'submitted' and a.round_no <> p_round;
  if v_base is not null then
    v_rank := 1; v_detail := '다른 수행평가 최종 점수(' || v_detail || ')';
  else
    -- 2순위: 직전 학기 유사과목 수행평가 평균
    select score into v_base from public.prev_scores where student_no = p_student;
    if v_base is not null then
      v_rank := 2; v_detail := '직전 학기 유사과목 수행평가 평균';
    else
      -- 3순위: 해당 수행평가 나머지 학생 최종 점수 평균
      select avg(case when ab.student_no is not null then private.makeup_score(a.score, v_bs, a.round_no, a.student_no) else a.score end) into v_base
        from public.attempts a
        join public.students s2 on s2.student_no = a.student_no and not s2.excluded
        left join public.absences ab on ab.round_no = a.round_no and ab.student_no = a.student_no
       where a.round_no = p_round and a.status = 'submitted' and a.student_no <> p_student;
      v_rank := 3; v_detail := p_round || '회 나머지 학생 최종 점수 평균';
    end if;
  end if;
  v_base := trim_scale(round(v_base, 2));

  -- 학년 최하점: 이 수행평가 응시 학생(추가 응시 포함) 최종 점수의 최저
  select min(case when ab.student_no is not null then private.makeup_score(a.score, v_bs, a.round_no, a.student_no) else a.score end) into v_low
    from public.attempts a
    join public.students s2 on s2.student_no = a.student_no and not s2.excluded
    left join public.absences ab on ab.round_no = a.round_no and ab.student_no = a.student_no
   where a.round_no = p_round and a.status = 'submitted';

  v_rule := case v_cat when '인정결' then '90' when '생리 인정결' then '80' when '질병결' then '80' when '기타결' then '80'
                       when '미인정결' then 'low' when '응시 거부' then 'refuse' else null end;
  if v_over is not null then
    v_ratio := v_over;
    v_point := case when v_base is null then null else round(v_base * v_over / 100, 2) end;
    v_basis := '인정점 ' || v_rank || '순위: ' || v_detail || ' → 기준점 ' || v_base || ' × ' || trim_scale(v_over) || '%(교사 지정) = ' || trim_scale(v_point);
  elsif v_rule = 'low' then
    v_point := case when v_low is null then null else v_low - 1 end;
    v_basis := '인정점(미인정결): 학년 최하점 ' || trim_scale(v_low) || ' - 1 = ' || trim_scale(v_point);
  elsif v_rule = 'refuse' then
    v_point := v_bs;
    v_basis := '미수행(응시 거부): 미참여 점수 ' || v_bs || '점(평가계획서 Ⅱ-3-라)';
  elsif v_rule is not null then
    v_ratio := v_rule::numeric;
    v_point := case when v_base is null then null else round(v_base * v_ratio / 100, 2) end;
    v_basis := '인정점 ' || v_rank || '순위: ' || v_detail || ' → 기준점 ' || v_base || ' × ' || v_rule || '%('
               || case when v_cat = '인정결' then '인정결, 교과협의회' else v_cat end || ') = ' || trim_scale(v_point);
  end if;
  return jsonb_build_object('rank', v_rank, 'base', v_base, 'detail', v_detail, 'category', coalesce(v_cat, '미분류'),
    'rule', v_rule, 'override', v_over is not null, 'ratio', trim_scale(v_ratio), 'low', trim_scale(v_low),
    'point', trim_scale(v_point), 'basis', v_basis);
end $$;

-- 확정 점검: 3차 응시자의 결시 사유가 미분류면 점수 비율을 정할 수 없어 막음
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
             exists (select 1 from public.attempts a where a.round_no = p_round and a.student_no = s.student_no and a.status = 'submitted' and a.final_retake) as final_taken,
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
      'final_taken', (select count(*) from st where not excluded and final_taken),
      'normal', (select count(*) from st where not excluded and taken and not absent),
      'recog_missing', (select coalesce(jsonb_agg(student_no order by student_no), '[]') from st
                        where not excluded and not taken and absent and (private.recog(p_round, student_no) ->> 'point') is null),
      'retake_uncategorized', (select coalesce(jsonb_agg(st.student_no order by st.student_no), '[]') from st
                                join public.absences ab on ab.round_no = p_round and ab.student_no = st.student_no
                               where not st.excluded and st.final_taken and ab.category = '미분류'),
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
     or jsonb_array_length(c -> 'recog_missing') > 0 or jsonb_array_length(c -> 'retake_uncategorized') > 0 then
    raise exception 'FINAL_BLOCKED';
  end if;
  select * into r from public.rounds where round_no = p_round;
  delete from public.final_scores f using public.students s
   where f.round_no = p_round and f.student_no = s.student_no and s.class_no = p_class;
  insert into public.final_scores (round_no, student_no, class_no, enrollment, excluded, taken, correct, total, raw_score, absent, absent_category, final_score, basis)
  select p_round, s.student_no, s.class_no, s.enrollment, s.excluded, at.id is not null, at.correct_count,
         case when at.id is not null then jsonb_array_length(at.items) end, at.score, ab.student_no is not null, ab.category,
         case when s.excluded then null
              when at.id is not null and ab.student_no is not null then private.makeup_score(at.score, r.base_score, at.round_no, at.student_no)
              when at.id is not null then at.score
              else (g.v ->> 'point')::numeric end,
         case when s.excluded then '대상 아님'
              when at.id is not null and ab.student_no is not null then
                case when at.final_retake then '3차 응시(최종 추가 응시, ' || case when ab.category = '인정결' then '인정결 90%' else ab.category || ' 80%' end || ')'
                     else '2차 응시(추가 응시, 90%)' end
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
          'recog', jsonb_array_length(c -> 'base_applied'), 'makeup_taken', c -> 'makeup_taken', 'final_taken', c -> 'final_taken'));
  return jsonb_build_object('ok', true, 'students', n);
end $$;
