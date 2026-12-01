-- 수업 운영 감독 표에서도 미응시 처리 여부를 보이고 바로 바꿀 수 있게 함
create or replace function public.admin_monitor(p_round int, p_class int) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare v jsonb; a record;
begin
  perform private.require_admin();
  for a in select at.id from public.attempts at join public.students s on s.student_no = at.student_no
            where at.round_no = p_round and s.class_no = p_class and at.status = 'in_progress' loop
    perform private.finalize_if_expired(a.id);
  end loop;
  select coalesce(jsonb_agg(row order by row ->> 'student_no'), '[]') into v from (
    select jsonb_build_object(
      'student_no', s.student_no, 'excluded', s.excluded, 'enrollment', s.enrollment,
      'absent', ab.student_no is not null, 'absent_reason', ab.reason, 'absent_auto', coalesce(ab.auto, false),
      'locked', s.locked_until is not null and s.locked_until > now(),
      'status', coalesce(at.status, 'none'),
      'ready', at.ready_at is not null,
      'attempt_id', at.id,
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
      'correct', at.correct_count, 'score', at.score, 'submit_reason', at.submit_reason
    ) as row
    from public.students s
    left join public.attempts at on at.student_no = s.student_no and at.round_no = p_round
    left join public.absences ab on ab.student_no = s.student_no and ab.round_no = p_round
    where s.class_no = p_class
  ) x;
  return jsonb_build_object('ok', true, 'students', v,
    'session', (select to_jsonb(cs) from public.class_sessions cs where cs.round_no = p_round and cs.class_no = p_class),
    'server_now', now());
end $$;
