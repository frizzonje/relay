import { expect, type Browser, type Page } from '@playwright/test';
import {
  connected,
  createServer,
  createVoiceChannel,
  joinVoice,
  openServer,
  person,
  test,
  unique,
} from '../fixtures/stand';

test.use({
  launchOptions: {
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  },
});

// Playwright 1.55 оставляет первый worklet Chromium в ожидании отладчика.
// Продолжаем его тем же способом, что Playwright использует для Worker.
async function resumeWorklets(page: Page) {
  if (page.context().browser()?.browserType().name() !== 'chromium') return;
  const session = await page.context().newCDPSession(page);
  session.on('Target.attachedToTarget', ({ sessionId, targetInfo }) => {
    if (targetInfo.type === 'worklet') {
      void session
        .send('Target.sendMessageToTarget', {
          sessionId,
          message: JSON.stringify({ id: 1, method: 'Runtime.runIfWaitingForDebugger' }),
        })
        .catch(() => {}); // Страница уже закрылась.
    }
  });
  await session.send('Target.setAutoAttach', {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: false,
    filter: [{ type: 'worklet' }],
  });
}

test('worklet preserves quiet audio with 96 samples of delay and limits peaks', async ({
  page,
}) => {
  await resumeWorklets(page);
  await page.goto('/login');
  const result = await page.evaluate(async () => {
    const ctx = new OfflineAudioContext(1, 48000, 48000);
    await ctx.audioWorklet.addModule('/voice-smoothing-worklet.js');
    const node = new AudioWorkletNode(ctx, 'relay-voice-smoothing');
    const source = ctx.createBufferSource();
    source.buffer = ctx.createBuffer(1, 24000, 48000);
    const samples = source.buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++)
      samples[i] = 0.01 * Math.cos((2 * Math.PI * 200 * i) / 48000);
    samples[12000] = 1;
    samples[23999] = 0.01;
    source.connect(node).connect(ctx.destination);
    source.start();
    const out = (await ctx.startRendering()).getChannelData(0);
    let peak = 0;
    for (const x of out) peak = Math.max(peak, Math.abs(x));
    return {
      delay: out.findIndex((x) => x !== 0),
      quiet: out[96],
      peak: 20 * Math.log10(peak),
      tail: out[23999 + 96],
    };
  });
  expect(result.delay).toBe(96);
  expect(result.quiet).toBeCloseTo(0.01, 5);
  expect(result.tail).toBeGreaterThan(0);
  expect(result.peak).toBeLessThanOrEqual(-12.99);
  expect(result.peak).toBeGreaterThanOrEqual(-13.01);
});

type Levels = { input: number; output: number; master: number; rate: number };
declare global {
  interface Window {
    measureVoices: () => Levels[];
    toneGain: GainNode;
  }
}

// Ответвления от декодированного источника, ползунка участника и общего выхода.
// Связи отслеживаем только при сборке пути. Наружу передаём лишь RMS в дБ.
function listen() {
  const sources = new WeakMap<AudioNode, MediaStreamAudioSourceNode>();
  const masters = new WeakSet<AudioNode>();
  const probes: (() => Levels)[] = [];
  window.measureVoices = () => probes.map((read) => read());
  function meter(node: AudioNode) {
    const analyser = node.context.createAnalyser();
    analyser.fftSize = 8192;
    node.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    return () => {
      analyser.getFloatTimeDomainData(samples);
      let energy = 0;
      for (const x of samples) energy += x * x;
      return 10 * Math.log10(Math.max(energy / samples.length, 1e-12));
    };
  }
  AudioNode.prototype.connect = new Proxy(AudioNode.prototype.connect, {
    apply(connect, node: AudioNode, args) {
      const result = Reflect.apply(connect, node, args);
      const [to] = args;
      if (node instanceof GainNode && to === node.context.destination) masters.add(node);
      const source = node instanceof MediaStreamAudioSourceNode ? node : sources.get(node);
      if (source && to instanceof GainNode) {
        if (masters.has(to)) {
          const input = meter(source),
            output = meter(node),
            master = meter(to);
          probes.push(() => ({
            input: input(),
            output: output(),
            master: master(),
            rate: node.context.sampleRate,
          }));
        } else sources.set(to, source);
      }
      return result;
    },
  });
}

async function tone(page: Page, frequency: number) {
  await page.evaluate(async (hz) => {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    osc.frequency.value = hz;
    const gain = ctx.createGain();
    gain.gain.value = 0.02;
    window.toneGain = gain;
    const mic = ctx.createMediaStreamDestination();
    osc.connect(gain).connect(mic);
    osc.start();
    await ctx.resume();
    navigator.mediaDevices.getUserMedia = async () => mic.stream;
  }, frequency);
}

async function loud(page: Page, on: boolean) {
  await page.evaluate((enabled) => {
    window.toneGain.gain.value = enabled ? 0.86 : 0.02;
  }, on);
}

