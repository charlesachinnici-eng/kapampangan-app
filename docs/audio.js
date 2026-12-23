/**
 * Audio Playback (Native Clip Priority + Filipino/Tagalog Web Speech TTS Fallback),
 * Speech Recognition (Web Speech API), Phonetic Similarity Scorer (per Kampampangan App Notes),
 * and MediaRecorder Self-Playback / Native Clip Recording.
 */

let cachedVoices = [];
let activeAudioEl = null;

export function initVoices(onUpdate) {
  if (!("speechSynthesis" in window)) {
    if (onUpdate) onUpdate("Web Speech TTS unavailable");
    return;
  }
  const load = () => {
    cachedVoices = window.speechSynthesis.getVoices() || [];
    const best = pickBestVoice();
    if (onUpdate) {
      if (best) {
        onUpdate(`${best.name} (${best.lang})`);
      } else {
        onUpdate("System TTS fallback (fil-PH)");
      }
    }
  };
  load();
  window.speechSynthesis.onvoiceschanged = load;
}

export function pickBestVoice() {
  if (!cachedVoices.length && "speechSynthesis" in window) {
    cachedVoices = window.speechSynthesis.getVoices() || [];
  }
  const priorities = [
    (v) => /^fil[-_]?ph/i.test(v.lang),
    (v) => /^tl[-_]?ph/i.test(v.lang),
    (v) => /filipino|tagalog/i.test(v.name),
    (v) => /^es[-_]/i.test(v.lang), // Pure 5-vowel fallback
    (v) => /^id[-_]/i.test(v.lang), // Austronesian phonetic fallback
    (v) => /^en[-_]/i.test(v.lang),
  ];
  for (const fn of priorities) {
    const found = cachedVoices.find(fn);
    if (found) return found;
  }
  return cachedVoices[0] || null;
}

/**
 * Play native recorded audio if available, otherwise speak via Web Speech API (fil-PH).
 */
export function speakKapampangan(text, { nativeUrl = null, rate = 0.85 } = {}) {
  // Stop any playing native audio or TTS
  if (activeAudioEl) {
    activeAudioEl.pause();
    activeAudioEl = null;
  }
  if ("speechSynthesis" in window) {
    window.speechSynthesis.cancel();
  }

  if (nativeUrl) {
    return new Promise((resolve) => {
      const audio = new Audio(nativeUrl);
      audio.playbackRate = Math.max(0.6, Math.min(1.2, rate / 0.85));
      activeAudioEl = audio;
      audio.onended = () => resolve({ source: "native" });
      audio.onerror = () => {
        speakViaTTS(text, rate).then(resolve);
      };
      audio.play().catch(() => {
        speakViaTTS(text, rate).then(resolve);
      });
    });
  }

  return speakViaTTS(text, rate);
}

function speakViaTTS(text, rate = 0.85) {
  return new Promise((resolve) => {
    if (!("speechSynthesis" in window)) {
      resolve({ source: "none" });
      return;
    }
    const clean = (text || "").split("/")[0].replace(/[()]/g, "").trim();
    const utt = new SpeechSynthesisUtterance(clean);
    const voice = pickBestVoice();
    if (voice) {
      utt.voice = voice;
      utt.lang = voice.lang;
    } else {
      utt.lang = "fil-PH";
    }
    utt.rate = rate;
    utt.pitch = 1.0;
    utt.onend = () => resolve({ source: "tts" });
    utt.onerror = () => resolve({ source: "tts-error" });
    window.speechSynthesis.speak(utt);
  });
}

/**
 * Normalize Kapampangan text for phonetic comparison following Kampampangan App Notes:
 * - Strip diacritics & punctuation
 * - Collapse allophones: e <-> i, o <-> u
 * - Collapse loanword equivalents: c -> k, f -> p, v -> b, j -> dy, z -> s
 * - Normalize double vowels/spaces
 */
export function normalizePhonetic(str) {
  const plain = (str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return plain
    .replace(/e/g, "i")
    .replace(/o/g, "u")
    .replace(/c/g, "k")
    .replace(/f/g, "p")
    .replace(/v/g, "b")
    .replace(/z/g, "s")
    .replace(/ph/g, "p")
    .replace(/th/g, "t");
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
    }
  }
  return dp[m][n];
}

/**
 * Evaluate spoken transcript(s) against target Kapampangan word/phrase.
 * Returns { score (0..100), bestTranscript, verdict, feedback }.
 */
