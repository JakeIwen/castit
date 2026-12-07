import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../../cookies/push-youtube-cookies.zsh', import.meta.url));
const schema = `CREATE TABLE moz_cookies (
  id INTEGER PRIMARY KEY, originAttributes TEXT NOT NULL DEFAULT '', name TEXT,
  value TEXT, host TEXT, path TEXT, expiry INTEGER, lastAccessed INTEGER,
  creationTime INTEGER, isSecure INTEGER, isHttpOnly INTEGER, inBrowserElement INTEGER DEFAULT 0,
  sameSite INTEGER DEFAULT 0, rawSameSite INTEGER DEFAULT 0, schemeMap INTEGER DEFAULT 2);`;
const quote = value => `'${String(value).replaceAll("'", "''")}'`;
const insert = (host, name, value, { expiry = 9999999999, secure = 1, httpOnly = 1, container = '' } = {}) =>
  `INSERT INTO moz_cookies (host,name,value,path,expiry,isSecure,isHttpOnly,originAttributes)
   VALUES (${[host, name, value, '/', expiry, secure, httpOnly, container].map(quote).join(',')});`;

function sql(file, input) {
  const result = spawnSync('/usr/bin/sqlite3', [file], { input, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'castit-cookie-export-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const temp = join(root, 'private-temp');
  const profile = join(root, 'fixture-profile');
  await Promise.all([home, temp, profile].map(path => mkdir(path, { recursive: true, mode: 0o700 })));
  const output = join(root, 'output.txt');
  const config = join(root, 'local.json');
  const runWithEnv = (env, ...args) => spawnSync('zsh', [script, ...args, '--output', output], {
    encoding: 'utf8', env: { ...process.env, HOME: home, TMPDIR: temp,
      CASTIT_LOCAL_CONFIG: config, ...env },
  });
  const run = (...args) => runWithEnv({}, '--browser', 'firefox', ...args);
  const database = join(profile, 'cookies.sqlite');
  return { root, home, temp, profile, output, run, runWithEnv, database, config };
}

const session = insert('.google.com', '__Secure-3PSID', 'fixture-google-session')
  + insert('.youtube.com', 'LOGIN_INFO', 'fixture-youtube-login');

test('Mac cookie exporter syntax parses and --output privately exports only current Google/YouTube cookies', async t => {
  const syntax = spawnSync('zsh', ['-n', script], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
  const f = await fixture(t);
  sql(f.database, schema + session
    + insert('www.youtube.com', 'PREF', 'fixture-preference', { httpOnly: 0 })
    + insert('.google.com.evil.example', 'SID', 'fixture-unrelated')
    + insert('notyoutube.com', 'PREF', 'fixture-unrelated')
    + insert('.youtube.com', 'EXPIRED', 'fixture-expired', { expiry: 1 })
    + insert('.youtube.com', 'CONTAINER', 'fixture-container', { container: '^userContextId=2' }));
  const result = f.run('--profile', f.profile);
  assert.equal(result.status, 0, result.stderr);
  const exported = await readFile(f.output, 'utf8');
  assert.equal(exported, '# Netscape HTTP Cookie File\n'
    + '#HttpOnly_.google.com\tTRUE\t/\tTRUE\t9999999999\t__Secure-3PSID\tfixture-google-session\n'
    + '#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t9999999999\tLOGIN_INFO\tfixture-youtube-login\n'
    + 'www.youtube.com\tFALSE\t/\tTRUE\t9999999999\tPREF\tfixture-preference\n');
  assert.equal((await stat(f.output)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(f.temp), []);
  assert.equal(result.stdout.includes('fixture-google-session'), false);
  assert.equal(result.stderr.includes('fixture-youtube-login'), false);
  assert.match(result.stdout, /no receiver was contacted/);
});

test('Mac cookie exporter rejects signed-out, expired and malformed snapshots without replacing output', async t => {
  const f = await fixture(t);
  sql(f.database, schema + insert('.youtube.com', 'PREF', 'fixture-only-preference'));
  await writeFile(f.output, 'preserve existing destination', { mode: 0o600 });
  const signedOut = f.run('--profile', f.profile);
  assert.notEqual(signedOut.status, 0);
  assert.match(signedOut.stderr, /No signed-in session cookies/);
  assert.equal(await readFile(f.output, 'utf8'), 'preserve existing destination');
  sql(f.database, insert('.google.com', 'SID', 'fixture-expired', { expiry: 1 }));
  assert.notEqual(f.run('--profile', f.profile).status, 0);
  sql(f.database, insert('.google.com', '__Secure-3PSID', 'fixture-valid')
    + insert('.youtube.com', 'BAD', 'fixture\nunsafe'));
  const malformed = f.run('--profile', f.profile);
  assert.notEqual(malformed.status, 0);
  assert.match(malformed.stderr, /cannot be exported safely/);
  assert.equal(malformed.stderr.includes('fixture\nunsafe'), false);
  assert.deepEqual(await readdir(f.temp), []);
});

test('Mac cookie exporter selects the Install default, then falls back to a profile containing YouTube cookies', async t => {
  const f = await fixture(t);
  const firefox = join(f.home, 'Library/Application Support/Firefox');
  const first = join(firefox, 'Profiles/first');
  const preferred = join(firefox, 'Profiles/preferred');
  await mkdir(first, { recursive: true });
  await mkdir(preferred, { recursive: true });
  sql(join(first, 'cookies.sqlite'), schema + session);
  sql(join(preferred, 'cookies.sqlite'), schema + insert('.google.com', 'SID', 'fixture-preferred')
    + insert('.youtube.com', 'LOGIN_INFO', 'fixture-preferred-login'));
  await writeFile(join(firefox, 'profiles.ini'), '[Profile0]\nPath=Profiles/first\nIsRelative=1\n'
    + '[Profile1]\nPath=Profiles/preferred\nIsRelative=1\n[InstallExample]\nDefault=Profiles/preferred\n');
  assert.equal(f.run().status, 0);
  assert.match(await readFile(f.output, 'utf8'), /fixture-preferred-login/);
  sql(join(preferred, 'cookies.sqlite'), 'DELETE FROM moz_cookies;');
  assert.equal(f.run().status, 0);
  assert.match(await readFile(f.output, 'utf8'), /fixture-youtube-login/);
  assert.deepEqual(await readdir(f.temp), []);
});

test('SQLite private snapshot includes committed cookies still in an open Firefox-style WAL', async t => {
  const f = await fixture(t);
  sql(f.database, schema);
  const writer = spawn('/usr/bin/sqlite3', [f.database], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { writer.stdin.end(); writer.kill(); });
  const ready = new Promise((resolve, reject) => {
    writer.on('error', reject);
    let text = '';
    writer.stdout.on('data', data => { text += data; if (text.includes('READY')) resolve(); });
    writer.once('exit', code => reject(new Error(`SQLite writer exited early: ${code}`)));
  });
  writer.stdin.write(`PRAGMA journal_mode=WAL;\n${session}\nSELECT 'READY';\n`);
  await ready;
  assert.ok((await stat(`${f.database}-wal`)).size > 0);
  const result = f.run('--profile', f.profile);
  assert.equal(result.status, 0, result.stderr);
  assert.match(await readFile(f.output, 'utf8'), /fixture-youtube-login/);
  assert.deepEqual(await readdir(f.temp), []);
});

test('configured Firefox profile works without profiles.ini and --profile overrides it', async t => {
  const f = await fixture(t);
  sql(f.database, schema + session);
  await writeFile(f.config, JSON.stringify({ senders: { ffProfile: f.profile } }));
  const configured = f.run();
  assert.equal(configured.status, 0, configured.stderr);
  assert.match(await readFile(f.output, 'utf8'), /fixture-youtube-login/);

  await writeFile(f.config, JSON.stringify({ senders: { ffProfile: join(f.root, 'missing') } }));
  const missing = f.run();
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Could not privately snapshot/);
  const explicit = f.run('--profile', f.profile);
  assert.equal(explicit.status, 0, explicit.stderr);
});

test('cookie exporter rejects invalid configured profile paths and malformed JSON', async t => {
  const f = await fixture(t);
  for (const ffProfile of [42, {}, '', 'bad\npath']) {
    await writeFile(f.config, JSON.stringify({ senders: { ffProfile } }));
    const result = f.run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /senders.ffProfile must be/);
  }
  await writeFile(f.config, '{broken');
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Invalid JSON/);
});

const braveSchema = `CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT,
  expires_utc INTEGER, path TEXT, top_frame_site_key TEXT);`;
const chromeExpiry = seconds => 11644473600000000n + BigInt(seconds) * 1000000n;
const braveCookie = (domain, name, value, { expiration = 0, path = '/', partition = '' } = {}) =>
  `INSERT INTO cookies VALUES (${[domain, name, value].map(quote).join(',')},
    ${expiration},${quote(path)},${quote(partition)});`;
const login = braveCookie('.youtube.com', 'LOGIN_INFO', 'fixture-youtube');
const sessionCookie = braveCookie('.youtube.com', 'SAPISID', 'fixture-session');

async function braveFixture(t) {
  const f = await fixture(t);
  const root = join(f.home, 'Library/Application Support/BraveSoftware/Brave-Browser');
  const makeProfile = async (name, rows, location = 'Network') => {
    const dir = join(root, name, location);
    await mkdir(dir, { recursive: true });
    const db = join(dir, 'Cookies');
    sql(db, braveSchema + rows);
    return db;
  };
  const python = join(f.root, 'fixture-python');
  await writeFile(python, `#!/usr/bin/python3
import os, runpy, sqlite3, stat, sys, types
from pathlib import Path
from http.cookiejar import Cookie, MozillaCookieJar
from http.cookies import SimpleCookie
from urllib.request import Request

class YoutubeDL:
    def __init__(self, options, auto_init):
        assert not auto_init and 'cookiefile' not in options
        source, profile = options['cookiesfrombrowser']
        profile = Path(profile)
        assert source == 'brave' and profile.parent == Path(os.environ['TMPDIR'])
        assert stat.S_IMODE(profile.stat().st_mode) == 0o700
        self.cookiejar = MozillaCookieJar()
        db = sqlite3.connect(profile / 'Cookies')
        for domain, name, value, expires, path, partition in db.execute('SELECT * FROM cookies'):
            if name == 'FIXTURE_NO_KEY':
                options['logger'].warning('cannot decrypt v10 cookies: no key found')
                continue
            self.cookiejar.set_cookie(Cookie(0, name, value, None, False, domain, True,
                                             True, path, True, True, expires or None, False, None, None, {}))
        db.close()
    def __enter__(self): return self
    def __exit__(self, *args): print('fixture-session')

class YoutubeIE:
    def __init__(self, ydl): self.ydl = ydl
    @property
    def is_authenticated(self):
        request = Request('https://www.youtube.com')
        self.ydl.cookiejar.add_cookie_header(request)
        cookies = SimpleCookie(request.get_header('Cookie', ''))
        return 'LOGIN_INFO' in cookies and any(cookies[name].value for name in
            ('SAPISID', '__Secure-3PAPISID', '__Secure-1PAPISID') if name in cookies)

sys.modules['yt_dlp'] = types.SimpleNamespace(YoutubeDL=YoutubeDL)
sys.modules['yt_dlp.extractor.youtube'] = types.SimpleNamespace(YoutubeIE=YoutubeIE)
sys.argv = sys.argv[3:]
runpy.run_path(sys.argv[0], run_name='__main__')
`, { mode: 0o700 });
  const run = (...args) => f.runWithEnv({ CASTIT_YTDLP_PYTHON: python }, ...args);
  return { ...f, run, makeProfile };
}

test('Brave exports scoped cookies with Unix expiry and excludes partitioned and expired rows', async t => {
  const f = await braveFixture(t);
  const future = Math.floor(Date.now() / 1000) + 86400;
  const expired = future - 2 * 86400;
  const db = await f.makeProfile('Default', login + sessionCookie
    + braveCookie('.google.com', 'PREF', 'fixture-persistent', { expiration: chromeExpiry(future) })
    + braveCookie('.youtube.com', 'OLD', 'fixture-expired', { expiration: chromeExpiry(expired) })
    + braveCookie('.youtube.com', 'SAPISID', 'fixture-partition', { partition: 'https://example.invalid' })
    + braveCookie('.google.com.evil.example', 'SAPISID', 'fixture-lookalike')
    + braveCookie('.example.com', 'SID', 'fixture-unrelated'));
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const exported = await readFile(f.output, 'utf8');
  assert.match(exported, /fixture-youtube/);
  assert.match(exported, /fixture-session/);
  assert.match(exported, new RegExp(`\t${future}\tPREF\tfixture-persistent`, 'u'));
  assert.doesNotMatch(exported, /fixture-partition|fixture-expired|fixture-lookalike|fixture-unrelated/);
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-session/);
  assert.equal((await stat(f.output)).mode & 0o777, 0o600);
  const original = spawnSync('/usr/bin/sqlite3', ['-readonly', db, 'SELECT count(*) FROM cookies;'], { encoding: 'utf8' });
  assert.equal(original.stdout.trim(), '7');
  assert.deepEqual(await readdir(f.temp), []);
});

