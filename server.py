"""
Malaus! Kapampangan Learning Studio — Local Python Server
Zero external dependencies (Python 3.12 standard library only).
Serves the web app, 1,000-word vocabulary, pronunciation guide,
SQLite progress tracking, and native audio clip storage.
"""

import datetime
import json
import mimetypes
import os
import re
import sqlite3
import sys
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(BASE_DIR, "web")
DATA_DIR = os.path.join(BASE_DIR, "data")
AUDIO_DIR = os.path.join(BASE_DIR, "audio")
DB_PATH = os.path.join(BASE_DIR, "progress.db")

os.makedirs(WEB_DIR, exist_ok=True)
os.makedirs(AUDIO_DIR, exist_ok=True)

ALLOWED_AUDIO_EXTS = {".mp3", ".wav", ".webm", ".ogg", ".m4a"}


def init_db():
    conn = sqlite3.connect(DB_PATH)
    c = conn.cursor()
    c.execute("""
        CREATE TABLE IF NOT EXISTS word_progress (
            word_id TEXT PRIMARY KEY,
            status TEXT NOT NULL DEFAULT 'unseen',
            correct_count INTEGER NOT NULL DEFAULT 0,
            wrong_count INTEGER NOT NULL DEFAULT 0,
            pronunciation_best INTEGER NOT NULL DEFAULT 0,
            pronunciation_attempts INTEGER NOT NULL DEFAULT 0,
            last_reviewed TEXT
        )
    """)
    c.execute("""
        CREATE TABLE IF NOT EXISTS lesson_progress (
            lesson_id TEXT PRIMARY KEY,
            completed INTEGER NOT NULL DEFAULT 0,
            best_score INTEGER NOT NULL DEFAULT 0,
            completed_at TEXT
        )
    """)
    c.execute("""
        CREATE TABLE IF NOT EXISTS quiz_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            quiz_date TEXT NOT NULL,
            mode TEXT NOT NULL DEFAULT 'daily',
            score INTEGER NOT NULL,
            total INTEGER NOT NULL,
            completed_at TEXT NOT NULL
        )
    """)
    c.execute("""
        CREATE TABLE IF NOT EXISTS activity_days (
            day TEXT PRIMARY KEY
        )
    """)
    conn.commit()
    conn.close()


def record_activity_today(conn):
    today = datetime.date.today().isoformat()
    conn.execute("INSERT OR IGNORE INTO activity_days (day) VALUES (?)", (today,))


def compute_streak(conn) -> int:
    rows = conn.execute("SELECT day FROM activity_days ORDER BY day DESC").fetchall()
    days = {r[0] for r in rows}
    if not days:
        return 0
    today = datetime.date.today()
    streak = 0
    cursor = today
    if cursor.isoformat() not in days:
        cursor = today - datetime.timedelta(days=1)
    while cursor.isoformat() in days:
        streak += 1
        cursor -= datetime.timedelta(days=1)
    return streak


def scan_native_audio() -> dict:
    """
    Scan audio/ folder for files matching <word_id>.<ext> or <num>_<slug>.<ext>.
    Returns { word_id: "/audio/<filename>" }.
    """
    mapping = {}
    if not os.path.isdir(AUDIO_DIR):
        return mapping
    for fname in sorted(os.listdir(AUDIO_DIR)):
        ext = os.path.splitext(fname)[1].lower()
        if ext not in ALLOWED_AUDIO_EXTS:
            continue
        stem = os.path.splitext(fname)[0]
        # Match w0001 or 0001_slug
        m_w = re.match(r"^(w\d{4})", stem)
        m_n = re.match(r"^(\d{4})_", stem)
        if m_w:
            wid = m_w.group(1)
            mapping[wid] = f"/audio/{fname}"
        elif m_n:
            wid = f"w{m_n.group(1)}"
            mapping[wid] = f"/audio/{fname}"
    return mapping


def get_progress_snapshot() -> dict:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row

    words = {
        r["word_id"]: dict(r)
        for r in conn.execute("SELECT * FROM word_progress").fetchall()
    }
    lessons = {
        r["lesson_id"]: dict(r)
        for r in conn.execute("SELECT * FROM lesson_progress").fetchall()
    }
    quizzes = [
        dict(r)
        for r in conn.execute(
            "SELECT * FROM quiz_history ORDER BY completed_at DESC LIMIT 60"
        ).fetchall()
    ]
    streak = compute_streak(conn)
    active_days = [
        r["day"]
        for r in conn.execute(
            "SELECT day FROM activity_days ORDER BY day DESC LIMIT 30"
        ).fetchall()
    ]
    conn.close()

    return {
        "words": words,
        "lessons": lessons,
        "quizzes": quizzes,
        "streak": streak,
        "active_days": active_days,
        "today": datetime.date.today().isoformat(),
    }


