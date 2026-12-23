"""
Build structured JSON datasets for the Kapampangan Learning App from the
10 CSV batches and Kampampangan App Notes.docx pronunciation rules.
"""

import csv
import glob
import json
import os
import re
import unicodedata

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
SOURCE_DIR = os.path.join(BASE_DIR, "source_data")
DATA_DIR = os.path.join(BASE_DIR, "data")
os.makedirs(DATA_DIR, exist_ok=True)

UNIT_META = {
    "01": {
        "id": "unit-01",
        "number": 1,
        "title": "Core Essentials",
        "subtitle": "Pronouns, greetings, questions, connectors & everyday verbs",
        "icon": "sunrise",
        "accent": "#C85A17",
    },
    "02": {
        "id": "unit-02",
        "number": 2,
        "title": "Food, Dining & Kitchen",
        "subtitle": "Pampanga's culinary staples, flavors, tableware & cooking verbs",
        "icon": "utensils",
        "accent": "#B45309",
    },
    "03": {
        "id": "unit-03",
        "number": 3,
        "title": "Family, People & Home",
        "subtitle": "Relatives, sibling hierarchy, rooms, town life & chores",
        "icon": "home",
        "accent": "#9A3412",
    },
    "04": {
        "id": "unit-04",
        "number": 4,
        "title": "Numbers, Time & Weather",
        "subtitle": "Counting, days, months, frequencies & tropical weather",
        "icon": "clock",
        "accent": "#1D4ED8",
    },
    "05": {
        "id": "unit-05",
        "number": 5,
        "title": "Body, Health & Feelings",
        "subtitle": "Anatomy, symptoms, care, emotions & character traits",
        "icon": "heart",
        "accent": "#BE123C",
    },
    "06": {
        "id": "unit-06",
        "number": 6,
        "title": "Colors & Descriptions",
        "subtitle": "Hues, sizes, textures, quantities & everyday adjectives",
        "icon": "palette",
        "accent": "#7E22CE",
    },
    "07": {
        "id": "unit-07",
        "number": 7,
        "title": "Travel, Directions & Places",
        "subtitle": "Spatial terms, landmarks, local rides & movement verbs",
        "icon": "compass",
        "accent": "#0F766E",
    },
    "08": {
        "id": "unit-08",
        "number": 8,
        "title": "Work, School, Tech & Money",
        "subtitle": "Workplace, study, devices, currency & market bargaining",
        "icon": "briefcase",
        "accent": "#334155",
    },
    "09": {
        "id": "unit-09",
        "number": 9,
        "title": "Animals, Nature & Materials",
        "subtitle": "Local fauna, plants, landforms & practical materials",
        "icon": "leaf",
        "accent": "#2D6A4F",
    },
    "10": {
        "id": "unit-10",
        "number": 10,
        "title": "Action Verbs & Culture",
        "subtitle": "Expressive verbs, life concepts & iconic Kapampangan idioms",
        "icon": "sparkles",
        "accent": "#B45309",
    },
}

