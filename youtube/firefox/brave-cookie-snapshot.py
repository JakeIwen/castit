"""Export only watch-history cookies using yt-dlp's browser reader, without a network request."""
import sys
import time


def cookie_site(domain):
    return next((site for site in ('youtube.com', 'google.com')
                 if domain == site or domain.endswith('.' + site)), None)


def export(profile, output):
    from yt_dlp import YoutubeDL

    # No cookiefile on YoutubeDL: never write the unfiltered browser jar.
    with YoutubeDL({'cookiesfrombrowser': ('brave', profile or None), 'quiet': True,
                    'noprogress': True}, auto_init=False) as ydl:
        jar = ydl.cookiejar
        now = time.time()
        sites = set()
        signed_in = False
        for cookie in list(jar):
            site = cookie_site(cookie.domain)
            if not site or (cookie.expires and cookie.expires <= now):
                jar.clear(cookie.domain, cookie.path, cookie.name)
                continue
            sites.add(site)
            if any(char in field for field in (cookie.domain, cookie.path, cookie.name,
                                               cookie.value or '') for char in '\t\r\n\0'):
                return 'The cookie snapshot contains fields that cannot be exported safely.'
            signed_in |= bool(cookie.value) and cookie.name in ('SID', '__Secure-1PSID', '__Secure-3PSID')
        if 'youtube.com' not in sites or not signed_in:
            return 'No signed-in session cookies were found in the selected Brave profile; sign in to YouTube first.'
        jar.save(output)
    return None


if __name__ == '__main__':
    try:
        error = export(*sys.argv[1:])
    except Exception:
        error = 'Could not snapshot Brave cookies. Check yt-dlp, the selected profile and macOS Keychain access.'
    if error:
        # Use a dedicated channel; the shell suppresses browser/library diagnostics.
        print(error, file=open(3, 'w', closefd=False))
        sys.exit(1)
