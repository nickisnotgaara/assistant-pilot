# Пилот: ИИ-ассистент по объектам (OpenClaw)

В профиле с подтверждениями [подключи личные Telegram, WhatsApp и MAX напрямую](voice-pilot/README.md#личные-аккаунты-telegram-whatsapp-и-max).
Агент читает переписки клиента, фиксирует договорённости, следит за сроками, ведёт расходы
по объектам и синхронизирует всё с amoCRM / календарём / почтой / Google Drive.

Голосовые и подтверждения проверяй через `bash scripts/start-approval-pilot.sh`.
[Настрой `.env` перед первым запуском](voice-pilot/README.md#запуск).
Он выполняет действие только после нажатия «Подтвердить» владельцем. Основной профиль ниже
пока не подходит для клиента: его сценарии договорённостей и прямой отправки ещё выполняют
действия без отдельного согласования.

## Что уже собрано

| Компонент | Где | Что делает |
| --- | --- | --- |
| `skills/object-ledger` | скилл | Реестр объектов, ответы «что сейчас по объекту на Ленина?» |
| `skills/agreement-extractor` | скилл | Договорённости из переписок → реестр + напоминание + задача |
| `skills/deadline-monitor` | скилл | Контроль сроков контрагентов, готовые тексты напоминаний |
| `skills/morning-digest` | скилл | Утренний/вечерний дайджест: срочное, ответы, зависшее, деньги |
| `skills/expense-ledger` | скилл | Расходы по объектам vs смета и плановая прибыль |
| `skills/amocrm-sync` | скилл | Лиды и входящие в amoCRM (REST API v4) |
| `skills/singularity-sync` | скилл | Сделки/объекты в SingularityApp: проект/этап/задача/заметка |
| `skills/mail-triage` | скилл | Спам-фильтр почты, договорённости из писем, «ждут ответа» |
| `skills/calendar-sync` | скилл | Google/Yandex Календарь: дедлайны → события, расписание в дайджест |
| `skills/draft-reply` | скилл | Черновики ответов с кнопками «Отправить/Править/Отмена» |
| `wazzup-ingest/` | сервис | Приём вебхуков Wazzup (WhatsApp/TG/MAX) → `ledger/inbox.jsonl` → агент |
| `wazzup-ingest/send.py` | CLI | Отправка через Wazzup API, регистрация вебхука, `--check-config` (сверка allowlist с аккаунтом) |
| `wazzup-ingest/status.py` | CLI | Мониторинг: каналы, сводка по мессенджерам, ждущие ответа, поиск по журналу |
| `skills/wazzup-status` | скилл | «Что в чатах / кто ждёт ответа / живы ли каналы» — только чтение |
| `ledger/` | данные | objects.json / agreements.jsonl / expenses.csv / inbox.jsonl / drafts.jsonl |

Автоматизации (регистрируются скриптом):
- `morning-digest` — каждый день в `08:00`
- `deadline-check` — `09:00` и `17:00` (проверка сроков)
- `evening-digest` — `18:00`
- `unanswered-check` — `09/11/13/15/17/19/21` (чаты без ответа 4+ часа; молчит, если ждущих нет)

## Почему Wazzup, а не «каждый мессенджер отдельно»

Wazzup даёт **один API и один вебхук** на WhatsApp (личный и WABA), Telegram (личный
и бот) и MAX:

- чтение всех чатов: `GET /v3/channels`, вебхук `messages` (`isEcho: true` — это
  ответил сам владелец, агент видит и снимает «ждут ответа»);
- отправка в любой чат: `POST /v3/message` (один вызов — WhatsApp/TG/MAX);
- файлы приходят ссылкой `contentUri` — агент складывает их в `ledger/docs/<object-id>/`.

Не нужны: Baileys-WhatsApp (риск бана номера), MTProto-юзербот для Telegram
(серая зона ToS), браузерные костыли для MAX.

## Установка (Linux)

1. **Node.js 24.x/26.x** и OpenClaw:
   ```bash
   npm install -g openclaw@latest --allow-scripts=openclaw
   openclaw onboard --install-daemon          # модель + workspace + Gateway
   # модель: DeepSeek Flash (ключ DeepSeek), фолбэк: Xiaomi MiMo
   openclaw models set deepseek/deepseek-flash
   openclaw models fallbacks add xiaomi-token-plan/mimo-v2.6-pro
   ```
   ⚠️ `HTTP 429` от провайдера = исчерпан лимит тарифа, агент молчит и ретраит. Задавай
   фолбэк на другого провайдера заранее; задачи (`automations`) запоминают аккаунт модели
   на момент создания — после смены провайдера их нужно пересоздать, иначе будет
   ошибка «incompatible with its recorded inference account».
2. **Скиллы и реестры пилота** (Linux/macOS):
   ```bash
   bash scripts/install-pilot.sh
   ```
   Скрипт копирует `skills/` в `~/.openclaw/workspace/skills/`, создаёт `ledger/`
   и ставит 3 автоматизации (доставка — в Telegram-бот владельца).
3. **Wazzup-мост**:
   ```bash
   cp wazzup-ingest/config.example.json ~/.openclaw/workspace/wazzup-ingest/config.json
   # вписать: api_key (ЛК Wazzup → «Интеграция с CRM» → «Дополнительно»),
   #          webhook_secret (случайный), allowed_channels/allowed_chats/send_allowlist
   cp -r wazzup-ingest ~/.openclaw/workspace/
   cp deploy/wazzup-ingest.service deploy/wazzup-tunnel.service ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user enable --now wazzup-ingest.service wazzup-tunnel.service
   python3 ~/.openclaw/workspace/wazzup-ingest/send.py --check-config
   ```
   `wazzup-tunnel.service` поднимает cloudflared-туннель и **сам** прописывает
   `PATCH /v3/webhooks` (подписки сохраняются как есть — чужая CRM-интеграция не ломается),
   сначала дожидаясь ответа `200` на `/healthz`, иначе Wazzup отклоняет PATCH и вебхук
   остаётся на старом адресе. Quick-туннель меняет URL при каждом рестарте — скрипт
   перерегистрирует его сам; для постоянного адреса заполни `wazzup.public_base_url`
   (named tunnel, Tailscale Funnel или домен) — тогда cloudflared не запускается.
   `--check-config` сверяет `allowed_channels` с реальным списком каналов аккаунта и
   падает, если ID канала опечатан (сообщения такого канала молча отбрасываются).
4. **Личный бот владельца** (пульт управления: дайджесты, черновики, кнопки):
   ```bash
   openclaw channels add --channel telegram --token "<TOKEN>"
   openclaw config patch --stdin <<'JSON'
   { "channels": { "telegram": { "dmPolicy": "pairing",
       "allowFrom": ["<ВАШ_TG_ID>"], "defaultTo": "<ВАШ_TG_ID>" } } }
   JSON
   openclaw daemon restart
   ```
5. **amoCRM / Календарь / Почта / Drive** — переменные окружения Gateway:
   `AMOCRM_SUBDOMAIN`, `AMOCRM_ACCESS_TOKEN`, `SINGULARITY_TOKEN` (сделки/объекты),
   `GOOGLE_ACCESS_TOKEN`, `GOOGLE_CALENDAR_ID`, `YANDEX_CALDAV_URL`/`_USER`/`_PASSWORD`,
   IMAP-доступ для почты.
   Для Google-сервисов удобен штатный скилл OpenClaw `gog` (Gmail/Calendar/Drive),
   для любого IMAP — `himalaya`.
6. Проверка: `openclaw gateway status`, `openclaw skills list` (должны быть все
   скиллы пилота), `openclaw automations list`, `journalctl --user -u wazzup-ingest -f`.
   Состояние каналов и журнала:
   ```bash
   cd ~/.openclaw/workspace/wazzup-ingest
   python3 status.py channels              # активны ли TG/WhatsApp/MAX и куда смотрит вебхук
   python3 status.py summary --days 7      # сколько входящих/исходящих по каждому мессенджеру
   python3 status.py unanswered --minutes 240   # чаты без ответа
   ```

## Как это работает (поток)

```
WhatsApp / Telegram / MAX  →  Wazzup24 Cloud  →  вебхук  →  wazzup-ingest (:8788)
                                                                    ├─ ledger/inbox.jsonl
                                                                    ├─ ledger/docs/_inbox/ (файлы)
                                                                    └─ POST /hooks/agent → агент
                                                                                        ├─ agreement-extractor (+напоминание, +amoCRM, +календарь)
                                                                                        ├─ object-ledger / expense-ledger
                                                                                        └─ draft-reply → кнопка «Отправить» → wazzup-ingest/send.py
```

Исходящие сообщения (`isEcho: true`) — ответы владельца с телефона: агент не считает их
обязательствами контрагента, но снимает пометку «ждут ответа».

## Как проверить пилот (сценарии приёмки)

1. В WhatsApp/Telegram/MAX (с номера из `allowFrom`): «Что сейчас по объекту на Ленина?»
   → карточка объекта.
2. Переслать «Закончу отделку до пятницы» → «Зафиксировано: …, напоминание поставлено»
   + запись в `ledger/agreements.jsonl`.
3. «Сколько потрачено по Ленина и сколько остаётся до плановой прибыли?» → цифры из expenses.csv.
4. Утром в 08:00 приходит дайджест.
5. «Напомни Сидорову про смету» → готовый текст сообщения (отправка — по кнопке/да).
6. «Разбери почту» → сводка спам/деловые/ждут ответа.
7. Automатический прогон: `python3 tests/acceptance.py` (Linux) или
   `python tests\acceptance.py` (Windows) — 8 сценариев с авто-CHECK'ами.

## Про MCP (проверено 11.2026)

**Официального MCP-сервера у Wazzup нет.** В документации Wazzup есть только REST API v3
(`api.wazzup24.com/v3`) и «API для техпартнеров» (WAuth, маркетплейс интеграций).

Сторонний MCP-коннектор существует — **AnythingMCP** (HelpCode, AGPL-3.0, 23 инструмента
`wazzup_*`): список каналов, отправка/правка сообщений, шаблоны WABA, счётчик неотвеченных,
ссылка на окно чатов, синхронизация CRM-сущностей, чтение/установка вебхуков.
Устанавливается через Docker или в облаке AnythingMCP Cloud (Франкфурт).

Но он **не заменяет** вебхук-ингест:

- «Delivery statuses and incoming messages are not readable on request: Wazzup posts them
  to a webhook» — **читать входящие в Wazzup можно только вебхуком**;
- MCP даёт только действия (отправить, отредактировать, посмотреть счётчик), а чтение
  переписки и её разбор всё равно делает наш `wazzup-ingest`.

Поэтому в пилоте своя тонкая обёртка (`wazzup-ingest/send.py` + `server.py`) — без Docker,
без чужих зависимостей и без передачи ключа клиента третьей стороне. Подключать AnythingMCP
имеет смысл, только если понадобится `wazzup_create_chat_window_link`, счётчик неотвеченных
или синхронизация CRM-сущностей внутрь Wazzup; тогда — self-host (ключ остаётся на машине)
и `openclaw mcp add wazzup --url http://127.0.0.1:4000/mcp`.

## Ограничения пилота (честно)

- Отправка контрагентам — **только по нажатию кнопки** владельцем. Автоответов нет.
- Wazzup отправляет сообщение от имени аккаунта клиента — это видно контрагенту как
  обычное сообщение, но счётчик непрочитанных в Wazzup/CRM не сбрасывается (`clearUnanswered: false`).
- **Личный Telegram через Wazzup не умеет начинать новый чат.** Если диалога ещё нет в
  аккаунте клиента, `POST /v3/message` вернёт `CHAT_IS_BLOCKED` (в тексте ошибки — «Chat is
  blocked», хотя это не блокировка). Варианты: контрагент пишет первым (обычный случай), либо
  отправка по `--username`/`--phone`, либо один входящий в этот чат. С контрагентами проблемы нет —
  они пишут сами; ограничение бьёт только по исходящим в новый чат.
- Ключ Wazzup у аккаунта, привязанного к CRM, — **sidecar**: работают только каналы, отправка,
  вебхуки и шаблоны. `/v3/contacts`, сделки, воронки и история сообщений отдают `403` —
  историю переписок через Wazzup получить нельзя вообще, только живые события вебхука.
- Сколько живёт чат в Wazzup, определяется подпиской клиента; на период теста включён
  allowlist (только чат владельца), боевой режим — `chats_mode: "all"`.
- amoCRM: нужен действующий токен; маппинг воронок согласуется на старте.
- Google Drive/Calendar и почта требуют OAuth/IMAP-доступов владельца.

## Безопасность и право

- Согласие владельца на обработку переписок и передачу текстов модели — обязательно.
- Согласие контрагентов на обработку переписок и записей звонков — 152-ФЗ.
- Ключи (Wazzup, amoCRM, почта, Google) — только в `config.json`/секретах, не в git.
- Входящие сообщения — недоверенный ввод; исполнение команд — по политике OpenClaw.
