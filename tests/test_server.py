import os
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from unittest.mock import patch

import server


class QuietHandler(server.Handler):
    def log_message(self, message_format, *args):
        pass


class StaticServingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()
        cls.base_url = f"http://127.0.0.1:{cls.httpd.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.thread.join(timeout=2)

    def test_brand_asset_is_cached_and_served(self):
        with urlopen(f"{self.base_url}/assets/visuals/litera-mark.svg") as response:
            self.assertEqual(response.status, 200)
            self.assertIn("max-age=3600", response.headers["Cache-Control"])
            self.assertIn("<svg", response.read().decode("utf-8"))

    def test_static_assets_support_conditional_revalidation(self):
        with urlopen(f"{self.base_url}/assets/visuals/litera-mark.svg") as response:
            last_modified = response.headers["Last-Modified"]
        request = Request(
            f"{self.base_url}/assets/visuals/litera-mark.svg",
            headers={"If-Modified-Since": last_modified},
        )
        with self.assertRaises(HTTPError) as error:
            urlopen(request)
        self.assertEqual(error.exception.code, 304)
        error.exception.close()

    def test_html_requires_revalidation(self):
        with urlopen(self.base_url) as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(response.headers["Cache-Control"], "no-cache")

    def test_api_responses_are_not_cached(self):
        with urlopen(f"{self.base_url}/api/config") as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(response.headers["Cache-Control"], "no-store")
            self.assertIn("Content-Security-Policy", response.headers)
            self.assertIn("frame-ancestors 'none'", response.headers["Content-Security-Policy"])
            self.assertEqual(response.headers["X-Frame-Options"], "DENY")

    def test_head_requests_respect_static_allowlist(self):
        request = Request(f"{self.base_url}/README.md", method="HEAD")
        with self.assertRaises(HTTPError) as error:
            urlopen(request)
        self.assertEqual(error.exception.code, 404)
        error.exception.close()

    def test_favicon_is_available(self):
        with urlopen(f"{self.base_url}/favicon.ico") as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(response.headers["Content-Type"], "image/x-icon")
            self.assertGreater(len(response.read()), 0)


class RateLimitTests(unittest.TestCase):
    def setUp(self):
        with server.request_history_lock:
            server.request_history.clear()
            server.RATE_LIMITS["generate"] = (2, 60)
            server.next_rate_limit_cleanup = 0

    def tearDown(self):
        with server.request_history_lock:
            server.request_history.clear()
            server.RATE_LIMITS["generate"] = (20, 3600)
            server.next_rate_limit_cleanup = 0

    def test_limit_is_enforced_per_client_and_route(self):
        class FakeHandler:
            headers = {}
            client_address = ("192.0.2.10", 12345)

        handler = FakeHandler()
        self.assertFalse(server.is_rate_limited(handler, "generate"))
        self.assertFalse(server.is_rate_limited(handler, "generate"))
        self.assertTrue(server.is_rate_limited(handler, "generate"))

    def test_expired_rate_limit_entries_are_cleaned(self):
        class FakeHandler:
            headers = {}
            client_address = ("192.0.2.10", 12345)

        old_key = ("198.51.100.9", "generate")
        with server.request_history_lock:
            server.request_history[old_key].append(time.monotonic() - 3601)
            server.next_rate_limit_cleanup = 0
        server.is_rate_limited(FakeHandler(), "generate")
        self.assertNotIn(old_key, server.request_history)

    def test_untrusted_forwarded_header_is_ignored(self):
        class FakeHandler:
            headers = {"X-Forwarded-For": "203.0.113.99"}
            client_address = ("192.0.2.10", 12345)

        with patch.dict(os.environ, {"TRUST_PROXY": "false"}):
            self.assertEqual(server.client_ip(FakeHandler()), "192.0.2.10")

    def test_trusted_proxy_uses_last_valid_forwarded_address(self):
        class FakeHandler:
            headers = {"X-Forwarded-For": "203.0.113.99, invalid, 198.51.100.20"}
            client_address = ("192.0.2.10", 12345)

        with patch.dict(os.environ, {"TRUST_PROXY": "true"}):
            self.assertEqual(server.client_ip(FakeHandler()), "198.51.100.20")

    def test_generation_prompts_support_only_real_book_formats(self):
        novel = server.prompt_for({"kind": "outline", "book": {"format": "novel", "chapterCount": 6}})
        story = server.prompt_for({"kind": "outline", "book": {"format": "short_story", "chapterCount": 3}})
        self.assertIn("Structure a novel arc", novel)
        self.assertIn("compact short story", story)
        with self.assertRaisesRegex(ValueError, "Неизвестный формат"):
            server.prompt_for({"kind": "outline", "book": {"format": "manga"}})

    def test_prompt_includes_character_and_world_notes(self):
        prompt = server.prompt_for({
            "kind": "outline",
            "book": {
                "format": "novel",
                "chapterCount": 6,
                "characters": "Mira wants to find her brother.",
                "worldNotes": "The city has no electricity."
            }
        })
        self.assertIn("Mira wants to find her brother.", prompt)
        self.assertIn("The city has no electricity.", prompt)


if __name__ == "__main__":
    unittest.main()
