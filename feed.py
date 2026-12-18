import re
from datetime import timezone
from email.utils import parsedate_to_datetime
from html.parser import HTMLParser
from urllib.parse import urlparse
from urllib.request import Request, urlopen

from defusedxml.ElementTree import fromstring


SOURCE = 'https://cyber.sports.ru/rss/topnews.xml'
DOTA_SOURCE = 'https://dota2.ru/news/rss/'
SOURCES = {
    SOURCE: ({'cyber.sports.ru', 'sports.ru', 'www.sports.ru'}, False),
    DOTA_SOURCE: ({'dota2.ru', 'www.dota2.ru'}, True),
}
MAX_XML_BYTES = 2 * 1024 * 1024
TEAMS = {
    'spirit': ('Team Spirit', r'team spirit|(?:команд\w*\s+)?(?:спирит\w*|spirit)'),
    'betboom': ('BetBoom Team', r'betboom team|бетбум\s*тим'),
    'parivision': ('PARIVISION', r'parivision|паривиж[еэ]н'),
    'falcons': ('Team Falcons', r'team falcons|falcons|фалкон[сз]\w*'),
    'liquid': ('Team Liquid', r'team liquid|liquid|ликвид\w*'),
    'tundra': ('Tundra Esports', r'tundra esports|tundra|тундр\w*'),
    'aurora': ('Aurora Gaming', r'aurora gaming|aurora|аврор\w*'),
    'virtus-pro': ('Virtus.pro', r'virtus\.pro|virtus pro|виртус\s*про'),
    'navi': ('Natus Vincere', r'natus vincere|navi|na[.\s]vi|нави'),
    'og': ('OG', r'OG'),
    'xg': ('Xtreme Gaming', r'xtreme gaming|xtreme'),
    'heroic': ('HEROIC', r'heroic|хероик\w*'),
    'avulus': ('AVULUS', r'avulus|авулус\w*'),
    'l1ga': ('L1GA TEAM', r'l1ga team|l1ga'),
    'yandex': ('Team Yandex', r'team yandex|тим яндекс'),
    'tidebound': ('Tidebound', r'tidebound'),
    'yakult': ('Yakult Brothers', r'yakult brothers'),
}
TEAM_PATTERNS = {
    slug: re.compile(r'(?<!\w)(?:' + aliases + r')(?!\w)', re.I)
    for slug, (_, aliases) in TEAMS.items()
}
DOTA = re.compile(r'dota[\s_-]*2|дот[аеуы]|the international|dreamleague|\/dota2\/', re.I)
TRANSFERS = re.compile(
    r'трансфер|ростер|состав|переш[её]л|присоединил|покинул\w*\s+команд|'
    r'подписал\w*\s+(?:контракт|игрок)|замен\w*\s+в\s+состав|вербова\w*', re.I
)
REPORTED = re.compile(r'слух|инсайд|по данным|сообщает источник|может|вероятно|возможн|якобы', re.I)
OFFICIAL = re.compile(r'официально|объявил|подтвердил|анонсировал|представил\w*\s+состав', re.I)
PROMO = re.compile(r'^(?:жд[её]шь новый год\?.*?фрибетов|здесь новый год,.*?фрибетов!)\s*', re.I)


class PlainText(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []

    def handle_data(self, data):
        self.parts.append(data)


def plain(text):
    parser = PlainText()
    parser.feed(text)
    parser.close()
    return ' '.join(' '.join(parser.parts).split())


def parse_rss(xml, source=SOURCE):
    allowed_hosts, dota_only = SOURCES[source]
    root = fromstring(xml)
    if root.tag != 'rss' or root.find('channel') is None:
        raise ValueError('Ожидается RSS с элементом channel')
    items = {}
    for item in root.findall('./channel/item'):
        title = plain(item.findtext('title', ''))
        summary = PROMO.sub('', plain(item.findtext('description', '')))
        url = item.findtext('link', '').strip()
        try:
            uri = urlparse(url)
            published = parsedate_to_datetime(item.findtext('pubDate', ''))
            if published.tzinfo is None:
                published = published.replace(tzinfo=timezone.utc)
        except (TypeError, ValueError, OverflowError):
            continue
        if not title or uri.scheme != 'https' or uri.hostname not in allowed_hosts or uri.username:
            continue
        text = f'{title} {summary}'
        categories = ' '.join(cat.text or '' for cat in item.findall('category'))
        if not dota_only and not DOTA.search(f'{text} {categories} {uri.path}'):
            continue
        url = uri._replace(query='', fragment='').geturl()
        tags = [slug for slug, pattern in TEAM_PATTERNS.items() if pattern.search(text)]
        transfer_status = None
        if TRANSFERS.search(title):
            topic = 'teams'
            if REPORTED.search(title):
                transfer_status = 'reported'
            elif OFFICIAL.search(title):
                transfer_status = 'official'
            elif REPORTED.search(summary):
                transfer_status = 'reported'
            elif OFFICIAL.search(summary):
                transfer_status = 'official'
            else:
                transfer_status = 'unspecified'
        elif re.search(r'патч|обновлени', title, re.I):
            topic = 'patches'
        elif re.search(r'турнир|матч|финал|international|dreamleague|challenger|championship|плей-офф', title, re.I):
            topic = 'matches'
        else:
            topic = 'other'
        items[url] = (url, title[:350], summary[:500], published, topic, tags, transfer_status)
    return list(items.values())


def fetch_rss(source):
    request = Request(source, headers={'User-Agent': 'DraftRSS/2.0', 'Accept': 'application/rss+xml, application/xml'})
    with urlopen(request, timeout=10) as response:
        if urlparse(response.url).hostname not in SOURCES[source][0]:
            raise ValueError('RSS перенаправил на другой домен')
        data = response.read(MAX_XML_BYTES + 1)
    if len(data) > MAX_XML_BYTES:
        raise ValueError('RSS превышает допустимый размер')
    return parse_rss(data, source)
