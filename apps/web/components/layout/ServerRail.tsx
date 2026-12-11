'use client';

import { MAIN_SERVER_ID, type Server } from '@relay/shared';
import { useEffect, useState } from 'react';
import { Icon } from '@/components/ui/icon';
import { Logo } from '@/components/ui/Logo';
import { cn } from '@/lib/utils';
import { serverGradient, serverInitials } from '@/lib/server-visual';
import { avatarStyle } from '@/lib/avatar';
import { hostLabel, isCurrentHost, type RemoteHost } from '@/lib/hosts';
import { isServerUnlocked, useServersStore } from '@/stores/servers';
import { useChannelsStore } from '@/stores/channels';
import { useHostsStore } from '@/stores/hosts';
import { useUiStore } from '@/stores/ui';
import { useVoiceStore } from '@/stores/voice';
import { useUnreadStore, channelMentions, isChannelUnread } from '@/stores/unread';
import { AddHostDialog } from '@/components/layout/AddHostDialog';
import { RemoveHostDialog } from '@/components/layout/RemoveHostDialog';
import { CreateServerDialog } from '@/components/servers/CreateServerDialog';
import { UnlockServerDialog } from '@/components/servers/UnlockServerDialog';
import { SettingsDialog } from '@/components/settings/SettingsDialog';
import { BugReportDialog } from '@/components/layout/BugReportDialog';
import { getConfig } from '@/lib/config';
import { useConfigStore } from '@/stores/config';
import { useT } from '@/lib/i18n';

/**
 * Белая пилюля-индикатор слева: высокая у активного, короткая на ховере,
 * сжатая в точку когда на сервере есть непрочитанные сообщения.
 */
function Pill({ active, unread }: { active: boolean; unread?: boolean }) {
  return (
    <span
      className={cn(
        'pointer-events-none absolute -left-2 top-1/2 w-1 -translate-y-1/2 rounded-r bg-white transition-all duration-200',
        active ? 'h-10' : 'h-0 opacity-0 group-hover/srv:h-5 group-hover/srv:opacity-100',
        unread && !active && 'h-2 opacity-100',
      )}
    />
  );
}

/**
 * Счётчик упоминаний на значке сервера: сумма по его текстовым каналам.
 *
 * Пилюля слева говорит «здесь есть непрочитанное», и этого мало: пропустить
 * разговор — обычное дело, пропустить обращение к себе — нет. Поэтому число, и
 * поэтому оно не гаснет на открытом сервере: звали, скорее всего, в соседнем
 * его канале.
 */
function MentionBadge({ serverId }: { serverId: string }) {
  const t = useT();
  const channels = useChannelsStore((s) => s.channels);
  const count = useUnreadStore((s) =>
    channels.reduce(
      (sum, c) =>
        c.serverId === serverId && c.type === 'text' ? sum + channelMentions(s, c.slug) : sum,
      0,
    ),
  );
  if (!count) return null;
  return (
    <span
      title={t('mention.count', { count })}
      className="pointer-events-none absolute -bottom-0.5 -right-0.5 z-10 min-w-[18px] rounded-full border-2 border-bg-app bg-danger px-1 text-center text-[10px] font-bold leading-[14px] tabular-nums text-white"
    >
      {count > 99 ? '99+' : count}
    </span>
  );
}

/**
 * Стеклянная плашка с названием сервера, выезжающая справа от иконки на ховере.
 * Если у сервера кто-то сидит в голосовых — рядом с названием показываем стек их
 * аватарок (агрегируем presence по всем voice-каналам сервера; до четырёх, дальше
 * «+N»). Видно только на ховере — сама плашка появляется лишь тогда.
 */