# Exact phonetic overrides directly from Kampampangan App Notes.docx
EXACT_PHONETICS = {
    "bale": "BAH-leh",
    "mekeni": "meh-KEH-nee",
    "mekeni!": "meh-KEH-nee",
    "ima": "EE-mah",
    "parol": "pah-ROHL",
    "uran": "oo-RAHN",
    "babai": "bah-BAH-ee",
    "tau": "TAH-oo",
    "baboy": "BAH-boy",
    "apuy": "ah-POOY",
    "ngeni": "ngeh-NEE",
    "ngipin": "NGEE-peen",
    "abak": "ah-BAHK",
    "maragul": "mah-rah-GOOL",
    "manyaman": "mah-NYA-mahn",
    "maniaman": "mah-NYA-mahn",
    "maniaman!": "mah-NYA-mahn",
    "luid ka!": "loo-EED kah",
    "luid ka": "loo-EED kah",
    "nokarin": "noh-KAH-reen",
    "nokarin?": "noh-KAH-reen",
    "kapilan": "kah-PEE-lahn",
    "kapilan?": "kah-PEE-lahn",
    "makananu": "mah-kah-NAH-noo",
    "makananu?": "mah-kah-NAH-noo",
    "e ku balu": "eh koo BAH-loo",
    "dakal a salamat": "dah-KAHL ah sah-LAH-maht",
    "malaus kayu": "mah-LAH-oos kah-YOO",
    "malaus kayu!": "mah-LAH-oos kah-YOO",
    "kabalen": "kah-BAH-lehn",
    "aku": "ah-KOO",
    "ika": "ee-KAH",
    "iya": "ee-YAH",
    "wa": "wah'",
    "ali": "ah-LEE'",
    "bie": "bee-EH'",
    "bahâ": "bah-HAH'",
    "salamat": "sah-LAH-maht",
    "komusta ka?": "koh-MOOS-tah kah",
    "mayap a abak": "MAH-yahp ah ah-BAHK",
    "mayap a ugtu": "MAH-yahp ah OOG-too",
    "mayap a gatpanapun": "MAH-yahp ah gaht-pah-NAH-poon",
    "mayap a bengi": "MAH-yahp ah BEH-ngee",
}

VOWELS = set("aeiouáéíóúâêîôûàèìòù")


def strip_diacritics(s: str) -> str:
    return "".join(
        c for c in unicodedata.normalize("NFD", s) if unicodedata.category(c) != "Mn"
    )


def syllabify_token(word: str) -> tuple[list[str], int, bool]:
    """
    Split a single Kapampangan word into syllables and determine the stressed
    syllable index (0-based) and whether it ends in a marked glottal stop.
    """
    raw = word.strip()
    lower = raw.lower()
    has_glottal_end = any(ch in lower for ch in ("â", "ê", "î", "ô", "û")) and lower[-1] in "âêîôû"

    # Protect digraph 'ng' as a single consonant marker
    marked = lower.replace("ng", "Ŋ")

    # Identify vowel nuclei positions
    chars = list(marked)
    vowel_indices = [i for i, ch in enumerate(chars) if ch in VOWELS]
    if not vowel_indices:
        return [raw], 0, has_glottal_end

    # Group diphthongs: vowel followed by y/w at end or before consonant
    # Simple CV/CVC Kapampangan syllabifier
    syllables = []
    start = 0
    for idx_pos, v_idx in enumerate(vowel_indices):
        if idx_pos == len(vowel_indices) - 1:
            syllables.append("".join(chars[start:]))
        else:
            next_v = vowel_indices[idx_pos + 1]
            between = next_v - v_idx - 1
            if between == 0:
                # Two adjacent vowels: split between them (e.g., ba-ba-i, ta-u)
                split_at = v_idx + 1
            elif between == 1:
                # Single consonant goes with the next syllable (V-CV)
                split_at = v_idx + 1
            else:
                # Consonant cluster: split after first consonant (VC-CV)
                split_at = v_idx + 2
            syllables.append("".join(chars[start:split_at]))
            start = split_at

    # Restore 'ng'
    syllables = [s.replace("Ŋ", "ng") for s in syllables if s]

    # Determine stress:
    # 1. Explicit acute/circumflex accent on a syllable
    stress_idx = None
    for i, syl in enumerate(syllables):
        if any(ch in syl for ch in "áéíóúâêîôû"):
            stress_idx = i
            break
    # 2. Default penultimate stress for >= 2 syllables
    if stress_idx is None:
        stress_idx = max(0, len(syllables) - 2)

    return syllables, stress_idx, has_glottal_end


