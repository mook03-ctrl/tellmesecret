import { initializeApp } from "https://www.gstatic.com/firebasejs/10.9.0/firebase-app.js";
import { getAnalytics } from "https://www.gstatic.com/firebasejs/10.9.0/firebase-analytics.js";
import {
  getFirestore, collection, addDoc, onSnapshot, serverTimestamp, query,
  orderBy, limit, doc, increment, setDoc, updateDoc, where
} from "https://www.gstatic.com/firebasejs/10.9.0/firebase-firestore.js";

/* =====================================================================
   todac.me — 1F 오늘의 찌라시 로비 ↔ B1 비밀 익명 라운지
   ===================================================================== */

const firebaseConfig = {
  apiKey: "AIzaSyBUqe-XAbE1XkUh0i511LJ82emllR1AAFQ",
  authDomain: "tellmescret.firebaseapp.com",
  projectId: "tellmescret",
  storageBucket: "tellmescret.firebasestorage.app",
  messagingSenderId: "373304860236",
  appId: "1:373304860236:web:f70646ad6e4c0f68361ee9",
  measurementId: "G-V1V7P6L0RT"
};

let db = null;
try {
  const app = initializeApp(firebaseConfig);
  db = getFirestore(app);
  try { getAnalytics(app); } catch (e) { /* analytics unavailable */ }
} catch (e) {
  console.warn("[todac] firebase init failed", e);
}

// Firestore 규칙상 새 컬렉션(todac_votes 등)은 막혀 있어(403), todac.me가 이미 쓰는
// `secrets` 컬렉션 안에 kind로 구분되는 문서를 함께 둔다.
//  - 비밀 메모: 기존 그대로 (kind 없음 또는 kind:'secret')
//  - 1F 신빙성 투표 집계: secrets/todac_votes_YYYY-MM-DD  (kind:'todac_votes', createdAt 없음)
//  - 1F 한 줄 평: kind:'todac_comment'
// 목록 쿼리가 createdAt 기준이라 투표 문서는 섞이지 않고, 한 줄 평은 kind로 걸러낸다.
const VOTE_DOC_PREFIX = "todac_votes_";
const PROMOTE_THRESHOLD = 5;          // B1 비밀 글이 1F 찌라시로 승격되는 데 필요한 승격 투표 수
const PROMO_CARD_PREFIX = "promo_";   // 1F 승격 카드의 신빙성·한 줄 평 cardId 접두어
const TAG_LIST = ["회사뒷담", "업계카더라", "연애비밀", "아무말"];
const CAT_OF_TAG = { "회사뒷담": "Company", "업계카더라": "Society", "연애비밀": "Personal", "아무말": "Personal" };
const FEED_PAGE = 24;
const NOTES_LIMIT = 300;

const LS_KEYS = {
  myVotes: "todac_my_votes_v1",
  localVotes: "todac_local_votes_v1",
  localComments: "todac_local_comments_v1",
  myReacts: "todac_my_reacts_v1",
  localReacts: "todac_local_reacts_v1",
  lastComment: "todac_last_comment_v1",
  lastSecret: "todac_last_secret_v1",
  myPromotes: "todac_my_promotes_v1"
};

function readLS(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const val = JSON.parse(raw);
    return val == null ? fallback : val;
  } catch (e) { return fallback; }
}
function writeLS(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) { /* storage full/blocked */ }
}

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function escHTML(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function pad2(n) { return String(n).padStart(2, "0"); }

function kstDateStr(ms = Date.now()) {
  const d = new Date(ms + 9 * 3600 * 1000);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function fmtRelative(ms) {
  if (!ms) return "방금 전";
  const diff = Date.now() - ms;
  if (diff < 0 || diff < 60000) return "방금 전";
  if (diff < 3600000) return `${Math.floor(diff / 60000)}분 전`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}시간 전`;
  if (diff < 7 * 86400000) return `${Math.floor(diff / 86400000)}일 전`;
  const d = new Date(ms);
  return `${d.getFullYear()}.${pad2(d.getMonth() + 1)}.${pad2(d.getDate())}`;
}

function fmtDateKr(dateStr) {
  const [y, m, d] = String(dateStr || kstDateStr()).split("-").map(Number);
  if (!y || !m || !d) return dateStr || "";
  const wd = "일월화수목금토"[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${y}.${pad2(m)}.${pad2(d)} (${wd})`;
}

/* ---------------- state ---------------- */
const state = {
  floor: "1f",
  isMoving: false,
  briefing: null,
  briefingError: false,

  fbVotes: {},
  fbVotesLive: false,
  votesAttached: false,
  localVotes: readLS(LS_KEYS.localVotes, {}),
  myVotes: readLS(LS_KEYS.myVotes, {}),

  secrets: [],
  notesSig: "",
  renderedIds: new Set(),
  fbNotesLive: false,

  comments: [],                    // Firestore에서 온 한 줄 평
  localComments: readLS(LS_KEYS.localComments, []),

  myReacts: readLS(LS_KEYS.myReacts, {}),
  localReacts: readLS(LS_KEYS.localReacts, {}),

  revealed: new Set(),
  openComments: new Set(),
  filter: "all",
  feedLimit: FEED_PAGE,

  // 1F 승격 찌라시 (secrets.promoteVotes >= PROMOTE_THRESHOLD)
  promoted: [],
  fbPromotedLive: false,
  promotedAttached: false,
  promotedSig: "",
  myPromotes: readLS(LS_KEYS.myPromotes, {}),

  // 공유 딥링크 (?secret=<docId>#b1 / ?card=<cardId>#1f)
  focusSecretId: null,
  focusSecretLabel: "🔗 공유된 비밀",
  focusSecretScrolled: false,
  focusSecretMissingChecked: false,
  focusCardId: null,
  focusCardScrolled: false,

  // B1 피드: 7일 지난 비밀은 "지난 비밀 보기" 접기
  showOldSecrets: false
};

/* ---------------- DOM refs ---------------- */
let gridEl, promotedSectionEl, promotedGridEl, promotedCountEl;
let tickerTrackEl, feedEl, feedEmptyEl, feedMoreEl;
let toastTimer = null;

function toast(msg) {
  const el = $("#toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2400);
}

/* =====================================================================
   공유 & 딥링크
   ===================================================================== */
function copyToClipboard(text, okMsg) {
  const fallback = () => {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-1000px";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand("copy");
      ta.remove();
      toast(ok ? okMsg : "링크를 복사하지 못했어요: " + text);
    } catch (e) {
      toast("링크를 복사하지 못했어요: " + text);
    }
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => toast(okMsg)).catch(fallback);
  } else {
    fallback();
  }
}

const SECRET_SHARE_TITLE = "B1에 누가 비밀 하나 올렸다 — 5표면 1면 찌라시";
const SECRET_SHARE_TEXT = "🤫 익명으로 남긴 비밀인데 5표 모이면 1면 찌라시 된대";
const SECRET_PROMOTED_TEXT = "B1 비밀 메모가 1F 오늘의 찌라시로 승격됐어요!";

async function shareUrl(url, text, okMsg, title) {
  const coarse = window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
  if (coarse && typeof navigator.share === "function") {
    try {
      await navigator.share({ title: title || "todac.me — 오늘의 찌라시", text, url });
      return;
    } catch (err) {
      if (err && err.name === "AbortError") return; // 사용자가 공유 시트를 닫음
      /* 공유 시트를 못 쓰면 클립보드 복사로 이어 간다 */
    }
  }
  // 데스크톱·복사 폴백: 링크만이 아니라 문구와 링크를 함께 복사한다
  copyToClipboard(text ? `${text} ${url}` : url, okMsg);
}

