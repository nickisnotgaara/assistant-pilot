---
name: singularity-sync
description: "SingularityApp через нативный MCP: сделка=проект, этап=колонка канбана, срок=задача, факт=заметка. Токен SINGULARITY_TOKEN (auth MCP)."
---

# Синхронизация со SingularityApp (MCP-first)

Ведёт сделки/объекты в SingularityApp. Каждая сделка — **проект**, этап — **колонка канбана**,
договорённость/срок — **задача**, факт/обещание — **заметка**. amoCRM остаётся под лиды
(скилл `amocrm-sync`).

Подключается через **нативный MCP** SingularityApp, не через curl.

## Подключение (один раз, OAuth)

MCP SingularityApp авторизуется через **OAuth**, а не токеном из ЛК (токен «Доступ к API» —
только для REST-fallback). Нужен тариф **Pro/Elite**.

```bash
openclaw mcp add singularity --url https://mcp.singularity-app.com/mcp --auth oauth --transport streamable-http
openclaw mcp login singularity
```

`mcp login` печатает ссылку авторизации: клиент входит в SingularityApp и подтверждает доступ.
Удалённо — скопировать URL из браузера и завершить `openclaw mcp login singularity --code <code>`
(если в redirect есть `iss` — добавить `--issuer <iss>`).

⚠️ **Транспорт обязательно `streamable-http`.** Без него OpenClaw пробует SSE и получает `405`
от сервера. Если сервер уже создан:
`openclaw mcp set singularity '{"url":"https://mcp.singularity-app.com/mcp","auth":"oauth","transport":"streamable-http"}'`.

## Маппинг (семантика, не зависит от имени инструмента)

| Сущность SingularityApp | Наша сущность |
| --- | --- |
| project (проект) | объект/сделка |
| kanban-status (колонка) | этап сделки |
| task (задача) | договорённость/срок (дата = due) |
| task с `isNote` | заметка-факт/обещание |

## Действия через MCP

- Новый объект → создать проект (название = адрес).
- Договорённость → создать задачу в проекте со сроком.
- Факт без срока → создать заметку (`isNote`).
- Этап сменился → перенести карточку по колонке канбана.

Храни соответствие в `ledger/objects.json` → `"singularity": {"project_id": "...", "kanban": {"<этап>": "<status_id>"}}`.

## Fallback: REST API v2 (только если MCP не подключён)

База `https://api.singularity-app.com/v2`, заголовок `Authorization: Bearer $SINGULARITY_TOKEN`.
Swagger: `https://api.singularity-app.com/v2/api`. Ключевые эндпоинты:

- `POST /v2/project` — создать проект (`title`).
- `POST /v2/task` — задача (`title`, `start`, `note`, `priority`, `isNote`, `projectId`).
- `GET /v2/task?projectId=...` — список задач проекта.
- `POST /v2/kanban-task-status` — перенос карточки (`taskId`, `statusId`).
- `GET /v2/kanban-status` — колонки канбана.

## Правила

- Не удаляй сущности — только создавай/обновляй.
- Идемпотентность: перед созданием задачи проверь список проекта на совпадение названия.
- Ошибки показывай как есть, без замалчивания.
- Токен в логи и ответы не выводи.
