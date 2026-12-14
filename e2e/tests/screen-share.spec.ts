import { fakeScreenAndSpy, received, sentLayers } from '../fixtures/screen';
import { expect, type Page } from '@playwright/test';
import {
  connected,
  createServer,
  createVoiceChannel,
  joinVoice,
  openServer,
  person,
  test,
  tile,
  unique,
} from '../fixtures/stand';

/**
 * Трансляция экрана — docs/plans/screen-share-quality.md.
 *
 * Что здесь проверяется по-настоящему, а не на словах: стример отдаёт два слоя
 * simulcast (запасной 720p и полный кадр); к зрителю поток не идёт, пока он
 * не нажал «Смотреть»; нажал — получает полный кадр, что в плитке, что
 * развёрнутым (выбрал стример 2K — зритель видит 2K); «Перестать смотреть»
 * снимает поток. Экрана в контейнере нет, поэтому
 * `getDisplayMedia` подменён анимированным canvas 2560×1440@60 — путь от
 * дорожки до кодировщика и сервера при этом тот же.
 *
 * Аппаратного кодировщика в контейнере нет: стример кодирует VP8 программно,
 * и движок вправе урезать верхний слой под процессор. Поэтому проверяем
 * отношения («верхний крупнее нижнего»), а не точные 1440.
 */

test.use({
  launchOptions: {
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  },
});

/** Байты, принятые всеми соединениями страницы, — то, что реально идёт по сети. */
function bytesIn(page: Page) {
  return page.evaluate(async () => {
    const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs;
    let bytes = 0;
    for (const pc of pcs) {
      (await pc.getStats()).forEach((r) => {
        if (r.type === 'transport') bytes += r.bytesReceived ?? 0;
      });
    }
    return bytes;
  });
}

/** Сколько байт пришло за `ms`. */
async function flow(page: Page, ms: number) {
  const before = await bytesIn(page);
  await page.waitForTimeout(ms);
  return (await bytesIn(page)) - before;
}

// У Chromium в bytesSent попадают пакеты и после выключения кодировок.
// Считаем размер видеокадров до упаковки в RTP. В стендовом Chromium 140
// доступен createEncodedStreams. Пропускаем кадры без изменения и хранения.
async function countEncodedBytes(page: Page) {
  await page.evaluate(() => {
    const spy = window as unknown as { __videoBytes: number };
    spy.__videoBytes = 0;
    const Native = window.RTCPeerConnection;
    type Endpoint = {
      createEncodedStreams(): { readable: ReadableStream; writable: WritableStream };
    };
    function forward(endpoint: RTCRtpSender | RTCRtpReceiver, count: boolean) {
      const { readable, writable } = (endpoint as unknown as Endpoint).createEncodedStreams();
      const stream = count
        ? readable.pipeThrough(
            new TransformStream({
              transform(frame, controller) {
                spy.__videoBytes += frame.data.byteLength;
                controller.enqueue(frame);
              },
            }),
          )
        : readable;
      void stream.pipeTo(writable);
    }
    window.RTCPeerConnection = class extends Native {
      constructor(config?: RTCConfiguration) {
        super({ ...config, encodedInsertableStreams: true } as RTCConfiguration);
        this.addEventListener('track', ({ receiver }) => forward(receiver, false));
      }
      addTransceiver(track: MediaStreamTrack | string, init?: RTCRtpTransceiverInit) {
        const tx = super.addTransceiver(track, init);
        if (tx.sender.track) forward(tx.sender, tx.sender.track.kind === 'video');
        return tx;
      }
    } as typeof RTCPeerConnection;
  });
}

async function expectIdle(page: Page) {
  await expect(page.getByText('Nobody watching', { exact: true })).toBeVisible({ timeout: 20_000 });
  const counters = () =>
    page.evaluate(async () => {
      const spy = window as unknown as { __pcs: RTCPeerConnection[]; __videoBytes: number };
      let mic = 0;
      let rtpBytes = 0;
      const layers: Record<string, { encoded: number; sent: number; active: boolean }> = {};
      for (const pc of spy.__pcs) {
        if (pc.connectionState !== 'connected') continue;
        const stats = await pc.getStats();
        stats.forEach((r) => {
          if (r.type !== 'outbound-rtp') return;
          // У canvas нет звука. Весь исходящий звук принадлежит микрофону.
          if (r.kind === 'audio') mic += r.bytesSent;
          if (r.kind === 'video') {
            rtpBytes += r.bytesSent;
            layers[r.rid ?? r.ssrc] = {
              encoded: r.framesEncoded,
              sent: r.framesSent,
              active: r.active,
            };
          }
        });
      }
      return { mic, layers, bytes: spy.__videoBytes, rtpBytes };
    });
  const before = await counters();
  expect(Object.keys(before.layers)).toHaveLength(2);
  for (const layer of Object.values(before.layers))
    expect(layer).toEqual({ encoded: expect.any(Number), sent: expect.any(Number), active: false });
  await page.waitForTimeout(3000);
  const after = await counters();
  expect(after.layers).toEqual(before.layers);
  expect(after.bytes).toBe(before.bytes);
  expect(after.mic).toBeGreaterThan(before.mic);
  console.log(
    'idle 3s',
    after.layers,
    'encoded bytes delta',
    after.bytes - before.bytes,
    'RTP delta',
    after.rtpBytes - before.rtpBytes,
    'mic delta',
    after.mic - before.mic,
  );
  return after.bytes;
}

