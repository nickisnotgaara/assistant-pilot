---
name: singularity-sync
description: "SingularityApp (REST API v2): сделка=проект, этап=колонка канбана, срок=задача, факт=заметка. Токен из env SINGULARITY_TOKEN."
---

# Синхронизация со SingularityApp

Ведёт сделки/объекты в SingularityApp (личный планировщик). Каждая сделка — **проект**,
этап — **колонка канбана**, договорённость/срок — **задача**, факт/обещание — **заметка**.
amoCRM остаётся только под лиды/входящие (скилл `amocrm-sync`).

## Когда использовать

- Создать/обновить сделку (проект) по объекту
- Зафиксировать договорённость как задачу со сроком
- Записать факт/обещание/цитату как заметку к сделке
- Сменить этап сделки (перенос карточки по колонкам канбана)
- Ответ на «что в Singularity по объекту X?»

## Доступ (env)

| Переменная | Что это |
| --- | --- |
| `SINGULARITY_TOKEN` | Bearer-токен. ЛК SingularityApp → «Доступ к API» → «Создать токен», сущности: проект, задача, заметка, канбан |

Токен показывается **один раз** и нужен тариф Pro/Elite. Если нет — скажи владельцу, где
взять, и не продолжай. Токен в логи и ответы не выводи.

## Типовые вызовы (exec + curl)

База: `https://api.singularity-app.com/v2`. Заголовки: `Authorization: Bearer $SINGULARITY_TOKEN`,
`Content-Type: application/json`. Точные имена полей сверяй со Swagger: `https://api.singularity-app.com/v2/api`.

**Найти проект-сделку по названию:**
```bash
curl -s "https://api.singularity-app.com/v2/project?maxCount=100" \
  -H "Authorization: Bearer $SINGULARITY_TOKEN"
```

**Создать проект-сделку** (обязательное поле — `title`):
```bash
curl -s -X POST "https://api.singularity-app.com/v2/project" \
  -H "Authorization: Bearer $SINGULARITY_TOKEN" -H "Content-Type: application/json" \
  -d '{"title":"<адрес/название объекта>"}'
```

**Создать задачу-договорённость со сроком** (в проект; поле привязки к проекту — `projectId`, сверь по Swagger):
```bash
curl -s -X POST "https://api.singularity-app.com/v2/task" \
  -H "Authorization: Bearer $SINGULARITY_TOKEN" -H "Content-Type: application/json" \
  -d '{"title":"<who>: <what> (до <due>)","start":"<due ISO>","note":"источник: <source>","priority":1,"projectId":"<project_id>"}'
```

**Создать заметку-факт** (`isNote: true` — заметка вместо задачи):
```bash
curl -s -X POST "https://api.singularity-app.com/v2/task" \
  -H "Authorization: Bearer $SINGULARITY_TOKEN" -H "Content-Type: application/json" \
  -d '{"title":"<факт/обещание>","note":"источник: <source>","isNote":true,"projectId":"<project_id>"}'
```

**Список задач проекта:** `GET /v2/task?projectId=<project_id>`.

**Сменить этап** (перенос карточки по колонкам; список колонок — `GET /v2/kanban-status`):
```bash
curl -s -X POST "https://api.singularity-app.com/v2/kanban-task-status" \
  -H "Authorization: Bearer $SINGULARITY_TOKEN" -H "Content-Type: application/json" \
  -d '{"taskId":"<task_id>","statusId":"<column_id>"}'
```

## Маппинг

Веди соответствие в `ledger/objects.json` → поле `"singularity": {"project_id": "...", "kanban": {"<этап>": "<status_id>"}}`.

| Событие | Действие в SingularityApp |
| --- | --- |
| Новый объект | `POST /v2/project` (title = адрес) |
| Договорённость зафиксирована | `POST /v2/task` со сроком `start` |
| Факт/обещание без срока | `POST /v2/task` с `isNote: true` |
| Этап сменился | `POST /v2/kanban-task-status` |

## Правила

- Никогда не удаляй сущности — только создавай/обновляй.
- Идемпотентность: перед созданием задачи проверь список проекта (`GET /v2/task?projectId=...`) на совпадение `title`.
- Ошибки API показывай как есть (HTTP-код + текст ответа), без замалчивания.
- Если подключён MCP SingularityApp (`openclaw mcp add singularity --url https://mcp.singularity-app.com/mcp`), можно использовать эквивалентные MCP-инструменты вместо curl — семантика та же (проект/задача/канбан).
