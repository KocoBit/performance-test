-- 회차별 최종 마감(점수 확정): 확정하면 그 순간의 점수를 따로 저장하고, 점수에 영향을 주는 조작을 서버에서 막는다.
-- 끝까지 응시하지 않은 미응시 학생은 기본점(교과협의회 결정). 해제는 사유를 받아 기록한다.
create table public.round_finals (
  round_no int primary key references public.rounds on delete cascade,
  finalized_at timestamptz not null default now(),
  finalized_by uuid,
  finalized_email text
);
create table public.final_scores (
  round_no int not null references public.rounds on delete cascade,
  student_no text not null references public.students on delete cascade,
  class_no int not null,
  enrollment text,
  excluded boolean not null,
  taken boolean not null,
  correct int,
  total int,
  raw_score int,
  absent boolean not null,
  final_score int,
  basis text not null,
  primary key (round_no, student_no)
);
alter table public.round_finals enable row level security;
alter table public.final_scores enable row level security;
revoke all on public.round_finals, public.final_scores from anon;
revoke insert, update, delete on public.round_finals, public.final_scores from authenticated;
create policy admin_read on public.round_finals for select to authenticated using (public.is_admin());
create policy admin_read on public.final_scores for select to authenticated using (public.is_admin());

create function private.round_locked(p_round int) returns boolean
language sql stable set search_path = '' as $$
  select exists (select 1 from public.round_finals where round_no = p_round);
$$;

-- 잠금: 확정된 회차의 응시 기록·미응시 기록·회차 열기를 바꾸지 못하게(어떤 경로로든)
create function private.guard_attempts() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    if private.round_locked(new.round_no) then raise exception 'ROUND_FINALIZED'; end if;
    return new;
  elsif tg_op = 'DELETE' then
    if private.round_locked(old.round_no) then raise exception 'ROUND_FINALIZED'; end if;
    return old;
  end if;
  if private.round_locked(old.round_no)
     and (new.round_no, new.student_no, new.status, new.items, new.answers, new.started_at, new.deadline, new.extra_seconds,
          new.submitted_at, new.submit_reason, new.correct_count, new.score, new.makeup)
         is distinct from
         (old.round_no, old.student_no, old.status, old.items, old.answers, old.started_at, old.deadline, old.extra_seconds,
          old.submitted_at, old.submit_reason, old.correct_count, old.score, old.makeup) then
    raise exception 'ROUND_FINALIZED';
  end if;
  return new;
end $$;
create trigger attempts_guard before insert or update or delete on public.attempts
  for each row execute function private.guard_attempts();

create function private.guard_absences() returns trigger
language plpgsql set search_path = '' as $$
begin
  if (tg_op <> 'INSERT' and private.round_locked(old.round_no)) or (tg_op <> 'DELETE' and private.round_locked(new.round_no)) then
    raise exception 'ROUND_FINALIZED';
  end if;
  return coalesce(new, old);
end $$;
create trigger absences_guard before insert or update or delete on public.absences
  for each row execute function private.guard_absences();

create function private.guard_sessions() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.is_open and private.round_locked(new.round_no) then raise exception 'ROUND_FINALIZED'; end if;
  return new;
end $$;
create trigger class_sessions_guard before insert or update on public.class_sessions
  for each row execute function private.guard_sessions();

-- 확정 전 점검
create function public.admin_finalize_check(p_round int) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare v record;
begin
  perform private.require_admin();
  for v in select id from public.attempts where round_no = p_round and status = 'in_progress' loop
    perform private.finalize_if_expired(v.id);
  end loop;
  return (
    with st as (
      select s.student_no, s.class_no, s.enrollment, s.note, s.excluded,
             exists (select 1 from public.attempts a where a.round_no = p_round and a.student_no = s.student_no and a.status = 'submitted') as taken,
             exists (select 1 from public.absences ab where ab.round_no = p_round and ab.student_no = s.student_no) as absent
        from public.students s)
    select jsonb_build_object('ok', true,
      'finalized', private.round_locked(p_round),
      'open_sessions', (select coalesce(jsonb_agg(class_no order by class_no), '[]') from public.class_sessions where round_no = p_round and is_open),
      'open_makeups', (select coalesce(jsonb_agg(class_no order by class_no), '[]') from public.makeup_sessions where is_open),
      'in_progress', (select coalesce(jsonb_agg(student_no order by student_no), '[]') from public.attempts where round_no = p_round and status = 'in_progress'),
      'no_record', (select coalesce(jsonb_agg(jsonb_build_object('student_no', student_no, 'class_no', class_no) order by student_no), '[]') from st where not excluded and not taken and not absent),
      'base_applied', (select coalesce(jsonb_agg(jsonb_build_object('student_no', student_no, 'class_no', class_no) order by student_no), '[]') from st where not excluded and not taken and absent),
      'makeup_taken', (select count(*) from st where not excluded and taken and absent),
      'normal', (select count(*) from st where not excluded and taken and not absent),
      'excluded', (select coalesce(jsonb_agg(jsonb_build_object('student_no', student_no, 'enrollment', enrollment, 'note', note, 'taken', taken) order by student_no), '[]') from st where excluded))
      from (select 1) one);
