# Архитектурная расчистка — план

> **Для исполнителя-агента:** обязательный навык — superpowers:subagent-driven-development
> (рекомендуется) или superpowers:executing-plans. Шаги — чекбоксы `- [ ]`.

[Фаза 1](old/one-contract.md) завершена. API, SFU и веб используют общий
контракт `@relay/shared`. Повторные объявления убраны, тесты входят в
проверку типов. Подробности — в [отчёте аудита](old/code-audit-setup.md).

Остаются модули Nest для гейтвея и явные состояния голосовой сессии.
Каждую фазу планируем подробно перед началом и вливаем в `main` отдельно.
В фазе 2 учесть типизацию событий Socket.IO в `AppServer` и `AppSocket` —
в `gateway/socket-data.ts` у обоих пока `DefaultEventsMap`.

**Смежные планы:** [code-audit.md](code-audit.md) — проход по каждому файлу
(DRY, чистый код, гонки) и детекторы в CI; [module-split.md](module-split.md) —
разрез больших модулей.

**Стек:** pnpm 9 + turbo, NestJS 11 (CommonJS, `tsc`), Next 15, vitest 2,
Postgres 18, mediasoup.

## Глобальные ограничения

- Всё — через Docker (`node:20-alpine`, репозиторий смонтирован в `/mono`).
  Хостовые `pnpm`/`node` не запускать. `pnpm install` в bind-mount виснет —
  ставить зависимости в слой образа (`relay-mono-deps`) или `--lockfile-only`.
- Протокол на проводе не меняется: `PROTOCOL_VERSION` остаётся `1`, имена
  событий и формы тел — те же. Нативные клиенты и десктоп 2.0.x продолжают
  работать с сервером после каждой фазы.
- Коммиты — на английском, conventional commits, по одному на задачу.
  Стейджить явные пути, не каталоги.
- Без релиза: фазы сливаются в `main`, версии не поднимаются (см. правила
  релиза, ловушка `:latest`).
- `pnpm lint`, `pnpm format:check`, `pnpm docs:check`,
  `pnpm turbo run typecheck test build` — зелёные после каждой задачи.
- `clients/ios` не трогаем.

### Как гонять проверки

```bash
# всё сразу, как в CI (база для тестов api — отдельным контейнером)
docker run -d --name relay-pg -e POSTGRES_USER=relay -e POSTGRES_PASSWORD=relay -e POSTGRES_DB=relay_test -p 5432:5432 postgres:18-alpine
docker run --rm -v "$PWD":/mono -w /mono -e TEST_DATABASE_URL=postgresql://relay:relay@host.docker.internal:5432/relay_test relay-mono-deps:latest sh -c 'pnpm turbo run typecheck test build'
```

Пакетно, быстрее: `-w /mono/apps/api` и `sh -c './node_modules/.bin/vitest run <файл>'`.

---

## Фаза 2 — гейтвей на модулях Nest

**Проблема.** [`signaling.gateway.ts`](../../apps/api/src/gateway/signaling.gateway.ts)
(1148 строк) получает 13 сервисов через DI и вручную в полях строит ещё ~15
объектов (`Perimeter`, `Directory`, `ChatSessions`, `VoiceSessions`,
`Presence`, `Rings`, `Mentions`, `Moderation`, 8 наборов `*Handlers`).
Порядок полей = порядок инициализации; замыкания ссылаются на поля, объявленные
ниже. Nest используется ради декораторов, а не ради DI.

**Результат.** Владельцы состояния и обработчики — провайдеры Nest в
модулях по доменам; гейтвеи — тонкие роутеры `@SubscribeMessage → handler`;
граф зависимостей виден в `*.module.ts`, а не в порядке полей.

### Ключевое решение: как раздать `server`

Сейчас все получают `() => this.server`. Вводим провайдер:

```ts
// apps/api/src/gateway/socket-server.ts
@Injectable()
export class SocketServer {
  private io?: AppServer;
  attach(io: AppServer): void { this.io = io; }
  get(): AppServer {
    if (!this.io) throw new Error('socket.io server is not attached yet');
    return this.io;
  }
}
```

Гейтвей в `afterInit(io)` делает `socketServer.attach(io)`. Все, кто брал
`() => this.server`, берут `SocketServer` через DI и зовут `.get()` — то есть
семантика «спросить в момент использования» сохраняется.

### Целевая раскладка

```
gateway/
  core.module.ts        SocketServer, Perimeter, Directory, BackgroundWork
  chat/chat.module.ts   ChatSessions, ChatHandlers, Mentions
  voice/voice.module.ts VoiceSessions, VoiceHandlers, Presence
  calls/calls.module.ts Rings, RingHandlers
  dm/dm.module.ts       DmHandlers (+ DmService)
  moderation/…          Moderation, ModerationHandlers, GuestHandlers
  admin/…               AdminHandlers
  registry/…            RegistryHandlers (+ RegistryService)
  signaling.gateway.ts  подключение/отключение + маршруты
```

