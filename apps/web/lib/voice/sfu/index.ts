'use client';

import type {
  SfuAck,
  SfuConsumerLayers,
  SfuProducerInfo,
  SfuScreenDemand,
  SfuSource,
} from '@relay/shared';
import { Device } from 'mediasoup-client';
import type { Transport } from 'mediasoup-client/types';
import { io, type Socket } from 'socket.io-client';
import { tx } from '@/lib/i18n';
import type { TransportHost, VoiceTransport } from '../types';
import { SignalingError, type Requests, type WelcomePayload } from './protocol';
import { createPublisher } from './publish';
import { createMetrics } from './metrics';
import { createLadder } from './recovery';
import { createSubscriber } from './subscribe';

/**
 * SFU-транспорт: своё медиа уходит на медиасервер ОДИН раз, он раздаёт его
 * остальным. Аплинк участника — константа, сколько бы людей ни было в канале;
 * это и есть то, чего mesh не может дать на 4+ с видео (docs/plans/old/sfu.md).
 *
 * Второй транспорт под тем же `VoiceTransport`, что и mesh. Устройства, гейт
 * микрофона, микшер входящего звука и плитки — по-прежнему у дирижёра
 * (`lib/voice/index.ts`), сюда они попадают только через `TransportHost`. Отсюда и
 * главное свойство: плитки и микшер не замечают, каким транспортом пришёл звук.
 *
 * Сигналинг — отдельный socket.io на путь `/sfu/`, рядом с основным сокетом
 * api. Пропуск (короткоживущий токен) выдаёт api, см. `apps/sfu/src/token.ts`.
 */

/**
 * WebView-обёртки прячутся из UA: WKWebView (десктоп на macOS) не пишет туда ни
 * `Safari`, ни `Chrome`, и автоопределение mediasoup-client честно отвечает
 * «device not supported» — мгновенный отказ медиасервера, хотя движок — тот же WebKit
 * с полноценным WebRTC. Ловим ровно этот случай и явно просим handler Safari.
 * Остальные ошибки не наши — пробрасываем.
 */
function createDevice(): Device {
  try {
    return new Device();
  } catch (err) {
    const webkit =
      /AppleWebKit\//.test(navigator.userAgent) && typeof RTCRtpTransceiver !== 'undefined';
    if ((err as Error)?.name === 'UnsupportedError' && webkit) {
      console.warn('[sfu] UA не распознан, но движок WebKit — берём handler Safari12');
      return new Device({ handlerName: 'Safari12' });
    }
    throw err;
  }
}

