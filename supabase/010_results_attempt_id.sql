-- 결과 표에서 바로 '상세'를 열 수 있게 응시 번호를 함께 돌려줌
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
      'attempt_id', at.id,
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
