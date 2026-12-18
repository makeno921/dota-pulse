const $ = id => document.getElementById(id);
const featureIds = ['dossier','transfers','pulse'];
const views = {feed:'Последние новости',dossier:'Досье команды',transfers:'Трансферный радар',
  pulse:'Пульс недели',saved:'Избранное'};
const topics = {matches:'Турниры',patches:'Патчи',teams:'Составы',other:'Другое'};
const transferLabels = {official:'Официальное сообщение',reported:'Слух или сообщение СМИ',unspecified:'Статус не указан'};
const knownTeams = new Map();
let view = 'feed';
let profile = null;
let favorites = new Set();
let next = null;
let version = 0;
let news = [];
let register = false;
let debounce;

async function api(path,method='GET',body) {
  const response = await fetch('/api/'+path,{method,headers:body ? {'Content-Type':'application/json'} : {},
    body:body ? JSON.stringify(body) : undefined});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function node(tag,text,className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function showView(target,{team,topic}={}) {
  clearTimeout(debounce);
  if (target !== view || team || topic) {
    $('query').value='';
    $('topic').value=topic || '';
    $('transfer-status').value='';
  }
  view=target;
  if (team) $('team').value=team;
  for (const id of featureIds) $(id).setAttribute('aria-pressed',String(id===view));
  $('query').hidden = !['feed','dossier','transfers'].includes(view);
  $('topic').hidden = !['feed','dossier'].includes(view);
  $('team').hidden = !['dossier','transfers'].includes(view);
  $('transfer-status').hidden = view !== 'transfers';
  if (view === 'dossier' && !$('team').value && $('team').options.length>1) $('team').selectedIndex=1;
  void load();
}

async function populateTeams() {
  for (const team of (await api('teams')).items) knownTeams.set(team.id,team.name);
  $('team').add(new Option('Все команды',''));
  for (const [id,name] of knownTeams) $('team').add(new Option(name,id));
}

function render() {
  $('list').replaceChildren();
  $('list').className=view==='dossier'?'timeline':'grid';
  for (const item of news) {
    const card = node('article','','card');
    const date = new Date(item.published).toLocaleDateString('ru-RU',{timeZone:'Europe/Moscow'});
    const source = new URL(item.url).hostname.endsWith('dota2.ru') ? 'Dota2.ru' : 'Кибер';
    card.append(node('div',date+' · '+source+' · '+topics[item.topic],'meta'));
    if (view==='transfers') card.append(node('span',transferLabels[item.transfer_status],'tag'));
    card.append(node('h3',item.title),node('p',item.summary));
    if (item.teams?.length && view!=='dossier') {
      const tags=node('div','','tags');
      for (const id of item.teams) {
        const tag=node('button',knownTeams.get(id)||id,'tag');
        tag.onclick=()=>showView('dossier',{team:id});
        tags.append(tag);
      }
      card.append(tags);
    }
    const footer = node('footer');
    const link = node('a','Читать в источнике ↗');
    link.href = item.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    const track = () => fetch('/api/open/'+item.id,{method:'POST',keepalive:true}).catch(()=>{});
    link.addEventListener('click',track);
    link.addEventListener('auxclick',event=>{if(event.button===1) void track();});
    footer.append(link);
    const favorite = node('button',favorites.has(item.id) ? '★' : '☆');
    favorite.setAttribute('aria-label',favorites.has(item.id) ? 'Убрать из избранного' : 'В избранное');
    favorite.onclick = async () => {
      if (!profile) return $('dialog').showModal();
      favorite.disabled = true;
      try {
        await api('favorites/'+item.id,favorites.has(item.id)?'DELETE':'PUT');
        await sync();
        if (view==='saved') await load(); else render();
      } catch(error) {$('status').textContent=error.message;favorite.disabled=false;}
    };
    footer.append(favorite);
    card.append(footer);
    $('list').append(card);
  }
}

function renderPulse(data) {
  $('list').replaceChildren();
  $('list').className='pulse-grid';
  $('status').textContent='Публикаций за '+data.days+' дней: '+data.total;
  for (const [title,entries,select] of [
    ['Команды по числу упоминаний',data.teams,entry=>showView('dossier',{team:entry.id})],
    ['Рубрики по числу публикаций',data.topics,entry=>showView('feed',{topic:entry.id})]
  ]) {
    const panel=node('section','','card');
    panel.append(node('h3',title));
    if (!entries.length) panel.append(node('p','За этот период данных пока нет.'));
    const list=node('ol','','rank');
    for (const entry of entries) {
      const row=node('li');
      const button=node('button',entry.name || topics[entry.id]);
      button.onclick=()=>select(entry);
      row.append(button,node('span',String(entry.count)));
      list.append(row);
    }
    panel.append(list);
    $('list').append(panel);
  }
}

async function load(append=false) {
  const request = ++version;
  $('view').textContent = view==='dossier' && $('team').value ?
    views[view]+' · '+knownTeams.get($('team').value) : views[view];
  $('more').hidden = true;
  $('status').textContent = 'Загрузка…';
  if (!append) { news=[]; render(); }
  try {
    if (view==='pulse') {
      const data=await api('pulse');
      if (request===version) renderPulse(data);
      return;
    }
    const params = new URLSearchParams({q:$('query').value.trim(),offset:append ? next : 0});
    if (view==='feed' || view==='dossier') params.set('topic',$('topic').value);
    if (view==='dossier' || view==='transfers') params.set('team',$('team').value);
    if (view==='transfers') params.set('status',$('transfer-status').value);
    const endpoint={saved:'favorites',transfers:'transfers?'+params}[view] || 'news?'+params;
    const data = await api(endpoint);
    if (request !== version) return;
    next = data.next ?? null;
    news = append ? news.concat(data.items) : data.items;
    $('status').textContent = news.length ? '' : view==='saved' ? 'В избранном пока пусто.' :
      view==='transfers' ? 'Сообщений о составах по этим фильтрам пока нет.' : 'Новости не найдены.';
    $('more').hidden = next === null;
    render();
  } catch (error) {
    if (request === version) $('status').textContent = error.message;
  }
}

async function sync() {
  profile = (await api('me')).username;
  favorites = new Set(profile ? (await api('favorites')).items.map(item=>item.id) : []);
  $('account').textContent = profile ? 'Выйти' : 'Войти';
}

$('feed').onclick = () => showView('feed');
for (const id of featureIds) $(id).onclick=()=>showView(id);
$('saved').onclick = () => {if (!profile) return $('dialog').showModal(); showView('saved');};
$('account').onclick = async () => {
  if (!profile) return $('dialog').showModal();
  try {await api('logout','POST');await sync();showView('feed');}
  catch(error) {$('status').textContent=error.message;}
};
for (const id of ['team','topic','transfer-status']) $(id).onchange=()=>void load();
$('query').oninput = () => {clearTimeout(debounce);debounce=setTimeout(()=>void load(),250);};
$('more').onclick = () => void load(true);
document.querySelector('.close').onclick = () => $('dialog').close();
$('toggle').onclick = () => {
  register = !register;
  $('auth-title').textContent = register ? 'Регистрация' : 'Вход';
  $('submit').textContent = register ? 'Зарегистрироваться' : 'Войти';
  $('toggle').textContent = register ? 'Уже есть аккаунт' : 'Создать аккаунт';
  $('auth').elements.password.autocomplete = register ? 'new-password' : 'current-password';
  $('auth-status').textContent = '';
};
$('auth').onsubmit = async event => {
  event.preventDefault();
  $('submit').disabled=true;
  try {
    await api(register?'register':'login','POST',Object.fromEntries(new FormData(event.currentTarget)));
    await sync();
    $('auth').reset();
    $('auth-status').textContent='';
    $('dialog').close();
    if (view!=='pulse') render();
  } catch(error) {$('auth-status').textContent=error.message;}
  finally {$('submit').disabled=false;}
};
const setup=await Promise.allSettled([populateTeams(),sync()]);
if (setup[1].status==='rejected') $('account').title=setup[1].reason.message;
await load();