end $$;

-- 확정
create function public.admin_finalize(p_round int) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare c jsonb; r public.rounds; n int;
begin
  perform private.require_admin();
  if private.round_locked(p_round) then raise exception 'ALREADY_FINALIZED'; end if;
  c := public.admin_finalize_check(p_round);
  if jsonb_array_length(c -> 'open_sessions') > 0 or jsonb_array_length(c -> 'open_makeups') > 0
     or jsonb_array_length(c -> 'in_progress') > 0 or jsonb_array_length(c -> 'no_record') > 0 then
    raise exception 'FINAL_BLOCKED';
  end if;
  select * into r from public.rounds where round_no = p_round;
  delete from public.final_scores where round_no = p_round;
  insert into public.final_scores (round_no, student_no, class_no, enrollment, excluded, taken, correct, total, raw_score, absent, final_score, basis)
  select p_round, s.student_no, s.class_no, s.enrollment, s.excluded, at.id is not null, at.correct_count,
         case when at.id is not null then jsonb_array_length(at.items) end, at.score, ab.student_no is not null,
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
    left join public.absences ab on ab.round_no = p_round and ab.student_no = s.student_no;
  get diagnostics n = row_count;
  insert into public.round_finals (round_no, finalized_by, finalized_email)
  values (p_round, auth.uid(), (select email from public.admins where user_id = auth.uid()));
  insert into public.audit_log (actor, action, detail)
  values (auth.uid(), 'finalize', jsonb_build_object('round', p_round, 'students', n,
          'base_applied', jsonb_array_length(c -> 'base_applied'), 'makeup_taken', c -> 'makeup_taken'));
  return jsonb_build_object('ok', true, 'students', n);
end $$;