function RailTooltip({ label, serverId }: { label: string; serverId?: string }) {
  const t = useT();
  const channels = useChannelsStore((s) => s.channels);
  const presence = useVoiceStore((s) => s.presence);

  const inVoice: { id: string; name: string }[] = [];
  if (serverId) {
    for (const c of channels) {
      if (c.serverId === serverId && c.type === 'voice') {
        for (const m of presence[c.slug] ?? [])
          inVoice.push({ id: m.id, name: m.name || t('common.anonymous') });
      }
    }
  }
  const shown = inVoice.slice(0, 4);
  const extra = inVoice.length - shown.length;

  return (
    <div
      role="tooltip"
      className={cn(
        'glass glass-3 pointer-events-none absolute left-full top-1/2 z-30 ml-3 flex -translate-y-1/2 items-center gap-2',
        'translate-x-[-6px] scale-95 whitespace-nowrap px-3 py-1.5 text-[13px] font-semibold text-text-header opacity-0 shadow-xl',
        'transition-all duration-150 group-hover/srv:translate-x-0 group-hover/srv:scale-100 group-hover/srv:opacity-100',
      )}
    >
      <span>{label}</span>
      {inVoice.length > 0 && (
        <span className="flex items-center gap-1 border-l border-white/15 pl-2">
          <span className="flex -space-x-1.5">
            {shown.map((m) => (
              <span
                key={m.id}
                title={m.name}
                className="h-[18px] w-[18px] rounded-full bg-cover bg-center ring-2 ring-bg-elev"
                style={avatarStyle(m.name)}
              />
            ))}
          </span>
          {extra > 0 && (
            <span className="text-[11px] font-semibold tabular-nums text-text-muted">+{extra}</span>
          )}
        </span>
      )}
      <span className="absolute right-full top-1/2 -mr-px h-2 w-2 -translate-y-1/2 rotate-45 bg-bg-elev" />
    </div>
  );
}

/** Подсказка выходит за край прокручиваемого списка. Координаты нужны только
 * наведённой плашке, в том числе когда список прокручивается под курсором. */
function positionListTooltip(list: HTMLDivElement) {
  const item = list.querySelector(':scope > :hover');
  if (!item) return;
  const rect = item.getBoundingClientRect();
  list.style.setProperty('--tooltip-left', `${rect.right}px`);
  list.style.setProperty('--tooltip-top', `${rect.top + rect.height / 2}px`);
}

/**
 * Рейка «серверов» (гильдий) слева. Главный — relay, ниже — серверы, созданные
 * участниками (эмодзи/инициалы на градиенте). Клик переключает активный сервер
 * (сайдбар показывает его каналы). Зелёный «+» внизу создаёт новый сервер.
 */
