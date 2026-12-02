-- 3차시(미응시자 시험): 반별로 한 번 열고 입장 암호 하나. 학생은 미응시 처리된 회차만 골라
-- 각 회차를 자기 시작 시각부터 제한 시간 동안 푼다(두 회차를 고르면 차례로). 점수는 3차시를 닫을 때 공개.
create table public.makeup_sessions (
  class_no int primary key,
  is_open boolean not null default false,
  pin text,
  opened_at timestamptz,
  started_at timestamptz,
  closed_at timestamptz
);
alter table public.makeup_sessions enable row level security;
revoke all on public.makeup_sessions from anon;
create policy admin_all on public.makeup_sessions for all to authenticated using (public.is_admin()) with check (public.is_admin());
alter table public.attempts add column makeup boolean not null default false;

-- 학생 입장 화면: 우리 반 회차 상태(입장 암호 등 민감 정보 없음). 학번 앞자리로 반을 정한다.
create function public.student_round_state(p_student_no text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_class int;
begin
  if coalesce(p_student_no, '') !~ '^[0-9]{5}$' then return jsonb_build_object('ok', false); end if;
  v_class := substr(p_student_no, 2, 2)::int;
  return jsonb_build_object('ok', true,
    'rounds', (select coalesce(jsonb_object_agg(r.round_no::text,
                 case when cs.is_open then 'open' when cs.closed_at is not null then 'closed' else 'none' end), '{}')
                 from public.rounds r left join public.class_sessions cs on cs.round_no = r.round_no and cs.class_no = v_class),
    'makeup', coalesce((select is_open from public.makeup_sessions where class_no = v_class), false));
end $$;

-- 학생: 3차시 입장. p_rounds 없이 부르면 고를 수 있는 회차 목록만, 회차를 주면 응시를 만들고 토큰을 돌려줌
create function public.student_makeup_enter(p_student_no text, p_code text, p_pin text, p_device text,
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

  -- 고를 수 있는 회차: 미응시 처리됐고, 아직 제출하지 않았고, 그 회차 정규 시간이 열려 있지 않은 것
  select coalesce(array_agg(ab.round_no order by ab.round_no), '{}') into v_elig
    from public.absences ab
   where ab.student_no = s.student_no
     and not exists (select 1 from public.attempts x where x.round_no = ab.round_no and x.student_no = s.student_no and x.status = 'submitted')
     and not exists (select 1 from public.class_sessions c where c.round_no = ab.round_no and c.class_no = s.class_no and c.is_open);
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

-- 교사: 3차시 열기·시작·닫기
create function public.admin_makeup_open(p_class int) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare v_pin text;
begin
  perform private.require_admin();
  v_pin := private.rand_digits(4);
  insert into public.makeup_sessions (class_no, is_open, pin, opened_at, started_at, closed_at)
  values (p_class, true, v_pin, now(), null, null)
  on conflict (class_no) do update set is_open = true, pin = excluded.pin, opened_at = now(), started_at = null, closed_at = null;
  insert into public.audit_log (actor, action, detail) values (auth.uid(), 'makeup_open', jsonb_build_object('class', p_class));
  return jsonb_build_object('ok', true, 'pin', v_pin);
end $$;

create function public.admin_makeup_start(p_class int) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare v timestamptz;
begin
  perform private.require_admin();
  update public.makeup_sessions set started_at = now() where class_no = p_class and is_open and started_at is null
  returning started_at into v;
  if v is null then raise exception 'NOT_STARTABLE'; end if;
  insert into public.audit_log (actor, action, detail) values (auth.uid(), 'makeup_start', jsonb_build_object('class', p_class));
  return jsonb_build_object('ok', true, 'started_at', v);
end $$;

create function public.admin_makeup_close(p_class int) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare a record; n int := 0;
begin
  perform private.require_admin();
  for a in select at.id, at.status from public.attempts at join public.students s on s.student_no = at.student_no
            where s.class_no = p_class and at.makeup and at.status <> 'submitted' loop
    if a.status = 'in_progress' then perform private.finalize(a.id, 'closed'); n := n + 1;
    else delete from public.attempts where id = a.id;   -- 시작하지 않은 회차는 응시 기록 없이 미응시로 남김
    end if;
  end loop;
  update public.makeup_sessions set is_open = false, closed_at = now(), pin = null where class_no = p_class;
  insert into public.audit_log (actor, action, detail) values (auth.uid(), 'makeup_close', jsonb_build_object('class', p_class, 'auto_submitted', n));
  return jsonb_build_object('ok', true, 'auto_submitted', n);
end $$;

-- 교사: 3차시 감독. 미응시 처리된 학생과 회차별 진행
create function public.admin_makeup_monitor(p_class int) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare v jsonb; a record;
begin
  perform private.require_admin();
  for a in select at.id from public.attempts at join public.students s on s.student_no = at.student_no
            where s.class_no = p_class and at.makeup and at.status = 'in_progress' loop
    perform private.finalize_if_expired(a.id);
  end loop;
  select coalesce(jsonb_agg(row order by row ->> 'student_no'), '[]') into v from (
    select jsonb_build_object(
      'student_no', s.student_no, 'enrollment', s.enrollment,
      'locked', s.locked_until is not null and s.locked_until > now(),
      'rounds', (select jsonb_agg(jsonb_build_object(
          'round_no', ab.round_no, 'absent_reason', ab.reason,
          'attempt_id', at.id, 'makeup', coalesce(at.makeup, false),
          'status', coalesce(at.status, 'none'), 'ready', at.ready_at is not null,
          'remaining', private.remaining(at),
          'answered', case when at.id is not null then (select count(*) from jsonb_object_keys(at.answers)) end,
          'total', case when at.id is not null then jsonb_array_length(at.items) end,
          'lockdown', coalesce(at.lockdown, false),
          'leaves', (select count(*) from public.events e where e.attempt_id = at.id and e.type in ('leave', 'fullscreen_exit')),
          'blocked', (select count(*) from public.events e where e.attempt_id = at.id and e.type in ('copy', 'paste', 'contextmenu', 'print', 'key_block')),
          'device_conflicts', (select count(*) from public.events e where e.attempt_id = at.id and e.type = 'device_conflict'),
          'away', coalesce((select e.type in ('leave', 'fullscreen_exit') from public.events e
                             where e.attempt_id = at.id and e.type in ('leave', 'return', 'fullscreen_exit', 'fullscreen_enter')
                             order by e.at desc, e.id desc limit 1), false),
          'online', at.last_seen is not null and at.last_seen > now() - interval '25 seconds',
          'extra_seconds', coalesce(at.extra_seconds, 0),
          'allow_device_change', coalesce(at.allow_device_change, false),
          'submit_reason', at.submit_reason, 'score', at.score) order by ab.round_no)
        from public.absences ab
        left join public.attempts at on at.round_no = ab.round_no and at.student_no = ab.student_no
       where ab.student_no = s.student_no)
    ) as row
    from public.students s
   where s.class_no = p_class and not s.excluded
     and exists (select 1 from public.absences ab where ab.student_no = s.student_no)
  ) x;
  return jsonb_build_object('ok', true, 'students', v,
    'session', (select to_jsonb(ms) from public.makeup_sessions ms where ms.class_no = p_class),
    'server_now', now());
end $$;

-- 대기·시작: 3차시 응시는 학생마다 자기 시작 시각부터
create or replace function public.student_wait(p_token text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare a public.attempts; cs public.class_sessions; ms public.makeup_sessions; r public.rounds; v_left int;
begin
  a := private.attempt_by_token(p_token);
  if a.id is null then return private.err('SESSION'); end if;
  update public.attempts set last_seen = now() where id = a.id;
  if a.status = 'submitted' then return private.err('ALREADY_SUBMITTED'); end if;
  select * into r from public.rounds where round_no = a.round_no;
  if a.makeup then
    -- 3차시(미응시자): 교사가 시작한 뒤, 학생마다 자기 시작 시각부터 제한 시간
    select x.* into ms from public.makeup_sessions x join public.students s on s.class_no = x.class_no
     where s.student_no = a.student_no;
    if ms.class_no is null or not ms.is_open then return private.err('NOT_OPEN'); end if;
    return jsonb_build_object('ok', true, 'started', ms.started_at is not null, 'individual', true,
      'remaining', case when a.deadline is not null then private.remaining(a)
                        else r.duration_min * 60 + a.extra_seconds end);
  end if;
  select x.* into cs from public.class_sessions x join public.students s on s.class_no = x.class_no
   where x.round_no = a.round_no and s.student_no = a.student_no;
  if cs.round_no is null or not cs.is_open then return private.err('NOT_OPEN'); end if;
  if cs.started_at is not null then
    v_left := greatest(0, ceil(extract(epoch from cs.started_at + make_interval(mins => r.duration_min)
                                                  + make_interval(secs => a.extra_seconds) - now())))::int;
  end if;
  return jsonb_build_object('ok', true, 'started', cs.started_at is not null, 'remaining', v_left);
end $$;

create or replace function public.student_start(p_token text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare a public.attempts; r public.rounds; cs public.class_sessions; ms public.makeup_sessions;
begin
  a := private.attempt_by_token(p_token);
  if a.id is null then return private.err('SESSION'); end if;
  perform private.finalize_if_expired(a.id);
  select * into a from public.attempts where id = a.id;
  if a.status = 'submitted' then return private.err('ALREADY_SUBMITTED'); end if;
  if a.makeup then
    select x.* into ms from public.makeup_sessions x join public.students s on s.class_no = x.class_no
     where s.student_no = a.student_no;
    if ms.class_no is null or not ms.is_open then return private.err('NOT_OPEN'); end if;
    if ms.started_at is null then return private.err('WAITING'); end if;
    if a.started_at is null then
      select * into r from public.rounds where round_no = a.round_no;
      update public.attempts
         set started_at = now(), status = 'in_progress',
             deadline = now() + make_interval(mins => r.duration_min) + make_interval(secs => extra_seconds)
       where id = a.id returning * into a;
      insert into public.events (attempt_id, type, detail) values (a.id, 'start', jsonb_build_object('makeup', true));
    end if;
    update public.attempts set last_seen = now() where id = a.id;
    return jsonb_build_object('ok', true, 'items', private.items_for_student(a),
                              'remaining', private.remaining(a), 'student_no', a.student_no);
  end if;
  select x.* into cs from public.class_sessions x join public.students s on s.class_no = x.class_no
   where x.round_no = a.round_no and s.student_no = a.student_no;
  if cs.round_no is null or not cs.is_open then return private.err('NOT_OPEN'); end if;
  if cs.started_at is null then return private.err('WAITING'); end if;
  if a.started_at is null then
    select * into r from public.rounds where round_no = a.round_no;
    update public.attempts
       set started_at = now(), status = 'in_progress',
           deadline = cs.started_at + make_interval(mins => r.duration_min) + make_interval(secs => extra_seconds)
     where id = a.id returning * into a;
    insert into public.events (attempt_id, type, detail)
    values (a.id, 'start', jsonb_build_object('late_seconds', greatest(0, floor(extract(epoch from now() - cs.started_at)))::int));
    if a.deadline <= now() then
      perform private.finalize(a.id, 'timeout');
      return private.err('ALREADY_SUBMITTED');
    end if;
  end if;
  update public.attempts set last_seen = now() where id = a.id;
  return jsonb_build_object('ok', true, 'items', private.items_for_student(a),
                            'remaining', private.remaining(a), 'student_no', a.student_no);
end $$;

-- 정규 회차를 닫을 때 3차시 응시는 건드리지 않음
create or replace function public.admin_close_session(p_round int, p_class int) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare a record; n int := 0; m int;
begin
  perform private.require_admin();
  for a in select at.id, at.status from public.attempts at join public.students s on s.student_no = at.student_no
            where at.round_no = p_round and s.class_no = p_class and at.status <> 'submitted' and not at.makeup loop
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

-- 3차시 점수는 3차시를 닫을 때 공개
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
           (case when a.makeup then exists (select 1 from public.makeup_sessions ms
                                             where ms.class_no = s.class_no and not ms.is_open and ms.closed_at >= a.submitted_at)
                 else coalesce(cs.score_released, false)
                      and (not cs.is_open or a.submitted_at < cs.opened_at) end) as released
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

revoke execute on function public.student_round_state(text) from public;
revoke execute on function public.student_makeup_enter(text, text, text, text, boolean, int[]) from public;
revoke execute on function public.admin_makeup_open(int) from public, anon;
revoke execute on function public.admin_makeup_start(int) from public, anon;
revoke execute on function public.admin_makeup_close(int) from public, anon;
revoke execute on function public.admin_makeup_monitor(int) from public, anon;
grant execute on function public.student_round_state(text) to anon, authenticated;
grant execute on function public.student_makeup_enter(text, text, text, text, boolean, int[]) to anon, authenticated;
grant execute on function public.admin_makeup_open(int) to authenticated;
grant execute on function public.admin_makeup_start(int) to authenticated;
grant execute on function public.admin_makeup_close(int) to authenticated;
grant execute on function public.admin_makeup_monitor(int) to authenticated;
