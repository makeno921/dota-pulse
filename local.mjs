import {createServer} from 'node:http';
import {readFile,mkdir} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {randomBytes} from 'node:crypto';
import worker from './worker.mjs';
import {refresh} from './rss.mjs';

export async function makeEnv(filename=':memory:') {
  const sqlite = new DatabaseSync(filename);
  sqlite.exec('PRAGMA foreign_keys=ON');
  sqlite.exec(await readFile(new URL('./schema.sql',import.meta.url),'utf8'));
  const db = {
    prepare(sql) {
      const stmt = sqlite.prepare(sql);
      const bound = args => ({
        first: async () => stmt.get(...args) ?? null,
        all: async () => ({results:stmt.all(...args)}),
        run: async () => stmt.run(...args)
      });
      return {...bound([]),bind:(...args)=>bound(args)};
    },
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const values = await Promise.all(statements.map(stmt=>stmt.run()));
        sqlite.exec('COMMIT');
        return values;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    }
  };
  const assets = new Map([
    ['/',['index.html','text/html']],
    ['/style.css',['style.css','text/css']],
    ['/app.js',['app.js','application/javascript']]
  ]);
  return {DB:db,SESSION_SECRET:process.env.SESSION_SECRET || randomBytes(32).toString('hex'),ASSETS:{
    async fetch(request) {
      const asset = assets.get(new URL(request.url).pathname);
      if (!asset) return new Response('Not found',{status:404});
      return new Response(await readFile(new URL('./public/'+asset[0],import.meta.url)),{headers:{'Content-Type':asset[1]+'; charset=utf-8','Content-Security-Policy':"default-src 'self'; object-src 'none'; frame-ancestors 'none'"}});
    }
  }};
}

if (process.argv[1] && new URL(import.meta.url).pathname.endsWith('/local.mjs') && process.argv[1].endsWith('local.mjs')) {
  await mkdir('data',{recursive:true});
  const env = await makeEnv('data/pulse.sqlite');
  const port = Number(process.env.PORT || 8080);
  const server = createServer(async (req,res) => {
    try {
      const request = new Request('http://'+req.headers.host+req.url,{method:req.method,headers:req.headers,
        ...(['GET','HEAD'].includes(req.method) ? {} : {body:req,duplex:'half'})});
      const response = await worker.fetch(request,env);
      res.writeHead(response.status,Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch { res.writeHead(500).end(); }
  });
  server.listen(port,'127.0.0.1',()=>console.log(JSON.stringify({event:'started',url:'http://127.0.0.1:'+port})));
  const update = () => refresh(env.DB).then(count=>console.log(JSON.stringify({event:'rss_import',count}))).catch(error=>console.error(JSON.stringify({event:'rss_failure',error:error.cause?.code||error.message})));
  if (!process.env.OFFLINE) {
    void update();
    setInterval(update,900000).unref();
  }
}
