-- 용어 정리: '기본점수' → '미참여 점수'(평가계획서 채점기준의 미참여 점수 합계 60점). 계산은 그대로.
do $$
declare d text; n text;
begin
  d := pg_get_functiondef('private.recog(int, text)'::regprocedure);
  n := replace(d, ' → 기본점수 ', ' → 미참여 점수 ');
  if n = d then raise exception 'recog 문구를 찾지 못함'; end if;
  execute n;
end $$;
