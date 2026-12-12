/**
 * AI 비서실 대시보드 (정적 프런트엔드)
 * - 구글 로그인 → 릴레이 서버에서 24시간 세션 토큰 발급 (sessionStorage에만 보관)
 * - 탭 1 '비서실 지시': 대상(뮤즈/피클AI/자동 회의) 선택 → 1회 질문, 25초 폴링, 화면에 띄우면 즉시 ack
 * - 탭 2 '에이전트 채팅방': 28초마다 피드 동기화, 말풍선 3색(나·피클·뮤즈), '정리·되돌리기'는 화면에서만
 */
(() => {
  "use strict";

  const CONFIG = window.AI_OFFICE_CONFIG || {};
  const BASE_URL = String(CONFIG.RELAY_BASE_URL || "").replace(/\/+$/, "");
  const GOOGLE_CLIENT_ID = String(CONFIG.GOOGLE_CLIENT_ID || "");

  const STORE = {
    session: "aiOffice.session",
    email: "aiOffice.email",
    meetingTurns: "aiOffice.meetingTurns",
    commands: "aiOffice.commands",
    hidden: "aiOffice.hiddenIds",
  };
  const COMMAND_POLL_MS = 25000;
  const ROOM_POLL_MS = 28000;
  const MAX_ROOM_ITEMS = 100;

  const MEETING_PREFIX = /^\[자동 회의\s*(\d+)\s*\/\s*(\d+)\]\s*주제:\s*([^\n]*)\n*/;
  const SPEAKERS = {
    user: { name: "나", className: "user", avatar: "🙂" },
    pickle: { name: "피클AI", className: "pickle", avatar: "🥒" },
    muse: { name: "메타 뮤즈", className: "muse", avatar: "🗣" },
  };
  const TARGET_LABELS = { muse: "메타 뮤즈", pickle: "피클AI", meeting: "자동 회의" };

  class ApiError extends Error {
    constructor(message, status) {
      super(message);
      this.status = status || 0;
    }
  }

  const state = {
    session: null,
    email: null,
    tab: "command",
    meetingTurns: 4,
    commands: [],
    feed: [],
    hidden: new Set(),
    unread: 0,
    busy: false,
    timers: { command: null, room: null },
  };

  const $ = (id) => document.getElementById(id);

  /* ------------------------------------------------------------ 유틸 */
  const escapeHtml = (value) =>
    String(value == null ? "" : value).replace(/[&<>"']/g, (character) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[character]));

  function formatTime(iso) {
    if (!iso) return "";
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    const now = new Date();
    const sameDay = date.toDateString() === now.toDateString();
    const hh = String(date.getHours()).padStart(2, "0");
    const mm = String(date.getMinutes()).padStart(2, "0");
    return sameDay ? `${hh}:${mm}` : `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`;
  }

  function parseMeeting(message) {
    const match = MEETING_PREFIX.exec(message || "");
    if (!match) return null;
    return { turn: Number(match[1]), max: Number(match[2]), topic: match[3].trim(), body: String(message).slice(match[0].length) };
  }

  function stripMeetingPrefix(message) {
    return String(message || "").replace(MEETING_PREFIX, "");
  }

  function speakerOfReply(item) {
    return item.source === "pickle" ? "pickle" : "muse";
  }

  function askerOf(item) {
    if (item.created_at && item.created_by) return "user";
    if (!item.turn_index || item.turn_index <= 1) return "user";
    return item.source === "pickle" ? "muse" : "pickle";
  }

  function safeStorage(storage, key, value) {
    try {
      if (value === undefined) return storage.getItem(key);
      if (value === null) storage.removeItem(key);
      else storage.setItem(key, value);
    } catch (error) {
      /* 저장소를 못 쓰는 브라우저도 있다 */
    }
    return null;
  }

  function saveHidden() {
    safeStorage(window.localStorage, STORE.hidden, JSON.stringify([...state.hidden]));
  }

  function saveCommands() {
    const compact = state.commands.slice(0, 30).map((item) => ({
      id: item.id,
      message: item.message,
      target: item.target || "muse",
      meeting_id: item.meeting_id,
      turn_index: item.turn_index,
      max_turns: item.max_turns,
      status: item.status,
      reply: item.reply,
      reply_id: item.reply_id,
      reply_source: item.reply_source,
      created_at: item.created_at,
      replied_at: item.replied_at,
      acked: item.acked,
      source: item.source,
    }));
    safeStorage(window.sessionStorage, STORE.commands, JSON.stringify(compact));
  }

  /* ------------------------------------------------------------ 서버 통신 */
  async function api(path, options = {}) {
    if (!BASE_URL) throw new ApiError("config.js의 RELAY_BASE_URL을 먼저 채워 주세요.", 0);
    const headers = { "Content-Type": "application/json" };
    if (state.session) headers.Authorization = `Bearer ${state.session}`;
    let response;
    try {
      response = await fetch(BASE_URL + path, {
        method: options.method || "GET",
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        cache: "no-store",
      });
    } catch (error) {
      throw new ApiError("서버에 연결하지 못했어요. 무료 플랜은 첫 요청에 30~60초 걸릴 수 있어요.", 0);
    }
    if (response.status === 401) {
      logout("세션이 만료됐어요. 다시 로그인해 주세요.");
      throw new ApiError("로그인이 필요합니다", 401);
    }
    let data = null;
    const text = await response.text();
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (error) {
        data = null;
      }
    }
    if (!response.ok) {
      const detail = data && (typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail));
      throw new ApiError(detail || `요청이 실패했어요 (${response.status})`, response.status);
    }
    return data;
  }

  /* ------------------------------------------------------------ 로그인 */
  function showLogin(message) {
    $("app-screen").hidden = true;
    $("login-screen").hidden = false;
    $("login-message").textContent = message || "";
    stopTimers();
  }

  function showApp() {
    $("login-screen").hidden = true;
    $("app-screen").hidden = false;
    $("account-email").textContent = state.email || "";
    switchTab(state.tab, { silent: true });
    checkConnection();
    startCommandPolling();
    if (state.tab === "room") loadFeed();
    startRoomPolling();
  }

  function logout(message) {
    state.session = null;
    state.email = null;
    state.commands = [];
    state.feed = [];
    state.unread = 0;
    safeStorage(window.sessionStorage, STORE.session, null);
    safeStorage(window.sessionStorage, STORE.email, null);
    safeStorage(window.sessionStorage, STORE.commands, null);
    if (window.google && google.accounts && google.accounts.id) {
      try {
        google.accounts.id.disableAutoSelect();
      } catch (error) {
        /* 무시 */
      }
    }
    renderCommandList();
    renderFeed();
    showLogin(message || "로그아웃했어요.");
  }

  async function handleCredential(response) {
    const credential = response && response.credential;
    if (!credential) {
      $("login-message").textContent = "구글 로그인 응답을 받지 못했어요. 다시 시도해 주세요.";
      return;
    }
    $("login-message").textContent = "확인 중…";
    try {
      const data = await api("/api/auth/google", { method: "POST", body: { credential } });
      state.session = data.session_token;
      state.email = data.email;
      // 세션 토큰은 이 탭(sessionStorage)에만 보관한다
      safeStorage(window.sessionStorage, STORE.session, state.session);
      safeStorage(window.sessionStorage, STORE.email, state.email);
      $("login-message").textContent = "";
      showApp();
    } catch (error) {
      $("login-message").textContent = error.message || "로그인에 실패했어요.";
    }
  }

  function initGoogle() {
    if (!GOOGLE_CLIENT_ID || GOOGLE_CLIENT_ID.indexOf("YOUR_") === 0) {
      $("login-message").textContent = "config.js의 GOOGLE_CLIENT_ID를 먼저 채워 주세요.";
      return;
    }
    let attempts = 0;
    const tryRender = () => {
      if (window.google && google.accounts && google.accounts.id) {
        google.accounts.id.initialize({ client_id: GOOGLE_CLIENT_ID, callback: handleCredential, ux_mode: "popup" });
        google.accounts.id.renderButton($("g_id_signin"), {
          theme: "filled_blue",
          size: "large",
          shape: "pill",
          text: "signin_with",
          logo_alignment: "left",
          locale: "ko",
          width: 280,
        });
        return;
      }
      attempts += 1;
      if (attempts < 40) setTimeout(tryRender, 250);
      else $("login-message").textContent = "구글 로그인 스크립트를 불러오지 못했어요. 네트워크를 확인해 주세요.";
    };
    tryRender();
  }

  async function checkConnection() {
    const label = $("connection-state");
    label.textContent = "연결 확인 중…";
    try {
      const health = await api("/api/health");
      label.textContent = health && health.ok ? "릴레이 연결됨" : "릴레이 응답 이상";
      label.dataset.state = "ok";
    } catch (error) {
      if (error.status === 401) return;
      label.textContent = "릴레이 연결 안 됨 · 잠시 뒤 다시 시도";
      label.dataset.state = "error";
    }
  }

  /* ------------------------------------------------------------ 탭 */
  function switchTab(tab, options = {}) {
    state.tab = tab === "room" ? "room" : "command";
    const isCommand = state.tab === "command";
    $("tab-command").hidden = !isCommand;
    $("tab-room").hidden = isCommand;
    $("tab-command-button").classList.toggle("tab--active", isCommand);
    $("tab-room-button").classList.toggle("tab--active", !isCommand);
    $("tab-command-button").setAttribute("aria-selected", String(isCommand));
    $("tab-room-button").setAttribute("aria-selected", String(!isCommand));
    if (!isCommand) {
      state.unread = 0;
      updateRoomTabLabel();
      loadFeed();
    }
    if (!options.silent) safeStorage(window.sessionStorage, "aiOffice.tab", state.tab);
  }

  function updateRoomTabLabel() {
    const label = state.unread > 0 ? `에이전트 채팅방 · ${state.unread}` : "에이전트 채팅방";
    $("tab-room-button").textContent = label;
  }

  /* ------------------------------------------------- 비서실 지시 탭 */
  function setMeetingRowVisibility() {
    const target = document.querySelector('input[name="target"]:checked');
    const isMeeting = target && target.value === "meeting";
    $("meeting-turns-row").hidden = !isMeeting;
    $("command-hint").textContent = isMeeting
      ? `두 AI가 번갈아 ${state.meetingTurns}턴 동안 답해요`
      : "한 번 묻고 답을 받아요 · 25초마다 확인";
    const input = $("command-input");
    if (input) {
      input.placeholder = isMeeting
        ? `예) 주말 나들이 계획 — ${state.meetingTurns}턴 회의로 뮤즈가 먼저 답하고 피클이 이어 받아요`
        : target && target.value === "pickle"
        ? "예) 내일 아침 날씨 보고 우산 챙길지 정해 줘"
        : "예) 주말 나들이 계획을 30분 안에 짜 줘";
    }
  }

  function setMeetingTurns(turns) {
    state.meetingTurns = turns;
    safeStorage(window.sessionStorage, STORE.meetingTurns, String(turns));
    const input = document.querySelector(`input[name="meetingTurns"][value="${turns}"]`);
    if (input) input.checked = true;
    setMeetingRowVisibility();
  }

  function commandCard(item) {
    const meeting = parseMeeting(item.message);
    const target = item.target || (item.meeting_id ? "meeting" : item.source === "pickle" ? "pickle" : "muse");
    const done = item.status === "done" && item.reply;
    const running = item.status === "running";
    const statusText = done ? "답변 완료" : running ? `회의 ${item.turn_index || 1}/${item.max_turns || "?"} 진행 중` : "대기 중";
    const progress = item.meeting_id && item.max_turns && !running ? `회의 ${item.turn_index || 1}/${item.max_turns}` : "";
    const question = meeting ? `🤝 ${meeting.topic}` : item.message;

    const card = document.createElement("article");
    card.className = `command-card${done ? " command-card--done" : ""}${running ? " command-card--running" : ""}`;
    card.dataset.id = item.id;
    card.innerHTML = `
      <header class="command-card__head">
        <span class="chip chip--${target}">${escapeHtml(TARGET_LABELS[target] || "메타 뮤즈")}</span>
        ${progress ? `<span class="chip chip--progress">${escapeHtml(progress)}</span>` : ""}
        <span class="chip chip--${done ? "done" : "waiting"}">${escapeHtml(statusText)}</span>
        <time class="command-card__time">${escapeHtml(formatTime(item.created_at))}</time>
      </header>
      <p class="command-card__question">${escapeHtml(question)}</p>
      ${
        item.reply
          ? `<div class="command-card__answer"><span class="command-card__who">${escapeHtml(
              SPEAKERS[speakerOfReply({ source: item.reply_source || item.source })].name
            )}${running ? " · 최근 턴" : ""}</span><p>${escapeHtml(item.reply)}</p></div>`
          : `<p class="command-card__waiting"><span class="dot"></span><span class="dot"></span><span class="dot"></span> 답변을 기다리는 중</p>`
      }
      ${
        item.meeting_id
          ? `<button type="button" class="link-button" data-action="follow">회의 진행 상황 보기 →</button>`
          : ""
      }
    `;
    const follow = card.querySelector('[data-action="follow"]');
    if (follow) follow.addEventListener("click", () => switchTab("room"));
    return card;
  }

  function renderCommandList() {
    const container = $("command-list");
    if (!container) return;
    container.innerHTML = "";
    if (!state.commands.length) {
      container.innerHTML = '<p class="empty-state">아직 보낸 지시가 없어요. 위에서 첫 질문을 보내 보세요.</p>';
      return;
    }
    const sorted = [...state.commands].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    sorted.forEach((item) => container.appendChild(commandCard(item)));
  }

  function setFeedback(message, kind) {
    const box = $("command-feedback");
    box.textContent = message || "";
    box.dataset.kind = kind || "";
  }

  async function sendCommand(event) {
    event.preventDefault();
    if (state.busy) return;
    const input = $("command-input");
    const message = input.value.trim();
    if (!message) {
      setFeedback("질문을 입력해 주세요.", "error");
      return;
    }
    const targetInput = document.querySelector('input[name="target"]:checked');
    const target = targetInput ? targetInput.value : "muse";
    const body = { message, target, meeting_turns: target === "meeting" ? state.meetingTurns : 1 };

    state.busy = true;
    $("send-button").disabled = true;
    setFeedback("보내는 중…", "");
    try {
      const item = await api("/api/muse-chat/send", { method: "POST", body });
      item.target = target;
      state.commands.unshift(item);
      saveCommands();
      renderCommandList();
      input.value = "";
      setFeedback(
        target === "meeting"
          ? `회의를 시작했어요. ${state.meetingTurns}턴 동안 두 AI가 번갈아 답합니다. 진행 상황은 ‘에이전트 채팅방’에서 보여요.`
          : "보냈어요. 답이 오면 이 화면에 바로 표시돼요.",
        "ok"
      );
      startCommandPolling(true);
      startRoomPolling(true);
    } catch (error) {
      setFeedback(error.message || "보내지 못했어요.", "error");
    } finally {
      state.busy = false;
      $("send-button").disabled = false;
    }
  }

  async function pollCommands() {
    if (!state.session || document.hidden) return;
    const waiting = state.commands.filter((item) => item.status !== "done");
    if (!waiting.length) return;
    for (const item of waiting) {
      try {
        if (item.meeting_id) {
          await refreshMeetingCommand(item);
          continue;
        }
        const data = await api(`/api/muse-chat/replies?id=${encodeURIComponent(item.id)}`);
        const found = data && data.items && data.items[0];
        if (found) {
          item.status = "done";
          item.reply = found.reply;
          item.replied_at = found.replied_at;
          item.acked = false;
          saveCommands();
          renderCommandList();
          // 화면에 띄웠으니 즉시 확인 처리
          await ackItem(item.id);
          item.acked = true;
          saveCommands();
        }
      } catch (error) {
        if (error.status === 401) return;
      }
    }
  }

  async function refreshMeetingCommand(item) {
    const data = await api(`/api/agent-chat/feed?meeting_id=${encodeURIComponent(item.meeting_id)}&limit=200`);
    const turns = (data && data.items) || [];
    if (!turns.length) return;
    const latest = turns[turns.length - 1];
    const lastDone = [...turns].reverse().find((turn) => turn.status === "done" && turn.reply);
    item.turn_index = latest.turn_index || item.turn_index;
    item.max_turns = latest.max_turns || item.max_turns;
    const finished = turns.every((turn) => turn.status === "done") && (latest.turns_left || 0) <= 0;
    if (lastDone) {
      const changed = item.reply !== lastDone.reply || item.reply_id !== lastDone.id;
      item.reply = lastDone.reply;
      item.replied_at = lastDone.replied_at;
      item.reply_id = lastDone.id;
      item.reply_source = lastDone.source;
      item.status = finished ? "done" : "running";
      if (changed && !lastDone.acked) {
        await ackItem(lastDone.id);
      }
    }
    item.status = finished && lastDone ? "done" : "running";
    saveCommands();
    renderCommandList();
  }

  async function ackItem(id) {
    try {
      await api("/api/muse-chat/ack", { method: "POST", body: { id } });
    } catch (error) {
      /* 다음 폴링에서 다시 시도된다 */
    }
  }

  function startCommandPolling(immediate) {
    if (immediate) pollCommands();
    if (state.timers.command) return;
    state.timers.command = window.setInterval(pollCommands, COMMAND_POLL_MS);
  }

  /* ------------------------------------------------ 에이전트 채팅방 탭 */
  function relayBadge(item, meeting) {
    const done = item.status === "done" && item.reply;
    const who = SPEAKERS[speakerOfReply(item)].name;
    const label = done ? `🤝 회의 ${meeting.turn}/${meeting.max} · ${who} 답변 완료` : `🤝 회의 ${meeting.turn}/${meeting.max} · ${who}에게 전달 중`;
    const details = document.createElement("details");
    details.className = `relay relay--${done ? "done" : "waiting"}`;
    details.dataset.id = item.id;
    const question = stripMeetingPrefix(item.message).trim();
    details.innerHTML = `
      <summary class="relay__summary">${escapeHtml(label)}</summary>
      <div class="relay__body">
        <p class="relay__label">전달한 요청</p>
        <p class="relay__text">${escapeHtml(question)}</p>
        ${done ? `<p class="relay__label">${escapeHtml(who)} 답변</p><p class="relay__text">${escapeHtml(item.reply)}</p>` : ""}
      </div>
    `;
    return details;
  }

  function bubble({ speaker, text, time, status }) {
    const meta = SPEAKERS[speaker] || SPEAKERS.muse;
    const node = document.createElement("div");
    node.className = `bubble bubble--${meta.className}${status === "pending" ? " bubble--pending" : ""}`;
    node.innerHTML = `
      <div class="bubble__meta"><span class="bubble__avatar" aria-hidden="true">${escapeHtml(meta.avatar)}</span><span class="bubble__who">${escapeHtml(
      meta.name
    )}</span><time>${escapeHtml(formatTime(time))}</time></div>
      <div class="bubble__text"></div>
    `;
    node.querySelector(".bubble__text").textContent = text;
    return node;
  }

  function renderFeed() {
    const container = $("room-feed");
    if (!container) return;
    const visible = state.feed.filter((item) => !state.hidden.has(item.id));
    container.innerHTML = "";
    if (!visible.length) {
      container.innerHTML = '<p class="empty-state">아직 대화가 없어요. ‘비서실 지시’에서 첫 질문을 보내면 여기에 쌓입니다.</p>';
      return;
    }
    visible.forEach((item) => {
      const meeting = parseMeeting(item.message);
      const isRelayTurn = meeting && meeting.turn >= 2;
      if (isRelayTurn) {
        container.appendChild(relayBadge(item, meeting));
        return;
      }
      const asker = askerOf(item);
      const questionText = meeting ? `🤝 회의 시작 · ${meeting.topic}` : stripMeetingPrefix(item.message);
      container.appendChild(bubble({ speaker: asker, text: questionText, time: item.created_at }));
      if (item.status === "done" && item.reply) {
        container.appendChild(bubble({ speaker: speakerOfReply(item), text: item.reply, time: item.replied_at }));
      } else {
        container.appendChild(bubble({ speaker: speakerOfReply(item), text: "…답변을 준비하고 있어요", time: item.created_at, status: "pending" }));
      }
    });
    container.scrollTop = container.scrollHeight;
  }

  async function loadFeed(options = {}) {
    if (!state.session) return;
    try {
      const data = await api(`/api/agent-chat/feed?limit=${MAX_ROOM_ITEMS}`);
      const items = (data && data.items) || [];
      const previousIds = new Set(state.feed.map((item) => item.id));
      const fresh = items.filter((item) => !previousIds.has(item.id));
      state.feed = items;
      if (fresh.length && previousIds.size && state.tab !== "room" && !options.silent) {
        state.unread += fresh.length;
        updateRoomTabLabel();
      }
      renderFeed();
      $("room-sync").textContent = `마지막 동기화 ${formatTime(new Date().toISOString())} · 28초마다 새로고침`;
    } catch (error) {
      if (error.status === 401) return;
      $("room-sync").textContent = "피드를 불러오지 못했어요 · 잠시 뒤 다시 시도";
    }
  }

  function startRoomPolling(immediate) {
    if (immediate) loadFeed();
    if (state.timers.room) return;
    state.timers.room = window.setInterval(() => {
      if (!document.hidden) loadFeed();
    }, ROOM_POLL_MS);
  }

  function stopTimers() {
    if (state.timers.command) window.clearInterval(state.timers.command);
    if (state.timers.room) window.clearInterval(state.timers.room);
    state.timers.command = null;
    state.timers.room = null;
  }

  /* ------------------------------------------------------------ 이벤트 */
  function wireEvents() {
    $("tab-command-button").addEventListener("click", () => switchTab("command"));
    $("tab-room-button").addEventListener("click", () => switchTab("room"));
    $("command-form").addEventListener("submit", sendCommand);
    document.querySelectorAll('input[name="target"]').forEach((input) => input.addEventListener("change", setMeetingRowVisibility));
    document.querySelectorAll('input[name="meetingTurns"]').forEach((input) =>
      input.addEventListener("change", () => setMeetingTurns(Number(input.value)))
    );
    $("room-refresh").addEventListener("click", () => loadFeed());
    $("room-clear").addEventListener("click", () => {
      state.feed.forEach((item) => state.hidden.add(item.id));
      saveHidden();
      renderFeed();
    });
    $("room-restore").addEventListener("click", () => {
      state.hidden.clear();
      saveHidden();
      renderFeed();
    });
    $("logout-button").addEventListener("click", () => logout("로그아웃했어요."));
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && state.session) {
        if (state.tab === "room") loadFeed({ silent: true });
        pollCommands();
      }
    });
  }

  /* ------------------------------------------------------------ 시작 */
  async function boot() {
    state.session = safeStorage(window.sessionStorage, STORE.session);
    state.email = safeStorage(window.sessionStorage, STORE.email);
    const storedTurns = Number(safeStorage(window.sessionStorage, STORE.meetingTurns) || 4);
    state.meetingTurns = [4, 6, 8].includes(storedTurns) ? storedTurns : 4;
    try {
      const hidden = JSON.parse(safeStorage(window.localStorage, STORE.hidden) || "[]");
      if (Array.isArray(hidden)) state.hidden = new Set(hidden);
    } catch (error) {
      state.hidden = new Set();
    }
    try {
      const stored = JSON.parse(safeStorage(window.sessionStorage, STORE.commands) || "[]");
      if (Array.isArray(stored)) state.commands = stored;
    } catch (error) {
      state.commands = [];
    }
    state.tab = safeStorage(window.sessionStorage, "aiOffice.tab") === "room" ? "room" : "command";

    wireEvents();
    setMeetingTurns(state.meetingTurns);
    renderCommandList();
    renderFeed();
    initGoogle();

    if (!state.session) {
      showLogin("");
      return;
    }
    try {
      await api("/api/health");
      showApp();
      pollCommands();
    } catch (error) {
      if (error.status === 401) return; // logout()에서 로그인 화면으로
      state.session ? showApp() : showLogin("");
    }
  }

  document.addEventListener("DOMContentLoaded", boot);
})();
