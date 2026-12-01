-- 학적 기록과 미응시 처리(미응시 후 응시: 원점수의 90% → 가까운 짝수(중간이면 올림) → 기본점 미만이면 기본점)

-- 1) 학적
alter table public.students
  add column enrollment text not null default '재학' check (enrollment in ('재학', '자퇴', '위탁', '전출', '휴학', '기타')),
  add column note text;
-- 지금 '대상 아님'으로 표시된 학생은 사유를 모르므로 '기타'로 두고 교사가 고치게 함
update public.students set enrollment = '기타' where excluded;

-- 학적을 바꾸면 응시 대상 여부를 자동으로 맞춤(자퇴·위탁·전출·휴학 → 대상 아님, 재학 → 대상, 기타 → 그대로)
create function private.sync_excluded() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' or new.enrollment is distinct from old.enrollment then
    if new.enrollment in ('자퇴', '위탁', '전출', '휴학') then new.excluded := true;
    elsif new.enrollment = '재학' then new.excluded := false;
    end if;
  end if;
  return new;
end $$;
create trigger students_sync_excluded before insert or update on public.students
  for each row execute function private.sync_excluded();

-- 2) 미응시 기록(회차별)
create table public.absences (
  round_no int not null references public.rounds on delete cascade,
  student_no text not null references public.students on delete cascade,
  reason text,
  auto boolean not null default false,
  created_by uuid,
  created_at timestamptz not null default now(),
  primary key (round_no, student_no)
);
alter table public.absences enable row level security;
revoke all on public.absences from anon;
create policy admin_all on public.absences for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- 3) 미응시 후 응시 점수 환산
create function private.makeup_score(p_score int, p_base int) returns int
language sql immutable set search_path = '' as $$
  select greatest(p_base, (floor(p_score::numeric * 0.9 / 2 + 0.5) * 2)::int);
$$;

-- 4) 회차 닫기: 응시하지 않은 재학생을 자동으로 미응시 처리(이미 있으면 그대로)
create or replace function public.admin_close_session(p_round int, p_class int) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare a record; n int := 0; m int;
begin
  perform private.require_admin();
  for a in select at.id, at.status from public.attempts at join public.students s on s.student_no = at.student_no
            where at.round_no = p_round and s.class_no = p_class and at.status <> 'submitted' loop
    if a.status = 'in_progress' then
      perform private.finalize(a.id, 'closed'); n := n + 1;
    else
      delete from public.attempts where id = a.id;
    end if;
  end loop;
  insert into public.absences (round_no, student_no, reason, auto, created_by)
  select p_round, s.student_no, '회차 마감 때 미응시(자동)', true, auth.uid()
    from public.students s
   where s.class_no = p_class and not s.excluded
     and not exists (select 1 from public.attempts at where at.round_no = p_round and at.student_no = s.student_no and at.status = 'submitted')
  on conflict (round_no, student_no) do nothing;
  get diagnostics m = row_count;
  update public.class_sessions set is_open = false, closed_at = now(), score_released = true, pin = null
   where round_no = p_round and class_no = p_class;
  insert into public.audit_log (actor, action, detail)
  values (auth.uid(), 'close_session', jsonb_build_object('round', p_round, 'class', p_class, 'auto_submitted', n, 'absent_marked', m));
  return jsonb_build_object('ok', true, 'auto_submitted', n, 'absent_marked', m);
end $$;