test('Brave refuses ambiguous profiles and never replaces output with an unauthenticated snapshot', async t => {
  const f = await braveFixture(t);
  await f.makeProfile('Default', login + sessionCookie);
  await f.makeProfile('Profile 1', login + braveCookie('.google.com', 'SID', 'fixture-google-session'), '');
  await writeFile(f.output, 'preserve existing destination', { mode: 0o600 });
  assert.match(f.run().stderr, /Multiple Brave profiles.*--profile/);
  const signedOut = f.run('--profile', 'Profile 1');
  assert.notEqual(signedOut.status, 0);
  assert.match(signedOut.stderr, /No signed-in session cookies/);
  await f.makeProfile('Partitioned', login + braveCookie('.youtube.com', 'SAPISID', 'fixture-partition',
    { partition: 'https://example.invalid' }));
  assert.match(f.run('--profile', 'Partitioned').stderr, /No signed-in session cookies/);
  await f.makeProfile('Expired', login + braveCookie('.youtube.com', 'SAPISID', 'fixture-expired',
    { expiration: chromeExpiry(100) }));
  assert.match(f.run('--profile', 'Expired').stderr, /No signed-in session cookies/);
  await f.makeProfile('Keychain denied', login + braveCookie('.youtube.com', 'FIXTURE_NO_KEY', 'fixture-secret'));
  const denied = f.run('--profile', 'Keychain denied');
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /Could not decrypt Brave cookies.*Keychain/);
  assert.doesNotMatch(denied.stderr, /sign in|fixture-secret/);
  assert.equal(await readFile(f.output, 'utf8'), 'preserve existing destination');
  const selected = f.run('--profile', 'Default');
  assert.equal(selected.status, 0, selected.stderr);
  assert.match(await readFile(f.output, 'utf8'), /fixture-session/);
  assert.deepEqual(await readdir(f.temp), []);
});

test('Brave SQLite backup includes a committed session cookie still in the source WAL', async t => {
  const f = await braveFixture(t);
  const db = await f.makeProfile('Default', login);
  const writer = spawn('/usr/bin/sqlite3', [db], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { writer.stdin.end(); writer.kill(); });
  const ready = new Promise((resolve, reject) => {
    let stdout = '';
    writer.on('error', reject);
    writer.once('exit', code => reject(new Error(`SQLite writer exited early: ${code}`)));
    writer.stdout.on('data', data => { stdout += data; if (stdout.includes('READY')) resolve(); });
  });
  writer.stdin.write(`PRAGMA journal_mode=WAL;\n${sessionCookie}\nSELECT 'READY';\n`);
  await ready;
  assert.ok((await stat(`${db}-wal`)).size > 0);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(await readFile(f.output, 'utf8'), /fixture-session/);
  assert.deepEqual(await readdir(f.temp), []);
});
