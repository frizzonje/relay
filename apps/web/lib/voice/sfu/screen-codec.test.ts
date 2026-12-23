import { afterEach, it, expect, vi } from 'vitest';
import type { Device } from 'mediasoup-client/types';
import { pickScreenCodec } from './screen-codec';
const h264 = { kind: 'video', mimeType: 'video/H264' };
const vp8 = { kind: 'video', mimeType: 'video/VP8' };
const device = { sendRtpCapabilities: { codecs: [vp8, h264] } } as unknown as Device;
const profile = { height: 1440, fps: 60, bitrate: 13_000_000 };
afterEach(() => vi.unstubAllGlobals());
it('без API штатный VP8, для WebKit сохраняется предпочтение H264', async () => {
  vi.stubGlobal('navigator', { userAgent: 'Chrome/140' });
  expect(await pickScreenCodec(device, profile, {})).toBeUndefined();
  vi.stubGlobal('navigator', { userAgent: 'AppleWebKit/605' });
  expect(await pickScreenCodec(device, profile, {})).toEqual(h264);
});
it('WebKit: исключение API отличается от явного отказа', async () => {
  const encodingInfo = vi
    .fn()
    .mockRejectedValueOnce(new Error())
    .mockResolvedValueOnce({ supported: false });
  vi.stubGlobal('navigator', { userAgent: 'AppleWebKit/605', mediaCapabilities: { encodingInfo } });
  expect(await pickScreenCodec(device, profile, {})).toEqual(h264);
  expect(await pickScreenCodec(device, profile, {})).toBeUndefined();
});

it('выбор кодека учитывает только возможности отправки', async () => {
  const asymmetric = {
    rtpCapabilities: { codecs: [h264] },
    sendRtpCapabilities: { codecs: [vp8] },
  } as unknown as Device;
  const choice = await pickScreenCodec(asymmetric, profile, {});
  expect(choice).toBeUndefined();
});