export function ServerRail() {
  const t = useT();
  const servers = useServersStore((s) => s.servers);
  const activeServerId = useServersStore((s) => s.activeServerId);
  const unlockedIds = useServersStore((s) => s.unlockedIds);
  const setActiveServer = useServersStore((s) => s.setActiveServer);
  const openUnlock = useServersStore((s) => s.openUnlock);
  const [createOpen, setCreateOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const reportsEnabled = useConfigStore((s) => s.bugReportsEnabled);
  useEffect(() => {
    void getConfig();
  }, []);
  const [addHostOpen, setAddHostOpen] = useState(false);
  const [hostToRemove, setHostToRemove] = useState<RemoteHost | null>(null);
  // Настройки — в ui-сторе: их открывает и шестерёнка рейки, и ПКМ-меню.
  const settingsOpen = useUiStore((s) => s.settingsOpen);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);

  // «Другие хосты» — отдельные инсталляции relay (не гильдии этого бэкенда).
  const hosts = useHostsStore((s) => s.hosts);
  const hydrateHosts = useHostsStore((s) => s.hydrate);
  useEffect(() => hydrateHosts(), [hydrateHosts]);

  const main = servers.find((s) => s.id === MAIN_SERVER_ID);
  const others = servers.filter((s) => s.id !== MAIN_SERVER_ID);

  const channels = useChannelsStore((s) => s.channels);
  const mainId = main?.id ?? MAIN_SERVER_ID;
  const mainUnread = useUnreadStore((s) => {
    if (activeServerId === mainId) return false;
    return channels.some(
      (c) => c.serverId === mainId && c.type === 'text' && isChannelUnread(s, c.slug),
    );
  });

  // Клик по серверу: закрытый и ещё не разблокированный — просим пароль; иначе
  // просто открываем.
  function selectServer(s: Server) {
    if (!isServerUnlocked(s, unlockedIds)) openUnlock(s.id);
    else setActiveServer(s.id);
  }

  return (
    <nav className="panel panel-rail relative z-10 flex min-h-0 w-16 shrink-0 flex-col items-center gap-2 border-r border-line pb-3">
      <div
        className="rail-list flex min-h-0 w-full flex-1 flex-col items-center gap-2 overflow-y-auto overscroll-contain pt-3 pb-1 [scrollbar-width:none] [&>*]:shrink-0 [&::-webkit-scrollbar]:hidden"
        onPointerOver={(event) => positionListTooltip(event.currentTarget)}
        onScroll={(event) => positionListTooltip(event.currentTarget)}
      >
        {/* Главный сервер — relay: наш знак mesh-триады на чистой брендовой плашке */}
        <div className="group/srv relative">
          <Pill active={activeServerId === mainId} unread={mainUnread} />
          <MentionBadge serverId={mainId} />
          <button
            onClick={() => setActiveServer(main?.id ?? MAIN_SERVER_ID)}
            aria-label={main?.name ?? 'relay'}
            className="relative grid h-12 w-12 place-items-center rounded-2xl bg-bg-elev ring-1 ring-inset ring-white/10 outline-none transition-[box-shadow,background-color] duration-200 hover:bg-bg-active hover:ring-white/15 focus-visible:ring-2 focus-visible:ring-line-strong"
          >
            <Logo size={28} animate nodeBg="var(--color-bg-elev)" />
          </button>
          <RailTooltip label={main?.name ?? 'relay'} serverId={main?.id ?? MAIN_SERVER_ID} />
        </div>

        <span className="my-1 h-0.5 w-8 rounded-full bg-white/10" />

        {/* Остальные серверы */}
        {others.map((s) => (
          <ServerIcon
            key={s.id}
            server={s}
            active={activeServerId === s.id}
            locked={!isServerUnlocked(s, unlockedIds)}
            onClick={() => selectServer(s)}
          />
        ))}

        {/* Создать новый сервер */}
        <div className="group/srv relative">
          <button
            onClick={() => setCreateOpen(true)}
            title={t('rail.server.create')}
            aria-label={t('rail.server.create')}
            className="group grid h-12 w-12 place-items-center rounded-[50%] bg-white/[0.04] text-text-muted outline-none transition-[background-color,border-radius,color] duration-200 hover:rounded-2xl hover:bg-ok/15 hover:text-ok focus-visible:rounded-2xl focus-visible:ring-2 focus-visible:ring-ok/60 active:scale-95"
          >
            {/* Пунктирное кольцо — «слот под новый сервер», гаснет при наведении */}
            <span className="pointer-events-none absolute inset-1 rounded-[inherit] border border-dashed border-white/15 transition-opacity duration-200 group-hover:opacity-0" />
            <Icon
              name="plus"
              className="text-[24px] drop-shadow-[0_1px_2px_rgba(0,0,0,0.4)] transition-transform duration-300 group-hover:rotate-90 group-hover:scale-110"
            />
          </button>
        </div>

        {/* Другие хосты: чужие инсталляции relay вкладками. Клик — переход браузера
          на тот origin (свой логин/кука у каждого). Секция видна, когда есть хоть
          один хост; «глобус-плюс» добавляет новый. */}
        <span className="my-1 h-0.5 w-8 rounded-full bg-white/10" />
        {hosts.map((h) => (
          <HostIcon key={h.url} host={h} onRemove={() => setHostToRemove(h)} />
        ))}
        <div className="group/srv relative">
          <button
            onClick={() => setAddHostOpen(true)}
            title={t('rail.host.add')}
            aria-label={t('rail.host.add')}
            className="group grid h-12 w-12 place-items-center rounded-[50%] bg-white/[0.04] text-text-muted outline-none transition-[background-color,border-radius,color] duration-200 hover:rounded-2xl hover:bg-accent/15 hover:text-text-header focus-visible:rounded-2xl focus-visible:ring-2 focus-visible:ring-accent/60 active:scale-95"
          >
            <span className="pointer-events-none absolute inset-1 rounded-[inherit] border border-dashed border-white/15 transition-opacity duration-200 group-hover:opacity-0" />
            <Icon name="globe" className="text-[20px]" strokeWidth={1.8} />
          </button>
          <RailTooltip label={t('rail.host.add')} />
        </div>
      </div>
      <div className="flex shrink-0 flex-col items-center gap-2">
        {reportsEnabled && (
          <div className="group/srv relative">
            <button
              type="button"
              aria-label={t('report.title')}
              aria-haspopup="dialog"
              onClick={() => setReportOpen(true)}
              className="grid h-11 w-11 place-items-center rounded-[14px] text-text-muted outline-none transition-colors hover:bg-bg-hover hover:text-text-header focus-visible:ring-2 focus-visible:ring-line-strong"
            >
              <Icon name="bug" className="text-[20px]" strokeWidth={1.8} />
            </button>
            <RailTooltip label={t('report.title')} />
          </div>
        )}
        <div className="group/srv relative">
          <button
            onClick={() => setSettingsOpen(true)}
            title={t('rail.settings')}
            aria-label={t('rail.settings')}
            className="grid h-11 w-11 place-items-center rounded-[14px] text-text-muted outline-none transition-colors hover:bg-bg-hover hover:text-text-header focus-visible:ring-2 focus-visible:ring-line-strong"
          >
            <Icon name="settings" className="text-[20px]" strokeWidth={1.8} />
          </button>
          <RailTooltip label={t('rail.settings')} />
        </div>
      </div>
      {reportOpen && <BugReportDialog onClose={() => setReportOpen(false)} />}

      <CreateServerDialog open={createOpen} onOpenChange={setCreateOpen} />
      <UnlockServerDialog />
      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
      <AddHostDialog open={addHostOpen} onOpenChange={setAddHostOpen} />
      <RemoveHostDialog
        target={hostToRemove}
        onOpenChange={(open) => !open && setHostToRemove(null)}
      />
    </nav>
  );
}

