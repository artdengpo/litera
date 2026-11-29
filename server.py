import ipaddress
import json
import os
import re
import time
from collections import defaultdict, deque
from threading import BoundedSemaphore, Lock
from urllib.error import HTTPError, URLError
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote, urlsplit
from urllib.request import Request, urlopen

from llm import create_provider
from pdf_export import make_book_pdf


ROOT = Path(__file__).resolve().parent
STATIC_FILES = {
    "index.html",
    "app.js",
    "styles.css",
    "favicon.ico",
    "yandex_02b232350385134c.html",
    "assets/visuals/hero-library.jpg",
    "assets/visuals/litera-mark.svg",
    "assets/visuals/litera-mark.png",
    "assets/visuals/genre-romance.jpg",
    "assets/visuals/genre-fantasy.jpg",
    "assets/visuals/genre-horror.jpg",
    "assets/visuals/genre-detective.jpg",
    "assets/visuals/genre-adventure.jpg",
    "assets/visuals/genre-drama.jpg",
}
RATE_LIMITS = {"generate": (20, 3600), "pdf": (10, 3600)}
request_history = defaultdict(lambda: deque())
request_history_lock = Lock()
next_rate_limit_cleanup = 0.0
work_semaphore = BoundedSemaphore(4)


def client_ip(handler):
    if os.getenv("TRUST_PROXY", "").strip().lower() in {"1", "true", "yes"}:
        forwarded = handler.headers.get("X-Forwarded-For", "")
        for candidate in reversed(forwarded.split(",")):
            try:
                return str(ipaddress.ip_address(candidate.strip()))
            except ValueError:
                continue
    return handler.client_address[0]


def is_rate_limited(handler, route):
    global next_rate_limit_cleanup
    limit, window = RATE_LIMITS[route]
    now = time.monotonic()
    key = (client_ip(handler), route)
    with request_history_lock:
        history = request_history[key]
        while history and now - history[0] >= window:
            history.popleft()
        if len(history) >= limit:
            limited = True
        else:
            history.append(now)
            limited = False

        if now >= next_rate_limit_cleanup:
            expired = [
                ip_route for ip_route, requests in request_history.items()
                if not requests or now - requests[-1] >= RATE_LIMITS[ip_route[1]][1]
            ]
            for ip_route in expired:
                del request_history[ip_route]
            next_rate_limit_cleanup = now + 300
        return limited


def load_local_env():
    env_file = ROOT / ".env"
    if not env_file.exists():
        return
    for line in env_file.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip("\"'"))