export function scorePronunciation(targetKapampangan, alternatives) {
  const variants = targetKapampangan
    .split("/")
    .map((v) => v.trim())
    .filter(Boolean);

  let bestScore = 0;
  let bestTranscript = alternatives[0] || "";

  for (const spoken of alternatives) {
    const normSpoken = normalizePhonetic(spoken);
    const compactSpoken = normSpoken.replace(/\s+/g, "");
    for (const v of variants) {
      const normTarget = normalizePhonetic(v);
      const compactTarget = normTarget.replace(/\s+/g, "");
      if (!compactTarget) continue;

      const dist = levenshtein(compactTarget, compactSpoken);
      const maxLen = Math.max(compactTarget.length, compactSpoken.length);
      const sim = Math.max(0, Math.round((1 - dist / maxLen) * 100));

      // Also check substring match (if recognizer caught extra filler word)
      const bonus = compactSpoken.includes(compactTarget) ? 100 : sim;
      const finalScore = Math.max(sim, bonus);

      if (finalScore > bestScore) {
        bestScore = finalScore;
        bestTranscript = spoken;
      }
    }
  }

  let verdict = "Keep practicing";
  let feedback = "Listen slowly at 0.7× and focus on pure, steady vowels (a, e, i, o, u) without English glides.";
  if (bestScore >= 85) {
    verdict = "Excellent! (Manyaman!)";
    feedback = "Clear, crisp Kapampangan articulation. Your vowels and consonant rhythm matched cleanly.";
  } else if (bestScore >= 65) {
    verdict = "Close — almost there!";
    feedback = "Very recognizable! Check the capitalized stressed syllable and try once more with crisp, unaspirated stops.";
  } else if (bestScore >= 40) {
    verdict = "Good attempt";
    feedback = "Note: Browser speech recognition uses Filipino (fil-PH) and may mishear unique Kapampangan words — also use Record & Compare to verify your voice by ear.";
  }

  return { score: bestScore, bestTranscript, verdict, feedback };
}

/**
 * Dynamic coaching tips for a word based on Kampampangan App Notes.docx.
 */
export function getWordPronunciationTips(word) {
  const tips = [];
  const features = word.features || [];
  if (features.includes("initial_ng")) {
    tips.push("Starts with velar nasal 'ng' — pronounce like the 'ng' in 'singer' (never 'finger'), right at the start of the word.");
  } else if (features.includes("velar_ng")) {
    tips.push("Contains velar nasal 'ng' — smooth nasal sound as in 'singer', without a hard 'g' release.");
  }
  if (features.includes("glottal_stop")) {
    tips.push("Glottal stop (') — make a brief, crisp catch in the throat (like the pause in 'uh-oh').");
  }
  if (features.includes("diphthong")) {
    tips.push("Diphthong (ay/ai, aw/au, oy/oi, uy/ui) — blend both pure vowels smoothly in one syllable.");
  }
  if (features.includes("tapped_r")) {
    tips.push("Tapped 'r' — light single tap of the tongue behind the upper teeth (like Spanish 'pero').");
  }
  if (features.includes("unaspirated_stops")) {
    tips.push("Unaspirated stops (p, t, k) — say without a heavy puff of air (like 'spin', 'stop', 'skin').");
  }
  if (tips.length === 0) {
    tips.push("Keep all 5 vowels (a, e, i, o, u) pure and steady like Spanish/Italian — avoid English vowel glides.");
  }
  return tips;
}

export function isSpeechRecognitionSupported() {
  return Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
}

/**
 * Start a one-shot SpeechRecognition session.
 */
export function startSpeechRecognition({ lang = "fil-PH", onResult, onError, onEnd }) {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    if (onError) onError("Speech Recognition is not supported in this browser. Try Chrome or Edge.");
    return null;
  }
  const rec = new SR();
  rec.lang = lang;
  rec.interimResults = true;
  rec.maxAlternatives = 5;
  rec.continuous = false;

  let finalAlts = [];

  rec.onresult = (event) => {
    const last = event.results[event.results.length - 1];
    const alts = [];
    for (let i = 0; i < last.length; i++) {
      alts.push(last[i].transcript.trim());
    }
    if (last.isFinal) {
      finalAlts = alts;
    }
    if (onResult) {
      onResult({ isFinal: last.isFinal, alternatives: alts, interim: alts[0] || "" });
    }
  };

  rec.onerror = (e) => {
    if (onError) onError(e.error || "Microphone recognition error");
  };

  rec.onend = () => {
    if (onEnd) onEnd(finalAlts);
  };

  rec.start();
  return rec;
}
