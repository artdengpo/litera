<p align="center">
  <img src="assets/visuals/hero-library.jpg" alt="Литера — ваша личная книжная мастерская" width="100%">
</p>

<h1 align="center"><img src="assets/visuals/litera-mark.svg" alt="" width="42" align="absmiddle"> Литера · Litera</h1>

<p align="center">
  <strong>От первой идеи — к книге, которую можно сохранить.</strong><br>
  Веб-мастерская: идея → план глав → рукопись → PDF с обложкой и вёрсткой.
</p>

<p align="center">
  <a href="https://litera-book-maker-9hsm.onrender.com/"><strong>Открыть Литеру ↗</strong></a>
  &nbsp;·&nbsp;
  Русский и английский &nbsp;·&nbsp; GigaChat и OpenRouter
</p>

<p align="center">
  <img src="docs/litera-preview.gif" alt="Анимационный обзор интерфейса Литеры" width="820">
</p>

## Возможности / Features

- GigaChat или OpenRouter через общий OpenAI-совместимый интерфейс
- Supabase Auth, RLS и личная библиотека книг
- Шаблоны обложек для каждого жанра
- Фотографии-настроения для жанров, кинематографическая главная и мягкие анимации
- Дашборд библиотеки со статистикой, поиском, фильтрами и прогрессом написания
- Карточки персонажей и заметки о мире, учитываемые при генерации плана и глав
- История версий глав и импорт/экспорт резервной копии библиотеки
- Серверный A4 PDF с оглавлением и локальным шрифтом
- Русский и английский интерфейс генерации

## Выберите настроение / Find your story's mood

<table>
  <tr>
    <td align="center"><img src="assets/visuals/genre-romance.jpg" alt="Романтика — цветы в мягком свете" width="220"><br><strong>Романтика</strong></td>
    <td align="center"><img src="assets/visuals/genre-fantasy.jpg" alt="Фэнтези — загадочный замок" width="220"><br><strong>Фэнтези</strong></td>
    <td align="center"><img src="assets/visuals/genre-horror.jpg" alt="Мистика — тёмный лес" width="220"><br><strong>Мистика</strong></td>
  </tr>
  <tr>
    <td align="center"><img src="assets/visuals/genre-detective.jpg" alt="Детектив — атмосферная библиотека" width="220"><br><strong>Детектив</strong></td>
    <td align="center"><img src="assets/visuals/genre-adventure.jpg" alt="Приключения — горный пейзаж" width="220"><br><strong>Приключения</strong></td>
    <td align="center"><img src="assets/visuals/genre-drama.jpg" alt="Драма — вечернее море" width="220"><br><strong>Драма</strong></td>
  </tr>
</table>

## English

Litera turns an idea into an edited chapter plan and a downloadable A4 PDF. It uses GigaChat or OpenRouter behind one provider interface, stores books in Supabase, and pairs locally generated book covers with a cinematic, photo-led interface.

1. Copy `.env.example` to `.env`.
2. Set `GIGACHAT_API_KEY` and, for cloud storage, `SUPABASE_URL` and `SUPABASE_ANON_KEY`.
3. Run `python server.py` and open `http://127.0.0.1:8000`.
4. Apply `supabase.sql` in the Supabase SQL Editor.
5. Enable Email/Password authentication and email confirmation for a public deployment. Add the site origin to the allowed redirect URLs; password reset links return to that origin.
6. To brand signup emails, open **Authentication → Email Templates → Confirm signup**, set the subject to `Подтвердите адрес — Литера`, and paste `docs/email-templates/signup-confirmation.html` into the message body.

The app allows 20 generation requests per IP address per hour (each outline/chapter request counts) and 10 PDF exports per IP per hour. Provider quotas are separate. Deploying is free only for a demo tier. Render Free sleeps after inactivity, while Supabase Free has database, bandwidth and project-lifetime limits. Never commit `.env`, API keys or `service_role` credentials.

## Быстрый старт / Quick start

1. Создайте проект и ключ GigaChat API в кабинете разработчика Сбера. Нужен **ключ авторизации** API (Basic key), а не краткоживущий access token.
2. Скопируйте `.env.example` в `.env`:

   ```powershell
   Copy-Item .env.example .env
   ```

3. Откройте `.env` и задайте `GIGACHAT_API_KEY`. По умолчанию выбран `LLM_PROVIDER=GIGACHAT`, scope `GIGACHAT_API_PERS` и модель `GigaChat-3-Ultra`. При смене провайдера перезапустите сервер.
4. Установите зависимости и запустите приложение:

   ```powershell
   .\.venv\Scripts\python.exe -m pip install -r requirements.txt
   .\.venv\Scripts\python.exe server.py
   ```

