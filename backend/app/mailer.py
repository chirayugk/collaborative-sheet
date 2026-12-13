import smtplib
from email.message import EmailMessage

import requests

from .config import settings


class EmailNotConfigured(RuntimeError):
    pass


def email_configured() -> bool:
    return bool(settings.resend_api_key or (settings.smtp_host and settings.smtp_from))


def _content(email: str, inviter: str, url: str) -> tuple[str, str]:
    subject = f"{inviter} invited you to a Collaborative Sheet"
    body = (
        f"{inviter} invited you to collaborate on a sheet.\n\n"
        f"Sign in with the Google account {email} and accept this one-time invitation:\n{url}\n\n"
        "This invitation expires in 7 days."
    )
    return subject, body


def _send_resend(email: str, subject: str, body: str) -> None:
    # HTTPS API: works on hosts (such as Render's free tier) that block outbound SMTP ports.
    response = requests.post(
        "https://api.resend.com/emails",
        headers={"Authorization": f"Bearer {settings.resend_api_key}"},
        json={"from": settings.email_from, "to": [email], "subject": subject, "text": body},
        timeout=15,
    )
    if response.status_code >= 300:
        raise OSError(f"Resend rejected the email ({response.status_code}): {response.text[:200]}")


def _send_smtp(email: str, subject: str, body: str) -> None:
    message = EmailMessage()
    message["Subject"] = subject
    message["From"] = settings.email_from
    message["To"] = email
    message.set_content(body)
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


def send_invitation(email: str, inviter: str, url: str) -> None:
    if not email_configured():
        raise EmailNotConfigured("Email sending is not configured")
    subject, body = _content(email, inviter, url)
    if settings.resend_api_key:
        _send_resend(email, subject, body)
    else:
        _send_smtp(email, subject, body)
