import {
  initVoices,
  speakKapampangan,
  scorePronunciation,
  getWordPronunciationTips,
  isSpeechRecognitionSupported,
  startSpeechRecognition,
} from "./audio.js";

const STORAGE_KEY = "malaus_kapampangan_progress_v1";

const state = {
  view: "dashboard",
  isStaticMode: false,
  vocab: null,
  wordsById: {},
  guide: null,
  progress: { words: {}, lessons: {}, quizzes: [], streak: 0, active_days: [], today: "" },
  nativeAudio: {},
  speechRate: 0.85,

  // Active lesson state
  activeLessonId: null,
  lessonStage: "learn", // learn | flashcards | check
  flashcardIdx: 0,
  flashcardFlipped: false,
  lessonCheck: null,

  // Quiz state
  quizSession: null,

  // Pronunciation studio state
  pronTab: "coach", // coach | reference
  pronDeckKey: "starters",
  pronQueue: [],
  pronIdx: 0,
  pronLang: "fil-PH",
  pronListening: false,
  pronLastResult: null,
  pronRecording: false,
  pronRecordedBlob: null,
  pronRecordedUrl: null,
  pronRecInstance: null,

  // Dictionary state
  dictQuery: "",
  dictUnit: "all",
  dictStatus: "all",
  dictFeature: "all",
  dictPage: 1,
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function showToast(msg) {
  const el = $("#toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.remove("show"), 2600);
}

// ---------- LocalStorage & API helpers (works on both server.py and GitHub Pages) ----------
function getTodayISO() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function computeLocalStreak(activeDays) {
  const set = new Set(activeDays || []);
  if (!set.size) return 0;
  const cursor = new Date();
  const fmt = (dt) => `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  if (!set.has(fmt(cursor))) {
    cursor.setDate(cursor.getDate() - 1);
  }
  let streak = 0;
  while (set.has(fmt(cursor))) {
    streak++;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

function loadLocalProgress() {
  const today = getTodayISO();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      const active_days = Array.isArray(parsed.active_days) ? parsed.active_days : [];
      return {
        words: parsed.words || {},
        lessons: parsed.lessons || {},
        quizzes: Array.isArray(parsed.quizzes) ? parsed.quizzes : [],
        active_days,
        streak: computeLocalStreak(active_days),
        today,
      };
    }
  } catch {}
  return { words: {}, lessons: {}, quizzes: [], active_days: [], streak: 0, today };
}

function saveLocalProgress() {
  const today = getTodayISO();
  if (!state.progress.active_days.includes(today)) {
    state.progress.active_days.unshift(today);
    state.progress.active_days = state.progress.active_days.slice(0, 60);
  }
  state.progress.today = today;
  state.progress.streak = computeLocalStreak(state.progress.active_days);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state.progress));
  } catch {}
}

async function apiBootstrap() {
  try {
    const res = await fetch("./api/bootstrap");
    if (res.ok) {
      const ct = res.headers.get("content-type") || "";
      if (ct.includes("application/json")) {
        state.isStaticMode = false;
        return res.json();
      }
    }
  } catch {}

  // Static hosting fallback (GitHub Pages / Cloudflare Pages / Netlify)
  state.isStaticMode = true;
  const [vocabRes, guideRes] = await Promise.all([
    fetch("./data/vocabulary.json"),
    fetch("./data/pronunciation_guide.json"),
  ]);
  if (!vocabRes.ok || !guideRes.ok) {
    throw new Error("Failed to load vocabulary or pronunciation guide data.");
  }
  const vocabulary = await vocabRes.json();
  const pronunciation_guide = await guideRes.json();

  let native_audio = {};
  try {
    const mRes = await fetch("./audio/manifest.json");
    if (mRes.ok) native_audio = await mRes.json();
  } catch {}

  return {
    vocabulary,
    pronunciation_guide,
    progress: loadLocalProgress(),
    native_audio,
  };
}

async function apiUpdateWord(payload) {
  if (state.isStaticMode) {
    const wid = payload.word_id;
    const cur = state.progress.words[wid] || {
      word_id: wid,
      status: "unseen",
      correct_count: 0,
      wrong_count: 0,
      pronunciation_best: 0,
      pronunciation_attempts: 0,
      last_reviewed: null,
    };
    if (payload.status && ["unseen", "learning", "mastered"].includes(payload.status)) {
      cur.status = payload.status;
    }
    if (payload.correct_delta) {
      cur.correct_count += Number(payload.correct_delta);
      if (cur.status === "unseen") cur.status = "learning";
      if (cur.correct_count >= 3) cur.status = "mastered";
    }
    if (payload.wrong_delta) {
      cur.wrong_count += Number(payload.wrong_delta);
      if (cur.status === "unseen") cur.status = "learning";
    }
    if (typeof payload.pronunciation_score === "number") {
      const sc = Math.max(0, Math.min(100, Math.round(payload.pronunciation_score)));
      cur.pronunciation_best = Math.max(cur.pronunciation_best || 0, sc);
      cur.pronunciation_attempts = (cur.pronunciation_attempts || 0) + 1;
      if (cur.status === "unseen") cur.status = "learning";
    }
    cur.last_reviewed = new Date().toISOString();
    state.progress.words[wid] = cur;
    saveLocalProgress();
    updateSidebarStats();
    return;
  }

  const res = await fetch("./api/progress/word", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (res.ok) {
    const data = await res.json();
    state.progress = data.progress;
    updateSidebarStats();
  }
}

async function apiCompleteLesson(lessonId, score) {
  if (state.isStaticMode) {
    const cur = state.progress.lessons[lessonId];
    const best = cur ? Math.max(cur.best_score || 0, score) : score;
    state.progress.lessons[lessonId] = {
      lesson_id: lessonId,
      completed: 1,
      best_score: best,
      completed_at: new Date().toISOString(),
    };
    saveLocalProgress();
    updateSidebarStats();
    return;
  }

  const res = await fetch("./api/progress/lesson", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ lesson_id: lessonId, score }),
  });
  if (res.ok) {
    const data = await res.json();
    state.progress = data.progress;
    updateSidebarStats();
  }
}

async function apiLogQuiz({ mode, score, total }) {
  if (state.isStaticMode) {
    state.progress.quizzes.unshift({
      quiz_date: state.progress.today || getTodayISO(),
      mode,
      score,
      total,
      completed_at: new Date().toISOString(),
    });
    state.progress.quizzes = state.progress.quizzes.slice(0, 60);
    saveLocalProgress();
    updateSidebarStats();
    return;
  }

  const res = await fetch("./api/progress/quiz", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ quiz_date: state.progress.today, mode, score, total }),
  });
  if (res.ok) {
    const data = await res.json();
    state.progress = data.progress;
    updateSidebarStats();
  }
}

async function apiUploadAudio(wordId, blob, contentType) {
  const res = await fetch(`./api/audio/${wordId}`, {
    method: "POST",
    headers: { "Content-Type": contentType || blob.type || "audio/webm" },
    body: blob,
  });
  if (!res.ok) throw new Error("Upload failed");
  const data = await res.json();
  state.nativeAudio = data.native_audio || {};
  return data.url;
}

async function apiDeleteAudio(wordId) {
  const res = await fetch(`./api/audio/${wordId}`, { method: "DELETE" });
  if (res.ok) {
    const data = await res.json();
    state.nativeAudio = data.native_audio || {};
  }
}

// ---------- Word helpers ----------
function getWordStatus(wordId) {
  return state.progress.words?.[wordId]?.status || "unseen";
}

function getStats() {
  const words = state.vocab?.words || [];
  let mastered = 0;
  let learning = 0;
  let spokenCount = 0;
  for (const w of words) {
    const p = state.progress.words?.[w.id];
    if (!p) continue;
    if (p.status === "mastered") mastered++;
    else if (p.status === "learning") learning++;
    if (p.pronunciation_attempts > 0) spokenCount++;
  }
  const completedLessons = Object.values(state.progress.lessons || {}).filter((l) => l.completed).length;
  const totalLessons = state.vocab.units.reduce((sum, u) => sum + u.lessons.length, 0);
  const todayQuizDone = (state.progress.quizzes || []).some(
    (q) => q.mode === "daily" && q.quiz_date === state.progress.today
  );
  const nativeCount = Object.keys(state.nativeAudio || {}).length;
  return {
    total: words.length,
    mastered,
    learning,
    unseen: words.length - mastered - learning,
    spokenCount,
    completedLessons,
    totalLessons,
    todayQuizDone,
    nativeCount,
  };
}

function playWord(wordOrText, slow = false) {
  const rate = slow ? 0.68 : state.speechRate;
  if (typeof wordOrText === "string") {
    speakKapampangan(wordOrText, { rate });
    return;
  }
  const nativeUrl = wordOrText.id ? state.nativeAudio[wordOrText.id] : null;
  speakKapampangan(wordOrText.kapampangan, { nativeUrl, rate });
}

function updateSidebarStats() {
  const s = getStats();
  const streakEl = $("#sidebar-streak");
  const mastEl = $("#sidebar-mastered");
  const pill = $("#nav-quiz-pill");
  if (streakEl) streakEl.textContent = state.progress.streak || 0;
  if (mastEl) mastEl.textContent = s.mastered;
  if (pill) {
    pill.textContent = s.todayQuizDone ? "Done" : "Due";
    pill.classList.toggle("done", s.todayQuizDone);
  }
}

// ---------- Navigation ----------
function closeDrawer() {
  $("#sidebar")?.classList.remove("open");
  $("#sidebar-backdrop")?.classList.remove("open");
}

function toggleDrawer() {
  const sb = $("#sidebar");
  const bd = $("#sidebar-backdrop");
  const isOpen = sb?.classList.toggle("open");
  bd?.classList.toggle("open", Boolean(isOpen));
}

function setView(viewName, opts = {}) {
  stopActiveRecognition();
  state.view = viewName;
  $$(".nav-item, .bottom-nav-item").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === viewName);
  });
  closeDrawer();
  window.scrollTo({ top: 0, behavior: "instant" });

  if (opts.lessonId) {
    state.activeLessonId = opts.lessonId;
    state.lessonStage = "learn";
    state.flashcardIdx = 0;
    state.flashcardFlipped = false;
    state.lessonCheck = null;
  }
  if (opts.pronWord) {
    state.pronTab = "coach";
    state.pronDeckKey = "custom";
    state.pronQueue = [opts.pronWord];
    state.pronIdx = 0;
    state.pronLastResult = null;
    clearRecordedAudio();
  }
  if (opts.pronTab) {
    state.pronTab = opts.pronTab;
  }

  render();
}

function setHeader(title, subtitle) {
  $("#topbar-title").textContent = title;
  $("#topbar-subtitle").textContent = subtitle;
}

// ---------- Render Router ----------
function render() {
  updateSidebarStats();
  const main = $("#main-content");
  if (!state.vocab) return;

  if (state.view === "dashboard") {
    setHeader("Dashboard", "Malaus! Track your Kapampangan mastery, daily streak, and active units.");
    renderDashboard(main);
  } else if (state.view === "lessons") {
    if (state.activeLessonId) {
      const { unit, lesson } = findLesson(state.activeLessonId);
      setHeader(lesson ? lesson.title : "Lesson", unit ? `Unit ${unit.number}: ${unit.title}` : "Interactive Lesson");
      renderLessonPlayer(main, unit, lesson);
    } else {
      setHeader("Interactive Lessons", "10 thematic units · 36 structured adult lessons · 1,000 Kapampangan entries.");
      renderLessonsHub(main);
    }
  } else if (state.view === "quiz") {
    setHeader("Daily Vocabulary Quiz", `Today's challenge (${state.progress.today}) + custom review quizzes.`);
    renderQuizView(main);
  } else if (state.view === "pronunciation") {
    setHeader("Pronunciation Studio", "Speech recognition practice & interactive phonetic reference from your Kapampangan App Notes.");
    renderPronunciationView(main);
  } else if (state.view === "dictionary") {
    setHeader("Dictionary & Native Audio", "Search all 1,000 words, hear pronunciations, and record/upload native speaker audio clips.");
    renderDictionaryView(main);
  }
}

function findLesson(lessonId) {
  for (const unit of state.vocab.units) {
    for (const lesson of unit.lessons) {
      if (lesson.id === lessonId) return { unit, lesson };
    }
  }
  return { unit: null, lesson: null };
}

function findNextUncompletedLesson() {
  for (const unit of state.vocab.units) {
    for (const lesson of unit.lessons) {
      if (!state.progress.lessons?.[lesson.id]?.completed) {
        return { unit, lesson };
      }
    }
  }
  const u0 = state.vocab.units[0];
  return { unit: u0, lesson: u0.lessons[0] };
}

// =========================================================================
// VIEW 1: DASHBOARD
// =========================================================================
function renderDashboard(root) {
  const s = getStats();
  const next = findNextUncompletedLesson();
  const pct = Math.round((s.mastered / Math.max(1, s.total)) * 100);
  const recentQuizzes = (state.progress.quizzes || []).slice(0, 5);

  root.innerHTML = `
    <section class="hero-banner">
      <div>
        <div class="hero-eyebrow">Kapampangan Adult Curriculum · 1,000 Words</div>
        <h2 class="hero-title">Mayap a abak, Kabalen!</h2>
        <p class="hero-text">
          Build conversational fluency step by step with structured lessons, phonetic stress guides from your
          <strong>Kapampangan App Notes</strong>, daily vocabulary quizzes, and live speech recognition practice.
        </p>
        <div class="hero-actions">
          <button class="btn btn-primary" id="dash-continue-btn">
            Continue: ${escapeHtml(next.lesson.title)} →
          </button>
          <button class="btn btn-secondary" id="dash-quiz-btn">
            ${s.todayQuizDone ? "Review Daily Quiz" : "Start Today's Daily Quiz"}
          </button>
          <button class="btn btn-secondary" id="dash-pron-btn">
            Pronunciation Coach
          </button>
        </div>
      </div>
      <div style="text-align:right;min-width:150px;">
        <div style="font-size:12px;color:#f6b26b;text-transform:uppercase;letter-spacing:.08em;font-weight:700;">Overall Mastery</div>
        <div style="font-family:var(--font-display);font-size:44px;font-weight:700;line-height:1.1;margin:4px 0;">${pct}%</div>
        <div style="font-size:13px;color:#e4d6c8;">${s.mastered} mastered · ${s.learning} learning</div>
      </div>
    </section>

    <div class="grid-4" style="margin-top:20px;">
      <div class="stat-card">
        <div class="stat-label">Daily Streak</div>
        <div class="stat-value">${state.progress.streak || 0} <span style="font-size:16px;font-weight:500;">days</span></div>
        <div class="stat-hint">${state.progress.active_days?.length || 0} active days logged</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Lessons Completed</div>
        <div class="stat-value">${s.completedLessons} <span style="font-size:16px;font-weight:500;">/ ${s.totalLessons}</span></div>
        <div class="stat-hint">Across 10 thematic units</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Daily Quiz</div>
        <div class="stat-value" style="color:${s.todayQuizDone ? "var(--emerald)" : "var(--accent)"};">
          ${s.todayQuizDone ? "Done ✓" : "Ready"}
        </div>
        <div class="stat-hint">${(state.progress.quizzes || []).length} total quizzes taken</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Speaking & Audio</div>
        <div class="stat-value">${s.spokenCount}</div>
        <div class="stat-hint">Words spoken · ${s.nativeCount} native clips</div>
      </div>
    </div>

    <div class="section-header">
      <h3 class="section-title">Curriculum Progress (10 Units)</h3>
      <span class="section-sub">Click any unit to jump into its lessons</span>
    </div>
    <div class="grid-2" id="dash-units-grid">
      ${state.vocab.units.map((u) => {
        const uWords = state.vocab.words.filter((w) => w.unit_id === u.id);
        const uMastered = uWords.filter((w) => getWordStatus(w.id) === "mastered").length;
        const uLearning = uWords.filter((w) => getWordStatus(w.id) === "learning").length;
        const uPct = Math.round(((uMastered + uLearning * 0.4) / Math.max(1, uWords.length)) * 100);
        return `
          <div class="card" style="cursor:pointer;" data-open-unit="${u.id}">
            <div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px;">
              <div>
                <div class="unit-num">Unit ${u.number}</div>
                <div style="font-family:var(--font-display);font-size:17px;font-weight:700;">${escapeHtml(u.title)}</div>
              </div>
              <span class="badge">${uMastered}/${uWords.length} mastered</span>
            </div>
            <div class="muted" style="font-size:12.5px;margin:6px 0 10px;">${escapeHtml(u.subtitle)}</div>
            <div class="progress-track">
              <div class="progress-fill ${uMastered === uWords.length ? "emerald" : ""}" style="width:${uPct}%"></div>
            </div>
          </div>
        `;
      }).join("")}
    </div>

    <div class="section-header">
      <h3 class="section-title">Recent Quiz Activity</h3>
    </div>
    <div class="card">
      ${recentQuizzes.length === 0
        ? `<div class="muted" style="font-size:14px;">No quizzes completed yet. Take today's 10-question Daily Vocabulary Quiz to start your streak!</div>`
        : `<div class="table-scroll"><table class="data-table">
            <thead><tr><th>Date</th><th>Mode</th><th>Score</th><th>Accuracy</th></tr></thead>
            <tbody>
              ${recentQuizzes.map((q) => {
                const acc = Math.round((q.score / Math.max(1, q.total)) * 100);
                return `<tr>
                  <td>${escapeHtml(q.quiz_date)}</td>
                  <td><span class="badge">${q.mode === "daily" ? "Daily Quiz" : "Practice"}</span></td>
                  <td><strong>${q.score} / ${q.total}</strong></td>
                  <td><span class="badge ${acc >= 80 ? "badge-mastered" : "badge-learning"}">${acc}%</span></td>
                </tr>`;
              }).join("")}
            </tbody>
          </table></div>`}
    </div>
  `;

  $("#dash-continue-btn").onclick = () => setView("lessons", { lessonId: next.lesson.id });
  $("#dash-quiz-btn").onclick = () => setView("quiz");
  $("#dash-pron-btn").onclick = () => setView("pronunciation");
  $$("[data-open-unit]", root).forEach((el) => {
    el.onclick = () => {
      const uid = el.dataset.openUnit;
      const unit = state.vocab.units.find((u) => u.id === uid);
      if (unit && unit.lessons[0]) {
        setView("lessons", { lessonId: unit.lessons[0].id });
      }
    };
  });
}

// =========================================================================
// VIEW 2: INTERACTIVE LESSONS HUB & PLAYER
// =========================================================================
function renderLessonsHub(root) {
  root.innerHTML = `
    <div class="grid-2">
      ${state.vocab.units.map((u) => {
        const completedCount = u.lessons.filter((l) => state.progress.lessons?.[l.id]?.completed).length;
        return `
          <div class="unit-card">
            <div class="unit-header">
              <div>
                <div class="unit-num">Unit ${u.number} · ${u.word_count} words</div>
                <div class="unit-title">${escapeHtml(u.title)}</div>
                <div class="unit-sub">${escapeHtml(u.subtitle)}</div>
              </div>
              <span class="badge ${completedCount === u.lessons.length ? "badge-mastered" : ""}">
                ${completedCount}/${u.lessons.length} done
              </span>
            </div>
            <div class="lesson-chip-list">
              ${u.lessons.map((l) => {
                const lp = state.progress.lessons?.[l.id];
                const masteredInLesson = l.word_ids.filter((id) => getWordStatus(id) === "mastered").length;
                return `
                  <button class="lesson-row-btn" data-lesson-id="${l.id}">
                    <div>
                      <div class="lesson-row-title">${escapeHtml(l.title)}</div>
                      <div class="lesson-row-meta">${l.word_ids.length} words · ${masteredInLesson} mastered</div>
                    </div>
                    <span class="badge ${lp?.completed ? "badge-mastered" : ""}">
                      ${lp?.completed ? `✓ ${lp.best_score}%` : "Start →"}
                    </span>
                  </button>
                `;
              }).join("")}
            </div>
          </div>
        `;
      }).join("")}
    </div>
  `;

  $$("[data-lesson-id]", root).forEach((btn) => {
    btn.onclick = () => setView("lessons", { lessonId: btn.dataset.lessonId });
  });
}

function renderLessonPlayer(root, unit, lesson) {
  const words = lesson.word_ids.map((id) => state.wordsById[id]).filter(Boolean);
  const masteredCount = words.filter((w) => getWordStatus(w.id) === "mastered").length;

  root.innerHTML = `
    <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;margin-bottom:16px;">
      <button class="btn btn-secondary btn-sm" id="back-to-units">← All Units</button>
      <div class="tabs" style="margin-bottom:0;">
        <button class="tab-btn ${state.lessonStage === "learn" ? "active" : ""}" data-stage="learn">1. Explore & Listen</button>
        <button class="tab-btn ${state.lessonStage === "flashcards" ? "active" : ""}" data-stage="flashcards">2. Flashcard Recall</button>
        <button class="tab-btn ${state.lessonStage === "check" ? "active" : ""}" data-stage="check">3. Lesson Check</button>
      </div>
      <span class="badge badge-mastered">${masteredCount}/${words.length} mastered</span>
    </div>
    <div id="lesson-stage-container"></div>
  `;

  $("#back-to-units").onclick = () => {
    state.activeLessonId = null;
    render();
  };
  $$("[data-stage]", root).forEach((btn) => {
    btn.onclick = () => {
      state.lessonStage = btn.dataset.stage;
      if (state.lessonStage === "check") {
        state.lessonCheck = buildQuizSession(words, Math.min(8, words.length), "lesson");
      }
      render();
    };
  });

  const stageEl = $("#lesson-stage-container");
  if (state.lessonStage === "learn") {
    renderLessonLearnStage(stageEl, words);
  } else if (state.lessonStage === "flashcards") {
    renderLessonFlashcardStage(stageEl, words);
  } else {
    renderLessonCheckStage(stageEl, lesson, words);
  }
}

function renderLessonLearnStage(container, words) {
  container.innerHTML = `
    <div class="grid-2">
      ${words.map((w) => {
        const st = getWordStatus(w.id);
        const hasNative = Boolean(state.nativeAudio[w.id]);
        return `
          <div class="word-card">
            <div class="word-card-top">
              <div>
                <div class="word-kap">${escapeHtml(w.kapampangan)}</div>
                <div class="word-eng">${escapeHtml(w.english)}</div>
              </div>
              <div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px;">
                <span class="badge">${escapeHtml(w.part_of_speech)}</span>
                ${hasNative ? `<span class="badge badge-native">Native Audio</span>` : ""}
              </div>
            </div>
            <div>
              <span class="phonetic-pill">${escapeHtml(w.phonetic)}</span>
              ${w.root ? `<span class="badge" style="margin-left:6px;">Root: ${escapeHtml(w.root)}</span>` : ""}
            </div>
            ${w.example_kap ? `
              <div class="word-example">
                <div class="word-example-kap">${escapeHtml(w.example_kap)}</div>
                ${w.example_eng ? `<div class="word-example-eng">${escapeHtml(w.example_eng)}</div>` : ""}
              </div>
            ` : ""}
            <div class="word-actions">
              <button class="btn btn-soft btn-xs" data-play="${w.id}">▶ Listen</button>
              <button class="btn btn-secondary btn-xs" data-play-slow="${w.id}">0.7× Slow</button>
              <button class="btn btn-secondary btn-xs" data-speak-word="${w.id}">🎙 Practice</button>
              <button class="btn btn-xs ${st === "mastered" ? "btn-emerald" : "btn-secondary"}" style="margin-left:auto;" data-toggle-master="${w.id}">
                ${st === "mastered" ? "✓ Mastered" : "Mark Mastered"}
              </button>
            </div>
          </div>
        `;
      }).join("")}
    </div>
    <div style="display:flex;justify-content:flex-end;margin-top:20px;">
      <button class="btn btn-primary" id="goto-flashcards-btn">Next: Flashcard Recall →</button>
    </div>
  `;

  $$("[data-play]", container).forEach((b) => {
    b.onclick = () => playWord(state.wordsById[b.dataset.play], false);
  });
  $$("[data-play-slow]", container).forEach((b) => {
    b.onclick = () => playWord(state.wordsById[b.dataset.playSlow], true);
  });
  $$("[data-speak-word]", container).forEach((b) => {
    b.onclick = () => setView("pronunciation", { pronWord: state.wordsById[b.dataset.speakWord] });
  });
  $$("[data-toggle-master]", container).forEach((b) => {
    b.onclick = async () => {
      const wid = b.dataset.toggleMaster;
      const cur = getWordStatus(wid);
      const nextStatus = cur === "mastered" ? "learning" : "mastered";
      await apiUpdateWord({ word_id: wid, status: nextStatus });
      render();
    };
  });
  $("#goto-flashcards-btn").onclick = () => {
    state.lessonStage = "flashcards";
    state.flashcardIdx = 0;
    state.flashcardFlipped = false;
    render();
  };
}

function renderLessonFlashcardStage(container, words) {
  const idx = Math.min(state.flashcardIdx, words.length - 1);
  const w = words[idx];
  const flipped = state.flashcardFlipped;

  container.innerHTML = `
    <div class="flashcard-stage">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;font-size:13px;" class="muted">
        <span>Card ${idx + 1} of ${words.length}</span>
        <span>Click card to flip · Rate your recall below</span>
      </div>
      <div class="progress-track" style="margin-bottom:16px;">
        <div class="progress-fill" style="width:${Math.round(((idx + 1) / words.length) * 100)}%"></div>
      </div>

      <div class="flashcard" id="fc-card">
        <span class="badge">${escapeHtml(w.part_of_speech)}</span>
        <div class="flashcard-word">${escapeHtml(w.kapampangan)}</div>
        <div class="phonetic-pill">${escapeHtml(w.phonetic)}</div>
        ${flipped ? `
          <div class="flashcard-meaning">${escapeHtml(w.english)}</div>
          ${w.example_kap ? `
            <div class="word-example" style="text-align:left;width:100%;max-width:460px;margin-top:8px;">
              <div class="word-example-kap">${escapeHtml(w.example_kap)}</div>
              <div class="word-example-eng">${escapeHtml(w.example_eng)}</div>
            </div>
          ` : ""}
        ` : `
          <p class="muted" style="margin-top:24px;font-size:14px;">Tap anywhere on the card to reveal English meaning & example</p>
        `}
      </div>

      <div class="flashcard-controls">
        <button class="btn btn-soft btn-sm" id="fc-listen">▶ Listen</button>
        <button class="btn btn-secondary btn-sm" id="fc-slow">0.7× Slow</button>
        <button class="btn btn-secondary btn-sm" id="fc-flip">${flipped ? "Hide Answer" : "Reveal Answer"}</button>
      </div>

      ${flipped ? `
        <div class="flashcard-controls" style="margin-top:14px;">
          <button class="btn btn-secondary" id="fc-again">Still Learning</button>
          <button class="btn btn-primary" id="fc-good">Got It</button>
          <button class="btn btn-emerald" id="fc-easy">Mastered ✓</button>
        </div>
      ` : ""}
    </div>
  `;

  const advance = async (status, correctDelta = 0, wrongDelta = 0) => {
    await apiUpdateWord({ word_id: w.id, status, correct_delta: correctDelta, wrong_delta: wrongDelta });
    if (idx + 1 < words.length) {
      state.flashcardIdx = idx + 1;
      state.flashcardFlipped = false;
      render();
    } else {
      showToast("Flashcard deck complete! Ready for the Lesson Check.");
      state.lessonStage = "check";
      state.lessonCheck = buildQuizSession(words, Math.min(8, words.length), "lesson");
      render();
    }
  };

  $("#fc-card").onclick = () => {
    state.flashcardFlipped = !state.flashcardFlipped;
    render();
  };
  $("#fc-flip").onclick = () => {
    state.flashcardFlipped = !state.flashcardFlipped;
    render();
  };
  $("#fc-listen").onclick = (e) => { e.stopPropagation(); playWord(w, false); };
  $("#fc-slow").onclick = (e) => { e.stopPropagation(); playWord(w, true); };

  if (flipped) {
    $("#fc-again").onclick = () => advance("learning", 0, 1);
    $("#fc-good").onclick = () => advance("learning", 1, 0);
    $("#fc-easy").onclick = () => advance("mastered", 2, 0);
  }
}

function renderLessonCheckStage(container, lesson, words) {
  if (!state.lessonCheck) {
    state.lessonCheck = buildQuizSession(words, Math.min(8, words.length), "lesson");
  }
  renderQuizEngine(container, state.lessonCheck, async (score, total) => {
    const pct = Math.round((score / Math.max(1, total)) * 100);
    await apiCompleteLesson(lesson.id, pct);
    showToast(`Lesson completed with ${pct}%!`);
  });
}

// =========================================================================
// VIEW 3: DAILY VOCABULARY QUIZ
// =========================================================================
function seededRandom(seedStr) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return () => {
    h += 0x6d2b79f5;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleWith(arr, rng = Math.random) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function buildQuizSession(pool, count = 10, mode = "daily", seedStr = null) {
  const rng = seedStr ? seededRandom(seedStr) : Math.random;
  const allWords = state.vocab.words;
  const picked = shuffleWith(pool, rng).slice(0, Math.min(count, pool.length));

  const questions = picked.map((word, idx) => {
    // Rotate question types: kap->eng, eng->kap, listening, context
    const types = ["kap_to_eng", "eng_to_kap", "listen_to_eng"];
    if (word.example_kap && word.example_kap.toLowerCase().includes(word.kapampangan.split("/")[0].toLowerCase())) {
      types.push("context_fill");
    }
    const qType = types[idx % types.length];

    // Pick 3 distractors preferably from same unit/category
    const sameCat = allWords.filter((w) => w.id !== word.id && w.unit_id === word.unit_id);
    const distractors = shuffleWith(sameCat.length >= 3 ? sameCat : allWords.filter((w) => w.id !== word.id), rng).slice(0, 3);
    const optionWords = shuffleWith([word, ...distractors], rng);

    return {
      word,
      qType,
      options: optionWords.map((ow) => ({
        wordId: ow.id,
        label: qType === "eng_to_kap" || qType === "context_fill" ? ow.kapampangan : ow.english,
        isCorrect: ow.id === word.id,
      })),
      selectedId: null,
      answered: false,
    };
  });

  return {
    mode,
    questions,
    currentIdx: 0,
    score: 0,
    finished: false,
    logged: false,
  };
}

function renderQuizView(root) {
  const s = getStats();
  if (!state.quizSession) {
    root.innerHTML = `
      <div class="grid-2">
        <div class="card card-warm">
          <span class="badge ${s.todayQuizDone ? "badge-mastered" : "badge-learning"}">
            ${s.todayQuizDone ? "Completed Today ✓" : "Daily Challenge Ready"}
          </span>
          <h2 style="font-family:var(--font-display);margin:10px 0 6px;">Today's 10-Word Daily Quiz</h2>
          <p class="muted" style="font-size:14px;margin:0 0 18px;">
            Curated for <strong>${escapeHtml(state.progress.today)}</strong>. Mixes Kapampangan reading, English recall,
            audio listening comprehension, and real sentence fill-in-the-blanks.
          </p>
          <button class="btn btn-primary" id="start-daily-quiz-btn">
            ${s.todayQuizDone ? "Retake Today's Daily Quiz" : "Start Daily Quiz (10 Questions)"}
          </button>
        </div>

        <div class="card">
          <span class="badge">Custom Practice</span>
          <h2 style="font-family:var(--font-display);margin:10px 0 6px;">Targeted Vocabulary Drill</h2>
          <p class="muted" style="font-size:14px;margin:0 0 14px;">
            Focus on a specific unit or drill words you're currently learning.
          </p>
          <div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:14px;">
            <select class="select" id="practice-unit-select" style="flex:1;">
              <option value="learning">Words I'm Learning / Unseen</option>
              <option value="all">All 1,000 Words (Random)</option>
              ${state.vocab.units.map((u) => `<option value="${u.id}">Unit ${u.number}: ${escapeHtml(u.title)}</option>`).join("")}
            </select>
            <select class="select" id="practice-count-select">
              <option value="10">10 Questions</option>
              <option value="15">15 Questions</option>
              <option value="20">20 Questions</option>
            </select>
          </div>
          <button class="btn btn-secondary" id="start-practice-quiz-btn">Start Custom Quiz</button>
        </div>
      </div>

      <div class="section-header">
        <h3 class="section-title">Quiz History</h3>
      </div>
      <div class="card">
        ${(state.progress.quizzes || []).length === 0
          ? `<div class="muted">Complete your first quiz to see your score progression here.</div>`
          : `<table class="data-table">
              <thead><tr><th>Date</th><th>Type</th><th>Score</th><th>Accuracy</th></tr></thead>
              <tbody>
                ${state.progress.quizzes.slice(0, 15).map((q) => {
                  const acc = Math.round((q.score / Math.max(1, q.total)) * 100);
                  return `<tr>
                    <td>${escapeHtml(q.quiz_date)}</td>
                    <td><span class="badge">${q.mode === "daily" ? "Daily" : "Practice"}</span></td>
                    <td><strong>${q.score} / ${q.total}</strong></td>
                    <td><span class="badge ${acc >= 80 ? "badge-mastered" : "badge-learning"}">${acc}%</span></td>
                  </tr>`;
                }).join("")}
              </tbody>
            </table>`}
      </div>
    `;

    $("#start-daily-quiz-btn").onclick = () => {
      state.quizSession = buildQuizSession(state.vocab.words, 10, "daily", `daily-${state.progress.today}`);
      render();
    };
    $("#start-practice-quiz-btn").onclick = () => {
      const sel = $("#practice-unit-select").value;
      const cnt = parseInt($("#practice-count-select").value, 10) || 10;
      let pool = state.vocab.words;
      if (sel === "learning") {
        const subset = state.vocab.words.filter((w) => getWordStatus(w.id) !== "mastered");
        pool = subset.length >= 4 ? subset : state.vocab.words;
      } else if (sel !== "all") {
        pool = state.vocab.words.filter((w) => w.unit_id === sel);
      }
      state.quizSession = buildQuizSession(pool, cnt, "practice");
      render();
    };
    return;
  }

  renderQuizEngine(root, state.quizSession, async (score, total) => {
    await apiLogQuiz({ mode: state.quizSession.mode, score, total });
    showToast(`Quiz saved! Score: ${score}/${total}`);
  }, () => {
    state.quizSession = null;
    render();
  });
}

function renderQuizEngine(container, session, onComplete, onExit) {
  if (session.finished) {
    const pct = Math.round((session.score / Math.max(1, session.questions.length)) * 100);
    container.innerHTML = `
      <div class="quiz-box">
        <div class="quiz-prompt-card" style="text-align:center;">
          <span class="badge ${pct >= 80 ? "badge-mastered" : "badge-learning"}">Quiz Complete</span>
          <h2 style="font-family:var(--font-display);font-size:36px;margin:10px 0 4px;">${session.score} / ${session.questions.length}</h2>
          <p class="muted" style="font-size:15px;margin:0 0 20px;">
            ${pct >= 80 ? "Manyaman! Strong recall today." : "Solid practice — review the missed words below and try again."}
          </p>
          <div style="display:flex;justify-content:center;gap:10px;margin-bottom:22px;">
            ${onExit ? `<button class="btn btn-primary" id="quiz-done-exit">Back to Quizzes</button>` : `<button class="btn btn-primary" id="quiz-done-units">Back to Lessons</button>`}
            <button class="btn btn-secondary" id="quiz-retry-btn">Try Another Set</button>
          </div>
          <div class="table-scroll" style="text-align:left;border-top:1px solid var(--border);padding-top:16px;">
            <table class="data-table">
              <thead><tr><th>Kapampangan</th><th>Phonetic</th><th>English</th><th>Result</th></tr></thead>
              <tbody>
                ${session.questions.map((q) => {
                  const ok = q.selectedId === q.word.id;
                  return `<tr>
                    <td><strong>${escapeHtml(q.word.kapampangan)}</strong></td>
                    <td class="mono" style="font-size:12px;color:var(--accent);">${escapeHtml(q.word.phonetic)}</td>
                    <td>${escapeHtml(q.word.english)}</td>
                    <td><span class="badge ${ok ? "badge-mastered" : ""}">${ok ? "✓ Correct" : "✗ Missed"}</span></td>
                  </tr>`;
                }).join("")}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;
    if ($("#quiz-done-exit")) $("#quiz-done-exit").onclick = onExit;
    if ($("#quiz-done-units")) {
      $("#quiz-done-units").onclick = () => {
        state.activeLessonId = null;
        render();
      };
    }
    $("#quiz-retry-btn").onclick = () => {
      if (session.mode === "lesson") {
        const words = session.questions.map((q) => q.word);
        state.lessonCheck = buildQuizSession(words, words.length, "lesson");
      } else {
        state.quizSession = buildQuizSession(state.vocab.words, 10, "practice");
      }
      render();
    };
    return;
  }

  const q = session.questions[session.currentIdx];
  const w = q.word;
  let promptLabel = "";
  let promptMain = "";

  if (q.qType === "kap_to_eng") {
    promptLabel = "Translate to English";
    promptMain = `<div style="font-family:var(--font-display);font-size:34px;font-weight:700;">${escapeHtml(w.kapampangan)}</div>
      <div class="phonetic-pill" style="margin-top:8px;">${escapeHtml(w.phonetic)}</div>`;
  } else if (q.qType === "eng_to_kap") {
    promptLabel = "Choose the Kapampangan word";
    promptMain = `<div style="font-family:var(--font-display);font-size:30px;font-weight:700;">${escapeHtml(w.english)}</div>
      <div class="muted" style="margin-top:6px;font-size:13px;">${escapeHtml(w.category)} · ${escapeHtml(w.part_of_speech)}</div>`;
  } else if (q.qType === "listen_to_eng") {
    promptLabel = "Listening Comprehension";
    promptMain = `<div style="margin:10px 0;">
      <button class="btn btn-primary" id="quiz-listen-btn">▶ Play Audio Prompt</button>
      <button class="btn btn-secondary btn-sm" id="quiz-listen-slow" style="margin-left:8px;">0.7× Slow</button>
    </div>
    <div class="muted" style="font-size:13px;">Listen carefully and pick the English meaning.</div>`;
  } else {
    promptLabel = "Complete the Kapampangan sentence";
    const primary = w.kapampangan.split("/")[0].trim();
    const blanked = w.example_kap.replace(new RegExp(primary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"), "_______");
    promptMain = `<div style="font-family:var(--font-display);font-size:24px;font-weight:700;">${escapeHtml(blanked)}</div>
      <div class="muted" style="margin-top:8px;font-size:14px;">"${escapeHtml(w.example_eng)}"</div>`;
  }

  container.innerHTML = `
    <div class="quiz-box">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
        <span class="muted" style="font-size:13px;">Question ${session.currentIdx + 1} of ${session.questions.length}</span>
        <span class="badge badge-mastered">Score: ${session.score}</span>
      </div>
      <div class="progress-track" style="margin-bottom:16px;">
        <div class="progress-fill" style="width:${Math.round(((session.currentIdx + 1) / session.questions.length) * 100)}%"></div>
      </div>

      <div class="quiz-prompt-card">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
          <span class="badge">${promptLabel}</span>
          ${q.qType !== "listen_to_eng" ? `<button class="btn btn-soft btn-xs" id="quiz-hint-audio">▶ Hear Word</button>` : ""}
        </div>
        ${promptMain}

        <div class="quiz-options">
          ${q.options.map((opt) => {
            let cls = "quiz-option";
            if (q.answered) {
              if (opt.isCorrect) cls += " correct";
              else if (opt.wordId === q.selectedId) cls += " wrong";
            }
            return `<button class="${cls}" data-opt-id="${opt.wordId}" ${q.answered ? "disabled" : ""}>${escapeHtml(opt.label)}</button>`;
          }).join("")}
        </div>

        ${q.answered ? `
          <div class="tip-box" style="margin-top:18px;">
            <strong>${escapeHtml(w.kapampangan)}</strong> (<span class="mono">${escapeHtml(w.phonetic)}</span>) — ${escapeHtml(w.english)}
            ${w.example_kap ? `<div style="margin-top:4px;" class="muted">${escapeHtml(w.example_kap)} — ${escapeHtml(w.example_eng)}</div>` : ""}
          </div>
          <div style="display:flex;justify-content:flex-end;margin-top:14px;">
            <button class="btn btn-primary" id="quiz-next-btn">
              ${session.currentIdx + 1 < session.questions.length ? "Next Question →" : "Finish Quiz →"}
            </button>
          </div>
        ` : ""}
      </div>
    </div>
  `;

  if ($("#quiz-listen-btn")) {
    $("#quiz-listen-btn").onclick = () => playWord(w, false);
    if (!q.answered) playWord(w, false);
  }
  if ($("#quiz-listen-slow")) $("#quiz-listen-slow").onclick = () => playWord(w, true);
  if ($("#quiz-hint-audio")) $("#quiz-hint-audio").onclick = () => playWord(w, false);

  $$("[data-opt-id]", container).forEach((btn) => {
    btn.onclick = async () => {
      if (q.answered) return;
      q.answered = true;
      q.selectedId = btn.dataset.optId;
      const isRight = q.selectedId === w.id;
      if (isRight) session.score++;
      await apiUpdateWord({
        word_id: w.id,
        correct_delta: isRight ? 1 : 0,
        wrong_delta: isRight ? 0 : 1,
      });
      render();
    };
  });

  if ($("#quiz-next-btn")) {
    $("#quiz-next-btn").onclick = async () => {
      if (session.currentIdx + 1 < session.questions.length) {
        session.currentIdx++;
        render();
      } else {
        session.finished = true;
        if (!session.logged && onComplete) {
          session.logged = true;
          await onComplete(session.score, session.questions.length);
        }
        render();
      }
    };
  }
}

// =========================================================================
// VIEW 4: PRONUNCIATION STUDIO & SPEECH RECOGNITION COACH
// =========================================================================
function buildPronunciationQueue(deckKey) {
  if (deckKey === "starters") {
    return state.guide.starter_breakdowns.map((sb, i) => {
      // Link to matching word in vocab if found
      const match = state.vocab.words.find(
        (w) => w.kapampangan.toLowerCase().replace(/[!?]/g, "") === sb.kapampangan.toLowerCase().replace(/[!?]/g, "")
      );
      if (match) return { ...match, phonetic: sb.breakdown };
      return {
        id: null,
        kapampangan: sb.kapampangan,
        english: sb.english,
        phonetic: sb.breakdown,
        part_of_speech: "starter phrase",
        example_kap: "",
        example_eng: "",
        features: ["unaspirated_stops"],
      };
    });
  }
  if (deckKey === "initial_ng") {
    return state.vocab.words.filter((w) => w.features.includes("initial_ng") || w.features.includes("velar_ng")).slice(0, 40);
  }
  if (deckKey === "diphthong") {
    return state.vocab.words.filter((w) => w.features.includes("diphthong")).slice(0, 40);
  }
  if (deckKey === "glottal_stop") {
    return state.vocab.words.filter((w) => w.features.includes("glottal_stop")).slice(0, 40);
  }
  if (deckKey.startsWith("unit-")) {
    return state.vocab.words.filter((w) => w.unit_id === deckKey);
  }
  return state.vocab.words.slice(0, 30);
}

function stopActiveRecognition() {
  if (state.pronRecInstance) {
    try { state.pronRecInstance.stop(); } catch {}
    state.pronRecInstance = null;
  }
  state.pronListening = false;
  stopMicVisualizer();
}

function clearRecordedAudio() {
  if (state.pronRecordedUrl) {
    URL.revokeObjectURL(state.pronRecordedUrl);
  }
  state.pronRecordedBlob = null;
  state.pronRecordedUrl = null;
}

// Live microphone visualizer
let micStream = null;
let micAudioCtx = null;
let micAnimId = null;
let mediaRecorder = null;
let recChunks = [];

async function startMicVisualizer(canvasId) {
  stopMicVisualizer();
  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    micAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const src = micAudioCtx.createMediaStreamSource(micStream);
    const analyser = micAudioCtx.createAnalyser();
    analyser.fftSize = 256;
    src.connect(analyser);

    const dataArr = new Uint8Array(analyser.frequencyBinCount);
    const draw = () => {
      const canvas = document.getElementById(canvasId);
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      analyser.getByteTimeDomainData(dataArr);
      ctx.fillStyle = "#1f1a17";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.lineWidth = 2.2;
      ctx.strokeStyle = "#f6b26b";
      ctx.beginPath();
      const slice = canvas.width / dataArr.length;
      let x = 0;
      for (let i = 0; i < dataArr.length; i++) {
        const v = dataArr[i] / 128.0;
        const y = (v * canvas.height) / 2;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
        x += slice;
      }
      ctx.lineTo(canvas.width, canvas.height / 2);
      ctx.stroke();
      micAnimId = requestAnimationFrame(draw);
    };
    draw();
    return micStream;
  } catch {
    return null;
  }
}

