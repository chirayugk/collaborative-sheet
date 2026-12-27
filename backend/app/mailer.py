import smtplib
from email.message import EmailMessage
from email.utils import parseaddr
from html import escape

import requests

from .config import settings


class EmailNotConfigured(RuntimeError):
    pass


class EmailRejected(RuntimeError):
    def __init__(self, provider: str, status: int, detail: str):
        super().__init__(f"{provider} rejected the email (error {status})")
        self.detail = detail


def configuration_problem() -> str | None:
    """What is missing before email can be sent, naming variables but never their values."""
    if settings.resend_api_key:
        return None
    if settings.brevo_api_key or settings.smtp_host:
        if settings.smtp_from and "@" in parseaddr(settings.smtp_from)[1]:
            return None
        return "SMTP_FROM is missing or is not a valid sender address."
    return "BREVO_API_KEY is not set."


def _content(email: str, inviter: str, url: str, title: str) -> tuple[str, str, str]:
    # Names and titles are user input: collapse newlines for the subject, escape for HTML.
    inviter, title = " ".join(inviter.split()), " ".join(title.split())
    subject = f'{inviter} invited you to "{title}"'
    text = (
        f'{inviter} invited you to collaborate on "{title}".\n\n'
        f"Join the sheet: {url}\n\n"
        f"Sign in with the Google account {email}. This invitation expires in 7 days."
    )
    html = f"""\
<div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#14213d">
  <h2 style="margin:0 0 16px">Join a shared sheet</h2>
  <p><strong>{escape(inviter)}</strong> invited you to collaborate on <strong>{escape(title)}</strong>.</p>
  <p style="margin:28px 0">
    <a href="{escape(url)}" style="background:#1d4ed8;color:#ffffff;padding:12px 28px;border-radius:6px;text-decoration:none;font-weight:bold;display:inline-block">Join sheet</a>
  </p>
  <p style="color:#64748b;font-size:13px">Sign in with the Google account {escape(email)}. This invitation expires in 7 days.</p>
</div>"""
    return subject, text, html


def _post(provider: str, url: str, headers: dict, payload: dict) -> None:
    # HTTPS APIs work on hosts (such as Render's free tier) that block outbound SMTP ports.
    response = requests.post(url, headers=headers, json=payload, timeout=15)
    if response.status_code >= 300:
        raise EmailRejected(provider, response.status_code, response.text[:300])


def _send_brevo(email: str, subject: str, text: str, html: str) -> None:
    name, address = parseaddr(settings.email_from)
    _post("Brevo", "https://api.brevo.com/v3/smtp/email", {"api-key": settings.brevo_api_key}, {
        "sender": {"name": name or "Collaborative Sheet", "email": address},
        "to": [{"email": email}],
        "subject": subject,
        "textContent": text,
        "htmlContent": html,
    })


def _send_resend(email: str, subject: str, text: str, html: str) -> None:
    _post("Resend", "https://api.resend.com/emails", {"Authorization": f"Bearer {settings.resend_api_key}"}, {
        "from": settings.email_from, "to": [email], "subject": subject, "text": text, "html": html,
    })


def _send_smtp(email: str, subject: str, text: str, html: str) -> None:
    message = EmailMessage()
    message["Subject"] = subject
    message["From"] = settings.email_from
    message["To"] = email
    message.set_content(text)
    message.add_alternative(html, subtype="html")
    if settings.smtp_port == 465:
        smtp = smtplib.SMTP_SSL(settings.smtp_host, settings.smtp_port, timeout=15)
    else:
        smtp = smtplib.SMTP(settings.smtp_host, settings.smtp_port, timeout=15)
    with smtp:
        if settings.smtp_port != 465:
            smtp.starttls()
        if settings.smtp_username:
            smtp.login(settings.smtp_username, settings.smtp_password or "")
        smtp.send_message(message)


def send_invitation(email: str, inviter: str, url: str, title: str) -> None:
    problem = configuration_problem()
    if problem:
        raise EmailNotConfigured(problem)
    content = _content(email, inviter, url, title)
    if settings.brevo_api_key and settings.smtp_from:
        _send_brevo(email, *content)
    elif settings.resend_api_key:
        _send_resend(email, *content)
    else:
        _send_smtp(email, *content)