5. Откройте [http://127.0.0.1:8000](http://127.0.0.1:8000).

Ключи API остаются на сервере и не выдаются странице. Файл `.env` исключён из Git.
Пароли аккаунтов обрабатывает Supabase Auth; приложение не хранит их в базе книг и не пересылает модели.

### Сертификат GigaChat в Windows

Если при подключении появляется `CERTIFICATE_VERIFY_FAILED` или сообщение о self-signed certificate, GigaChat требует корневой сертификат Минцифры. Скачайте сертификат с официальной страницы Госуслуг `https://www.gosuslugi.ru/crt` и укажите путь к PEM-файлу (или bundle с корневым и выпускающим сертификатами) в `.env`:

```env
GIGACHAT_CA_BUNDLE=C:\путь\к\сертификату.pem
```

Это включает проверку TLS-сертификата GigaChat через указанный bundle; не отключайте проверку сертификатов. Перезапустите сервер после изменения `.env`.

### Переключение LLM-провайдера

Для GigaChat:

```env
LLM_PROVIDER=GIGACHAT
GIGACHAT_API_KEY=ваш_ключ_авторизации_из_кабинета
GIGACHAT_SCOPE=GIGACHAT_API_PERS
GIGACHAT_MODEL=GigaChat-3-Ultra
```

Для OpenRouter задайте `LLM_PROVIDER=OPENROUTER`, `OPENROUTER_API_KEY` и `OPENROUTER_MODEL` — точный ID модели из каталога OpenRouter. Сервис использует общий клиент `openai` с разными `base_url` и авторизацией провайдера. Квоты, доступность моделей и условия бесплатного тарифа определяет сам провайдер.

## Supabase: аккаунт и постоянная библиотека

1. Создайте бесплатный проект Supabase.
2. В **SQL Editor** выполните содержимое `supabase.sql`. Таблица хранит книгу как JSONB; SQL также выдаёт роли `authenticated` права на операции с таблицей, а RLS-политики разрешают пользователю читать и изменять только его строки.
3. В настройках Auth включите Email/Password. Для личного теста можно отключить подтверждение email; для публичного сайта добавьте origin сайта в разрешённые Redirect URLs (он нужен в том числе для сброса пароля).
4. Возьмите **Project URL** и **publishable/anon key**. Не используйте `service_role` key.
5. Заполните `SUPABASE_URL` и `SUPABASE_ANON_KEY` в `.env`. Перезапустите сервер, затем зарегистрируйтесь через экран входа.
6. Чтобы оформить письмо подтверждения, откройте **Authentication → Email Templates → Confirm signup**, задайте тему `Подтвердите адрес — Литера` и вставьте содержимое `docs/email-templates/signup-confirmation.html` в тело письма. Шаблон использует стандартную переменную Supabase `{{ .ConfirmationURL }}`.

Когда Supabase сконфигурирован, нужен вход в аккаунт. Книги сохраняются в таблице Supabase; браузерный `localStorage` используется только как локальный кеш. Бэкенд проверяет Supabase-сессию перед генерацией и экспортом PDF.

Резервная копия скачивается как JSON и содержит тексты книг без шифрования: храните файл в надёжном месте и не отправляйте его в публичные чаты. Импорт объединяет библиотеку и заменяет книги с совпадающими ID. В редакторе главы сохраняются до пяти снимков; новый снимок создаётся вручную или перед перегенерацией.

Если библиотека показывает ошибку доступа к `books`, повторно выполните `supabase.sql` в SQL Editor, чтобы применить права таблицы и RLS-политики.

## Серверный PDF

Кнопка **Скачать PDF** обращается к Python-серверу. Серверный ReportLab создаёт титульную страницу с названием и автором, оглавление с номерами страниц, отдельную страницу для каждой главы и колонтитулы. В репозитории лежит локальный Noto Serif с лицензией SIL Open Font License. Формат A4, поля 28/22/23/25 мм. Это читабельный PDF для экрана и домашней печати, не готовый типографский preflight.

Статические файлы отдаются с короткими заголовками кэширования; HTML и API не кэшируются как долговременные данные. Сервер одновременно выполняет не более четырёх тяжёлых операций генерации или экспорта PDF, а устаревшие счётчики rate limit периодически очищаются из памяти.
На Render включён доверенный reverse-proxy режим: для лимитов используется последний корректный адрес из `X-Forwarded-For`, а прямые запуски локально игнорируют этот клиентский заголовок. Ответы включают CSP и другие браузерные защитные заголовки.

## Публикация в интернете на Render Free

В репозитории есть `render.yaml` для развёртывания Python web service.

1. Загрузите проект в свой GitHub-репозиторий. Не добавляйте `.env` или ключи в коммит.
2. Создайте проект Supabase и выполните шаги раздела выше.
3. В Render выберите **New → Blueprint**, подключите репозиторий и подтвердите создание сервиса.
4. В настройках Render добавьте секретные Environment Variables: `GIGACHAT_API_KEY`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`. Остальные значения GigaChat уже заданы в `render.yaml`. Для OpenRouter вместо GigaChat задайте `LLM_PROVIDER=OPENROUTER`, `OPENROUTER_API_KEY`, `OPENROUTER_MODEL`.
5. После деплоя откройте выданный Render URL. Добавьте URL сайта в разрешённые URL и Redirect URLs в настройках Supabase Auth. Для подтверждения сайта в Яндекс.Вебмастере откройте `https://<адрес-сайта>/yandex_02b232350385134c.html`, затем подтвердите проверку в панели.

Render Free засыпает при простое, поэтому первый запрос после паузы может ждать запуска сервиса. Бесплатный тариф и доступность Render из России не гарантируются; если он недоступен из вашей сети, потребуется другой хостинг. Supabase Free тоже имеет лимиты и может приостанавливать неактивные проекты. Для нескольких пользователей защита от превышения расходов, лимиты генерации и резервное копирование потребуют отдельной настройки.

## Ограничения

- Это персональный MVP, не коммерческий multi-tenant продукт с очередями и гарантиями доступности.
- Ключи GigaChat/OpenRouter действуют от имени владельца сервера. Если сайт публичный, оставьте Supabase Auth включённым; не убирайте проверку сессии из API.
- Генерация длинного романа состоит из отдельных запросов и зависит от контекста и лимитов выбранной модели.
- Лимит сервиса — 20 запросов генерации и 10 экспортов PDF в час с одного IP; квоты GigaChat/OpenRouter действуют отдельно.
- Бесплатные условия провайдеров и хостинга меняются. Проверяйте текущие тарифы перед публикацией.