function stopMicVisualizer() {
  if (micAnimId) cancelAnimationFrame(micAnimId);
  micAnimId = null;
  if (micAudioCtx) {
    try { micAudioCtx.close(); } catch {}
    micAudioCtx = null;
  }
  if (micStream) {
    micStream.getTracks().forEach((t) => t.stop());
    micStream = null;
  }
}

function renderPronunciationView(root) {
  if (!state.pronQueue.length) {
    state.pronQueue = buildPronunciationQueue(state.pronDeckKey);
    state.pronIdx = 0;
  }

  root.innerHTML = `
    <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;">
      <div class="tabs">
        <button class="tab-btn ${state.pronTab === "coach" ? "active" : ""}" data-ptab="coach">🎙 Speech Recognition Coach</button>
        <button class="tab-btn ${state.pronTab === "reference" ? "active" : ""}" data-ptab="reference">📖 Phonetics Reference (App Notes)</button>
      </div>
    </div>
    <div id="pron-body"></div>
  `;

  $$("[data-ptab]", root).forEach((b) => {
    b.onclick = () => {
      stopActiveRecognition();
      state.pronTab = b.dataset.ptab;
      render();
    };
  });

  const body = $("#pron-body");
  if (state.pronTab === "coach") {
    renderPronunciationCoach(body);
  } else {
    renderPronunciationReference(body);
  }
}

