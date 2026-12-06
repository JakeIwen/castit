"""Snapshot Brave watch-history cookies without network requests or unfiltered exports."""
from contextlib import closing
from pathlib import Path
import sqlite3
import sys
import tempfile
import time

CHROMIUM_UNIX_EPOCH_US = 11_644_473_600_000_000
MICROSECONDS = 1_000_000
SQLITE_BUDGET_SECONDS = 5


class ExportError(Exception):
    """A diagnostic safe to print without leaking cookie values or paths."""


class CookieLogger:
    def __init__(self):
        self.key_unavailable = False

    def debug(self, _message):
        pass

    info = error = debug

    def warning(self, message):
        # A missing key is only relevant if yt-dlp encountered an encrypted row.
        if message == 'cannot decrypt v10 cookies: no key found':
            self.key_unavailable = True


def cookie_database(profile):
    root = Path.home() / 'Library/Application Support/BraveSoftware/Brave-Browser'

    def database(directory):
        return next((path for path in (directory / 'Network/Cookies', directory / 'Cookies')
                     if path.is_file()), None)

    if profile:
        directory = Path(profile).expanduser()
        if not directory.is_absolute() and '/' not in profile:
            directory = root / directory
        selected = database(directory)
        if selected:
            return selected
        raise ExportError('No Brave cookie database in the selected profile; check --profile.')

    candidates = [path for directory in root.iterdir() if directory.is_dir()
                  if (path := database(directory))] if root.is_dir() else []
    if len(candidates) > 1:
        raise ExportError('Multiple Brave profiles have cookie databases. Select one with --profile.')
    if not candidates:
        raise ExportError('No Brave profile with a cookie database was found. Use --profile to select one.')
    return candidates[0]


def snapshot_cookies(source, target, now):
    deadline = time.monotonic() + SQLITE_BUDGET_SECONDS

    def check_budget(_status, _remaining, _total):
        if time.monotonic() >= deadline:
            raise ExportError('The Brave cookie database is busy. Close Brave and try again.')

    try:
        with closing(sqlite3.connect(source.resolve().as_uri() + '?mode=ro', uri=True,
                                     timeout=SQLITE_BUDGET_SECONDS)) as live:
            with closing(sqlite3.connect(target)) as copy:
                # Unlike a file copy, SQLite backup includes committed WAL rows.
                live.backup(copy, pages=128, progress=check_budget, sleep=0.05)
                copy.execute('PRAGMA journal_mode=DELETE').fetchone()
                # yt-dlp flattens partitions, so remove them before it loads the jar.
                copy.execute('DELETE FROM cookies WHERE top_frame_site_key IS NOT NULL '
                             "AND top_frame_site_key <> ''")
                copy.execute('DELETE FROM cookies WHERE expires_utc <> 0 AND expires_utc <= ?',
                             (now * MICROSECONDS + CHROMIUM_UNIX_EPOCH_US,))
                copy.commit()
    except sqlite3.Error:
        raise ExportError('Could not take a consistent Brave cookie snapshot. Close Brave and check the profile.') from None


def filter_jar(jar, now):
    for cookie in list(jar):
        # yt-dlp 2026.10.26 passes Chromium's raw expiry through. Accept Unix
        # seconds too, in case a later release moves this conversion upstream.
        if cookie.expires is not None and cookie.expires >= CHROMIUM_UNIX_EPOCH_US:
            cookie.expires = (cookie.expires - CHROMIUM_UNIX_EPOCH_US) // MICROSECONDS
        domain = cookie.domain.lower()
        allowed = any(domain == site or domain.endswith('.' + site) for site in ('youtube.com', 'google.com'))
        if not allowed or (cookie.expires and cookie.expires <= now):
            jar.clear(cookie.domain, cookie.path, cookie.name)
        elif any(char in field for field in (cookie.domain, cookie.path, cookie.name, cookie.value or '')
                 for char in '\t\r\n\0'):
            raise ExportError('The cookie snapshot contains fields that cannot be exported safely.')


def export(profile, output):
    from yt_dlp import YoutubeDL
    from yt_dlp.extractor.youtube import YoutubeIE

    source = cookie_database(profile)
    now = int(time.time())
    logger = CookieLogger()
    with tempfile.TemporaryDirectory(prefix='brave-profile-') as private_profile:
        snapshot_cookies(source, Path(private_profile) / 'Cookies', now)
        # macOS decryption uses Brave Safe Storage by browser name, not Local State.
        # No cookiefile on YoutubeDL: never write the unfiltered browser jar.
        with YoutubeDL({'cookiesfrombrowser': ('brave', private_profile), 'quiet': True,
                        'noprogress': True, 'logger': logger}, auto_init=False) as ydl:
            jar = ydl.cookiejar
            if logger.key_unavailable:
                raise ExportError('Could not decrypt Brave cookies. Check access to Brave Safe Storage in macOS Keychain.')
            filter_jar(jar, now)
            # This property only reads the cookie jar: LOGIN_INFO plus a SAPISID-family
            # cookie that actually applies to the YouTube URL, not a Google-only SID.
            if not YoutubeIE(ydl).is_authenticated:
                raise ExportError('No signed-in session cookies were found in the selected Brave profile; sign in to YouTube first.')
            jar.save(output)


if __name__ == '__main__':
    try:
        export(*sys.argv[1:])
        sys.exit(0)
    except ExportError as exc:
        error = str(exc)
    except Exception:
        error = 'Could not export Brave cookies. Check yt-dlp and the selected Brave profile.'
    # The shell suppresses the library's output. Only these diagnostics go to fd 3.
    print(error, file=open(3, 'w', closefd=False))
    sys.exit(1)
