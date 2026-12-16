"""Isolated test HTTP server: the real non-demo editor, with only mail and model replaced.

Invoked by the Playwright QA harness. Binds loopback; no network credentials or
production storage. The fake provider can't return a forecast from raw answers.
"""
import json
import os
import runpy
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "app"))
import newspaper_text as nt


def answer(data):
    return {"choices": [{"finish_reason": "stop", "message": {"content": json.dumps(data, ensure_ascii=False)}}]}


class SyntheticProvider:
    def request(self, url, payload, **_):
        assert url == nt.CHAT_API
        message = json.loads(payload["messages"][-1]["content"])
        name = payload["response_format"]["json_schema"]["name"]
        if name == "newspaper_copyedit":
            edited = message["answers"].copy()
            edited["memory"] = "Анна перебирает глиняные колокольчики. Борис коллекционирует старые компасы. Вера рисует на шёлке."
            return answer(edited)
        assert name == "newspaper_horoscope"
        context = json.dumps(message.get("newspaper"), ensure_ascii=False)
        assert all(w in context for w in ("колокольчик", "компас", "шёлке")), context
        assert "Егор" not in context and "Егор" not in str(message["participants"])
        rows = []
        for participant, (quote, forecast) in zip(message["participants"], (
                ("глиняные колокольчики", "Вам попадётся чудесный повод для перезвона, и даже ветер захочет подыграть."),
                ("старые компасы", "Любопытная стрелка укажет вам путь к неожиданной находке."),
                ("рисует на шёлке", "Ваши краски оживят самый серый день, и весна заглянет на огонёк."))):
            assert any(quote in fact for fact in participant["facts"]), participant
            rows.append({"id": participant["id"], "evidence": quote, "text": forecast})
        assert len(rows) == len(message["participants"]) == 3
        return answer({"entries": list(reversed(rows))})


def main():
    data = Path(sys.argv[1])
    os.environ.pop("POLZA_API_KEY", None)
    os.environ.update(DOPUSTIM_CREATIVE_PREVIEW="0", DOPUSTIM_PREVIEW_EMAILS="")
    os.environ.update(NEWSPAPER_ADMIN_EMAIL="", NEWSPAPER_CLAMD_SOCKET="",
                      NEWSPAPER_SMTP_HOST="localhost.invalid", NEWSPAPER_SMTP_FROM="qa@example.test")
    app = runpy.run_path(str(ROOT / "app" / "start-site.py"))

    class FixtureServer(app["SiteServer"]):
        synthetic_checkout = True  # Offline fixture only, no production override.

        def prepare_edition(self, body, *, reserve, reserve_horoscope):
            # Exercise the provider adapter exclusively within this offline fixture.
            return nt.edit_answers(SyntheticProvider(), body, reserve=reserve, reserve_horoscope=reserve_horoscope)

        def send_login(self, address, code, link):
            assert address.endswith("@example.test")
            self.inbox.mkdir(exist_ok=True)
            out = self.inbox / (app["digest"](address) + ".json")
            tmp = out.with_suffix(".tmp")
            tmp.write_text(json.dumps(dict(email=address, code=code, link=link, sent=time.time())), encoding="utf-8")
            tmp.replace(out)

        def send_mail(self, message):
            raise AssertionError("This test must never send external mail")

        def send_ready(self, product, address, identifier):
            assert product == "newspaper" and address.endswith("@example.test")

    with FixtureServer(0, data, "http://127.0.0.1", False) as server:
        server.origin = f"http://127.0.0.1:{server.server_port}"
        server.host_header = f"127.0.0.1:{server.server_port}"
        print(server.origin, flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()

