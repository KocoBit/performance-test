(() => {
  'use strict';
  const sb = window.supabase.createClient(PT_CONFIG.url, PT_CONFIG.anonKey);
  const $ = (id) => document.getElementById(id);
  const MARKS = ['①', '②', '③', '④', '⑤'];
  // 점수 표시: 정수는 그대로(86), 소수가 있으면 둘째 자리까지(82.80). 계산값은 바꾸지 않음
  function fmtNum(v) {
    if (v === null || v === undefined || v === '' || isNaN(Number(v))) return '-';
    const n = Math.round(Number(v) * 100) / 100;
    return Number.isInteger(n) ? String(n) : n.toFixed(2);
  }
  // 서버가 만든 산출 근거 문구 안의 소수(82.8)도 둘째 자리(82.80)로
  const fixDec = (t) => (t == null ? t : String(t).replace(/(\d+\.\d)(?!\d)/g, '$10'));
  // 엑셀: 소수가 있는 숫자 칸은 0.00 형식
  function xlsxDec(ws) {
    Object.keys(ws).forEach((k) => { const c = ws[k]; if (k[0] !== '!' && c && c.t === 'n' && !Number.isInteger(c.v)) c.z = '0.00'; });
    return ws;
  }
  const CLASSES_FALLBACK = 8;

  const state = { view: 'run', round: 1, cls: null, rounds: [], classCount: CLASSES_FALLBACK, monitorTimer: null, results: null, stats: null, myClasses: [], lastPin: null };

  // ---------- 공통 ----------
  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (k === 'html') e.innerHTML = v;
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) e.append(c.nodeType ? c : String(c));
    return e;
  }
  function toast(msg) {
    const t = el('div', { class: 'toast' }, msg);
    document.body.appendChild(t); setTimeout(() => t.remove(), 3200);
  }
  const ERR = {
    NOT_ADMIN: '관리자 권한이 없습니다.', HAS_ATTEMPTS: '이미 응시 기록이 있는 회차는 문항을 바꿀 수 없습니다. 먼저 결과 화면에서 응시 기록을 삭제하세요.',
    ROUND_FINALIZED: '점수가 확정된 회차라 바꿀 수 없습니다. 바꾸려면 결과 화면에서 확정을 해제하세요.',
    FINAL_BLOCKED: '확정할 수 없는 상태입니다. 점검 목록의 빨간 항목을 먼저 해결하세요.', ALREADY_FINALIZED: '이미 확정된 회차입니다.',
    REASON_REQUIRED: '사유를 적어 주세요.', NOT_STARTABLE: '이미 시작했거나 열려 있지 않은 회차입니다.', ALREADY_SUBMITTED: '직접 제출한 학생은 시간을 되돌릴 수 없습니다. 재응시를 허용하세요.',
  };
  async function rpc(name, args) {
    const { data, error } = await sb.rpc(name, args || {});
    if (error) {
      const code = Object.keys(ERR).find((k) => (error.message || '').includes(k));
      toast(code ? ERR[code] : '처리하지 못했습니다: ' + error.message);
      return null;
    }
    return data;
  }
  function fmtTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    return d.toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }
  const mmss = (s) => (s === null || s === undefined ? '' : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`);
  function modal(title, bodyNodes, buttons) {
    const body = $('modal-body'); body.innerHTML = ''; body.style.maxWidth = '';
    body.append(el('h2', {}, title), ...[].concat(bodyNodes));
    const row = el('div', { class: 'row', style: 'margin-top:20px;justify-content:flex-end' });
    (buttons || [{ text: '닫기' }]).forEach((b) => row.append(el('button', {
      class: 'btn ' + (b.cls || ''), type: 'button',
      onclick: async () => { if (b.onClick) { const keep = await b.onClick(); if (keep === false) return; } $('modal').classList.add('hidden'); },
    }, b.text)));
    body.append(row);
    $('modal').classList.remove('hidden');
  }
  function confirmBox(title, text, okText, danger) {
    return new Promise((res) => modal(title, [el('p', {}, text)], [
      { text: '취소', onClick: () => res(false) },
      { text: okText, cls: danger ? 'danger solid' : 'primary', onClick: () => res(true) },
    ]));
  }
  function selRow(container, values, current, label, onPick, extra) {
    container.innerHTML = '';
    values.forEach((v) => {
      const b = el('button', { type: 'button', class: v === current ? 'on' : '' }, label(v), extra ? extra(v) : null);
      b.addEventListener('click', () => onPick(v));
      container.appendChild(b);
    });
  }

  // ---------- 로그인 ----------
  let authMode = 'login';
  document.querySelectorAll('[data-auth]').forEach((b) => b.addEventListener('click', () => {
    authMode = b.dataset.auth;
    document.querySelectorAll('[data-auth]').forEach((x) => x.classList.toggle('on', x === b));
    $('btn-login').textContent = authMode === 'login' ? '로그인' : '계정 만들기';
    $('signup-note').classList.toggle('hidden', authMode !== 'signup');
  }));
  function loginMsg(text, kind) { const m = $('login-msg'); m.textContent = text; m.className = 'notice ' + (kind || 'bad'); m.classList.toggle('hidden', !text); }
  $('f-login').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const email = $('l-email').value.trim(), password = $('l-pw').value;
    loginMsg('');
    if (authMode === 'signup') {
      const { error } = await sb.auth.signUp({ email, password, options: { emailRedirectTo: location.href.split('#')[0] } });
      if (error) loginMsg('계정을 만들지 못했습니다: ' + error.message);
      else loginMsg('확인 메일을 보냈습니다. 메일의 링크를 누른 뒤 여기서 로그인하세요.', 'good');
      return;
    }
    const { error } = await sb.auth.signInWithPassword({ email, password });
    if (error) loginMsg(error.message.includes('confirm') ? '이메일 확인이 아직 안 됐습니다. 메일의 링크를 눌러 주세요.' : '이메일 또는 비밀번호가 맞지 않습니다.');
    else boot();
  });
  $('btn-logout').addEventListener('click', async () => { await sb.auth.signOut(); location.reload(); });

  const setTopbarH = () => { const tb = document.querySelector('.topbar'); if (tb) document.documentElement.style.setProperty('--topbar-h', tb.offsetHeight + 'px'); };
  window.addEventListener('resize', setTopbarH);
  async function boot() {
    const { data } = await sb.auth.getSession();
    if (!data.session) { $('scr-login').classList.remove('hidden'); $('app').classList.add('hidden'); return; }
    const me = await rpc('claim_admin');
    if (!me || me.status !== 'approved') {
      $('scr-login').classList.remove('hidden');
      loginMsg(me && me.status === 'pending'
        ? '승인 대기 중입니다. 함께 쓰는 선생님께 \'설정 → 교사\'에서 승인해 달라고 요청하세요.'
        : '이 계정으로는 들어올 수 없습니다.', 'warn');
      await sb.auth.signOut();
      return;
    }
    state.myClasses = me.classes || [];
    if (state.cls === null) state.cls = state.myClasses[0] || 1;
    $('who').textContent = data.session.user.email;
    $('scr-login').classList.add('hidden'); $('app').classList.remove('hidden');
    await loadBasics();
    setTopbarH();
    switchView(state.view);
  }

  async function loadBasics() {
    const { data: rounds } = await sb.from('rounds').select('*').order('round_no');
    state.rounds = rounds || [];
    const { data: maxc } = await sb.from('students').select('class_no').order('class_no', { ascending: false }).limit(1);
    state.classCount = (maxc && maxc[0] && maxc[0].class_no) || CLASSES_FALLBACK;
    const { data: fin } = await sb.from('class_finals').select('*');
    state.finals = Object.fromEntries((fin || []).map((f) => [`${f.round_no}-${f.class_no}`, f]));
  }
  // 반별 확정: (회차, 반)
  const finOf = (r, c) => (state.finals || {})[`${r}-${c}`];
  const isLocked = (r, c) => !!finOf(r, c);
  const lockedCount = (r) => classList().filter((c) => isLocked(r, c)).length;
  const errMsg = (error) => { const code = Object.keys(ERR).find((k) => ((error && error.message) || '').includes(k)); return code ? ERR[code] : '저장하지 못했습니다.'; };
  // 대상 아님이 되면 미응시 기록 정리(점수가 확정된 회차는 그대로 둠)
  async function clearAbsences(sno, cls) {
    const open = state.rounds.map((r) => r.round_no).filter((r) => !isLocked(r, cls));
    if (!open.length) return;
    await sb.from('absences').delete().eq('student_no', sno).in('round_no', open);
  }
  const roundTitle = (n) => (state.rounds.find((r) => r.round_no === n) || {}).title || `${n}회`;
  const classList = () => Array.from({ length: state.classCount }, (_, i) => i + 1);

  // ---------- 메뉴 ----------
  document.querySelectorAll('#nav button').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));
  function switchView(v) {
    state.view = v;
    document.querySelectorAll('#nav button').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
    ['run', 'results', 'bank', 'students', 'settings'].forEach((x) => $('view-' + x).classList.toggle('hidden', x !== v));
    clearInterval(state.monitorTimer);
    if (v === 'run') initRun();
    if (v === 'results') openResults();
    if (v === 'bank') initBank();
    if (v === 'students') initStudents();
    if (v === 'settings') initSettings();
  }

  // ---------- 수업 운영 ----------
  let openSessions = [], openMakeups = [];
  async function initRun() {
    const [{ data }, { data: mk }] = await Promise.all([
      sb.from('class_sessions').select('round_no,class_no,is_open'),
      sb.from('makeup_sessions').select('class_no,is_open'),
    ]);
    openSessions = (data || []).filter((s) => s.is_open);
    openMakeups = (mk || []).filter((s) => s.is_open).map((s) => s.class_no);
    const isOpen = (r, c) => (state.runMk ? openMakeups.includes(c) : openSessions.some((s) => s.round_no === r && s.class_no === c));
    selRow($('run-round'), [...state.rounds.map((r) => r.round_no), 'mk'], state.runMk ? 'mk' : state.round, (n) => (n === 'mk' ? '추가 응시' : `${n}회`),
      (n) => { if (n === 'mk') state.runMk = true; else { state.runMk = false; state.round = n; } initRun(); });
    const ordered = [...state.myClasses.filter((c) => c <= state.classCount).sort((a, b) => a - b), ...classList().filter((c) => !state.myClasses.includes(c))];
    const joint = state.runMk && state.mkJoint;
    selRow($('run-class'), state.runMk ? [...ordered, 'all'] : ordered, joint ? 'all' : state.cls,
      (c) => (c === 'all' ? '합동 (여러 반 한 교실)' : state.myClasses.includes(c) ? `${c}반 ★` : `${c}반`),
      (c) => { if (c === 'all') state.mkJoint = true; else { state.mkJoint = false; state.cls = c; } initRun(); },
      (c) => (c !== 'all' && isOpen(state.round, c) ? el('span', { class: 'dot', title: '열림' }) : null));
    const { data: cfg } = await sb.from('settings').select('use_lockdown').eq('id', 1).single();
    const useLock = !!(cfg && cfg.use_lockdown);
    $('lock-card').classList.toggle('hidden', !useLock);
    $('run-grid').style.gridTemplateColumns = useLock ? '' : '1fr';
    const base = location.origin + location.pathname.replace(/admin\.html$/, '');
    const lockUrl = 'ms-edu-secureassessment:' + base + 'index.html!enforceLockdown';
    $('lock-url').textContent = lockUrl;
    $('plain-url').textContent = base;
    $('btn-copy-lock').onclick = () => navigator.clipboard.writeText(lockUrl).then(() => toast('복사했습니다.'));
    try {
      const qr = qrcode(0, 'M'); qr.addData(lockUrl); qr.make();
      $('qr').innerHTML = qr.createSvgTag({ scalable: true, margin: 2 });
    } catch (e) { $('qr').textContent = ''; }
    await refreshMonitor();
    state.monitorTimer = setInterval(() => { if (!document.hidden && !state.pauseMonitor) refreshMonitor(); }, 3000);
  }
  $('run-hide-none').addEventListener('change', () => refreshMonitor());

  function renderSessionCard(sess, rows) {
    const card = $('session-card'); card.innerHTML = '';
    const title = el('h3', {}, `${roundTitle(state.round)} · ${state.cls}반`);
    state.lastPin = sess && sess.is_open ? sess.pin : null;
    if (sess && sess.is_open) {
      const r = state.rounds.find((x) => x.round_no === state.round) || { duration_min: 20 };
      const list = (rows || []).filter((x) => !x.excluded);
      const entered = list.filter((x) => x.status !== 'none');
      const ready = list.filter((x) => x.status === 'ready' && x.ready);
      const waitingFor = list.filter((x) => x.status === 'none');
      title.style.margin = '0';
      card.append(el('div', { class: 'row' }, title, el('span', { class: 'badge good' }, '열림 · 이 반 학생만 입장 가능'),
        el('div', { class: 'spacer' }), el('span', { class: 'small muted' }, `연 시각 ${fmtTime(sess.opened_at)}`)));
      const pinBlock = el('div', { class: 'sess-pin' }, el('div', { class: 'muted small' }, '입장 암호 (칠판에 적어 주세요)'), el('div', { class: 'pin-box' }, sess.pin));
      if (!sess.started_at) {
        card.append(
          el('div', { class: 'sess-grid' }, pinBlock,
            el('div', { class: 'kpis', style: 'grid-template-columns:repeat(3,1fr)' },
              el('div', { class: 'kpi' }, el('div', { class: 'v' }, `${entered.length}/${list.length}`), el('div', { class: 'k' }, '입장')),
              el('div', { class: 'kpi' }, el('div', { class: 'v' }, ready.length), el('div', { class: 'k' }, '준비 완료(대기 중)')),
              el('div', { class: 'kpi' }, el('div', { class: 'v' }, waitingFor.length), el('div', { class: 'k' }, '미입장')))),
          waitingFor.length ? el('div', { class: 'small' }, '미입장: ', waitingFor.map((x) => x.student_no).join(', ')) : el('div', { class: 'notice good' }, '응시 대상 전원이 입장했습니다.'),
          el('button', { class: 'btn primary lg block', type: 'button', onclick: () => startExam(waitingFor) }, `시험 시작 (${r.duration_min}분)`),
          el('p', { class: 'small muted', style: 'margin:0' }, '누르면 입장한 학생 화면에 동시에 문제가 나타나고 반 전체 시간이 함께 흐릅니다. 늦게 들어온 학생은 남은 시간만 받습니다.'));
      } else {
        const st = new Date(sess.started_at), end = new Date(st.getTime() + r.duration_min * 60000);
        const hm = (d) => d.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
        state.endAt = end.getTime();
        card.append(
          el('div', { class: 'sess-grid' }, pinBlock,
            el('div', { class: 'sess-pin' }, el('div', { class: 'muted small' }, '반 전체 남은 시간'),
              el('div', { class: 'pin-box', id: 'class-countdown', style: 'letter-spacing:.06em' }, '--:--'))),
          el('div', { class: 'notice good', id: 'class-countdown-note' }, `시험 진행 중 · ${hm(st)} 시작 → ${hm(end)} 종료 · 시간 복구를 받은 학생은 감독 표의 '남은 시간'을 보세요.`));
        tickCountdown();
      }
      card.append(
        el('div', { class: 'row' },
          el('span', { class: 'small muted' }, '닫으면 푸는 중인 답안이 자동 제출되고, 이 반 학생에게 점수가 공개됩니다. 응시하지 않은 학생은 미응시로 자동 처리됩니다.'),
          el('div', { class: 'spacer' }),
          el('button', { class: 'btn danger solid', type: 'button', onclick: closeSession }, '회차 닫기 (수업 끝)')));
    } else if (isLocked(state.round, state.cls)) {
      title.style.margin = '0';
      const f = finOf(state.round, state.cls);
      card.append(el('div', { class: 'row' }, title, el('span', { class: 'badge good' }, `점수 확정 · ${fmtTime(f.finalized_at)}`)),
        el('div', { class: 'notice' }, `${state.cls}반 ${state.round}회는 점수가 확정되어 회차를 열거나 재응시·시간 조정·미응시 처리를 할 수 없습니다. 바꿔야 하면 결과 화면에서 확정을 해제하세요.`));
    } else if (sess && sess.closed_at) {
      title.style.margin = '0';
      card.append(el('div', { class: 'row' }, title, el('span', { class: 'badge' }, `끝남 · ${fmtTime(sess.closed_at)} 닫음`)),
        el('div', { class: 'notice' }, `${state.cls}반 ${state.round}회는 끝났습니다. 학생 화면에서도 이 회차는 고를 수 없습니다. 빠진 학생은 위의 '추가 응시'에서 응시합니다.`),
        el('div', { class: 'row' }, el('span', { class: 'small muted' }, '기기 고장 등으로 이 반 전체가 다시 봐야 할 때만 씁니다. 이미 제출한 학생은 다시 열어도 들어올 수 없습니다.'),
          el('div', { class: 'spacer' }),
          el('button', { class: 'btn sm', type: 'button', onclick: async () => {
            if (await confirmBox('다시 열기(비상)', `${state.cls}반 ${state.round}회를 다시 엽니다. 미응시자 시험은 '추가 응시'로 하세요. 정말 다시 열까요?`, '다시 열기', true)) openSession();
          } }, '다시 열기(비상)')));
    } else {
      card.append(title,
        el('div', { class: 'badge' }, '아직 열지 않음'),
        el('p', { class: 'small muted' }, '수업을 시작할 때 엽니다. 학생이 입장해 준비를 마치면 \'시험 시작\'으로 다 같이 시작합니다.'),
        el('button', { class: 'btn good lg block', type: 'button', onclick: openSession }, '회차 열기 (수업 시작)'));
    }
  }
  // ---------- 추가 응시 ----------
  async function refreshMakeup() {
    $('run-hide-none').parentElement.classList.add('hidden');
    const joint = !!state.mkJoint;
    $('run-head').innerHTML = `<tr>${joint ? '<th>반</th>' : ''}<th>학번</th><th>회차</th><th>상태</th><th>진행</th><th>감독 기록</th><th></th></tr>`;
    let rows, sessOpen;
    if (joint) {
      const cls = classList();
      const res = await Promise.all(cls.map((c) => rpc('admin_makeup_monitor', { p_class: c })));
      if (res.some((x) => !x)) return;
      const sess = {};
      rows = [];
      res.forEach((x, i) => { sess[cls[i]] = x.session; (x.students || []).forEach((s) => rows.push(Object.assign({ class_no: cls[i] }, s))); });
      state.endAt = null;
      renderJointCard(sess, rows);
      sessOpen = Object.values(sess).some((s) => s && s.is_open);
      // 이탈 중인 학생을 맨 위로, 그다음 학번 순
      const away = (s) => (s.rounds || []).some((x) => x.status === 'in_progress' && x.away);
      rows.sort((a, b) => (away(b) - away(a)) || a.student_no.localeCompare(b.student_no));
    } else {
      const r = await rpc('admin_makeup_monitor', { p_class: state.cls });
      if (!r) return;
      state.endAt = null;
      rows = (r.students || []).map((s) => Object.assign({ class_no: state.cls }, s));
      renderMakeupCard(r.session, rows);
      sessOpen = r.session && r.session.is_open;
    }
    const all = rows.flatMap((s) => (s.rounds || []).map((x) => Object.assign({ student_no: s.student_no, locked: s.locked, class_no: s.class_no }, x)));
    const todo = all.filter((x) => !(x.status === 'submitted' && !x.makeup));   // 정규로 이미 낸 회차는 제외
    const k = (label, v) => el('div', { class: 'kpi' }, el('div', { class: 'v' }, v), el('div', { class: 'k' }, label));
    $('run-kpis').innerHTML = '';
    $('run-kpis').append(k('대상 학생', new Set(todo.map((x) => x.student_no)).size), k('대상 회차(1회 / 2회)', `${todo.filter((x) => x.round_no === 1).length} / ${todo.filter((x) => x.round_no === 2).length}`),
      k('응시 중', todo.filter((x) => x.status === 'in_progress').length), k('제출', todo.filter((x) => x.status === 'submitted').length),
      k('지금 이탈 중', todo.filter((x) => x.status === 'in_progress' && x.away).length), k(sessOpen ? '아직 시작 안 함' : '응시 안 함', todo.filter((x) => x.status === 'none' || x.status === 'ready').length));
    $('run-updated').textContent = `· ${new Date().toLocaleTimeString('ko-KR')} 갱신`;
    const body = $('run-body'); body.innerHTML = '';
    if (!todo.length) body.append(el('tr', {}, el('td', { colspan: joint ? 7 : 6, class: 'muted', style: 'text-align:center;padding:28px' }, joint ? '미응시 처리된 학생이 없습니다.' : '이 반에는 미응시 처리된 학생이 없습니다.')));
    todo.forEach((x, i) => {
      let [label, cls] = STATUS[x.status] || [x.status, ''];
      if (x.status === 'none') label = '시작 전';
      if (x.status === 'ready') label = x.ready ? '준비 완료' : '입장';
      if (x.status === 'in_progress' && x.away) { label = '이탈 중'; cls = 'bad'; }
      if (x.status === 'submitted' && x.submit_reason && x.submit_reason !== 'manual') label += x.submit_reason === 'timeout' ? '(시간 끝)' : '(마감)';
      const flags = [];
      if (x.leaves) flags.push(badge('bad', `이탈 ${x.leaves}회`, '시험 화면을 벗어난 횟수(전체 화면 해제 포함)'));
      if (x.blocked) flags.push(badge('bad', `차단 ${x.blocked}`, '복사·붙여넣기·우클릭·인쇄·단축키 시도'));
      if (x.device_conflicts) flags.push(badge('bad', `다른 기기 ${x.device_conflicts}`, '다른 기기로 접속을 시도함'));
      if (x.status === 'in_progress' && !x.online) flags.push(badge('warn', '접속 끊김', '25초 넘게 신호가 없음(와이파이·절전 확인)'));
      if (x.extra_seconds) flags.push(badge('primary', `시간 +${Math.round(x.extra_seconds / 60)}분`, '시간 복구·연장 적용됨'));
      const first = i === 0 || todo[i - 1].student_no !== x.student_no;
      body.append(el('tr', { class: x.status === 'in_progress' && x.away ? 'alert' : '' },
        joint ? el('td', {}, first ? `${x.class_no}반` : '') : null,
        el('td', { class: 'sno' }, first ? x.student_no : '', first && x.locked ? el('span', { class: 'badge warn', style: 'margin-left:6px' }, '잠김') : null),
        el('td', {}, badge('', `${x.round_no}회`, x.absent_reason || null), x.final_retake ? el('span', { class: 'tag t-rc' }, '3차') : (x.makeup && x.status !== 'none' ? el('span', { class: 'tag t-mk' }, '2차') : null)),
        el('td', {}, el('span', { class: 'badge ' + cls }, label)),
        el('td', {}, x.total ? [el('div', { style: 'font-weight:700;font-variant-numeric:tabular-nums' }, `${x.answered}/${x.total} 문항`),
          x.status === 'in_progress' ? el('div', { class: 'sub' }, `남은 시간 ${mmss(x.remaining)}`) : (x.status === 'submitted' && x.score != null ? el('div', { class: 'sub' }, `원점수 ${x.score}`) : null)] : ''),
        el('td', {}, flags.length ? el('div', { class: 'flags' }, flags) : (x.attempt_id && x.status !== 'none' ? el('span', { class: 'sub' }, '기록 없음') : '')),
        el('td', {}, (() => {
          const box = actionButtons(x);
          if (x.status === 'submitted' && !isLocked(x.round_no, x.class_no)) {
            box.prepend(el('button', { class: 'btn sm', type: 'button', title: '지각 등으로 정규 시간에 응시할 학생이었다면 원점수로 인정', onclick: () => setAbsent(Object.assign({ absent: true }, x), false, refreshMonitor, x.round_no) }, '미응시 해제'));
          }
          return box;
        })())));
    });
  }
  function renderMakeupCard(sess, rows) {
    const card = $('session-card'); card.innerHTML = '';
    const title = el('h3', { style: 'margin:0' }, `추가 응시 · ${state.cls}반`);
    const stage = (f) => (f ? '3차 응시(최종 추가 응시)' : '2차 응시(추가 응시)');
    state.lastPin = sess && sess.is_open ? sess.pin : null;
    const todoStudents = (rows || []).filter((s) => (s.rounds || []).some((x) => x.status !== 'submitted' || x.makeup));
    if (sess && sess.is_open) {
      card.append(el('div', { class: 'row' }, title, el('span', { class: 'badge ' + (sess.final ? 'warn' : 'good') }, `${stage(sess.final)} 열림`),
        el('span', { class: 'small muted' }, sess.final ? '점수: 인정결 원점수 × 90%, 그 외 결시 사유 × 80% (미참여 점수 60점 보장)' : '점수: 원점수 × 90% (미참여 점수 60점 보장)'),
        el('div', { class: 'spacer' }), el('span', { class: 'small muted' }, `연 시각 ${fmtTime(sess.opened_at)}`)));
      const pinBlock = el('div', { class: 'sess-pin' }, el('div', { class: 'muted small' }, '입장 암호 (칠판에 적어 주세요)'), el('div', { class: 'pin-box' }, sess.pin));
      const guide = el('div', { class: 'small', style: 'line-height:1.7' },
        el('div', {}, '학생은 회차에서 ', el('strong', {}, '추가 응시'), '를 고르고 입장합니다.'),
        el('div', {}, '미응시 처리된 회차만 고를 수 있고, ', el('strong', {}, '학생마다 시작한 때부터 20분'), '입니다.'),
        el('div', {}, '두 회차를 고른 학생은 1회를 내면 ', el('strong', {}, '2회가 자동으로 이어서'), ' 시작합니다(각 20분).'));
      if (!sess.started_at) {
        card.append(el('div', { class: 'sess-grid' }, pinBlock, guide),
          el('button', { class: 'btn primary lg block', type: 'button', onclick: async () => {
            if (!(await confirmBox('추가 응시 시작', '입장한 학생부터 문제가 나타납니다. 시간은 학생마다 시작한 때부터 흐르므로, 늦게 온 학생도 온전히 20분을 받습니다. 시작할까요?', '시작'))) return;
            const r = await rpc('admin_makeup_start', { p_class: state.cls });
            if (r && r.ok) { toast('추가 응시를 시작했습니다.'); refreshMonitor(); }
          } }, '시험 시작 (학생마다 20분)'));
      } else {
        card.append(el('div', { class: 'sess-grid' }, pinBlock, guide),
          el('div', { class: 'notice good' }, `진행 중 · ${new Date(sess.started_at).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })} 시작 · 학생별 남은 시간은 아래 감독 표에서 보세요.`));
      }
      card.append(el('div', { class: 'row' },
        el('span', { class: 'small muted' }, '닫으면 푸는 중인 회차는 지금까지 고른 답으로 제출되고, 시작하지 않은 회차는 미응시로 남습니다. 추가 응시 점수는 닫을 때 공개됩니다.'),
        el('div', { class: 'spacer' }),
        el('button', { class: 'btn danger solid', type: 'button', onclick: async () => {
          if (!(await confirmBox('추가 응시를 닫을까요?', `${state.cls}반 추가 응시를 닫습니다. 푸는 중인 학생은 지금까지 고른 답으로 제출되고, 추가 응시 점수가 공개됩니다.`, '닫기', true))) return;
          const r = await rpc('admin_makeup_close', { p_class: state.cls });
          if (r && r.ok) { toast(`닫았습니다. 자동 제출 ${r.auto_submitted}건`); initRun(); }
        } }, '추가 응시 닫기 (수업 끝)')));
    } else {
      card.append(el('div', { class: 'row' }, title, el('span', { class: 'badge' }, sess && sess.closed_at ? `닫힘 · ${fmtTime(sess.closed_at)}` : '아직 열지 않음')),
        el('p', { class: 'small muted', style: 'margin:0' }, `미응시 처리된 학생이 한 시간에 응시합니다. 입장 암호는 하나이고, 학생은 자기가 빠진 수행평가만 고를 수 있습니다. 지금 대상: ${todoStudents.length}명.`),
        el('div', { class: 'row', style: 'gap:10px' },
          ...[false, true].map((fin) => el('button', { class: 'btn lg ' + (fin ? 'primary' : 'good'), type: 'button', style: 'flex:1', disabled: todoStudents.length ? null : true, onclick: async () => {
            if (fin && !(await confirmBox('3차 응시(최종 추가 응시) 열기', '이번에 응시한 점수는 결시 사유가 인정결이면 원점수 × 90%, 그 외(병결·생리결·기타결·미인정결)는 원점수 × 80%로 계산됩니다(미참여 점수 60점 보장). 결시 사유를 꼭 확인하세요. 열까요?', '열기'))) return;
            const r = await rpc('admin_makeup_open', { p_class: state.cls, p_final: fin });
            if (r && r.ok) { toast(`${stage(fin)} 입장 암호 ${r.pin}`); initRun(); }
          } }, el('div', {}, `${stage(fin)} 열기`), el('div', { class: 'small', style: 'font-weight:400;opacity:.85' }, fin ? '인정결 × 90% · 그 외 × 80%' : '원점수 × 90%')))),
        ...(todoStudents.length ? [] : [el('div', { class: 'small muted' }, '대상 학생이 없습니다.')]));
    }
  }

  // 합동 추가 응시: 여러 반을 한 교실에서 입장 암호 하나로. 반별 세션에 같은 암호를 넣고, 시작·닫기는 반마다 차례로 실행
  function renderJointCard(sess, rows) {
    const card = $('session-card'); card.innerHTML = '';
    const stage = (f) => (f ? '3차 응시(최종 추가 응시)' : '2차 응시(추가 응시)');
    const cls = classList();
    const need = (c) => rows.filter((s) => s.class_no === c && (s.rounds || []).some((x) => x.status !== 'submitted' || x.makeup)).length;
    const openCls = cls.filter((c) => sess[c] && sess[c].is_open);
    const title = el('h3', { style: 'margin:0' }, '합동 추가 응시 · 여러 반 한 교실');
    if (!openCls.length) {
      state.lastPin = null;
      if (!state.jointSel) state.jointSel = new Set(cls.filter((c) => need(c) > 0));
      const chips = cls.map((c) => {
        const n = need(c);
        const cb = el('input', { type: 'checkbox' });
        cb.checked = state.jointSel.has(c) && n > 0;
        cb.disabled = !n;
        cb.addEventListener('change', () => { if (cb.checked) state.jointSel.add(c); else state.jointSel.delete(c); });
        return el('label', { class: 'btn sm', style: 'gap:6px;' + (n ? '' : 'opacity:.5') }, cb, `${c}반 · 대상 ${n}명`);
      });
      card.append(el('div', { class: 'row' }, title, el('span', { class: 'badge' }, '아직 열지 않음')),
        el('p', { class: 'small muted', style: 'margin:0' }, '고른 반을 입장 암호 하나로 한꺼번에 엽니다. 학생은 자기 학번·코드와 이 암호로 입장하고, 점수·결시 사유·확정은 지금처럼 반별로 처리됩니다.'),
        el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' }, ...chips),
        el('div', { class: 'row', style: 'gap:10px' },
          ...[false, true].map((fin) => el('button', { class: 'btn lg ' + (fin ? 'primary' : 'good'), type: 'button', style: 'flex:1', onclick: async () => {
            const pick = cls.filter((c) => state.jointSel.has(c) && need(c) > 0);
            if (!pick.length) { toast('열 반을 고르세요.'); return; }
            const msg = `${pick.join(', ')}반(대상 ${pick.reduce((a, c) => a + need(c), 0)}명)을 입장 암호 하나로 엽니다.` +
              (fin ? ' 이번 점수는 결시 사유가 인정결이면 원점수 × 90%, 그 외는 원점수 × 80%입니다(미참여 점수 60점 보장). 결시 사유를 꼭 확인하세요.' : ' 점수는 원점수 × 90%입니다(미참여 점수 60점 보장).') + ' 열까요?';
            if (!(await confirmBox(`합동 ${stage(fin)} 열기`, msg, '열기'))) return;
            const r = await rpc('admin_makeup_open_many', { p_classes: pick, p_final: fin });
            if (r && r.ok) { toast(`입장 암호 ${r.pin}`); initRun(); }
          } }, el('div', {}, `합동 ${stage(fin)} 열기`), el('div', { class: 'small', style: 'font-weight:400;opacity:.85' }, fin ? '인정결 × 90% · 그 외 × 80%' : '원점수 × 90%')))));
      return;
    }
    const pins = [...new Set(openCls.map((c) => sess[c].pin))];
    const finals = [...new Set(openCls.map((c) => !!sess[c].final))];
    const notStarted = openCls.filter((c) => !sess[c].started_at);
    state.lastPin = pins.length === 1 ? pins[0] : null;
    card.append(el('div', { class: 'row' }, title,
      el('span', { class: 'badge ' + (finals.length === 1 && finals[0] ? 'warn' : 'good') }, finals.length === 1 ? `${stage(finals[0])} 열림` : '2차·3차가 섞여 열림'),
      el('div', { class: 'spacer' }), el('span', { class: 'small muted' }, `열린 반: ${openCls.join(', ')}반`)));
    if (pins.length > 1) card.append(el('div', { class: 'notice bad' }, '반마다 입장 암호가 다릅니다(따로 연 반이 있음): ', openCls.map((c) => `${c}반 ${sess[c].pin}`).join(' · '), '. 반별 암호를 함께 적어 주세요.'));
    const pinBlock = el('div', { class: 'sess-pin' }, el('div', { class: 'muted small' }, '입장 암호 (칠판에 적어 주세요)'), el('div', { class: 'pin-box' }, pins.length === 1 ? pins[0] : '반별'));
    const guide = el('div', { class: 'small', style: 'line-height:1.7' },
      el('div', {}, '모든 반 학생이 ', el('strong', {}, '같은 암호'), '로 입장하고, 회차에서 ', el('strong', {}, '추가 응시'), '를 고릅니다.'),
      el('div', {}, '미응시 처리된 회차만 고를 수 있고, ', el('strong', {}, '학생마다 시작한 때부터 20분'), '입니다.'),
      el('div', {}, '감독 표는 이탈 중인 학생이 맨 위에 옵니다.'));
    card.append(el('div', { class: 'sess-grid' }, pinBlock, guide));
    if (notStarted.length) {
      card.append(el('button', { class: 'btn primary lg block', type: 'button', onclick: async () => {
        if (!(await confirmBox('합동 추가 응시 시작', `${notStarted.join(', ')}반을 시작합니다. 입장한 학생부터 문제가 나타나고, 시간은 학생마다 시작한 때부터 흐릅니다. 시작할까요?`, '모두 시작'))) return;
        const fail = [];
        for (const c of notStarted) { const r = await rpc('admin_makeup_start', { p_class: c }); if (!(r && r.ok)) fail.push(c); }
        toast(fail.length ? `${fail.join(', ')}반은 시작하지 못했습니다. 다시 눌러 주세요.` : `${notStarted.length}개 반을 시작했습니다.`);
        refreshMonitor();
      } }, `모두 시작 (${notStarted.length}개 반 · 학생마다 20분)`));
    } else {
      card.append(el('div', { class: 'notice good' }, `진행 중 · 열린 ${openCls.length}개 반 모두 시작됨 · 학생별 남은 시간은 아래 감독 표에서 보세요.`));
    }
    card.append(el('div', { class: 'row' },
      el('span', { class: 'small muted' }, '닫으면 푸는 중인 회차는 지금까지 고른 답으로 제출되고, 시작하지 않은 회차는 미응시로 남습니다. 추가 응시 점수는 닫을 때 공개됩니다.'),
      el('div', { class: 'spacer' }),
      el('button', { class: 'btn danger solid', type: 'button', onclick: async () => {
        if (!(await confirmBox('합동 추가 응시를 모두 닫을까요?', `${openCls.join(', ')}반 추가 응시를 닫습니다. 푸는 중인 학생은 지금까지 고른 답으로 제출되고, 추가 응시 점수가 공개됩니다.`, '모두 닫기', true))) return;
        let n = 0; const fail = [];
        for (const c of openCls) { const r = await rpc('admin_makeup_close', { p_class: c }); if (r && r.ok) n += r.auto_submitted || 0; else fail.push(c); }
        toast(fail.length ? `${fail.join(', ')}반은 닫지 못했습니다. 다시 눌러 주세요.` : `모두 닫았습니다. 자동 제출 ${n}건`);
        initRun();
      } }, '모두 닫기 (수업 끝)')));
  }

  // 반 전체 카운트다운(서버 시각 기준)
  function tickCountdown() {
    const box = $('class-countdown');
    if (!box || !state.endAt) return;
    const left = Math.max(0, Math.ceil((state.endAt - (Date.now() + (state.clockOffset || 0))) / 1000));
    box.textContent = `${String(Math.floor(left / 60)).padStart(2, '0')}:${String(left % 60).padStart(2, '0')}`;
    box.style.color = left <= 60 ? 'var(--bad)' : '';
    if (left === 0) {
      const note = $('class-countdown-note');
      if (note) { note.className = 'notice bad'; note.textContent = '시간 종료 — 남은 학생이 없으면 회차를 닫아 주세요. (시간 초과 학생은 자동 제출됨)'; }
    }
  }
  setInterval(tickCountdown, 1000);

  async function startExam(missing) {
    const msg = missing.length
      ? `아직 입장하지 않은 학생이 ${missing.length}명 있습니다 (${missing.map((x) => x.student_no).join(', ')}). 지금 시작하면 이 학생들은 들어오는 즉시 남은 시간만 받습니다. 시작할까요?`
      : '입장한 학생 모두의 화면에 문제가 나타나고 시간이 흐르기 시작합니다. 시작할까요?';
    if (!(await confirmBox('시험 시작', msg, '시작'))) return;
    const r = await rpc('admin_start_exam', { p_round: state.round, p_class: state.cls });
    if (r && r.ok) { toast('시험을 시작했습니다.'); refreshMonitor(); }
  }
  async function openSession() {
    const other = openSessions.filter((s) => s.class_no !== state.cls);
    if (other.length && !(await confirmBox('다른 반이 열려 있습니다', `${[...new Set(other.map((s) => s.class_no))].join(', ')}반 회차가 아직 열려 있습니다. 그대로 두고 ${state.cls}반을 열까요?`, '열기'))) return;
    const r = await rpc('admin_open_session', { p_round: state.round, p_class: state.cls });
    if (r && r.ok) { toast(`입장 암호 ${r.pin}`); initRun(); }
  }
  async function closeSession() {
    if (!(await confirmBox('회차를 닫을까요?', `${state.cls}반 ${state.round}회를 닫습니다. 푸는 중인 학생은 지금까지 고른 답으로 제출되고, 이 반 점수가 공개됩니다.`, '닫기', true))) return;
    const r = await rpc('admin_close_session', { p_round: state.round, p_class: state.cls });
    if (r && r.ok) { toast(`닫았습니다. 자동 제출 ${r.auto_submitted}명`); initRun(); }
  }

  const STATUS = {
    none: ['미입장', ''], ready: ['입장', 'primary'], in_progress: ['응시 중', 'primary'], submitted: ['제출', 'good'],
  };
  async function refreshMonitor() {
    if (state.runMk) return refreshMakeup();
    $('run-hide-none').parentElement.classList.remove('hidden');
    $('run-head').innerHTML = '<tr><th>학번</th><th>학적</th><th>상태</th><th>미응시 처리</th><th>진행</th><th>감독 기록</th><th></th></tr>';
    const [r] = await Promise.all([rpc('admin_monitor', { p_round: state.round, p_class: state.cls }), loadAbsCats(state.round)]);
    if (!r) return;
    state.clockOffset = new Date(r.server_now).getTime() - Date.now();
    state.endAt = null;
    renderSessionCard(r.session, r.students);
    const rows = r.students;
    const active = rows.filter((s) => !s.excluded);
    const k = (label, v) => el('div', { class: 'kpi' }, el('div', { class: 'v' }, v), el('div', { class: 'k' }, label));
    $('run-kpis').innerHTML = '';
    $('run-kpis').append(
      k('응시 대상', active.length),
      k('응시 중', active.filter((s) => s.status === 'in_progress').length),
      k('제출', active.filter((s) => s.status === 'submitted').length),
      k('지금 이탈 중', active.filter((s) => s.status === 'in_progress' && s.away).length),
      k('미입장', active.filter((s) => s.status === 'none').length),
      k('미응시 처리', active.filter((s) => s.absent).length));
    $('run-updated').textContent = `· ${new Date().toLocaleTimeString('ko-KR')} 갱신`;
    const body = $('run-body'); body.innerHTML = '';
    const hide = $('run-hide-none').checked;
    rows.forEach((s) => {
      if (hide && (s.excluded || s.status === 'none') && !s.absent) return;
      let [label, cls] = STATUS[s.status] || [s.status, ''];
      if (s.excluded) { label = '대상 아님'; cls = ''; }
      if (s.status === 'ready' && s.ready) { label = '준비 완료'; cls = 'good'; }
      if (s.status === 'in_progress' && s.away) { label = '이탈 중'; cls = 'bad'; }
      if (s.status === 'submitted' && s.submit_reason && s.submit_reason !== 'manual') label += s.submit_reason === 'timeout' ? '(시간 끝)' : '(마감)';
      const flags = [];
      if (s.leaves) flags.push(badge('bad', `이탈 ${s.leaves}회`, '시험 화면을 벗어난 횟수(전체 화면 해제 포함)'));
      if (s.blocked) flags.push(badge('bad', `차단 ${s.blocked}`, '복사·붙여넣기·우클릭·인쇄·단축키 시도'));
      if (s.device_conflicts) flags.push(badge('bad', `다른 기기 ${s.device_conflicts}`, '다른 기기로 접속을 시도함'));
      if (s.status === 'in_progress' && !s.online) flags.push(badge('warn', '접속 끊김', '25초 넘게 신호가 없음(와이파이·절전 확인)'));
      if (s.extra_seconds) flags.push(badge('primary', `시간 +${Math.round(s.extra_seconds / 60)}분`, '시간 복구·연장 적용됨'));
      if (s.attempt_id && s.lockdown) flags.push(badge('good', '잠금', '테스트 응시 잠금 모드로 응시'));
      const tr = el('tr', { class: s.excluded ? 'dim' : (s.status === 'in_progress' && s.away ? 'alert' : '') },
        el('td', { class: 'sno' }, s.student_no, s.locked ? el('span', { class: 'badge warn', style: 'margin-left:6px', title: '코드를 5번 틀려 10분 동안 잠김' }, '잠김') : null),
        el('td', {}, enrollSelect(s, refreshMonitor)),
        el('td', {}, el('span', { class: 'badge ' + cls }, label)),
        el('td', {}, absentBox(s, refreshMonitor)),
        el('td', {}, s.total ? [el('div', { style: 'font-weight:700;font-variant-numeric:tabular-nums' }, `${s.answered}/${s.total} 문항`),
          s.status === 'in_progress' ? el('div', { class: 'sub' }, `남은 시간 ${mmss(s.remaining)}`) : null] : ''),
        el('td', {}, flags.length ? el('div', { class: 'flags' }, flags) : (s.attempt_id ? el('span', { class: 'sub' }, '기록 없음') : '')),
        el('td', {}, actionButtons(s)));
      body.appendChild(tr);
    });
  }
  // 학적 바로 바꾸기(수업 운영). 자퇴·위탁·전출·휴학 → 응시 대상 아님, 재학 → 대상, 기타 → 대상 여부를 물어봄
  const ENROLL = ['재학', '자퇴', '위탁', '전출', '휴학', '기타'];
  // 결시 사유(학적처럼 고르기). 인정점 비율은 학업성적관리규정 확인 뒤에 넣는다
  const ABS_CATS = ['인정결', '생리 인정결', '질병결', '미인정결', '기타결', '응시 거부', '미분류'];
  const ABS_TIP = { '인정결': '감염병(독감 등교 중지)·천재지변·경조사·공적 의무·학교장 허가 활동 — 3차 90%, 미응시 기준점 90%',
    '생리 인정결': '생리통 결석(나이스 출석인정이어도) — 3차 80%, 미응시 기준점 80%',
    '질병결': '진단서(소견서) 또는 학부모 의견서를 낸 질병 결석 — 3차 80%, 미응시 기준점 80%',
    '미인정결': '태만·출석 거부·출석정지 등 — 3차 80%, 미응시 학년 최하점 − 1',
    '기타결': '가족 봉양·간병 등 학교장이 인정한 개인 사정 — 3차 80%, 미응시 기준점 80%',
    '응시 거부': '출석했지만 응시하지 않겠다고 함 — 미참여 점수 60', '미분류': '아직 고르지 않음(마감 불가)' };
  async function loadAbsCats(round) {
    const { data } = await sb.from('absences').select('student_no,category,reason').eq('round_no', round);
    state.absCat = Object.fromEntries((data || []).map((a) => [a.student_no, a]));
  }
  function absCatSelect(s, round, after) {
    const cur = (state.absCat[s.student_no] || {}).category || '미분류';
    const sel = el('select', { class: 'enroll' + (cur === '미분류' ? ' off' : ''), 'aria-label': `${s.student_no} 결시 사유`, title: (state.absCat[s.student_no] || {}).reason || null },
      ABS_CATS.map((v) => el('option', { value: v, title: ABS_TIP[v], selected: v === cur ? true : null }, v)));
    sel.addEventListener('focus', () => { state.pauseMonitor = true; });
    sel.addEventListener('blur', () => { state.pauseMonitor = false; });
    sel.addEventListener('change', async () => {
      const { error } = await sb.rpc('admin_set_absent_category', { p_round: round, p_student_no: s.student_no, p_category: sel.value });
      state.pauseMonitor = false;
      if (error) { toast(errMsg(error)); after(); return; }
      state.absCat[s.student_no] = Object.assign(state.absCat[s.student_no] || {}, { category: sel.value });
      toast(`${s.student_no} 결시 사유: ${sel.value}`); after();
    });
    return sel;
  }
  function enrollSelect(s, after) {
    const sel = el('select', { class: 'enroll' + (s.enrollment && s.enrollment !== '재학' ? ' off' : ''), 'aria-label': `${s.student_no} 학적`, title: s.note || null },
      ENROLL.map((v) => el('option', { value: v, selected: v === (s.enrollment || '재학') ? true : null }, v)));
    sel.addEventListener('focus', () => { state.pauseMonitor = true; });
    sel.addEventListener('blur', () => { state.pauseMonitor = false; });
    sel.addEventListener('change', async () => {
      const v = sel.value, patch = { enrollment: v };
      const done = () => { state.pauseMonitor = false; after(); };
      let out;
      if (v === '기타') {
        out = await confirmBox(`${s.student_no} 학적: 기타`, '응시 대상에서 뺄까요? 빼면 미응시 처리 대상에서도 제외되고, 이 학생의 미응시 기록은 지워집니다.', '대상에서 빼기');
        patch.excluded = out;
      } else {
        out = v !== '재학';
      }
      if (v !== '재학') {
        const memo = prompt(`${s.student_no} 학적을 '${v}'(으)로 바꿉니다. 메모를 남길까요? (선택, 예: 12/1 위탁 교육)\n취소를 누르면 바꾸지 않습니다.`, '');
        if (memo === null) { done(); return; }
        if (memo.trim()) patch.note = memo.trim();
      }
      const { data, error } = await sb.from('students').update(patch).eq('student_no', s.student_no).select('excluded').single();
      if (error) { toast('저장하지 못했습니다.'); done(); return; }
      if (data.excluded) await clearAbsences(s.student_no, s.class_no || state.cls);
      const upd = Object.assign({ enrollment: v, excluded: data.excluded }, patch.note ? { note: patch.note } : {}, data.excluded ? { absent: false } : {});
      [s, (state.results || []).find((x) => x.student_no === s.student_no)].forEach((o) => o && Object.assign(o, upd));
      toast(`${s.student_no} 학적 ${v}` + (data.excluded ? ' · 응시 대상 아님' : ' · 응시 대상'));
      done();
    });
    return sel;
  }
  const badge = (cls, text, title) => el('span', { class: 'badge ' + cls, title: title || null }, text);

  function actionButtons(s) {
    const box = el('div', { class: 'acts' });
    if (isLocked(s.round_no || state.round, s.class_no || state.cls)) {
      box.append(el('button', { class: 'btn sm', type: 'button', onclick: () => showCode(s.student_no) }, '코드'));
      if (s.attempt_id) box.append(el('button', { class: 'btn sm', type: 'button', onclick: () => showDetail(s.attempt_id, s.student_no) }, '상세'));
      return box;
    }
    box.append(el('button', { class: 'btn sm', type: 'button', onclick: () => showCode(s.student_no) }, '코드'));
    if (s.attempt_id) box.append(el('button', { class: 'btn sm', type: 'button', onclick: () => showDetail(s.attempt_id, s.student_no) }, '상세'));
    if (s.status === 'in_progress' || (s.status === 'submitted' && s.submit_reason !== 'manual')) {
      box.append(el('button', { class: 'btn sm', type: 'button', onclick: () => adjustTime(s) }, '시간'));
    }
    if (s.device_conflicts && !s.allow_device_change && s.status !== 'submitted') {
      box.append(el('button', { class: 'btn sm', type: 'button', onclick: async () => {
        if (await confirmBox('기기 교체 승인', `${s.student_no} 학생이 다른 기기로 이어서 풀 수 있게 합니다. 기존 기기는 더 이상 쓸 수 없습니다.`, '승인')) {
          const r = await rpc('admin_allow_device', { p_attempt: s.attempt_id }); if (r) { toast('승인했습니다. 새 기기에서 다시 입장하면 됩니다.'); refreshMonitor(); }
        } } }, '기기 승인'));
    }
    if (s.attempt_id) box.append(el('button', { class: 'btn sm danger', type: 'button', onclick: () => resetAttempt(s.round_no || state.round, s.student_no, refreshMonitor) }, '재응시'));
    return box;
  }

  async function showCode(sno) {
    const { data } = await sb.from('students').select('code').eq('student_no', sno).single();
    if (!data) { toast('코드를 불러오지 못했습니다.'); return; }
    modal(`${sno} 개인 코드`, [
      el('div', { class: 'pin-box', style: 'font-size:3rem;margin:12px 0' }, data.code),
      el('p', { class: 'small muted' }, '학생에게만 보여 주세요. 코드가 새어 나간 것 같으면 \'학생·코드\' 화면에서 재발급하세요.'),
    ]);
  }

  // 학생 접속 안내(프로젝터용)
  async function showJoin() {
    const base = location.origin + location.pathname.replace(/admin\.html$/, '');
    const { data: st } = await sb.from('settings').select('short_url').eq('id', 1).single();
    const short = st && st.short_url ? st.short_url.replace(/^https?:\/\//, '') : '';
    try { const qr = qrcode(0, 'M'); qr.addData(st && st.short_url ? st.short_url : base); qr.make(); $('join-qr').innerHTML = qr.createSvgTag({ scalable: true, margin: 1 }); } catch (e) { $('join-qr').textContent = ''; }
    $('join-short').textContent = short;
    $('join-url').textContent = short ? base : base.replace(/^https?:\/\//, '');
    $('join-url').style.fontSize = short ? '1.1rem' : '2rem';
    $('join-pin').textContent = state.lastPin ? `${state.runMk && state.mkJoint ? '합동' : `${state.cls}반`}${state.runMk ? ' 추가 응시' : ''} 입장 암호  ${state.lastPin}` : '';
    $('join').classList.remove('hidden');
    try { await document.documentElement.requestFullscreen(); } catch (e) {}
  }
  $('btn-join-info').addEventListener('click', showJoin);
  $('btn-join-close').addEventListener('click', () => { $('join').classList.add('hidden'); try { if (document.fullscreenElement) document.exitFullscreen(); } catch (e) {} });

  function adjustTime(s) {
    const kind = el('select', {},
      el('option', { value: 'restore' }, '시간 복구 — 기기 고장·인터넷 끊김으로 잃은 시간'),
      el('option', { value: 'accommodation' }, '편의 제공 연장 — 학교 규정상 대상 학생만'));
    const min = el('input', { type: 'number', min: '1', max: '60', value: '2' });
    const reason = el('input', { type: 'text', placeholder: '예: 3분 동안 태블릿이 꺼져 교사가 확인함' });
    modal(`${s.student_no} 시간 조정`, [
      el('p', { class: 'small muted' }, '형평성을 위해 사유를 반드시 적고, 기록은 결과 화면에 남습니다. 시간 초과·마감으로 제출된 학생은 복구하면 다시 풀 수 있습니다.'),
      el('div', { class: 'field' }, el('label', {}, '종류'), kind),
      el('div', { class: 'field' }, el('label', {}, '분'), min),
      el('div', { class: 'field' }, el('label', {}, '사유 (필수)'), reason),
    ], [
      { text: '취소' },
      { text: '적용', cls: 'primary', onClick: async () => {
        if (!reason.value.trim()) { toast('사유를 적어 주세요.'); return false; }
        const sec = Math.round(Number(min.value) * 60);
        if (!(sec > 0 && sec <= 3600)) { toast('1~60분 사이로 넣어 주세요.'); return false; }
        const r = await rpc('admin_adjust_time', { p_attempt: s.attempt_id, p_kind: kind.value, p_seconds: sec, p_reason: reason.value.trim() });
        if (r) { toast('적용했습니다.'); refreshMonitor(); }
      } },
    ]);
  }

  function resetAttempt(round, sno, after) {
    const reason = el('input', { type: 'text', placeholder: '예: 기기 고장으로 응시 불가, 교사 확인' });
    modal(`${sno} 재응시 허용`, [
      el('p', {}, '이 학생의 이 회차 응시 기록(답·점수·이탈 기록)을 지우고, 다시 입장하면 문항을 새로 뽑습니다. 되돌릴 수 없습니다.'),
      el('div', { class: 'field' }, el('label', {}, '사유 (필수, 조치 기록에 남음)'), reason),
    ], [
      { text: '취소' },
      { text: '재응시 허용', cls: 'danger solid', onClick: async () => {
        if (!reason.value.trim()) { toast('사유를 적어 주세요.'); return false; }
        const r = await rpc('admin_reset_attempt', { p_round: round, p_student_no: sno, p_reason: reason.value.trim() });
        if (r) { toast('재응시를 허용했습니다.'); after && after(); }
      } },
    ]);
  }

  const EVT = {
    enter: '입장', start: '시작', view: '문항 이동', answer: '답 선택', leave: '화면 이탈', return: '복귀',
    fullscreen_exit: '전체 화면 벗어남', fullscreen_enter: '전체 화면 복귀', copy: '복사 시도', paste: '붙여넣기 시도',
    contextmenu: '우클릭 시도', print: '인쇄 시도', key_block: '단축키 시도', device_conflict: '다른 기기 접속 시도',
    lockdown: '잠금 확인', submit: '제출', resize: '창 크기 변경',
  };
  async function showDetail(attemptId, sno) {
    const r = await rpc('admin_attempt_detail', { p_attempt: attemptId });
    if (!r) return;
    // 문항별로 머문 시간: 문항 이동 기록 사이의 간격
    const evs = r.events;
    const dwell = {};
    let curItem = 0, since = null;
    for (const e of evs) {
      const t = new Date(e.at).getTime();
      if (e.type === 'start') { since = t; curItem = 0; continue; }
      if (since === null) continue;
      if (e.type === 'view' && e.item !== null) { dwell[curItem] = (dwell[curItem] || 0) + (t - since); curItem = e.item; since = t; }
      if (e.type === 'submit') { dwell[curItem] = (dwell[curItem] || 0) + (t - since); since = null; }
    }
    const itemTable = el('table', {}, el('thead', {}, el('tr', {}, el('th', { class: 'num' }, '순서'), el('th', { class: 'num' }, '은행 번호'), el('th', { class: 'num' }, '단원'), el('th', {}, '결과'), el('th', { class: 'num' }, '머문 시간'))),
      el('tbody', {}, r.items.map((it) => el('tr', {},
        el('td', { class: 'num' }, it.no), el('td', { class: 'num' }, it.q_no), el('td', { class: 'num' }, it.unit_no),
        el('td', {}, it.mine === null ? el('span', { class: 'badge' }, '답 없음') : (it.mine === it.answer ? el('span', { class: 'badge good' }, '맞음') : el('span', { class: 'badge bad' }, '틀림'))),
        el('td', { class: 'num' }, dwell[it.no - 1] ? `${Math.round(dwell[it.no - 1] / 1000)}초` : '')))));
    const evTable = el('table', {}, el('thead', {}, el('tr', {}, el('th', {}, '시각'), el('th', {}, '기록'), el('th', { class: 'num' }, '문항'), el('th', {}, '내용'))),
      el('tbody', {}, evs.filter((e) => e.type !== 'view').map((e) => el('tr', { class: ['leave', 'fullscreen_exit', 'copy', 'paste', 'contextmenu', 'print', 'key_block', 'device_conflict'].includes(e.type) ? 'alert' : '' },
        el('td', {}, fmtTime(e.at)), el('td', {}, EVT[e.type] || e.type), el('td', { class: 'num' }, e.item === null ? '' : e.item + 1),
        el('td', { class: 'small' }, e.type === 'return' && e.detail ? `${e.detail.seconds}초 동안 벗어남` : (e.detail && e.detail.key) || (e.detail && e.detail.reason) || (e.type === 'lockdown' && e.detail ? (e.detail.keyboard ? '키보드 잠금 켜짐(Alt+Tab·윈도우 키 막힘)' : '테스트 응시 잠금 모드') : '') || (e.type === 'enter' && e.detail ? (e.detail.lockdown ? '잠금 모드' : '일반') + (e.detail.ip ? ` · ${e.detail.ip}` : '') : ''))))));
    modal(`${sno} 응시 상세`, [
      el('h3', {}, '문항별'), el('div', { class: 'table-wrap' }, itemTable),
      el('h3', { style: 'margin-top:16px' }, '기록(시간 순)'), el('div', { class: 'table-wrap', style: 'max-height:320px;overflow:auto' }, evTable),
    ]);
    $('modal-body').style.maxWidth = '860px';
  }

  // ---------- 결과: 탭(대시보드 · 전체 학생 점수 · 회차별 상세) ----------
  document.querySelectorAll('#res-tabs [data-rtab]').forEach((b) => b.addEventListener('click', () => { state.resTab = b.dataset.rtab; openResults(); }));
  function openResults() {
    const tab = state.resTab || 'dash';
    document.querySelectorAll('#res-tabs [data-rtab]').forEach((b) => b.classList.toggle('on', b.dataset.rtab === tab));
    ['dash', 'all', 'detail', 'ana'].forEach((x) => $('res-' + x).classList.toggle('hidden', x !== tab));
    if (tab === 'detail') initResults(); else if (tab === 'ana') initAnalysis(); else loadOverview();
  }
  // 회차마다 학생별 최종 점수: 확정된 회차는 확정 점수, 아니면 지금 계산값
  async function loadOverview() {
    await loadBasics();
    const rounds = state.rounds.map((r) => r.round_no);
    const seq = (state.ovSeq = (state.ovSeq || 0) + 1);
    const res = await Promise.all(rounds.map((r) => rpc('admin_results', { p_round: r })));
    const fin = await Promise.all(rounds.map((r) => (lockedCount(r) ? sb.from('final_scores').select('*').eq('round_no', r) : Promise.resolve({ data: [] }))));
    const rc = await Promise.all(rounds.map((r) => rpc('admin_recog', { p_round: r })));
    state.ovRecog = Object.fromEntries(rounds.map((r, i) => [r, Object.fromEntries((rc[i] || []).map((g) => [g.student_no, g]))]));
    if (seq !== state.ovSeq) return;
    const by = {};
    rounds.forEach((r, i) => {
      const fm = Object.fromEntries(((fin[i] && fin[i].data) || []).map((f) => [f.student_no, f]));
      ((res[i] && res[i].students) || []).forEach((st) => {
        const o = by[st.student_no] || (by[st.student_no] = { student_no: st.student_no, class_no: st.class_no, enrollment: st.enrollment, excluded: st.excluded, note: st.note, r: {} });
        const f = isLocked(r, st.class_no) ? fm[st.student_no] : null;
        let score = null, kind = '';
        if (st.excluded) kind = 'ex';
        else if (f) { score = f.final_score == null ? null : Number(f.final_score); kind = f.basis.startsWith('끝까지') ? 'base' : f.basis.startsWith('인정점') || f.basis.startsWith('미수행') ? 'rc' : f.absent ? 'mk' : ''; }
        else if (st.final_score != null) { score = st.final_score; kind = st.absent ? 'mk' : ''; }
        else if (st.absent && !st.excluded && st.status !== 'submitted' && state.ovRecog && state.ovRecog[r] && state.ovRecog[r][st.student_no] && state.ovRecog[r][st.student_no].point != null) { score = Number(state.ovRecog[r][st.student_no].point); kind = 'rcp'; }
        else kind = st.absent ? 'none' : (st.status === 'in_progress' ? 'ing' : 'none');
        o.r[r] = { score, kind, locked: !!f };
      });
    });
    state.ov = Object.values(by).sort((a, b) => a.student_no.localeCompare(b.student_no));
    if ((state.resTab || 'dash') === 'dash') renderDash(); else renderAll();
  }
  const avgOf = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
  const fmt1 = (v) => fmtNum(v);
  const RC = ['var(--primary)', '#d9730d', '#0f8a5f', '#8e44ad'];

  function renderDash() {
    const box = $('res-dash'); box.innerHTML = '';
    const rounds = state.rounds.map((r) => r.round_no);
    const act = state.ov.filter((s) => !s.excluded);
    const scores = (r, list) => list.map((s) => s.r[r] && s.r[r].score).filter((v) => v != null);
    const k = (label, v, sub) => el('div', { class: 'kpi' }, el('div', { class: 'v' }, v), el('div', { class: 'k' }, label), sub ? el('div', { class: 'sub' }, sub) : null);
    const kp = el('div', { class: 'kpis' }, k('응시 대상', `${act.length}명`, `대상 아님 ${state.ov.length - act.length}명`));
    rounds.forEach((r) => {
      const sc = scores(r, act);
      kp.append(k(`${r}회 평균 최종 점수`, fmt1(avgOf(sc)), `확정 ${lockedCount(r)}/${classList().length}반 · 점수 있는 학생 ${sc.length}명`));
    });
    const mk = rounds.reduce((a, r) => a + act.filter((s) => s.r[r] && s.r[r].kind === 'mk').length, 0);
    const base = rounds.reduce((a, r) => a + act.filter((s) => s.r[r] && ['base', 'rc', 'rcp', 'none'].includes(s.r[r].kind)).length, 0);
    const allLocked = rounds.every((r) => lockedCount(r) === classList().length);
    kp.append(k('추가 응시(90%·80%)', `${mk}건`, '회차 합'), k('끝까지 미응시(인정점)', `${base}건`, allLocked ? '회차 합' : '회차 합 · 확정하면 최종 점수'));
    box.append(kp);
    box.append(el('div', { class: 'card stack' }, prevUploadBox(true)));

    // 반별 평균: 점 그래프(60~100점 구간) — 막대는 0부터 그려야 해서 차이가 안 보임
    const classes = classList();
    const W = 560, L = 64, R = 24, rowH = 34, T = 34, H = T + classes.length * rowH + 30;
    const lo = 60, hi = 100, X = (v) => L + ((v - lo) / (hi - lo)) * (W - L - R);
    const ticks = [60, 70, 80, 90, 100];
    let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="반별 평균 최종 점수">`;
    ticks.forEach((tk) => { svg += `<line x1="${X(tk)}" x2="${X(tk)}" y1="${T - 8}" y2="${H - 26}" stroke="#e3e8ef"/><text x="${X(tk)}" y="${H - 8}" text-anchor="middle" font-size="12" fill="#5b6776">${tk}</text>`; });
    classes.forEach((c, i) => {
      const y = T + i * rowH + rowH / 2;
      const vals = rounds.map((r) => avgOf(scores(r, act.filter((s) => s.class_no === c))));
      const okv = vals.filter((v) => v != null);
      svg += `<g class="cls-row" data-cls="${c}" style="cursor:pointer"><rect x="0" y="${y - rowH / 2}" width="${W}" height="${rowH}" fill="transparent"/><text x="${L - 14}" y="${y + 5}" text-anchor="end" font-size="14" font-weight="700" fill="#17202b">${c}반</text>`;
      if (okv.length > 1) svg += `<line x1="${X(Math.min(...okv))}" x2="${X(Math.max(...okv))}" y1="${y}" y2="${y}" stroke="#c5cdd8" stroke-width="3"/>`;
      vals.forEach((v, j) => { if (v != null) svg += `<circle cx="${X(Math.max(lo, v))}" cy="${y}" r="7" fill="${RC[j]}"><title>${c}반 ${rounds[j]}회 평균 ${fmtNum(v)}점</title></circle>`; });
      svg += '</g>';
    });
    svg += '</svg>';
    const keys = el('div', {}, rounds.map((r, j) => el('span', { class: 'key' }, el('i', { style: `background:${RC[j]}` }), `${r}회`)));
    const c1 = el('div', { class: 'card stack' }, el('h3', {}, '반별 평균 최종 점수'), el('div', { class: 'small muted' }, '점에 마우스를 올리면 값이 보이고, 반을 누르면 그 반 학생 점수로 이동합니다.'), keys, el('div', { class: 'chart', html: svg }));

    // 점수 분포: 구간별 학생 수(막대, 0부터)
    const bins = [['60점 미만', 0, 59], ['60점대', 60, 69], ['70점대', 70, 79], ['80점대', 80, 89], ['90점대', 90, 99], ['100점', 100, 100]];
    const counts = rounds.map((r) => bins.map(([, a, b2]) => scores(r, act).filter((v) => v >= a && v < b2 + 1).length));
    const maxC = Math.max(1, ...counts.flat());
    const W2 = 560, L2 = 70, H2 = 34 + bins.length * 46 + 10, bw = 14;
    let svg2 = `<svg viewBox="0 0 ${W2} ${H2}" role="img" aria-label="최종 점수 분포">`;
    bins.forEach(([lab], i) => {
      const y0 = 30 + i * 46;
      svg2 += `<text x="${L2 - 12}" y="${y0 + 18}" text-anchor="end" font-size="14" font-weight="700" fill="#17202b">${lab}</text>`;
      rounds.forEach((r, j) => {
        const n = counts[j][i], w = (n / maxC) * (W2 - L2 - 60), y = y0 + j * (bw + 4);
        svg2 += `<rect x="${L2}" y="${y}" width="${Math.max(w, n ? 2 : 0)}" height="${bw}" rx="3" fill="${RC[j]}"><title>${r}회 ${lab} ${n}명</title></rect><text x="${L2 + w + 6}" y="${y + bw - 2}" font-size="12" fill="#5b6776">${n}명</text>`;
      });
    });
    svg2 += '</svg>';
    const c2 = el('div', { class: 'card stack' }, el('h3', {}, '최종 점수 분포'), el('div', { class: 'small muted' }, '구간마다 회차별 학생 수입니다.'),
      el('div', {}, rounds.map((r, j) => el('span', { class: 'key' }, el('i', { style: `background:${RC[j]}` }), `${r}회`))), el('div', { class: 'chart', html: svg2 }));
    box.append(el('div', { class: 'dash-grid' }, c1, c2));

    // 반별 요약 표
    const head = el('tr', {}, el('th', {}, '반'), el('th', { class: 'num' }, '응시 대상'),
      ...rounds.map((r) => el('th', { class: 'num' }, `${r}회 평균`)),
      el('th', { class: 'num' }, '추가 응시'), el('th', { class: 'num' }, '끝까지 미응시(인정점)'));
    const body = el('tbody', {});
    classes.forEach((c) => {
      const cl = act.filter((s) => s.class_no === c);
      const cnt = (kinds) => rounds.reduce((a, r) => a + cl.filter((s) => s.r[r] && kinds.includes(s.r[r].kind)).length, 0);
      body.append(el('tr', { class: 'clickable', onclick: () => { state.allCls = c; state.resTab = 'all'; openResults(); } },
        el('td', { class: 'sno' }, `${c}반`, state.myClasses.includes(c) ? ' ★' : '', ...rounds.map((r) => (isLocked(r, c) ? el('span', { class: 'badge good', style: 'margin-left:6px' }, `${r}회 확정`) : null))), el('td', { class: 'num' }, cl.length),
        ...rounds.map((r) => el('td', { class: 'num' }, fmt1(avgOf(scores(r, cl))))),
        el('td', { class: 'num' }, cnt(['mk']) || ''), el('td', { class: 'num' }, cnt(['base', 'rc', 'rcp', 'none']) || '')));
    });
    box.append(el('div', { class: 'card stack' }, el('h3', { style: 'margin:0' }, '반별 요약'), el('div', { class: 'small muted' }, '반을 누르면 그 반 학생들의 1·2회 점수를 봅니다. 평균은 점수가 있는 학생만 계산합니다.'),
      el('div', { class: 'table-wrap fit' }, el('table', { class: 'lean' }, el('thead', {}, head), body))));
    box.querySelectorAll('.cls-row').forEach((g) => g.addEventListener('click', () => { state.allCls = Number(g.dataset.cls); state.resTab = 'all'; openResults(); }));
  }

  // 전체 학생 점수: 학번 · 학적 · 회차별 최종 점수, 반별로 묶음
  const scoreCell = (x) => {
    if (!x || x.kind === 'ex') return el('td', { class: 'sc muted' }, '—');
    if (x.score == null) return el('td', { class: 'sc' }, x.kind === 'ing' ? el('span', { class: 'tag t-none' }, '응시 중') : el('span', { class: 'tag t-none' }, '미응시'));
    return el('td', { class: 'sc' }, nfmt(x.score), x.kind === 'mk' ? el('span', { class: 'tag t-mk' }, '90%') : x.kind === 'base' ? el('span', { class: 'tag t-base' }, '미참여 점수')
      : x.kind === 'rc' ? el('span', { class: 'tag t-rc' }, '인정점') : x.kind === 'rcp' ? el('span', { class: 'tag t-rc', title: '확정 전 계산값' }, '인정점·확정 전') : null);
  };
  $('all-search').addEventListener('input', () => renderAll());
  function renderAll() {
    const rounds = state.rounds.map((r) => r.round_no);
    if (state.allCls === undefined) state.allCls = 'all';
    const ordered = [...state.myClasses.filter((c) => c <= state.classCount).sort((a, b) => a - b), ...classList().filter((c) => !state.myClasses.includes(c))];
    selRow($('all-class'), ['all', ...ordered], state.allCls, (c) => (c === 'all' ? '전체' : (state.myClasses.includes(c) ? `${c}반 ★` : `${c}반`)), (c) => { state.allCls = c; renderAll(); });
    $('all-head').innerHTML = '';
    $('all-head').append(el('tr', {}, el('th', {}, '학번'), el('th', {}, '학적'),
      ...rounds.map((r) => { const n = lockedCount(r), all = classList().length; return el('th', {}, `${r}회 `, el('span', { class: n === all ? 'badge good' : 'badge' }, n === all ? '전체 확정' : `확정 ${n}/${all}반`)); })));
    const q = $('all-search').value.replace(/\D/g, '');
    const list = (state.ov || []).filter((s) => (state.allCls === 'all' || s.class_no === state.allCls) && (!q || s.student_no.includes(q)));
    const body = $('all-body'); body.innerHTML = '';
    if (!list.length) { body.append(el('tr', {}, el('td', { colspan: 2 + rounds.length, class: 'muted', style: 'text-align:center;padding:28px' }, '해당하는 학생이 없습니다.'))); return; }
    state.collapsed = state.collapsed || new Set();
    const classesShown = [...new Set(list.map((s) => s.class_no))].sort((a, b) => a - b);
    classesShown.forEach((c) => {
      const cl = list.filter((s) => s.class_no === c);
      const act = cl.filter((s) => !s.excluded);
      const closed = state.collapsed.has(c);
      const avgs = rounds.map((r) => `${r}회 평균 ${fmt1(avgOf(act.map((s) => s.r[r] && s.r[r].score).filter((v) => v != null)))}`).join(' · ');
      body.append(el('tr', { class: 'grp', onclick: () => { closed ? state.collapsed.delete(c) : state.collapsed.add(c); renderAll(); } },
        el('td', { colspan: 2 + rounds.length }, `${closed ? '▸' : '▾'} ${c}반`, el('span', { class: 'sub' }, `대상 ${act.length}명 · ${avgs}`))));
      if (closed) return;
      cl.forEach((s) => body.append(el('tr', { class: s.excluded ? 'dim' : '' },
        el('td', { class: 'sno' }, s.student_no),
        el('td', {}, s.enrollment && s.enrollment !== '재학' ? el('span', { class: 'badge warn', title: s.note || null }, s.enrollment) : '재학'),
        ...rounds.map((r) => scoreCell(s.r[r])))));
    });
  }
  $('btn-all-xlsx').addEventListener('click', () => {
    const rounds = state.rounds.map((r) => r.round_no);
    const KIND = { mk: '추가 응시(90%·80%)', base: '끝까지 미응시(미참여 점수)', rc: '인정점(규정 제15조)', rcp: '인정점(확정 전 계산값)', none: '미응시(확정 전)', ing: '응시 중', ex: '대상 아님', '': '응시' };
    const rows = (state.ov || []).map((s) => {
      const o = { 학번: s.student_no, 반: s.class_no, 학적: s.enrollment || '' };
      rounds.forEach((r) => { const x = s.r[r] || {}; o[`${r}회`] = x.score ?? ''; o[`${r}회 근거`] = KIND[x.kind || ''] || ''; o[`${r}회 확정`] = isLocked(r, s.class_no) ? '확정' : '확정 전'; });
      return o;
    });
    const ws = xlsxDec(XLSX.utils.json_to_sheet(rows));
    rows.forEach((_, i) => { const c = ws[XLSX.utils.encode_cell({ r: i + 1, c: 0 })]; if (c) c.t = 's'; });
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, '전체 학생 점수');
    const data = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([data], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    a.download = `수행평가_전체학생점수_${new Date().toISOString().slice(0, 10)}.xlsx`;
    document.body.appendChild(a); a.click(); a.remove();
  });

  // ---------- 결과: 성취 분석(룰베이스) ----------
  // 문항 → 학습 → 소주제 연결표. 근거: NCS 학습모듈 사무환경조성(LM0202030208_22v4)·자료 관리(LM0202030203_22v4)의 필요 지식 제목과 쪽
  const SUBTOPICS = {
    1: [
      { u: 1, code: '1-가', title: '사무 관리 규정 (목적·원칙·대상)', pages: '3~4', qs: [1, 2, 3, 4] },
      { u: 1, code: '1-나', title: '사무기기 관리·운용의 중요성', pages: '4', qs: [5, 6, 7, 10] },
      { u: 1, code: '1-다', title: '소프트웨어 관리·사무기기 구매', pages: '5~6', qs: [8, 9] },
      { u: 2, code: '2-가', title: '물품 관리 규정·비품과 소모품 분류', pages: '17~20', qs: [11, 12, 13, 14, 15] },
      { u: 2, code: '2-나', title: '물품의 구매', pages: '21~22', qs: [16, 17] },
      { u: 2, code: '2-다', title: '물품 수불대장·재물조사', pages: '22~24', qs: [18, 19, 20] },
      { u: 3, code: '3-가', title: '사무 환경 관리의 의미·대상', pages: '47~48', qs: [21, 22, 23] },
      { u: 3, code: '3-나', title: '물리적 환경 요소 (조명·온습도·소음·공기·색채)', pages: '48~50', qs: [24, 25, 26, 27, 28] },
      { u: 3, code: '3-다', title: 'OA 증상·사무실 면적과 배치', pages: '51~52', qs: [29, 30] },
      { u: 4, code: '4-가', title: '네트워크 정의·종류 (LAN·WAN·인트라넷·엑스트라넷)', pages: '71~72', qs: [31, 32, 33, 34] },
      { u: 4, code: '4-나', title: '네트워크 관리 (FCAPS)', pages: '72~73', qs: [35, 36, 37] },
      { u: 4, code: '4-다', title: '네트워크 장비·IP 주소·장애 관리', pages: '74~77', qs: [38, 39, 40] },
      { u: 5, code: '5-가', title: '스마트워크 개념·유형·기대 효과', pages: '95~97', qs: [41, 42, 43, 44] },
      { u: 5, code: '5-나', title: '스마트워크 관리 지원·도입 검토', pages: '97~100', qs: [45, 46, 47] },
      { u: 5, code: '5-다', title: '스마트워크 시스템 (전자 정보 시스템·플랫폼·인프라)', pages: '101~104', qs: [48, 49, 50] },
    ],
    2: [
      { u: 1, code: '1-가', title: '자료 수집의 목적·뜻', pages: '3~4', qs: [1, 2] },
      { u: 1, code: '1-나', title: '자료 조사의 유형 (탐색·기술·인과)', pages: '4~5', qs: [3, 4, 5, 6] },
      { u: 1, code: '1-다', title: '자료 조사의 방법 (설문·관찰)', pages: '6~7', qs: [7, 8, 9, 10] },
      { u: 1, code: '1-라', title: '자료 수집 실행 (수행 내용)', pages: '15~21', qs: [11, 12] },
      { u: 2, code: '2-가', title: '기술 통계 목적·대푯값 (최빈값·중앙값·평균)', pages: '26', qs: [13, 14, 15, 16] },
      { u: 2, code: '2-나', title: '산포도·편차', pages: '26', qs: [17, 18, 19] },
      { u: 2, code: '2-다', title: '자료 분석 절차', pages: '27', qs: [20, 21] },
      { u: 2, code: '2-라', title: '분석·정리용 소프트웨어', pages: '28~29', qs: [22, 23, 24] },
      { u: 3, code: '3-가', title: '자료 활용의 의미·형태', pages: '37', qs: [25, 26] },
      { u: 3, code: '3-나', title: '비즈니스 문서와 업무 처리 과정', pages: '38~39', qs: [27, 28] },
      { u: 3, code: '3-다', title: '품의서·구매 문서', pages: '40~41', qs: [29, 30, 31] },
      { u: 3, code: '3-라', title: '보고서·업무 진행 문서', pages: '42~43', qs: [32, 33, 34, 35, 36] },
    ],
  };
  // 판정 규칙: 충분 80% 이상 · 보통 60~79% · 보완 필요 60% 미만. 반·학년은 응답 10개 미만, 학생은 학습 문항 3개 미만이면 판정하지 않음
  const ANA = { good: 0.8, mid: 0.6, minGroup: 10, minStudent: 3 };
  const level = (rate, n, min) => (n < min ? { k: '', t: '응답 적음' } : rate >= ANA.good ? { k: 'good', t: '충분' } : rate >= ANA.mid ? { k: 'warn', t: '보통' } : { k: 'bad', t: '보완 필요' });
  const pctTxt = (v) => (v == null ? '—' : `${Math.round(v * 100)}%`);

  async function loadAnalysis() {
    const [{ data: qs }, { data: units }, { data: at }, { data: st }] = await Promise.all([
      sb.from('questions').select('id,round_no,unit_no,q_no,answer,options,stem,page'),
      sb.from('units').select('round_no,unit_no,title'),
      sb.from('attempts').select('round_no,student_no,items,answers').eq('status', 'submitted'),
      sb.from('students').select('student_no,class_no,excluded'),
    ]);
    const qById = Object.fromEntries((qs || []).map((q) => [q.id, q]));
    const stu = Object.fromEntries((st || []).map((s) => [s.student_no, s]));
    const resp = [];   // 응답 하나 = 학생이 받은 문항 하나
    (at || []).forEach((a) => {
      const s = stu[a.student_no];
      if (!s || s.excluded) return;
      (a.items || []).forEach((it, i) => {
        const q = qById[it.q];
        if (!q) return;
        const v = a.answers ? a.answers[String(i)] : undefined;
        const chosen = v === undefined || v === null ? null : Number(v);
        resp.push({ r: a.round_no, sno: a.student_no, cls: s.class_no, q, chosen, ok: chosen === q.answer });
      });
    });
    state.ana = { resp, units: units || [], qs: qs || [] };
  }
  function anaAgg(list) {
    const n = list.length, c = list.filter((x) => x.ok).length;
    return { n, c, rate: n ? c / n : null };
  }

  async function initAnalysis() {
    const box = $('res-ana'); box.innerHTML = '';
    box.append(el('div', { class: 'card muted' }, '불러오는 중…'));
    await loadAnalysis();
    if (!state.anaRound) state.anaRound = (state.rounds[0] || {}).round_no || 1;
    if (state.anaCls === undefined) state.anaCls = 0;
    renderAnalysis();
  }

  function renderAnalysis() {
    const box = $('res-ana'); box.innerHTML = '';
    const R = state.anaRound, C = state.anaCls;
    const all = state.ana.resp.filter((x) => x.r === R);
    const mine = C ? all.filter((x) => x.cls === C) : all;
    const subs = SUBTOPICS[R] || [];
    const unitTitle = (u) => (state.ana.units.find((x) => x.round_no === R && x.unit_no === u) || {}).title || `학습 ${u}`;
    const unitNos = [...new Set(state.ana.qs.filter((q) => q.round_no === R).map((q) => q.unit_no))].sort((a, b) => a - b);
    const subOf = (q) => subs.find((s) => s.qs.includes(q.q_no));
    const scopeName = C ? `${C}반` : '학년 전체';

    // 고르기
    const roundRow = el('div', { class: 'sel-row' }), clsRow = el('div', { class: 'sel-row' });
    selRow(roundRow, state.rounds.map((r) => r.round_no), R, (n) => roundTitle(n), (n) => { state.anaRound = n; renderAnalysis(); });
    selRow(clsRow, [0, ...classList()], C, (c) => (c ? `${c}반` : '학년 전체'), (c) => { state.anaCls = c; renderAnalysis(); });
    const students = new Set(mine.map((x) => x.sno));
    const tot = anaAgg(mine);
    box.append(el('div', { class: 'card stack' },
      el('div', { class: 'row', style: 'align-items:flex-end;flex-wrap:wrap' },
        el('div', {}, el('label', {}, '수행평가'), roundRow),
        el('div', {}, el('label', {}, '범위'), clsRow),
        el('div', { class: 'spacer' }),
        el('button', { class: 'btn', type: 'button', onclick: () => exportAnalysis() }, '엑셀로 받기')),
      el('div', { class: 'small muted' }, `${scopeName} · 응시 학생 ${students.size}명 · 응답 ${tot.n}개 · 정답률 ${pctTxt(tot.rate)}. 정규·2차·3차 응시 가운데 점수에 쓰인 응시를 모두 넣고, 대상 아닌 학생은 뺍니다. 고르지 않은 문항은 오답(무응답)으로 셉니다. 판정: 충분 80% 이상 · 보통 60~79% · 보완 필요 60% 미만(응답 ${ANA.minGroup}개 미만은 판정하지 않음).`)));
    if (!mine.length) { box.append(el('div', { class: 'card muted' }, '아직 제출된 응시가 없습니다.')); return; }

    // 규칙 진단 문장
    const diag = [];
    unitNos.forEach((u) => {
      const a = anaAgg(mine.filter((x) => x.q.unit_no === u)), lv = level(a.rate, a.n, ANA.minGroup);
      if (lv.k !== 'bad' && lv.k !== 'warn') return;
      const weak = subs.filter((s) => s.u === u).map((s) => ({ s, a: anaAgg(mine.filter((x) => s.qs.includes(x.q.q_no))) }))
        .filter((x) => x.a.n >= ANA.minGroup).sort((p, q) => p.a.rate - q.a.rate)[0];
      let line = `학습 ${u} ${unitTitle(u)} 정답률 ${pctTxt(a.rate)} → ${lv.t}.`;
      if (weak) {
        line += ` 가장 낮은 소주제는 '${weak.s.title}'(${weak.s.pages}쪽) ${pctTxt(weak.a.rate)}.`;
        const worstQ = weak.s.qs.map((no) => ({ no, list: mine.filter((x) => x.q.q_no === no) })).filter((x) => x.list.length >= 3)
          .map((x) => Object.assign(x, anaAgg(x.list))).sort((p, q) => p.rate - q.rate)[0];
        if (worstQ) {
          const wrong = worstQ.list.filter((x) => !x.ok && x.chosen != null), cnt = {};
          wrong.forEach((x) => { cnt[x.chosen] = (cnt[x.chosen] || 0) + 1; });
          const top = Object.entries(cnt).sort((p, q) => q[1] - p[1])[0];
          if (top) line += ` 그중 ${worstQ.no}번 문항은 정답률 ${pctTxt(worstQ.rate)}, 오답 '${worstQ.list[0].q.options[top[0]]}'을(를) ${Math.round((top[1] / worstQ.list.length) * 100)}%가 골랐습니다.`;
        }
      }
      diag.push({ k: lv.k, line });
    });
    box.append(el('div', { class: 'card stack' }, el('h3', { style: 'margin:0' }, `진단 · ${scopeName}`),
      diag.length ? el('ul', { style: 'margin:0;padding-left:20px;line-height:1.8' }, diag.sort((a, b) => (a.k === 'bad' ? 0 : 1) - (b.k === 'bad' ? 0 : 1)).map((d) => el('li', {}, badge(d.k, d.k === 'bad' ? '보완 필요' : '보통'), ' ', d.line)))
        : el('div', { class: 'notice good' }, '모든 학습이 정답률 80% 이상(충분)입니다.')));

    // 학습·소주제 표
    const bar = (rate, k) => el('div', { style: 'background:var(--surface-2);border-radius:6px;height:10px;width:140px;overflow:hidden;display:inline-block;vertical-align:middle' },
      el('div', { style: `height:100%;width:${Math.round((rate || 0) * 100)}%;background:var(--${k || 'primary'})` }));
    const body = el('tbody');
    unitNos.forEach((u) => {
      const a = anaAgg(mine.filter((x) => x.q.unit_no === u)), g = anaAgg(all.filter((x) => x.q.unit_no === u)), lv = level(a.rate, a.n, ANA.minGroup);
      body.append(el('tr', { style: 'background:var(--surface-2)' },
        el('td', { style: 'font-weight:700' }, `학습 ${u}. ${unitTitle(u)}`), el('td', {}, ''),
        el('td', {}, a.n), el('td', {}, bar(a.rate, lv.k), ' ', el('strong', {}, pctTxt(a.rate))),
        C ? el('td', {}, pctTxt(g.rate)) : null, el('td', {}, lv.k ? badge(lv.k, lv.t) : el('span', { class: 'sub' }, lv.t))));
      subs.filter((s) => s.u === u).forEach((s) => {
        const sa = anaAgg(mine.filter((x) => s.qs.includes(x.q.q_no))), sg = anaAgg(all.filter((x) => s.qs.includes(x.q.q_no))), sl = level(sa.rate, sa.n, ANA.minGroup);
        body.append(el('tr', {},
          el('td', { style: 'padding-left:28px' }, `${s.code} ${s.title}`, el('div', { class: 'sub' }, `문항 ${s.qs.join(', ')}`)),
          el('td', {}, `${s.pages}쪽`), el('td', {}, sa.n),
          el('td', {}, bar(sa.rate, sl.k), ' ', pctTxt(sa.rate)), C ? el('td', {}, pctTxt(sg.rate)) : null,
          el('td', {}, sl.k ? badge(sl.k, sl.t) : el('span', { class: 'sub' }, sl.t))));
      });
    });
    box.append(el('div', { class: 'card stack' }, el('h3', { style: 'margin:0' }, '학습·소주제별 정답률'),
      el('div', { class: 'table-wrap fit inner' }, el('table', { class: 'lean' },
        el('thead', {}, el('tr', {}, el('th', {}, '학습 / 소주제'), el('th', {}, '학습모듈'), el('th', {}, '응답'), el('th', {}, `정답률 (${scopeName})`), C ? el('th', {}, '학년') : null, el('th', {}, '판정'))), body))));

    // 많이 틀린 문항
    const byQ = state.ana.qs.filter((q) => q.round_no === R).map((q) => {
      const list = mine.filter((x) => x.q.id === q.id), a = anaAgg(list), cnt = {};
      list.filter((x) => !x.ok).forEach((x) => { const k = x.chosen == null ? 'none' : x.chosen; cnt[k] = (cnt[k] || 0) + 1; });
      const top = Object.entries(cnt).sort((p, r) => r[1] - p[1])[0];
      return { q, a, top };
    }).filter((x) => x.a.n >= 3).sort((p, r) => p.a.rate - r.a.rate).slice(0, 10);
    box.append(el('div', { class: 'card stack' }, el('h3', { style: 'margin:0' }, '많이 틀린 문항 (정답률 낮은 10개, 응답 3개 이상)'),
      el('div', { class: 'table-wrap fit inner' }, el('table', { class: 'lean' },
        el('thead', {}, el('tr', {}, ['번호', '소주제', '문항', '응답', '정답률', '정답', '가장 많이 고른 오답'].map((h) => el('th', {}, h)))),
        el('tbody', {}, byQ.map((x) => el('tr', {},
          el('td', {}, x.q.q_no), el('td', {}, (subOf(x.q) || {}).code || ''), el('td', { style: 'max-width:340px' }, x.q.stem, el('div', { class: 'sub' }, x.q.page || '')),
          el('td', {}, x.a.n), el('td', {}, el('strong', {}, pctTxt(x.a.rate))),
          el('td', {}, `${MARKS[x.q.answer]} ${x.q.options[x.q.answer]}`),
          el('td', {}, x.top ? [x.top[0] === 'none' ? '무응답' : `${MARKS[x.top[0]]} ${x.q.options[x.top[0]]}`, el('div', { class: 'sub' }, `${Math.round((x.top[1] / x.a.n) * 100)}%가 고름`)] : '—'))))))));

    // 학생별
    const sts = [...students].sort();
    const sBody = el('tbody', {}, sts.map((sno) => {
      const L = mine.filter((x) => x.sno === sno), a = anaAgg(L), weak = [];
      const cells = unitNos.map((u) => {
        const ua = anaAgg(L.filter((x) => x.q.unit_no === u)), lv = level(ua.rate, ua.n, ANA.minStudent);
        if (lv.k === 'bad') weak.push(`학습 ${u}`);
        return el('td', {}, ua.n ? (lv.k ? badge(lv.k, `${ua.c}/${ua.n}`, `${pctTxt(ua.rate)} · ${lv.t}`) : el('span', { class: 'sub', title: '문항이 적어 판정하지 않음' }, `${ua.c}/${ua.n}`)) : '—');
      });
      return el('tr', {}, el('td', { class: 'sno' }, sno), el('td', {}, `${L[0].cls}반`), el('td', {}, `${a.c}/${a.n}`), ...cells, el('td', {}, weak.join(', ') || '—'));
    }));
    box.append(el('div', { class: 'card stack' }, el('h3', { style: 'margin:0' }, `학생별 · ${scopeName}`),
      el('div', { class: 'small muted' }, `학습별 맞힌 수/받은 수. 색: 충분(80% 이상)·보통(60~79%)·보완 필요(60% 미만). 받은 문항이 ${ANA.minStudent}개 미만이면 판정하지 않습니다. 학생 한 명은 학습마다 문항이 적어 소주제까지는 판정하지 않습니다.`),
      el('div', { class: 'table-wrap fit inner', style: 'max-height:520px' }, el('table', { class: 'lean' },
        el('thead', {}, el('tr', {}, el('th', {}, '학번'), el('th', {}, '반'), el('th', {}, '전체'), ...unitNos.map((u) => el('th', { title: unitTitle(u) }, `학습 ${u}`)), el('th', {}, '보완 필요 학습'))), sBody))));
  }

  function exportAnalysis() {
    const R = state.anaRound, all = state.ana.resp.filter((x) => x.r === R), subs = SUBTOPICS[R] || [];
    const unitNos = [...new Set(state.ana.qs.filter((q) => q.round_no === R).map((q) => q.unit_no))].sort((a, b) => a - b);
    const unitTitle = (u) => (state.ana.units.find((x) => x.round_no === R && x.unit_no === u) || {}).title || `학습 ${u}`;
    const scopes = [[0, '학년 전체'], ...classList().map((c) => [c, `${c}반`])];
    const s1 = [];
    scopes.forEach(([c, name]) => {
      const L = c ? all.filter((x) => x.cls === c) : all;
      if (!L.length) return;
      unitNos.forEach((u) => {
        const a = anaAgg(L.filter((x) => x.q.unit_no === u));
        s1.push({ 범위: name, 구분: '학습', 코드: `학습 ${u}`, 이름: unitTitle(u), 학습모듈쪽: '', 응답: a.n, 정답: a.c, 정답률: a.rate == null ? '' : Math.round(a.rate * 1000) / 10, 판정: level(a.rate, a.n, ANA.minGroup).t });
        subs.filter((s) => s.u === u).forEach((s) => {
          const sa = anaAgg(L.filter((x) => s.qs.includes(x.q.q_no)));
          s1.push({ 범위: name, 구분: '소주제', 코드: s.code, 이름: s.title, 학습모듈쪽: s.pages, 응답: sa.n, 정답: sa.c, 정답률: sa.rate == null ? '' : Math.round(sa.rate * 1000) / 10, 판정: level(sa.rate, sa.n, ANA.minGroup).t });
        });
      });
    });
    const s2 = state.ana.qs.filter((q) => q.round_no === R).sort((a, b) => a.q_no - b.q_no).map((q) => {
      const L = all.filter((x) => x.q.id === q.id), a = anaAgg(L), o = { 번호: q.q_no, 학습: q.unit_no, 소주제: ((subs.find((s) => s.qs.includes(q.q_no))) || {}).code || '', 문항: q.stem, 쪽: q.page || '', 응답: a.n, 정답률: a.rate == null ? '' : Math.round(a.rate * 1000) / 10, 정답: MARKS[q.answer] };
      q.options.forEach((_, i) => { o[`${MARKS[i]} 고른 수`] = L.filter((x) => x.chosen === i).length; });
      o['무응답'] = L.filter((x) => x.chosen == null).length;
      return o;
    });
    const s3 = [...new Set(all.map((x) => x.sno))].sort().map((sno) => {
      const L = all.filter((x) => x.sno === sno), a = anaAgg(L), o = { 학번: sno, 반: L[0].cls, 맞힌수: a.c, 문항수: a.n };
      const weak = [];
      unitNos.forEach((u) => { const ua = anaAgg(L.filter((x) => x.q.unit_no === u)), lv = level(ua.rate, ua.n, ANA.minStudent); o[`학습${u} 맞힘/받음`] = `${ua.c}/${ua.n}`; o[`학습${u} 판정`] = lv.t; if (lv.k === 'bad') weak.push(`학습 ${u}`); });
      o['보완 필요 학습'] = weak.join(', ');
      return o;
    });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(s1), '학습·소주제');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(s2), '문항별');
    const ws3 = XLSX.utils.json_to_sheet(s3);
    s3.forEach((_, i) => { const c = ws3[XLSX.utils.encode_cell({ r: i + 1, c: 0 })]; if (c) c.t = 's'; });
    XLSX.utils.book_append_sheet(wb, ws3, '학생별');
    const data = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([data], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    a.download = `성취분석_${R}회_${new Date().toISOString().slice(0, 10)}.xlsx`;
    document.body.appendChild(a); a.click(); a.remove();
  }

  // ---------- 결과: 회차별 상세 ----------
  async function initResults() {
    selRow($('res-round'), state.rounds.map((r) => r.round_no), state.round, (n) => `${n}회`, (n) => { state.round = n; initResults(); });
    if (state.resCls === undefined) state.resCls = state.cls;
    renderResClass();
    const seq = (state.resSeq = (state.resSeq || 0) + 1);
    const [res, stats] = await Promise.all([rpc('admin_results', { p_round: state.round }), rpc('admin_item_stats', { p_round: state.round })]);
    if (seq !== state.resSeq) return;   // 더 나중에 시작한 새로 고침이 있으면 이 결과는 버림(빠르게 여러 번 바꿀 때 옛 값으로 덮지 않게)
    state.results = res ? res.students : [];
    await Promise.all([loadAbsCats(state.round), loadRecog(state.round)]);
    state.stats = stats ? stats.items : [];
    await loadBasics();
    state.finalMap = {};
    if (lockedCount(state.round)) {
      const { data: fs } = await sb.from('final_scores').select('*').eq('round_no', state.round);
      state.finalMap = Object.fromEntries((fs || []).map((f) => [f.student_no, f]));
    }
    renderFinalCard();
    renderRecogCard();
    renderReviewCard();
    renderResults();
    renderStats();
  }
  function renderResClass() {
    const ordered = [...state.myClasses.filter((c) => c <= state.classCount).sort((a, b) => a - b), ...classList().filter((c) => !state.myClasses.includes(c))];
    selRow($('res-class'), [...ordered, 'all'], state.resCls, (c) => (c === 'all' ? '전체' : (state.myClasses.includes(c) ? `${c}반 ★` : `${c}반`)),
      (c) => { state.resCls = c; renderResClass(); renderFinalCard(); renderRecogCard(); renderResults(); });
  }
  $('res-search').addEventListener('input', () => renderResults());
  // ---------- 최종 마감(점수 확정) ----------
  function renderFinalCard() {
    const card = $('final-card'); card.innerHTML = '';
    const r = state.round, all = classList();
    if (state.resCls === 'all' || state.resCls === undefined) {
      // 전체 반: 반마다 확정 상태와 버튼
      const n = lockedCount(r);
      card.className = 'card stack' + (n === all.length ? ' final-on' : '');
      card.append(el('div', { class: 'row' },
        el('div', {}, el('h3', { style: 'margin:0' }, `${r}회 반별 최종 마감 · 확정 ${n}/${all.length}반`),
          el('div', { class: 'small muted' }, '반마다 정규 응시와 추가 응시가 끝나면 그 반을 확정하세요. 다른 반 시험이 진행 중이어도 확정할 수 있습니다.')),
        el('div', { class: 'spacer' }),
        n ? el('button', { class: 'btn', type: 'button', onclick: () => printFinal(all.filter((c) => isLocked(r, c))) }, `확정된 ${n}개 반 확정표 인쇄`) : null));
      card.append(el('div', { class: 'fin-grid' }, all.map((c) => {
        const f = finOf(r, c);
        return el('div', { class: 'fin-cell' + (f ? ' on' : '') },
          el('div', { class: 'fin-name' }, `${c}반`, state.myClasses.includes(c) ? ' ★' : ''),
          el('div', { class: 'sub', title: f ? `${fmtTime(f.finalized_at)} · ${f.finalized_email || ''}` : null }, f ? `확정 ${mdLabel(f.finalized_at)} ${hhmm(f.finalized_at)}` : '확정 전'),
          f ? el('button', { class: 'btn sm', type: 'button', onclick: () => unfinalize(c) }, '해제')
            : el('button', { class: 'btn sm primary', type: 'button', onclick: () => finalizeFlow(c) }, '확정…'));
      })));
      return;
    }
    const c = state.resCls, f = finOf(r, c);
    if (f) {
      card.className = 'card stack final-on';
      card.append(el('div', { class: 'row' },
        el('div', {}, el('h3', { style: 'margin:0' }, `${c}반 ${r}회 점수 확정됨`),
          el('div', { class: 'small muted' }, `${fmtTime(f.finalized_at)} · ${f.finalized_email || ''} · 이 반의 이 회차 점수는 더 바뀌지 않습니다(재응시·시간 조정·미응시 처리·회차 열기 잠김).`)),
        el('div', { class: 'spacer' }),
        el('div', { class: 'row', style: 'gap:8px;flex-wrap:nowrap' },
          el('button', { class: 'btn', type: 'button', onclick: () => unfinalize(c) }, '확정 해제'),
          el('button', { class: 'btn primary', type: 'button', onclick: () => printFinal([c]) }, '성적 확정표 인쇄'))));
    } else {
      card.className = 'card stack';
      card.append(el('div', { class: 'row' },
        el('div', {}, el('h3', { style: 'margin:0' }, `${c}반 ${r}회 최종 마감`),
          el('div', { class: 'small muted' }, '이 반의 정규 응시와 추가 응시가 끝나면 마감해 점수를 확정하세요. 끝까지 응시하지 않은 미응시 학생은 인정점(규정 제15조)이 들어갑니다.')),
        el('div', { class: 'spacer' }),
        el('button', { class: 'btn primary', type: 'button', onclick: () => finalizeFlow(c) }, '최종 마감(점수 확정)…')));
    }
  }
  async function finalizeFlow(c) {
    const r = state.round;
    const k = await rpc('admin_finalize_check', { p_round: r, p_class: c });
    if (!k) return;
    const block = [];
    if (k.session_open) block.push(`${c}반 ${r}회가 아직 열려 있습니다 — 수업 운영에서 닫으세요.`);
    if (k.makeup_open) block.push(`${c}반 추가 응시가 열려 있고, ${r}회를 아직 볼 학생이 있습니다 — 추가 응시를 닫은 뒤 확정하세요.`);
    if (k.in_progress.length) block.push(`아직 푸는 중: ${k.in_progress.join(', ')}`);
    if ((k.retake_uncategorized || []).length) block.push(`3차 응시를 봤는데 결시 사유가 '미분류'인 학생: ${k.retake_uncategorized.join(', ')} — 사유에 따라 90%/80%가 달라지니 결시 사유를 고르세요.`);
    if ((k.recog_missing || []).length) block.push(`인정점을 계산할 수 없는 학생(결시 사유 '미분류'): ${k.recog_missing.join(', ')} — 아래 인정점 표에서 결시 사유를 고르세요.`);
    if (k.no_record.length) block.push(`응시 기록도 미응시 처리도 없는 학생 ${k.no_record.length}명: ${k.no_record.join(', ')} — 미응시 체크하거나 응시하게 하세요.`);
    const etc = k.excluded.filter((x) => x.enrollment === '기타' && !x.note);
    const unc = k.uncategorized || [];
    const list = (title, items, cls) => el('div', { class: 'notice ' + cls }, el('strong', {}, title), el('ul', { style: 'margin:6px 0 0;padding-left:18px' }, items.map((t) => el('li', {}, t))));
    const nodes = [];
    if (block.length) nodes.push(list('먼저 해결해야 할 것', block, 'bad'));
    nodes.push(list('확정하면 이렇게 저장됩니다', [
      `응시: ${k.normal}명 (원점수 그대로)`,
      `추가 응시: ${k.makeup_taken}명 (2차 응시 원점수 × 90%${k.final_taken ? `, 3차 응시 ${k.final_taken}명은 인정결 × 90%·그 외 × 80%` : ''}, 미참여 점수 60점 보장)`,
      `끝까지 미응시 → 인정점(규정 제15조): ${k.base_applied.length}명${k.base_applied.length ? ' (' + k.base_applied.map((g) => `${g.student_no} ${g.point == null ? '사유 필요' : nfmt(g.point) + '점'}`).join(', ') + ')' : ''}`,
      `대상 아님(점수 없음): ${k.excluded.length}명${k.excluded.length ? ' (' + k.excluded.map((x) => `${x.student_no} ${x.enrollment}`).join(', ') + ')' : ''}`,
    ], 'good'));
    const warns = [];
    if (unc.length && !(k.recog_missing || []).length) warns.push(`결시 사유가 '미분류'인 학생 ${unc.length}명: ${unc.join(', ')} — 미응시 칸에서 사유를 골라 주세요.`);
    if (etc.length) warns.push(`학적 '기타'인데 사유 메모가 없는 학생: ${etc.map((x) => x.student_no).join(', ')}`);
    if (warns.length) nodes.push(list('확인 권장', warns, 'warn'));
    nodes.push(el('p', { class: 'small muted', style: 'margin:0' }, '확정하면 이 반의 이 회차는 재응시·시간 조정·미응시 처리·회차 열기가 잠깁니다. 다른 반에는 영향이 없습니다. 꼭 고쳐야 하면 사유를 적고 해제할 수 있으며, 기록이 남습니다.'));
    modal(`${c}반 ${r}회 최종 마감(점수 확정)`, nodes, [
      { text: '취소' },
      ...(block.length ? [] : [{ text: '확정', cls: 'primary', onClick: async () => {
        const x = await rpc('admin_finalize', { p_round: r, p_class: c });
        if (x && x.ok) { toast(`${c}반 ${r}회 점수를 확정했습니다 (${x.students}명).`); initResults(); }
      } }]),
    ]);
    $('modal-body').style.maxWidth = '720px';
  }
  function unfinalize(c) {
    const r = state.round;
    const reason = el('input', { type: 'text', placeholder: '예: 10315 기기 고장 확인되어 재응시 필요' });
    modal(`${c}반 ${r}회 확정 해제`, [
      el('p', {}, '확정을 풀면 이 반의 이 회차 점수를 다시 바꿀 수 있습니다. 해제 사유와 해제 전 점수는 기록에 남습니다. 고친 뒤 다시 확정하세요.'),
      el('div', { class: 'field' }, el('label', {}, '사유 (필수)'), reason),
    ], [
      { text: '취소' },
      { text: '확정 해제', cls: 'danger solid', onClick: async () => {
        if (!reason.value.trim()) { toast('사유를 적어 주세요.'); return false; }
        const x = await rpc('admin_unfinalize', { p_round: r, p_class: c, p_reason: reason.value.trim() });
        if (x && x.ok) { toast(`${c}반 ${r}회 확정을 해제했습니다.`); initResults(); }
      } },
    ]);
  }
  // 성적 확정표(반별 한 장): 확정된 점수 그대로
  async function printFinal(classes) {
    const r = state.round;
    const { data: rows } = await sb.from('final_scores').select('*').eq('round_no', r).order('student_no');
    const area = $('print-area'); area.innerHTML = '';
    const title = roundTitle(r);
    classes.filter((c) => isLocked(r, c)).forEach((c) => {
      const f = finOf(r, c);
      const list = (rows || []).filter((x) => x.class_no === c);
      if (!list.length) return;
      const act = list.filter((x) => !x.excluded && x.final_score != null);
      const avg = act.length ? fmtNum(act.reduce((a, x) => a + Number(x.final_score), 0) / act.length) : '-';
      area.append(el('div', { class: 'print-page final-sheet' },
        el('h2', {}, `${title} 성적 확정표 · ${c}반`),
        el('div', { class: 'meta' }, `확정 일시 ${fmtTime(f.finalized_at)}   ·   확정 ${f.finalized_email || ''}   ·   응시 대상 ${act.length}명   ·   평균 ${avg}점`),
        el('table', {},
          el('thead', {}, el('tr', {}, ['학번', '학적', '응시', '정답', '원점수', '결시 사유', '최종 점수', '산출 근거'].map((h) => el('th', {}, h)))),
          el('tbody', {}, list.map((x) => el('tr', {},
            el('td', {}, x.student_no), el('td', {}, x.enrollment || ''), el('td', {}, x.excluded ? '' : (x.taken ? '응시' : '미응시')),
            el('td', {}, x.taken ? `${x.correct}/${x.total}` : ''), el('td', {}, x.raw_score ?? ''), el('td', {}, x.absent ? (x.absent_category || '미분류') : ''),
            el('td', { class: 'fin' }, x.final_score == null ? '' : nfmt(x.final_score)), el('td', {}, fixDec(x.basis)))))),
        el('div', { class: 'sign' }, el('span', {}, '담당 교사 ____________________ (인)'), el('span', {}, '확인 ____________________ (인)'))));
    });
    window.print();
  }

  // ---------- 인정점(끝까지 미응시): 학업성적관리규정 1~3순위 기준점 × 결시 사유 비율 ----------
  const RANK_TEXT = {
    1: '1순위 · 같은 과목 다른 회차 최종 점수의 평균',
    2: '2순위 · 직전 학기 유사과목(컴퓨터시스템일반) 수행평가 평균',
    3: '3순위 · 이번 회차 나머지 학생 최종 점수의 평균',
  };
  const num = (v) => (v == null || v === '' ? null : Number(v));
  const nfmt = (v) => fmtNum(v);
  async function loadRecog(round) {
    const list = (await rpc('admin_recog', { p_round: round })) || [];
    state.recog = Object.fromEntries(list.map((g) => [g.student_no, g]));
  }
  const rankTag = (rank) => el('span', { class: 'tag t-rc', title: RANK_TEXT[rank] || '' }, `${rank}순위`);
  // 규정 제15조 1.가: 결시 사유 → 인정점 규칙
  const RULE_TEXT = { '90': '기준점 × 90% (인정결, 교과협의회)', '100': '기준점 × 100%', '80': '기준점 × 80%', low: '학년 최하점 − 1점', refuse: '미참여 점수 60점 (응시 거부)' };
  const ruleLabel = (g) => (g.override ? `기준점 × ${nfmt(g.ratio)}% (교사 지정)` : g.rule ? RULE_TEXT[g.rule] : '결시 사유를 고르면 정해짐');
  const recogRaw = (g) => Math.round(g.base * g.ratio) / 100;   // 기준점 × 비율(미참여 점수 60점 보장 전)
  const formula = (g) => (g.point == null ? '' : g.rule === 'refuse' && !g.override ? '미참여 점수'
    : g.override || g.rule !== 'low' ? `${nfmt(g.base)} × ${nfmt(g.ratio)}% = ${nfmt(recogRaw(g))}` + (recogRaw(g) < g.point ? ` → 미참여 점수 ${nfmt(g.point)}` : '')
    : `최하점 ${nfmt(g.low)} − 1 = ${nfmt(g.point)}`);
  // 결과 표 점수 칸(확정 전): 규정대로 계산한 인정점과 순위
  function recogCell(s) {
    const g = (state.recog || {})[s.student_no];
    if (!g) return el('span', { class: 'sub' }, '—');
    if (g.point == null) return [el('span', { class: 'badge warn' }, '결시 사유 필요'), el('div', { class: 'sub' }, '인정점 ', rankTag(g.rank), ` 기준점 ${nfmt(g.base)}`)];
    return [el('button', { class: 'linkish score makeup', type: 'button', title: '눌러서 근거 보기', onclick: () => recogModal(s.student_no) }, nfmt(g.point)),
      el('div', { class: 'sub' }, '인정점 ', g.override || (g.rule !== 'low' && g.rule !== 'refuse') ? rankTag(g.rank) : el('span', { class: 'tag t-rc' }, g.rule === 'refuse' ? '응시 거부' : '미인정'), ` ${formula(g)}`)];
  }
  function recogModal(sno) {
    const g = (state.recog || {})[sno];
    if (!g) return;
    const r = state.round;
    const over = el('input', { type: 'checkbox', checked: g.override ? true : null });
    const ratio = el('input', { type: 'number', min: '0', max: '100', step: '0.01', value: g.override ? g.ratio : '', placeholder: '예: 90', style: 'width:110px', disabled: g.override ? null : true });
    const out = el('strong', {}, '');
    const calc = () => {
      ratio.disabled = !over.checked;
      const v = num(ratio.value);
      const bs = (state.rounds.find((x) => x.round_no === r) || {}).base_score || 60, raw = g.base == null ? null : Math.round(g.base * v) / 100;
      out.textContent = !over.checked ? '' : v == null || v < 0 || v > 100 || g.base == null ? '' : `→ ${nfmt(g.base)} × ${nfmt(v)}% = ${nfmt(raw)}` + (raw < bs ? ` → 미참여 점수 ${bs}점` : '점');
    };
    over.addEventListener('change', calc); ratio.addEventListener('input', calc); calc();
    modal(`${sno} ${r}회 인정점`, [
      el('p', { class: 'small muted', style: 'margin-top:0' }, '학업성적관리규정 제15조: 아래 순서로 기준점을 정하고, 결시 사유에 따른 비율을 적용합니다(소수 셋째 자리에서 반올림).'),
      el('ol', { class: 'rank-list' }, [1, 2, 3].map((n) => el('li', { class: n === g.rank ? 'on' : '' }, RANK_TEXT[n].replace(/^\d순위 · /, ''), n === g.rank ? el('span', { class: 'tag t-rc' }, '적용') : null))),
      el('div', { class: 'notice good' },
        el('div', {}, el('strong', {}, `기준점 ${nfmt(g.base)}점`), ` · ${fixDec(g.detail)}`),
        el('div', { style: 'margin-top:4px' }, `결시 사유 ${g.category} → ${ruleLabel(g)}`),
        el('div', { style: 'margin-top:4px;font-size:1.15rem' }, el('strong', {}, g.point == null ? '인정점: 결시 사유를 먼저 고르세요' : `인정점 ${nfmt(g.point)}점`), g.point == null ? null : ` (${formula(g)})`),
        g.rank === 3 ? el('div', { class: 'small', style: 'margin-top:4px' }, '직전 학기 점수를 올리면 2순위로 바뀝니다(아래 "직전 학기 점수 올리기").') : null),
      el('div', { class: 'small muted', style: 'margin-top:10px' }, '기준: 인정결 90%(교과협의회, 규정 제14조 1.아.나) · 생리 인정결·질병결·기타결 80%(규정 제15조) — 60점 미만이면 미참여 점수 60점 · 미인정결 학년 최하점 − 1점(미참여 점수 보장 없음) · 응시 거부 60점(평가계획서 Ⅱ-3-라)'),
      el('div', { class: 'field', style: 'margin-top:12px' },
        el('label', { style: 'font-weight:400' }, over, ' 예외: 학업성적관리위원회 결정 등으로 비율을 직접 지정'),
        el('div', { class: 'row', style: 'gap:10px' }, ratio, '%', out)),
    ], [
      { text: '닫기' },
      { text: '저장', cls: 'primary', onClick: async () => {
        const v = over.checked ? num(ratio.value) : null;
        if (over.checked && (v == null || v < 0 || v > 100)) { toast('0~100 사이 비율을 넣으세요.'); return false; }
        if (!over.checked && !g.override) return;
        const { data, error } = await sb.rpc('admin_set_recog_ratio', { p_round: r, p_student_no: sno, p_ratio: v });
        if (error) { toast((error.message || '').includes('ROUND_FINALIZED') ? '점수가 확정된 반입니다. 확정을 해제한 뒤 바꾸세요.' : errMsg(error)); return false; }
        toast(`${sno} ${r}회 인정점 ${data.point == null ? '-' : nfmt(data.point) + '점'}${v == null ? ' (규정대로)' : ' (교사 지정)'}`);
        initResults();
      } },
    ]);
    $('modal-body').style.maxWidth = '640px';
  }
  function renderRecogCard() {
    const card = $('recog-card'); card.innerHTML = '';
    const c = state.resCls;
    const list = Object.values(state.recog || {}).filter((g) => c === 'all' || c === undefined || g.class_no === c);
    const need = list.filter((g) => g.point == null);
    card.append(el('div', { class: 'row' },
      el('div', {}, el('h3', { style: 'margin:0' }, `${state.round}회 인정점 · 끝까지 미응시 ${list.length}명`, need.length ? el('span', { class: 'badge warn', style: 'margin-left:8px' }, `결시 사유 필요 ${need.length}명`) : null),
        el('div', { class: 'small muted' }, '학업성적관리규정 제15조대로 순위·기준점·비율이 자동으로 정해집니다. 결시 사유만 고르면 인정점이 계산되고, 반을 확정하면 최종 점수가 됩니다.'))));
    if (list.length) {
      card.append(el('div', { class: 'table-wrap fit' }, el('table', { class: 'lean' },
        el('thead', {}, el('tr', {}, ['학번', '결시 사유', '순위', '기준점', '근거', '적용', '인정점', ''].map((h) => el('th', {}, h)))),
        el('tbody', {}, list.map((g) => {
          const locked = isLocked(state.round, g.class_no);
          return el('tr', {},
            el('td', { class: 'sno' }, g.student_no),
            el('td', {}, locked ? (g.category || '미분류') : absCatSelect({ student_no: g.student_no }, state.round, initResults)),
            ...((g.rule === 'low' || g.rule === 'refuse') && !g.override
              ? [el('td', { class: 'muted' }, '—'), el('td', { class: 'num muted' }, '—'), el('td', { class: 'small' }, g.rule === 'refuse' ? '출석했으나 응시 거부 · 평가계획서 Ⅱ-3-라' : `미인정결은 기준점을 쓰지 않음 · 학년 최하점 ${nfmt(g.low)}`)]
              : [el('td', {}, rankTag(g.rank)), el('td', { class: 'num' }, nfmt(g.base)), el('td', { class: 'small' }, fixDec(g.detail))]),
            el('td', { class: 'small' }, g.point == null ? el('span', { class: 'badge warn' }, '결시 사유 필요') : ruleLabel(g)),
            el('td', { class: 'num', style: 'font-weight:800;font-size:1.05rem' }, g.point == null ? '' : nfmt(g.point)),
            el('td', {}, locked ? el('span', { class: 'sub' }, '확정 🔒') : el('button', { class: 'btn sm', type: 'button', onclick: () => recogModal(g.student_no) }, '근거·예외')));
        })))));
    }
    card.append(el('div', { class: 'small muted', style: 'margin-top:8px' }, '2순위 기준점(직전 학기 컴퓨터시스템일반 점수)은 결과 → 대시보드의 "직전 학기 점수 올리기"에서 올립니다.'));
  }
  // 직전 학기 유사과목 수행평가 점수 올리기(2순위 기준점)
  function prevUploadBox(open) {
    const box = el('details', { class: 'prev-up' });
    const info = el('span', { class: 'sub', style: 'margin-left:8px' }, '');
    box.append(el('summary', {}, '직전 학기 점수 올리기 (2순위: 컴퓨터시스템일반 수행평가)', info));
    const body = el('div', { class: 'stack', style: 'margin-top:12px' });
    box.append(body);
    // 반별 현황: 반마다 올린 학생 수 / 명단 학생 수, 반을 누르면 학번별 기준점
    const status = el('div', { class: 'stack', style: 'gap:8px' });
    body.append(status);
    Promise.all([sb.from('prev_scores').select('student_no, score'), sb.from('students').select('student_no, class_no, excluded').order('student_no')]).then(([p, s]) => {
      const sc = new Map((p.data || []).map((x) => [x.student_no, x.score]));
      info.textContent = sc.size ? `올린 학생 ${sc.size}명` : '아직 없음';
      if (open && !sc.size) box.open = true;
      const studs = (s.data || []).filter((x) => !x.excluded);
      const classes = [...new Set(studs.map((x) => x.class_no))].sort((a, b) => a - b);
      if (!classes.length) return;
      const list = el('div', {});
      let cur = null;
      const show = (c) => {
        list.innerHTML = '';
        if (cur === c) { cur = null; return; }
        cur = c;
        const rows = studs.filter((x) => x.class_no === c);
        list.append(el('div', { class: 'table-wrap fit inner', style: 'max-height:320px' }, el('table', { class: 'lean' },
          el('thead', {}, el('tr', {}, el('th', {}, '학번'), el('th', { class: 'num' }, '직전 학기 기준점'))),
          el('tbody', {}, rows.map((x) => el('tr', {}, el('td', { class: 'sno' }, x.student_no),
            el('td', { class: 'num', style: 'font-weight:800' }, sc.has(x.student_no) ? nfmt(sc.get(x.student_no)) : el('span', { class: 'badge warn' }, '없음'))))))));
      };
      status.append(el('div', { class: 'small muted' }, '반별 현황 (반을 누르면 학번별 점수를 봅니다. 대상 아님 학생은 세지 않음)'),
        el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' }, classes.map((c) => {
          const all = studs.filter((x) => x.class_no === c), n = all.filter((x) => sc.has(x.student_no)).length;
          return el('button', { class: 'btn sm', type: 'button', onclick: () => show(c),
            style: n === all.length ? 'border-color:var(--good);color:var(--good)' : n ? 'border-color:var(--warn);color:var(--warn)' : '' }, `${c}반 ${n}/${all.length}`);
        })), list);
    });
    const file = el('input', { type: 'file', accept: '.xlsx,.xls,.csv' });
    const prev = el('div', {});
    body.append(
      el('div', { class: 'small muted' }, '나이스에서 받은 1학기 컴퓨터시스템일반 수행평가 파일(반/번호·성명·영역별 점수·합계)을 고치지 말고 그대로 올리세요. 전교생이 들어 있어도 됩니다. 명단에 있는 학생만 저장하며, 성명은 확인용으로 화면에만 보이고 저장하지 않습니다. 같은 학번을 다시 올리면 새 값으로 바뀝니다.'),
      el('div', { class: 'row', style: 'gap:8px' },
        el('button', { class: 'btn', type: 'button', onclick: prevTemplate }, '서식 받기(엑셀)'), file),
      prev);
    file.addEventListener('change', async () => {
      const f = file.files[0]; if (!f) return;
      const buf = await f.arrayBuffer();
      let wb;
      try { wb = XLSX.read(buf, { type: 'array' }); }
      catch (e) {   // 옛 .xls 형식은 전체판 라이브러리가 필요 — 그때만 불러옴
        await new Promise((ok, no) => { const sc = document.createElement('script'); sc.src = 'vendor/xlsx.full.min.js'; sc.onload = ok; sc.onerror = no; document.head.append(sc); });
        try { wb = XLSX.read(buf, { type: 'array' }); } catch (e2) { prev.innerHTML = ''; prev.append(el('div', { class: 'notice bad' }, '파일을 읽지 못했습니다. 엑셀에서 열어 .xlsx로 다시 저장해 올려 보세요.')); return; }
      }
      const neis = neisParse(wb);
      if (neis) { neisPreview(prev, neis, file); return; }
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
      prevPreview(prev, rows, file);
    });
    return box;
  }
  async function prevTemplate() {
    // 2·3순위인(다른 회차 점수가 없는) 끝까지 미응시 학생의 학번을 미리 채움
    const all = await Promise.all(state.rounds.map((r) => rpc('admin_recog', { p_round: r.round_no })));
    const snos = [...new Set(all.flat().filter((g) => g && g.rank >= 2).map((g) => g.student_no))].sort();
    const rows = (snos.length ? snos : ['']).map((s) => ({ 학번: s, 영역1: '', 영역2: '', 영역3: '', 평균: '' }));
    const ws = XLSX.utils.json_to_sheet(rows);
    rows.forEach((_, i) => { const c = ws[XLSX.utils.encode_cell({ r: i + 1, c: 0 })]; if (c) c.t = 's'; });
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, '직전학기');
    const data = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([data], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    a.download = '직전학기_유사과목_수행평가_서식.xlsx';
    document.body.appendChild(a); a.click(); a.remove();
    toast(snos.length ? `2·3순위 학생 ${snos.length}명의 학번을 채웠습니다. 영역 이름은 바꿔도 됩니다.` : '해당 학생이 없어 빈 서식을 받았습니다.');
  }
  // 나이스 수행평가 파일: '반/번호' 머리글 줄을 찾아 읽음(모든 시트, 반마다 반복되는 머리글·제목 줄은 건너뜀)
  function neisParse(wb) {
    const clean = (v) => String(v == null ? '' : v).replace(/\s*\n\s*/g, '').replace(/\s+/g, ' ').trim();
    let cols = null; const rows = [];
    for (const name of wb.SheetNames) {
      const aoa = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: '', raw: false });
      for (const line of aoa) {
        const cells = line.map(clean);
        const iBn = cells.findIndex((c) => /^반\s*\/\s*번호$/.test(c));
        if (iBn >= 0) {   // 머리글 줄
          const areas = [];
          cells.forEach((c, i) => {
            const m = c.match(/만점\s*([\d.]+)\s*,\s*([\d.]+)\s*%/);
            if (m) areas.push({ i, name: c.replace(/\(?\s*만점.*$/, '').trim() || `영역${areas.length + 1}`, full: Number(m[1]), wt: Number(m[2]) });
          });
          cols = { bn: iBn, name: cells.findIndex((c) => /^성\s*명$/.test(c)), sum: cells.findIndex((c) => /^합\s*계$/.test(c)), note: cells.findIndex((c) => /^비\s*고$/.test(c)), areas };
          continue;
        }
        if (!cols || !cols.areas.length) continue;
        const m = (cells[cols.bn] || '').match(/^(\d{1,2})\s*[/\-.]\s*(\d{1,2})$/);
        if (!m) continue;
        rows.push({ sno: `1${String(Number(m[1])).padStart(2, '0')}${String(Number(m[2])).padStart(2, '0')}`, ban: cells[cols.bn],
          name: cols.name >= 0 ? cells[cols.name] : '', scores: cols.areas.map((a) => cells[a.i]),
          sum: cols.sum >= 0 ? cells[cols.sum] : '', note: cols.note >= 0 ? cells[cols.note] : '', areas: cols.areas });
      }
    }
    return rows.length ? rows : null;
  }
  async function neisPreview(box, rows, file) {
    box.innerHTML = '';
    const isNum = (v) => String(v).trim() !== '' && !isNaN(Number(String(v).replace(/,/g, '')));
    const N = (v) => Number(String(v).replace(/,/g, ''));
    const { data: st } = await sb.from('students').select('student_no, class_no, enrollment, excluded');
    const stu = new Map((st || []).map((s) => [s.student_no, s]));
    const known = new Set(stu.keys());
    const CHG = (n) => ((n || '').match(/전출|자퇴|위탁|휴학/) || [])[0] || '';   // 나이스 비고의 학적변동
    const data = rows.map((r) => {
      let v = null, why = '';
      if (r.scores.some((x) => !isNum(x))) why = CHG(r.note) || '영역 점수 빈칸';   // 비고(자퇴·전출 등)가 있으면 그 사유로
      else {
        const ws = r.areas.reduce((s, a) => s + a.wt, 0);
        v = Math.round(r.areas.reduce((s, a, k) => s + (N(r.scores[k]) / (a.full || 100)) * 100 * a.wt, 0) / ws * 100) / 100;
        const raw = r.scores.reduce((t, x) => t + N(x), 0);   // 나이스 '합계'가 원점수 단순 합(200점 만점)인 경우도 있음
        if (isNum(r.sum) && Math.abs(N(r.sum) - v) > 0.05 && Math.abs(N(r.sum) - raw) > 0.05) why = `합계(${r.sum})가 영역 점수와 맞지 않음`;
        else if (v < 0 || v > 100) why = '0~100 벗어남';
      }
      return { ...r, v, why, known: known.has(r.sno), chg: CHG(r.note), cur: (stu.get(r.sno) || {}).enrollment || '재학' };
    });
    const mine = data.filter((x) => x.known);
    const ok = mine.filter((x) => !x.why);
    const bad = mine.filter((x) => x.why);
    const a0 = rows[0].areas;
    // 학적변동 대조: 1학기 비고(전출·자퇴)와 지금 학적이 다르면 알림 — 반영은 교사가 버튼으로
    const todo = mine.filter((x) => x.chg && x.cur === '재학');
    const odd = mine.filter((x) => !x.chg && x.cur !== '재학');
    const applyChg = async (list) => {
      for (const x of list) {
        const { data, error } = await sb.from('students').update({ enrollment: x.chg, note: `1학기 나이스 비고: ${x.chg}` }).eq('student_no', x.sno).select('excluded').single();
        if (error) { toast(`${x.sno} 학적을 바꾸지 못했습니다.`); return false; }
        if (data.excluded) await clearAbsences(x.sno, (stu.get(x.sno) || {}).class_no);
        x.cur = x.chg;
      }
      return true;
    };
    if (todo.length || odd.length) {
      const sec = el('div', { class: 'notice warn', style: 'margin-bottom:8px' });
      sec.append(el('div', { style: 'font-weight:700;margin-bottom:6px' }, '학적변동 확인 (1학기 나이스 비고 ↔ 지금 사이트 학적)'));
      todo.forEach((x) => sec.append(el('div', { class: 'row', style: 'gap:8px;margin:4px 0' },
        el('span', {}, `${x.sno} ${x.name}: 1학기 비고 '${x.chg}' — 지금 '재학'(응시 대상)`),
        el('button', { class: 'btn sm', type: 'button', onclick: async () => {
          if (!(await confirmBox(`${x.sno} 학적: ${x.chg}`, `학적을 '${x.chg}'(으)로 바꾸고 응시 대상에서 뺍니다. 마감 전 회차의 미응시 기록도 지워집니다.`, '바꾸기'))) return;
          if (await applyChg([x])) { toast(`${x.sno} 학적 ${x.chg} · 응시 대상 아님`); neisPreview(box, rows, file); }
        } }, `'${x.chg}'(으)로 바꾸기`))));
      if (todo.length > 1) sec.append(el('div', { class: 'row', style: 'margin-top:6px' }, el('button', { class: 'btn sm', type: 'button', onclick: async () => {
        if (!(await confirmBox('학적변동 모두 반영', `${todo.map((x) => `${x.sno}(${x.chg})`).join(', ')} — ${todo.length}명을 응시 대상에서 뺍니다. 마감 전 회차의 미응시 기록도 지워집니다.`, '모두 바꾸기'))) return;
        if (await applyChg(todo)) { toast(`${todo.length}명 학적 반영`); neisPreview(box, rows, file); }
      } }, `${todo.length}명 모두 반영`)));
      odd.forEach((x) => sec.append(el('div', { class: 'small', style: 'margin:4px 0' }, `${x.sno} ${x.name}: 지금 '${x.cur}'(응시 대상 아님)인데 1학기 비고는 없음 — 2학기 변동이면 그대로 두세요.`)));
      box.append(sec);
    }
    box.append(el('div', { class: 'notice', style: 'margin-bottom:8px' },
      `파일 ${data.length}명 중 이 사이트 명단에 있는 학생 ${mine.length}명을 읽었습니다. 기준점 = ${a0.map((a) => `${a.name}(만점 ${a.full}, ${a.wt}%)`).join(' + ')} → 100점 환산 합계. 성명은 확인용이며 저장하지 않습니다.`));
    box.append(el('div', { class: 'table-wrap fit inner', style: 'max-height:360px;overflow:auto' }, el('table', { class: 'lean' },
      el('thead', {}, el('tr', {}, el('th', {}, '반/번호'), el('th', {}, '성명'), el('th', {}, '→ 학번'),
        ...a0.map((a) => el('th', { class: 'num' }, a.name)), el('th', { class: 'num' }, '파일 합계'), el('th', { class: 'num' }, '기준점'), el('th', {}, '1학기 비고'), el('th', {}, '지금 학적'))),
      el('tbody', {}, mine.map((x) => el('tr', {}, el('td', {}, x.ban), el('td', {}, x.name), el('td', { class: 'sno' }, x.sno),
        ...x.scores.map((s) => el('td', { class: 'num' }, s)), el('td', { class: 'num' }, x.sum),
        el('td', { class: 'num', style: 'font-weight:800' }, x.why ? el('span', { class: 'badge warn' }, x.why) : nfmt(x.v)),
        el('td', {}, x.note), el('td', {}, x.cur === '재학' ? x.cur : el('span', { class: 'badge' }, x.cur))))))));
    if (bad.length) {
      const byChg = bad.filter((x) => x.why === x.chg && x.chg), need = bad.filter((x) => !(x.why === x.chg && x.chg));
      const grp = {}; byChg.forEach((x) => { (grp[x.chg] = grp[x.chg] || []).push(x.sno); });
      box.append(el('div', { class: 'notice warn', style: 'margin-top:8px' }, `올리지 않는 ${bad.length}명`,
        byChg.length ? el('div', { class: 'small', style: 'margin-top:4px' }, '학적변동: ' + Object.entries(grp).map(([k, v]) => `${k} ${v.length}명(${v.join(', ')})`).join(' / ')) : null,
        need.length ? el('div', { style: 'margin-top:4px;font-weight:700' }, '확인 필요: ' + need.map((x) => `${x.sno}(${x.why})`).join(', ')) : null));
    }
    box.append(el('div', { class: 'row', style: 'margin-top:10px' }, el('div', { class: 'spacer' }),
      el('button', { class: 'btn primary', type: 'button', disabled: ok.length ? null : true, onclick: async () => {
        const payload = ok.map((x) => ({ student_no: x.sno, score: x.v,
          detail: { 방식: '나이스 파일(반영비율 적용 100점 환산 합계)', 영역: Object.fromEntries(x.areas.map((a, k) => [`${a.name}(만점 ${a.full}, ${a.wt}%)`, N(x.scores[k])])) } }));
        const res = await rpc('admin_upload_prev_scores', { p_rows: payload });
        if (!res) return;
        toast(`직전 학기 점수 ${res.saved}명 저장`);
        file.value = ''; box.innerHTML = ''; openResults();
      } }, `${ok.length}명 저장`)));
  }
  function prevPreview(box, rows, file) {
    box.innerHTML = '';
    if (!rows.length) { box.append(el('div', { class: 'notice bad' }, '읽을 줄이 없습니다.')); return; }
    const keys = Object.keys(rows[0]);
    const kSno = keys.find((k) => /학번/.test(k)) || keys[0];
    const kAvg = keys.find((k) => /평균/.test(k));
    const areas = keys.filter((k) => k !== kSno && k !== kAvg && rows.some((r) => String(r[k]).trim() !== ''));
    const isNum = (v) => String(v).trim() !== '' && !isNaN(Number(v));
    const useAvg = kAvg && rows.some((r) => isNum(r[kAvg]));
    // 영역별 만점·반영비율(영역 점수로 계산할 때만)
    const full = {}, wt = {};
    const mode = el('select', {}, el('option', { value: 'simple' }, '단순 평균 (규정 예시: 영역 점수의 평균)'), el('option', { value: 'weight' }, '반영비율로 가중 평균'));
    const setup = el('div', { class: 'row', style: 'gap:12px;flex-wrap:wrap' });
    const out = el('div', {});
    const calc = (r) => {
      if (useAvg) return isNum(r[kAvg]) ? Number(r[kAvg]) : null;
      const xs = areas.filter((a) => isNum(r[a]));
      if (!xs.length) return null;
      const conv = (a) => (Number(r[a]) / (num(full[a].value) || 100)) * 100;
      if (mode.value === 'weight') {
        const ws = xs.reduce((s, a) => s + (num(wt[a].value) || 0), 0);
        return ws ? xs.reduce((s, a) => s + conv(a) * (num(wt[a].value) || 0), 0) / ws : null;
      }
      return xs.reduce((s, a) => s + conv(a), 0) / xs.length;
    };
    const draw = () => {
      out.innerHTML = '';
      const data = rows.map((r) => ({ sno: String(r[kSno]).replace(/\D/g, ''), r, v: calc(r) })).filter((x) => x.sno);
      const ok = data.filter((x) => x.v != null && x.v >= 0 && x.v <= 100);
      const bad = data.filter((x) => !(x.v != null && x.v >= 0 && x.v <= 100));
      out.append(el('div', { class: 'table-wrap fit inner', style: 'max-height:320px;overflow:auto' }, el('table', { class: 'lean' },
        el('thead', {}, el('tr', {}, el('th', {}, '학번'), ...(useAvg ? [] : areas.map((a) => el('th', { class: 'num' }, a))), el('th', { class: 'num' }, '기준점(평균)'))),
        el('tbody', {}, data.map((x) => el('tr', {}, el('td', { class: 'sno' }, x.sno), ...(useAvg ? [] : areas.map((a) => el('td', { class: 'num' }, String(x.r[a])))),
          el('td', { class: 'num', style: 'font-weight:800' }, x.v == null ? el('span', { class: 'badge warn' }, '점수 없음') : nfmt(x.v))))))));
      if (bad.length) out.append(el('div', { class: 'notice warn', style: 'margin-top:8px' }, `점수가 없거나 0~100을 벗어난 ${bad.length}줄은 올리지 않습니다: ${bad.map((x) => x.sno).join(', ')}`));
      out.append(el('div', { class: 'row', style: 'margin-top:10px' }, el('div', { class: 'spacer' }),
        el('button', { class: 'btn primary', type: 'button', disabled: ok.length ? null : true, onclick: async () => {
          const payload = ok.map((x) => ({ student_no: x.sno, score: Math.round(x.v * 100) / 100,
            detail: useAvg ? { 방식: '평균 열' } : { 방식: mode.value === 'weight' ? '반영비율 가중 평균' : '단순 평균', 영역: Object.fromEntries(areas.filter((a) => isNum(x.r[a])).map((a) => [a, Number(x.r[a])])) } }));
          const res = await rpc('admin_upload_prev_scores', { p_rows: payload });
          if (!res) return;
          toast(`직전 학기 점수 ${res.saved}명 저장`);
          if (res.unknown && res.unknown.length) modal('등록되지 않은 학번', [el('p', {}, `학생 명단에 없는 학번이라 건너뛰었습니다: ${res.unknown.join(', ')}`)]);
          file.value = ''; openResults();
        } }, `${ok.length}명 올리기`)));
    };
    if (!useAvg) {
      if (!areas.length) { box.append(el('div', { class: 'notice bad' }, '영역 점수 열이나 "평균" 열을 찾지 못했습니다. 서식을 받아 채워 주세요.')); return; }
      areas.forEach((a) => {
        full[a] = el('input', { type: 'number', min: '1', value: '100', style: 'width:70px' });
        wt[a] = el('input', { type: 'number', min: '0', value: String(Math.round(100 / areas.length)), style: 'width:70px' });
        full[a].addEventListener('input', draw); wt[a].addEventListener('input', draw);
      });
      const drawSetup = () => {
        setup.innerHTML = '';
        areas.forEach((a) => setup.append(el('div', { class: 'field' }, el('label', {}, a),
          el('div', { class: 'row', style: 'gap:4px' }, '만점', full[a], mode.value === 'weight' ? ['반영', wt[a], '%'] : null))));
      };
      mode.addEventListener('change', () => { drawSetup(); draw(); });
      drawSetup();
      box.append(el('div', { class: 'field' }, el('label', {}, '계산 방식'), mode), setup,
        el('div', { class: 'small muted' }, '만점이 100이 아닌 영역은 만점을 바꾸면 100점으로 환산해 평균합니다.'));
    } else {
      box.append(el('div', { class: 'small muted' }, `"${kAvg}" 열의 값을 그대로 기준점으로 씁니다.`));
    }
    box.append(out);
    draw();
  }

  function renderReviewCard() {
    const r = state.rounds.find((x) => x.round_no === state.round);
    const card = $('review-card'); card.innerHTML = '';
    const on = r && r.review_released;
    card.append(
      el('div', { class: 'row' },
        el('div', {}, el('h3', { style: 'margin:0' }, '오답 공개'),
          el('div', { class: 'small muted' }, on ? '공개 중: 학생이 내 20문항·내 답·정답을 볼 수 있습니다.' : '비공개: 추가 응시가 모두 끝난 뒤 한 번 공개하세요. 점수는 반별로 회차를 닫을 때 이미 공개됩니다.')),
        el('div', { class: 'spacer' }),
        el('button', { class: 'btn ' + (on ? '' : 'primary'), type: 'button', onclick: async () => {
          if (!on) {
            const open = (await sb.from('class_sessions').select('class_no').eq('round_no', state.round).eq('is_open', true)).data || [];
            const msg = open.length ? `아직 열린 반이 있습니다(${open.map((x) => x.class_no).join(', ')}반). 응시 중에 정답이 공개됩니다. 그래도 공개할까요?` : '모든 학생에게 이 회차의 문항·내 답·정답을 공개합니다. 남은 응시가 없는지 확인하셨나요?';
            if (!(await confirmBox('오답 공개', msg, '공개', open.length > 0))) return;
          }
          if (await rpc('admin_set_review', { p_round: state.round, p_released: !on })) { await loadBasics(); renderReviewCard(); }
        } }, on ? '공개 취소' : '오답 공개')));
  }
  function filteredResults() {
    const c = state.resCls;
    return (state.results || []).filter((s) => c === 'all' || c === undefined || s.class_no === c);
  }
  const hasFlags = (s) => s.leaves > 0 || s.blocked > 0 || s.device_conflicts > 0 || s.answers_after_return > 0;
  const RES_FILTERS = [
    ['', '전체', () => true],
    ['submitted', '제출', (s) => !s.excluded && s.status === 'submitted'],
    ['none', '아직 응시 안 함', (s) => !s.excluded && s.status === 'none'],
    ['absent', '미응시 처리', (s) => s.absent],
    ['flag', '감독 기록 있음', hasFlags],
    ['excluded', '대상 아님', (s) => s.excluded],
  ];
  function resultStatus(s) {
    if (s.excluded) return badge('', '대상 아님', s.note || null);
    if (s.status === 'submitted') {
      const why = s.submit_reason === 'timeout' ? '(시간 끝)' : s.submit_reason === 'closed' ? '(마감)' : '';
      return badge('good', '제출' + why);
    }
    return ({ none: badge('', '응시 안 함'), ready: badge('primary', '입장(시작 전)'), in_progress: badge('primary', '응시 중') })[s.status] || badge('', s.status);
  }
  const hhmm = (ts) => (ts ? new Date(ts).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false }) : '');
  const mdLabel = (ts) => (ts ? new Date(ts).toLocaleDateString('ko-KR', { month: 'numeric', day: 'numeric' }) : '');
  const secText = (n) => (n >= 60 ? `${Math.floor(n / 60)}분 ${n % 60}초` : `${n}초`);
  function renderResults() {
    const rows = filteredResults();
    const active = rows.filter((s) => !s.excluded);
    const done = active.filter((s) => s.status === 'submitted');
    const lk = (s) => isLocked(state.round, s.class_no);
    const finalOf = (s) => (lk(s) ? ((state.finalMap[s.student_no] || {}).final_score ?? null) : s.final_score);
    const scored = active.filter((s) => finalOf(s) != null);
    const avg = scored.length ? fmtNum(scored.reduce((a, s) => a + finalOf(s), 0) / scored.length) : '-';
    const k = (label, v) => el('div', { class: 'kpi' }, el('div', { class: 'v' }, v), el('div', { class: 'k' }, label));
    $('res-kpis').innerHTML = '';
    $('res-kpis').append(k('응시 대상', active.length), k('제출', `${done.length}/${active.length}`), k('평균 최종 점수', avg),
      k('미응시 처리', active.filter((s) => s.absent).length), k('감독 기록 있는 학생', done.filter(hasFlags).length));
    if (!RES_FILTERS.some((f) => f[0] === state.resFilter)) state.resFilter = '';
    const fbox = $('res-filter'); fbox.innerHTML = '';
    RES_FILTERS.forEach(([key, label, fn]) => {
      const n = rows.filter(fn).length;
      if (key === 'excluded' && !n) return;
      fbox.append(el('button', { type: 'button', class: state.resFilter === key ? 'on' : '', 'aria-pressed': String(state.resFilter === key),
        onclick: () => { state.resFilter = key; renderResults(); } }, label, el('span', { class: 'n' }, n)));
    });
    const q = $('res-search').value.replace(/\D/g, '');
    const fn = RES_FILTERS.find((f) => f[0] === state.resFilter)[2];
    const shown = rows.filter((s) => fn(s) && (!q || s.student_no.includes(q)));
    const body = $('res-body'); body.innerHTML = '';
    if (!shown.length) body.append(el('tr', {}, el('td', { colspan: 8, class: 'muted', style: 'text-align:center;padding:28px' }, '해당하는 학생이 없습니다.')));
    const multiDay = new Set(shown.filter((s) => s.submitted_at).map((s) => mdLabel(s.submitted_at))).size > 1;
    const grouped = state.resCls === 'all';
    let lastCls = null;
    shown.forEach((s) => {
      if (grouped && s.class_no !== lastCls) {
        lastCls = s.class_no;
        const cl = shown.filter((x) => x.class_no === s.class_no && !x.excluded);
        body.append(el('tr', { class: 'grp-d' }, el('td', { colspan: 8 }, `${s.class_no}반`, el('span', { class: 'sub', style: 'margin-left:10px;font-weight:600' }, `대상 ${cl.length}명 · 제출 ${cl.filter((x) => x.status === 'submitted').length}명`))));
      }
      const flags = [];
      if (s.leaves) flags.push(badge('bad', `이탈 ${s.leaves}회${s.away_seconds ? ' · ' + secText(s.away_seconds) : ''}`, '시험 화면을 벗어난 횟수와 벗어나 있던 시간의 합'));
      if (s.blocked) flags.push(badge('bad', `차단 ${s.blocked}`, '복사·붙여넣기·우클릭·인쇄·단축키 시도'));
      if (s.answers_after_return) flags.push(badge('warn', `복귀 직후 답 ${s.answers_after_return}`, '이탈에서 돌아와 20초 안에 고른 답의 수'));
      if (s.device_conflicts) flags.push(badge('bad', `다른 기기 ${s.device_conflicts}`, '다른 기기로 접속을 시도함'));
      (s.adjust || []).forEach((a) => flags.push(badge('primary', `${a.kind === 'restore' ? '시간 복구' : '시간 연장'} ${Math.round(a.seconds / 60)}분`, a.reason)));
      if (s.status !== 'none' && s.lockdown) flags.push(badge('good', '잠금', '테스트 응시 잠금 모드로 응시'));
      const locked = lk(s);
      const fz = locked ? state.finalMap[s.student_no] : null;
      let scoreCell;
      if (fz && fz.final_score != null && !fz.taken) {
        const m = /인정점 (\d)순위/.exec(fz.basis || '');
        scoreCell = [el('div', { class: 'score makeup', title: fixDec(fz.basis) }, nfmt(fz.final_score)), el('div', { class: 'sub', title: fixDec(fz.basis) }, '인정점 ', m ? rankTag(Number(m[1])) : el('span', { class: 'tag t-rc' }, (fz.basis || '').includes('미인정') ? '미인정' : (fz.basis || '').includes('응시 거부') ? '응시 거부' : '미참여 점수'))];
      }
      else if (fz && fz.final_score != null) scoreCell = [el('div', { class: 'score' + (fz.absent && fz.final_score !== fz.raw_score ? ' makeup' : '') }, nfmt(fz.final_score)),
        el('div', { class: 'sub' }, (fz.absent ? `원점수 ${fz.raw_score} · ` : '') + `정답 ${fz.correct}/${fz.total}`)];
      else if (s.final_score != null) scoreCell = [el('div', { class: 'score' + (s.absent && s.final_score !== s.score ? ' makeup' : '') }, nfmt(s.final_score)),
        el('div', { class: 'sub' }, (s.absent ? `${s.final_retake ? '3차 응시' : '2차 응시'} · 원점수 ${s.score} · ` : '') + `정답 ${s.correct}/${s.total}`)];
      else if (!s.excluded && s.absent) scoreCell = recogCell(s);
      else scoreCell = el('span', { class: 'sub' }, '—');
      const acts = el('div', { class: 'acts' });
      if (s.attempt_id && s.status !== 'none') acts.append(el('button', { class: 'btn sm', type: 'button', onclick: () => showDetail(s.attempt_id, s.student_no) }, '상세'));
      if (s.status !== 'none' && !locked) acts.append(el('button', { class: 'btn sm danger', type: 'button', onclick: () => resetAttempt(state.round, s.student_no, initResults) }, '재응시'));
      body.append(el('tr', { class: s.excluded ? 'dim' : '' },
        el('td', { class: 'sno' }, s.student_no),
        el('td', {}, enrollSelect(s, () => { renderResults(); initResults(); })),
        el('td', {}, resultStatus(s)),
        el('td', {}, absentBox(s, initResults)),
        el('td', { class: 'num' }, scoreCell),
        el('td', {}, s.submitted_at ? [el('div', { style: 'font-variant-numeric:tabular-nums' }, hhmm(s.submitted_at)), multiDay ? el('div', { class: 'sub' }, mdLabel(s.submitted_at)) : null] : ''),
        el('td', {}, flags.length ? el('div', { class: 'flags' }, flags) : (s.status === 'submitted' ? el('span', { class: 'sub' }, '기록 없음') : '')),
        el('td', {}, acts)));
    });
  }
  // 미응시 처리 체크 칸(수업 운영·결과 공용). 대상 아님(학적)인 학생은 학적을 재학으로 바꿔야 체크할 수 있음
  function absentBox(s, after) {
    if (s.excluded) {
      return el('span', { class: 'sub', title: '응시 대상이 아니라 미응시 처리를 할 수 없습니다. 대상이 맞다면 학적을 재학으로 바꾸세요(수업 운영의 학적 칸 또는 학생·코드 화면).' }, '학적 변경 후 가능');
    }
    if (isLocked(state.round, s.class_no || state.cls)) {
      const tip = '점수가 확정되어 바꿀 수 없습니다. 결과 → 회차별 상세에서 이 반 확정을 해제하면 바꿀 수 있습니다.';
      const cat = s.absent ? ((state.absCat || {})[s.student_no] || {}).category || '미분류' : '';
      return s.absent ? el('span', { class: 'badge warn', title: tip }, `미응시 · ${cat} 🔒`) : el('span', { class: 'sub', title: tip }, '— 🔒');
    }
    const chk = el('input', { type: 'checkbox', checked: s.absent ? true : null });
    chk.addEventListener('change', () => setAbsent(s, chk.checked, after, undefined, chk));
    const lab = el('label', { style: 'font-weight:400;margin:0;white-space:nowrap', title: s.absent ? '지각 등으로 정규 시간에 응시할 학생이었다면 체크를 풀어 원점수로 인정하세요.' : '체크하면 미응시 처리(이후 추가 응시하면 원점수의 90%, 3차 응시는 결시 사유에 따라 80%)' }, chk);
    if (!s.absent) return lab;
    return el('div', { class: 'row', style: 'gap:6px;flex-wrap:nowrap' }, lab, absCatSelect(s, state.round, after));
  }
  // 미응시 처리·해제: 점수가 어떻게 바뀌는지 보여 주고, 사유를 받아 기록(교사가 직접 판단)
  function setAbsent(s, on, after, round, chk) {
    const r = round || state.round, cls = s.class_no || state.cls;
    const rd = state.rounds.find((x) => x.round_no === r) || { base_score: 60 };
    const raw = s.status === 'submitted' ? s.score : null;
    const mk = (v) => Math.max(rd.base_score, Math.round(v * 90) / 100);
    let change;
    if (on) change = raw != null ? `지금 ${raw}점 → 미응시 처리하면 ${mk(raw)}점 (원점수의 90%, 3차 응시이고 인정결이 아니면 80%)` : '아직 응시 기록이 없습니다. 추가 응시에도 응시하지 않으면 확정할 때 인정점(규정 제15조: 순위별 기준점 × 결시 사유 비율)이 들어갑니다.';
    else change = raw != null ? `지금 ${mk(raw)}점 (원점수 ${raw}점의 90%) → 해제하면 ${raw}점 (원점수 그대로)` : '응시 기록이 없는 학생입니다. 해제하면 응시 기록도 미응시 처리도 없어 그 반을 확정할 수 없습니다. 응시하게 하거나 다시 체크하세요.';
    const reason = el('input', { type: 'text', placeholder: on ? '메모(선택) 예: 12/2 감기, 진단서 제출' : '예: 지각 — 정규 시간 응시 대상이었음' });
    const cat = el('select', {}, el('option', { value: '' }, '결시 사유를 고르세요'), ABS_CATS.map((v) => el('option', { value: v }, v)));
    modal(`${s.student_no} ${r}회 미응시 ${on ? '처리' : '해제'}`, [
      el('div', { class: 'notice ' + (on ? 'warn' : 'good') }, el('strong', {}, change)),
      on ? null : el('p', { class: 'small muted', style: 'margin:8px 0 0' }, '지각 등으로 원래 정규 시간에 응시할 학생이었다면 해제해서 원점수로 인정하세요. 추가 응시에 응시한 기록은 그대로 두고 점수만 원점수가 됩니다.'),
      on ? el('div', { class: 'field', style: 'margin-top:12px' }, el('label', {}, '결시 사유 (필수)'), cat) : null,
      el('div', { class: 'field', style: 'margin-top:12px' }, el('label', {}, on ? '메모 (선택)' : '해제 사유 (필수, 기록에 남음)'), reason),
    ], [
      { text: '취소', onClick: () => { if (chk) chk.checked = !on; } },
      { text: on ? '미응시 처리' : '미응시 해제', cls: 'primary', onClick: async () => {
        if (on && !cat.value) { toast('결시 사유를 고르세요.'); return false; }
        if (!on && !reason.value.trim()) { toast('해제 사유를 적어 주세요.'); return false; }
        const { data, error } = await sb.rpc('admin_set_absent', { p_round: r, p_student_no: s.student_no, p_on: on, p_reason: reason.value.trim(), p_category: on ? cat.value : null });
        if (error) {
          if ((error.message || '').includes('ROUND_FINALIZED')) {
            modal('바꿀 수 없습니다', [el('p', {}, `${cls}반 ${r}회는 점수가 확정되어 미응시 처리를 바꿀 수 없습니다.`),
              el('p', {}, el('strong', {}, `결과 → 회차별 상세 → ${r}회 → ${cls}반`), '에서 ', el('strong', {}, '확정 해제'), '(사유 입력)를 한 뒤 다시 바꾸고, 다 고치면 다시 확정하세요.')]);
            return false;
          }
          toast(errMsg(error)); after(); return;
        }
        toast(on ? `${s.student_no} ${r}회 미응시 처리` : `${s.student_no} ${r}회 미응시 해제${data && data.after != null ? ` · 최종 ${data.after}점` : ''}`);
        after();
      } },
    ]);
  }
  function renderStats() {
    const body = $('stat-body'); body.innerHTML = '';
    (state.stats || []).forEach((q) => body.append(el('tr', {},
      el('td', { class: 'num' }, q.q_no), el('td', { class: 'num' }, q.unit_no), el('td', {}, q.stem),
      el('td', { class: 'num' }, q.shown), el('td', { class: 'num' }, q.shown ? `${Math.round((q.correct / q.shown) * 100)}%` : ''))));
  }
  $('btn-xlsx').addEventListener('click', () => {
    const rows = (state.results || []).map((s) => ({
      학번: s.student_no, 반: s.class_no, 상태: s.excluded ? '대상 아님' : ({ none: '미응시', ready: '입장', in_progress: '응시 중', submitted: '제출' })[s.status],
      학적: s.enrollment || '', 미응시처리: s.absent ? '예' : '', 결시사유: s.absent ? ((state.absCat || {})[s.student_no] || {}).category || '미분류' : '', 미응시메모: s.absent_reason || '',
      정답수: s.correct ?? '', 문항수: s.total ?? '', 원점수: s.score ?? '', 최종점수: s.final_score ?? '', 제출시각: s.submitted_at ? fmtTime(s.submitted_at) : '',
      제출방식: ({ manual: '직접 제출', timeout: '시간 끝', closed: '마감' })[s.submit_reason] || '',
      화면이탈: s.leaves, 이탈시간초: s.away_seconds, 차단시도: s.blocked, 다른기기접속: s.device_conflicts, 복귀직후답: s.answers_after_return,
      잠금모드: s.status !== 'none' ? (s.lockdown ? '예' : '아니오') : '',
      시간조정: (s.adjust || []).map((a) => `${a.kind === 'restore' ? '복구' : '연장'} ${Math.round(a.seconds / 60)}분: ${a.reason}`).join(' / '),
      확정최종점수: isLocked(state.round, s.class_no) ? ((state.finalMap[s.student_no] || {}).final_score ?? '') : '미확정',
      산출근거: isLocked(state.round, s.class_no) ? fixDec((state.finalMap[s.student_no] || {}).basis || '') : '',
    }));
    const ws = xlsxDec(XLSX.utils.json_to_sheet(rows));
    // 학번은 글자로(앞자리 보존)
    rows.forEach((_, i) => { const c = ws[XLSX.utils.encode_cell({ r: i + 1, c: 0 })]; if (c) { c.t = 's'; } });
    const ws2 = XLSX.utils.json_to_sheet((state.stats || []).map((q) => ({ 번호: q.q_no, 단원: q.unit_no, 발문: q.stem, 출제횟수: q.shown, 정답수: q.correct, 정답률: q.shown ? Math.round((q.correct / q.shown) * 1000) / 10 : '' })));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '학생별');
    XLSX.utils.book_append_sheet(wb, ws2, '문항별');
    // 파일 이름이 확실히 붙도록 직접 내려받기(브라우저에 따라 이름이 'download'로 바뀌는 문제 방지)
    const data = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    const blob = new Blob([data], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `수행평가_${state.round}회_결과_${new Date().toISOString().slice(0, 10)}.xlsx`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  });
  $('btn-delete-records').addEventListener('click', async () => {
    if (!(await confirmBox('응시 기록 삭제', `${roundTitle(state.round)}의 응시·점수·이탈 기록을 모두 지웁니다. 되돌릴 수 없습니다. 엑셀로 내려받아 두셨나요?`, '모두 삭제', true))) return;
    if (await rpc('admin_delete_records', { p_round: state.round })) { toast('삭제했습니다.'); initResults(); }
  });

  // ---------- 문제은행 ----------
  let bankUnit = null;   // null = 아직 안 고름, 'all' = 전체
  let bankData = null;
  async function initBank() {
    selRow($('bank-round'), state.rounds.map((r) => r.round_no), state.round, (n) => `${n}회`, (n) => { state.round = n; bankUnit = null; $('bank-preview').innerHTML = ''; initBank(); });
    const seq = (state.bankSeq = (state.bankSeq || 0) + 1);
    const [{ data: units }, { data: qs }] = await Promise.all([
      sb.from('units').select('*').eq('round_no', state.round).order('unit_no'),
      sb.from('questions').select('*').eq('round_no', state.round).order('q_no'),
    ]);
    if (seq !== state.bankSeq) return;
    bankData = { units: units || [], qs: qs || [] };
    if (bankUnit === null) bankUnit = 'all';
    renderBank();
  }
  $('bank-search').addEventListener('input', () => renderBank());
  function renderBank() {
    const { units: us, qs: all } = bankData || { units: [], qs: [] };
    const r = state.rounds.find((x) => x.round_no === state.round) || { question_count: 20 };
    const n = us.length;
    const per = n ? Math.floor(r.question_count / n) : 0, extra = n ? r.question_count % n : 0;
    const count = (u) => all.filter((q) => q.unit_no === u).length;
    const groups = {};
    all.forEach((q) => { if (q.exclusion_group) (groups[q.exclusion_group] = groups[q.exclusion_group] || []).push(q.q_no); });
    const k = (label, v) => el('div', { class: 'kpi' }, el('div', { class: 'v' }, v), el('div', { class: 'k' }, label));
    $('bank-kpis').innerHTML = '';
    $('bank-kpis').append(k('문항', all.length), k('학습', n), k('학생당 출제', `${r.question_count}문항`),
      k('학습별 출제', n ? (extra ? `${per}~${per + 1}문항` : `${per}문항`) : '-'), k('금지 묶음', `${Object.keys(groups).length}개`));
    const chips = $('bank-units'); chips.innerHTML = '';
    [['all', '전체', all.length], ...us.map((u) => [u.unit_no, `학습 ${u.unit_no}`, count(u.unit_no)])].forEach(([key, label, c]) => {
      chips.append(el('button', { type: 'button', class: bankUnit === key ? 'on' : '', 'aria-pressed': String(bankUnit === key), title: key === 'all' ? null : (us.find((u) => u.unit_no === key) || {}).title,
        onclick: () => { bankUnit = key; renderBank(); } }, label, el('span', { class: 'n' }, c)));
    });
    const cur = us.find((u) => u.unit_no === bankUnit);
    $('bank-unit-info').textContent = !n ? '' : cur ? `학습 ${cur.unit_no}. ${cur.title}` : us.map((u) => `학습 ${u.unit_no}. ${u.title}`).join('  ·  ');
    const q = $('bank-search').value.trim();
    const hit = (x) => !q || String(x.q_no) === q || x.stem.includes(q) || x.options.some((o) => o.includes(q)) || (x.exclusion_group || '') === q;
    const body = $('bank-body'); body.innerHTML = '';
    if (!all.length) { body.append(el('tr', {}, el('td', { colspan: 5, class: 'muted', style: 'text-align:center;padding:28px' }, '아직 문항이 없습니다. 아래 \'문항 파일 바꾸기\'에서 docx 파일을 올리세요.'))); return; }
    const rowOf = (x) => {
      const inp = el('input', { type: 'text', class: 'group-input', value: x.exclusion_group || '', maxlength: '20', placeholder: '없음', 'aria-label': `${x.q_no}번 금지 묶음` });
      inp.addEventListener('change', async () => {
        const v = inp.value.trim() || null;
        const { error } = await sb.from('questions').update({ exclusion_group: v }).eq('id', x.id);
        if (error) { toast('저장하지 못했습니다.'); return; }
        x.exclusion_group = v; toast(`${x.q_no}번 묶음을 저장했습니다.`); renderBank();
      });
      const mates = x.exclusion_group ? (groups[x.exclusion_group] || []).filter((m) => m !== x.q_no) : [];
      return el('tr', {}, el('td', { class: 'num sno' }, x.q_no), el('td', {}, badge('', `학습 ${x.unit_no}`)),
        el('td', { class: 'stem' }, el('div', { class: 'q' }, x.stem),
          el('ul', { class: 'opt-list' }, x.options.map((o, i) => el('li', { class: i === x.answer ? 'ans' : '' }, `${MARKS[i]} ${o}${i === x.answer ? '  ✓' : ''}`)))),
        el('td', { class: 'sub' }, x.page || ''),
        el('td', {}, inp, mates.length ? el('div', { class: 'sub', style: 'margin-top:4px' }, `함께: ${mates.join(', ')}번`) : (x.exclusion_group ? el('div', { class: 'sub', style: 'margin-top:4px;color:var(--warn)' }, '혼자 있음') : null)));
    };
    let shown = 0;
    us.forEach((u) => {
      if (bankUnit !== 'all' && bankUnit !== u.unit_no) return;
      const list = all.filter((x) => x.unit_no === u.unit_no && hit(x));
      if (!list.length) return;
      if (bankUnit === 'all') body.append(el('tr', { class: 'unit-head' }, el('td', { colspan: 5 }, `학습 ${u.unit_no}. ${u.title} (${count(u.unit_no)}문항)`)));
      list.forEach((x) => { body.append(rowOf(x)); shown++; });
    });
    if (!shown) body.append(el('tr', {}, el('td', { colspan: 5, class: 'muted', style: 'text-align:center;padding:28px' }, '찾는 문항이 없습니다.')));
  }
  $('bank-file').addEventListener('change', async (ev) => {
    const file = ev.target.files[0]; ev.target.value = '';
    if (!file) return;
    let parsed;
    try { parsed = await PTParse.parseDocx(file); } catch (e) { toast('파일을 읽지 못했습니다: ' + e.message); return; }
    // 기존 금지 묶음을 번호 기준으로 이어 받기
    const { data: old } = await sb.from('questions').select('q_no,exclusion_group').eq('round_no', state.round);
    const oldGroup = Object.fromEntries((old || []).map((q) => [q.q_no, q.exclusion_group]));
    parsed.questions.forEach((q) => { q.group = oldGroup[q.q_no] || ''; });
    const box = $('bank-preview'); box.innerHTML = ''; $('bank-upload').open = false;
    const byUnit = parsed.units.map((u) => `학습 ${u.unit_no}(${parsed.questions.filter((q) => q.unit_no === u.unit_no).length}문항)`).join(', ');
    const card = el('div', { class: 'card stack' },
      el('h3', {}, `미리보기: ${file.name}`),
      el('p', {}, `${parsed.questions.length}문항 · ${byUnit}`),
      parsed.problems.length ? el('div', { class: 'notice bad' }, el('strong', {}, '확인이 필요합니다'), el('ul', {}, parsed.problems.map((p) => el('li', {}, p)))) : el('div', { class: 'notice good' }, '모든 문항에서 정답 표시를 찾았습니다.'),
      el('div', { class: 'table-wrap', style: 'max-height:360px;overflow:auto' }, el('table', {},
        el('thead', {}, el('tr', {}, el('th', { class: 'num' }, '번호'), el('th', {}, '단원'), el('th', {}, '발문 · 보기'), el('th', {}, '쪽'))),
        el('tbody', {}, parsed.questions.map((q) => el('tr', {}, el('td', { class: 'num' }, q.q_no), el('td', {}, `학습 ${q.unit_no}`),
          el('td', {}, el('div', { style: 'font-weight:600' }, q.stem), el('ul', { class: 'opt-list' }, q.options.map((o, i) => el('li', { class: i === q.answer ? 'ans' : '' }, `${MARKS[i]} ${o}${i === q.answer ? '  ✓' : ''}`)))),
          el('td', { class: 'small' }, q.page)))))),
      el('div', { class: 'row' },
        el('span', { class: 'small muted' }, `저장하면 ${roundTitle(state.round)}의 기존 문항을 이 파일로 바꿉니다. 응시 기록이 있으면 바꿀 수 없습니다.`),
        el('div', { class: 'spacer' }),
        el('button', { class: 'btn', type: 'button', onclick: () => { box.innerHTML = ''; } }, '취소'),
        el('button', { class: 'btn primary', type: 'button', disabled: parsed.problems.length ? true : null, onclick: async () => {
          const r = await rpc('admin_import_questions', { p_round: state.round, p_units: parsed.units, p_questions: parsed.questions });
          if (r && r.ok) { toast(`${r.count}문항을 저장했습니다.`); box.innerHTML = ''; initBank(); }
        } }, '저장')));
    box.append(card);
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  // ---------- 학생·코드 ----------
  let stuClass = null, stuFilter = '', stuData = null;
  async function initStudents() {
    if (stuClass === null) stuClass = state.cls || 1;
    renderStuClass();
    const { data: st } = await sb.from('settings').select('grade').eq('id', 1).single();
    if (st && st.grade) $('iss-grade').value = st.grade;
    loadStudents();
  }
  function renderStuClass() {
    const ordered = [...state.myClasses.filter((c) => c <= state.classCount).sort((a, b) => a - b), ...classList().filter((c) => !state.myClasses.includes(c))];
    selRow($('stu-class'), ordered, stuClass, (c) => (state.myClasses.includes(c) ? `${c}반 ★` : `${c}반`), (c) => { stuClass = c; renderStuClass(); loadStudents(); });
  }
  $('stu-search').addEventListener('input', () => renderStudents());
  async function loadStudents() {
    const seq = (state.stuSeq = (state.stuSeq || 0) + 1);
    const [{ data: stu }, { data: att }, { data: abs }] = await Promise.all([
      sb.from('students').select('*').eq('class_no', stuClass).order('student_no'),
      sb.from('attempts').select('student_no,round_no,status'),
      sb.from('absences').select('student_no,round_no'),
    ]);
    if (seq !== state.stuSeq) return;
    stuData = (stu || []).map((s) => Object.assign(s, {
      att: Object.fromEntries((att || []).filter((a) => a.student_no === s.student_no).map((a) => [a.round_no, a.status])),
      abs: (abs || []).filter((a) => a.student_no === s.student_no).map((a) => a.round_no),
    }));
    renderStudents();
  }
  const STU_FILTERS = [
    ['', '전체', () => true],
    ['in', '응시 대상', (s) => !s.excluded],
    ['out', '대상 아님', (s) => s.excluded],
    ['locked', '잠긴 학생', (s) => s.locked_until && new Date(s.locked_until) > new Date()],
  ];
  function roundCell(s, n) {
    if (s.excluded) return '';
    const st = s.att[n], ab = s.abs.includes(n);
    if (st === 'submitted') return badge(ab ? 'warn' : 'good', ab ? '제출(추가 응시)' : '제출');
    if (st === 'in_progress') return badge('primary', '응시 중');
    if (st === 'ready') return badge('primary', '입장');
    if (ab) return badge('warn', '미응시');
    return el('span', { class: 'sub' }, '—');
  }
  function renderStudents() {
    const rows = stuData || [];
    const k = (label, v) => el('div', { class: 'kpi' }, el('div', { class: 'v' }, v), el('div', { class: 'k' }, label));
    const act = rows.filter((s) => !s.excluded);
    $('stu-kpis').innerHTML = '';
    $('stu-kpis').append(k('학생', rows.length), k('응시 대상', act.length), k('대상 아님', rows.length - act.length),
      ...state.rounds.map((r) => k(`${r.round_no}회 제출`, `${act.filter((s) => s.att[r.round_no] === 'submitted').length}/${act.length}`)));
    const fbox = $('stu-filter'); fbox.innerHTML = '';
    STU_FILTERS.forEach(([key, label, fn]) => {
      const n = rows.filter(fn).length;
      if (key === 'locked' && !n) return;
      fbox.append(el('button', { type: 'button', class: stuFilter === key ? 'on' : '', 'aria-pressed': String(stuFilter === key),
        onclick: () => { stuFilter = key; renderStudents(); } }, label, el('span', { class: 'n' }, n)));
    });
    const f = (STU_FILTERS.find((x) => x[0] === stuFilter) || STU_FILTERS[0])[2];
    const q = $('stu-search').value.replace(/\D/g, '');
    const shown = rows.filter((s) => f(s) && (!q || s.student_no.includes(q)));
    const body = $('stu-body'); body.innerHTML = '';
    if (!rows.length) { body.append(el('tr', {}, el('td', { colspan: 8, class: 'muted', style: 'text-align:center;padding:28px' }, '아직 코드가 없습니다. 아래 \'코드 발급\'에서 만드세요.'))); return; }
    if (!shown.length) body.append(el('tr', {}, el('td', { colspan: 8, class: 'muted', style: 'text-align:center;padding:28px' }, '해당하는 학생이 없습니다.')));
    shown.forEach((s) => {
      const locked = s.locked_until && new Date(s.locked_until) > new Date();
      const memo = el('input', { type: 'text', class: 'memo', value: s.note || '', placeholder: s.enrollment && s.enrollment !== '재학' ? '예: 12/1 위탁 교육' : '', 'aria-label': `${s.student_no} 메모` });
      memo.addEventListener('change', async () => {
        const { error } = await sb.from('students').update({ note: memo.value.trim() || null }).eq('student_no', s.student_no);
        if (error) { toast('저장하지 못했습니다.'); return; }
        s.note = memo.value.trim() || null; toast(`${s.student_no} 메모 저장`);
      });
      let target;
      if (s.enrollment === '기타') {
        const chk = el('input', { type: 'checkbox', checked: !s.excluded ? true : null });
        chk.addEventListener('change', async () => {
          const { data, error } = await sb.from('students').update({ excluded: !chk.checked }).eq('student_no', s.student_no).select('excluded').single();
          if (error) { toast('저장하지 못했습니다.'); loadStudents(); return; }
          if (data.excluded) await clearAbsences(s.student_no, s.class_no || state.cls);
          toast(`${s.student_no} ` + (data.excluded ? '응시 대상 아님' : '응시 대상')); loadStudents();
        });
        target = el('label', { title: '학적이 기타일 때만 직접 바꿀 수 있습니다' }, chk, el('span', { style: 'margin-left:6px' }, chk.checked ? '대상' : '대상 아님'));
      } else {
        target = s.excluded ? badge('', '대상 아님') : badge('good', '대상');
      }
      body.append(el('tr', { class: s.excluded ? 'dim' : '' },
        el('td', { class: 'sno' }, s.student_no, locked ? el('span', { class: 'badge warn', style: 'margin-left:6px', title: '코드를 5번 틀려 10분 동안 잠김(재발급하면 풀림)' }, '잠김') : null),
        el('td', { class: 'code' }, s.code),
        el('td', {}, enrollSelect(s, () => { renderStudents(); loadStudents(); })),
        el('td', {}, memo),
        el('td', {}, target),
        el('td', {}, roundCell(s, 1)),
        el('td', {}, roundCell(s, 2)),
        el('td', {}, el('div', { class: 'acts' }, el('button', { class: 'btn sm', type: 'button', onclick: async () => {
          if (!(await confirmBox('코드 재발급', `${s.student_no}의 코드를 새로 만듭니다. 이전 코드는 쓸 수 없게 됩니다. (잠김도 풀립니다)`, '재발급'))) return;
          const r = await rpc('admin_reissue_code', { p_student_no: s.student_no });
          if (r) { toast(`새 코드 ${r.code}`); loadStudents(); }
        } }, '코드 재발급')))));
    });
  }
  $('btn-issue').addEventListener('click', async () => {
    const g = Number($('iss-grade').value), c = Number($('iss-classes').value), m = Number($('iss-max').value);
    if (!(await confirmBox('코드 만들기', `${g}학년 1~${c}반, 반마다 1~${m}번(${c * m}명)의 학번과 코드를 만듭니다. 이미 있는 학번은 그대로 둡니다.`, '만들기'))) return;
    const r = await rpc('admin_issue_codes', { p_grade: g, p_classes: c, p_max_no: m });
    if (r) { toast(`${r.added}명을 새로 만들었습니다.`); await loadBasics(); initStudents(); }
  });
  async function printCodes(classes) {
    const { data } = await sb.from('students').select('*').in('class_no', classes).eq('excluded', false).order('student_no');
    const area = $('print-area'); area.innerHTML = '';
    classes.forEach((c) => {
      const list = (data || []).filter((s) => s.class_no === c);
      if (!list.length) return;
      area.append(el('div', { class: 'print-page' }, el('h2', {}, `${c}반 수행평가 개인 코드 (점선을 따라 잘라 나눠 주세요)`),
        el('div', { class: 'slips' }, list.map((s) => el('div', { class: 'slip' },
          el('div', { class: 'sn' }, `학번 ${s.student_no}`), el('div', { class: 'cd' }, s.code),
          el('div', { class: 'hint' }, '1·2회 모두 이 코드를 씁니다. 다른 사람에게 보여 주지 마세요.'))))));
    });
    window.print();
  }
  $('btn-print').addEventListener('click', () => printCodes([stuClass || state.cls || 1]));
  $('btn-print-all').addEventListener('click', () => printCodes(classList()));

  // ---------- 설정 ----------
  async function renderTeachers() {
    const list = (await rpc('admin_teachers')) || [];
    const body = $('teacher-body'); body.innerHTML = '';
    list.forEach((t) => body.append(el('tr', { class: t.approved ? '' : 'alert' },
      el('td', { style: 'font-weight:700' }, t.email || '(이메일 없음)', t.me ? el('span', { class: 'badge primary', style: 'margin-left:6px' }, '나') : null),
      el('td', {}, t.approved ? badge('good', '승인됨') : badge('warn', '승인 대기')),
      el('td', {}, (t.classes || []).length ? el('div', { class: 'flags' }, t.classes.map((c) => badge('', `${c}반`))) : el('span', { class: 'sub' }, '—')),
      el('td', {}, el('div', { class: 'acts' },
        !t.approved ? el('button', { class: 'btn sm good', type: 'button', onclick: async () => {
          if (!(await confirmBox('교사 승인', `${t.email}을(를) 승인하면 모든 반의 운영·결과·문제은행·학생 코드를 같은 권한으로 쓸 수 있습니다. 함께 가르치는 선생님이 맞나요?`, '승인'))) return;
          if (await rpc('admin_set_teacher', { p_user: t.user_id, p_approved: true })) { toast('승인했습니다.'); renderTeachers(); }
        } }, '승인') : null,
        !t.me ? el('button', { class: 'btn sm danger', type: 'button', onclick: async () => {
          if (!(await confirmBox(t.approved ? '교사 해제' : '가입 거절', `${t.email}을(를) 목록에서 지웁니다. 이 계정은 더 이상 관리 화면에 들어올 수 없습니다.`, '지우기', true))) return;
          if (await rpc('admin_set_teacher', { p_user: t.user_id, p_approved: false })) { toast('지웠습니다.'); renderTeachers(); }
        } }, t.approved ? '해제' : '거절') : null)))));
    const box = $('my-classes'); box.innerHTML = '';
    classList().forEach((c) => {
      const b = el('button', { type: 'button', class: state.myClasses.includes(c) ? 'on' : '', 'aria-pressed': String(state.myClasses.includes(c)) }, state.myClasses.includes(c) ? `${c}반 ★` : `${c}반`);
      b.addEventListener('click', async () => {
        const next = state.myClasses.includes(c) ? state.myClasses.filter((x) => x !== c) : [...state.myClasses, c].sort((a, x) => a - x);
        if (await rpc('admin_set_my_classes', { p_classes: next })) { state.myClasses = next; toast(`맡은 반: ${next.length ? next.map((x) => x + '반').join(', ') : '없음'}`); renderTeachers(); }
      });
      box.append(b);
    });
  }

  async function initSettings() {
    await loadBasics();
    renderTeachers();
    $('student-url').textContent = '줄이기 전 학생용 주소: ' + location.origin + location.pathname.replace(/admin\.html$/, '');
    const box = $('set-rounds'); box.innerHTML = '';
    state.rounds.forEach((r) => {
      const title = el('input', { type: 'text', class: 'cell', value: r.title, 'aria-label': `${r.round_no}회 이름` });
      const dur = el('input', { type: 'number', class: 'cell', min: '1', max: '180', value: r.duration_min, style: 'width:90px', 'aria-label': '제한 시간(분)' });
      const cnt = el('input', { type: 'number', class: 'cell', min: '1', max: '100', value: r.question_count, style: 'width:90px', 'aria-label': '출제 문항 수' });
      box.append(el('tr', {},
        el('td', { class: 'sno' }, `${r.round_no}회`), el('td', { style: 'width:45%' }, title), el('td', {}, dur), el('td', {}, cnt),
        el('td', { class: 'sub' }, `정답 × ${r.points_per_q}점 + 기본 ${r.base_score}점`),
        el('td', {}, el('div', { class: 'acts' }, el('button', { class: 'btn sm', type: 'button', onclick: async () => {
          const { error } = await sb.from('rounds').update({ title: title.value.trim(), duration_min: Number(dur.value), question_count: Number(cnt.value) }).eq('round_no', r.round_no);
          toast(error ? '저장하지 못했습니다: ' + error.message : `${r.round_no}회를 저장했습니다. 이미 시작한 학생의 시간은 바뀌지 않습니다.`);
          loadBasics();
        } }, '저장')))));
    });
    const { data: st } = await sb.from('settings').select('*').eq('id', 1).single();
    $('set-use-lockdown').checked = !!(st && st.use_lockdown);
    $('set-lockdown').checked = !!(st && st.require_lockdown);
    $('set-lockdown').disabled = !$('set-use-lockdown').checked;
    $('set-short').value = (st && st.short_url) || '';
    $('set-ip').value = st ? (st.allowed_ip_prefixes || []).join(', ') : '';
    const { data: ev } = await sb.from('events').select('detail,at').eq('type', 'enter').order('at', { ascending: false }).limit(30);
    const ips = {};
    (ev || []).forEach((e) => { const ip = e.detail && e.detail.ip; if (ip) ips[ip] = (ips[ip] || 0) + 1; });
    const ipBox = $('recent-ips'); ipBox.innerHTML = '';
    if (!Object.keys(ips).length) ipBox.append(el('span', { class: 'sub' }, '최근 입장 기록이 없습니다.'));
    else {
      ipBox.append(el('span', { class: 'sub' }, '최근 학생 입장 주소(누르면 앞부분을 넣습니다):'));
      Object.entries(ips).forEach(([ip, n]) => {
        const pre = ip.split('.').slice(0, 3).join('.') + '.';
        ipBox.append(el('button', { class: 'btn sm', type: 'button', title: `${pre} 넣기`, onclick: () => {
          const cur = $('set-ip').value.split(',').map((x) => x.trim()).filter(Boolean);
          if (!cur.includes(pre)) $('set-ip').value = [...cur, pre].join(', ');
          toast(`${pre} 를 넣었습니다. 저장을 눌러야 적용됩니다.`);
        } }, `${ip} · ${n}회`));
      });
    }
  }
  document.querySelectorAll('[data-jump]').forEach((b) => b.addEventListener('click', () => $(b.dataset.jump).scrollIntoView({ behavior: 'smooth', block: 'start' })));
  $('set-use-lockdown').addEventListener('change', () => {
    $('set-lockdown').disabled = !$('set-use-lockdown').checked;
    if (!$('set-use-lockdown').checked) $('set-lockdown').checked = false;
  });
  $('btn-save-short').addEventListener('click', async () => {
    let v = $('set-short').value.trim();
    if (v && !/^https?:\/\//.test(v)) v = 'https://' + v;
    const { error } = await sb.from('settings').update({ short_url: v || null }).eq('id', 1);
    toast(error ? '저장하지 못했습니다.' : '저장했습니다.');
  });
  $('btn-save-settings').addEventListener('click', async () => {
    const prefixes = $('set-ip').value.split(',').map((s) => s.trim()).filter(Boolean);
    if ($('set-lockdown').checked && !(await confirmBox('잠금 모드 필수', '학교 서피스 고에서 잠금 모드가 실제로 열리고, 응시 화면에 "잠금 모드에서 응시 중"이 보이는 것을 확인하셨나요? 확인하지 않고 켜면 아무도 입장하지 못할 수 있습니다.', '켜기', true))) return;
    const useLock = $('set-use-lockdown').checked;
    const { error } = await sb.from('settings').update({ use_lockdown: useLock, require_lockdown: useLock && $('set-lockdown').checked, allowed_ip_prefixes: prefixes }).eq('id', 1);
    toast(error ? '저장하지 못했습니다.' : '저장했습니다.');
  });

  sb.auth.onAuthStateChange((evt) => { if (evt === 'SIGNED_OUT') { $('app').classList.add('hidden'); $('scr-login').classList.remove('hidden'); } });
  boot();
})();