test('трансляция: два слоя, поток только по «Смотреть», зрителю — полный кадр', async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const home = unique('Студия');
  const room = unique('эфир');
  const her = unique('Аня');
  const him = unique('Борис');

  const anya = await person(browser, her, {
    permissions: ['microphone'],
    initScript: fakeScreenAndSpy,
  });
  // Обычный монитор, без ретины: плитка в сетке заметно ниже кадра стримера —
  // и всё равно зритель получает полный кадр.
  const boris = await person(browser, him, {
    permissions: ['microphone'],
    initScript: fakeScreenAndSpy,
  });

  await createServer(anya, home, unique('текстовый'));
  await createVoiceChannel(anya, room, 'sfu');
  await openServer(boris, home);
  await countEncodedBytes(anya);
  await joinVoice(anya, room, her);
  await joinVoice(boris, room, him);
  await connected(anya);
  await connected(boris);

  await anya.getByRole('button', { name: 'Share the screen' }).click();

  // Зритель: предложение посмотреть, а потока нет.
  const watch = boris.getByRole('button', { name: 'Watch', exact: true });
  await expect(watch).toBeVisible({ timeout: 20_000 });
  await boris.waitForTimeout(3_000);
  expect((await received(boris)).frames).toBe(0);

  // «Смотреть» — сразу полный кадр, прямо в плитке. Медиасервер начинает с
  // осторожной оценки канала и может первые секунды отдать запасной слой.
  const firstIdle = await expectIdle(anya);
  await watch.click();
  // Стример: два слоя, нижний ~720p, верхний крупнее, плашка с фактом.
  await expect
    .poll(async () => Object.keys((await sentLayers(anya)).heights).length, { timeout: 30_000 })
    .toBe(2);
  const badge = anya.getByRole('img', { name: /Sending .*\d+p · \d+ fps · [\d.]+ Mbit\/s/ });
  await expect(badge).toBeVisible({ timeout: 20_000 });
  await badge.focus();
  await expect(anya.getByRole('tooltip').filter({ hasText: /Sending .*?(VP8|H264)/i })).toHaveCSS(
    'opacity',
    '1',
  );
  // Имена слоям раздаёт mediasoup-client (r0, r1), так что — по высоте.
  const sent = await sentLayers(anya);
  console.log('слои стримера:', sent);
  const [low, high] = Object.values(sent.heights).sort((a, b) => a - b);
  expect(sent.codecs).toEqual([expect.stringMatching(/^video\/(VP8|H264)$/i)]);
  expect(low).toBeLessThanOrEqual(720);
  expect(high).toBeGreaterThan(low);

  await expect.poll(async () => (await received(boris)).height, { timeout: 30_000 }).toBe(high);
  // Декодирование ещё не означает, что зритель увидел кадр под обложкой.
  await expect(tile(boris, her).locator('video')).toBeVisible();
  await expect(tile(boris, her).getByText('Connecting to the stream')).toHaveCount(0);
  await expect(tile(boris, her).getByRole('button', { name: 'Stop watching' })).toBeAttached();

  // Развернул на сцену и свернул обратно — кадр тот же. Ждём, а не смотрим
  // мгновенно: программный VP8 в контейнере временами душит верхний слой до
  // пары кадров, и медиасервер на это время честно переводит зрителя на
  // запасной — но обязан вернуть, как только верхний ожил.
  await tile(boris, her).click();
  await expect.poll(async () => (await received(boris)).height, { timeout: 30_000 }).toBe(high);
  await boris.getByRole('button', { name: `${her}: collapse` }).click();
  await expect.poll(async () => (await received(boris)).height, { timeout: 30_000 }).toBe(high);
  console.log('у зрителя:', await received(boris));

  // «Перестать смотреть» — кадры больше не идут, кнопка «Смотреть» вернулась.
  // И не только кадры: поток не должен идти и по сети — подписку закрыл
  // сервер, а не одна лишь вкладка зрителя. Сравниваем с тем, что шло во время
  // просмотра: после остаётся только голос.
  const watchingFlow = await flow(boris, 3_000);
  await tile(boris, her).hover();
  await boris.getByRole('button', { name: 'Stop watching' }).click();
  await expect(watch).toBeVisible({ timeout: 10_000 });
  const stopped = (await received(boris)).frames;
  await boris.waitForTimeout(1_000);
  const idleFlow = await flow(boris, 3_000);
  console.log('байт за 3 с: смотрит', watchingFlow, '— перестал', idleFlow);
  expect((await received(boris)).frames).toBeLessThanOrEqual(stopped);
  expect(idleFlow).toBeLessThan(watchingFlow / 4);
  expect(await expectIdle(anya)).toBeGreaterThan(firstIdle);
  await watch.click();
  await expect
    .poll(async () => (await received(boris)).frames, { timeout: 30000 })
    .toBeGreaterThan(stopped);
  expect(await anya.evaluate(() => (window as unknown as { __captures: number }).__captures)).toBe(
    1,
  );

  const third = unique('Вера');
  const vera = await person(browser, third, {
    permissions: ['microphone'],
    initScript: fakeScreenAndSpy,
  });
  await openServer(vera, home);
  await joinVoice(vera, room, third);
  await connected(vera);
  await vera.getByRole('button', { name: 'Watch', exact: true }).click();
  await expect
    .poll(async () => (await received(vera)).frames, { timeout: 30000 })
    .toBeGreaterThan(0);
  await tile(boris, her).hover();
  await boris.getByRole('button', { name: 'Stop watching' }).click();
  await expect(watch).toBeVisible();
  await vera.waitForTimeout(3000);
  const whileAlone = await received(vera);
  await expect
    .poll(async () => (await received(vera)).frames, { timeout: 20000 })
    .toBeGreaterThan(whileAlone.frames);
});

