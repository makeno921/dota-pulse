# Драфт

RSS-агрегатор новостей Dota 2 команды № 4 «Старые Боги». Бэкенд работает на Python 3.12 и Flask, интерфейс на JavaScript, HTML и CSS, данные хранятся в PostgreSQL.

- **Досье команды** — хронология публикаций с упоминанием выбранного клуба.
- **Трансферный радар** — новости о переходах и составах. Пометки основаны на словах источника: «Официальное сообщение», «Слух или сообщение СМИ», «Статус не указан».
- **Пульс недели** — статистика упоминаний команд и рубрик за последние семь дней по сохранённой ленте. Одна публикация может учитываться у нескольких команд.

Источники — [RSS Кибера на Sports.ru](https://cyber.sports.ru/rss/topnews.xml) и [RSS Dota2.ru](https://dota2.ru/news/rss/). Импорт запускается в фоне при посещении главной или запросе новостей с интервалом до одного запуска в 15 минут на процесс. Если источник недоступен, приложение продолжает показывать ранее загруженные публикации.

## Запуск в PowerShell

Установите Python 3.12 и обеспечьте доступ к PostgreSQL 16. Откройте каталог с файлом `app.py`.

Если нужен новый локальный PostgreSQL и установлен Docker:

```powershell
$env:POSTGRES_PASSWORD = "draft-local-password"
docker compose up -d --wait db
$env:DATABASE_URL = "postgresql://draft:draft-local-password@127.0.0.1:5432/draft"
```

Для уже работающего PostgreSQL создайте пустую базу и задайте собственный `DATABASE_URL`. Приложение применит `schema.postgres.sql` при запуске. Специальные символы в логине и пароле должны быть закодированы для URL.

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe app.py
```

Откройте [сайт](http://127.0.0.1:8080/) или [проверьте API](http://127.0.0.1:8080/api/health). Если порт занят, задайте `$env:PORT = "8081"` в том же терминале и перезапустите приложение. При первом запуске дождитесь сообщения `rss_import`, затем обновите страницу.

Чтобы сессии сохранялись между перезапусками, задайте постоянный случайный `SESSION_SECRET`. При `OFFLINE=1` фоновый импорт отключён.

## Методы API

| Метод | Путь | Назначение |
|---|---|---|
| GET | /api/health | Проверка PostgreSQL и обработчика |
| GET | /api/news | Лента и досье. Параметры `q`, `team`, `topic`, `offset` |
| GET | /api/teams | Справочник команд |
| GET | /api/transfers | Радар. Параметры `team`, `status`, `q`, `offset` |
| GET | /api/pulse | Число публикаций и упоминаний за 7 дней |
| POST | /api/register | Регистрация. JSON `username` и `password` |
| POST | /api/login | Вход. JSON `username` и `password` |
| POST | /api/logout | Выход |
| GET | /api/me | Имя вошедшего пользователя |
| GET | /api/favorites | Чтение избранного |
| PUT | /api/favorites/{id} | Сохранение статьи |
| DELETE | /api/favorites/{id} | Удаление сохранения |
| POST | /api/open/{id} | Запись перехода к оригиналу |

## Бесплатный деплой

1. Создайте проект PostgreSQL на [Neon](https://neon.com/docs/introduction/plans) на тарифе Free. Скопируйте строку подключения с `sslmode=require`.
2. Откройте [Render](https://dashboard.render.com/), выберите **New → Blueprint** и подключите этот GitHub-репозиторий. `render.yaml` задаёт бесплатный Python Web Service, Gunicorn, HTTPS-флаг, случайный секрет сессии и проверку здоровья. Введите строку Neon в переменную `DATABASE_URL`.
3. Проверьте адрес Render, `/api/health` и `/api/news`. Сервис бесплатного тарифа может засыпать в простое и открываться с задержкой первого запроса.
4. В GitHub Actions добавьте переменную `SITE_URL` с адресом Render. CI проверяет приложение на PostgreSQL 16, Render применяет новые коммиты после успешных проверок, workflow Deploy проверяет доступность сайта и API.

## Тестирование

Установите зависимости из `requirements-dev.txt`, задайте `TEST_DATABASE_URL` для тестовой PostgreSQL и выполните `python -m pytest -q`. Интеграционный тест создаёт изолированную временную схему и удаляет её после завершения. Прогон проверяет XML, статусы радара, три раздела, вход, избранное, регистрацию событий и 120 запросов.
