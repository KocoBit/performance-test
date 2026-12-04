-- 인정점(끝까지 미응시)에도 기본점수 보장: 기준점 × 비율(사유별·교사 지정)이 기본점수(60) 미만이면 기본점수.
-- 미인정결(학년 최하점 − 1)은 규정 제15조대로 보장하지 않음(최하점이 60이면 59). 응시 거부는 원래 60.
do $$
declare d text; n text;
begin
  d := pg_get_functiondef('private.recog(int, text)'::regprocedure);
  n := d;
  n := replace(n, 'v_point := case when v_base is null then null else round(v_base * v_over / 100, 2) end;',
                  'v_point := case when v_base is null then null else greatest(v_bs::numeric, round(v_base * v_over / 100, 2)) end;');
  n := replace(n, '''%(교사 지정) = '' || trim_scale(v_point);',
                  '''%(교사 지정) = '' || trim_scale(round(v_base * v_over / 100, 2)) || case when round(v_base * v_over / 100, 2) < v_bs then '' → 기본점수 '' || v_bs else '''' end;');
  n := replace(n, 'v_point := case when v_base is null then null else round(v_base * v_ratio / 100, 2) end;',
                  'v_point := case when v_base is null then null else greatest(v_bs::numeric, round(v_base * v_ratio / 100, 2)) end;');
  n := replace(n, ''') = '' || trim_scale(v_point);',
                  ''') = '' || trim_scale(round(v_base * v_ratio / 100, 2)) || case when round(v_base * v_ratio / 100, 2) < v_bs then '' → 기본점수 '' || v_bs else '''' end;');
  if n = d or (length(n) - length(replace(n, 'greatest(v_bs::numeric', ''))) / length('greatest(v_bs::numeric') <> 2
     or (length(n) - length(replace(n, ' → 기본점수 ', ''))) / length(' → 기본점수 ') <> 2 then
    raise exception 'recog 패치 위치를 찾지 못함';
  end if;
  execute n;
end $$;
