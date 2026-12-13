import smtplib
from email.message import EmailMessage
from .config import settings


def send_invitation(email: str, inviter: str, url: str) -> None:
    if not settings.smtp_host or not settings.smtp_from:
        raise RuntimeError("Email invitations are not configured. Set SMTP_HOST and SMTP_FROM.")

    message = EmailMessage()
    message["Subject"] = f"{inviter} invited you to a Collaborative Sheet"
    message["From"] = settings.smtp_from
    message["To"] = email
    message.set_content(
        f"{inviter} invited you to collaborate on a sheet.\n\n"
        f"Sign in with {email} and accept this one-time invitation:\n{url}\n\n"
        "This invitation expires in 7 days. The sheet password is not included in this email."
    )
    with smtplib.SMTP(settings.smtp_host, settings.smtp_port, timeout=15) as smtp:
        smtp.starttls()
        if settings.smtp_username:
            smtp.login(settings.smtp_username, settings.smtp_password or "")
        smtp.send_message(message)