function renderPronunciationCoach(container) {
  const w = state.pronQueue[Math.min(state.pronIdx, state.pronQueue.length - 1)];
  const tips = getWordPronunciationTips(w);
  const syllables = (w.phonetic || "").split(/[\s-]+/).filter(Boolean);
  const srSupported = isSpeechRecognitionSupported();
  const hasNative = w.id && Boolean(state.nativeAudio[w.id]);
  const res = state.pronLastResult;

  container.innerHTML = `
    <div class="pron-studio-grid">
      <div class="pron-stage">
        <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;">
          <div style="display:flex;gap:8px;align-items:center;">
            <span class="badge">${escapeHtml(w.part_of_speech || "word")}</span>
            ${hasNative ? `<span class="badge badge-native">Native Audio Available</span>` : `<span class="badge">TTS (fil-PH)</span>`}
          </div>
          <span class="muted" style="font-size:13px;">Word ${state.pronIdx + 1} of ${state.pronQueue.length}</span>
        </div>

        <div class="pron-target-word">${escapeHtml(w.kapampangan)}</div>
        <div class="pron-target-eng">${escapeHtml(w.english)}</div>

        <div style="font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--ink-subtle);font-weight:700;">
          Syllable Breakdown (CAPS = stressed)
        </div>
        <div class="syllable-strip">
          ${syllables.map((syl) => {
            const isStressed = syl === syl.toUpperCase() && /[A-Z]/.test(syl);
            return `<span class="syllable-chip ${isStressed ? "stressed" : ""}">${escapeHtml(syl)}</span>`;
          }).join("")}
        </div>

        <div class="mic-controls-row">
          <button class="btn btn-soft" id="pron-listen">▶ Listen</button>
          <button class="btn btn-secondary" id="pron-listen-slow">0.7× Slow</button>
          <button class="btn btn-secondary btn-sm" id="pron-prev" style="margin-left:auto;">← Prev</button>
          <button class="btn btn-secondary btn-sm" id="pron-next">Next →</button>
        </div>

        <div class="mic-panel">
          <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;">
            <strong style="font-size:14px;">Live Speech Recognition Practice</strong>
            <select class="select" id="pron-lang-select" style="padding:5px 10px;font-size:12.5px;">
              <option value="fil-PH" ${state.pronLang === "fil-PH" ? "selected" : ""}>Recognizer: Filipino (fil-PH)</option>
              <option value="tl-PH" ${state.pronLang === "tl-PH" ? "selected" : ""}>Recognizer: Tagalog (tl-PH)</option>
              <option value="en-US" ${state.pronLang === "en-US" ? "selected" : ""}>Recognizer: English (en-US)</option>
            </select>
          </div>

          <canvas class="waveform-canvas" id="mic-wave-canvas" width="520" height="54"></canvas>

          <div class="mic-controls-row">
            <button class="btn btn-primary mic-btn-main ${state.pronListening ? "listening" : ""}" id="pron-speak-btn" ${!srSupported ? "disabled" : ""}>
              ${state.pronListening ? "● Listening… Click to Stop" : "🎙 Speak & Check Pronunciation"}
            </button>
            <button class="btn btn-secondary btn-sm" id="pron-rec-btn">
              ${state.pronRecording ? "■ Stop Recording" : "⏺ Record & Compare"}
            </button>
            ${state.pronRecordedUrl ? `<button class="btn btn-soft btn-sm" id="pron-play-self">▶ Hear Yourself</button>` : ""}
            ${state.pronRecordedBlob && w.id && !state.isStaticMode ? `<button class="btn btn-emerald btn-sm" id="pron-save-native">Save as Native Audio</button>` : ""}
            ${state.pronRecordedUrl && state.isStaticMode ? `<a class="btn btn-secondary btn-sm" style="text-decoration:none;" href="${state.pronRecordedUrl}" download="${escapeHtml(w.audio_slug || "recording")}.webm">⬇ Download Clip</a>` : ""}
          </div>

          ${!srSupported ? `<div class="muted" style="font-size:13px;">Your browser does not expose Web SpeechRecognition. Open this app in Chrome or Edge for live speech scoring, or use <strong>Record & Compare</strong> above.</div>` : ""}

          ${res ? `
            <div class="score-feedback-box">
              <div class="score-circle ${res.score >= 80 ? "high" : res.score >= 55 ? "mid" : "low"}">
                ${res.score}%
              </div>
              <div>
                <div style="font-weight:700;font-size:15px;">${escapeHtml(res.verdict)}</div>
                <div style="font-size:13px;margin:2px 0;">
                  Heard: <span class="mono" style="font-weight:600;">"${escapeHtml(res.bestTranscript || "(no speech detected)")}"</span>
                </div>
                <div class="muted" style="font-size:12.5px;">${escapeHtml(res.feedback)}</div>
              </div>
            </div>
          ` : `<div class="muted" style="font-size:13px;">Press <strong>Speak & Check Pronunciation</strong> and say <strong>"${escapeHtml(w.kapampangan)}"</strong> clearly.</div>`}
        </div>

        <div class="tip-box" style="margin-top:16px;">
          <strong>Coaching Tips (from Kapampangan App Notes)</strong>
          <ul>
            ${tips.map((t) => `<li>${escapeHtml(t)}</li>`).join("")}
          </ul>
        </div>
      </div>

      <!-- Right Panel: Practice Deck Selector & Quick Queue -->
      <div class="card">
        <h3 style="font-family:var(--font-display);margin:0 0 10px;font-size:18px;">Practice Focus</h3>
        <select class="select" id="pron-deck-select" style="width:100%;margin-bottom:14px;">
          <option value="starters" ${state.pronDeckKey === "starters" ? "selected" : ""}>High-Frequency Starters (App Notes)</option>
          <option value="initial_ng" ${state.pronDeckKey === "initial_ng" ? "selected" : ""}>Tricky Sound: Velar Nasal (ng)</option>
          <option value="diphthong" ${state.pronDeckKey === "diphthong" ? "selected" : ""}>Diphthongs (ay, aw, oy, uy)</option>
          <option value="glottal_stop" ${state.pronDeckKey === "glottal_stop" ? "selected" : ""}>Glottal Stops (', ^)</option>
          ${state.vocab.units.map((u) => `<option value="${u.id}" ${state.pronDeckKey === u.id ? "selected" : ""}>Unit ${u.number}: ${escapeHtml(u.title)}</option>`).join("")}
        </select>

        <div style="max-height:460px;overflow-y:auto;display:flex;flex-direction:column;gap:6px;">
          ${state.pronQueue.map((item, idx) => {
            const active = idx === state.pronIdx;
            const best = item.id ? state.progress.words?.[item.id]?.pronunciation_best : 0;
            return `
              <button class="lesson-row-btn" style="${active ? "border-color:var(--accent);background:var(--surface-warm);" : ""}" data-pron-jump="${idx}">
                <div>
                  <div class="lesson-row-title">${escapeHtml(item.kapampangan)}</div>
                  <div class="lesson-row-meta">${escapeHtml(item.english)} · <span class="mono">${escapeHtml(item.phonetic)}</span></div>
                </div>
                ${best ? `<span class="badge badge-mastered">${best}%</span>` : ""}
              </button>
            `;
          }).join("")}
        </div>
      </div>
    </div>
  `;

  $("#pron-listen").onclick = () => playWord(w, false);
  $("#pron-listen-slow").onclick = () => playWord(w, true);
  $("#pron-prev").onclick = () => {
    stopActiveRecognition();
    clearRecordedAudio();
    state.pronLastResult = null;
    state.pronIdx = (state.pronIdx - 1 + state.pronQueue.length) % state.pronQueue.length;
    render();
  };
  $("#pron-next").onclick = () => {
    stopActiveRecognition();
    clearRecordedAudio();
    state.pronLastResult = null;
    state.pronIdx = (state.pronIdx + 1) % state.pronQueue.length;
    render();
  };
  $("#pron-lang-select").onchange = (e) => {
    state.pronLang = e.target.value;
  };
  $("#pron-deck-select").onchange = (e) => {
    stopActiveRecognition();
    clearRecordedAudio();
    state.pronDeckKey = e.target.value;
    state.pronQueue = buildPronunciationQueue(state.pronDeckKey);
    state.pronIdx = 0;
    state.pronLastResult = null;
    render();
  };
  $$("[data-pron-jump]", container).forEach((b) => {
    b.onclick = () => {
      stopActiveRecognition();
      clearRecordedAudio();
      state.pronIdx = parseInt(b.dataset.pronJump, 10);
      state.pronLastResult = null;
      render();
    };
  });

  // Live Speech Recognition button
  $("#pron-speak-btn").onclick = async () => {
    if (state.pronListening) {
      stopActiveRecognition();
      render();
      return;
    }
    state.pronListening = true;
    state.pronLastResult = null;
    render();
    await startMicVisualizer("mic-wave-canvas");

    let latestAlts = [];
    state.pronRecInstance = startSpeechRecognition({
      lang: state.pronLang,
      onResult: ({ alternatives }) => {
        latestAlts = alternatives;
      },
      onError: (err) => {
        showToast(`Speech recognition: ${err}`);
        stopActiveRecognition();
        render();
      },
      onEnd: async (finalAlts) => {
        const alts = finalAlts.length ? finalAlts : latestAlts;
        stopActiveRecognition();
        if (alts.length) {
          const scored = scorePronunciation(w.kapampangan, alts);
          state.pronLastResult = scored;
          if (w.id) {
            await apiUpdateWord({ word_id: w.id, pronunciation_score: scored.score });
          }
        } else {
          state.pronLastResult = {
            score: 0,
            bestTranscript: "",
            verdict: "Didn't catch that",
            feedback: "Check your microphone permission and speak clearly close to the mic.",
          };
        }
        render();
      },
    });
  };

  // Record & Compare (MediaRecorder)
  $("#pron-rec-btn").onclick = async () => {
    if (state.pronRecording && mediaRecorder) {
      mediaRecorder.stop();
      state.pronRecording = false;
      stopMicVisualizer();
      return;
    }
    clearRecordedAudio();
    const stream = await startMicVisualizer("mic-wave-canvas");
    if (!stream) {
      showToast("Microphone access denied or unavailable.");
      return;
    }
    recChunks = [];
    mediaRecorder = new MediaRecorder(stream);
    mediaRecorder.ondataavailable = (e) => {
      if (e.data.size > 0) recChunks.push(e.data);
    };
    mediaRecorder.onstop = () => {
      const blob = new Blob(recChunks, { type: mediaRecorder.mimeType || "audio/webm" });
      state.pronRecordedBlob = blob;
      state.pronRecordedUrl = URL.createObjectURL(blob);
      state.pronRecording = false;
      stopMicVisualizer();
      showToast("Recording captured! Press 'Hear Yourself' to compare.");
      render();
    };
    mediaRecorder.start();
    state.pronRecording = true;
    render();
  };

  if ($("#pron-play-self")) {
    $("#pron-play-self").onclick = () => {
      const a = new Audio(state.pronRecordedUrl);
      a.play();
    };
  }
  if ($("#pron-save-native")) {
    $("#pron-save-native").onclick = async () => {
      try {
        await apiUploadAudio(w.id, state.pronRecordedBlob, state.pronRecordedBlob.type);
        showToast(`Saved native audio clip for "${w.kapampangan}"!`);
        render();
      } catch {
        showToast("Failed to save audio clip.");
      }
    };
  }
}

