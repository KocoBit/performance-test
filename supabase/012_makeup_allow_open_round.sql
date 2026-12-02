-- 3차시: 같은 반의 정규 회차가 아직 열려 있어도 미응시 처리된 회차는 응시할 수 있게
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
     and not exists (select 1 from public.attempts x where x.round_no = ab.round_no and x.student_no = s.student_no and x.status = 'submitted');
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
