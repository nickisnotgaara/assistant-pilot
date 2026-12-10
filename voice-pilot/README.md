# Тестовый бот: голосовые и подтверждения

Бот отвечает на текст и голосовые на русском и английском. Любое действие он сначала
показывает карточкой с кнопками **Подтвердить**, **Исправить**, **Пропустить**. Пока
владелец не нажал кнопку в своей личке, ничего не создаётся и не отправляется. Профиль
работает в отдельном каталоге и не подключён к рабочим чатам.

## Что нужно

- OpenClaw 2026.11.8 или новее и установленный провайдер DeepSeek:
  `openclaw plugins install npm:@openclaw/deepseek-provider`
- `ffmpeg` с протоколом `fd` в `PATH` (проверь `ffmpeg -protocols`).
- Python 3 с `faster-whisper==1.2.1` и скачанной многоязычной моделью `small`:
  `python3 -c 'from faster_whisper.utils import download_model; download_model("small")'`
- Отдельный тестовый Telegram-бот и числовой Telegram ID единственного тестировщика.

Аудио распознаётся на машине Gateway и не уходит в сервис распознавания. В DeepSeek
уходит только текст. Модель `deepseek/deepseek-flash` через прямой API DeepSeek
соответствует [DeepSeek V4.1 Flash 1017](https://api-docs.deepseek.com/quick_start/pricing).
Голосовое ограничено 8 МиБ и двумя минутами.

## Запуск

```bash
export PILOT_VOICE_TELEGRAM_ID=12345678
export TELEGRAM_BOT_TOKEN=...
export DEEPSEEK_API_KEY=...
export OPENCLAW_GATEWAY_TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
bash scripts/start-approval-pilot.sh /абсолютный/путь/к/новому/каталогу
```

Скрипт создаёт каталог, копирует тестовый объект, подключает плагин подтверждений и
запускает Gateway на порту `18819`. Существующий Gateway не перезапускается. Остановить:
`Ctrl+C`.

## Сервисы

Действие доступно, только если настроен его сервис. Незаданные переменные оставляют
действие выключенным, и бот говорит об этом.

| Сервис | Переменные | Что подтверждается |
| --- | --- | --- |
| SingularityApp | `SINGULARITY_TOKEN` | задача, перенос, закрытие |
| Google Calendar, Gmail, Drive | `GOOGLE_ACCESS_TOKEN`, `GOOGLE_CALENDAR_ID` | событие, перенос, архивация письма, перемещение файла |
| amoCRM | `AMOCRM_SUBDOMAIN`, `AMOCRM_ACCESS_TOKEN`, `AMOCRM_ALLOWED_ROUTES` | сделка, перенос по воронке, примечание |
| Wazzup | `WAZZUP_API_KEY`, `WAZZUP_ALLOWED_ROUTES` | сообщение контрагенту |
| Mail.ru | `PILOT_MAIL_USER`, `PILOT_MAIL_PASSWORD`, `PILOT_MAIL_ARCHIVE_FOLDER` | перемещение письма в архив |

`AMOCRM_ALLOWED_ROUTES` и `WAZZUP_ALLOWED_ROUTES` — JSON-массивы. Для amoCRM:
`[{"pipelineId":10,"statusId":20}]`. Для Wazzup:
`[{"channelId":"<uuid>","chatType":"telegram","chatId":"<id>"}]`. Получатель и воронка
берутся только из этих списков.

Реестр объекта (договорённости, расходы, напоминания, ежедневная сводка) работает без
внешних сервисов. Счета и письма не считаются оплатой: расход сначала записывается как
согласованный, а оплата подтверждается отдельной карточкой.

## Проверка в чате

1. Скажи: «Что сейчас по Ленина?» Бот показывает расшифровку и карточку тестового объекта.
2. Скажи: “What's the status of the apartment renovation?” Бот отвечает по-английски.
3. Скажи: «Напомни завтра в десять запросить смету у электрика». Бот пришлёт карточку.
   Нажми **Пропустить**: ничего не создаётся. Попроси ещё раз и нажми **Подтвердить**:
   появится номер записи.
4. Напиши «да» или «подтверждаю» вместо кнопки. Запись не создаётся.

## Автопроверки

```bash
node --test tests/test_approvals.mjs tests/test_pilot_chat.mjs tests/test_pilot_notices.mjs \
  tests/test_local_actions.mjs tests/test_remote_actions.mjs
python3 -m unittest discover -s tests -p 'test_*.py'
python3 tests/voice_readonly.py
python3 tests/voice_approval_e2e.py
```

`voice_approval_e2e.py` поднимает OpenClaw с локальной заглушкой Telegram и модели. Он
проверяет, что карточка доставлена, чужое нажатие и пропуск ничего не записали, а одно
нажатие владельца создало ровно одну запись.

## Что не проверено

- Живой диалог с DeepSeek, настоящий Telegram-бот и реальные аккаунты сервисов.
- Качество распознавания русской речи: модель `small` ошибается на коротких и
  синтетических фразах. Перед показом клиенту проверь на его голосовых.