/**
 * Плашка «другого хоста»: инициалы hostname на градиенте (детерминированном от
 * origin), глобус-бейдж как маркер внешней инсталляции. Клик — переход на хост;
 * hover-«×» убирает его из списка. Текущий origin помечен активной пилюлей и
 * никуда не ведёт.
 */
function HostIcon({ host, onRemove }: { host: RemoteHost; onRemove: () => void }) {
  const t = useT();
  const current = isCurrentHost(host.url);
  const label = hostLabel(host);
  return (
    <div className="group/srv relative">
      <Pill active={current} />
      <button
        onClick={() => {
          if (!current) window.location.assign(host.url);
        }}
        aria-label={t(current ? 'rail.host.current' : 'rail.host.goto', { name: label })}
        style={{ background: serverGradient(host.url) }}
        className={cn(
          'grid h-12 w-12 place-items-center overflow-hidden text-white outline-none ring-1 ring-inset ring-white/10',
          'transition-[border-radius,box-shadow] duration-200 hover:rounded-2xl focus-visible:rounded-2xl',
          'focus-visible:ring-2 focus-visible:ring-accent',
          current
            ? 'cursor-default rounded-2xl shadow-[0_0_16px_-4px_rgba(255,255,255,0.5)]'
            : 'rounded-[50%]',
        )}
      >
        <span className="text-lg font-bold drop-shadow-[0_1px_2px_rgba(0,0,0,0.5)]">
          {serverInitials(label)}
        </span>
      </button>
      <RailTooltip label={current ? t('rail.host.here', { name: label }) : label} />
      {/* Глобус-бейдж: это внешняя инсталляция, не гильдия этого сервера */}
      <span
        aria-hidden
        className="pointer-events-none absolute -bottom-0.5 -right-0.5 grid h-[18px] w-[18px] place-items-center rounded-full border-2 border-bg-rail bg-bg-deep text-text-muted shadow group-hover/srv:opacity-0"
      >
        <Icon name="globe" className="text-[10px]" strokeWidth={1.8} />
      </span>
      {/* Убрать хост — появляется на ховере поверх бейджа */}
      <button
        onClick={(e) => {
          e.stopPropagation();
          onRemove();
        }}
        title={t('rail.host.remove')}
        aria-label={t('rail.host.removeNamed', { name: label })}
        className="absolute -bottom-0.5 -right-0.5 grid h-[18px] w-[18px] place-items-center rounded-full border-2 border-bg-rail bg-bg-deep text-[11px] leading-none text-text-muted opacity-0 shadow outline-none transition-[opacity,color] hover:text-danger focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent group-hover/srv:opacity-100"
      >
        ×
      </button>
    </div>
  );
}