export function createSfuTransport(host: TransportHost): VoiceTransport {
  let sock: Socket | null = null;
  let device: Device | null = null;
  let sendTransport: Transport | null = null;
  let recvTransport: Transport | null = null;
  // Идёт ступень 2: она сама публикует и подписывается заново, и сверка после
  // обрыва поверх неё только наплодила бы дубли (см. `resync`).
  let rebuilding: Socket | null = null;

  // Свои дорожки живут отдельным предметом: их заводит, подменяет и закрывает
  // только он, а транспорт спрашивает у нас — лестница его пересобирает.
  const publisher = createPublisher({
    host,
    sendTransport: () => sendTransport,
    device: () => device,
    ask,
  });

  // Чужие дорожки и витрина — второй предмет. Надпись на плитке он снимает по
  // нашей связи с сервером, поэтому спрашивает её у нас (см. Б2 в плане).
  const subscriber = createSubscriber({
    host,
    recvTransport: () => recvTransport,
    device: () => device,
    ask,
    linked: () => ladder.isUp() && !mediaBroken(),
  });

  // Лестница восстановления — третий предмет. Своё состояние (ступень, три
  // сторожа, «встали» и «сдались») она держит сама, а ступени получает отсюда:
  // чинить связь умеем только мы, знать, когда и в каком порядке, — только она.
  const ladder = createLadder({
    host,
    broken: mediaBroken,
    hasSocket: () => sock !== null,
    socketConnected: () => sock?.connected === true,
    restartIce,
    rebuild: rebuildTransports,
    tellTiles,
  });

  // Цифры о звонке — четвёртый предмет: пинг, палочки, аплинк и сторож тишины.
  // Все они читают один и тот же снимок статистики за тик.
  const metrics = createMetrics({
    host,
    subscriber,
    ask,
    transports: () => [recvTransport, sendTransport],
    uplink: () => publisher.uplink(),
    screenSend: () => publisher.screenSend(),
    screenIdle: publisher.screenIdle,
    broken: mediaBroken,
    isUp: ladder.isUp,
    gaveUp: ladder.gaveUp,
    restartIce,
    rebuild: rebuildTransports,
  });

  // Закрытие и перезагрузка вкладки для сервера выглядят как обрыв сети, а
  // обрыв он держит, ожидая возврата, — и у остальных висела бы замёрзшая
  // плитка. Прощаемся явно: такой уход сервер снимает сразу.
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', () => sock?.disconnect());
  }

  /** Запрос с ack. Ошибку не глотаем — возвращаем `null` и пишем в консоль. */
  function ask<E extends keyof Requests>(
    event: E,
    payload: Requests[E][0],
    onError?: (reason: string) => void,
  ): Promise<({ ok: true } & Requests[E][1]) | null> {
    const s = sock;
    if (!s) return Promise.resolve(null);
    return new Promise((resolve) => {
      s.timeout(10_000).emit(event, payload, (err: unknown, res: SfuAck<Requests[E][1]>) => {
        if (err || !res || !res.ok) {
          const reason =
            !err && res && !res.ok ? res.error : s.connected ? 'timeout' : 'disconnected';
          console.warn(`[sfu] ${event} failed:`, reason);
          onError?.(reason);
          resolve(null);
          return;
        }
        resolve(res);
      });
    });
  }

  // ── Установка соединения ──────────────────────────────────────────────

  /** Создаёт транспорт нужного направления и вешает на него обработчики. */
  async function openTransport(direction: 'send' | 'recv'): Promise<Transport | null> {
    const dev = device;
    if (!dev) return null;
    const res = await ask('create-transport', { direction });
    if (!res || dev !== device) return null;
    let transport: Transport;
    try {
      transport =
        direction === 'send'
          ? dev.createSendTransport(res.params)
          : dev.createRecvTransport(res.params);
    } catch (error) {
      void ask('close-transport', { transportId: res.params.id });
      throw error;
    }

    function signalingFailure(reason: string) {
      if (reason === 'produce-failed') return new Error(reason);
      if (reason === 'listen-only' || reason === 'bad-kind' || reason === 'bad-source')
        return new SignalingError(reason, 'reject');
      // При обрыве сокета публикации восстановит resync. При таймауте
      // на живом сокете события connect уже не дождёмся.
      if (
        (transport === sendTransport || transport === recvTransport) &&
        sock?.connected &&
        reason !== 'disconnected'
      ) {
        ladder.giveUp(ladder.isUp() ? 'lost' : 'setup');
      }
      return new SignalingError(reason, 'recover');
    }
    transport.on('connect', ({ dtlsParameters }, done, fail) => {
      let reason = 'disconnected';
      void ask(
        'connect-transport',
        { transportId: transport.id, dtlsParameters },
        (error) => (reason = error),
      ).then((ok) => (ok ? done() : fail(signalingFailure(reason))));
    });

    if (direction === 'send') {
      transport.on('produce', ({ kind, rtpParameters, appData }, done, fail) => {
        let reason = 'disconnected';
        void ask(
          'produce',
          {
            transportId: transport.id,
            kind,
            rtpParameters,
            source: (appData as { source?: SfuSource }).source,
          },
          (error) => (reason = error),
        ).then((res) => {
          if (sendTransport !== transport || transport.closed)
            return fail(new SignalingError('closed', 'recover'));
          if (!res) return fail(signalingFailure(reason));
          if (res.demand) publisher.setDemand(res.demand);
          done({ id: res.id });
        });
      });
    }

    transport.on('connectionstatechange', (state) => {
      // Лестница одна на все сессии, а транспорты у каждой свои. Мёртвый
      // транспорт прошлой сессии, доложив «failed» с опозданием, поднял бы
      // надпись «переподключение» над исправной связью нынешней — и снять её
      // было бы некому: её снимает только `connected` от текущих транспортов.
      if (transport !== sendTransport && transport !== recvTransport) return;
      ladder.transportState(direction, state);
    });

    return transport;
  }

  function closeTransport(transport: Transport) {
    void ask('close-transport', { transportId: transport.id });
    transport.close();
  }

  // Делаем пару доступной только целиком. Если приём не создался,
  // закрываем уже выделенную отправку на обеих сторонах той же сессии.
  async function openPair() {
    const session = sock;
    const send = await openTransport('send');
    if (!send) throw new Error('no send transport');
    let recv: Transport | null = null;
    try {
      if (session !== sock) return;
      recv = await openTransport('recv');
      if (!recv) throw new Error('no recv transport');
      if (session !== sock) return;
      sendTransport = send;
      recvTransport = recv;
    } finally {
      if (session !== sock) {
        send.close();
        recv?.close();
      } else if (!recv) closeTransport(send);
    }
  }

  /**
   * Всё, что нужно отдать наружу сразу после подключения. Микрофон у нас есть,
   * а уехать не смог — это не мелочь, а весь смысл звонка: такой заход — отказ,
   * и дирижёр переподключит нас заново, а не оставит тишину с зелёной надписью
   * «подключено».
   *
   * Сессия — это сокет, на котором пришёл `welcome`. После каждого ожидания
   * сверяемся с ним: пока мы ждали, транспорт могли разобрать (переезд,
   * выход, реконнект) и даже поднять заново. Недоделанный вход прошлой сессии
   * иначе писал бы свои транспорты поверх новых, а свой отказ — в лестницу
   * новой: `giveUp` ставил ей «уже сдались», и следующая сессия оставалась без
   * сторожа входа и без лестницы. Отсюда в логах «setup failed no transports»
   * уже после ухода с медиасервера.
   */
  async function onWelcome(payload: WelcomePayload) {
    const session = sock;
    const stale = () => sock !== session;
    try {
      queuePeers(payload.peers);
      device = createDevice();
      await device.load({ routerRtpCapabilities: payload.routerRtpCapabilities });
      if (stale()) return;
      await openPair();
      if (stale()) return;
      // Микрофон не уехал — считаем это несостоявшимся входом, как и мёртвый
      // транспорт. Раньше такой заход молча заканчивался «подключено» и
      // полной тишиной.
      const published = await publisher.publishLocal();
      if (stale() || ladder.gaveUp()) return;
      if (!published) throw new Error('mic not published');
      // Вход состоялся ЗДЕСЬ: транспорты стоят, своё медиа уехало — нас уже
      // слышно. Подписки на чужие дорожки идут следом и в счёт входа не идут:
      // каждая — отдельный запрос с ответом (до 10 с ожидания), и в людной
      // комнате их сумма легко перебирала сторож входа. Сторож срабатывал на
      // полностью исправном соединении и рвал весь звонок.
      ladder.markUp();
      // Число своих дорожек — в ту же веху: «встал» без единой из них и есть тот
      // самый немой заход, и по логу это должно читаться одной строкой.
      host.diag('sfu up', `peers=${payload.peers.length} tracks=${publisher.count()}`);
      host.transportUp();
      // Успевший прийти до `welcome` в его снимке комнаты не значится — снять
      // надпись с его плитки больше некому.
      for (const peerId of subscriber.peerIds()) subscriber.sayTileState(peerId);
      await subscriber.drainPending();
    } catch (err) {
      // Отказ разобранной сессии — не наш: сказать о нём значит уронить ту,
      // что живёт сейчас (см. выше).
      if (stale()) return;
      console.error('[sfu] setup failed:', err);
      host.diag('sfu setup failed', String((err as Error)?.message ?? err));
      // Упало ДО того, как мы встали, — несостоявшийся вход; после — потеря
      // уже идущего звонка. Лечится одинаково: дирижёр переподключает нас к
      // медиасерверу заново.
      ladder.giveUp(ladder.isUp() ? 'lost' : 'setup');
    }
  }

  // ── Ступени лестницы ──────────────────────────────────────────────────
  //
  // Когда их звать, решает `recovery.ts`; здесь — чем именно чинить.

  function mediaBroken(): boolean {
    return [sendTransport, recvTransport].some(
      (t) => t && (t.connectionState === 'failed' || t.connectionState === 'disconnected'),
    );
  }

  /**
   * Что видно на плитках, пока лестница идёт: надпись и погашенные палочки.
   * Транспорт у медиасервера один на всех, поэтому и надпись на всех сразу:
   * развалился он, а не связь с кем-то одним.
   *
   * Раньше вся лестница шла молча. Тоста на ступенях нет намеренно (они длятся
   * секунды и чаще всего кончаются успехом), `setStatus` в этой части
   * приложения не показывает никто — статус читает только гостевая сцена, — и
   * человек оставался с неподвижными плитками, без звука и без единого слова о
   * том, что происходит. В mesh это есть с самого начала (handleStateChange), и
   * разница между транспортами тут была не решением, а недосмотром.
   */
  function tellTiles(broken: boolean) {
    if (broken) metrics.dim();
    subscriber.sayAll(broken ? 'reconnecting' : 'settled');
  }

  /** Ступень 1: переизбрать ICE, не трогая дорожки. Лечит смену сетевого пути. */
  async function restartIce() {
    for (const transport of [sendTransport, recvTransport]) {
      if (!transport) continue;
      const res = await ask('restart-ice', {
        transportId: transport.id,
      });
      if (!res) continue;
      await transport.restartIce({ iceParameters: res.iceParameters }).catch((err) => {
        console.warn('[sfu] restartIce failed:', err);
      });
    }
  }

  /**
   * Ступень 2: выбросить транспорты и построить заново поверх того же сокета.
   * Свои дорожки и подписки поднимаем сами; чужие плитки при этом не трогаем —
   * с точки зрения витрины никто никуда не уходил.
   */
  async function rebuildTransports() {
    const session = sock;
    if (!session || rebuilding === session) return;
    rebuilding = session;
    try {
      await rebuildNow(session);
    } catch (err) {
      if (session !== sock) return;
      host.diag('sfu rebuild failed', String(err));
      ladder.giveUp('lost');
    } finally {
      if (rebuilding === session) rebuilding = null;
    }
  }

  async function rebuildNow(session: Socket) {
    const wanted = [
      ...subscriber.entries().map((entry) => ({
        peerId: entry.peerId,
        info: {
          id: entry.producerId,
          kind: entry.consumer.kind,
          source: entry.source,
        } as SfuProducerInfo,
      })),
      // Подписки в полёте умрут вместе со старым приёмом — их тоже заново.
      ...subscriber.detachInFlight(),
    ];
    for (const entry of subscriber.entries()) subscriber.dropConsumer(entry.producerId);
    publisher.closeAll();
    const old = [sendTransport, recvTransport];
    sendTransport = null;
    recvTransport = null;
    for (const { peerId, info } of wanted) subscriber.queue(peerId, info);
    for (const transport of old) if (transport) closeTransport(transport);
    await openPair();
    if (session !== sock) return;
    const published = await publisher.publishLocal();
    if (session !== sock) return;
    if (!published) throw new Error('mic not published');
    await subscriber.drainPending();
  }

  /**
   * Сессия вернулась после обрыва сигналинга. События за обрыв socket.io
   * доиграл, а ответы на запросы, бывшие в полёте, пропали: socket.io-client
   * отклоняет их, как только сокет рвётся. Раньше это покрывал полный
   * перезаход, теперь сессия идёт дальше — и не дошедшая подписка значила бы
   * «его не слышно» до конца звонка, а не дошедшая публикация — камеру,
   * которую никто не видит. Поэтому сверяемся: своё публикуем, чего не хватает
   * (живые дорожки это не трогает, а сироту той же роли сервер заменит),
   * чужое добираем по снимку комнаты (на что уже подписаны — пропустится).
   */
  async function resync() {
    if (rebuilding === sock || !ladder.isUp() || ladder.gaveUp()) return;
    const session = sock;
    const transport = sendTransport;
    const stale = () => sock !== session || transport !== sendTransport;
    await publisher.publishLocal();
    if (stale()) return;
    const before = subscriber.screenOffers();
    const res = await ask('snapshot', {});
    if (!res || stale()) return;
    publisher.reconcileDemand(res.demand ?? []);
    // Закрываем только пропавшие id из начала сверки. Если за время
    // запроса пришла новая публикация, старый снимок её не подменит.
    const now = subscriber.screenOffers();
    const ids = new Set(res.peers.flatMap((peer) => peer.producers.map((p) => p.id)));
    for (const offers of before.values()) {
      for (const id of Object.values(offers)) if (id && !ids.has(id)) subscriber.producerClosed(id);
    }
    queuePeers(
      res.peers,
      (peerId, { source }) =>
        (source !== 'screen' && source !== 'screen-audio') ||
        before.get(peerId)?.[source] === now.get(peerId)?.[source],
    );
    await subscriber.drainPending();
  }

  // Применяем список целиком до первого await. Тогда событие, пришедшее
  // во время подписки на микрофон, может отменить ещё не начатую подписку.
  function queuePeers(
    peers: WelcomePayload['peers'],
    accept: (peerId: string, producer: SfuProducerInfo) => boolean = () => true,
  ) {
    for (const peer of peers) {
      if (subscriber.nameOf(peer.peerId) === undefined) subscriber.addPeer(peer.peerId, peer.name);
      for (const producer of peer.producers) {
        if (accept(peer.peerId, producer)) subscriber.queue(peer.peerId, producer);
      }
    }
  }

  // ── Реализация интерфейса ─────────────────────────────────────────────

  /** Полный разбор: свои дорожки, чужие, транспорты и сам сокет. */
  function teardown() {
    publisher.closeAll();
    subscriber.clear();
    sendTransport?.close();
    recvTransport?.close();
    sendTransport = null;
    recvTransport = null;
    device = null;
    // Плитки собеседников снимает дирижёр (при выходе он чистит их целиком),
    // но своё состояние обнуляем сами.
    metrics.reset();
    ladder.reset();
    sock?.removeAllListeners();
    sock?.disconnect();
    sock = null;
  }

  return {
    // Подписки вешаются на СВОЙ сокет при каждом входе — здесь ничего не нужно.
    init() {},

    join(_room, ticket) {
      if (!ticket) return; // без пропуска в медиасервер нам нечего делать
      // Повторный вход без выхода: прежний сокет надо снять самим, иначе он
      // остаётся жить безымянным — со своими транспортами и нашим микрофоном в
      // комнате, из которой мы уже ушли, и снять его будет уже нечем.
      if (sock) teardown();
      // Лестницу сбрасываем и без прошлого сокета: сдавшейся её могла оставить
      // сессия, разобранная раньше, — тогда `teardown` здесь уже не зовётся,
      // а «уже сдались» глушило бы и сторож входа, и ступени новой сессии.
      ladder.reset();
      // `url === '/'` — медиасервер за тем же Caddy, что и страница; в дев-режиме
      // адрес api задан явно, тогда идём туда же.
      const base =
        ticket.url && ticket.url !== '/'
          ? ticket.url
          : process.env.NEXT_PUBLIC_SOCKET_URL || undefined;
      const s = io(base, {
        path: '/sfu/',
        transports: ['websocket', 'polling'],
        auth: { token: ticket.token },
        // Моргание сети рвёт сокет, но не медиа: медиасервер держит нашу сессию,
        // пока socket.io её восстанавливает (тот же id, доигранные события), и
        // звонок идёт дальше как шёл. Раньше сокет не переподключался вовсе, и
        // любой обрыв стоил полного перезахода — 13–50 с тишины.
        //
        // Вход при этом по-прежнему заводит только дирижёр: сессия, которую
        // сервер не вернул, — повод сдаться, а не входить второй раз поверх
        // живых транспортов (см. `connect` и `welcome` ниже).
        reconnection: true,
        reconnectionDelay: 500,
        reconnectionDelayMax: 2_000,
      });
      sock = s;
      // Вход у сокета один. Второй `welcome` пришёл бы, только если сервер
      // принял переподключение за новый вход, — и второй вход поверх живого
      // плодил бы транспорты, которые потом докладывают «failed» в чужую лестницу.
      let welcomed = false;
      let connectedOnce = false;

      // Сторож входа: медиасервер не поднял нас за отведённое время — это отказ,
      // а не «ещё чуть-чуть». Дирижёр переподключит нас заново, вместо того
      // чтобы держать человека в тишине с крутилкой.
      ladder.armSetup();

      // Сокет не открылся вовсе (сервер лежит, прокси не пускает) — ждать сторож
      // незачем, ответ уже известен.
      s.on('connect_error', (err) => {
        console.warn('[sfu] connect_error:', err.message);
        host.diag('sfu connect_error', err.message);
        // Посреди звонка это очередная попытка переподключения — ждём дальше,
        // сдаётся лестница по своему окну. На входе же отказ окончательный, и
        // сокет надо остановить: иначе он дозвонится сам и войдёт в звонок, от
        // которого мы уже отказались. Так же и после того, как лестница
        // сдалась: новую сессию заведёт дирижёр, а этот сокет иначе долбил бы
        // лежащий медиасервер раз в пару секунд, мимо паузы круга ожидания.
        if (ladder.isUp() && !ladder.gaveUp()) return;
        ladder.giveUp('setup');
        s.disconnect();
      });

      s.on('connect', () => {
        // Сдались, пока он дозванивался: вход заводит дирижёр, а этот сокет —
        // уже ничей (см. `connect_error`).
        if (ladder.gaveUp()) {
          s.disconnect();
          return;
        }
        if (!connectedOnce) {
          connectedOnce = true;
          return;
        }
        // Вернулась та же сессия: транспорты и дорожки на сервере целы, а
        // пропущенные за обрыв события socket.io уже доиграл.
        if (s.recovered) {
          ladder.signalingBack();
          subscriber.retryClosures();
          void resync();
          return;
        }
        // Сервер нас не помнит (окно вышло, медиасервер перезапускался) — наши
        // транспорты у него больше не числятся. Сдаёмся сразу: дирижёр войдёт
        // заново с новым пропуском, ждать тут нечего.
        ladder.giveUp(ladder.isUp() ? 'lost' : 'setup');
        s.disconnect();
      });

      s.on('welcome', (payload: WelcomePayload) => {
        // Сдавшейся сессии вход не нужен: её место займёт новая от дирижёра.
        if (welcomed || ladder.gaveUp()) return;
        welcomed = true;
        void onWelcome(payload);
      });
      s.on('peer-joined', ({ peerId, name }: { peerId: string; name: string }) => {
        subscriber.addPeer(peerId, name);
      });
      s.on(
        'new-producer',
        ({ peerId, producer }: { peerId: string; producer: SfuProducerInfo }) => {
          void subscriber.consume(peerId, producer);
        },
      );
      s.on('screen-demand', (value: SfuScreenDemand) => {
        if (sock === s) publisher.setDemand(value);
      });
      s.on('producer-closed', ({ producerId }: { producerId: string }) => {
        subscriber.producerClosed(producerId);
      });
      s.on('peer-left', ({ peerId }: { peerId: string }) => {
        host.setStatus('voice.status.peerLeft', {
          name: subscriber.nameOf(peerId) || tx('voice.peer.fallback'),
        });
        subscriber.dropPeer(peerId);
        host.playSfx('peerLeave');
      });
      s.on('consumer-layers', ({ consumerId, spatialLayer }: SfuConsumerLayers) => {
        subscriber.layerReported(consumerId, spatialLayer);
      });
      // Сигналинг оборвался посреди звонка. Медиа ещё может идти — ICE живёт
      // отдельно от WS, — а сокет переподключается сам. Лестница ждёт его
      // возврата и сдаётся, только если сессия так и не вернулась.
      s.on('disconnect', () => {
        ladder.signalingLost();
      });
      s.on('sfu-error', ({ error }: { error: string }) => {
        console.error('[sfu] rejected:', error);
        host.diag('sfu rejected', error);
        ladder.giveUp(ladder.isUp() ? 'lost' : 'setup');
      });
    },

    leave() {
      if (!sock) return; // в медиасервер мы не ходили — разбирать нечего
      teardown();
      host.setUplink('ok');
      host.setScreenSend(null);
    },

    publishVideo() {
      void publisher.syncVideo();
    },

    unpublishVideo() {
      void publisher.syncVideo();
    },

    publishScreen() {
      void publisher.syncVideo();
      const audio = host.screenAudioTrack();
      if (audio) void publisher.publishScreenAudio(audio);
    },

    unpublishScreen() {
      void publisher.syncVideo();
      publisher.closeProducer('screen-audio');
    },

    replaceMicTrack(_oldTrack, newTrack) {
      void publisher.replaceMic(newTrack);
    },

    retuneVideo() {
      void publisher.retuneScreen();
    },

    pollStats() {
      void metrics.tick();
    },

    renamePeer(id, name) {
      subscriber.rename(id, name);
    },

    focusChanged(id) {
      subscriber.setFocus(id);
    },

    watch(peerId) {
      void subscriber.watch(peerId);
    },

    viewChanged(peerId, px) {
      subscriber.setView(peerId, px);
    },

    unwatch(peerId) {
      subscriber.unwatch(peerId);
    },

    reset() {
      // Сокет api переподключился с новым id — прежний пропуск выписан на
      // мёртвый peerId, и медиасервер ждёт нас под другим именем. Заново войдёт
      // дирижёр.
      teardown();
    },
  };
}
