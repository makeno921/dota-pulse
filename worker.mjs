import {refresh} from './rss.mjs';

const encode = value => new TextEncoder().encode(value);
const hex = bytes => Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2,'0')).join('');
const unhex = value => Uint8Array.from(value.match(/../g), part => parseInt(part,16));
const cache = new Map();
const cookie = 'Path=/; HttpOnly; SameSite=Lax';
const topics = new Set(['matches','teams','patches','other']);
let nextRefresh = 0;
const headers = {'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'};
const json = (body,status=200,extra={}) => Response.json(body,{status,headers:{...headers,'Cache-Control':'no-store',...extra}});

async function passwordHash(password,salt) {
  const key = await crypto.subtle.importKey('raw',encode(password),'PBKDF2',false,['deriveBits']);
  return hex(await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt:unhex(salt),iterations:100000},key,256));
}

async function session(request,secret,value) {
  const key = await crypto.subtle.importKey('raw',encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
  if (value) {
    const data = value+'.'+(Math.floor(Date.now()/1000)+86400);
    return data+'.'+hex(await crypto.subtle.sign('HMAC',key,encode(data)));
  }
  const match = request.headers.get('Cookie')?.match(/(?:^|;\s*)pulse=(\d+)\.(\d+)\.([a-f0-9]{64})(?:;|$)/);
  if (!match || Number(match[2]) <= Date.now()/1000) return null;
  const valid = await crypto.subtle.verify('HMAC',key,unhex(match[3]),encode(match[1]+'.'+match[2]));
  return valid ? Number(match[1]) : null;
}

async function auth(request,env,url,route) {
  if (!env.SESSION_SECRET) return json({error:'Авторизация не настроена'},503);
  const db = env.DB;
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  if (route === 'logout') return json({ok:true},200,{'Set-Cookie':'pulse=; Max-Age=0; '+cookie+secure});
  const body = await request.text();
  if (body.length > 1024) return json({error:'Слишком большой запрос'},413);
  let credentials;
  try { credentials = JSON.parse(body); } catch { return json({error:'Ожидается JSON'},400); }
  const {username,password} = credentials ?? {};
  if (typeof username !== 'string' || !/^[a-zA-Z0-9_]{3,24}$/.test(username) || typeof password !== 'string' || password.length < 10 || password.length > 128) {
    return json({error:'Логин: 3–24 латинских буквы, цифры или подчёркивания. Пароль: 10–128 символов.'},400);
  }
  let user = await db.prepare('SELECT * FROM users WHERE username=?').bind(username.toLowerCase()).first();
  if (route === 'register') {
    const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
    const digest = await passwordHash(password,salt);
    user = await db.prepare('INSERT INTO users(username,password) VALUES (?,?) ON CONFLICT(username) DO NOTHING RETURNING id,username')
      .bind(username.toLowerCase(),salt+':'+digest).first();
    if (!user) return json({error:'Логин занят'},409);
  } else {
    const [salt,digest] = user?.password.split(':') ?? ['00000000000000000000000000000000',''];
    const actual = await passwordHash(password,salt);
    let difference = actual.length ^ digest.length;
    for (let i=0;i<actual.length;i++) difference |= actual.charCodeAt(i) ^ (digest.charCodeAt(i)||0);
    if (!user || difference !== 0) return json({error:'Неверный логин или пароль'},401);
  }
  const token = await session(request,env.SESSION_SECRET,user.id);
  return json({username:user.username},route === 'register' ? 201 : 200,{'Set-Cookie':'pulse='+token+'; Max-Age=86400; '+cookie+secure});
}

async function handle(request,env) {
  const url = new URL(request.url);
  const {pathname} = url;
  if (!pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
  const method = request.method;
  const origin = request.headers.get('Origin');
  if (method !== 'GET' && origin && origin !== url.origin) return json({error:'Недопустимый источник запроса'},403);
  const db = env.DB;
  if (method === 'GET' && pathname === '/api/health') {
    await db.prepare('SELECT 1').first();
    return json({status:'ok'});
  }
  if (method === 'POST' && /^\/api\/(register|login|logout)$/.test(pathname)) return auth(request,env,url,pathname.slice(5));
  if (method === 'GET' && pathname === '/api/news') {
    const topic = url.searchParams.get('topic') || '';
    const q = (url.searchParams.get('q') || '').slice(0,100);
    const offset = Number(url.searchParams.get('offset') || 0);
    if ((topic && !topics.has(topic)) || !Number.isInteger(offset) || offset < 0 || offset > 10000) return json({error:'Некорректный фильтр'},400);
    const key = topic+':'+q+':'+offset;
    const cached = cache.get(key);
    if (cached?.expires > Date.now()) return json(cached.body);
    const {results} = await db.prepare('SELECT * FROM news WHERE (? = \'\' OR topic = ?) AND (instr(title,?) > 0 OR instr(summary,?) > 0) ORDER BY published DESC,id DESC LIMIT 25 OFFSET ?')
      .bind(topic,topic,q,q,offset).all();
    const body = {items:results.slice(0,24),next:results.length === 25 ? offset+24 : null};
    if (cache.size >= 100) cache.delete(cache.keys().next().value);
    cache.set(key,{body,expires:Date.now()+60000});
    return json(body);
  }
  const user = env.SESSION_SECRET ? await session(request,env.SESSION_SECRET) : null;
  if (pathname === '/api/me' && method === 'GET') {
    const profile = user ? await db.prepare('SELECT username FROM users WHERE id=?').bind(user).first() : null;
    return json(profile ?? {username:null});
  }
  if (pathname === '/api/favorites' && method === 'GET') {
    if (!user) return json({error:'Войдите в аккаунт'},401);
    const {results} = await db.prepare('SELECT n.* FROM favorites f JOIN news n ON n.id=f.news_id WHERE f.user_id=? ORDER BY n.published DESC,n.id DESC').bind(user).all();
    return json({items:results});
  }
  const item = pathname.match(/^\/api\/(favorites|open)\/([1-9]\d{0,14})$/);
  if (item && ((item[1] === 'open' && method === 'POST') || (item[1] === 'favorites' && ['PUT','DELETE'].includes(method)))) {
    const id = Number(item[2]);
    if (item[1] === 'favorites' && !user) return json({error:'Войдите в аккаунт'},401);
    const news = await db.prepare('SELECT url FROM news WHERE id=?').bind(id).first();
    if (!news) return json({error:'Новость не найдена'},404);
    if (item[1] === 'open') await db.prepare('INSERT INTO actions(user_id,news_id) VALUES (?,?)').bind(user,id).run();
    else if (method === 'PUT') await db.prepare('INSERT OR IGNORE INTO favorites(user_id,news_id) VALUES (?,?)').bind(user,id).run();
    else await db.prepare('DELETE FROM favorites WHERE user_id=? AND news_id=?').bind(user,id).run();
    return json({ok:true});
  }
  return json({error:'Метод не найден'},404);
}

export default {
  async fetch(request,env,context) {
    if (env.RSS_ON_REQUEST === '1' && context && request.method === 'GET' &&
        new URL(request.url).pathname === '/api/news' && Date.now() >= nextRefresh) {
      nextRefresh = Date.now()+900000;
      context.waitUntil(refresh(env.DB).then(count => {
        cache.clear();
        console.log(JSON.stringify({event:'rss_import',count}));
      }).catch(error => console.error(JSON.stringify({event:'rss_failure',error:error.message}))));
    }
    try { return await handle(request,env); }
    catch (error) {
      console.error(JSON.stringify({event:'request_failed',error:error.message}));
      return json({error:'Ошибка сервера'},500);
    }
  },
  async scheduled(_event,env) {
    const count = await refresh(env.DB);
    cache.clear();
    console.log(JSON.stringify({event:'rss_import',count}));
  }
};