Циклы, которые сейчас разрешает порядок полей (`Rings.markMissed → ChatHandlers`,
`VoiceSessions.onGraceExpired → ChatSessions`, `onVoiceChanged → Presence`),
переводятся на события: внутренняя шина (`@nestjs/event-emitter` или свой
`EventEmitter`-провайдер) с типизированными событиями `voice.left`,
`voice.changed`, `call.missed`. Это и разрывает цикл, и делает связь видимой.

### Задачи (детальный план пишется перед стартом)

1. **`SocketServer` + `CoreModule`.** Перевести `Perimeter` и `Directory` в
   провайдеры. Критерий: `gateway.testkit.ts` собирает их через
   `Test.createTestingModule`, все тесты гейтвея зелёные без правок ожиданий.
2. **Внутренняя шина событий.** Три события выше, типы в одном файле.
   Критерий: в конструкторах владельцев нет колбэков на соседей.
3. **Модули по доменам** — по одному на коммит, в порядке: registry → chat →
   dm → voice → calls → moderation → admin. Критерий для каждого: модуль
   импортируется в `AppModule`, гейтвей получает его обработчики через DI,
   тесты домена зелёные.
4. **Гейтвей-роутер.** Критерий: в `signaling.gateway.ts` нет `new`, файл
   < 400 строк, каждый `@SubscribeMessage` — одна строка делегирования.
5. **Документация** `docs/backend.md`: раздел про гейтвей описывает модули, а
   не порядок полей.

**Риски.** Тесты гейтвея завязаны на `gateway.testkit.ts` — если он строит
гейтвей через `new SignalingGateway(...)`, его переписывают первым (задача 1)
и дальше не трогают. Поведение `connectionStateRecovery` и грейса выхода
проверяется существующими `voice-sessions.test.ts` — их нельзя ослаблять.

---

## Фаза 3 — голосовая сессия как машина состояний

**Проблема.** [`lib/voice/index.ts`](../../apps/web/lib/voice/index.ts) (1155 строк) держит
~25 изменяемых переменных модуля (`room`, `transport`, `roomMode`,
`sfuMisses`, `sfuOutage`, `migration`, `splitHandled`, `settleUntil`,
`serverLostTimer`, …) — неявный автомат, переходы которого нигде не названы.
Так же устроены `voice/mic.ts`, `voice/camera.ts`, `voice/output.ts`. Именно
здесь жили гонки переключения mesh↔SFU.

**Результат.** `VoiceSession` — класс с явным состоянием и таблицей
переходов, один экземпляр на вход в комнату; UI читает состояние из
`stores/voice` через подписку; переменных уровня модуля в `lib/voice*` нет,
кроме ссылки на текущую сессию.

### Состояния

```
idle ─join→ joining ─ok→ live(mesh|sfu) ─split/outage→ migrating ─ok→ live(…)
  ▲            │fail            │leave/kick              │fail
  └────────────┴────────────────┴──────→ leaving ─done→ idle
                                 server-lost → reconnecting ─ok→ live / ─timeout→ leaving
```

Образец стиля — уже существующая `packages/shared/src/ring.ts`: чистая функция
`next(state, event) → { state, effects }`, эффекты исполняет оболочка.

### Задачи (детальный план пишется перед стартом)

1. **Чистая машина** `apps/web/lib/voice/session-machine.ts`: состояния,
   события, `next()`. Таблица переходов покрыта тестами, включая сценарии
   из `voice/switching.test.ts` и `voice/fallback.test.ts` (переносятся как
   последовательности событий). Без DOM и сокета.
2. **`VoiceSession`** — оболочка: исполняет эффекты (`openTransport`,
   `closeTransport`, `emit`, таймеры), владеет таймерами и транспортами.
   Таймеры — через инъектируемые часы, чтобы тесты не спали.
3. **Перевод `voice.ts` на `VoiceSession`** при неизменных экспортах
   (`joinVoice`, `leaveVoice`, `toggleMic`, …) — компоненты не меняются.
   Критерий: unit-тесты web и e2e (`e2e/tests`, сценарии звонка двумя людьми
   и переключения на SFU) зелёные.
4. **`mic`/`camera`/`output`** — то же, по одному на коммит: состояние в
   экземпляре, принадлежащем сессии.
5. **Живой прогон** звонка web↔web и web↔десктоп через SFU и mesh на стенде
   (e2e-стек), включая моргание сети — то, что юнитами не ловится.

**Риски.** Это код с самой богатой историей ловушек (см. `docs/media.md`).
Переписывание без изменения поведения: каждая заплатка с комментарием «почему»
в старом коде должна найти себе переход или эффект в машине — список
сверяется перед удалением старого файла.

---

## Порядок и объём

| Фаза | Зависит от | Оценка |
|---|---|---|
| 2. Модули Nest | Готовый контракт shared | 3–4 дня |
| 3. Машина голоса | — (можно параллельно с 2) | 4–6 дней |

Остальные пункты ревью (конфиг через `env.ts` с валидацией, разбор
`SocketProvider` по сторам, удаление переезда 0.x, `ANON_NAME` на сервере,
dev-compose с горячей перезагрузкой) — мелкие, делаются отдельными
задачами после фаз или попутно, если фаза их задевает.