function renderPronunciationReference(container) {
  const g = state.guide;
  container.innerHTML = `
    <div class="card card-warm" style="margin-bottom:20px;">
      <h2 style="font-family:var(--font-display);margin:0 0 6px;">${escapeHtml(g.title)}</h2>
      <p style="margin:0;font-size:14.5px;color:var(--ink-muted);">${escapeHtml(g.intro)}</p>
    </div>

    <div class="grid-2" style="margin-bottom:20px;">
      <div class="card">
        <h3 style="font-family:var(--font-display);margin:0 0 12px;">1. Five Pure Vowels</h3>
        <div class="table-scroll"><table class="data-table">
          <thead><tr><th>Letter</th><th>Sound & IPA</th><th>Example</th><th></th></tr></thead>
          <tbody>
            ${g.vowels.map((v) => `
              <tr>
                <td><strong style="font-size:18px;color:var(--accent);">${escapeHtml(v.letter)}</strong></td>
                <td>${escapeHtml(v.sound)} <span class="mono muted">${escapeHtml(v.ipa)}</span></td>
                <td><strong>${escapeHtml(v.example)}</strong> (${escapeHtml(v.meaning)})<br/><span class="mono" style="font-size:12px;color:var(--accent);">${escapeHtml(v.breakdown)}</span></td>
                <td><button class="btn btn-soft btn-xs" data-ref-say="${escapeHtml(v.example)}">▶</button></td>
              </tr>
            `).join("")}
          </tbody>
        </table></div>
        <div class="tip-box" style="margin-top:12px;font-size:12.5px;"><strong>Allophone Tip:</strong> ${escapeHtml(g.vowel_tip)}</div>
      </div>

      <div class="card">
        <h3 style="font-family:var(--font-display);margin:0 0 12px;">2. Diphthongs (Vowel + y/w)</h3>
        <div class="table-scroll"><table class="data-table">
          <thead><tr><th>Diphthong</th><th>Sound</th><th>Example</th><th></th></tr></thead>
          <tbody>
            ${g.diphthongs.map((d) => `
              <tr>
                <td><strong style="color:var(--accent);">${escapeHtml(d.diphthong)}</strong></td>
                <td>${escapeHtml(d.sound)}</td>
                <td><strong>${escapeHtml(d.example)}</strong> (${escapeHtml(d.meaning)})<br/><span class="mono" style="font-size:12px;color:var(--accent);">${escapeHtml(d.breakdown)}</span></td>
                <td><button class="btn btn-soft btn-xs" data-ref-say="${escapeHtml(d.example)}">▶</button></td>
              </tr>
            `).join("")}
          </tbody>
        </table></div>
      </div>
    </div>

    <div class="section-header">
      <h3 class="section-title">3. Key Consonants & Special Features</h3>
    </div>
    <div class="grid-3" style="margin-bottom:20px;">
      ${g.consonant_rules.map((r) => `
        <div class="card">
          <div style="font-weight:700;font-size:15px;margin-bottom:6px;color:var(--accent);">${escapeHtml(r.title)}</div>
          <p class="muted" style="font-size:13.5px;margin:0 0 10px;">${escapeHtml(r.rule)}</p>
          <div style="display:flex;flex-wrap:wrap;gap:6px;">
            ${r.examples.map((ex) => `
              <button class="btn btn-secondary btn-xs" data-ref-say="${escapeHtml(ex.word)}">
                ▶ ${escapeHtml(ex.word)} <span class="mono muted">${escapeHtml(ex.breakdown)}</span>
              </button>
            `).join("")}
          </div>
        </div>
      `).join("")}
    </div>

    <div class="grid-2" style="margin-bottom:20px;">
      <div class="card">
        <h3 style="font-family:var(--font-display);margin:0 0 12px;">4. Stress & Intonation Rules</h3>
        ${g.stress_rules.map((sr) => `
          <div style="padding:10px 0;border-bottom:1px solid var(--border);">
            <div style="font-weight:700;font-size:14px;">${escapeHtml(sr.title)}</div>
            <div class="muted" style="font-size:13px;margin:2px 0 8px;">${escapeHtml(sr.description)}</div>
            <div style="display:flex;flex-wrap:wrap;gap:6px;">
              ${sr.examples.map((ex) => `
                <button class="btn btn-soft btn-xs" data-ref-say="${escapeHtml(ex.word)}">
                  ▶ ${escapeHtml(ex.word)} (${escapeHtml(ex.breakdown)})
                </button>
              `).join("")}
            </div>
          </div>
        `).join("")}
      </div>

      <div class="card">
        <h3 style="font-family:var(--font-display);margin:0 0 12px;">5. Regional Accent Notes</h3>
        ${g.regional_accents.map((ra) => `
          <div style="padding:10px 0;border-bottom:1px solid var(--border);">
            <div style="font-weight:700;font-size:14px;color:var(--accent);">${escapeHtml(ra.region)}</div>
            <div class="muted" style="font-size:13.5px;margin-top:2px;">${escapeHtml(ra.description)}</div>
          </div>
        `).join("")}
      </div>
    </div>

    <div class="card">
      <h3 style="font-family:var(--font-display);margin:0 0 12px;">6. High-Frequency Starter Breakdowns</h3>
      <div class="table-scroll"><table class="data-table">
        <thead><tr><th>Kapampangan</th><th>English</th><th>Syllable Breakdown (CAPS = stressed)</th><th>Practice</th></tr></thead>
        <tbody>
          ${g.starter_breakdowns.map((sb, idx) => `
            <tr>
              <td><strong>${escapeHtml(sb.kapampangan)}</strong></td>
              <td>${escapeHtml(sb.english)}</td>
              <td><span class="phonetic-pill">${escapeHtml(sb.breakdown)}</span></td>
              <td style="white-space:nowrap;">
                <button class="btn btn-soft btn-xs" data-ref-say="${escapeHtml(sb.kapampangan)}">▶ Listen</button>
                <button class="btn btn-secondary btn-xs" data-ref-practice="${idx}">🎙 Speak</button>
              </td>
            </tr>
          `).join("")}
        </tbody>
      </table></div>
    </div>
  `;

  $$("[data-ref-say]", container).forEach((b) => {
    b.onclick = () => playWord(b.dataset.refSay, false);
  });
  $$("[data-ref-practice]", container).forEach((b) => {
    b.onclick = () => {
      state.pronTab = "coach";
      state.pronDeckKey = "starters";
      state.pronQueue = buildPronunciationQueue("starters");
      state.pronIdx = parseInt(b.dataset.refPractice, 10);
      state.pronLastResult = null;
      render();
    };
  });
}