def load_json_file(path: str):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


class KapampanganHandler(SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        # Clean concise server log
        sys.stdout.write(f"[server] {self.address_string()} - {format % args}\n")
        sys.stdout.flush()

    def _send_json(self, payload, status=HTTPStatus.OK):
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def _read_json_body(self):
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0:
            return {}
        body = self.rfile.read(length)
        return json.loads(body.decode("utf-8"))

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/bootstrap":
            vocab = load_json_file(os.path.join(DATA_DIR, "vocabulary.json"))
            guide = load_json_file(os.path.join(DATA_DIR, "pronunciation_guide.json"))
            progress = get_progress_snapshot()
            native_audio = scan_native_audio()
            return self._send_json({
                "vocabulary": vocab,
                "pronunciation_guide": guide,
                "progress": progress,
                "native_audio": native_audio,
            })

        if path == "/api/progress":
            return self._send_json({
                "progress": get_progress_snapshot(),
                "native_audio": scan_native_audio(),
            })

        if path == "/api/health":
            return self._send_json({"status": "ok"})

        if path.startswith("/audio/"):
            rel = os.path.basename(path[len("/audio/"):])
            fpath = os.path.join(AUDIO_DIR, rel)
            if os.path.isfile(fpath):
                return self._serve_file(fpath)
            return self.send_error(HTTPStatus.NOT_FOUND, "Audio clip not found")

        # Serve frontend static files from web/
        if path == "/" or path == "":
            fpath = os.path.join(WEB_DIR, "index.html")
        else:
            safe_rel = os.path.normpath(path.lstrip("/"))
            if safe_rel.startswith(".."):
                return self.send_error(HTTPStatus.FORBIDDEN)
            fpath = os.path.join(WEB_DIR, safe_rel)
            if not os.path.isfile(fpath):
                fpath = os.path.join(WEB_DIR, "index.html")

        return self._serve_file(fpath)

    def _serve_file(self, fpath: str):
        ctype, _ = mimetypes.guess_type(fpath)
        if not ctype:
            if fpath.endswith(".webm"):
                ctype = "audio/webm"
            elif fpath.endswith(".js"):
                ctype = "application/javascript; charset=utf-8"
            elif fpath.endswith(".css"):
                ctype = "text/css; charset=utf-8"
            else:
                ctype = "application/octet-stream"
        try:
            with open(fpath, "rb") as f:
                data = f.read()
        except OSError:
            return self.send_error(HTTPStatus.NOT_FOUND)
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/progress/word":
            try:
                body = self._read_json_body()
            except Exception:
                return self._send_json({"error": "Invalid JSON"}, HTTPStatus.BAD_REQUEST)

            word_id = body.get("word_id")
            if not word_id:
                return self._send_json({"error": "word_id required"}, HTTPStatus.BAD_REQUEST)

            now = datetime.datetime.now().isoformat(timespec="seconds")
            conn = sqlite3.connect(DB_PATH)
            conn.row_factory = sqlite3.Row
            cur = conn.execute("SELECT * FROM word_progress WHERE word_id = ?", (word_id,)).fetchone()
            status = cur["status"] if cur else "unseen"
            correct = cur["correct_count"] if cur else 0
            wrong = cur["wrong_count"] if cur else 0
            p_best = cur["pronunciation_best"] if cur else 0
            p_att = cur["pronunciation_attempts"] if cur else 0

            if "status" in body and body["status"] in ("unseen", "learning", "mastered"):
                status = body["status"]
            if body.get("correct_delta"):
                correct += int(body["correct_delta"])
                if status == "unseen":
                    status = "learning"
                if correct >= 3 and status != "mastered":
                    status = "mastered"
            if body.get("wrong_delta"):
                wrong += int(body["wrong_delta"])
                if status == "unseen":
                    status = "learning"
            if "pronunciation_score" in body:
                score = max(0, min(100, int(body["pronunciation_score"])))
                p_best = max(p_best, score)
                p_att += 1
                if status == "unseen":
                    status = "learning"

            conn.execute("""
                INSERT INTO word_progress (word_id, status, correct_count, wrong_count, pronunciation_best, pronunciation_attempts, last_reviewed)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(word_id) DO UPDATE SET
                    status=excluded.status,
                    correct_count=excluded.correct_count,
                    wrong_count=excluded.wrong_count,
                    pronunciation_best=excluded.pronunciation_best,
                    pronunciation_attempts=excluded.pronunciation_attempts,
                    last_reviewed=excluded.last_reviewed
            """, (word_id, status, correct, wrong, p_best, p_att, now))
            record_activity_today(conn)
            conn.commit()
            conn.close()
            return self._send_json({"ok": True, "progress": get_progress_snapshot()})

        if path == "/api/progress/lesson":
            try:
                body = self._read_json_body()
            except Exception:
                return self._send_json({"error": "Invalid JSON"}, HTTPStatus.BAD_REQUEST)
            lesson_id = body.get("lesson_id")
            score = int(body.get("score", 100))
            if not lesson_id:
                return self._send_json({"error": "lesson_id required"}, HTTPStatus.BAD_REQUEST)

            now = datetime.datetime.now().isoformat(timespec="seconds")
            conn = sqlite3.connect(DB_PATH)
            cur = conn.execute("SELECT best_score FROM lesson_progress WHERE lesson_id = ?", (lesson_id,)).fetchone()
            best = max(cur[0], score) if cur else score
            conn.execute("""
                INSERT INTO lesson_progress (lesson_id, completed, best_score, completed_at)
                VALUES (?, 1, ?, ?)
                ON CONFLICT(lesson_id) DO UPDATE SET
                    completed=1,
                    best_score=excluded.best_score,
                    completed_at=excluded.completed_at
            """, (lesson_id, best, now))
            record_activity_today(conn)
            conn.commit()
            conn.close()
            return self._send_json({"ok": True, "progress": get_progress_snapshot()})

        if path == "/api/progress/quiz":
            try:
                body = self._read_json_body()
            except Exception:
                return self._send_json({"error": "Invalid JSON"}, HTTPStatus.BAD_REQUEST)
            quiz_date = body.get("quiz_date") or datetime.date.today().isoformat()
            mode = body.get("mode") or "daily"
            score = int(body.get("score", 0))
            total = int(body.get("total", 10))
            now = datetime.datetime.now().isoformat(timespec="seconds")

            conn = sqlite3.connect(DB_PATH)
            conn.execute("""
                INSERT INTO quiz_history (quiz_date, mode, score, total, completed_at)
                VALUES (?, ?, ?, ?, ?)
            """, (quiz_date, mode, score, total, now))
            record_activity_today(conn)
            conn.commit()
            conn.close()
            return self._send_json({"ok": True, "progress": get_progress_snapshot()})

        if path.startswith("/api/audio/"):
            word_id = os.path.basename(path[len("/api/audio/"):])
            if not re.match(r"^w\d{4}$", word_id):
                return self._send_json({"error": "Invalid word_id"}, HTTPStatus.BAD_REQUEST)
            ctype = (self.headers.get("Content-Type") or "").lower()
            ext = ".webm"
            if "mpeg" in ctype or "mp3" in ctype:
                ext = ".mp3"
            elif "wav" in ctype:
                ext = ".wav"
            elif "ogg" in ctype:
                ext = ".ogg"
            elif "mp4" in ctype or "m4a" in ctype:
                ext = ".m4a"
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > 10 * 1024 * 1024:
                return self._send_json({"error": "Invalid audio size"}, HTTPStatus.BAD_REQUEST)
            raw = self.rfile.read(length)
            # Remove any old clip for this word_id
            for old_ext in ALLOWED_AUDIO_EXTS:
                old_p = os.path.join(AUDIO_DIR, f"{word_id}{old_ext}")
                if os.path.isfile(old_p):
                    os.remove(old_p)
            out_path = os.path.join(AUDIO_DIR, f"{word_id}{ext}")
            with open(out_path, "wb") as f:
                f.write(raw)
            return self._send_json({
                "ok": True,
                "url": f"/audio/{word_id}{ext}",
                "native_audio": scan_native_audio(),
            })

        return self._send_json({"error": "Not found"}, HTTPStatus.NOT_FOUND)

    def do_DELETE(self):
        parsed = urlparse(self.path)
        path = parsed.path
        if path.startswith("/api/audio/"):
            word_id = os.path.basename(path[len("/api/audio/"):])
            if not re.match(r"^w\d{4}$", word_id):
                return self._send_json({"error": "Invalid word_id"}, HTTPStatus.BAD_REQUEST)
            for ext in ALLOWED_AUDIO_EXTS:
                p = os.path.join(AUDIO_DIR, f"{word_id}{ext}")
                if os.path.isfile(p):
                    os.remove(p)
            return self._send_json({"ok": True, "native_audio": scan_native_audio()})
        return self._send_json({"error": "Not found"}, HTTPStatus.NOT_FOUND)


def main():
    init_db()
    port = int(os.environ.get("PORT", "8765"))
    host = os.environ.get("HOST", "127.0.0.1")
    server = ThreadingHTTPServer((host, port), KapampanganHandler)
    print(f"Malaus! Kapampangan Learning Studio running at http://{host}:{port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down server.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