/**
 * Прямой канал: трансляция идёт с аплинка стримера каждому зрителю отдельно,
 * поэтому и здесь — только тем, кто нажал «Смотреть». Пока никто не смотрит,
 * плашка стримера честно говорит, что ничего не уходит.
 */
test('прямой канал: трансляция закрыта, пока зритель не нажал «Смотреть»', async ({ browser }) => {
  test.setTimeout(240_000);
  const home = unique('Студия');
  const room = unique('эфир');
  const her = unique('Аня');
  const him = unique('Борис');

  const anya = await person(browser, her, {
    permissions: ['microphone'],
    initScript: fakeScreenAndSpy,
  });
  const boris = await person(browser, him, {
    permissions: ['microphone'],
    initScript: fakeScreenAndSpy,
  });

  await createServer(anya, home, unique('текстовый'));
  await createVoiceChannel(anya, room, 'p2p');
  await openServer(boris, home);
  await joinVoice(anya, room, her);
  await joinVoice(boris, room, him);
  await connected(anya);
  await connected(boris);

  await anya.getByRole('button', { name: 'Share the screen' }).click();
  await expect(anya.getByText('Nobody watching')).toBeVisible({ timeout: 20_000 });
  await expect(anya.getByRole('button', { name: 'Picture', exact: true })).toHaveAttribute(
    'title',
    /720p/,
  );

  const watch = boris.getByRole('button', { name: 'Watch', exact: true });
  await expect(watch).toBeVisible({ timeout: 20_000 });
  await boris.waitForTimeout(3_000);
  expect((await received(boris)).frames).toBe(0);

  await watch.click();
  await expect
    .poll(async () => (await received(boris)).frames, { timeout: 30_000 })
    .toBeGreaterThan(0);
  // Захват 2560×1440, потолок прямого канала — 720 строк.
  await expect.poll(async () => (await received(boris)).height, { timeout: 30_000 }).toBe(720);
  await expect(
    anya.getByRole('img', { name: /Sending .*720p · \d+ fps · [\d.]+ Mbit\/s/ }),
  ).toBeVisible({ timeout: 20_000 });

  await tile(boris, her).hover();
  await boris.getByRole('button', { name: 'Stop watching' }).click();
  await expect(watch).toBeVisible({ timeout: 10_000 });
  await expect(anya.getByText('Nobody watching')).toBeVisible({ timeout: 20_000 });

  // Рабочая область Full HD при масштабе 200%. Переключатель режима
  // раньше сжимал кнопку выхода до 18 px и выталкивал её за край панели.
  await anya.setViewportSize({ width: 960, height: 540 });
  const leave = anya.getByRole('button', { name: 'Disconnect', exact: true });
  await expect(leave).toBeInViewport({ ratio: 1 });
  await expect.poll(async () => (await leave.boundingBox())?.width).toBeGreaterThanOrEqual(36);
  await leave.click({ trial: true });
});
