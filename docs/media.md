# Медиа: mesh, SFU, TURN

Как в relay едут звук, видео и демонстрация экрана. Сигналинг (события `join`,
`offer`, `sfu-token`, …) описан в [protocol.md §9](protocol.md#9-голосовые-комнаты);
здесь — что происходит на уровне WebRTC и где это лежит в коде.

## Два транспорта

У каждого голосового канала есть `mode` — `p2p` или `sfu`. Каналы, которые
появляются вместе с новым сервером, всегда `p2p`; у созданных вручную режим
переключает их владелец (`channel-mode`), умолчание — `spaces.defaultVoiceMode`.

```mermaid
flowchart LR
  subgraph p2p["p2p — mesh"]
    A1((A)) <--> B1((B))
    B1 <--> C1((C))
    A1 <--> C1
  end
  subgraph sfu["sfu — медиасервер"]
    A2((A)) <--> S[mediasoup]
    B2((B)) <--> S
    C2((C)) <--> S
  end
```

| | `p2p` | `sfu` |
|---|---|---|
| Путь медиа | напрямую между участниками (или через TURN) | через сервис `sfu` |
| Исходящих потоков у участника | N−1 | 1 |
| Хорошо для | 2–3 с видео, до ~6–7 только голосом | 4+ с видео |
| Нагрузка на сервер | только сигналинг | CPU; по UDP/TCP-порту на воркер из `40000–40100` |
| Нужно | ничего | `--profile sfu` и `SFU_SECRET` |
| Сервер видит медиа | нет | да — SFU расшифровывает, чтобы маршрутизировать |

Транспорт выбирает клиент по ответу `sfu-token` (web — `requestRoute` и
`enterRoom` в [`lib/voice/index.ts`](../apps/web/lib/voice/index.ts)):

- `not-sfu` → mesh;
- `{token, url}` → медиасервер;
- `unavailable` → канал `sfu`, но медиасервер не отвечает на health-чек api
  ([`sfu-health.ts`](../apps/api/src/sfu/sfu-health.ts)). Клиент остаётся в
  комнате без медиа и повторяет запрос с паузой 5 → 10 → 20 → 30 с. На mesh
  **не откатывается** (с 2.0.1): откат по одному человеку раскалывал комнату на
  два транспорта, которые друг друга не слышат.

## Клиентская архитектура

Всё голосовое на вебе — в [`apps/web/lib/voice/`](../apps/web/lib/voice/);
вход в него — [`index.ts`](../apps/web/lib/voice/index.ts) («дирижёр»). Дирижёр владеет
локальными устройствами и плитками, транспорт — соединениями. Контракт между
ними — `TransportHost` / `VoiceTransport` в
[`voice/types.ts`](../apps/web/lib/voice/types.ts).

| Файл | Что |
|---|---|
| [`index.ts`](../apps/web/lib/voice/index.ts) | вход/выход, выбор транспорта, переезд между каналами, ожидание медиасервера |
| [`voice/mic.ts`](../apps/web/lib/voice/mic.ts) | захват микрофона, шумодав/эхо/автоусиление, порог (затвор через `track.enabled`, анализатор на клоне), push-to-talk |
| [`voice/camera.ts`](../apps/web/lib/voice/camera.ts) | камера и демонстрация экрана (один видеослот), звук экрана |
| [`voice/output.ts`](../apps/web/lib/voice/output.ts) | воспроизведение, микшер громкости 0–300 %, выбор динамика, deafen |
| [`voice/speaking.ts`](../apps/web/lib/voice/speaking.ts) | индикатор «говорит» |
| [`voice/stats.ts`](../apps/web/lib/voice/stats.ts), [`quality.ts`](../apps/web/lib/voice/quality.ts) | пинг, качество связи по плиткам |
| [`voice/tiles.ts`](../apps/web/lib/voice/tiles.ts) | плитки видеосетки → [`stores/voice.ts`](../apps/web/stores/voice.ts) |
| [`voice/diag.ts`](../apps/web/lib/voice/diag.ts) | вехи звонка в серверный лог (`voice-diag`) |
| [`voice/mesh/`](../apps/web/lib/voice/mesh/) | транспорт `p2p` |
| [`voice/sfu/`](../apps/web/lib/voice/sfu/) | транспорт `sfu` (mediasoup-client, грузится по требованию) |

Перед входом [`support.ts`](../apps/web/lib/voice/support.ts) проверяет,
что в движке вообще есть `RTCPeerConnection` — в дистрибутивном WebKitGTK его нет.

### Сглаживание громкости

В веб-клиенте и десктопных оболочках «Аудио и видео» → «Сглаживание
громкости» по умолчанию включено. Переключатель действует сразу, в том числе
во время звонка. Выбор хранится на этом устройстве в `relay-voice-smoothing`.
Если хранилище недоступно, выбор действует до перезагрузки страницы.

В личных звонках, mesh и SFU каждый входящий микрофон проходит через свой
[AudioWorklet](../apps/web/lib/voice/voice-smoothing.worklet.ts) перед ползунком
громкости. Крик одного человека не приглушает остальных. Анализатор речи
получает исходный звук. Демонстрация экрана сохраняет стерео и отдельную
громкость. Захват и отправка своего микрофона не меняются.

[Компрессор](../apps/web/lib/voice/voice-dynamics.ts) измеряет RMS за 5 мс
и снижает усиление выше −25 dBFS с отношением 5 к 1. За ним стоит лимитер
с упреждением 2 мс. Его потолок −13 dBFS относится к одной дорожке до
ручного усиления. Общая громкость зависит от ползунков и суммы голосов.

Модуль загружается с самого сервера Relay. Пока он загружается, при отказе
браузера или ошибке обработки микрофон звучит напрямую через тот же ползунок
и общий выключатель звука.

### Системный звук Windows

Мост WASAPI исключает дерево процессов relay. Веб запрашивает два канала
в `screen-audio-start`, а оболочка подтверждает их в `screen-audio-format`.
Без согласования передаётся моно. При 48 кГц пакет PCM i16 LE длится 20 мс
и содержит 960 кадров по одному или два сэмпла (L/R). Микрофон остаётся моно.

## Mesh

Код — [`apps/web/lib/voice/mesh/`](../apps/web/lib/voice/mesh/). Один
`RTCPeerConnection` на каждого собеседника.

### Кто начинает

1. Новичок шлёт `join`, сервер отвечает `peers` — списком тех, кто уже в комнате.
2. Новичок создаёт соединение с каждым из списка и шлёт offer
   (`createPeer(id, name, initiator=true)` в [`mesh/index.ts`](../apps/web/lib/voice/mesh/index.ts)).
3. Старожилы получают `peer-joined` и ждут offer.

### Perfect negotiation

[`mesh/negotiation.ts`](../apps/web/lib/voice/mesh/negotiation.ts) — стандартный
паттерн W3C:

- **Роли фиксированы**: в паре `polite` та сторона, чей `socket.id`
  лексикографически меньше. При встречных offer'ах невежливая игнорирует чужой,
  вежливая делает `rollback` и отвечает.
- ICE-кандидаты, пришедшие раньше `setRemoteDescription`, буферизуются.
- Новый DTLS-отпечаток в SDP означает, что собеседник пересобрал соединение, —
  старый `pc` выбрасывается.
- Любая смена дорожек (камера, экран) — через `onnegotiationneeded`, то есть
  новый круг offer/answer.

### Дорожки и битрейт

[`mesh/senders.ts`](../apps/web/lib/voice/mesh/senders.ts), [`lib/voice/sdp.ts`](../apps/web/lib/voice/sdp.ts):

- Звук всегда. Камера и экран делят **один видеослот** — одновременно едет
  что-то одно. Звук демонстрации — отдельная аудиодорожка.
- Opus в SDP: голос (первая аудиолиния) — моно, звук демонстрации — стерео; FEC,
  `usedtx=0` (мут — это `track.enabled = false`, RTP идёт дальше, поэтому сторож
  тишины не путает мут с обрывом).
- RED ([`mesh/red.ts`](../apps/web/lib/voice/mesh/red.ts)): голосу — избыточность
  RFC 2198, каждый пакет несёт копию прошлого кадра. Только в mesh (mediasoup RED
  не знает) и только там, где браузер умеет (Chromium, WebKit; Firefox — нет,
  откат на Opus). Идёт поверх потолка голоса, ~×2 трафика голоса.
- Потолки: голос — `voice.audioBitrateKbps` (128), камера — `voice.videoBitrateKbps`
  (2500), звук экрана — 256 кбит/с. В групповом канале экран ограничен 720p
  и 4 Мбит/с на зрителя, даже когда в канале двое. В личном звонке идёт один
  слой по профилю и лимитам владельца. В SDP звонка с первых переговоров
  предусмотрено до 20 000 кбит/с. Битрейт конкретной дорожки задаёт sender.
  Для нового видеослота возможна проба H.264 до штатного offer.
- Экран уходит только тем, кто нажал «Смотреть»: зритель шлёт `screen-watch`
  ([protocol.md](protocol.md#92-события)), стример добавляет ему видеодорожку
  или снимает её. Остальным — ничего, аплинк стримера на них не тратится.

### Восстановление

Сервер соединения не чинит — это делает клиент.

- **Лестница** ([`mesh/recovery.ts`](../apps/web/lib/voice/mesh/recovery.ts)):
  `disconnected` дольше 4 с → `restartIce()`; не помогло за 7 с → пересборка
  соединения с нуля, через раз — только через TURN (`iceTransportPolicy: relay`).
  Пересборки повторяются с растущей паузой до 30 с и не прекращаются, пока
  собеседник в комнате. Вежливая сторона ждёт на 2,5 с дольше, чтобы пересобирал
  кто-то один. Пока лежит сигнальный сокет, лестница на паузе.
- **Сторож тишины** ([`mesh/silence.ts`](../apps/web/lib/voice/mesh/silence.ts)):
  соединение `connected`, а байты входящего звука не растут 8 с → та же лестница.
  Ловит «палочки горят, звука нет».
- Метрики для плиток — [`mesh/metrics.ts`](../apps/web/lib/voice/mesh/metrics.ts).

## SFU

Сервис — [`apps/sfu`](../apps/sfu) (NestJS + mediasoup), клиент —
[`apps/web/lib/voice/sfu/`](../apps/web/lib/voice/sfu/). Контракт между ними:
[`shared/src/sfu.ts`](../packages/shared/src/sfu.ts) — карта запросов (событие →
тело и ответ) и событий сервера. По ней типизированы и обработчики
[`sfu.gateway.ts`](../apps/sfu/src/gateway/sfu.gateway.ts), и `ask()` клиента
([`sfu/protocol.ts`](../apps/web/lib/voice/sfu/protocol.ts)).

### Как устроен сервис

- **Воркеры** — `SFU_WORKERS` процессов mediasoup (по умолчанию по числу ядер),
  комнаты раздаются по кругу ([`workers.service.ts`](../apps/sfu/src/media/workers.service.ts)).
  Упавший воркер роняет процесс — Docker его перезапустит.
- **Комната = один роутер.** Пустая закрывается сразу. Одновременный вход в пустую
  комнату не заводит второй роутер (`creating` в
  [`rooms.service.ts`](../apps/sfu/src/media/rooms.service.ts)).
- **Кодеки** ([`media.config.ts`](../apps/sfu/src/media/media.config.ts)): Opus
  48 кГц стерео, VP8, VP9 (profile 2), H.264 Constrained Baseline `42e033` —
  ради WebKit; уровень 5.1, чтобы аппаратному кодировщику хватило на 1440p60.
- **Транспорты** живут на `WebRtcServer` своего воркера: каждый воркер слушает
  один порт — первый свободный по порядку от `SFU_RTC_MIN_PORT`, UDP и TCP, — все
  его транспорты на нём, различаются по ICE ufrag. Порт, занятый чужим процессом
  (диапазон пересекается с эфемерными портами Linux), пропускается с
  предупреждением. Слушаем `0.0.0.0`, анонсируем `SFU_ANNOUNCED_IP` (или
  `TURN_EXTERNAL_IP`, или `SERVER_HOST`, если это IP). Воркеров не больше, чем
  портов в диапазоне: число по ядрам урезается с предупреждением, явный
  `SFU_WORKERS` сверх диапазона или сверх свободных портов — отказ на старте. В
  compose сервис в `network_mode: host`.
- **Доступ** — только по пропуску из api: `auth.token` = токен `sfu-token`,
  проверка HMAC на `SFU_SECRET` ([`apps/sfu/src/token.ts`](../apps/sfu/src/token.ts)).
  В пропуске комната, `peerId` (= `socket.id` в api), имя и флаг `listen`.
- Лимиты на участника: 6 транспортов; producer — один на роль (`source`),
  повторный `produce` той же роли заменяет прежний.

### Протокол медиасервера

Socket.io на пути `/sfu/` (Caddy проксирует на `:3100`). Все C→S — с ack
`{ok: true, …} | {ok: false, error}`.

| Направление | Событие | Payload → ack | Что |
|---|---|---|---|
| S→C | `welcome` | `{peerId, routerRtpCapabilities, peers: {peerId, name, producers}[]}` | сразу после подключения |
| S→C | `sfu-error` | `{error: 'unauthorized'}` | пропуск не прошёл, сокет закрывается |
| C→S | `create-transport` | `{direction: 'send'\|'recv'}` → `{params, direction}` | WebRTC-транспорт mediasoup |
| C→S | `connect-transport` | `{transportId, dtlsParameters}` | |
| C→S | `restart-ice` | `{transportId}` → `{iceParameters}` | |
| C→S | `close-transport` | `{transportId}` | |
| C→S | `produce` | `{transportId, kind, rtpParameters, source}` → `{id, demand?}` | `source`: `mic`, `cam`, `screen`, `screen-audio`. Слушателю — `listen-only` |
| C→S | `close-producer` | `{producerId}` | |
| S→C | `new-producer` | `{peerId, producer: {id, kind, source}}` | кто-то начал слать |
| S→C | `producer-closed` | `{peerId, producerId}` | |
| C→S | `consume` | `{transportId, producerId, rtpCapabilities}` → `{consumer}` | consumer создаётся на паузе |
| C→S | `resume` | `{consumerId}` | снять с паузы, когда клиент готов |
| C→S | `pause` | `{consumerId}` | поставить на паузу: плитку трансляции не видно (развёрнута другая) |
| C→S | `close-consumer` | `{consumerId}` | закрыть подписку на сервере — «Перестать смотреть» |
| S→C | `screen-demand` | `{producerId, needed, revision}` | только отправителю, отдельно для видео и звука экрана |
| C→S | `snapshot` | → `{peers: {peerId, name, producers}[], demand?}` | кто что шлёт сейчас; сверка после восстановленной сессии |
| C→S | `preferred-layers` | `{consumerId, spatialLayer, temporalLayer?}` | какой слой simulcast хочется |
| S→C | `consumer-layers` | `{consumerId, spatialLayer, temporalLayer}` | какой слой реально едет |
| S→C | `peer-joined` / `peer-left` | `{peerId, name}` / `{peerId}` | |

Порядок на клиенте ([`sfu/index.ts`](../apps/web/lib/voice/sfu/index.ts)):
`welcome` → `Device.load(routerRtpCapabilities)` → send- и recv-транспорты →
`produce` своих дорожек ([`sfu/publish.ts`](../apps/web/lib/voice/sfu/publish.ts)) →
`consume` каждого чужого producer'а и `resume`
([`sfu/subscribe.ts`](../apps/web/lib/voice/sfu/subscribe.ts)). Трансляцию экрана
клиент не берёт сам: на плитке кнопка «Смотреть», `consume` — по нажатию,
`close-consumer` — по «Перестать смотреть».

Для каждой дорожки экрана SFU сообщает, есть ли хотя бы одна открытая
подписка без паузы. Начальное состояние приходит в `produce`, после восстановления
сокета сверяется по массиву `snapshot.demand`. Побеждает старшая ревизия
для конкретного producer. Через 1,5 с без спроса клиент выключает кодировки
этой дорожки, при появлении зрителя сразу включает их. Превью, захват
и микрофон сохраняются. С прежним сервером отправка остаётся непрерывной.

После разговора без видео оценка доступной полосы у зрителя может остаться
ниже самого лёгкого слоя. Если через 1,2 с после `resume` у подписки simulcast
на экран ещё не было слоя, SFU [проверяет транспорт](../apps/sfu/src/media/screen-start.ts).
При RTT до 100 мс, низкой оценке полосы и отсутствии другого активного видео
он один раз за жизнь транспорта возвращает стартовую оценку 1 Мбит/с как
минимум на 500 мс. Затем восстанавливает прежний минимум, даже если просмотр
уже остановлен. Установленный потолок транспорта сохраняется.

### Кодирование

Из [`sfu/protocol.ts`](../apps/web/lib/voice/sfu/protocol.ts):

- **Камера** — simulcast в три слоя: ¼ (150 кбит/с), ½ (500 кбит/с), полный
  (до 1,8 Мбит/с, под потолком `voice.videoBitrateKbps`), `L1T3`. Маленькой
  плитке клиент просит нижний слой, развёрнутой — верхний.
- **Экран** — профиль из [`screen-profile.ts`](../apps/web/lib/voice/screen-profile.ts):
  разрешение 720p/1080p/1440p и 30/45/60 к/с выбирает стример, потолки —
  владелец (`voice.screenMaxHeight`, `voice.screenBitrateKbps`). Два слоя
  simulcast: верхний — как выбрано, нижний (запасной) — 720p под кадром от
  1080p, ниже — половина кадра. Битрейт обоих считается от того, что реально
  снимается, а не от выбора: экран бывает ниже профиля. Зритель всегда просит
  верхний, в плитке любого размера; на нижний его переводит сам медиасервер,
  когда канал зрителя верхний не тянет. Стартовая оценка канала у стримера —
  до 4 Мбит/с (`x-google-start-bitrate`, как в mesh), иначе верхний слой
  включается только секунд через десять. Предпочтение H.264 зависит от пробы реального кадра
  через MediaCapabilities. Если пробы нет, WebKit предпочитает H.264.
  При отказе публикации H.264 возможен один повтор с доступным VP8.
- **Бюджет видео** — основной поток до 8,5 Мбит/с при 1080p60
  и до 13 Мбит/с при 1440p60 в обоих режимах. Для SFU запасной слой
  добавляет до 1,5 Мбит/с (суммарно 10 и 14,5 Мбит/с соответственно).
  В личном звонке запасного слоя нет. Лимит владельца задаётся в кбит/с
  для основного потока. Плашка показывает фактическую сумму по видеослоям.
- **WebKit** (Safari, десктоп-оболочка macOS) снимает экран не выше его
  размера в точках и не чаще 30 к/с — на ретине 2560×1600 это 1280×800 при
  любых ограничениях страницы ([`engine.ts`](../apps/web/lib/voice/engine.ts)).
  Ограничение по высоте ему не передаётся, а стример видит подсказку при старте
  трансляции и пояснение во вкладке «Трансляция».
- **Телеметрия трансляции** — вехи `screen cap` (что снимает захват против
  заказанного и больше чего он не снимет вовсе — `caps`), `screen enc` (какие кодировки принял sender и отказ, если
  был), `screen tx` (каждый слой: кадр, кадры, битрейт, причина ограничения,
  оценка канала, реализация, признак энергоэффективности и мс на кадр) и `screen rx` (что доходит до зрителя и каким слоем) — в
  серверный лог через `voice-diag`, при смене картины и раз в 30 с
  ([`screen-telemetry.ts`](../apps/web/lib/voice/screen-telemetry.ts)).
- Голос — те же потолки Opus, что в mesh.
- RED в SFU нет: mediasoup не знает `audio/red`; от потерь спасает in-band FEC,
  который говорящий наращивает под худшего слушателя (см.
  [plans/voice-quality.md](plans/old/voice-quality.md#итог-разведки-2026-09-24)).

Восстановление — [`sfu/recovery.ts`](../apps/web/lib/voice/sfu/recovery.ts):
ICE-restart транспорта, при неудаче — переподключение с новым пропуском.

## ICE и TURN

ICE-серверы клиент берёт из `GET /api/config`
([`config.controller.ts`](../apps/api/src/config.controller.ts)), web —
[`lib/config.ts`](../apps/web/lib/config.ts).

- **STUN** — свой coturn на `SERVER_HOST:3478`, если он поднят, плюс STUN Google.
  `STUN_URLS` заменяет список целиком.
- **TURN** (`--profile turn`) — coturn в `network_mode: host`:
  `3478` UDP/TCP, `5349` TLS, relay-порты `49160–49200/udp`. Учётки временные
  (TURN REST API): api подписывает `<exp>:<rand>` HMAC-SHA1 на `TURN_SECRET`,
  coturn проверяет тот же секрет. Пара живёт `TURN_TTL_SECONDS` (сутки),
  `iceExpiresAt` в ответе говорит клиенту, когда перечитать конфиг
  ([`turn.ts`](../apps/api/src/turn.ts)).
- TLS-сертификат coturn берёт из тома Caddy и перечитывает его по `SIGUSR2`
  после ротации ([`infra/coturn-entrypoint.sh`](../infra/coturn-entrypoint.sh)).
- Для облачной ВМ за 1:1 NAT нужен `TURN_EXTERNAL_IP` — иначе coturn анонсирует
  внутренний адрес.

Что видит сервер: в `p2p` медиа до него не доходит вовсе (DTLS-SRTP между
участниками); TURN пересылает зашифрованные пакеты, ключей у него нет. В `sfu`
медиасервер расшифровывает поток — иначе он не может его маршрутизировать.
