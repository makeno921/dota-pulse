import os
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from uuid import uuid4

import psycopg
import pytest

from app import create_app
from feed import DOTA_SOURCE, parse_rss

TRANSFER_FIXTURE = b'''<rss><channel>
<item><title>Team Spirit announced a roster for Dota 2</title>
<link>https://cyber.sports.ru/dota2/test.html</link>
<description>Headline &amp; text</description><pubDate>Fri, 18 Dec 2026 10:00:00 GMT</pubDate></item>
<item><title>CS2 only</title><link>https://cyber.sports.ru/cs/test.html</link>
<pubDate>Fri, 18 Dec 2026 10:00:00 GMT</pubDate></item>
</channel></rss>'''


def test_rss():
    result = parse_rss(TRANSFER_FIXTURE)
    assert len(result) == 1
    assert result[0][2] == 'Headline & text'
    assert result[0][5] == ['spirit']
    dedicated = TRANSFER_FIXTURE.replace(
        b'https://cyber.sports.ru/dota2/test.html', b'https://dota2.ru/news/test/?utm_source=dota2rss'
    ).replace(b'Team Spirit announced a roster for Dota 2', b'Team Spirit published news')
    assert parse_rss(dedicated, DOTA_SOURCE)[0][0] == 'https://dota2.ru/news/test/'
    with pytest.raises(ValueError):
        parse_rss(b'<html/>')


@pytest.mark.parametrize(('title', 'status'), [
    ('Team Spirit официально представила состав по Dota 2', 'official'),
    ('Инсайд: у Team Spirit может измениться состав Dota 2', 'reported'),
    ('Team Spirit обсуждает состав Dota 2', 'unspecified'),
])
def test_transfer_status(title, status):
    xml = TRANSFER_FIXTURE.replace(b'Team Spirit announced a roster for Dota 2', title.encode())
    assert parse_rss(xml)[0][6] == status


@pytest.fixture(scope='module')
def app():
    url = os.environ.get('TEST_DATABASE_URL')
    if not url:
        pytest.skip('Задайте TEST_DATABASE_URL для интеграционных тестов')
    schema = 'test_' + uuid4().hex
    from psycopg import sql
    identifier = sql.Identifier(schema)
    with psycopg.connect(url, autocommit=True) as conn:
        conn.execute(sql.SQL('CREATE SCHEMA {}').format(identifier))
    isolated_url = psycopg.conninfo.make_conninfo(url, options=f'-c search_path={schema}')
    application = None
    try:
        application = create_app(isolated_url, refresh_enabled=False)
        application.config.update(TESTING=True)
        pool = application.extensions['postgres']
        with pool.connection() as conn:
            conn.execute(
                'INSERT INTO news(id,url,title,summary,published,topic,teams,transfer_status) '
                'VALUES (1,%s,%s,%s,%s,%s,%s,%s)',
                ('https://cyber.sports.ru/dota2/test.html', 'Team Spirit объявила состав',
                 'Тест PostgreSQL', datetime.now(timezone.utc), 'teams', ['spirit'], 'official'),
            )
        yield application
    finally:
        if application:
            application.extensions['postgres'].close()
        with psycopg.connect(url, autocommit=True) as conn:
            conn.execute(sql.SQL('DROP SCHEMA {} CASCADE').format(identifier))


def test_news_and_features(app):
    client = app.test_client()
    assert client.get('/api/health').json['database'] == 'PostgreSQL'
    assert 'Досье команды' in client.get('/').text
    assert client.get('/api/news?team=spirit&q=СОСТАВ').json['items'][0]['id'] == 1
    assert client.get('/api/news?team=liquid').json['items'] == []
    assert client.get('/api/news?team=bad').status_code == 400
    assert client.get('/api/transfers?status=official').json['items'][0]['id'] == 1
    assert client.get('/api/transfers?status=reported').json['items'] == []
    assert client.get('/api/pulse').json['teams'][0]['id'] == 'spirit'
    assert client.get('/api/pulse').json['total'] == 1


def test_auth_favorites_and_events(app):
    client = app.test_client()
    credentials = {'username': 'tester', 'password': 'long-test-password'}
    assert client.get('/api/favorites').status_code == 401
    assert client.post('/api/register', json=credentials).status_code == 201
    assert client.post('/api/register', json=credentials).status_code == 409
    assert client.post('/api/logout').status_code == 200
    response = client.post('/api/login', json=credentials)
    assert response.status_code == 200
    assert 'HttpOnly' in response.headers['Set-Cookie']
    assert client.put('/api/favorites/1', headers={'Origin': 'https://example.test'}).status_code == 403
    assert client.put('/api/favorites/1').status_code == 200
    assert client.put('/api/favorites/1').status_code == 200
    assert len(client.get('/api/favorites').json['items']) == 1
    assert client.post('/api/open/1').status_code == 200
    with app.extensions['postgres'].connection() as conn:
        assert conn.execute('SELECT count(*) AS total FROM actions').fetchone()['total'] == 1
    assert client.delete('/api/favorites/1').status_code == 200
    assert client.get('/api/favorites').json['items'] == []
    assert client.post('/api/logout').status_code == 200
    assert client.get('/api/favorites').status_code == 401


def test_120_requests(app):
    def request_health(_):
        return app.test_client().get('/api/health').status_code

    with ThreadPoolExecutor(max_workers=12) as executor:
        assert list(executor.map(request_health, range(120))) == [200] * 120