-- 5) 학생 결과: 미응시 후 응시면 환산 점수(원점수도 함께 알려 줌)
create or replace function public.student_result(p_student_no text, p_code text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare s public.students; v_out jsonb := '[]'; rr record;
begin
  select * into s from public.students where student_no = trim(p_student_no) for update;
  if not found then return private.err('BAD_CREDENTIALS'); end if;
  if s.locked_until is not null and s.locked_until > now() then
    return private.err('LOCKED', jsonb_build_object('seconds', ceil(extract(epoch from s.locked_until - now()))));
  end if;
  if s.code <> trim(coalesce(p_code, '')) then
    update public.students
       set fail_count = case when fail_count + 1 >= 5 then 0 else fail_count + 1 end,
           locked_until = case when fail_count + 1 >= 5 then now() + interval '10 minutes' else locked_until end
     where student_no = s.student_no;
    return private.err('BAD_CREDENTIALS');
  end if;
  update public.students set fail_count = 0, locked_until = null where student_no = s.student_no;

  for rr in
    select r.*, a.id as aid, a.status as astatus, a.correct_count, a.score, a.items, a.answers,
           (ab.student_no is not null) as makeup,
           (coalesce(cs.score_released, false)
             and (not cs.is_open or a.submitted_at < cs.opened_at)) as released
      from public.rounds r
      left join public.attempts a on a.round_no = r.round_no and a.student_no = s.student_no
      left join public.class_sessions cs on cs.round_no = r.round_no and cs.class_no = s.class_no
      left join public.absences ab on ab.round_no = r.round_no and ab.student_no = s.student_no
     order by r.round_no
  loop
    v_out := v_out || jsonb_build_object(
      'round_no', rr.round_no, 'title', rr.title,
      'state', case when rr.aid is null then 'none'
                    when rr.astatus <> 'submitted' then 'in_progress'
                    when not rr.released then 'waiting'
                    else 'released' end,
      'correct', case when rr.astatus = 'submitted' and rr.released then rr.correct_count end,
      'total', case when rr.aid is not null then jsonb_array_length(rr.items) end,
      'score', case when rr.astatus = 'submitted' and rr.released then
                 case when rr.makeup then private.makeup_score(rr.score, rr.base_score) else rr.score end end,
      'raw_score', case when rr.astatus = 'submitted' and rr.released and rr.makeup then rr.score end,
      'makeup', rr.makeup,
      'review', case when rr.astatus = 'submitted' and rr.review_released then (
          select jsonb_agg(jsonb_build_object(
                   'no', e.ord, 'stem', q.stem, 'options', q.options, 'answer', q.answer,
                   'mine', (rr.answers ->> (e.ord - 1)::text)::int,
                   'correct', (rr.answers ->> (e.ord - 1)::text)::int = q.answer
                 ) order by e.ord)
            from jsonb_array_elements(rr.items) with ordinality e(it, ord)
            join public.questions q on q.id = (e.it ->> 'q')::bigint) end);
  end loop;
  return jsonb_build_object('ok', true, 'student_no', s.student_no, 'rounds', v_out);
end $$;

-- 6) 교사 결과: 원점수·최종 점수·미응시·학적
create or replace function public.admin_results(p_round int) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare v jsonb; r public.rounds;
begin
  perform private.require_admin();
  select * into r from public.rounds where round_no = p_round;
  for v in select to_jsonb(at.id) from public.attempts at where at.round_no = p_round and at.status = 'in_progress' loop
    perform private.finalize_if_expired((v #>> '{}')::bigint);
  end loop;
  select coalesce(jsonb_agg(row order by row ->> 'student_no'), '[]') into v from (
    select jsonb_build_object(
      'student_no', s.student_no, 'class_no', s.class_no, 'excluded', s.excluded,
      'enrollment', s.enrollment, 'note', s.note,
      'absent', ab.student_no is not null, 'absent_reason', ab.reason, 'absent_auto', coalesce(ab.auto, false),
      'status', coalesce(at.status, 'none'),
      'correct', at.correct_count, 'total', case when at.id is not null then jsonb_array_length(at.items) end,
      'score', at.score,
      'final_score', case when at.score is null then null
                          when ab.student_no is not null then private.makeup_score(at.score, r.base_score)
                          else at.score end,
      'started_at', at.started_at, 'submitted_at', at.submitted_at, 'submit_reason', at.submit_reason,
      'lockdown', coalesce(at.lockdown, false),
      'leaves', (select count(*) from public.events e where e.attempt_id = at.id and e.type in ('leave', 'fullscreen_exit')),
      'away_seconds', (select coalesce(sum((e.detail ->> 'seconds')::numeric), 0)::int from public.events e
                        where e.attempt_id = at.id and e.type = 'return'),
      'blocked', (select count(*) from public.events e where e.attempt_id = at.id and e.type in ('copy', 'paste', 'contextmenu', 'print', 'key_block')),
      'device_conflicts', (select count(*) from public.events e where e.attempt_id = at.id and e.type = 'device_conflict'),
      'answers_after_return', (select count(*) from public.events e1 where e1.attempt_id = at.id and e1.type = 'answer'
                                 and exists (select 1 from public.events e2 where e2.attempt_id = at.id and e2.type = 'return'
                                              and e2.at <= e1.at and e2.at > e1.at - interval '20 seconds')),
      'adjust', (select coalesce(jsonb_agg(jsonb_build_object('kind', t.kind, 'seconds', t.seconds, 'reason', t.reason)), '[]')
                   from public.time_adjustments t where t.attempt_id = at.id)
    ) as row
    from public.students s
    left join public.attempts at on at.student_no = s.student_no and at.round_no = p_round
    left join public.absences ab on ab.student_no = s.student_no and ab.round_no = p_round
  ) x;
  return jsonb_build_object('ok', true, 'students', v);
end $$;