def respell_syllable(syl: str) -> str:
    """Convert Kapampangan syllable spelling into intuitive English-reader phonetic spelling."""
    s = strip_diacritics(syl.lower())
    # Handle diphthongs first
    s = re.sub(r"ay$", "eye", s)
    s = re.sub(r"aw$", "ow", s)
    s = re.sub(r"oy$", "oy", s)
    s = re.sub(r"uy$", "ooy", s)
    # Pure vowels
    out = []
    i = 0
    while i < len(s):
        # Preserve already-respelled diphthongs
        if s[i:] in ("eye", "ow", "oy", "ooy") and i > 0:
            out.append(s[i:])
            break
        ch = s[i]
        if ch == "a":
            out.append("ah")
        elif ch == "e":
            out.append("eh")
        elif ch == "i":
            out.append("ee")
        elif ch == "o":
            out.append("oh")
        elif ch == "u":
            out.append("oo")
        else:
            out.append(ch)
        i += 1
    res = "".join(out)
    # Clean up awkward doubles
    res = res.replace("ooy", "ooy").replace("eeh", "eh")
    return res


def generate_phonetic_guide(kapampangan: str) -> str:
    """Generate a learner-friendly phonetic breakdown (CAPS = stressed syllable)."""
    primary = kapampangan.split("/")[0].strip()
    key = primary.lower().strip()
    if key in EXACT_PHONETICS:
        return EXACT_PHONETICS[key]

    # Split on spaces, preserving punctuation loosely
    tokens = re.findall(r"[A-Za-zÀ-ÿ'-]+", primary)
    if not tokens:
        return primary

    rendered_words = []
    for tok in tokens:
        tkey = tok.lower()
        if tkey in EXACT_PHONETICS:
            rendered_words.append(EXACT_PHONETICS[tkey])
            continue
        # Handle hyphenated words (e.g., mag-ingat, aldo-aldo)
        sub_parts = tok.split("-")
        rendered_subs = []
        for part in sub_parts:
            if not part:
                continue
            syls, stress_idx, glottal = syllabify_token(part)
            parts_out = []
            for idx, syl in enumerate(syls):
                resp = respell_syllable(syl)
                if len(syls) > 1 and idx == stress_idx:
                    resp = resp.upper()
                parts_out.append(resp)
            joined = "-".join(parts_out)
            if glottal:
                joined += "'"
            rendered_subs.append(joined)
        rendered_words.append(" ".join(rendered_subs))

    return " ".join(rendered_words)


def detect_sound_features(kapampangan: str) -> list[str]:
    """Tag notable Kapampangan pronunciation features from Kampampangan App Notes.docx."""
    primary = kapampangan.split("/")[0].strip().lower()
    plain = strip_diacritics(primary)
    features = []

    # Initial velar nasal 'ng'
    words = re.findall(r"[a-z'-]+", plain)
    if any(w.startswith("ng") for w in words):
        features.append("initial_ng")
    elif "ng" in plain:
        features.append("velar_ng")

    # Diphthongs
    if re.search(r"(ay|ai|aw|au|oy|oi|uy|ui)", plain):
        features.append("diphthong")

    # Glottal stop / circumflex / hyphenated glottal
    if any(ch in primary for ch in ("â", "ê", "î", "ô", "û", "'")) or re.search(r"-[aeiou]", plain):
        features.append("glottal_stop")

    # Tapped/trilled r
    if "r" in plain:
        features.append("tapped_r")

    # Unaspirated stops
    if any(ch in plain for ch in ("p", "t", "k")):
        features.append("unaspirated_stops")

    return features


def slugify(text: str) -> str:
    plain = strip_diacritics(text.lower().split("/")[0].strip())
    slug = re.sub(r"[^a-z0-9]+", "_", plain).strip("_")
    return slug[:40] or "word"


def parse_example_and_root(example_or_root: str) -> tuple[str, str, str]:
    """Extract (root, example_kapampangan, example_english) from Example_or_Root."""
    text = (example_or_root or "").strip()
    root = ""
    if text.startswith("Root:"):
        m = re.match(r"Root:\s*([^.]+)\.\s*(.*)", text)
        if m:
            root = m.group(1).strip()
            text = m.group(2).strip()

    # Split "Kapampangan sentence. (English translation.)"
    ex_kap = text
    ex_eng = ""
    m2 = re.match(r"^(.*?)\s*\(([^()]+)\)\s*$", text)
    if m2:
        ex_kap = m2.group(1).strip()
        ex_eng = m2.group(2).strip()

    return root, ex_kap, ex_eng


