'use client';

import { AnimatePresence, motion } from 'framer-motion';
import type { DmConversation } from '@relay/shared';
import { Icon, type IconName } from '@/components/ui/icon';
import { ClientLinks } from '@/components/layout/ClientLinks';
import { Identicon } from '@/components/ui/Identicon';
import { PresenceDot } from '@/components/ui/PresenceDot';
import { cn } from '@/lib/utils';
import { springPop } from '@/lib/motion';
import { useIsMobile } from '@/lib/use-mobile';
import { useUiStore } from '@/stores/ui';
import { useDmStore, useUnreadCount, useUnreadIn } from '@/stores/dm';
import { PRESENCE_LABEL_KEY, usePresence } from '@/stores/presence';
import { useOwnerStore } from '@/stores/owner';
import { useT } from '@/lib/i18n';

/**
 * Якорь на цели «ЛС» в рейке. Свёрнутый док ЛС не оставляет на экране ничего
 * (см. DmDrawer), и эта кнопка — весь раздел разом: и вход в него, и место,
 * куда возвращается фокус, когда панель уезжает из-под клавиатуры. Id, а не
 * `data-testid`: тестовая метка не должна становиться опорой для работающего
 * кода — иначе её нельзя ни переименовать, ни снять.
 */
export const DM_ENTRY_ID = 'dm-entry';

/** Одна цель тулбара — общее описание для рейки и полосы. */
interface Target {
  key: 'direct' | 'admin';
  icon: IconName;
  label: string;
  active?: boolean;
  onClick?: () => void;
  testId?: string;
  /** Непрочитанное на цели. 0 — бейджа нет вовсе (см. `TargetButton`). */
  badge?: number;
}

/**
 * Узкая рейка у правого края экрана, за колонкой состава — вариант размещения
 * `1a` из референса (`reference/direct-messages/direct-messages-reference.html`):
 * раздел ЛС равноправен серверам, а не спрятан внутри одного из них (см.
 * `docs/plans/relay-2.0.md`). На десктопе — вертикальная рейка 64px, на узком
 * экране — горизонтальная полоса тех же целей НАД списком каналов (правого края
 * на телефоне нет: там колонки показываются по одной).
 *
 * Целей две: ЛС и админка. Звонка среди них нет — звонят не «вообще», а
 * человеку, и кнопка для этого стоит там, где он назван: в шапке беседы и в
 * карточке собеседника. Отдельная цель в рейке вела бы в никуда: выбирать
 * собеседника пришлось бы всё равно, то есть открывать те же ЛС.
 *
 * Цель «Админ» видна ОДНОМУ ВЛАДЕЛЬЦУ. Это не проверка прав — их проверяет
 * сервер на каждом событии панели (§9 протокола): кнопка, которую клиент не
 * нарисовал, ничего не запрещает. Просто остальным она вела бы в окно, которое
 * сервер тут же закрыл бы отказом.
 *
 * На `Direct` висит бейдж непрочитанного, под целями — лица тех, с кем говорили
 * последними (`RecentPeers`), и на каждом — точка присутствия из глобального
 * стора (`stores/presence.ts`, задача 2 плана B): по ней сразу видно, кому
 * дозвониться сейчас, а не только с кем недавно переписывались. Бейдж нужен
 * ровно там, где лиц не хватает: их шесть, а бесед может быть больше, и без
 * него непрочитанное в седьмой не видно НИГДЕ, пока раздел свёрнут.
 */
export function Toolbar() {
  const t = useT();
  const mobile = useIsMobile();
  const dmSection = useUiStore((s) => s.dmSection);
  const inDm = useUiStore((s) => s.view === 'dm');
  const toggleDmSection = useUiStore((s) => s.toggleDmSection);
  const adminOpen = useUiStore((s) => s.adminOpen);
  const setAdminOpen = useUiStore((s) => s.setAdminOpen);
  const owner = useOwnerStore((s) => s.owner);
  const unread = useUnreadCount();

  const targets: Target[] = [
    {
      key: 'direct',
      icon: 'message-square',
      label: t('toolbar.direct'),
      // Подсвечена и при свёрнутом списке: беседа на сцене — это тоже «ты в ЛС»,
      // и гаснуть кнопке в этот момент значит терять человека на экране.
      active: dmSection || inDm,
      onClick: toggleDmSection,
      testId: 'toolbar-direct',
      badge: unread,
    },
  ];

  if (owner) {
    targets.push({
      key: 'admin',
      icon: 'shield',
      label: t('toolbar.admin'),
      active: adminOpen,
      onClick: () => setAdminOpen(true),
      testId: 'toolbar-admin',
    });
  }

  return mobile ? <ToolbarStrip targets={targets} /> : <ToolbarRail targets={targets} />;
}