-- 확정 해제(사유 필수, 해제 전 점수를 기록에 남김)
create function public.admin_unfinalize(p_round int, p_reason text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare snap jsonb;
begin
  perform private.require_admin();
  if coalesce(trim(p_reason), '') = '' then raise exception 'REASON_REQUIRED'; end if;
  if not private.round_locked(p_round) then return jsonb_build_object('ok', true); end if;
  select jsonb_agg(jsonb_build_object('s', student_no, 'f', final_score, 'b', basis) order by student_no) into snap
    from public.final_scores where round_no = p_round;
  insert into public.audit_log (actor, action, detail)
  values (auth.uid(), 'unfinalize', jsonb_build_object('round', p_round, 'reason', trim(p_reason),
          'finalized', (select to_jsonb(f) from public.round_finals f where round_no = p_round), 'scores', snap));
  delete from public.round_finals where round_no = p_round;
  delete from public.final_scores where round_no = p_round;
  return jsonb_build_object('ok', true);
end $$;

-- 3차시: 확정된 회차는 고를 수 없음
create or replace function public.student_makeup_enter(p_student_no text, p_code text, p_pin text, p_device text,
                                            p_lockdown boolean default false, p_rounds int[] default null)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare
  st public.settings; s public.students; ms public.makeup_sessions; a public.attempts; r public.rounds;
  v_ip text; v_tok text; v_elig int[]; v_pick int[]; v_out jsonb := '[]'; rn int;
begin
  select * into st from public.settings where id = 1;
  v_ip := private.client_ip();
  if coalesce(array_length(st.allowed_ip_prefixes, 1), 0) > 0
     and not exists (select 1 from unnest(st.allowed_ip_prefixes) p where v_ip like p || '%') then
    return private.err('NETWORK');
  end if;
  if st.require_lockdown and not coalesce(p_lockdown, false) then return private.err('LOCKDOWN_REQUIRED'); end if;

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
  if s.excluded then return private.err('EXCLUDED'); end if;

  select * into ms from public.makeup_sessions where class_no = s.class_no;
  if not found or not ms.is_open then return private.err('NOT_OPEN'); end if;
  if ms.pin <> trim(coalesce(p_pin, '')) then
    update public.students
       set fail_count = case when fail_count + 1 >= 5 then 0 else fail_count + 1 end,
           locked_until = case when fail_count + 1 >= 5 then now() + interval '10 minutes' else locked_until end
     where student_no = s.student_no;
    return private.err('BAD_PIN');
  end if;
  update public.students set fail_count = 0, locked_until = null where student_no = s.student_no;

  -- 고를 수 있는 회차: 미응시 처리됐고 아직 제출하지 않은 것(같은 시간에 정규 회차가 열려 있어도 됨)
  select coalesce(array_agg(ab.round_no order by ab.round_no), '{}') into v_elig
    from public.absences ab
   where ab.student_no = s.student_no
     and not exists (select 1 from public.attempts x where x.round_no = ab.round_no and x.student_no = s.student_no and x.status = 'submitted')
     and not private.round_locked(ab.round_no);
  if cardinality(v_elig) = 0 then return private.err('NO_MAKEUP'); end if;

  if p_rounds is null then
    return jsonb_build_object('ok', true, 'step', 'choose', 'student_no', s.student_no,
      'rounds', (select jsonb_agg(jsonb_build_object('round_no', r2.round_no, 'title', r2.title,
                   'duration_min', r2.duration_min, 'question_count', r2.question_count,
                   'started', exists (select 1 from public.attempts x where x.round_no = r2.round_no and x.student_no = s.student_no and x.status = 'in_progress'))
                   order by r2.round_no)
                   from public.rounds r2 where r2.round_no = any (v_elig)));
  end if;

  select coalesce(array_agg(distinct x order by x), '{}') into v_pick from unnest(p_rounds) x;
  if cardinality(v_pick) = 0 or not (v_pick <@ v_elig) then return private.err('BAD_INPUT'); end if;

  foreach rn in array v_pick loop
    select * into r from public.rounds where round_no = rn;
    select * into a from public.attempts where round_no = rn and student_no = s.student_no for update;
    if found then
      perform private.finalize_if_expired(a.id);
      select * into a from public.attempts where id = a.id;
      if a.status = 'submitted' then continue; end if;
      if a.device_id is not null and a.device_id <> coalesce(p_device, '') and not a.allow_device_change then
        insert into public.events (attempt_id, type, detail) values (a.id, 'device_conflict', jsonb_build_object('ip', v_ip));
        return private.err('OTHER_DEVICE');
      end if;
      update public.attempts set makeup = true where id = a.id;
    else
      begin
        insert into public.attempts (round_no, student_no, items, makeup)
        values (rn, s.student_no, private.draw_items(rn), true) returning * into a;
      exception when raise_exception then
        return private.err('NO_QUESTIONS');
      end;
    end if;
    v_tok := encode(gen_random_bytes(24), 'hex');
    update public.attempts
       set token_hash = private.sha(v_tok), device_id = coalesce(p_device, ''), allow_device_change = false,
           lockdown = lockdown or coalesce(p_lockdown, false), last_seen = now()
     where id = a.id returning * into a;
    insert into public.events (attempt_id, type, detail)
    values (a.id, 'enter', jsonb_build_object('lockdown', coalesce(p_lockdown, false), 'ip', v_ip, 'makeup', true));
    v_out := v_out || jsonb_build_object('round_no', rn, 'token', v_tok, 'status', a.status, 'title', r.title,
                                         'duration_min', r.duration_min, 'question_count', jsonb_array_length(a.items));
  end loop;
  if jsonb_array_length(v_out) = 0 then return private.err('ALREADY_SUBMITTED'); end if;
  return jsonb_build_object('ok', true, 'step', 'go', 'student_no', s.student_no, 'attempts', v_out);
end $$;

-- 학생 결과: 확정 뒤 끝까지 미응시한 학생에게도 기본점 표시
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
           fs.final_score as fs_final, fs.basis as fs_basis, (rf.round_no is not null) as finalized,
           (ab.student_no is not null) as makeup,
           (case when a.makeup then exists (select 1 from public.makeup_sessions ms
                                             where ms.class_no = s.class_no and not ms.is_open and ms.closed_at >= a.submitted_at)
                 else coalesce(cs.score_released, false)
                      and (not cs.is_open or a.submitted_at < cs.opened_at) end) as released
      from public.rounds r
      left join public.attempts a on a.round_no = r.round_no and a.student_no = s.student_no
      left join public.class_sessions cs on cs.round_no = r.round_no and cs.class_no = s.class_no
      left join public.absences ab on ab.round_no = r.round_no and ab.student_no = s.student_no
      left join public.round_finals rf on rf.round_no = r.round_no
      left join public.final_scores fs on fs.round_no = r.round_no and fs.student_no = s.student_no and rf.round_no is not null
     order by r.round_no
  loop
    v_out := v_out || jsonb_build_object(
      'round_no', rr.round_no, 'title', rr.title,
      'state', case when rr.aid is null then (case when rr.fs_final is not null then 'released' else 'none' end)
                    when rr.astatus <> 'submitted' then 'in_progress'
                    when not rr.released then 'waiting'
                    else 'released' end,
      'correct', case when rr.astatus = 'submitted' and rr.released then rr.correct_count end,
      'total', case when rr.aid is not null then jsonb_array_length(rr.items) end,
      'base', rr.aid is null and rr.fs_final is not null,
      'finalized', rr.finalized,
      'score', case when rr.aid is null then rr.fs_final
               when rr.astatus = 'submitted' and rr.released then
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

revoke execute on function public.admin_finalize_check(int) from public, anon;
revoke execute on function public.admin_finalize(int) from public, anon;
revoke execute on function public.admin_unfinalize(int, text) from public, anon;
grant execute on function public.admin_finalize_check(int) to authenticated;
grant execute on function public.admin_finalize(int) to authenticated;
grant execute on function public.admin_unfinalize(int, text) to authenticated;