// 비밀 공유 주소: 미승격 글은 B1 전용 미리보기 카드를 쓰는 b1.html로 보낸다
function secretShareUrl(note) {
  if ((Number(note && note.promoteVotes) || 0) >= PROMOTE_THRESHOLD) {
    return `${location.origin}/?card=${encodeURIComponent(promoCardId(note.id))}#1f`;
  }
  return `${location.origin}/b1.html?secret=${encodeURIComponent(note.id)}#b1`;
}

function shareSecret(noteId) {
  const note = state.secrets.find((n) => n.id === noteId);
  if (!note) return;
  const promoted = (Number(note.promoteVotes) || 0) >= PROMOTE_THRESHOLD;
  const url = secretShareUrl(note);
  if (promoted) {
    shareUrl(url, SECRET_PROMOTED_TEXT, "🔗 문구와 링크가 복사됐어요! 친구에게 공유해 보세요", "오늘의 찌라시 승격 카드 | todac.me");
    return;
  }
  shareUrl(url, SECRET_SHARE_TEXT, "🔗 문구와 링크가 복사됐어요! 친구에게 표를 모아보세요", SECRET_SHARE_TITLE);
}

// X 공유 intent (데스크톱·모바일 공통)
function shareSecretToX(noteId) {
  const note = state.secrets.find((n) => n.id === noteId);
  if (!note) return;
  const promoted = (Number(note.promoteVotes) || 0) >= PROMOTE_THRESHOLD;
  const text = promoted ? SECRET_PROMOTED_TEXT : SECRET_SHARE_TEXT;
  const url = secretShareUrl(note);
  const intent = `https://twitter.com/intent/tweet?text=${encodeURIComponent(text)}&url=${encodeURIComponent(url)}`;
  window.open(intent, "_blank", "noopener,noreferrer");
}

function shareCard(cardId) {
  const url = `${location.origin}/?card=${encodeURIComponent(cardId)}#1f`;
  shareUrl(url, "todac.me — 오늘의 찌라시", "🔗 문구와 링크가 복사됐어요! 친구에게 공유해 보세요");
}

// ?secret= 딥링크: B1 피드에서 대상을 최상단으로 올리고 화면에 보여 준다
function scrollToFocusSecret() {
  if (!state.focusSecretId || state.focusSecretScrolled || !feedEl) return;
  const cardEl = feedEl.querySelector(`.secret-card[data-id="${CSS.escape(state.focusSecretId)}"]`);
  if (!cardEl) return;
  state.focusSecretScrolled = true;
  window.setTimeout(() => {
    try { cardEl.scrollIntoView({ behavior: "smooth", block: "center" }); }
    catch (e) { cardEl.scrollIntoView(); }
  }, 260);
}

// ?card= 딥링크: 1F 카드로 스크롤 (승격 카드는 promoted 그리드에 있다)
function scrollToFocusCard() {
  if (!state.focusCardId || state.focusCardScrolled) return;
  const cardEl = findCardEl(state.focusCardId);
  if (!cardEl) return;
  state.focusCardScrolled = true;
  window.setTimeout(() => {
    try { cardEl.scrollIntoView({ behavior: "smooth", block: "center" }); }
    catch (e) { cardEl.scrollIntoView(); }
  }, 260);
}

/* =====================================================================
   엘리베이터 층 전환
   ===================================================================== */
function applyFloor(floor, { animateSection = true } = {}) {
  state.floor = floor;
  document.body.dataset.floor = floor;

  const led = $("#floor-led");
  const arrow = $("#lift-arrow");
  if (led) led.textContent = floor === "1f" ? "1F" : "B1";
  if (arrow) arrow.textContent = floor === "1f" ? "▲" : "▼";

  const sec1 = $("#floor-1f");
  const secB = $("#floor-b1");
  if (sec1) sec1.hidden = floor !== "1f";
  if (secB) secB.hidden = floor !== "b1";

  $$(".floor-btn").forEach((b) => {
    const on = b.dataset.floor === floor;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", on ? "true" : "false");
  });

  const activeSec = floor === "1f" ? sec1 : secB;
  if (activeSec && animateSection) {
    activeSec.classList.remove("enter");
    void activeSec.offsetWidth;
    activeSec.classList.add("enter");
  }

  try {
    if (floor === "b1") history.replaceState(null, "", location.pathname + location.search + "#b1");
    else history.replaceState(null, "", location.pathname + location.search);
  } catch (e) { /* file:// 등 */ }
}

function rideTo(floor) {
  if (floor === state.floor || state.isMoving) return;
  const reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduced) {
    applyFloor(floor);
    window.scrollTo(0, 0);
    return;
  }
  state.isMoving = true;

  const doors = $("#lift-doors");
  const sign = $("#door-sign");
  const panel = $("#lift-panel");
  if (sign) sign.textContent = floor === "b1" ? "▼ B1" : "▲ 1F";
  if (panel) panel.classList.add("moving");

  if (doors) {
    doors.classList.remove("riding");
    void doors.offsetWidth;
    doors.classList.add("riding");
  }

  // 문이 닫힌 순간(약 0.47s)에 층을 바꾼다
  window.setTimeout(() => {
    applyFloor(floor);
    window.scrollTo(0, 0);
  }, 470);
  window.setTimeout(() => {
    if (doors) doors.classList.remove("riding");
    if (panel) panel.classList.remove("moving");
    state.isMoving = false;
  }, 1020);
}

/* =====================================================================
   1F — 오늘의 찌라시 로비
   ===================================================================== */
function renderSkeletons() {
  if (!gridEl) return;
  gridEl.innerHTML = Array.from({ length: 4 }).map(() => '<div class="brief-skeleton" aria-hidden="true"></div>').join("");
}

