import logging
import os
import re
import secrets
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Lock, Thread
from time import monotonic
from urllib.parse import urlsplit

from flask import Flask, abort, jsonify, request, session
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool
from werkzeug.exceptions import HTTPException
from werkzeug.security import check_password_hash, generate_password_hash

from feed import SOURCES, TEAMS, fetch_rss

ROOT = Path(__file__).resolve().parent
TOPICS = {'matches', 'patches', 'teams', 'other'}
TRANSFER = {'official', 'reported', 'unspecified'}
PAGE_SIZE = 24
RSS_INTERVAL = 900
LOG = logging.getLogger('draft')


def create_app(database_url=None, *, refresh_enabled=True):
    database_url = database_url or os.environ.get('DATABASE_URL')
    if not database_url:
        raise RuntimeError('Задайте DATABASE_URL для PostgreSQL')
    public = os.environ.get('PUBLIC_HTTPS') == '1'
    secret = os.environ.get('SESSION_SECRET')
    if public and not secret:
        raise RuntimeError('Задайте SESSION_SECRET для публичного сервера')
    app = Flask(__name__, static_folder=ROOT / 'public', static_url_path='')
    app.config.update(
        SECRET_KEY=secret or secrets.token_hex(32),
        SESSION_COOKIE_HTTPONLY=True,
        SESSION_COOKIE_SAMESITE='Lax',
        SESSION_COOKIE_SECURE=public,
        PERMANENT_SESSION_LIFETIME=timedelta(days=1),
        MAX_CONTENT_LENGTH=2048,
    )
    pool = ConnectionPool(database_url, min_size=0, max_size=6,
                          kwargs={'row_factory': dict_row}, timeout=8, open=True)
    app.extensions['postgres'] = pool
    with pool.connection() as conn:
        conn.execute('SELECT pg_advisory_xact_lock(5310458)')
        conn.execute((ROOT / 'schema.postgres.sql').read_text(encoding='utf-8'), prepare=False)
    cache = {}
    lock = Lock()
    next_refresh = 0

    def refresh():
        for source in SOURCES:
            try:
                imported = fetch_rss(source)
                with pool.connection() as conn, conn.cursor() as cur:
                    cur.executemany(
                        """INSERT INTO news(url,title,summary,published,topic,teams,transfer_status)
                           VALUES (%s,%s,%s,%s,%s,%s,%s) ON CONFLICT(url) DO UPDATE SET
                           title=excluded.title, summary=excluded.summary, published=excluded.published,
                           topic=excluded.topic, teams=excluded.teams, transfer_status=excluded.transfer_status""",
                        imported,
                    )
                with lock:
                    cache.clear()
                LOG.info('rss_import source=%s count=%d', source, len(imported))
            except Exception as error:
                LOG.warning('rss_failure source=%s type=%s', source, type(error).__name__)

    def maybe_refresh():
        nonlocal next_refresh
        if not refresh_enabled or os.environ.get('OFFLINE') == '1':
            return
        with lock:
            if monotonic() < next_refresh:
                return
            next_refresh = monotonic() + RSS_INTERVAL
        Thread(target=refresh, name='draft-rss', daemon=True).start()

    def cached(key, load):
        with lock:
            entry = cache.get(key)
            if entry and entry[0] > monotonic():
                return entry[1]
        result = load()
        with lock:
            if len(cache) >= 128:
                cache.pop(next(iter(cache)))
            cache[key] = (monotonic() + 60, result)
        return result

    def rows(sql, params=()):
        with pool.connection() as conn:
            return conn.execute(sql, params).fetchall()

    def execute(sql, params=()):
        with pool.connection() as conn:
            return conn.execute(sql, params).rowcount

    def current_id():
        return session.get('user_id')

    def require_user():
        user = current_id()
        if not user:
            abort(401, 'Войдите в аккаунт')
        return user

    @app.before_request
    def check_origin():
        if request.method in {'GET', 'HEAD', 'OPTIONS'}:
            return
        origin = request.headers.get('Origin')
        if origin:
            try:
                parsed = urlsplit(origin)
            except ValueError:
                abort(403, 'Недопустимый источник запроса')
            expected_scheme = 'https' if public else request.scheme
            if parsed.netloc != request.host or parsed.scheme != expected_scheme:
                abort(403, 'Недопустимый источник запроса')

    @app.after_request
    def security_headers(response):
        response.headers['Content-Security-Policy'] = "default-src 'self'; object-src 'none'; frame-ancestors 'none'"
        response.headers['X-Content-Type-Options'] = 'nosniff'
        response.headers['Referrer-Policy'] = 'no-referrer'
        if request.path.startswith('/api/'):
            response.headers['Cache-Control'] = 'no-store'
        return response

    @app.errorhandler(HTTPException)
    def http_error(error):
        return jsonify(error=error.description), error.code

    @app.errorhandler(500)
    def server_error(_error):
        return jsonify(error='Ошибка сервера'), 500

    @app.get('/')
    def index():
        maybe_refresh()
        return app.send_static_file('index.html')

    @app.get('/api/health')
    def health():
        rows('SELECT 1')
        return {'status': 'ok', 'database': 'PostgreSQL'}

    def feed_page(mode):
        maybe_refresh()
        topic = request.args.get('topic', '')
        team = request.args.get('team', '')
        status = request.args.get('status', '')
        q = request.args.get('q', '').strip()[:100]
        raw_offset = request.args.get('offset', '0')
        if (topic and topic not in TOPICS or team and team not in TEAMS or
                status and status not in TRANSFER or not re.fullmatch(r'\d{1,5}', raw_offset) or
                int(raw_offset) > 10000):
            abort(400, 'Некорректный фильтр')
        offset = int(raw_offset)

        def load():
            clauses, params = [], []
            if topic:
                clauses.append('topic = %s')
                params.append(topic)
            if team:
                clauses.append('teams @> ARRAY[%s]::text[]')
                params.append(team)
            if mode == 'transfers':
                clauses.append('transfer_status IS NOT NULL')
                if status:
                    clauses.append('transfer_status = %s')
                    params.append(status)
            if q:
                clauses.append(
                    'strpos(lower((title || chr(10) || summary) COLLATE "und-x-icu"), '
                    'lower(%s COLLATE "und-x-icu")) > 0')
                params.append(q)
            where = 'WHERE ' + ' AND '.join(clauses) if clauses else ''
            result = rows('SELECT * FROM news ' + where +
                          ' ORDER BY published DESC, id DESC LIMIT %s OFFSET %s',
                          (*params, PAGE_SIZE + 1, offset))
            return {'items': result[:PAGE_SIZE],
                    'next': offset + PAGE_SIZE if len(result) > PAGE_SIZE else None}

        return cached((mode, topic, team, status, q, offset), load)

    @app.get('/api/news')
    def news():
        return feed_page('news')

    @app.get('/api/teams')
    def teams():
        return {'items': [{'id': slug, 'name': entry[0]} for slug, entry in TEAMS.items()]}

    @app.get('/api/transfers')
    def transfers():
        return feed_page('transfers')

    @app.get('/api/pulse')
    def pulse():
        maybe_refresh()

        def load():
            since = datetime.now(timezone.utc) - timedelta(days=7)
            with pool.connection() as conn:
                topics = conn.execute(
                    'SELECT topic AS id, count(*) AS count FROM news WHERE published >= %s '
                    'GROUP BY topic ORDER BY count DESC, id', (since,)).fetchall()
                teams_data = conn.execute(
                    'SELECT tag AS id, count(*) AS count FROM news CROSS JOIN LATERAL unnest(teams) AS tag '
                    'WHERE published >= %s GROUP BY tag ORDER BY count DESC, id LIMIT 8', (since,)).fetchall()
            return {'days': 7, 'total': sum(entry['count'] for entry in topics), 'topics': topics,
                    'teams': [{'name': TEAMS[entry['id']][0], **entry}
                              for entry in teams_data if entry['id'] in TEAMS]}

        return cached(('pulse',), load)

    @app.post('/api/register')
    @app.post('/api/login')
    def authentication():
        payload = request.get_json(silent=True) or {}
        if not isinstance(payload, dict):
            abort(400, 'Ожидается JSON-объект')
        username, password = payload.get('username'), payload.get('password')
        if (not isinstance(username, str) or not re.fullmatch(r'[A-Za-z0-9_]{3,24}', username)
                or not isinstance(password, str) or not 10 <= len(password) <= 128):
            abort(400, 'Логин: 3–24 латинских буквы, цифры или подчёркивания. Пароль: 10–128 символов.')
        username = username.lower()
        status = 200
        if request.path.endswith('/register'):
            found = rows('INSERT INTO users(username,password_hash) VALUES (%s,%s) '
                         'ON CONFLICT(username) DO NOTHING RETURNING id',
                         (username, generate_password_hash(password)))
            if not found:
                abort(409, 'Логин занят')
            status = 201
        else:
            found = rows('SELECT id,password_hash FROM users WHERE username=%s', (username,))
            if not found or not check_password_hash(found[0]['password_hash'], password):
                abort(401, 'Неверный логин или пароль')
        session.clear()
        session.permanent = True
        session['user_id'] = found[0]['id']
        return {'username': username}, status

    @app.get('/api/me')
    def me():
        found = rows('SELECT username FROM users WHERE id=%s', (current_id(),)) if current_id() else []
        return found[0] if found else {'username': None}

    @app.post('/api/logout')
    def logout():
        session.clear()
        return {'ok': True}

    @app.get('/api/favorites')
    def favorites():
        return {'items': rows(
            'SELECT n.* FROM favorites f JOIN news n ON n.id=f.news_id WHERE f.user_id=%s '
            'ORDER BY n.published DESC,n.id DESC', (require_user(),))}

    @app.route('/api/favorites/<int:news_id>', methods=['PUT', 'DELETE'])
    def change_favorites(news_id):
        user = require_user()
        if news_id > 2**63 - 1 or not rows('SELECT id FROM news WHERE id=%s', (news_id,)):
            abort(404, 'Новость не найдена')
        if request.method == 'PUT':
            execute('INSERT INTO favorites(user_id,news_id) VALUES (%s,%s) ON CONFLICT DO NOTHING',
                    (user, news_id))
        else:
            execute('DELETE FROM favorites WHERE user_id=%s AND news_id=%s', (user, news_id))
        return {'ok': True}

    @app.post('/api/open/<int:news_id>')
    def track_open(news_id):
        if news_id > 2**63 - 1 or not execute(
                'INSERT INTO actions(user_id,news_id) SELECT %s,id FROM news WHERE id=%s',
                (current_id(), news_id)):
            abort(404, 'Новость не найдена')
        return {'ok': True}

    return app


if __name__ == '__main__':
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s')
    create_app().run(host='127.0.0.1', port=int(os.environ.get('PORT', '8080')))