/** Плашка сервера: эмодзи или инициалы на градиенте; замок у закрытых. */
function ServerIcon({
  server,
  active,
  locked,
  onClick,
}: {
  server: Server;
  active: boolean;
  locked: boolean;
  onClick: () => void;
}) {
  const t = useT();
  const channels = useChannelsStore((s) => s.channels);
  const hasUnread = useUnreadStore((s) => {
    if (active || locked) return false;
    return channels.some(
      (c) => c.serverId === server.id && c.type === 'text' && isChannelUnread(s, c.slug),
    );
  });

  return (
    <div className="group/srv relative">
      <Pill active={active} unread={hasUnread} />
      <MentionBadge serverId={server.id} />
      <button
        onClick={onClick}
        aria-label={locked ? t('rail.server.locked', { name: server.name }) : server.name}
        aria-pressed={active}
        style={{ background: serverGradient(server.id) }}
        className={cn(
          'grid h-12 w-12 place-items-center overflow-hidden text-white outline-none ring-1 ring-inset ring-white/10',
          'transition-[border-radius,box-shadow] duration-200 hover:rounded-2xl focus-visible:rounded-2xl',
          'focus-visible:ring-2 focus-visible:ring-accent',
          active ? 'rounded-2xl shadow-[0_0_16px_-4px_rgba(255,255,255,0.5)]' : 'rounded-[50%]',
        )}
      >
        {server.emoji ? (
          <span className="grayscale text-[24px] leading-none drop-shadow-[0_1px_2px_rgba(0,0,0,0.5)]">
            {server.emoji}
          </span>
        ) : (
          <span className="text-lg font-bold drop-shadow-[0_1px_2px_rgba(0,0,0,0.5)]">
            {serverInitials(server.name)}
          </span>
        )}
      </button>
      <RailTooltip
        label={locked ? t('rail.server.locked', { name: server.name }) : server.name}
        serverId={server.id}
      />
      {/* Бейдж-замок у закрытых серверов (пока не введён пароль) — той же формы,
          что глобус у чужих хостов: оба говорят «сюда просто так не войти». */}
      {locked && (
        <span
          aria-hidden
          className="pointer-events-none absolute -bottom-0.5 -right-0.5 grid h-[18px] w-[18px] place-items-center rounded-full border-2 border-bg-rail bg-bg-deep text-text-muted shadow"
        >
          <Icon name="lock" className="text-[10px]" strokeWidth={2.2} />
        </span>
      )}
    </div>
  );
}
