-- 마감 보호 트리거가 private.round_locked 를 부르는데, 교사(authenticated)는 private 스키마 권한이 없어
-- 표를 직접 지우거나 바꾸면 "permission denied for schema private"로 실패했음
-- (예: 학적을 전출·자퇴로 바꿀 때 미응시 기록 정리). 검사만 하는 함수라 정의자 권한으로 실행해도 안전.
alter function private.guard_absences() security definer;
alter function private.guard_attempts() security definer;
alter function private.guard_sessions() security definer;