def build_pronunciation_guide() -> dict:
    """Structured content directly from Kampampangan App Notes.docx."""
    return {
        "title": "Kapampangan Phonetic Pronunciation Guide",
        "intro": (
            "Modern Kapampangan orthography is largely phonetic. Once you master the "
            "5 pure vowels, diphthongs, consonant rules, and stress patterns below, "
            "you can accurately pronounce almost any word in the 1,000-word curriculum."
        ),
        "vowels": [
            {"letter": "a", "sound": "a in father", "ipa": "/a/", "example": "bale", "meaning": "house", "breakdown": "BAH-leh"},
            {"letter": "e", "sound": "e in bed", "ipa": "/ɛ/ ~ /e/", "example": "mekeni", "meaning": "come here", "breakdown": "meh-KEH-nee"},
            {"letter": "i", "sound": "ee in seed", "ipa": "/i/", "example": "ima", "meaning": "mother", "breakdown": "EE-mah"},
            {"letter": "o", "sound": "o in for (rounded, no 'w' glide)", "ipa": "/o/", "example": "parol", "meaning": "lantern", "breakdown": "pah-ROHL"},
            {"letter": "u", "sound": "oo in food", "ipa": "/u/", "example": "uran", "meaning": "rain", "breakdown": "oo-RAHN"},
        ],
        "vowel_tip": (
            "In many native Kapampangan words, e and i or o and u are closely related (allophones). "
            "For example, bale is occasionally heard closer to baley, and parol is sometimes spelled parul."
        ),
        "diphthongs": [
            {"diphthong": "ay / ai", "sound": "eye in eye", "example": "babai", "meaning": "woman", "breakdown": "bah-BAH-ee"},
            {"diphthong": "aw / au", "sound": "ow in cow", "example": "tau", "meaning": "person", "breakdown": "TAH-oo"},
            {"diphthong": "oy / oi", "sound": "oy in boy", "example": "baboy", "meaning": "pig", "breakdown": "BAH-boy"},
            {"diphthong": "uy / ui", "sound": "oo-ee blended quickly", "example": "apuy", "meaning": "fire", "breakdown": "ah-POOY"},
        ],
        "consonant_rules": [
            {
                "id": "unaspirated_stops",
                "title": "Unaspirated Stops (p, t, k)",
                "rule": "Say p, t, and k without a heavy puff of air — like the p in 'spin' (not 'pin'), t in 'stop' (not 'top'), and k in 'skin' (not 'kin').",
                "examples": [{"word": "parol", "breakdown": "pah-ROHL"}, {"word": "tau", "breakdown": "TAH-oo"}, {"word": "kapilan", "breakdown": "kah-PEE-lahn"}],
            },
            {
                "id": "initial_ng",
                "title": "The Velar Nasal (ng)",
                "rule": "Pronounced like the 'ng' in 'singer' (never like 'finger'). In Kapampangan, 'ng' frequently appears at the beginning of words.",
                "examples": [{"word": "ngeni", "breakdown": "ngeh-NEE (now)"}, {"word": "ngipin", "breakdown": "NGEE-peen (tooth)"}],
            },
            {
                "id": "tapped_r",
                "title": "The Trilled or Tapped r",
                "rule": "A light tap of the tongue against the ridge behind the upper teeth — like the Spanish single r in 'pero', or the fast 'tt' in American English 'butter'.",
                "examples": [{"word": "uran", "breakdown": "oo-RAHN (rain)"}, {"word": "maragul", "breakdown": "mah-rah-GOOL (big)"}],
            },
            {
                "id": "glottal_stop",
                "title": "The Glottal Stop (')",
                "rule": "A brief catch in the throat, like the pause in the middle of 'uh-oh'. Often occurs at the end of vowel-final words or between two vowels.",
                "examples": [{"word": "wa", "breakdown": "wah' (yes)"}, {"word": "ali", "breakdown": "ah-LEE' (no)"}, {"word": "bahâ", "breakdown": "bah-HAH' (flood)"}],
            },
            {
                "id": "loanwords",
                "title": "Loanword Consonants (c, f, j, q, v, x, z)",
                "rule": "Used mainly in proper nouns and Spanish/English loanwords. In standard modern Kapampangan spelling, they are usually adapted (c → k/s, f → p, v → b, j → dy).",
                "examples": [{"word": "dyip", "breakdown": "jeep"}, {"word": "opisina", "breakdown": "oh-pee-SEE-nah (office)"}],
            },
        ],
        "stress_rules": [
            {
                "title": "Penultimate Stress (Most Common)",
                "description": "Stress falls on the second-to-last syllable (louder and slightly longer).",
                "examples": [
                    {"word": "bale", "meaning": "house", "breakdown": "BAH-leh"},
                    {"word": "manyaman", "meaning": "delicious", "breakdown": "mah-NYA-mahn"},
                ],
            },
            {
                "title": "Ultimate Stress (Final Syllable)",
                "description": "Stress falls on the final syllable. Common in two-syllable nouns and verbs.",
                "examples": [
                    {"word": "uran", "meaning": "rain", "breakdown": "oo-RAHN"},
                    {"word": "abak", "meaning": "morning", "breakdown": "ah-BAHK"},
                    {"word": "maragul", "meaning": "big", "breakdown": "mah-rah-GOOL"},
                ],
            },
            {
                "title": "Glottal Final Stress",
                "description": "Words ending with a crisp glottal cut (often written with a circumflex ^ like bahâ) stop abruptly on the final vowel.",
                "examples": [
                    {"word": "bahâ", "meaning": "flood", "breakdown": "bah-HAH'"},
                    {"word": "bie", "meaning": "life", "breakdown": "bee-EH'"},
                ],
            },
        ],
        "regional_accents": [
            {
                "region": "Wawa (Guagua, Lubao, Sasmuan)",
                "description": "Softer, sing-song melody with more open vowel transitions.",
            },
            {
                "region": "Bacolor (Classical Standard)",
                "description": "Crisp articulation, traditionally favored in literature and formal speeches.",
            },
            {
                "region": "Angeles / San Fernando",
                "description": "Faster urban cadence with more English and Tagalog code-switching.",
            },
        ],
        "starter_breakdowns": [
            {"kapampangan": "Mekeni", "english": "Come here", "breakdown": "meh-KEH-nee"},
            {"kapampangan": "Manyaman", "english": "Delicious", "breakdown": "mah-NYA-mahn"},
            {"kapampangan": "Luid ka!", "english": "Long live! / Cheers!", "breakdown": "loo-EED kah"},
            {"kapampangan": "Nokarin?", "english": "Where?", "breakdown": "noh-KAH-reen"},
            {"kapampangan": "Kapilan?", "english": "When?", "breakdown": "kah-PEE-lahn"},
            {"kapampangan": "Makananu?", "english": "How?", "breakdown": "mah-kah-NAH-noo"},
            {"kapampangan": "E ku balu", "english": "I don't know", "breakdown": "eh koo BAH-loo"},
            {"kapampangan": "Dakal a salamat", "english": "Thank you very much", "breakdown": "dah-KAHL ah sah-LAH-maht"},
            {"kapampangan": "Malaus kayu", "english": "Welcome (plural/polite)", "breakdown": "mah-LAH-oos kah-YOO"},
            {"kapampangan": "Kabalen", "english": "Townmate / fellow Kapampangan", "breakdown": "kah-BAH-lehn"},
        ],
    }