async function call(browser: Browser, mode: 'p2p' | 'sfu', block = false) {
  const server = unique('Дом'),
    room = unique('эфир');
  const nick = unique('Слушатель');
  const listener = await person(browser, nick, { permissions: ['microphone'], initScript: listen });
  await resumeWorklets(listener);
  await createServer(listener, server, unique('чат'));
  await createVoiceChannel(listener, room, mode);
  await joinVoice(listener, room, nick);
  if (block) {
    // page.route не перехватывает загрузки AudioWorklet. Оставляем доступ
    // к чанкам Next и проверяем отказ браузера на том же URL до входа пира.
    const rejected = await listener.evaluate(async () => {
      const meta = document.createElement('meta');
      meta.httpEquiv = 'Content-Security-Policy';
      meta.content = "script-src 'unsafe-inline' " + location.origin + '/_next/';
      document.head.appendChild(meta);
      const probe = new OfflineAudioContext(1, 128, 48000);
      return probe.audioWorklet.addModule('/voice-smoothing-worklet.js').then(
        () => false,
        () => true,
      );
    });
    expect(rejected).toBe(true);
  }
  async function addSender(hz: number) {
    const name = unique('Тон');
    const page = await person(browser, name, { permissions: ['microphone'] });
    await resumeWorklets(page);
    await openServer(page, server);
    await tone(page, hz);
    await joinVoice(page, room, name);
    await connected(page);
    return page;
  }
  const sender = await addSender(300);
  await connected(listener);
  await expect(
    listener.getByText(mode === 'sfu' ? 'via the server' : 'direct', { exact: true }).first(),
  ).toBeVisible({ timeout: 45000 });

  return { sender, listener, addSender };
}

async function plateau(listener: Page, high: boolean) {
  const read = () => listener.evaluate(() => window.measureVoices());
  const inRange = (v: Levels | undefined) =>
    !!v && (high ? v.input > -10 : v.input > -50 && v.input < -32);
  await expect.poll(async () => inRange((await read())[0])).toBe(true);
  // Дождаться восстановления компрессора (75 мс) и полного окна анализатора.
  await listener.waitForTimeout(800);
  const levels = await read();
  console.log(high ? 'loud' : 'quiet', levels);
  expect(inRange(levels[0])).toBe(true);
  return levels;
}

function unchanged(v: Levels) {
  expect(Math.abs(v.output - v.input)).toBeLessThan(0.5);
}

for (const mode of ['p2p', 'sfu'] as const) {
  test(
    mode + ' levels loud speech independently and recovers after a shout',
    async ({ browser }) => {
      test.setTimeout(180000);
      const { sender, listener, addSender } = await call(browser, mode);
      unchanged((await plateau(listener, false))[0]);
      await loud(sender, true);
      const [shout] = await plateau(listener, true);
      expect(shout.output).toBeGreaterThan(-40);
      expect(Math.abs(shout.master - shout.output)).toBeLessThan(0.5);
      expect(shout.input - shout.output).toBeGreaterThanOrEqual(10);
      await loud(sender, false);
      unchanged((await plateau(listener, false))[0]);

      await addSender(600);
      await expect
        .poll(async () => listener.evaluate(() => window.measureVoices()[1]?.input ?? -120))
        .toBeGreaterThan(-50);
      const [, before] = await plateau(listener, false);
      unchanged(before);
      await loud(sender, true);
      const [first, second] = await plateau(listener, true);
      expect(first.input - first.output).toBeGreaterThanOrEqual(10);
      expect(first.output).toBeGreaterThan(-40);
      unchanged(second);
      expect(Math.abs(second.output - before.output)).toBeLessThan(0.5);

      await listener.getByRole('button', { name: 'Settings', exact: true }).first().click();
      const toggle = listener.getByRole('switch', { name: 'Voice leveling' });
      await toggle.click();
      await expect(toggle).not.toBeChecked();
      unchanged((await plateau(listener, true))[0]);
      await toggle.click();
      await expect(toggle).toBeChecked();
      const [again] = await plateau(listener, true);
      expect(again.output).toBeGreaterThan(-40);
      expect(again.input - again.output).toBeGreaterThanOrEqual(10);
      await listener.keyboard.press('Escape');
      // Дождаться закрытия модалки, иначе уборка не увидит кнопку выхода.
      await expect(listener.getByRole('button', { name: 'Disconnect' })).toBeVisible();
    },
  );
}

test('blocked worklet leaves sound audible and respects mute', async ({ browser }) => {
  test.setTimeout(120000);
  const { sender, listener } = await call(browser, 'p2p', true);
  await loud(sender, true);
  const [v] = await plateau(listener, true);
  unchanged(v);
  expect(Math.abs(v.master - v.input)).toBeLessThan(0.5);
  await listener.getByRole('button', { name: 'Turn sound off', exact: true }).click();
  const [muted] = await plateau(listener, true);
  expect(muted.master).toBeLessThan(-90);
});