async function loadBriefing() {
  renderSkeletons();
  try {
    const res = await fetch("data/daily-briefing.json", { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    if (!data || !Array.isArray(data.cards) || data.cards.length === 0) throw new Error("empty briefing");
    state.briefing = data;
    state.briefingError = false;
    applyBriefing();
  } catch (err) {
    console.warn("[todac] briefing load failed", err);
    state.briefingError = true;
    showBriefingError();
  }
}

function showBriefingError() {
  if (!gridEl) return;
  gridEl.innerHTML = `
    <div class="brief-error">
      <p>오늘의 찌라시를 불러오지 못했어요.<br>연결을 확인하고 다시 시도해 주세요.</p>
      <button type="button" class="brief-retry" id="brief-retry">다시 불러오기</button>
    </div>`;
  const intro = $("#briefing-intro");
  if (intro) intro.textContent = "오늘의 이슈를 불러오는 데 실패했어요.";
}

function applyBriefing() {
  const b = state.briefing;
  const dateEl = $("#briefing-date");
  const edEl = $("#briefing-edition");
  const introEl = $("#briefing-intro");
  if (dateEl) dateEl.textContent = fmtDateKr(b.date);
  if (edEl && b.edition) {
    const parts = String(b.edition).trim().split(/\s+/);
    edEl.textContent = parts[parts.length - 1] || b.edition;
  }
  if (introEl) introEl.textContent = b.intro || "오늘의 이슈를 한눈에 훑어보세요.";
  renderTicker();
  renderBriefing();
  // 이미 열려 있던 댓글/게이지 상태 반영
  updateAllGauges();
  renderAllComments();
}

function tickerItems() {
  const promoItems = getPromotedNotes().slice(0, 3).map((n) => {
    const line = String(n.text).replace(/\s+/g, " ").trim();
    const cut = line.length > 46 ? line.slice(0, 46) + "…" : line;
    return `[제보 승격] ${cut}`;
  });
  const base = (state.briefing && Array.isArray(state.briefing.ticker))
    ? state.briefing.ticker.filter(Boolean)
    : [];
  return promoItems.concat(base);
}

function renderTicker() {
  if (!tickerTrackEl) return;
  const items = tickerItems();
  if (items.length === 0) {
    tickerTrackEl.innerHTML = '<span class="ticker-item">오늘의 찌라시가 곧 올라옵니다</span>';
    return;
  }
  const one = items.map((t) => `<span class="ticker-item">${escHTML(t)}</span>`).join("");
  // 끊김 없는 루프를 위해 두 번 반복
  tickerTrackEl.innerHTML = one + one;
  const totalLen = items.join(" ").length;
  const dur = Math.min(90, Math.max(24, Math.round(totalLen * 0.32)));
  tickerTrackEl.style.animationDuration = dur + "s";
}

// 일반 찌라시 카드와 B1 제보 승격 카드가 함께 쓰는 신빙성 O/X 게이지 + 익명 한 줄 평 블록
function credAndCommentsHTML() {
  return `
      <div class="credibility">
        <div class="cred-head">
          <span class="cred-head-title">📊 신빙성 게이지</span>
          <span class="cred-votes">아직 판정 없음</span>
        </div>
        <div class="cred-bar empty" role="img" aria-label="진짜일 듯 대 카더라 비율">
          <div class="cred-o"></div>
          <div class="cred-x"></div>
        </div>
        <div class="cred-labels">
          <span class="lbl-o">⭕ 진짜일 듯 <b>—%</b></span>
          <span class="lbl-x">❌ 카더라 <b>—%</b></span>
        </div>
        <div class="cred-buttons">
          <button type="button" class="vote-btn vote-o" data-vote="o" aria-label="진짜일 듯에 투표">⭕ 진짜일 듯</button>
          <button type="button" class="vote-btn vote-x" data-vote="x" aria-label="카더라에 투표">❌ 카더라</button>
        </div>
      </div>

      <div class="comments">
        <button type="button" class="comments-toggle" aria-expanded="false">
          <span>💬 익명 한 줄 평</span>
          <span class="c-count">0</span>
          <span class="c-arrow">▾</span>
        </button>
        <div class="comments-body" hidden>
          <form class="comment-form" autocomplete="off">
            <input type="text" maxlength="80" placeholder="한 줄 평을 남겨보세요 (익명, 최대 80자)" aria-label="한 줄 평 입력">
            <button type="submit">등록</button>
          </form>
          <ul class="comment-list"></ul>
        </div>
      </div>`;
}

function renderBriefing() {
  if (!gridEl || !state.briefing) return;
  const cards = state.briefing.cards;
  gridEl.innerHTML = cards.map((c) => {
    const id = escHTML(c.id);
    const tone = escHTML(c.tone || "tech");
    const summary = (c.summary || []).map((line) => `<li>${escHTML(line)}</li>`).join("");
    const tags = (c.tags || []).map((t) => `<span>#${escHTML(String(t).replace(/^#/, ""))}</span>`).join("");
    const src = c.source && c.source.url
      ? `<a href="${escHTML(c.source.url)}" target="_blank" rel="noopener noreferrer">${escHTML(c.source.name || "출처")}</a>${c.source.date ? " · " + escHTML(c.source.date) : ""}`
      : (c.source ? escHTML(c.source.name || "") : "");
    const isRumour = /루머|카더라/.test(c.category || "");
    const isFocus = !!state.focusCardId && state.focusCardId === c.id;
    return `
    <article class="brief-card tone-${tone}${isFocus ? " deep-focus" : ""}" data-card="${id}">
      <div class="brief-top">
        <span class="cat-badge">${escHTML(c.category || "이슈")}</span>
        ${isRumour ? '<span class="rumour-flag">카더라 · 확인 중</span>' : ""}
        ${isFocus ? '<span class="focus-badge">🔗 공유된 찌라시</span>' : ""}
        <button type="button" class="card-share-btn" data-action="share-card" aria-label="이 찌라시 공유하기">🔗 공유</button>
      </div>
      <h2 class="brief-title">${escHTML(c.title)}</h2>
      <ul class="brief-summary">${summary}</ul>
      <div class="brief-tags">${tags}</div>
      <div class="brief-source">출처 ${src}</div>
      ${credAndCommentsHTML()}
    </article>`;
  }).join("");

  cards.forEach((c) => { updateGauge(c.id); });
  renderAllComments();
  scrollToFocusCard();
}
function getCounts(cardId) {
  const src = state.fbVotesLive ? state.fbVotes : state.localVotes;
  const c = src[cardId] || {};
  return { o: Number(c.o) || 0, x: Number(c.x) || 0 };
}

function adjustLocalCountMap(cardId, choice, delta) {
  const map = state.fbVotesLive ? state.fbVotes : state.localVotes;
  map[cardId] = map[cardId] || { o: 0, x: 0 };
  map[cardId][choice] = Math.max(0, (Number(map[cardId][choice]) || 0) + delta);
}

function findCardEl(cardId) {
  const sel = `.brief-card[data-card="${CSS.escape(cardId)}"]`;
  return (gridEl && gridEl.querySelector(sel)) || (promotedGridEl && promotedGridEl.querySelector(sel)) || null;
}

function updateGauge(cardId) {
  const el = findCardEl(cardId);
  if (!el) return;
  const { o, x } = getCounts(cardId);
  const total = o + x;
  const bar = el.querySelector(".cred-bar");
  const oBar = el.querySelector(".cred-o");
  const xBar = el.querySelector(".cred-x");
  const oPctEl = el.querySelector(".lbl-o b");
  const xPctEl = el.querySelector(".lbl-x b");
  const votesEl = el.querySelector(".cred-votes");
  const my = state.myVotes[cardId];

  if (!bar) return;
  if (total === 0) {
    bar.classList.add("empty");
    oBar.style.width = "0%";
    xBar.style.width = "0%";
    oPctEl.textContent = "—%";
    xPctEl.textContent = "—%";
    votesEl.textContent = "아직 판정 없음 · 첫 판정을 남겨보세요";
  } else {
    const oPct = Math.round((o / total) * 100);
    const xPct = 100 - oPct;
    bar.classList.remove("empty");
    oBar.style.width = oPct + "%";
    xBar.style.width = xPct + "%";
    oPctEl.textContent = oPct + "%";
    xPctEl.textContent = xPct + "%";
    votesEl.textContent = `익명 판정 ${total}표`;
  }
  el.querySelectorAll(".vote-btn").forEach((b) => {
    const on = b.dataset.vote === my;
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", on ? "true" : "false");
  });
}

function updateAllGauges() {
  if (!gridEl && !promotedGridEl) return;
  if (gridEl) $$(".brief-card", gridEl).forEach((el) => updateGauge(el.dataset.card));
  if (promotedGridEl) $$(".brief-card", promotedGridEl).forEach((el) => updateGauge(el.dataset.card));
}

function votesDocId() {
  return VOTE_DOC_PREFIX + ((state.briefing && state.briefing.date) || kstDateStr());
}

function attachVotesListener() {
  if (!db || state.votesAttached) return;
  state.votesAttached = true;
  const ref = doc(db, "secrets", votesDocId());
  onSnapshot(ref, (snap) => {
    state.fbVotesLive = true;
    const map = {};
    if (snap.exists()) {
      const d = snap.data() || {};
      Object.keys(d).forEach((k) => {
        const m = /^([ox])_(.+)$/.exec(k);
        if (!m) return;
        const id = m[2];
        map[id] = map[id] || { o: 0, x: 0 };
        map[id][m[1]] = Number(d[k]) || 0;
      });
    }
    state.fbVotes = map;
    updateAllGauges();
  }, (err) => {
    console.warn("[todac] votes listener failed", err);
    state.fbVotesLive = false;
    updateAllGauges();
  });
}

async function castVote(cardId, choice) {
  if (choice !== "o" && choice !== "x") return;
  const prev = state.myVotes[cardId] || null;
  if (prev === choice) return;

  state.myVotes[cardId] = choice;
  writeLS(LS_KEYS.myVotes, state.myVotes);

  if (prev) adjustLocalCountMap(cardId, prev, -1);
  adjustLocalCountMap(cardId, choice, 1);

  // Firestore에 연결돼 있지 않거나 이미 실패한 경우: 로컬 카운트로 유지
  if (!db || !state.fbVotesLive) {
    // fbVotesLive 전 첫 클릭: fb가 살아 있으면 낙관적 fbVotes에 반영되도록 fbVotes에 기록
    if (db && !state.fbVotesLive) {
      // 아직 스냅샷을 못 받은 상태 — 일단 로컬에 저장하고, fb 스냅샷 오면 그 값 기준으로 덮어쓴다
      state.localVotes[cardId] = state.localVotes[cardId] || { o: 0, x: 0 };
    }
    writeLS(LS_KEYS.localVotes, state.localVotes);
    updateGauge(cardId);
    if (!db) return;
  }

  if (!db) { updateGauge(cardId); return; }

  updateGauge(cardId);
  try {
    const payload = {
      kind: "todac_votes",
      date: (state.briefing && state.briefing.date) || kstDateStr(),
      updatedAt: serverTimestamp()
    };
    payload[`${choice}_${cardId}`] = increment(1);
    if (prev && prev !== choice) payload[`${prev}_${cardId}`] = increment(-1);
    await setDoc(doc(db, "secrets", votesDocId()), payload, { merge: true });
  } catch (e) {
    console.warn("[todac] vote sync failed — local fallback", e);
    // 서버 저장 실패: 낙관적으로 반영했던 fbVotes 값을 로컬에 옮긴다
    if (state.fbVotesLive) {
      state.localVotes[cardId] = Object.assign({ o: 0, x: 0 }, state.fbVotes[cardId] || {});
    }
    state.fbVotesLive = false;
    writeLS(LS_KEYS.localVotes, state.localVotes);
    updateGauge(cardId);
  }
}

/* ---------------- 1F 익명 한 줄 평 ---------------- */
function allCommentsFor(cardId) {
  const merged = state.comments.concat(state.localComments || []);
  return merged
    .filter((c) => c.cardId === cardId)
    .sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
}

function renderCommentsFor(cardId) {
  const cardEl = findCardEl(cardId);
  if (!cardEl) return;
  const list = cardEl.querySelector(".comment-list");
  const countEl = cardEl.querySelector(".c-count");
  const items = allCommentsFor(cardId);
  if (countEl) countEl.textContent = String(items.length);
  if (!list) return;
  if (items.length === 0) {
    list.innerHTML = '<li class="comment-empty">아직 한 줄 평이 없어요. 첫 평을 남겨보세요.</li>';
    return;
  }
  list.innerHTML = items.map((c) => `
    <li>
      <span class="comment-meta">익명${c.local ? " · 이 기기" : ""} · ${escHTML(fmtRelative(c.createdAtMs))}</span>
      ${escHTML(c.text)}
    </li>`).join("");
}

function renderAllComments() {
  if (!gridEl && !promotedGridEl) return;
  const ids = new Set();
  if (state.briefing && Array.isArray(state.briefing.cards)) state.briefing.cards.forEach((c) => ids.add(c.id));
  if (gridEl) $$(".brief-card", gridEl).forEach((el) => ids.add(el.dataset.card));
  if (promotedGridEl) $$(".brief-card", promotedGridEl).forEach((el) => ids.add(el.dataset.card));
  ids.forEach((id) => renderCommentsFor(id));
}

function toggleComments(cardEl) {
  const toggle = cardEl.querySelector(".comments-toggle");
  const body = cardEl.querySelector(".comments-body");
  if (!toggle || !body) return;
  const open = !body.hidden;
  body.hidden = open;
  toggle.setAttribute("aria-expanded", open ? "false" : "true");
  const id = cardEl.dataset.card;
  if (open) state.openComments.delete(id);
  else {
    state.openComments.add(id);
    renderCommentsFor(id);
    const input = body.querySelector("input");
    if (input && window.matchMedia("(pointer: fine)").matches) input.focus({ preventScroll: true });
  }
}

async function submitComment(cardId, rawText, inputEl) {
  const text = rawText.replace(/\s+/g, " ").trim();
  if (!text) { toast("한 줄 평을 입력해 주세요"); if (inputEl) inputEl.focus(); return; }
  if (text.length > 80) { toast("80자 이내로 적어주세요"); return; }
  if (/https?:\/\/|www\./i.test(text)) { toast("링크는 올릴 수 없어요"); return; }

  const last = readLS(LS_KEYS.lastComment, null);
  if (last && last.text === text && Date.now() - last.at < 20000) {
    toast("방금 남긴 평과 같아요");
    return;
  }
  writeLS(LS_KEYS.lastComment, { text, at: Date.now() });

  const dateStr = (state.briefing && state.briefing.date) || kstDateStr();
  if (inputEl) inputEl.value = "";
  if (inputEl) inputEl.blur();

  if (db) {
    try {
      await addDoc(collection(db, "secrets"), {
        kind: "todac_comment",
        cardId,
        date: dateStr,
        text,
        createdAt: serverTimestamp()
      });
      toast("💬 한 줄 평을 남겼어요");
      return;
    } catch (e) {
      console.warn("[todac] comment save failed — local fallback", e);
    }
  }
  // 로컬 폴백
  state.localComments = state.localComments || [];
  state.localComments.push({ id: "local_" + Date.now(), cardId, text, createdAtMs: Date.now(), local: true });
  writeLS(LS_KEYS.localComments, state.localComments);
  renderCommentsFor(cardId);
  toast("💬 이 기기에 한 줄 평을 저장했어요");
}

/* =====================================================================
   1F — B1 제보 승격 찌라시 (secrets.promoteVotes >= PROMOTE_THRESHOLD)
   ===================================================================== */
function promoCardId(docId) {
  return PROMO_CARD_PREFIX + docId;
}

function getPromotedNotes() {
  const src = state.fbPromotedLive
    ? state.promoted
    : state.secrets.filter((n) => (Number(n.promoteVotes) || 0) >= PROMOTE_THRESHOLD);
  return src
    .filter((n) => n && n.text && !n.adult)
    .sort((a, b) => (b.promotedAtMs || b.createdAtMs || 0) - (a.promotedAtMs || a.createdAtMs || 0));
}

function recoverOpenComments(cardEl, cardId) {
  if (!state.openComments.has(cardId)) return;
  const toggle = cardEl.querySelector(".comments-toggle");
  const body = cardEl.querySelector(".comments-body");
  if (toggle && body) {
    body.hidden = false;
    toggle.setAttribute("aria-expanded", "true");
  }
}

function promotedCardHTML(n) {
  const cid = promoCardId(n.id);
  const tag = effectiveTag({ bTag: n.bTag, tag: n.tag, category: n.category });
  const votes = Math.max(PROMOTE_THRESHOLD, Number(n.promoteVotes) || 0);
  const whenMs = n.promotedAtMs || n.createdAtMs;
  const when = whenMs ? ` · ${escHTML(fmtRelative(whenMs))} 승격` : "";
  const isFocus = !!state.focusCardId && state.focusCardId === cid;
  return `
    <article class="brief-card tone-promo promoted-card${isFocus ? " deep-focus" : ""}" data-card="${escHTML(cid)}" data-promoted-id="${escHTML(n.id)}">
      <div class="brief-top">
        <span class="cat-badge promo-badge">[🔥 B1 제보 승격]</span>
        <span class="promo-tag-chip">#${escHTML(tag)}</span>
        <span class="rumour-flag">B1 비밀 제보 · ${votes}표</span>
        ${isFocus ? '<span class="focus-badge">🔗 공유된 찌라시</span>' : ""}
        <button type="button" class="card-share-btn" data-action="share-card" aria-label="이 찌라시 공유하기">🔗 공유</button>
      </div>
      <h2 class="brief-title promo-title">${escHTML(n.text)}</h2>
      <div class="brief-source promo-meta">B1 비밀 익명 라운지에서 투표로 승격됨${when}</div>
      ${credAndCommentsHTML()}
    </article>`;
}

function renderPromoted() {
  if (!promotedGridEl) return;
  const list = getPromotedNotes();
  const sig = list.map((n) => `${n.id}:${n.promoteVotes}:${n.promotedAtMs || 0}:${n.text.length}`).join("|");
  if (sig !== state.promotedSig) {
    state.promotedSig = sig;
    promotedGridEl.innerHTML = list.map((n) => promotedCardHTML(n)).join("");
    list.forEach((n) => {
      const cid = promoCardId(n.id);
      const cardEl = findCardEl(cid);
      if (cardEl) recoverOpenComments(cardEl, cid);
      updateGauge(cid);
      renderCommentsFor(cid);
    });
  }
  if (promotedSectionEl) promotedSectionEl.hidden = list.length === 0;
  if (promotedCountEl) promotedCountEl.textContent = String(list.length);
  renderTicker();
  scrollToFocusCard();
}

function attachPromotedListener() {
  if (!db || state.promotedAttached) return;
  state.promotedAttached = true;
  const q = query(
    collection(db, "secrets"),
    where("promoteVotes", ">=", PROMOTE_THRESHOLD)
  );
  onSnapshot(q, (snap) => {
    state.fbPromotedLive = true;
    const list = [];
    snap.forEach((ds) => {
      const d = ds.data() || {};
      if (typeof d.kind === "string" && d.kind.indexOf("todac_") === 0) return;
      if (!d.text || d.adult === true) return;
      list.push({
        id: ds.id,
        text: String(d.text),
        bTag: d.bTag || "",
        tag: d.tag || "",
        category: d.category || "",
        masked: d.masked === true,
        promoteVotes: Number(d.promoteVotes) || 0,
        promotedAtMs: d.promotedAt && typeof d.promotedAt.toDate === "function" ? d.promotedAt.toDate().getTime() : 0,
        createdAtMs: d.createdAt && typeof d.createdAt.toDate === "function" ? d.createdAt.toDate().getTime() : 0
      });
    });
    state.promoted = list;
    renderPromoted();
  }, (err) => {
    console.warn("[todac] promoted listener failed — falling back to feed notes", err);
    state.fbPromotedLive = false;
    renderPromoted();
  });
}

/* =====================================================================
   B1 — 비밀 익명 라운지
   ===================================================================== */
function attachSecretsListener() {
  if (!db) { renderFeed(); return; }
  const q = query(collection(db, "secrets"), orderBy("createdAt", "desc"), limit(NOTES_LIMIT));
  onSnapshot(q, (snap) => {
    state.fbNotesLive = true;
    const notes = [];
    const comments = [];
    snap.forEach((ds) => {
      const d = ds.data() || {};
      if (d.kind === "todac_comment") {
        if (!d.cardId || !d.text) return;
        comments.push({
          id: ds.id,
          cardId: d.cardId,
          text: String(d.text),
          createdAtMs: d.createdAt && typeof d.createdAt.toDate === "function" ? d.createdAt.toDate().getTime() : Date.now(),
          local: false
        });
        return;
      }
      if (typeof d.kind === "string" && d.kind.indexOf("todac_votes") === 0) return;
      if (!d.text) return;
      const react = d.reactions || {};
      notes.push({
        id: ds.id,
        text: String(d.text),
        category: d.category || "",
        recipient: d.recipient || "",
        adult: d.adult === true,
        bTag: d.bTag || "",
        tag: d.tag || "",
        masked: d.masked === true,
        promoteVotes: Number(d.promoteVotes) || 0,
        promotedAtMs: d.promotedAt && typeof d.promotedAt.toDate === "function" ? d.promotedAt.toDate().getTime() : 0,
        createdAtMs: d.createdAt && typeof d.createdAt.toDate === "function" ? d.createdAt.toDate().getTime() : Date.now(),
        reactions: {
          todac: Number(react.todac) || 0,
          agree: Number(react.agree) || 0,
          secret: Number(react.secret) || 0
        }
      });
    });

    state.secrets = notes;
    state.comments = comments;

    const sig = notes.length + "|" + notes.map((n) => `${n.id},${n.createdAtMs},${n.reactions.todac},${n.reactions.agree},${n.reactions.secret},${n.promoteVotes},${n.promotedAtMs}`).join(";");
    if (sig !== state.notesSig) {
      state.notesSig = sig;
      renderFeed();
    }
    updateSecretCounter();
    updateTodayStats();
    renderHookPreview();
    renderAllComments();
    if (!state.fbPromotedLive) renderPromoted();
    checkFocusSecret();
  }, (err) => {
    console.warn("[todac] secrets listener failed", err);
    state.fbNotesLive = false;
    renderFeed();
    updateTodayStats();
    renderHookPreview();
    if (!state.fbPromotedLive) renderPromoted();
  });
}

/* ---------------- 1F — B1 훅 배너 미리보기 ---------------- */
function latestSecretForHook() {
  const list = state.secrets.filter((n) => !n.adult && n.text);
  if (list.length === 0) return null;
  return list.reduce((a, b) => ((b.createdAtMs || 0) > (a.createdAtMs || 0) ? b : a), list[0]);
}

function renderHookPreview() {
  const btn = $("#b1-hook-preview");
  if (!btn) return;
  const note = latestSecretForHook();
  if (!note) {
    btn.hidden = true;
    delete btn.dataset.id;
    return;
  }
  btn.hidden = false;
  btn.dataset.id = note.id;
  const blocks = btn.querySelector(".b1-hook-blocks");
  if (blocks) {
    const len = Math.max(6, Math.min(12, Math.round(String(note.text).replace(/\s/g, "").length / 2) || 6));
    blocks.textContent = "█".repeat(len);
  }
}

// 훅 배너의 마스킹 미리보기 → B1의 해당 카드로 내려간다
function openHookSecret(noteId) {
  const note = noteId ? state.secrets.find((n) => n.id === noteId) : null;
  if (!note) { rideTo("b1"); return; }
  state.focusSecretId = note.id;
  state.focusSecretLabel = "👆 1F에서 내려온 비밀";
  state.focusSecretScrolled = false;
  state.focusSecretMissingChecked = true;
  if (state.floor === "b1") {
    renderFeed();
    return;
  }
  rideTo("b1");
  // 엘리베이터 문이 닫히고 B1이 열린 뒤(약 0.47s) 카드를 그려 스크롤한다
  window.setTimeout(() => { renderFeed(); }, 600);
}

// ?secret= 딥링크 대상이 첫 스냅샷에 없으면 알린다
function checkFocusSecret() {
  if (!state.focusSecretId || state.focusSecretMissingChecked) return;
  state.focusSecretMissingChecked = true;
  if (!state.secrets.some((n) => n.id === state.focusSecretId)) {
    toast("공유된 비밀 글을 찾지 못했어요. 삭제된 글일 수 있어요");
  }
}

function effectiveTag(note) {
  if (TAG_LIST.includes(note.bTag)) return note.bTag;
  const raw = `${note.tag || ""} ${note.category || ""}`;
  if (/회사|뒷담|Company/i.test(raw)) return "회사뒷담";
  if (/업계|Society/i.test(raw)) return "업계카더라";
  if (/연애|사랑|썸/.test(raw)) return "연애비밀";
  return "아무말";
}

function updateSecretCounter() {
  const el = $("#secret-counter");
  if (el) el.textContent = String(state.secrets.length);
}

function getMyReacts(noteId) {
  return state.myReacts[noteId] || {};
}

const RECENT_WINDOW_MS = 7 * 24 * 3600 * 1000;

function secretCardHTML(n, focusId) {
  const id = escHTML(n.id);
  const tag = effectiveTag(n);
  const mine = getMyReacts(n.id);
  const isNew = !state.renderedIds.has(n.id);
  const revealed = state.revealed.has(n.id);
  const isFocus = !!focusId && n.id === focusId;
  const focusBadge = isFocus ? `<span class="focus-badge">${escHTML(state.focusSecretLabel || "🔗 공유된 비밀")}</span>` : "";
  const cls = `secret-card${n.masked ? " masked" : ""}${revealed ? " revealed" : ""}${isNew ? " new" : ""}${isFocus ? " deep-focus" : ""}`;
  const mask = n.masked ? `
      <button type="button" class="mask-overlay" aria-label="마스킹을 벗겨서 비밀 보기">
        <span class="mask-blocks" aria-hidden="true">████████████</span>
        <span class="mask-hint">🤫 터치하면 스르르 벗겨져요</span>
      </button>` : "";
  const reactBtn = (key, icon, label) => `
      <button type="button" class="react-btn${mine[key] ? " active" : ""}" data-key="${key}" aria-pressed="${mine[key] ? "true" : "false"}">
        ${icon} ${label} <b class="r-count">${n.reactions[key] || 0}</b>
      </button>`;
  return `
    <article class="${cls}" data-id="${id}" data-tag="${escHTML(tag)}">
      <div class="secret-head">
        <span class="secret-tag">#${escHTML(tag)}</span>
        ${focusBadge}
        <span class="secret-time">${escHTML(fmtRelative(n.createdAtMs))}</span>
      </div>
      <div class="secret-body">
        <p class="secret-text">${escHTML(n.text)}</p>
        ${mask}
      </div>
      <div class="secret-actions">
        ${reactBtn("todac", "🫂", "토닥")}
        ${reactBtn("agree", "🔥", "인정")}
        ${reactBtn("secret", "🤫", "비밀")}
      </div>
      ${promoteBarHTML(n)}
    </article>`;
}

function renderFeed() {
  if (!feedEl) return;
  const focusId = state.focusSecretId;
  const notes = state.secrets
    .filter((n) => !n.adult)
    .filter((n) => state.filter === "all" || effectiveTag(n) === state.filter)
    .sort((a, b) => {
      if (focusId) {
        if (a.id === focusId) return -1;
        if (b.id === focusId) return 1;
      }
      return (b.createdAtMs || 0) - (a.createdAtMs || 0);
    });

  if (notes.length === 0) {
    feedEl.innerHTML = "";
    if (feedEmptyEl) feedEmptyEl.hidden = false;
    if (feedMoreEl) feedMoreEl.hidden = true;
    state.renderedIds = new Set();
    return;
  }
  if (feedEmptyEl) feedEmptyEl.hidden = true;

  // 최근 7일 글만 먼저 보여 주고, 지난 글은 "지난 비밀 보기" 접기로 내린다
  const now = Date.now();
  const isRecent = (n) => (now - (n.createdAtMs || 0)) <= RECENT_WINDOW_MS;
  const recent = notes.filter(isRecent);
  const older = notes.filter((n) => !isRecent(n));
  if (focusId && older.some((n) => n.id === focusId)) state.showOldSecrets = true;

  const visibleRecent = recent.slice(0, state.feedLimit);
  const visibleOld = state.showOldSecrets ? older.slice(0, state.feedLimit) : [];
  const visibleIds = visibleRecent.concat(visibleOld).map((n) => n.id);

  let html = "";
  if (recent.length === 0) {
    html += `<div class="feed-recent-empty">아직 최근에 남겨진 비밀이 없어요.<br>첫 번째 비밀을 남겨보세요.</div>`;
  } else {
    html += visibleRecent.map((n) => secretCardHTML(n, focusId)).join("");
  }
  if (older.length > 0) {
    html += `
      <div class="old-secrets-head">
        <button type="button" class="old-secrets-toggle" id="old-secrets-toggle" aria-expanded="${state.showOldSecrets ? "true" : "false"}">
          ${state.showOldSecrets ? "지난 비밀 접기 ▴" : `지난 비밀 보기 <b>${older.length}</b>개 ▾`}
          <small>${state.showOldSecrets ? "지난 비밀을 다시 숨깁니다" : "7일 전에 남겨진 비밀은 여기에 보관돼 있어요"}</small>
        </button>
      </div>`;
    if (state.showOldSecrets) html += visibleOld.map((n) => secretCardHTML(n, focusId)).join("");
  }

  feedEl.innerHTML = html;
  state.renderedIds = new Set(visibleIds);
  const hasMore = recent.length > state.feedLimit || (state.showOldSecrets && older.length > state.feedLimit);
  if (feedMoreEl) feedMoreEl.hidden = !hasMore;
  scrollToFocusSecret();
}

function promoteBarHTML(n) {
  const id = escHTML(n.id);
  const votes = Math.max(0, Number(n.promoteVotes) || 0);
  const promoted = votes >= PROMOTE_THRESHOLD;
  const myVoted = !!state.myPromotes[n.id];
  const remain = Math.max(0, PROMOTE_THRESHOLD - votes);
  const shareLabel = promoted ? "🔗 찌라시 공유" : `🔗 공유 (승격까지 ${remain}표)`;
  const shareRow = `
        <div class="share-row">
          <button type="button" class="share-btn" data-action="share" aria-label="이 비밀 글 공유하기">${shareLabel}</button>
          <button type="button" class="share-btn share-x-btn" data-action="share-x" aria-label="X로 이 비밀 글 공유하기">X 공유</button>
        </div>`;
  if (promoted) {
    return `
      <div class="promote-bar promoted" data-promote="${id}">
        <button type="button" class="promoted-btn" data-action="go-1f">✨ 1F 찌라시 승격됨 · [1F에서 보기 →]</button>
        <div class="promote-gauge done" role="img" aria-label="1F 찌라시 승격 완료 ${votes}표"><div class="promote-fill" style="width:100%"></div></div>
        <span class="promote-note">${votes}표가 모여 1F 오늘의 찌라시에 올라갔어요</span>
        ${shareRow}
      </div>`;
  }
  const pct = Math.min(100, Math.round((votes / PROMOTE_THRESHOLD) * 100));
  return `
      <div class="promote-bar" data-promote="${id}">
        <button type="button" class="promote-btn${myVoted ? " voted" : ""}" data-action="promote" aria-pressed="${myVoted ? "true" : "false"}"${myVoted ? " disabled" : ""}>📣 찌라시 승격 (${votes}/${PROMOTE_THRESHOLD}표)</button>
        <div class="promote-gauge" role="img" aria-label="찌라시 승격 진행 ${votes}/${PROMOTE_THRESHOLD}표"><div class="promote-fill" style="width:${pct}%"></div></div>
        <span class="promote-note">${myVoted ? `✓ 투표 완료 · ${remain}표 더 모이면 1F 찌라시로 승격!` : `${PROMOTE_THRESHOLD}표가 모이면 1F 오늘의 찌라시로 승격!`}</span>
        ${shareRow}
      </div>`;
}

async function castPromoteVote(noteId) {
  const note = state.secrets.find((n) => n.id === noteId);
  if (!note) return;
  const cur = Math.max(0, Number(note.promoteVotes) || 0);
  if (cur >= PROMOTE_THRESHOLD) return;
  if (state.myPromotes[noteId]) {
    toast("이미 이 기기에서 승격 투표를 했어요");
    return;
  }
  if (!db) {
    toast("지금은 연결할 수 없어요. 잠시 후 다시 시도해 주세요");
    return;
  }

  const prevVotes = cur;
  const prevPromotedAtMs = note.promotedAtMs || 0;
  const nextVotes = cur + 1;
  const crossing = nextVotes >= PROMOTE_THRESHOLD;
  const willStamp = crossing && !prevPromotedAtMs;

  // 낙관적 반영 + 같은 브라우저 중복 투표 방지
  state.myPromotes[noteId] = Date.now();
  writeLS(LS_KEYS.myPromotes, state.myPromotes);
  note.promoteVotes = nextVotes;
  renderFeed();

  try {
    const ref = doc(db, "secrets", noteId);
    const payload = { promoteVotes: increment(1) };
    if (willStamp) payload.promotedAt = serverTimestamp();
    await updateDoc(ref, payload);
    if (crossing) toast(`🔥 ${PROMOTE_THRESHOLD}표 달성! 이 비밀 글이 1F 오늘의 찌라시로 승격됐어요!`);
  } catch (e) {
    console.warn("[todac] promote vote failed", e);
    delete state.myPromotes[noteId];
    writeLS(LS_KEYS.myPromotes, state.myPromotes);
    note.promoteVotes = prevVotes;
    note.promotedAtMs = prevPromotedAtMs;
    renderFeed();
    toast("승격 투표를 저장하지 못했어요. 잠시 후 다시 시도해 주세요");
  }
}

function refreshReactionUI(noteId) {
  if (!feedEl) return;
  const note = state.secrets.find((n) => n.id === noteId);
  const cardEl = feedEl.querySelector(`.secret-card[data-id="${CSS.escape(noteId)}"]`);
  if (!note || !cardEl) return;
  const mine = getMyReacts(noteId);
  cardEl.querySelectorAll(".react-btn").forEach((btn) => {
    const key = btn.dataset.key;
    const on = !!mine[key];
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", on ? "true" : "false");
    const cnt = btn.querySelector(".r-count");
    if (cnt) cnt.textContent = String(note.reactions[key] || 0);
  });
}

// 로컬 폴백 값 병합 (Firestore 반영 전·실패 시)
function getReactionCount(note, key) {
  const base = note.reactions[key] || 0;
  if (state.fbNotesLive) return base;
  const local = state.localReacts[note.id] && state.localReacts[note.id][key];
  return local != null ? local : base;
}

async function toggleReaction(noteId, key) {
  if (!["todac", "agree", "secret"].includes(key)) return;
  const note = state.secrets.find((n) => n.id === noteId);
  if (!note) return;

  const mine = state.myReacts[noteId] || (state.myReacts[noteId] = {});
  const wasActive = !!mine[key];
  const cur = note.reactions[key] || 0;
  let delta = wasActive ? -1 : 1;
  if (wasActive && cur <= 0) delta = 0;

  if (wasActive) delete mine[key];
  else mine[key] = true;
  writeLS(LS_KEYS.myReacts, state.myReacts);

  note.reactions[key] = Math.max(0, cur + delta);
  refreshReactionUI(noteId);

  if (delta === 0) return;

  if (db && state.fbNotesLive) {
    try {
      await updateDoc(doc(db, "secrets", noteId), { [`reactions.${key}`]: increment(delta) });
      return;
    } catch (e) {
      console.warn("[todac] reaction sync failed — local fallback", e);
    }
  }
  // 로컬 폴백
  state.localReacts[noteId] = state.localReacts[noteId] || {};
  state.localReacts[noteId][key] = Math.max(0, cur + delta);
  writeLS(LS_KEYS.localReacts, state.localReacts);
}

/* ---------------- B1 비밀 작성 폼 ---------------- */
const ADULT_WORDS = [
  "섹스", "야동", "자위", "조건만남", "음란", "성관계", "오르가즘", "페티쉬", "모텔",
  "신음", "정액", "삽입", "보지", "고추", "자지", "성기", "클리토리스", "지스팟", "처녀막",
  "sex", "porn", "nude", "fuck"
];
const VIOLENT_WORDS = ["살인", "강간", "살해", "성폭행", "토막", "암살", "납치", "시체", "rape", "murder"];
const SPAM_WORDS = ["바카라", "카지노", "토토", "사다리", "대출", "도박", "스포츠토토", "http://", "https://", "www."];

function bindSecretForm() {
  const form = $("#secret-form");
  const input = $("#secret-input");
  const maskChk = $("#mask-toggle");
  const submitBtn = $("#submit-btn");
  if (!form || !input || !submitBtn) return;

  startPlaceholderRotation(input);

  input.addEventListener("input", () => {
    const lines = input.value.split("\n");
    if (lines.length > 5) input.value = lines.slice(0, 5).join("\n");
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = input.value.replace(/\r/g, "").trim();
    const bTag = (form.querySelector('input[name="btag"]:checked') || {}).value || "아무말";

    if (!text) {
      toast("비밀 내용을 적어주세요");
      input.focus();
      return;
    }
    const lower = text.toLowerCase();
    if (ADULT_WORDS.some((w) => lower.includes(w))) {
      toast("선정적인 표현이 들어간 비밀은 남길 수 없어요");
      return;
    }
    if (VIOLENT_WORDS.some((w) => lower.includes(w))) {
      toast("범죄 관련 표현이 들어간 비밀은 남길 수 없어요");
      return;
    }
    if (SPAM_WORDS.some((w) => lower.includes(w))) {
      toast("광고·스팸·링크가 들어간 비밀은 남길 수 없어요");
      return;
    }
    const last = readLS(LS_KEYS.lastSecret, null);
    if (last && last.text === lower && Date.now() - last.at < 60000) {
      toast("방금 남긴 비밀과 똑같아요");
      return;
    }
    if (state.secrets.some((s) => s.text.trim().toLowerCase() === lower)) {
      toast("이미 누군가 남긴 비밀과 똑같아요");
      return;
    }
    if (!db) {
      toast("지금은 저장 서버에 연결할 수 없어요. 잠시 후 다시 시도해 주세요");
      return;
    }

    const masked = !!(maskChk && maskChk.checked);
    submitBtn.disabled = true;
    const oldLabel = submitBtn.textContent;
    submitBtn.textContent = "남기는 중…";

    try {
      await addDoc(collection(db, "secrets"), {
        text,
        bTag,
        tag: bTag,
        masked,
        category: CAT_OF_TAG[bTag] || "Personal",
        recipient: "To someone",
        adult: false,
        author: "익명",
        createdAt: serverTimestamp()
      });
      writeLS(LS_KEYS.lastSecret, { text: lower, at: Date.now() });
      input.value = "";
      if (maskChk) maskChk.checked = false;
      // 새 비밀이 보이도록 전체 필터로 전환
      setFilter("all");
      state.feedLimit = FEED_PAGE;
      updateSecretCounter();
      toast("🤫 비밀 메모를 남겼어요");
    } catch (err) {
      console.warn("[todac] secret save failed", err);
      toast("저장에 실패했어요. 잠시 후 다시 시도해 주세요");
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = oldLabel;
    }
  });
}

function setFilter(filter) {
  state.filter = filter;
  state.feedLimit = FEED_PAGE;
  $$(".filter-btn").forEach((b) => b.classList.toggle("active", b.dataset.filter === filter));
  renderFeed();
}

/* ---------------- B1 오늘 밤의 비밀 현황 ---------------- */
// 실제로는 자동 삭제가 없으므로 가짜 자정 카운트다운을 없애고, 최근 24시간에 남겨진 실제 개수만 보여 준다.
const TODAY_WINDOW_MS = 24 * 3600 * 1000;

function updateTodayStats() {
  const countEl = $("#today-count");
  const noteEl = $("#today-note");
  if (!countEl && !noteEl) return;
  const now = Date.now();
  const n = state.secrets.filter((s) => !s.adult && s.text && (now - (s.createdAtMs || 0)) <= TODAY_WINDOW_MS).length;
  if (countEl) countEl.textContent = String(n);
  if (noteEl) {
    noteEl.textContent = n > 0
      ? "최근 24시간 동안 남겨진 비밀"
      : "최근 24시간 동안 남겨진 비밀 · 아직 없어요. 첫 번째 비밀이 되어 보세요";
  }
}

/* ---------------- B1 작성 폼 placeholder 로테이션 ---------------- */
const SECRET_PLACEHOLDERS = [
  "회사에서 오늘 참은 그 말, 여기선 해도 됩니다",
  "아무에게도 말 못 한 비밀 한 줄",
  "기사엔 안 나왔지만 업계에선 도는 소문",
  "그 사람에게 끝내 못 한 말"
];

function startPlaceholderRotation(input) {
  if (!input) return;
  let idx = 0;
  window.setInterval(() => {
    if (document.activeElement === input) return;
    if (input.value.trim()) return;
    const b1 = $("#floor-b1");
    if (b1 && b1.hidden) return;
    idx = (idx + 1) % SECRET_PLACEHOLDERS.length;
    input.placeholder = SECRET_PLACEHOLDERS[idx];
  }, 3500);
}

/* =====================================================================
   이벤트 연결 & 초기화
   ===================================================================== */
function bindEvents() {
  // 층 이동 버튼
  $$(".floor-btn").forEach((b) => {
    b.addEventListener("click", () => rideTo(b.dataset.floor));
  });
  window.addEventListener("hashchange", () => {
    const target = location.hash === "#b1" ? "b1" : "1f";
    if (!state.isMoving && target !== state.floor) applyFloor(target);
  });

  // 1F 카드: 투표 / 댓글 토글 (위임) — 일반 브리핑 그리드 + B1 제보 승격 그리드 공통
  const onBriefingClick = (e) => {
    const shareBtn = e.target.closest(".card-share-btn");
    if (shareBtn) {
      const cardEl = shareBtn.closest(".brief-card");
      if (cardEl) shareCard(cardEl.dataset.card);
      return;
    }
    const toggle = e.target.closest(".comments-toggle");
    if (toggle) {
      const cardEl = toggle.closest(".brief-card");
      if (cardEl) toggleComments(cardEl);
      return;
    }
    const voteBtn = e.target.closest(".vote-btn");
    if (voteBtn) {
      const cardEl = voteBtn.closest(".brief-card");
      if (cardEl) castVote(cardEl.dataset.card, voteBtn.dataset.vote);
      return;
    }
    if (e.target.closest("#brief-retry")) {
      loadBriefing().finally(() => attachVotesListener());
    }
  };
  const onBriefingSubmit = (e) => {
    const form = e.target.closest(".comment-form");
    if (!form) return;
    e.preventDefault();
    const cardEl = form.closest(".brief-card");
    const input = form.querySelector("input");
    if (cardEl && input) submitComment(cardEl.dataset.card, input.value, input);
  };
  [gridEl, promotedGridEl].forEach((el) => {
    if (!el) return;
    el.addEventListener("click", onBriefingClick);
    el.addEventListener("submit", onBriefingSubmit);
  });

  // 1F 훅 배너: B1 내려가기 / 최신 비밀 마스킹 미리보기
  const hookCta = $("#b1-hook-cta");
  if (hookCta) hookCta.addEventListener("click", () => rideTo("b1"));
  const hookPreview = $("#b1-hook-preview");
  if (hookPreview) hookPreview.addEventListener("click", () => openHookSecret(hookPreview.dataset.id));

  // B1 피드: 마스킹 벗기기 / 리액션 / 찌라시 승격 투표 (위임)
  if (feedEl) {
    feedEl.addEventListener("click", (e) => {
      const maskBtn = e.target.closest(".mask-overlay");
      if (maskBtn) {
        const cardEl = maskBtn.closest(".secret-card");
        if (cardEl) {
          const id = cardEl.dataset.id;
          state.revealed.add(id);
          cardEl.classList.add("revealed");
        }
        return;
      }
      const oldToggle = e.target.closest("#old-secrets-toggle");
      if (oldToggle) {
        state.showOldSecrets = !state.showOldSecrets;
        renderFeed();
        return;
      }
      const goBtn = e.target.closest(".promoted-btn");
      if (goBtn) {
        rideTo("1f");
        return;
      }
      const shareXBtn = e.target.closest(".share-x-btn");
      if (shareXBtn) {
        const cardEl = shareXBtn.closest(".secret-card");
        if (cardEl) shareSecretToX(cardEl.dataset.id);
        return;
      }
      const shareBtn = e.target.closest(".share-btn");
      if (shareBtn) {
        const cardEl = shareBtn.closest(".secret-card");
        if (cardEl) shareSecret(cardEl.dataset.id);
        return;
      }
      const promoteBtn = e.target.closest(".promote-btn");
      if (promoteBtn) {
        const cardEl = promoteBtn.closest(".secret-card");
        if (cardEl) castPromoteVote(cardEl.dataset.id);
        return;
      }
      const reactBtn = e.target.closest(".react-btn");
      if (reactBtn) {
        const cardEl = reactBtn.closest(".secret-card");
        if (cardEl) toggleReaction(cardEl.dataset.id, reactBtn.dataset.key);
      }
    });
  }

  if (feedMoreEl) {
    feedMoreEl.addEventListener("click", () => {
      state.feedLimit += FEED_PAGE;
      renderFeed();
    });
  }

  // B1 필터
  $$(".filter-btn").forEach((b) => {
    b.addEventListener("click", () => setFilter(b.dataset.filter));
  });

  bindSecretForm();
}

function init() {
  gridEl = $("#briefing-grid");
  promotedSectionEl = $("#promoted-section");
  promotedGridEl = $("#promoted-grid");
  promotedCountEl = $("#promoted-count");
  tickerTrackEl = $("#ticker-track");
  feedEl = $("#secrets-feed");
  feedEmptyEl = $("#secrets-empty");
  feedMoreEl = $("#feed-more");

  bindEvents();
  updateTodayStats();
  window.setInterval(updateTodayStats, 60000);

  // 공유 딥링크 파싱: ?secret=<docId>#b1, ?card=<cardId>#1f
  let params = null;
  try { params = new URLSearchParams(location.search); } catch (e) { params = null; }
  if (params) {
    const s = (params.get("secret") || "").trim();
    const c = (params.get("card") || "").trim();
    if (s) { state.focusSecretId = s; state.focusSecretLabel = "🔗 공유된 비밀"; }
    if (c) state.focusCardId = c;
  }

  // b1.html은 B1 전용 진입 URL
  const b1Entry = document.body.dataset.entry === "b1";
  const initialFloor = (location.hash === "#b1" || state.focusSecretId || b1Entry) ? "b1" : "1f";
  applyFloor(initialFloor, { animateSection: false });

  updateSecretCounter();
  updateTodayStats();
  renderFeed();
  renderHookPreview();

  attachPromotedListener();
  loadBriefing().finally(() => attachVotesListener());
  attachSecretsListener();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
