---
name: singularity-sync
description: "SingularityApp через нативный MCP: сделка=проект, этап=колонка канбана, срок=задача, факт=заметка. Токен SINGULARITY_TOKEN (auth MCP)."
---

# Синхронизация со SingularityApp (MCP-first)

Ведёт сделки/объекты в SingularityApp. Каждая сделка — **проект**, этап — **колонка канбана**,
договорённость/срок — **задача**, факт/обещание — **заметка**. amoCRM остаётся под лиды
(скилл `amocrm-sync`).

Подключается через **нативный MCP** SingularityApp, не через curl.

## Подключение (один раз)

```bash
openclaw mcp add singularity --url https://mcp.singularity-app.com/mcp --header "Authorization: Bearer $SINGULARITY_TOKEN"
```

Токен тот же, что для REST: ЛК SingularityApp → «Доступ к API» → «Создать токен» (сущности:
проект, задача, заметка, канбан). Нужен тариф Pro/Elite, показывается один раз.

> Если `openclaw mcp add` не принимает `--header`, положи токен в env `SINGULARITY_TOKEN` и
> задай его в конфиге MCP (см. `openclaw mcp add --help`). Суть одна: **MCP авторизуется тем же
> токеном**, который ты собрал бы и для REST. MCP не отменяет токен — он его и использует.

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
