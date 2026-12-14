# Разделение общего контракта, настроек и сервиса чата

[Оставшиеся модули](../module-split.md). Размеры приведены на момент планирования.

| Модуль | Код / всего | Разрез |
| ------ | ----------- | ------ |
| ✅ `packages/shared/src/index.ts` | 771 / 1849 | Разрезан чистым переносом (декларации дословно, импорты посчитаны по дереву разбора): `common.ts` (версия протокола, пределы, `Person`), `chat.ts`, `dm.ts`, `call.ts`, `presence.ts`, `registry.ts`, `voice.ts` (сигналинг mesh, гости, отказы), `http.ts` (ICE-конфиг, метрики, вход, загрузка), `events.ts` — только две карты событий; `BannedRelay` — к модерации. `index.ts` — реэкспорты соседних модулей и `export *` доменов. Самый большой домен — `chat.ts`, 387 строк вместе с комментариями. |
| ✅ `packages/shared/src/settings.ts` | 1149 / 1574 | Разрезан чистым переносом: 13 групп каталога — `settings/catalog/<группа>.ts` (105 ключей в прежнем порядке, тексты дословно), типы — `settings/spec.ts`, единицы и потолки ввода — `settings/limits.ts`, разбор адресов и масок — `net.ts`, сборка `SETTINGS` и `validateSetting` — `settings/index.ts`. Самый большой файл — `catalog/voice.ts`, 145 строк. |
| `api/gateway/chat.service.ts` | 368 / 634 | Шаг 1 ✅ — чистые функции вынесены: `chat-rows.ts` (строка базы → реплика, `isUuid`), `chat-search.ts` (`searchTerms`, `tsquery`), `reactions.ts` (`knownReaction`, `toggleReaction`). Шаг 2 ✅ — сервисы: `pins.service.ts` (`pin`/`unpin`/`count`/`list`), `mentions.service.ts` (`mentionedIn`, `peopleByFingerprint`, `candidates`, `unreadCounts`); подсказка после `@` переехала из `ChatHandlers` в `Mentions.suggest`. Остаток — лента, поиск, запись; он и есть одна причина меняться. |
