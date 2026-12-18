import {test} from 'node:test';
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {makeEnv} from './local.mjs';
import {parseRss} from './rss.mjs';
import worker from './worker.mjs';

const xml = '<rss><channel><item><title><![CDATA[Команда победила 2:0 в Dota 2]]></title><link>https://cyber.sports.ru/dota2/news/1.html</link><description>Итоги турнира &amp; матча</description><pubDate>Fri, 18 Dec 2026 10:00:00 GMT</pubDate></item><item><title>Новости CS2</title><link>https://cyber.sports.ru/cs/news/1.html</link><pubDate>Fri, 18 Dec 2026 10:00:00 GMT</pubDate></item></channel></rss>';
const fixture = parseRss(xml);

test('RSS: filtering, entity decoding, spoiler detection and invalid input',()=>{
  assert.equal(fixture.length,1);
  assert.equal(fixture[0].summary,'Итоги турнира & матча');
  assert.equal(fixture[0].spoiler,1);
  assert.throws(()=>parseRss('<html/>'));
});

test('integration: health, auth, filtering, favorites, analytics, static UI',async()=>{
  const env = await makeEnv();
  const item = fixture[0];
  await env.DB.prepare('INSERT INTO news(id,url,title,summary,published,topic,spoiler) VALUES(1,?,?,?,?,?,?)')
    .bind(item.url,item.title,item.summary,item.published,item.topic,item.spoiler).run();
  const go = (path,options={})=>worker.fetch(new Request('http://localhost'+path,options),env);
  assert.equal((await go('/api/health')).status,200);
  assert.match(await (await go('/')).text(), /Без спойлеров/);
  assert.equal((await (await go('/api/news?topic=matches')).json()).items.length,1);
  assert.equal((await (await go('/api/news?topic=patches')).json()).items.length,0);
  assert.equal((await (await go('/api/news?q='+encodeURIComponent("'"))).json()).items.length,0);
  assert.equal((await go('/api/favorites')).status,401);
  const credentials = JSON.stringify({username:'tester',password:'long-test-password'});
  const account = await go('/api/register',{method:'POST',body:credentials});
  assert.equal(account.status,201);
  assert.equal((await go('/api/login',{method:'POST',body:credentials})).status,200);
  const token = account.headers.get('set-cookie');
  assert.match(token,/HttpOnly; SameSite=Lax/);
  const headers = {cookie:token.split(';')[0]};
  assert.equal((await (await go('/api/me',{headers})).json()).username,'tester');
  assert.equal((await go('/api/favorites/1',{method:'PUT',headers:{...headers,origin:'https://example.test'}})).status,403);
  for (let i=0;i<2;i++) assert.equal((await go('/api/favorites/1',{method:'PUT',headers})).status,200);
  assert.equal((await (await go('/api/favorites',{headers})).json()).items.length,1);
  assert.equal((await go('/api/open/1',{method:'POST',headers})).status,200);
  assert.equal((await env.DB.prepare('SELECT count(*) AS total FROM actions').first()).total,1);
  assert.equal((await go('/api/favorites/1',{method:'DELETE',headers})).status,200);
  assert.equal((await (await go('/api/favorites',{headers})).json()).items.length,0);
  assert.match((await go('/api/logout',{method:'POST',headers})).headers.get('set-cookie'),/Max-Age=0/);
});

test('load: 120 API requests at a concurrency of 12',async context=>{
  const env = await makeEnv();
  const durations = [];
  for (let batch=0;batch<10;batch++) {
    await Promise.all(Array.from({length:12},async()=>{
      const start = performance.now();
      const result = await worker.fetch(new Request('http://localhost/api/health'),env);
      assert.equal(result.status,200);
      durations.push(performance.now()-start);
    }));
  }
  durations.sort((a,b)=>a-b);
  context.diagnostic('120/120 HTTP 200-equivalent responses; in-process p95 '+durations[113].toFixed(2)+' ms');
});