def main():
    csv_files = sorted(glob.glob(os.path.join(SOURCE_DIR, "kapampangan_batch_*.csv")))
    if not csv_files:
        raise FileNotFoundError(f"No CSV files found in {SOURCE_DIR}")

    words = []
    units = []
    word_num = 0

    for csv_path in csv_files:
        fname = os.path.basename(csv_path)
        m = re.search(r"batch_(\d+)_", fname)
        batch_code = m.group(1) if m else "00"
        umeta = UNIT_META.get(batch_code, {
            "id": f"unit-{batch_code}",
            "number": int(batch_code),
            "title": f"Unit {batch_code}",
            "subtitle": fname,
            "icon": "book",
            "accent": "#C85A17",
        })

        lessons_map = {}
        lesson_order = []

        with open(csv_path, encoding="utf-8-sig", newline="") as f:
            reader = csv.DictReader(f)
            for row in reader:
                word_num += 1
                cat = (row.get("Category") or "General").strip()
                kap = (row.get("Kapampangan") or "").replace("\xad", "").strip()
                eng = (row.get("English") or "").strip()
                pos = (row.get("Part_of_Speech") or "").strip()
                ex_raw = (row.get("Example_or_Root") or "").replace("\xad", "").strip()

                root, ex_kap, ex_eng = parse_example_and_root(ex_raw)
                phonetic = generate_phonetic_guide(kap)
                features = detect_sound_features(kap)
                wid = f"w{word_num:04d}"
                slug = slugify(kap)

                if cat not in lessons_map:
                    lesson_id = f"{umeta['id']}-l{len(lesson_order)+1:02d}"
                    lessons_map[cat] = {
                        "id": lesson_id,
                        "unit_id": umeta["id"],
                        "title": cat,
                        "word_ids": [],
                    }
                    lesson_order.append(cat)

                lesson_id = lessons_map[cat]["id"]
                lessons_map[cat]["word_ids"].append(wid)

                words.append({
                    "id": wid,
                    "num": word_num,
                    "unit_id": umeta["id"],
                    "unit_number": umeta["number"],
                    "lesson_id": lesson_id,
                    "category": cat,
                    "kapampangan": kap,
                    "english": eng,
                    "part_of_speech": pos,
                    "root": root,
                    "example_kap": ex_kap,
                    "example_eng": ex_eng,
                    "example_raw": ex_raw,
                    "phonetic": phonetic,
                    "features": features,
                    "audio_slug": f"{word_num:04d}_{slug}",
                })

        units.append({
            **umeta,
            "lessons": [lessons_map[c] for c in lesson_order],
            "word_count": sum(len(lessons_map[c]["word_ids"]) for c in lesson_order),
        })

    vocab_payload = {
        "total_words": len(words),
        "units": units,
        "words": words,
    }

    with open(os.path.join(DATA_DIR, "vocabulary.json"), "w", encoding="utf-8") as f:
        json.dump(vocab_payload, f, ensure_ascii=False, indent=2)

    guide = build_pronunciation_guide()
    with open(os.path.join(DATA_DIR, "pronunciation_guide.json"), "w", encoding="utf-8") as f:
        json.dump(guide, f, ensure_ascii=False, indent=2)

    # Also write a merged master CSV with Pronunciation_Guide & Audio_File columns
    master_csv = os.path.join(DATA_DIR, "master_kapampangan_1000.csv")
    with open(master_csv, "w", encoding="utf-8", newline="") as f:
        writer = csv.writer(f)
        writer.writerow([
            "Word_ID", "Unit", "Category", "Kapampangan", "English",
            "Part_of_Speech", "Pronunciation_Guide", "Example_or_Root", "Audio_File"
        ])
        for w in words:
            writer.writerow([
                w["id"], w["unit_number"], w["category"], w["kapampangan"],
                w["english"], w["part_of_speech"], w["phonetic"],
                w["example_raw"], f"audio/{w['audio_slug']}.mp3"
            ])

    print(f"Built vocabulary.json: {len(words)} words across {len(units)} units and {sum(len(u['lessons']) for u in units)} lessons.")
    print(f"Built pronunciation_guide.json and master_kapampangan_1000.csv.")


if __name__ == "__main__":
    main()
