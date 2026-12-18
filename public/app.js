const $ = id => document.getElementById(id);
let savedView = false;
let profile = null;
let favorites = new Set();
let next = null;
let version = 0;
let news = [];
let register = false;
let debounce;
const revealed = new Set();
$('safe').checked = localStorage.getItem('pulse-safe') !== 'off';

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

function render() {
  $('list').replaceChildren();
  for (const item of news) {
    const hidden = $('safe').checked && item.spoiler && !revealed.has(item.id);
    const card = node('article','','card');
    const date = new Date(item.published).toLocaleDateString('ru-RU',{timeZone:'Europe/Moscow'});
    card.append(node('div','Кибер · '+date,'meta'),node('h3',hidden ? 'Возможен спойлер' : item.title),
      node('p',hidden ? 'Заголовок и описание скрыты.' : item.summary));
    const footer = node('footer');
    if (hidden) {
      const reveal = node('button','Показать');
      reveal.onclick = () => {revealed.add(item.id);render();};
      footer.append(reveal);
    } else {
      const link = node('a','Читать в источнике ↗');
      link.href = item.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      const track = () => fetch('/api/open/'+item.id,{method:'POST',keepalive:true}).catch(()=>{});
      link.addEventListener('click',track);
      link.addEventListener('auxclick',event=>{if(event.button===1) void track();});
      footer.append(link);
    }
    const favorite = node('button',favorites.has(item.id) ? '★' : '☆');
    favorite.setAttribute('aria-label',favorites.has(item.id) ? 'Убрать из избранного' : 'В избранное');
    favorite.onclick = async () => {
      if (!profile) return $('dialog').showModal();
      favorite.disabled = true;
      try {
        await api('favorites/'+item.id,favorites.has(item.id)?'DELETE':'PUT');
        await sync();
        if (savedView) await load(); else render();
      } catch(error) {$('status').textContent=error.message;favorite.disabled=false;}
    };
    footer.append(favorite);
    card.append(footer);
    $('list').append(card);
  }
}

async function load(append=false) {
  const request = ++version;
  $('view').textContent = savedView ? 'Избранное' : 'Последние новости';
  $('query').disabled = $('topic').disabled = savedView;
  $('more').hidden = true;
  $('status').textContent = 'Загрузка…';
  if (!append) { news=[]; render(); }
  try {
    const params = new URLSearchParams({topic:$('topic').value,q:$('query').value.trim(),offset:append ? next : 0});
    const data = await api(savedView ? 'favorites' : 'news?'+params);
    if (request !== version) return;
    next = data.next ?? null;
    news = append ? news.concat(data.items) : data.items;
    $('status').textContent = news.length ? '' : savedView ? 'В избранном пока пусто.' : 'Новости не найдены.';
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

$('feed').onclick = () => {savedView=false;void load();};
$('saved').onclick = () => {if (!profile) return $('dialog').showModal(); savedView=true;void load();};
$('account').onclick = async () => {
  if (!profile) return $('dialog').showModal();
  try {await api('logout','POST');await sync();savedView=false;await load();}
  catch(error) {$('status').textContent=error.message;}
};
$('safe').onchange = () => {localStorage.setItem('pulse-safe',$('safe').checked?'on':'off');revealed.clear();render();};
$('topic').onchange = () => void load();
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
    render();
  } catch(error) {$('auth-status').textContent=error.message;}
  finally {$('submit').disabled=false;}
};
try {await sync();} catch(error) {$('account').title=error.message;}
await load();
