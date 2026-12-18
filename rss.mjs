export const SOURCE = 'https://cyber.sports.ru/rss/topnews.xml';

function plain(value) {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(amp|quot|apos|lt|gt|nbsp|#\d+|#x[0-9a-f]+);/gi, (whole, code) => {
      const named = {amp:'&',quot:'"',apos:"'",lt:'<',gt:'>',nbsp:' '};
      if (code[0] !== '#') return named[code.toLowerCase()] ?? whole;
      const number = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2),16) : Number(code.slice(1));
      return number <= 0x10ffff ? String.fromCodePoint(number) : whole;
    }).replace(/\s+/g,' ').trim();
}

export function parseRss(xml) {
  if (!/<rss(?:\s|>)/i.test(xml)) throw new Error('Expected RSS');
  const result = [];
  for (const [, item] of xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)) {
    const field = name => plain(item.match(new RegExp('<'+name+'(?:\\s[^>]*)?>([\\s\\S]*?)</'+name+'>','i'))?.[1] ?? '');
    const title = field('title');
    const summary = field('description');
    const url = URL.parse(field('link'));
    const date = new Date(field('pubDate'));
    const searchable = [title, summary, field('category'), url?.pathname].join(' ');
    if (!title || !url || url.protocol !== 'https:' || !['cyber.sports.ru','www.sports.ru','sports.ru'].includes(url.hostname) || !Number.isFinite(date.valueOf())) continue;
    if (!/dota[\s_-]*2|дот[аеуы]|the international|dreamleague|betboom dacha|\/dota2\//i.test(searchable)) continue;
    const spoiler = /(?:\d\s*[:–—-]\s*\d|обыгра|побед|проигра|вылетел|уступил|разгром|выигра|чемпион|покину.{0,20}турнир|прош.{0,20}финал)/i.test(title+' '+summary);
    let topic = 'other';
    if (spoiler || /турнир|матч|финал|international/i.test(searchable)) topic = 'matches';
    if (/трансфер|состав|ростер/i.test(title) && !spoiler) topic = 'teams';
    if (/патч|обновлени/i.test(title) && !spoiler) topic = 'patches';
    result.push({url:url.href,title:title.slice(0,350),summary:summary.slice(0,500),published:date.toISOString(),topic,spoiler:Number(spoiler)});
  }
  return result;
}

export async function refresh(db) {
  const response = await fetch(SOURCE, {signal:AbortSignal.timeout(12000),redirect:'error'});
  if (!response.ok) throw new Error('RSS HTTP '+response.status);
  const items = parseRss(await response.text());
  if (items.length) await db.batch(items.map(i => db.prepare(
    'INSERT INTO news (url,title,summary,published,topic,spoiler) VALUES (?,?,?,?,?,?) ON CONFLICT(url) DO UPDATE SET title=excluded.title,summary=excluded.summary,published=excluded.published,topic=excluded.topic,spoiler=excluded.spoiler'
  ).bind(i.url,i.title,i.summary,i.published,i.topic,i.spoiler)));
  return items.length;
}