// =========================================================================
// VIEW 5: DICTIONARY & NATIVE AUDIO MANAGER
// =========================================================================
function renderDictionaryView(root) {
  const q = state.dictQuery.trim().toLowerCase();
  const filtered = state.vocab.words.filter((w) => {
    if (state.dictUnit !== "all" && w.unit_id !== state.dictUnit) return false;
    if (state.dictStatus !== "all") {
      if (state.dictStatus === "native" && !state.nativeAudio[w.id]) return false;
      if (state.dictStatus !== "native" && getWordStatus(w.id) !== state.dictStatus) return false;
    }
    if (state.dictFeature !== "all" && !w.features.includes(state.dictFeature)) return false;
    if (q) {
      const hay = `${w.kapampangan} ${w.english} ${w.category} ${w.phonetic} ${w.example_raw}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const pageSize = 40;
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  state.dictPage = Math.min(state.dictPage, totalPages);
  const slice = filtered.slice((state.dictPage - 1) * pageSize, state.dictPage * pageSize);

  root.innerHTML = `
    <div class="card card-warm" style="margin-bottom:16px;font-size:13.5px;">
      ${state.isStaticMode
        ? `<strong>Native Audio Library:</strong> Any pre-bundled native <code>.mp3</code> / <code>.wav</code> clips in the app play automatically; all other entries use the tuned Filipino (<code>fil-PH</code>) phonetic voice fallback.`
        : `<strong>Native Audio Library:</strong> Upload recorded <code>.mp3</code> / <code>.wav</code> / <code>.webm</code> clips for any word below (or record directly in Pronunciation Studio). Whenever a native clip exists, the entire app automatically plays it instead of the Filipino TTS fallback.`}
    </div>

    <div class="filter-bar">
      <input class="input search-input" id="dict-search" type="search" placeholder="Search Kapampangan, English, category, or phonetic…" value="${escapeHtml(state.dictQuery)}" />
      <select class="select" id="dict-unit">
        <option value="all">All 10 Units</option>
        ${state.vocab.units.map((u) => `<option value="${u.id}" ${state.dictUnit === u.id ? "selected" : ""}>Unit ${u.number}: ${escapeHtml(u.title)}</option>`).join("")}
      </select>
      <select class="select" id="dict-status">
        <option value="all" ${state.dictStatus === "all" ? "selected" : ""}>All Status</option>
        <option value="mastered" ${state.dictStatus === "mastered" ? "selected" : ""}>Mastered</option>
        <option value="learning" ${state.dictStatus === "learning" ? "selected" : ""}>Learning</option>
        <option value="unseen" ${state.dictStatus === "unseen" ? "selected" : ""}>Unseen</option>
        <option value="native" ${state.dictStatus === "native" ? "selected" : ""}>Has Native Audio</option>
      </select>
      <select class="select" id="dict-feature">
        <option value="all" ${state.dictFeature === "all" ? "selected" : ""}>All Sound Features</option>
        <option value="initial_ng" ${state.dictFeature === "initial_ng" ? "selected" : ""}>Initial 'ng'</option>
        <option value="diphthong" ${state.dictFeature === "diphthong" ? "selected" : ""}>Diphthongs</option>
        <option value="glottal_stop" ${state.dictFeature === "glottal_stop" ? "selected" : ""}>Glottal Stop</option>
        <option value="tapped_r" ${state.dictFeature === "tapped_r" ? "selected" : ""}>Tapped 'r'</option>
      </select>
    </div>

    <div class="muted" style="font-size:13px;margin-bottom:10px;">
      Showing ${slice.length} of ${filtered.length} matching entries (Page ${state.dictPage} / ${totalPages})
    </div>

    <div class="card" style="padding:0;overflow-x:auto;">
      <table class="data-table">
        <thead>
          <tr>
            <th>Kapampangan</th>
            <th>Phonetic</th>
            <th>English</th>
            <th>Unit / Category</th>
            <th>Audio & Practice</th>
          </tr>
        </thead>
        <tbody>
          ${slice.map((w) => {
            const st = getWordStatus(w.id);
            const hasNative = Boolean(state.nativeAudio[w.id]);
            return `
              <tr>
                <td>
                  <strong>${escapeHtml(w.kapampangan)}</strong>
                  <div style="margin-top:3px;">
                    <span class="badge ${st === "mastered" ? "badge-mastered" : st === "learning" ? "badge-learning" : ""}">${st}</span>
                    ${hasNative ? `<span class="badge badge-native">Native</span>` : ""}
                  </div>
                </td>
                <td><span class="phonetic-pill">${escapeHtml(w.phonetic)}</span></td>
                <td>
                  ${escapeHtml(w.english)}
                  ${w.example_kap ? `<div class="muted" style="font-size:12px;margin-top:2px;">${escapeHtml(w.example_kap)}</div>` : ""}
                </td>
                <td class="muted" style="font-size:12.5px;">U${w.unit_number} · ${escapeHtml(w.category)}</td>
                <td style="white-space:nowrap;">
                  <button class="btn btn-soft btn-xs" data-d-play="${w.id}">▶</button>
                  <button class="btn btn-secondary btn-xs" data-d-speak="${w.id}">🎙</button>
                  ${!state.isStaticMode ? `
                    <label class="btn btn-secondary btn-xs" style="cursor:pointer;" title="Upload native .mp3/.wav/.webm audio">
                      ⬆ Audio
                      <input type="file" accept="audio/*" style="display:none;" data-d-upload="${w.id}" />
                    </label>
                    ${hasNative ? `<button class="btn btn-xs btn-secondary" title="Delete native clip" data-d-del="${w.id}">✕</button>` : ""}
                  ` : ""}
                </td>
              </tr>
            `;
          }).join("")}
        </tbody>
      </table>
    </div>

    <div style="display:flex;justify-content:space-between;align-items:center;margin-top:14px;">
      <button class="btn btn-secondary btn-sm" id="dict-prev" ${state.dictPage <= 1 ? "disabled" : ""}>← Previous</button>
      <span class="muted" style="font-size:13px;">Page ${state.dictPage} of ${totalPages}</span>
      <button class="btn btn-secondary btn-sm" id="dict-next" ${state.dictPage >= totalPages ? "disabled" : ""}>Next →</button>
    </div>
  `;

  $("#dict-search").oninput = (e) => {
    state.dictQuery = e.target.value;
    state.dictPage = 1;
    render();
    const inp = $("#dict-search");
    if (inp) {
      inp.focus();
      inp.setSelectionRange(inp.value.length, inp.value.length);
    }
  };
  $("#dict-unit").onchange = (e) => { state.dictUnit = e.target.value; state.dictPage = 1; render(); };
  $("#dict-status").onchange = (e) => { state.dictStatus = e.target.value; state.dictPage = 1; render(); };
  $("#dict-feature").onchange = (e) => { state.dictFeature = e.target.value; state.dictPage = 1; render(); };
  $("#dict-prev").onclick = () => { state.dictPage = Math.max(1, state.dictPage - 1); render(); };
  $("#dict-next").onclick = () => { state.dictPage = Math.min(totalPages, state.dictPage + 1); render(); };

  $$("[data-d-play]", root).forEach((b) => {
    b.onclick = () => playWord(state.wordsById[b.dataset.dPlay], false);
  });
  $$("[data-d-speak]", root).forEach((b) => {
    b.onclick = () => setView("pronunciation", { pronWord: state.wordsById[b.dataset.dSpeak] });
  });
  $$("[data-d-upload]", root).forEach((inp) => {
    inp.onchange = async () => {
      const file = inp.files?.[0];
      if (!file) return;
      try {
        await apiUploadAudio(inp.dataset.dUpload, file, file.type);
        showToast(`Uploaded native audio for ${state.wordsById[inp.dataset.dUpload].kapampangan}!`);
        render();
      } catch {
        showToast("Audio upload failed.");
      }
    };
  });
  $$("[data-d-del]", root).forEach((b) => {
    b.onclick = async () => {
      await apiDeleteAudio(b.dataset.dDel);
      showToast("Removed native clip (reverted to TTS fallback).");
      render();
    };
  });
}

// ---------- Boot ----------
async function init() {
  initVoices((desc) => {
    const el = $("#voice-status-text");
    if (el) el.textContent = desc;
  });

  $$(".nav-item, .bottom-nav-item").forEach((btn) => {
    btn.onclick = () => {
      state.activeLessonId = null;
      setView(btn.dataset.view);
    };
  });
  $("#topbar-quick-quiz").onclick = () => setView("quiz");
  $("#global-speed-select").onchange = (e) => {
    state.speechRate = parseFloat(e.target.value) || 0.85;
    showToast(`Audio speed set to ${state.speechRate}×`);
  };
  $("#mobile-menu-btn").onclick = toggleDrawer;
  $("#sidebar-close-btn")?.addEventListener("click", closeDrawer);
  $("#sidebar-backdrop")?.addEventListener("click", closeDrawer);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeDrawer();
  });

  try {
    const data = await apiBootstrap();
    state.vocab = data.vocabulary;
    state.guide = data.pronunciation_guide;
    state.progress = data.progress;
    state.nativeAudio = data.native_audio || {};
    state.wordsById = {};
    for (const w of state.vocab.words) {
      state.wordsById[w.id] = w;
    }
    render();
  } catch (err) {
    $("#main-content").innerHTML = `<div class="card">Failed to load Kapampangan Studio: ${escapeHtml(err.message)}</div>`;
  }
}

init();
