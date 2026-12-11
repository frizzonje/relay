import { Controller, Get } from '@nestjs/common';
import { RetentionService } from './db/retention.service';
import type { ConfigResponse, IceServer } from '@relay/shared';
import { SettingsService } from './settings/settings.service';
import { issueTurnCredentials, turnSecret } from './turn';
import { sfuHealthy } from './sfu/sfu-health';
import { serverVersion } from './version';

/**
 * Что отдаёт этот сервер. Поля контракта необязательны ради клиентов, которые
 * ходят к серверам постарше; сам он обязан заполнить каждое, кроме срока
 * TURN-пары — её может не быть.
 */
type ServedConfig = Required<Omit<ConfigResponse, 'iceExpiresAt'>> &
  Pick<ConfigResponse, 'iceExpiresAt'>;

function splitUrls(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

@Controller('api')
export class ConfigController {
  /**
   * Ретенцию спрашиваем у того же сервиса, который её и исполняет. Второй
   * источник (окружение, свой разбор настройки) разошёлся бы с первым молча:
   * вкладка написала бы «тридцать дней», а подметание ходило бы по
   * четырнадцати, и человек поверил бы вкладке.
   */
  constructor(
    private readonly retention: RetentionService,
    private readonly settings: SettingsService,
  ) {}

  @Get('config')
  async getConfig(): Promise<ServedConfig> {
    const iceServers: IceServer[] = [];

    // Без TURN звонок не соберётся между «строгими» NAT (мобильные сети и т.п.)
    //
    // Два способа доказать ретранслятору, что мы свои. Временная пара (secret)
    // — основной: она подписана, живёт сутки и у каждого своя. Статическая —
    // то, что было до 1.0, и остаётся ровно для одного случая: TURN_URLS
    // смотрит на чужой сервер, у которого своя вечная пара и нашего секрета
    // нет. См. turn.ts.
    const secret = turnSecret();
    const staticCredential = process.env.TURN_CREDENTIAL ?? '';
    const staticUsername = process.env.TURN_USERNAME || 'webrtc';
    const host = process.env.SERVER_HOST;
    // Свой coturn поднят (профиль turn): у него есть секрет и публичный хост.
    const haveOwnTurn = !!(secret || staticCredential) && !!host && host !== 'localhost';

    // STUN: явный список приоритетен. Иначе — свой coturn (он же отвечает как STUN
    // на 3478, лишняя внешняя зависимость ни к чему) + публичные Google как резерв
    // на случай, если свой недоступен.
    const stunUrls = splitUrls(process.env.STUN_URLS);
    if (stunUrls.length) {
      iceServers.push({ urls: stunUrls });
    } else {
      const urls: string[] = [];
      if (haveOwnTurn) urls.push(`stun:${host}:3478`);
      urls.push('stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302');
      iceServers.push({ urls });
    }

    // Явный список имеет приоритет. Если он не задан, но есть учётка и хост —
    // собираем стандартные URL для coturn из docker-compose. Кроме UDP+TCP на
    // 3478 отдаём turns: (TURN over TLS) на 5349 — на строгих сетях с DPI, где
    // проходит только TLS, это единственный путь собрать звонок.
    let turnUrls = splitUrls(process.env.TURN_URLS);
    if (!turnUrls.length && haveOwnTurn) {
      turnUrls = [
        `turn:${host}:3478?transport=udp`,
        `turn:${host}:3478?transport=tcp`,
        `turns:${host}:5349?transport=tcp`,
      ];
    }

    // TURN без учётных данных бесполезен — добавляем только при наличии обоих.
    // Срок годности уезжает клиенту отдельным полем: без него вкладка не может
    // знать, что её пара скисла, и молча звонила бы мимо ретранслятора.
    let iceExpiresAt: number | undefined;
    if (turnUrls.length && secret) {
      const pass = issueTurnCredentials(secret);
      iceServers.push({
        urls: turnUrls,
        username: pass.username,
        credential: pass.credential,
      });
      iceExpiresAt = pass.expiresAt;
    } else if (turnUrls.length && staticCredential) {
      iceServers.push({
        urls: turnUrls,
        username: staticUsername,
        credential: staticCredential,
      });
    }

    // Медиасервер поднимается отдельным профилем compose (`--profile sfu`) и
    // есть далеко не у всех: self-host без него обязан работать полностью на
    // p2p. Признак — не только env (SFU_URL + SFU_SECRET), но и живой ответ на
    // health-пинг: лежащий контейнер не должен собирать звонки на себя.
    const sfu = { available: await sfuHealthy() };

    // Что будет с перепиской. Клиенту это нужно не для красоты: без срока он не
    // может объяснить человеку, куда делся верх ленты, и «начало канала»
    // выглядит одинаково с «дальше уже удалено».
    const policy = this.retention.effective();
    return {
      iceServers,
      sfu,
      retentionDays: policy.mode === 'days' ? policy.days : 0,
      retentionMode: policy.mode,
      // Версия живёт здесь, а не в публичном `/api/health`: номер сборки
      // нужен тому, кто уже вошёл (свериться с клиентом), и не нужен
      // никому снаружи — раздавать его всем подряд незачем.
      version: serverVersion(),
      bugReportsEnabled: !!process.env.BUG_REPORT_GITHUB_TOKEN?.trim(),
      // Настройки инсталляции — тем же ответом, что и ICE.
      //
      // Снимок — `snapshot()`, то есть помеченное в каталоге как нужное
      // клиенту. Не `public()`: тот показывает владельцу всё, кроме секретов,
      // и раздать его каждому значило бы вручить список стоп-слов тем, против
      // кого он заведён. Отбор живёт в каталоге, а не вторым списком здесь.
      //
      // Дорога через http нужна отдельно от сокета: конфиг спрашивают до того,
      // как поднимется сокет, и спрашивает его в том числе гость по инвайту,
      // которому реестры не положены, а битрейты и порог mesh — положены.
      settings: this.settings.snapshot(),
      ...(iceExpiresAt ? { iceExpiresAt } : {}),
    };
  }
}
