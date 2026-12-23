"""Storage of admin sessions.

Every change is a single conditional statement on the session's own row, so
concurrent sign-ins, renewals and revocations cannot overwrite each other.
Revoking deletes the row: a renewal that comes later finds nothing to renew.
"""

from datetime import datetime, timedelta

from sqlalchemy import case, delete, literal, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import AdminSession

# Old sessions make room for a new one, so storage stays bounded.
MAX_SESSIONS = 100
# Several tabs can report the same activity; one write covers them.
RENEW_WRITE_INTERVAL = timedelta(minutes=1)


def _usable(token_hashes: list[str], now: datetime):
    return (
        AdminSession.token_hash.in_(token_hashes),
        AdminSession.expires_at > now,
        AdminSession.absolute_expires_at > now,
    )


async def add_session(
    session: AsyncSession, token_hash: str, *, now: datetime, idle: timedelta, lifetime: timedelta
) -> datetime:
    """Add a session and return when it ends at the latest. The caller commits.

    The caller must hold the credential row (see ``auth._update_credential``):
    that orders sign-ins against each other and against a password reset.
    """
    await session.execute(delete(AdminSession).where(AdminSession.expires_at <= now))
    # Sessions closest to their end go first, so scripts that sign in often use up
    # their own short sessions rather than a browser's.
    kept = select(AdminSession.id).order_by(AdminSession.expires_at.desc(), AdminSession.id.desc())
    surplus = (await session.scalars(kept.offset(MAX_SESSIONS - 1))).all()
    if surplus:
        await session.execute(delete(AdminSession).where(AdminSession.id.in_(surplus)))
    absolute_expires_at = now + lifetime
    session.add(
        AdminSession(
            token_hash=token_hash,
            created_at=now,
            last_active_at=now,
            expires_at=min(now + idle, absolute_expires_at),
            absolute_expires_at=absolute_expires_at,
        )
    )
    return absolute_expires_at


async def usable_sessions(session: AsyncSession, token_hashes: list[str], *, now: datetime) -> dict[str, datetime]:
    """Those of the sessions that are neither expired nor revoked, with their latest possible end."""
    rows = await session.execute(
        select(AdminSession.token_hash, AdminSession.absolute_expires_at).where(*_usable(token_hashes, now))
    )
    return dict(rows.all())


async def renew_sessions(session: AsyncSession, token_hashes: list[str], *, now: datetime, idle: timedelta) -> None:
    """Restart the inactivity timeout, never past the absolute limit."""
    renewed_until = literal(now + idle, AdminSession.expires_at.type)
    await session.execute(
        update(AdminSession)
        .where(*_usable(token_hashes, now), AdminSession.last_active_at <= now - RENEW_WRITE_INTERVAL)
        .values(
            last_active_at=now,
            expires_at=case(
                (AdminSession.absolute_expires_at < renewed_until, AdminSession.absolute_expires_at),
                else_=renewed_until,
            ),
        )
        .execution_options(synchronize_session=False)
    )
    await session.commit()


async def revoke_sessions(session: AsyncSession, token_hashes: list[str]) -> None:
    await session.execute(delete(AdminSession).where(AdminSession.token_hash.in_(token_hashes)))
    await session.commit()


async def delete_all_sessions(session: AsyncSession) -> None:
    """The caller commits."""
    await session.execute(delete(AdminSession))