/**
 * Кнопка-цель.
 *
 * Два разных места для одного и того же названия: `title` — для наведения мышью
 * (человек видит текст рядом с курсором), `aria-label` — для скринридера (у
 * него нет курсора, и всплывающая подсказка мимо него проходит). У цели с
 * бейджем они расходятся: в подсказку идёт название, диктору — со счётом.
 */
function TargetButton({
  target,
  id,
  tooltip,
  accessibleLabel,
  className,
  showLabel,
  badgeRing,
}: {
  target: Target;
  /** Якорь для внешних ссылок на кнопку (см. DM_ENTRY_ID). */
  id?: string;
  tooltip: string;
  accessibleLabel: string;
  className: string;
  showLabel?: boolean;
  /** Чем обвести бейдж — цветом той панели, на которой он лежит. */
  badgeRing: string;
}) {
  return (
    <button
      type="button"
      id={id}
      data-testid={target.testId}
      title={tooltip}
      aria-label={accessibleLabel}
      onClick={target.onClick}
      className={className}
    >
      <Icon name={target.icon} className="text-[20px]" strokeWidth={1.8} />
      {showLabel && <span className="text-[11px] font-medium leading-none">{target.label}</span>}
      {/* Число, а не точка: цель одна на все беседы, и «где-то одно» с «везде
          понемногу» человек решает по-разному. Больше девяти не пишем — на
          16 точках это уже не число, а пятно; `aria-label` кнопки при этом
          несёт точный счёт (см. accessibleLabel). */}
      <AnimatePresence initial={false}>
        {!!target.badge && (
          <motion.span
            aria-hidden
            initial={{ scale: 0.4, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={{ scale: 0.4, opacity: 0 }}
            transition={springPop}
            className={cn(
              'absolute -right-0.5 -top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-danger px-1 text-[10px] font-bold leading-none text-white ring-2',
              badgeRing,
            )}
          >
            {target.badge > 9 ? '9+' : target.badge}
          </motion.span>
        )}
      </AnimatePresence>
    </button>
  );
}

/**
 * Название, которое озвучит скринридер: у цели с бейджем — со счётом. Бейдж
 * нарисован `aria-hidden`: цифра без своего названия («3») диктору ничего не
 * говорит, а вот «ЛС, 3 непрочитанные переписки» — говорит.
 */
function accessibleLabel(target: Target, unread: string): string {
  return target.badge ? `${target.label} — ${unread}` : target.label;
}

function ToolbarRail({ targets }: { targets: Target[] }) {
  const t = useT();
  return (
    <nav
      aria-label={t('toolbar.label')}
      // `relative z-30` — чтобы панель ЛС уезжала ЗА рейку, а не поверх неё
      // (см. DmDrawer): у позиционированного соседа иначе стопка выше.
      className="panel panel-rail relative z-30 flex w-16 shrink-0 flex-col items-center gap-2 border-l border-line py-3"
    >
      {targets.map((target) => (
        <TargetButton
          key={target.key}
          target={target}
          // Только в рейке: полоса на телефоне — это тот же компонент, и оба
          // разом на странице сделали бы id неоднозначным. Дока на телефоне
          // нет, возвращать фокус там некому.
          id={target.key === 'direct' ? DM_ENTRY_ID : undefined}
          tooltip={target.label}
          accessibleLabel={accessibleLabel(
            target,
            t('toolbar.direct.unread', { count: target.badge ?? 0 }),
          )}
          badgeRing="ring-bg-rail"
          className={cn(
            // focus-visible живёт в базовой строке, а не в одной из веток:
            // кольцо обязано следовать за целью в обоих состояниях, иначе таб
            // останавливается на невидимой точке экрана.
            'relative grid h-11 w-11 shrink-0 place-items-center rounded-[14px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-line-strong',
            target.active
              ? 'bg-bg-active text-text-header'
              : 'text-text-muted hover:bg-bg-hover hover:text-text-header',
          )}
        />
      ))}
      <RecentPeers />
      <ClientLinks layout="rail" />
    </nav>
  );
}

/**
 * Сколько лиц показывать. Одно число на обе раскладки — «последние, с кем
 * говорил» не должно значить разное в зависимости от ширины экрана.
 *
 * На телефоне шесть лиц по 44px с зазорами — это 304px. В невысоком окне
 * компьютера листаются только лица, нижние кнопки остаются на месте.
 */
const RECENT_PEERS = 6;

// Подсказка выходит за границы прокрутки, как в ServerRail.
function positionPeerTooltip(list: HTMLDivElement) {
  const face = list.querySelector(':scope > :hover');
  if (!face) return;
  const rect = face.getBoundingClientRect();
  list.style.setProperty('--peer-top', `${rect.top + rect.height / 2}px`);
}

/**
 * Стек лиц: с кем говорили последними.
 *
 * Это не украшение: панель со списком уезжает, стоит войти в канал (см.
 * `openText` в stores/ui.ts), и возвращаться к переписке через раскрытие
 * списка каждый раз — плохой размен. Лица закрывают частый случай: перейти к
 * тому, с кем и так переписываешься, — один клик, не открывая ничего.
 *
 * Порядок — тот же, что в списке (свежие первыми): `useDmStore` держит
 * `conversations` отсортированными, здесь берётся только начало.
 *
 * `strip` — раскладка полосы (телефон): лица встают в строку под двумя целями,
 * а не столбцом под разделителем. Компонент один на обе: выбор переписок,
 * непрочитанное и переход — одно и то же решение, и разъехаться этим двум
 * представлениям нельзя.
 */
function RecentPeers({ strip }: { strip?: boolean }) {
  const conversations = useDmStore((s) => s.conversations);
  const recent = conversations.slice(0, RECENT_PEERS);
  if (recent.length === 0) return null;

  if (strip) {
    return (
      // Полоса строго одна строка: разрастись во вторую значит съесть список
      // каналов, ради которого этот экран и открыт.
      <div className="-mx-2 mt-1.5 flex gap-1.5 overflow-x-auto border-t border-line px-2 pt-1.5">
        {recent.map((c) => (
          <PeerFace key={c.slug} conversation={c} strip />
        ))}
      </div>
    );
  }

  return (
    <>
      {/* Разделитель появляется вместе с лицами: пустой он отчёркивал бы
          пустоту — на свежей установке рейка и так короткая. */}
      <span className="my-1 h-0.5 w-8 shrink-0 rounded-full bg-white/10" />
      <div
        className="-my-1 flex min-h-0 w-full flex-col items-center gap-2 overflow-y-auto overscroll-contain py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        onPointerOver={(event) => positionPeerTooltip(event.currentTarget)}
        onScroll={(event) => positionPeerTooltip(event.currentTarget)}
      >
        {recent.map((c) => (
          <PeerFace key={c.slug} conversation={c} />
        ))}
      </div>
    </>
  );
}

/**
 * Одно лицо. Ник — во всплывающей подсказке слева (рейка стоит у правого края,
 * и подсказка вправо ушла бы за экран), отпечаток — нет: на четырёх десятках
 * пикселей он нечитаем, а само лицо и есть отпечаток, только рисунком (см.
 * lib/identicon.ts).
 *
 * Точка присутствия садится в НИЖНИЙ правый угол лица (30px) в обеих
 * раскладках, метка непрочитанного — в ВЕРХНИЙ: два разных сигнала об одном
 * человеке не должны бороться за один угол.
 *
 * В полосе (`strip`) от подсказки остаётся только цель и метка непрочитанного:
 * подсказки на телефоне не бывает — она держится на ховере, — а метку нельзя
 * вешать на внешний край, потому что внешнего края у горизонтальной полосы
 * нет: соседнее лицо стоит вплотную. Поэтому там точка ВНУТРИ цели.
 */
function PeerFace({ conversation, strip }: { conversation: DmConversation; strip?: boolean }) {
  const t = useT();
  const active = useUiStore((s) => s.dmRoom === conversation.slug);
  const openDm = useUiStore((s) => s.openDm);
  const unread = useUnreadIn(conversation.slug, active);
  const presence = usePresence(conversation.peer.fingerprint);
  const nick = conversation.peer.nick;
  // Кольцо, отделяющее точку от фона: рейка и полоса стоят на разных панелях
  // (`bg-rail` против `bg-sidebar`), и одно кольцо на обе выглядело бы швом.
  const ring = strip ? 'ring-bg-sidebar' : 'ring-bg-rail';
  // Явный `aria-label` кнопки побеждает её содержимое целиком — точка внутри
  // (пусть и с собственным `aria-label`) для скринридера пропадает без следа.
  // Слово присутствия обязано доехать сюда же, а не остаться цветом, который
  // не слышно: план прямо запрещает «статус одним цветом».
  const label = `${nick} — ${t(PRESENCE_LABEL_KEY[presence])}`;

  return (
    <div className="group/face relative shrink-0">
      <button
        type="button"
        onClick={() => openDm(conversation.slug, conversation.peer.fingerprint, nick)}
        aria-label={label}
        aria-current={active || undefined}
        className={cn(
          'grid h-11 w-11 place-items-center rounded-[14px] outline-none transition-[background-color,box-shadow,transform] duration-200',
          'hover:bg-bg-hover focus-visible:ring-2 focus-visible:ring-line-strong active:scale-95',
          active && 'bg-bg-active ring-1 ring-inset ring-white/15',
        )}
      >
        <span className="relative block h-[30px] w-[30px]">
          <Identicon fingerprint={conversation.peer.fingerprint} size={30} />
          <PresenceDot
            state={presence}
            size={10}
            className={cn('absolute -bottom-0.5 -right-0.5 ring-2', ring)}
          />
        </span>
      </button>

      {strip ? (
        // Точка непрочитанного у самого лица, а не в углу цели: цель 44px,
        // лицо в ней 30px, и метка в углу коробки висела бы в пустоте отдельно
        // от того, к чему относится. Знак и цвет — те же, что у строки списка
        // переписок (см. DmList); кольцо по цвету полосы отделяет её от
        // рисунка лица.
        unread && (
          <span
            aria-hidden
            className="pointer-events-none absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-accent-strong ring-2 ring-bg-sidebar"
          />
        )
      ) : (
        <>
          {/* Пилюля справа, а не слева: рейка съехала к правому краю экрана, и
              метка «здесь есть непрочитанное» должна лежать на внешней стороне,
              иначе она упирается в сцену. */}
          <span
            aria-hidden
            className={cn(
              // Токен, а не `bg-white`: в светлой теме рейка сама почти белая
              // (--color-bg-rail: #e8eaee), и белая метка на ней исчезала —
              // контраст 1.13:1. `accent-strong` инвертируется вместе с темой и
              // красит те же три остальных места, где нарисовано непрочитанное.
              'pointer-events-none absolute -right-2 top-1/2 w-1 -translate-y-1/2 rounded-l bg-accent-strong transition-all duration-200',
              active ? 'h-8' : 'h-0 opacity-0 group-hover/face:h-4 group-hover/face:opacity-100',
              unread && !active && 'h-2 opacity-100',
            )}
          />

          <span
            role="tooltip"
            className={cn(
              'glass glass-3 pointer-events-none fixed right-16 top-[var(--peer-top)] z-30 mr-1 -translate-y-1/2',
              'translate-x-[6px] scale-95 whitespace-nowrap px-3 py-1.5 text-[13px] font-semibold text-text-header opacity-0 shadow-xl',
              'transition-all duration-150 group-hover/face:translate-x-0 group-hover/face:scale-100 group-hover/face:opacity-100',
            )}
          >
            {nick}
            <span className="absolute left-full top-1/2 -ml-px h-2 w-2 -translate-y-1/2 rotate-45 bg-bg-elev" />
          </span>
        </>
      )}
    </div>
  );
}

function ToolbarStrip({ targets }: { targets: Target[] }) {
  const t = useT();
  return (
    <nav
      aria-label={t('toolbar.label')}
      className="panel panel-sidebar flex shrink-0 flex-col border-b border-line px-2 py-2"
    >
      <div className="flex gap-1.5">
        {targets.map((target) => (
          <TargetButton
            key={target.key}
            target={target}
            tooltip={target.label}
            accessibleLabel={accessibleLabel(
              target,
              t('toolbar.direct.unread', { count: target.badge ?? 0 }),
            )}
            badgeRing="ring-bg-sidebar"
            showLabel
            className={cn(
              // Та же логика, что и в рейке: кольцо — в базовой строке, вне веток.
              'relative flex min-h-[56px] flex-1 flex-col items-center justify-center gap-1 rounded-[10px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-line-strong',
              target.active
                ? 'bg-bg-active text-text-header'
                : 'text-text-muted hover:bg-bg-hover hover:text-text-header',
            )}
          />
        ))}
        <ClientLinks layout="strip" />
      </div>
      <RecentPeers strip />
    </nav>
  );
}
