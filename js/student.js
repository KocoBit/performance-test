(() => {
  'use strict';
  const sb = window.supabase.createClient(PT_CONFIG.url, PT_CONFIG.anonKey, { auth: { persistSession: false } });
  const $ = (id) => document.getElementById(id);
  const MARKS = ['①', '②', '③', '④', '⑤'];
  const STORE = 'pt_session';

  const ERRORS = {
    BAD_CREDENTIALS: '학번 또는 개인 코드가 맞지 않습니다.',
    BAD_PIN: '입장 암호가 맞지 않습니다. 칠판의 4자리를 확인하세요.',
    WAITING: '아직 시험이 시작되지 않았습니다. 교사가 시작할 때까지 기다리세요.',
    LOCKED: '여러 번 틀려 잠시 잠겼습니다. 잠시 뒤 다시 시도하거나 교사에게 알려 주세요.',
    NOT_OPEN: '지금 우리 반에 열린 회차가 아닙니다. 회차를 확인하거나 교사에게 문의하세요.',
    ALREADY_SUBMITTED: '이미 제출한 회차입니다.',
    OTHER_DEVICE: '다른 기기에서 응시 중인 기록이 있습니다. 교사에게 기기 교체 승인을 요청하세요.',
    EXCLUDED: '응시 대상으로 등록되지 않은 학번입니다. 교사에게 문의하세요.',
    NETWORK: '학교 네트워크에서만 응시할 수 있습니다.',
    LOCKDOWN_REQUIRED: '잠금 모드(테스트 응시)로 열어야 응시할 수 있습니다.',
    NO_QUESTIONS: '문항이 준비되지 않았습니다. 교사에게 알려 주세요.',
    SESSION: '응시 정보가 만료되었습니다. 다시 입장해 주세요.',
    BAD_INPUT: '입력이 올바르지 않습니다.',
    NO_MAKEUP: '미응시 처리된 회차가 없습니다. 추가 응시 대상이 아니면 교사에게 문의하세요.',
    ROUND_CLOSED: '우리 반은 이 회차가 끝났습니다. 빠진 학생은 \'추가 응시\'를 고르세요.',
  };
  const errText = (r) => {
    let t = ERRORS[r && r.error] || '연결에 문제가 있습니다. 잠시 뒤 다시 시도하세요.';
    if (r && r.error === 'LOCKED' && r.seconds) t += ` (${Math.ceil(r.seconds / 60)}분 남음)`;
    return t;
  };

  async function rpc(name, args) {
    const { data, error } = await sb.rpc(name, args);
    if (error) return { ok: false, error: 'NET', detail: error.message };
    return data;
  }

  // ---------- 기기 식별·잠금 모드 ----------
  function deviceId() {
    let id = null;
    try { id = localStorage.getItem('pt_device'); } catch (e) {}
    if (!id) {
      id = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now());
      try { localStorage.setItem('pt_device', id); } catch (e) {}
    }
    return id;
  }
  // 윈도우 '테스트 응시(Take a Test)' 앱 안에서는 SecureBrowser API가 있다
  const inLockdown = () => typeof window.SecureBrowser !== 'undefined';
  function lockdownLink() {
    return 'ms-edu-secureassessment:' + location.origin + location.pathname + '!enforceLockdown';
  }

  // ---------- 화면 전환 ----------
  const screens = ['scr-enter', 'scr-guide', 'scr-exam', 'scr-done', 'scr-result'];
  function show(id) {
    screens.forEach((s) => $(s).classList.toggle('hidden', s !== id));
    document.body.classList.toggle('exam', id === 'scr-exam');
  }
  function toast(msg) {
    const t = document.createElement('div');
    t.className = 'toast'; t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 3000);
  }
  function showMsg(el, text) { el.textContent = text; el.classList.toggle('hidden', !text); }
  const digits = (el, n) => el.addEventListener('input', () => { el.value = el.value.replace(/\D/g, '').slice(0, n); });

  // ---------- 상태 ----------
  let session = null;   // {token, round, title, sno, minutes, count}
  let items = [];       // [{stem, options, mine}]
  let cur = 0;
  let remaining = 0, remainingAt = 0;
  let tickTimer = null, beatTimer = null;
  let queue = [];       // 보낼 사건
  let awaySince = null;
  let examActive = false;
  let pendingSaves = 0;

  function saveSession() { try { sessionStorage.setItem(STORE, JSON.stringify(session)); } catch (e) {} }
  function clearSession() { session = null; try { sessionStorage.removeItem(STORE); } catch (e) {} }

  // ---------- 입장 ----------
  let round = 1;
  const pickRound = (b) => {
    round = b.dataset.round === 'mk' ? 'mk' : Number(b.dataset.round);
    document.querySelectorAll('#round-pick button').forEach((x) => x.classList.toggle('on', x === b));
  };
  document.querySelectorAll('#round-pick button').forEach((b) => b.addEventListener('click', () => pickRound(b)));
  // 학번을 다 넣으면 우리 반 회차 상태를 보고, 끝난 회차는 고를 수 없게
  let roundState = null;
  async function checkRounds() {
    const sno = $('in-sno').value;
    const btns = [...document.querySelectorAll('#round-pick button')];
    if (sno.length !== 5) { roundState = null; btns.forEach((b) => { b.disabled = false; b.textContent = b.dataset.round === 'mk' ? '추가 응시' : `${b.dataset.round}회`; }); $('round-note').classList.add('hidden'); return; }
    const r = await rpc('student_round_state', { p_student_no: sno });
    if (!r || !r.ok || sno !== $('in-sno').value) return;
    roundState = r;
    btns.forEach((b) => {
      if (b.dataset.round === 'mk') { b.disabled = false; b.textContent = r.makeup ? '추가 응시 · 열림' : '추가 응시'; return; }
      const st = (r.rounds || {})[b.dataset.round];
      b.disabled = st === 'closed';
      b.textContent = `${b.dataset.round}회` + (st === 'closed' ? ' · 끝남' : st === 'open' ? ' · 열림' : '');
    });
    const cur = btns.find((b) => b.classList.contains('on'));
    if (cur && cur.disabled) pickRound(btns.find((b) => !b.disabled && (b.dataset.round === 'mk' ? r.makeup : r.rounds[b.dataset.round] === 'open')) || btns.find((b) => b.dataset.round === 'mk'));
    else if (r.makeup && !Object.values(r.rounds || {}).includes('open')) pickRound(btns.find((b) => b.dataset.round === 'mk'));
    const closed = Object.entries(r.rounds || {}).filter(([, v]) => v === 'closed').map(([k]) => `${k}회`);
    $('round-note').textContent = closed.length ? `우리 반은 ${closed.join('·')}가 끝났습니다. 빠진 학생은 '추가 응시'를 고르세요.` : '';
    $('round-note').classList.toggle('hidden', !closed.length);
  }
  $('in-sno').addEventListener('input', () => checkRounds());
  document.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('[data-tab]').forEach((x) => x.classList.toggle('on', x === b));
    $('f-enter').classList.toggle('hidden', b.dataset.tab !== 'exam');
    $('f-result').classList.toggle('hidden', b.dataset.tab !== 'result');
  }));
  digits($('in-sno'), 5); digits($('in-code'), 6); digits($('in-pin'), 4);
  digits($('r-sno'), 5); digits($('r-code'), 6);

  $('f-enter').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = ev.submitter || $('f-enter').querySelector('button[type=submit]');
    showMsg($('enter-msg'), '');
    if (round === 'mk') { btn.disabled = true; await makeupEnter(); btn.disabled = false; return; }
    if (roundState && (roundState.rounds || {})[String(round)] === 'closed') { showMsg($('enter-msg'), ERRORS.ROUND_CLOSED); return; }
    btn.disabled = true;
    const r = await rpc('student_enter', {
      p_round: round, p_student_no: $('in-sno').value, p_code: $('in-code').value,
      p_pin: $('in-pin').value, p_device: deviceId(), p_lockdown: inLockdown(),
    });
    btn.disabled = false;
    if (!r || !r.ok) { showMsg($('enter-msg'), errText(r)); return; }
    session = { token: r.token, round, title: r.round_title, sno: r.student_no, minutes: r.duration_min, count: r.question_count };
    saveSession();
    $('in-code').value = ''; $('in-pin').value = '';
    if (r.status === 'in_progress') startExam(true);
    else showGuide();
  });

  // ---------- 추가 응시: 빠진 회차 고르기 → 차례로 ----------
  let mkCred = null;
  async function makeupEnter() {
    mkCred = { sno: $('in-sno').value, code: $('in-code').value, pin: $('in-pin').value };
    const r = await rpc('student_makeup_enter', { p_student_no: mkCred.sno, p_code: mkCred.code, p_pin: mkCred.pin, p_device: deviceId(), p_lockdown: inLockdown(), p_rounds: null });
    if (!r || !r.ok) { mkCred = null; showMsg($('enter-msg'), errText(r)); return; }
    $('mk-sno').textContent = `학번 ${r.student_no}`;
    const list = $('mk-list'); list.innerHTML = '';
    r.rounds.forEach((x) => {
      const lab = document.createElement('label'); lab.className = 'mk-opt';
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = true; cb.value = x.round_no;
      const tx = document.createElement('span'); tx.textContent = `${x.title} · ${x.question_count}문항 · ${x.duration_min}분${x.started ? ' (푸는 중)' : ''}`;
      lab.append(cb, tx); list.appendChild(lab);
    });
    showMsg($('mk-msg'), '');
    $('f-enter').classList.add('hidden'); document.querySelector('#scr-enter .tabs[role=tablist]').classList.add('hidden');
    $('mk-pick').classList.remove('hidden');
  }
  function closePick() {
    mkCred = null; $('mk-pick').classList.add('hidden'); $('f-enter').classList.remove('hidden');
    document.querySelector('#scr-enter .tabs[role=tablist]').classList.remove('hidden');
  }
  $('btn-mk-back').addEventListener('click', () => { closePick(); $('in-code').value = ''; $('in-pin').value = ''; });
  $('btn-mk-go').addEventListener('click', async () => {
    const picks = [...document.querySelectorAll('#mk-list input:checked')].map((x) => Number(x.value));
    if (!picks.length) { showMsg($('mk-msg'), '응시할 회차를 하나 이상 고르세요.'); return; }
    $('btn-mk-go').disabled = true;
    const r = await rpc('student_makeup_enter', { p_student_no: mkCred.sno, p_code: mkCred.code, p_pin: mkCred.pin, p_device: deviceId(), p_lockdown: inLockdown(), p_rounds: picks });
    $('btn-mk-go').disabled = false;
    if (!r || !r.ok) { showMsg($('mk-msg'), errText(r)); return; }
    const q = r.attempts.map((a) => ({ token: a.token, round: a.round_no, title: a.title, sno: r.student_no, minutes: a.duration_min, count: a.question_count, makeup: true, status: a.status }));
    session = Object.assign({}, q[0], { next: q.slice(1) });
    saveSession();
    closePick(); $('in-code').value = ''; $('in-pin').value = '';
    if (session.status === 'in_progress') startExam(true); else showGuide();
  });
  // 다음 회차로(추가 응시에 두 회차를 고른 학생): 전체 화면은 그대로 두고 잠깐 안내 뒤 시작
  function goNextRound() {
    const rest = session.next || [];
    const nx = rest[0];
    examActive = false;
    clearInterval(tickTimer); clearInterval(beatTimer);
    $('cover').classList.add('hidden'); $('modal').classList.add('hidden');
    try { localStorage.removeItem(flagKey()); } catch (e) {}
    items = []; cur = 0; queue = []; flags = new Set();
    session = Object.assign({}, nx, { next: rest.slice(1) });
    saveSession();
    $('done-msg').textContent = `제출했습니다. 이어서 ${nx.title} (${nx.count}문항 · ${nx.minutes}분)이 곧 시작됩니다. 전체 화면을 그대로 두세요.`;
    show('scr-done');
    $('btn-home').classList.add('hidden');
    let n = 5; $('done-count').textContent = n;
    const t = setInterval(() => { n--; $('done-count').textContent = n; if (n <= 0) { clearInterval(t); $('btn-home').classList.remove('hidden'); startExam(false); } }, 1000);
  }

  // ---------- 대기: 교사가 '시험 시작'을 누를 때까지 ----------
  let waitTimer = null, waiting = false, startedState = false;
  const mmssTxt = (sec) => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  async function showGuide() {
    $('g-title').textContent = session.title;
    $('g-sno').textContent = session.sno;
    // 첫 줄은 아래에서 통째로 다시 쓴다(안내 화면을 같은 화면에서 여러 번 띄워도 오류 없게)
    $('g-rule1').innerHTML = session.makeup
      ? `<strong>${session.count}</strong>문항, 제한 시간 <strong>${session.minutes}</strong>분입니다. 추가 응시는 <strong>내가 시작한 때부터</strong> 시간이 흐릅니다.` + ((session.next || []).length ? ` 제출하면 <strong>${session.next[0].title}</strong>가 자동으로 이어서 시작됩니다.` : '')
      : `<strong>${session.count}</strong>문항, 제한 시간 <strong>${session.minutes}</strong>분입니다. <strong>교사가 시험을 시작하면 반 전체가 동시에</strong> 시작하고 동시에 끝납니다.`;
    showMsg($('guide-msg'), '');
    $('wait-box').classList.add('hidden'); $('late-box').classList.add('hidden');
    $('btn-start').classList.remove('hidden'); $('btn-start').disabled = false;
    show('scr-guide');
    const w = await rpc('student_wait', { p_token: session.token });
    if (w && w.ok && w.started) {
      // 이미 시작된 뒤에 들어온 학생: 남은 시간만
      startedState = true;
      $('late-box').textContent = w.individual
        ? `시험이 시작되었습니다. 아래 버튼을 누르면 바로 시작하고, 그때부터 ${mmssTxt(w.remaining || 0)}이 주어집니다.`
        : `시험이 이미 시작되었습니다. 남은 시간 ${mmssTxt(w.remaining || 0)} — 아래 버튼을 누르면 바로 시작합니다.`;
      $('late-box').classList.remove('hidden');
      $('btn-start').textContent = '바로 시작';
    } else if (w && !w.ok && w.error === 'ALREADY_SUBMITTED') {
      finish('submitted');
    } else {
      startedState = false;
      $('btn-start').textContent = '준비 완료 (전체 화면으로 대기)';
    }
  }
  $('btn-start').addEventListener('click', async () => {
    if (startedState) { startExam(false); return; }
    await requestFs();   // 버튼을 누른 순간이어야 전체 화면이 허용된다
    await rpc('student_ready', { p_token: session.token });
    $('btn-start').classList.add('hidden');
    $('wait-box').classList.remove('hidden');
    waiting = true;
    clearInterval(waitTimer);
    waitTimer = setInterval(pollWait, 2000);
    pollWait();
  });
  async function pollWait() {
    if (!waiting) return;
    const w = await rpc('student_wait', { p_token: session.token });
    if (!w) return;
    if (!w.ok) {
      if (w.error === 'ALREADY_SUBMITTED') { stopWait(); finish('submitted'); }
      else if (w.error === 'NOT_OPEN' || w.error === 'SESSION') { stopWait(); clearSession(); show('scr-enter'); showMsg($('enter-msg'), errText(w)); }
      return;
    }
    $('wait-text').textContent = fsEl() || !fsEnabled()
      ? '교사가 시험을 시작하면 자동으로 문제가 나옵니다. 화면을 그대로 두고 기다리세요.'
      : '전체 화면이 풀렸습니다. 아래 버튼을 눌러 다시 전체 화면으로 기다리세요.';
    $('btn-start').classList.toggle('hidden', !!fsEl() || !fsEnabled());
    $('btn-start').textContent = '전체 화면으로 돌아가기';
    if (w.started) { stopWait(); startExam(false); }
  }
  function stopWait() { waiting = false; clearInterval(waitTimer); }

  // ---------- 시험 ----------
  // 전체 화면 도우미: 표준 방식 + 사파리(아이패드) 방식
  const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement || null;
  const fsEnabled = () => !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);
  async function requestFs() {
    const el = document.documentElement;
    try {
      if (!fsEl()) {
        if (el.requestFullscreen) await el.requestFullscreen({ navigationUI: 'hide' });
        else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
      }
    } catch (e) {}
    lockKeys();
  }
  // 전체 화면에서 Alt+Tab·윈도우 키·Esc(짧게) 막기 (크롬·엣지). 지원하지 않는 브라우저는 그냥 넘어감
  let keysLocked = false;
  async function lockKeys() {
    if (!fsEl() || !navigator.keyboard || !navigator.keyboard.lock) return;
    try { await navigator.keyboard.lock(); if (!keysLocked) { keysLocked = true; push('lockdown', null, { keyboard: true }); } } catch (e) {}
  }
  function unlockKeys() { try { if (navigator.keyboard && navigator.keyboard.unlock) navigator.keyboard.unlock(); } catch (e) {} keysLocked = false; }
  const fsOk = () => !!fsEl() || !fsEnabled();

  async function startExam(resume) {
    await requestFs();   // 버튼을 눌러 시작한 경우에만 전체 화면이 켜진다(대기 중에 이미 켜져 있으면 그대로)
    const r = await rpc('student_start', { p_token: session.token });
    if (!r || !r.ok) {
      if (r && r.error === 'ALREADY_SUBMITTED') { finish('submitted'); return; }
      if (r && r.error === 'WAITING') { showGuide(); return; }
      if (!resume && session && session.makeup && r && (r.error === 'NOT_OPEN' || r.error === 'SESSION')) { session.next = []; finish('closed'); return; }
      if (resume) { clearSession(); show('scr-enter'); showMsg($('enter-msg'), errText(r)); }
      else showMsg($('guide-msg'), errText(r));
      return;
    }
    items = r.items;
    setRemaining(r.remaining);
    cur = Math.min(cur, items.length - 1);
    examActive = true;
    $('e-title').textContent = session.title;
    $('e-sno').textContent = session.sno;
    buildWatermark(session.sno);
    buildGrid();
    render();
    show('scr-exam');
    requestAnimationFrame(() => { layoutOmr(); render(); });
    if (!fsOk()) $('cover').classList.remove('hidden');
    if (inLockdown()) push('lockdown', null, { secure: true });
    clearInterval(tickTimer); tickTimer = setInterval(tick, 250);
    clearInterval(beatTimer); beatTimer = setInterval(heartbeat, 5000);
    heartbeat();
  }

  function setRemaining(sec) { remaining = sec; remainingAt = performance.now(); }
  function secondsLeft() { return Math.max(0, remaining - (performance.now() - remainingAt) / 1000); }
  function tick() {
    const s = Math.ceil(secondsLeft());
    const el = $('e-timer');
    el.textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    el.classList.toggle('low', s <= 60);
    if (s <= 0 && examActive) { examActive = false; setTimeout(() => submit(true), 1500); }
  }

  function buildWatermark(sno) {
    const line = (sno + '      ').repeat(14);
    $('watermark').textContent = Array.from({ length: 16 }, () => line).join('\n');
  }

  // ---------- 다시 볼 문제·글자 크기 (이 기기에만 저장) ----------
  let flags = new Set();
  const flagKey = () => 'pt_flags_' + (session && session.token ? session.token.slice(0, 12) : '');
  function loadFlags() { try { flags = new Set(JSON.parse(localStorage.getItem(flagKey()) || '[]')); } catch (e) { flags = new Set(); } }
  function saveFlags() { try { localStorage.setItem(flagKey(), JSON.stringify([...flags])); } catch (e) {} }
  function setFont(v) {
    $('scr-exam').style.setProperty('--qs', v);
    document.querySelectorAll('.fontsize button').forEach((b) => b.classList.toggle('on', b.dataset.fs === String(v)));
    try { localStorage.setItem('pt_fs', String(v)); } catch (e) {}
  }
  document.querySelectorAll('.fontsize button').forEach((b) => b.addEventListener('click', () => setFont(b.dataset.fs)));
  try { const f = localStorage.getItem('pt_fs'); if (f) setFont(f); } catch (e) {}

  const answered = (i) => items[i] && items[i].mine !== null && items[i].mine !== undefined;

  // ---------- 답안 표기란: 화면 크기에 맞춰 1줄 · 2줄 · 번호판 ----------
  const MIN_ROW = 44;    // 손가락으로 누르기 좋은 줄 높이
  function layoutOmr() {
    const omr = $('omr');
    if (!items.length || $('scr-exam').classList.contains('hidden')) return;
    const nOpt = Math.max(...items.map((x) => x.options.length));
    const main = document.querySelector('.exam-main');
    const avail = main.clientHeight - 32 /* main 여백 */ - 24 /* 판 여백 */ - 30 /* 제목 */ - 28 /* 안내 */;
    const n = items.length;
    const narrow = window.innerWidth <= 760;
    let mode, rowH;
    if (narrow) { mode = 'compact'; }
    else if (avail / n >= MIN_ROW) { mode = 'c1'; rowH = Math.min(54, Math.floor(avail / n)); }
    else if (avail / Math.ceil(n / 2) >= MIN_ROW - 4 && window.innerWidth >= 1000) { mode = 'c2'; rowH = Math.min(54, Math.floor(avail / Math.ceil(n / 2))); }
    else { mode = 'compact'; }
    omr.className = 'omr ' + mode;
    if (rowH) {
      omr.style.setProperty('--row-h', rowH + 'px');
      omr.style.setProperty('--bub', Math.max(32, Math.min(42, rowH - 6)) + 'px');
    }
    const body = $('omr-body');
    if (mode === 'c2') body.style.gridTemplateRows = `repeat(${Math.ceil(n / 2)}, auto)`;
    else body.style.gridTemplateRows = '';
    omr.dataset.mode = mode; omr.dataset.opts = nOpt;
  }
  window.addEventListener('resize', () => layoutOmr());

  function buildGrid() {
    loadFlags();
    const body = $('omr-body'); body.innerHTML = '';
    let unitIdx = -1;
    items.forEach((it, i) => {
      const first = i === 0 || items[i - 1].unit_no !== it.unit_no;
      if (first) {
        unitIdx++;
        const sec = document.createElement('div'); sec.className = 'omr-sec';
        sec.textContent = it.unit_no ? `학습 ${it.unit_no}` : '';
        body.appendChild(sec);
      }
      const row = document.createElement('div'); row.className = 'omr-row' + (unitIdx % 2 ? ' ualt' : '');
      const lab = document.createElement('span'); lab.className = 'omr-unit';
      lab.textContent = first && it.unit_no ? `학습${it.unit_no}` : '';
      row.appendChild(lab);
      const no = document.createElement('button'); no.type = 'button'; no.className = 'omr-no';
      no.setAttribute('aria-label', `${i + 1}번 문제로 가기`);
      no.addEventListener('click', () => go(i));
      row.appendChild(no);
      it.options.forEach((_, k) => {
        const b = document.createElement('button'); b.type = 'button'; b.className = 'bub'; b.textContent = k + 1;
        b.setAttribute('aria-label', `${i + 1}번 ${k + 1}번 보기`);
        b.addEventListener('click', () => { if (i !== cur) go(i); choose(k, i); });
        row.appendChild(b);
      });
      body.appendChild(row);
    });
    layoutOmr();
  }

  function render() {
    const it = items[cur];
    $('e-qno').textContent = `${cur + 1}번 / ${items.length}문항`;
    $('e-unit').textContent = it.unit_no ? `학습 ${it.unit_no}${it.unit_title ? ' · ' + it.unit_title : ''}` : '';
    $('e-unit').classList.toggle('hidden', !it.unit_no);
    $('e-stem').textContent = it.stem;
    const f = flags.has(cur);
    $('btn-flag').classList.toggle('on', f);
    $('btn-flag').textContent = f ? '⚑ 다시 볼 문제 (해제하려면 누르기)' : '☆ 다시 볼 문제로 표시';
    const box = $('e-opts'); box.innerHTML = '';
    it.options.forEach((text, i) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'opt' + (it.mine === i ? ' sel' : '');
      const m = document.createElement('span'); m.className = 'mark'; m.textContent = MARKS[i];
      const t = document.createElement('span'); t.textContent = text;
      b.append(m, t);
      b.addEventListener('click', () => choose(i));
      box.appendChild(b);
    });
    [...$('omr-body').querySelectorAll('.omr-row')].forEach((row, i) => {
      row.classList.toggle('cur', i === cur);
      row.classList.toggle('done', answered(i));
      const no = row.querySelector('.omr-no');
      no.innerHTML = '';
      no.append(String(i + 1));
      if (flags.has(i)) { const fl = document.createElement('span'); fl.className = 'fl'; fl.textContent = '⚑'; no.append(fl); }
      [...row.querySelectorAll('.bub')].forEach((b, k) => b.classList.toggle('on', items[i].mine === k));
    });
    const left = items.filter((_, i) => !answered(i)).length;
    $('e-total').textContent = items.length;
    $('e-left').textContent = left;
    $('e-left-wrap').classList.toggle('warn', left > 0);
    $('btn-prev').disabled = cur === 0;
    $('btn-next').disabled = cur === items.length - 1;
    $('btn-empty').disabled = left === 0;
  }

  function go(i) {
    if (i < 0 || i >= items.length || i === cur) return;
    cur = i; render();
    $('q-card').scrollTop = 0;
    push('view', cur);
  }
  $('btn-prev').addEventListener('click', () => go(cur - 1));
  $('btn-next').addEventListener('click', () => go(cur + 1));
  $('btn-empty').addEventListener('click', () => {
    for (let s = 1; s <= items.length; s++) { const i = (cur + s) % items.length; if (!answered(i)) { go(i); return; } }
  });
  $('btn-flag').addEventListener('click', () => {
    if (flags.has(cur)) flags.delete(cur); else flags.add(cur);
    saveFlags(); render();
  });

  async function choose(i, at) {
    if (!examActive) return;
    const idx = at === undefined ? cur : at;
    const prev = items[idx].mine;
    const next = prev === i ? null : i;   // 같은 보기를 다시 누르면 선택 취소
    items[idx].mine = next; render();
    pendingSaves++; $('e-save').textContent = '저장 중…';
    const r = await rpc('student_answer', { p_token: session.token, p_index: idx, p_choice: next });
    pendingSaves--;
    if (r && r.ok) {
      if (typeof r.remaining === 'number') setRemaining(r.remaining);
      if (!pendingSaves) $('e-save').textContent = '저장됨';
    } else if (r && (r.error === 'ALREADY_SUBMITTED' || r.error === 'SESSION')) {
      finish('closed');
    } else {
      items[idx].mine = prev; render();
      $('e-save').textContent = '저장 실패';
      toast('답이 저장되지 않았습니다. 인터넷 연결을 확인하고 다시 골라 주세요.');
    }
  }

  // ---------- 사건 기록·상태 확인 ----------
  function push(type, item, detail) {
    queue.push({ type, item: item ?? null, detail: Object.assign({ t: new Date().toISOString() }, detail || {}) });
    if (queue.length >= 20) heartbeat();
  }
  async function heartbeat() {
    if (!session) return;
    const batch = queue.splice(0, 50);
    const r = await rpc('student_log', { p_token: session.token, p_events: batch });
    if (!r || !r.ok) {
      if (r && r.error === 'SESSION') { finish('closed'); return; }
      queue = batch.concat(queue).slice(-200);   // 연결이 끊기면 모아 두었다가 다시 보낸다
      return;
    }
    if (typeof r.remaining === 'number') setRemaining(r.remaining);
    if (r.status === 'submitted' && $('scr-exam').classList.contains('hidden') === false) finish('closed');
  }

  // 화면 이탈(다른 탭·창·앱)
  function leave(kind) {
    if (!examActive) return;
    $('cover').classList.remove('hidden');   // 다른 창에 초점이 가면 문제를 가린다(분할 화면·알림 창 포함)
    if (awaySince !== null) return;
    awaySince = Date.now();
    push(kind, cur);
    heartbeat();
  }
  function comeBack() {
    if (!examActive || awaySince === null) return;
    const seconds = Math.round((Date.now() - awaySince) / 1000);
    awaySince = null;
    if (fsOk()) $('cover').classList.add('hidden');
    push('return', cur, { seconds });
    heartbeat();
    toast(`화면 이탈 ${seconds}초가 기록되었습니다.`);
  }
  document.addEventListener('visibilitychange', () => { document.hidden ? leave('leave') : comeBack(); });
  window.addEventListener('blur', () => leave('leave'));
  window.addEventListener('focus', () => { if (!document.hidden && fsOk()) comeBack(); });

  // 전체 화면 벗어남
  const onFsChange = () => {
    if (!examActive) return;
    if (fsEl()) { push('fullscreen_enter', cur); lockKeys(); if (document.hasFocus()) { $('cover').classList.add('hidden'); comeBack(); } }
    else { push('fullscreen_exit', cur); $('cover').classList.remove('hidden'); if (awaySince === null) awaySince = Date.now(); heartbeat(); }
  };
  document.addEventListener('fullscreenchange', onFsChange);
  document.addEventListener('webkitfullscreenchange', onFsChange);
  $('btn-back').addEventListener('click', async () => {
    await requestFs();
    if (fsOk()) { $('cover').classList.add('hidden'); comeBack(); }
  });

  // 복사·붙여넣기·우클릭·인쇄·단축키 막기(시도는 기록)
  const lastBlock = {};
  function blocked(type, ev, detail) {
    if (!examActive) return;
    ev.preventDefault();
    const now = Date.now();
    if (lastBlock[type] && now - lastBlock[type] < 1500) return;
    lastBlock[type] = now;
    push(type, cur, detail);
    toast('이 동작은 시험 중에 막혀 있으며 기록되었습니다.');
  }
  ['copy', 'cut'].forEach((t) => document.addEventListener(t, (e) => blocked('copy', e)));
  document.addEventListener('paste', (e) => blocked('paste', e));
  let lastPointer = 'mouse';
  document.addEventListener('pointerdown', (e) => { lastPointer = e.pointerType || 'mouse'; }, true);
  document.addEventListener('touchstart', () => { lastPointer = 'touch'; }, { passive: true, capture: true });
  document.addEventListener('contextmenu', (e) => {
    if (lastPointer === 'touch' || lastPointer === 'pen') { if (examActive) e.preventDefault(); return; }
    blocked('contextmenu', e);
  });
  document.addEventListener('selectstart', (e) => { if (examActive) e.preventDefault(); });
  document.addEventListener('dragstart', (e) => { if (examActive) e.preventDefault(); });
  window.addEventListener('beforeprint', () => { if (examActive) push('print', cur); });
  document.addEventListener('keydown', (e) => {
    if (!examActive) return;
    const k = (e.key || '').toLowerCase();
    if ((e.ctrlKey || e.metaKey) && ['c', 'x', 'v', 'p', 'f', 's', 'u', 'a', 'g', 'h', 'j', 'l', 't', 'n', 'w', 'r'].includes(k)) {
      blocked('key_block', e, { key: (e.ctrlKey ? 'Ctrl+' : 'Cmd+') + k.toUpperCase() });
    } else if (['f12', 'printscreen', 'f5', 'f3', 'f11'].includes(k) || (e.altKey && ['arrowleft', 'arrowright', 'tab'].includes(k))) {
      blocked('key_block', e, { key: e.key });
    } else if (k === 'arrowright') { go(cur + 1); e.preventDefault(); }
    else if (k === 'arrowleft') { go(cur - 1); e.preventDefault(); }
    else if (['1', '2', '3', '4', '5'].includes(k) && items[cur] && Number(k) <= items[cur].options.length) choose(Number(k) - 1);
  });
  window.addEventListener('beforeunload', (e) => { if (examActive) { e.preventDefault(); e.returnValue = ''; } });

  // ---------- 제출 ----------
  function modal(html, buttons) {
    const body = $('modal-body'); body.innerHTML = html;
    const row = document.createElement('div'); row.className = 'row'; row.style.marginTop = '20px';
    buttons.forEach(({ text, cls, onClick }) => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'btn lg ' + (cls || ''); b.textContent = text;
      b.addEventListener('click', () => { $('modal').classList.add('hidden'); onClick && onClick(); });
      row.appendChild(b);
    });
    body.appendChild(row);
    $('modal').classList.remove('hidden');
  }
  // 제출 전 점검(안 푼 문제·다시 볼 문제) → 한 번 더 확인 → 최종 제출
  $('btn-submit').addEventListener('click', () => {
    const empty = items.map((_, i) => (answered(i) ? null : i + 1)).filter(Boolean);
    const flagged = [...flags].sort((a, b) => a - b).map((i) => i + 1);
    const body = $('modal-body'); body.innerHTML = '';
    const h = document.createElement('h2'); h.textContent = '답안 제출 전 점검';
    const p = document.createElement('p');
    p.innerHTML = `안 푼 문제 <strong style="color:var(--bad)">${empty.length}개</strong> · 다시 볼 문제 <strong style="color:var(--warn)">${flagged.length}개</strong><br><span class="small muted">번호를 누르면 그 문제로 돌아갑니다.</span>`;
    const grid = document.createElement('div'); grid.className = 'check-grid';
    items.forEach((_, i) => {
      const b = document.createElement('button'); b.type = 'button';
      b.className = (answered(i) ? 'done' : 'empty') + (flags.has(i) ? ' flag' : '');
      b.innerHTML = `${i + 1}<small>${answered(i) ? MARKS[items[i].mine] : '안 품'}${flags.has(i) ? ' ⚑' : ''}</small>`;
      b.addEventListener('click', () => { $('modal').classList.add('hidden'); go(i); });
      grid.appendChild(b);
    });
    const row = document.createElement('div'); row.className = 'row'; row.style.marginTop = '8px';
    const back = document.createElement('button'); back.type = 'button'; back.className = 'btn lg'; back.textContent = '계속 풀기';
    back.addEventListener('click', () => $('modal').classList.add('hidden'));
    const go2 = document.createElement('button'); go2.type = 'button'; go2.className = 'btn primary lg'; go2.textContent = '답안 제출';
    go2.addEventListener('click', () => {
      modal(`<h2>최종 제출할까요?</h2><p><strong>제출하면 답을 고칠 수 없습니다.</strong></p>${empty.length ? `<div class="notice warn">안 푼 문제 ${empty.length}개는 틀린 것으로 처리됩니다.</div>` : ''}`, [
        { text: '취소' },
        { text: '최종 제출', cls: 'primary', onClick: () => submit(false) },
      ]);
    });
    row.append(back, document.createElement('div'), go2);
    row.children[1].className = 'spacer';
    body.append(h, p, grid, row);
    $('modal').classList.remove('hidden');
  });

  async function submit(auto) {
    examActive = false;
    await heartbeat();
    const r = await rpc('student_submit', { p_token: session.token });
    if (!r || !r.ok) {
      if (r && r.error === 'NET' && !auto) { examActive = true; toast('제출하지 못했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요.'); return; }
    }
    if (session && session.makeup && (session.next || []).length) { goNextRound(); return; }
    finish(auto ? 'timeout' : 'submitted');
  }

  function finish(reason) {
    if (session && session.makeup && (session.next || []).length) { goNextRound(); return; }
    const mk = !!(session && session.makeup);
    stopWait();
    examActive = false;
    clearInterval(tickTimer); clearInterval(beatTimer);
    $('cover').classList.add('hidden'); $('modal').classList.add('hidden');
    try { localStorage.removeItem(flagKey()); } catch (e) {}
    clearSession(); items = []; cur = 0; queue = []; flags = new Set();
    unlockKeys();
    try { if (document.fullscreenElement) document.exitFullscreen(); else if (document.webkitFullscreenElement && document.webkitExitFullscreen) document.webkitExitFullscreen(); } catch (e) {}
    $('done-msg').textContent = reason === 'closed'
      ? '시험이 마감되어 그때까지 고른 답으로 제출되었습니다. 점수는 마감 뒤 \'결과 확인\'에서 볼 수 있습니다.'
      : reason === 'timeout'
        ? '시간이 끝나 그때까지 고른 답으로 제출되었습니다. 점수는 마감 뒤 \'결과 확인\'에서 볼 수 있습니다.'
        : '답안이 제출되었습니다. 점수는 시험이 마감된 뒤 \'결과 확인\'에서 볼 수 있습니다.';
    if (mk) $('done-msg').textContent += ' (추가 응시 점수는 추가 응시가 끝난 뒤 공개됩니다.)';
    $('btn-home').classList.remove('hidden');
    show('scr-done');
    let n = 10; $('done-count').textContent = n;
    const t = setInterval(() => { n--; $('done-count').textContent = n; if (n <= 0) { clearInterval(t); goHome(); } }, 1000);
    $('btn-home').onclick = () => { clearInterval(t); goHome(); };
  }
  function goHome() {
    $('in-sno').value = ''; $('in-code').value = ''; $('in-pin').value = ''; checkRounds();
    showMsg($('enter-msg'), ''); show('scr-enter');
  }

  // ---------- 결과 확인 ----------
  $('f-result').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    showMsg($('result-msg'), '');
    const r = await rpc('student_result', { p_student_no: $('r-sno').value, p_code: $('r-code').value });
    if (!r || !r.ok) { showMsg($('result-msg'), errText(r)); return; }
    $('r-code').value = '';
    renderResult(r);
  });
  $('btn-res-back').addEventListener('click', () => { $('res-body').innerHTML = ''; show('scr-enter'); });

  function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
  function renderResult(r) {
    $('res-sno').textContent = r.student_no;
    const body = $('res-body'); body.innerHTML = '';
    r.rounds.forEach((x) => {
      const card = el('div', 'card stack');
      card.appendChild(el('h2', '', x.title));
      if (x.state === 'none') card.appendChild(el('p', 'muted', '응시 기록이 없습니다.'));
      else if (x.state === 'in_progress') card.appendChild(el('p', 'muted', '아직 제출하지 않은 회차입니다.'));
      else if (x.state === 'waiting') card.appendChild(el('p', 'muted', '제출 완료. 점수는 이 회차가 마감된 뒤 공개됩니다.'));
      else {
        const row = el('div', 'row');
        const sv = Math.round(Number(x.score) * 100) / 100;
        const s = el('div', 'score-big', `${Number.isInteger(sv) ? sv : sv.toFixed(2)}점`);
        const d = el('div', 'muted', x.base ? '미응시 · 인정점' : `맞힌 문항 ${x.correct} / ${x.total}`);
        row.append(s, d); card.appendChild(row);
        if (x.base) card.appendChild(el('p', 'small muted', '이 회차에 끝까지 응시하지 않아 학업성적관리규정과 교과협의 결과에 따른 인정점이 적용되었습니다.'));
        if (x.makeup && x.raw_score != null) card.appendChild(el('p', 'small muted', `추가 응시 점수입니다 (원점수 ${x.raw_score}점에 교과협의 비율 적용, 소수 둘째 자리까지).`));
        if (!x.review && !x.base) card.appendChild(el('p', 'small muted', '문항별 정답은 모든 응시가 끝난 뒤 공개됩니다.'));
        if (x.finalized) card.appendChild(el('span', 'badge good', '점수 확정'));
      }
      if (x.review) {
        const wrong = x.review.filter((q) => !q.correct).length;
        card.appendChild(el('p', '', `틀린 문항 ${wrong}개 · 빨간 표시는 내가 고른 오답, 초록은 정답입니다.`));
        const list = el('div', 'stack');
        x.review.forEach((q) => {
          const it = el('div', 'review-item' + (q.correct ? '' : ' wrong'));
          const head = el('div', 'row');
          head.append(el('strong', '', `${q.no}번`), el('span', q.correct ? 'badge good' : 'badge bad', q.correct ? '맞음' : (q.mine === null ? '답 없음' : '틀림')));
          it.appendChild(head);
          it.appendChild(el('p', '', q.stem));
          q.options.forEach((o, i) => {
            let cls = 'review-opt';
            if (i === q.answer) cls += ' answer';
            else if (i === q.mine) cls += ' mine-wrong';
            it.appendChild(el('div', cls, `${MARKS[i]} ${o}${i === q.answer ? '  (정답)' : ''}${i === q.mine && i !== q.answer ? '  (내 답)' : ''}`));
          });
          list.appendChild(it);
        });
        card.appendChild(list);
      }
      body.appendChild(card);
    });
    show('scr-result');
  }

  // ---------- 처음 ----------
  // 잠금 모드(윈도우 테스트 응시)는 교사가 설정에서 켠 경우에만, 윈도우 기기에서만 안내
  if (inLockdown()) {
    $('lock-ok').classList.remove('hidden');
    try { window.SecureBrowser.security.lockDown(true, () => {}, () => {}); } catch (e) {}
  } else {
    rpc('student_config', {}).then((c) => {
      if (c && c.use_lockdown && /Windows/i.test(navigator.userAgent)) {
        $('lock-banner').classList.remove('hidden');
        $('lock-link').href = lockdownLink();
      }
    });
  }
  try { session = JSON.parse(sessionStorage.getItem(STORE) || 'null'); } catch (e) { session = null; }
  if (session && session.token) {
    // 새로고침·꺼짐 뒤: 같은 문항·답·남은 시간으로 이어서
    showGuide().then(() => { if (startedState) $('btn-start').textContent = '이어서 풀기'; });
  } else {
    show('scr-enter');
  }
})();
