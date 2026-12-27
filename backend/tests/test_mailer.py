from types import SimpleNamespace

import pytest

from app import mailer
from app.config import settings

URL = "https://collaborative-sheet-five.vercel.app/invite/" + "a" * 32


@pytest.fixture(autouse=True)
def no_provider(monkeypatch):
    for name in ("brevo_api_key", "resend_api_key", "smtp_host", "smtp_from"):
        monkeypatch.setattr(settings, name, None)


def test_unconfigured_email_is_reported():
    with pytest.raises(mailer.EmailNotConfigured):
        mailer.send_invitation("a@example.test", "Owner", URL, "Plan")


def test_brevo_email_has_join_button_and_escapes_input(monkeypatch):
    monkeypatch.setattr(settings, "brevo_api_key", "key")
    monkeypatch.setattr(settings, "smtp_from", "Sheets <owner@example.test>")
    calls = []
    monkeypatch.setattr(mailer.requests, "post", lambda url, **kw: calls.append((url, kw)) or SimpleNamespace(status_code=201, text=""))
    mailer.send_invitation("a@example.test", "Ow\nner", URL, "<b>Plan</b>")
    url, kwargs = calls[0]
    body = kwargs["json"]
    assert url == "https://api.brevo.com/v3/smtp/email"
    assert body["sender"] == {"name": "Sheets", "email": "owner@example.test"}
    assert body["to"] == [{"email": "a@example.test"}]
    assert f'href="{URL}"' in body["htmlContent"] and "Join sheet" in body["htmlContent"]
    assert "<b>Plan</b>" not in body["htmlContent"]
    assert "\n" not in body["subject"]


def test_provider_rejection_raises(monkeypatch):
    monkeypatch.setattr(settings, "resend_api_key", "key")
    monkeypatch.setattr(mailer.requests, "post", lambda url, **kw: SimpleNamespace(status_code=403, text="denied"))
    with pytest.raises(mailer.EmailRejected, match="error 403"):
        mailer.send_invitation("a@example.test", "Owner", URL, "Plan")


def test_missing_sender_is_named(monkeypatch):
    monkeypatch.setattr(settings, "brevo_api_key", "key")
    with pytest.raises(mailer.EmailNotConfigured, match="SMTP_FROM"):
        mailer.send_invitation("a@example.test", "Owner", URL, "Plan")


def test_pasted_values_are_cleaned():
    cleaned = type(settings)(brevo_api_key=' "xkeysib-1"\n', smtp_from="'Sheets <a@example.test>'")
    assert cleaned.brevo_api_key == "xkeysib-1"
    assert cleaned.smtp_from == "Sheets <a@example.test>"


def test_smtp_sends_text_and_html(monkeypatch):
    monkeypatch.setattr(settings, "smtp_host", "smtp.example.test")
    monkeypatch.setattr(settings, "smtp_from", "owner@example.test")
    sent = []

    class FakeSMTP:
        def __init__(self, *args, **kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *args): pass
        def starttls(self): pass
        def login(self, *args): pass
        def send_message(self, message): sent.append(message)

    monkeypatch.setattr(mailer.smtplib, "SMTP", FakeSMTP)
    monkeypatch.setattr(settings, "smtp_port", 587)
    mailer.send_invitation("a@example.test", "Owner", URL, "Plan")
    assert "Join sheet" in sent[0].get_body(("html",)).get_content()
    assert URL in sent[0].get_body(("plain",)).get_content()


def test_public_url(monkeypatch):
    origin = "https://collaborative-sheet-five.vercel.app"
    monkeypatch.setattr(settings, "frontend_url", "http://localhost:3000")
    assert settings.public_url(origin) == origin
    assert settings.public_url("https://evil.example") == "http://localhost:3000"
    monkeypatch.setattr(settings, "frontend_url", "https://sheets.example/")
    assert settings.public_url(origin) == "https://sheets.example"
