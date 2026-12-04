-- 추가 응시 점수: 원점수의 90%, 소수 셋째 자리에서 반올림해 둘째 자리까지(교과협의록).
-- 짝수 맞춤은 없앰. 기본점 보장(기본점 미만이면 기본점)은 그대로 둠.
drop function private.makeup_score(int, int);
create function private.makeup_score(p_score int, p_base int) returns numeric
language sql immutable set search_path = '' as $$
  select trim_scale(greatest(p_base::numeric, round(p_score::numeric * 0.9, 2)));
$$;

-- admin_set_absent 의 전후 점수 변수를 numeric 으로(73.8 같은 값이 잘리지 않게)
do $$
declare d text;
begin
  d := pg_get_functiondef('public.admin_set_absent(int, text, boolean, text, text)'::regprocedure);
  if position('v_before int; v_after int;' in d) = 0 then raise exception 'admin_set_absent 선언을 찾지 못함'; end if;
  execute replace(d, 'v_before int; v_after int;', 'v_before numeric; v_after numeric;');
end $$;
