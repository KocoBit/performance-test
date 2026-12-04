-- '응시 거부'(020에서 추가)가 결시 사유 저장 함수의 허용 목록에 빠져 있어 화면에서 고르면 저장 실패하던 문제.
do $$
declare f text; d text; n text;
begin
  foreach f in array array['public.admin_set_absent_category(int, text, text)', 'public.admin_set_absent(int, text, boolean, text, text)'] loop
    d := pg_get_functiondef(f::regprocedure);
    n := replace(d, '''미인정결'', ''기타결'', ''미분류'')', '''미인정결'', ''기타결'', ''응시 거부'', ''미분류'')');
    if n = d then raise exception '% 허용 목록을 찾지 못함', f; end if;
    execute n;
  end loop;
end $$;