def prompt_for(payload):
    kind = payload.get("kind")
    book = payload.get("book") or {}
    title = str(book.get("title", "Новая книга"))[:100]
    idea = str(book.get("idea", ""))[:5000]
    details_parts = [
        ("General notes", str(book.get("details", ""))[:3000]),
        ("Character cards", str(book.get("characters", ""))[:4000]),
        ("World notes", str(book.get("worldNotes", ""))[:3000]),
    ]
    details = "\n".join(f"{label}: {value}" for label, value in details_parts if value.strip())
    genre = str(book.get("genre", ""))[:80]
    format_name = str(book.get("format", "novel")).lower()
    if format_name not in {"novel", "short_story"}:
        raise ValueError("Неизвестный формат проекта.")
    language = "English" if book.get("language") == "en" else "Russian"
    count = max(2, min(int(book.get("chapterCount", 6)), 16))

    if kind == "outline":
        format_guidance = {
            "novel": "Structure a novel arc with escalating stakes, character change, and a satisfying ending.",
            "short_story": "This is a compact short story: use a focused cast, one central conflict, a meaningful turn, and a concise satisfying ending. Do not inflate the premise into a novel.",
        }[format_name]
        return (
            "You are a careful book-development editor. Create an original, coherent chapter outline. "
            "Use the user's broad genre and premise, not the style of any named living author. "
            f"Write all values in {language}. Return ONLY valid JSON, no markdown, with this schema: "
            '{"chapters":[{"title":"short chapter title","summary":"2-4 sentence concrete plot summary"}]}. '
            f"Create exactly {count} sections. {format_guidance} "
            f"Book title: {title}. Genre: {genre}. "
            f"Idea: {idea}. Character and story notes: {details}. "
            "Make each chapter causally advance the story, vary its function, maintain character continuity, "
            "and give the final chapter a satisfying resolution. "
            "Give each chapter a concrete, different event: avoid repeating a meeting, discovery, or chase. "
            "Track every character by name and number: never change a team size or imply that a listed "
            "character is present when they are absent. Do not add unnamed important companions."
        )

    if kind == "chapter":
        chapter = payload.get("chapter") or {}
        chapter_title = str(chapter.get("title", ""))[:120]
        summary = str(chapter.get("summary", ""))[:1200]
        note = str(chapter.get("note", ""))[:1200]
        prior = payload.get("previousSummaries", [])
        if not isinstance(prior, list):
            prior = []
        prior_text = "\n".join(str(item)[:500] for item in prior[:8])
        target = max(500, min(int(book.get("targetWords", 20000)) // count, 3500))
        if format_name == "short_story":
            target = max(250, min(int(book.get("targetWords", 5000)) // count, 2500))
            writing_guidance = (
                "Write a concise section of a complete short story. Keep only scenes that advance the central conflict; "
                "build toward a clear turn and resolution across the whole story. "
            )
        else:
            writing_guidance = "Write one complete literary-fiction chapter in response to the approved outline. "
        prompt_parts = [
            writing_guidance,
            "Follow the premise and chapter brief. Do not imitate any named author or reproduce existing works. ",
            f"Write in {language}. ",
        ]
        if target:
            prompt_parts.append(f"Aim for about {target} words, but prioritize a complete coherent section. ")
        prompt_parts.extend([
            "Before writing, silently build a continuity checklist from the premise and earlier summaries: "
            "character names, exact roster, locations, chronology, injuries, possessions, and prior decisions. ",
            "Keep names and ages consistent. Do not introduce a major character who was not established unless "
            "the chapter plan explicitly requires it. Do not contradict the exact number or roles of the team. ",
        ])
        if format_name in {"novel", "short_story"}:
            prompt_parts.extend([
                "Use natural literary Russian: avoid English calques, technical-sounding translationese, and "
                "generic corporate words unless they are organically part of the setting. "
                if language == "Russian" else "",
                "Avoid repeating plot exposition from earlier summaries; vary scene length and action; allow "
                "characters to disagree or make meaningful choices. ",
                "Make physical details plausible and verify practical objects, transportation, weapons, and "
                "state institutions in the story. Do not add sensory claims that contradict established traits "
                "(for example, a known blind character perceiving an ordinary scene as sighted). ",
            ])
        prompt_parts.extend([
            "Return only the requested section, without a title or commentary. ",
            f"Book title: {title}. Genre: {genre}. Premise: {idea}. Character and world notes: {details}. ",
            f"Earlier chapter summaries:\n{prior_text}\n",
            f"Current section title: {chapter_title}. Section plan: {summary}. Author note: {note}.",
        ])
        return "".join(prompt_parts)
    raise ValueError("Неизвестный тип генерации.")


def parse_outline(text):
    cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", text.strip(), flags=re.IGNORECASE)
    try:
        data = json.loads(cleaned)
    except json.JSONDecodeError:
        match = re.search(r"\{.*\}", cleaned, re.DOTALL)
        if not match:
            raise RuntimeError("Модель вернула план в неверном формате. Попробуйте ещё раз.")
        try:
            data = json.loads(match.group(0))
        except json.JSONDecodeError as error:
            raise RuntimeError("Не удалось разобрать план от модели. Попробуйте ещё раз.") from error
    chapters = data.get("chapters")
    if not isinstance(chapters, list):
        raise RuntimeError("Модель вернула план без списка глав.")
    normalized = []
    for chapter in chapters:
        if isinstance(chapter, dict) and str(chapter.get("title", "")).strip():
            normalized.append({
                "title": str(chapter["title"]).strip()[:120],
                "summary": str(chapter.get("summary", "")).strip()[:1200],
            })
    if len(normalized) < 2:
        raise RuntimeError("В плане должно быть не менее двух глав.")
    return normalized[:16]


class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        self.send_header("Permissions-Policy", "camera=(), geolocation=(), microphone=()")
        connect_sources = ["'self'"]
        supabase_url = urlsplit(os.getenv("SUPABASE_URL", "").strip())
        hostname = supabase_url.hostname
        if supabase_url.scheme in {"http", "https"} and hostname:
            host = f"[{hostname}]" if ":" in hostname else hostname
            try:
                port = supabase_url.port
            except ValueError:
                port = None
            if port:
                host += f":{port}"
            origin = f"{supabase_url.scheme}://{host}"
            connect_sources.append(origin)
            connect_sources.append(f"{'wss' if supabase_url.scheme == 'https' else 'ws'}://{host}")
        policy = (
            "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; "
            "form-action 'self'; img-src 'self' data: blob:; "
            "font-src 'self' https://fonts.gstatic.com; "
            "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
            "script-src 'self' https://cdn.jsdelivr.net; "
            f"connect-src {' '.join(connect_sources)}"
        )
        self.send_header("Content-Security-Policy", policy)
        if os.getenv("TRUST_PROXY", "").strip().lower() in {"1", "true", "yes"}:
            self.send_header("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
        path = urlsplit(self.path).path
        if path.startswith("/api/"):
            self.send_header("Cache-Control", "no-store")
        elif path.endswith((".jpg", ".png", ".svg", ".ico")):
            self.send_header("Cache-Control", "public, max-age=3600")
        elif path.endswith((".js", ".css")):
            self.send_header("Cache-Control", "public, max-age=300, must-revalidate")
        else:
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def send_json(self, status, data):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def read_json(self, max_size=64_000):
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > max_size:
            raise ValueError(f"Запрос пустой или слишком большой (максимум {max_size // 1000} КБ).")
        payload = json.loads(self.rfile.read(length).decode("utf-8"))
        if not isinstance(payload, dict):
            raise ValueError("Ожидался JSON-объект.")
        return payload

    def require_signed_in_user(self):
        supabase_url = os.getenv("SUPABASE_URL", "").strip().rstrip("/")
        anon_key = os.getenv("SUPABASE_ANON_KEY", "").strip()
        if not supabase_url and not anon_key:
            self.send_json(503, {"error": "Для генерации и экспорта необходима настройка Supabase Auth."})
            return False
        if not supabase_url or not anon_key:
            self.send_json(503, {"error": "Supabase настроен не полностью: задайте URL и anon key."})
            return False
        authorization = self.headers.get("Authorization", "")
        if not authorization.startswith("Bearer "):
            self.send_json(401, {"error": "Войдите в аккаунт Supabase, чтобы продолжить."})
            return False
        request = Request(
            f"{supabase_url}/auth/v1/user",
            headers={
                "apikey": anon_key,
                "Authorization": authorization,
                "Accept": "application/json",
            },
        )
        try:
            with urlopen(request, timeout=15) as response:
                user = json.loads(response.read().decode("utf-8"))
            if not isinstance(user, dict) or not user.get("id"):
                self.send_json(401, {"error": "Сессия Supabase недействительна. Войдите снова."})
                return False
            return True
        except HTTPError:
            self.send_json(401, {"error": "Сессия Supabase истекла. Войдите снова."})
            return False
        except (URLError, TimeoutError) as error:
            self.send_json(502, {"error": f"Не удалось проверить вход в Supabase: {error}"})
            return False

    def send_provider_error(self):
        provider = os.getenv("LLM_PROVIDER", "GIGACHAT").strip().upper()
        try:
            create_provider(provider)
            configured = True
            message = None
        except RuntimeError as error:
            configured = False
            message = str(error)
        return provider, configured, message

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/api/config":
            provider, configured, error = self.send_provider_error()
            self.send_json(200, {
                "provider": provider,
                "providerConfigured": configured,
                "providerError": error,
                "supabaseUrl": os.getenv("SUPABASE_URL", "").strip().rstrip("/"),
                "supabaseAnonKey": os.getenv("SUPABASE_ANON_KEY", "").strip(),
            })
            return
        if path == "/api/status":
            provider, configured, error = self.send_provider_error()
            self.send_json(200, {"configured": configured, "provider": provider, "error": error})
            return
        self.path = "/index.html" if path in ("", "/") else path
        if self.path.lstrip("/") not in STATIC_FILES:
            self.send_error(404)
            return
        super().do_GET()

    def do_HEAD(self):
        path = urlsplit(self.path).path
        self.path = "/index.html" if path in ("", "/") else path
        if self.path.lstrip("/") not in STATIC_FILES:
            self.send_error(404)
            return
        super().do_HEAD()

    def do_POST(self):
        if self.path not in ("/api/generate", "/api/export/pdf"):
            self.send_json(404, {"error": "Маршрут не найден."})
            return
        if not self.require_signed_in_user():
            return
        route = "pdf" if self.path == "/api/export/pdf" else "generate"
        acquired_work = False
        try:
            payload = self.read_json(1_000_000 if self.path == "/api/export/pdf" else 64_000)
            if not work_semaphore.acquire(blocking=False):
                self.send_json(503, {"error": "Сейчас Литера занята. Попробуйте ещё раз через минуту."})
                return
            acquired_work = True
            if is_rate_limited(self, route):
                message = (
                    "Лимит Литеры: максимум 20 запросов генерации в час с одного адреса. "
                    "Каждая глава считается отдельным запросом."
                    if route == "generate"
                    else "Лимит Литеры: максимум 10 экспортов PDF в час с одного адреса."
                )
                self.send_json(429, {"error": message})
                return
            if self.path == "/api/export/pdf":
                book = payload.get("book")
                if not isinstance(book, dict):
                    raise ValueError("В запросе нет книги.")
                pdf = make_book_pdf(book)
                filename = quote(
                    re.sub(r'[<>:"/\\|?*\x00-\x1f]', "-", str(book.get("title") or "book"))[:80] + ".pdf"
                )
                self.send_response(200)
                self.send_header("Content-Type", "application/pdf")
                self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{filename}")
                self.send_header("Content-Length", str(len(pdf)))
                self.end_headers()
                self.wfile.write(pdf)
            else:
                prompt = prompt_for(payload)
                provider = create_provider()
                generated = provider.generate(prompt)
                if payload.get("kind") == "outline":
                    self.send_json(200, {"chapters": parse_outline(generated)})
                else:
                    self.send_json(200, {"text": generated})
        except (ValueError, TypeError, json.JSONDecodeError) as error:
            self.send_json(400, {"error": str(error) or "Некорректный запрос."})
        except RuntimeError as error:
            self.send_json(502, {"error": str(error)})
        except Exception as error:
            self.log_error("Unexpected generation error: %s", error)
            self.send_json(500, {"error": "Внутренняя ошибка генерации. Подробности смотрите в окне сервера."})
        finally:
            if acquired_work:
                work_semaphore.release()


def main():
    load_local_env()
    host = os.environ.get("HOST", os.environ.get("LITERA_HOST", "127.0.0.1"))
    port = int(os.environ.get("PORT", os.environ.get("LITERA_PORT", "8000")))
    ThreadingHTTPServer.daemon_threads = True
    ThreadingHTTPServer.request_queue_size = 64
    server = ThreadingHTTPServer((host, port), Handler)
    print(f"Литера запущена: http://{host}:{port}")
    print("Остановить сервер: Ctrl+C")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nСервер остановлен.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
