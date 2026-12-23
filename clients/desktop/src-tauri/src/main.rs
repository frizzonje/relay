// Не открывать лишнее консольное окно на Windows в release. Не удалять.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// Собирается на Tauri 2.11 (`cargo tauri build` → .app/.dmg проверено на macOS
// arm64). Нативные фичи поверх web-UI, обмен — через события Tauri (капабилити
// удалённого UI даёт только `core:event`, без кастомных команд):
//   • Rust → webview: событие `ptt` (bool) от глобального хоткея (см. lib/desktop.ts),
//     `desktop-settings` — текущее состояние настроек оболочки;
//   • webview → Rust: `voice-status` ({in_call, muted}) обновляет трей,
//     `call-ringing` ({ringing, nick, video, notify}) — входящий вызов: окно
//     поверх всего, вызов в трее и системное окошко, `desktop-settings-get`
//     запрашивает настройки, `set-ptt-shortcut`
//     (комбинация или null) переназначает хоткей, `set-autostart` (bool) —
//     автозапуск, `switch-server` возвращает окно на экран выбора сервера.
//
// Единственная пара событий с ответом — личность: `identity-request` (op `key`
// или `sign`) → `identity-reply` с тем же `id`. Ключ устройства живёт в Rust и
// в webview не попадает (см. identity.rs).

mod identity;
mod screen_audio;
mod settings;

use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Listener, Manager, Wry,
};
use serde_json::json;
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_updater::UpdaterExt;

use settings::{to_accelerator, Settings, DEFAULT_PTT};

/// Аргумент, с которым оболочку запускает автозапуск: окно при входе в систему
/// не показываем, приложение просто садится в трей. Попадает в запись
/// автозагрузки при инициализации плагина autostart; обычный запуск (двойной
/// клик) окно открывает как всегда.
const HIDDEN_ARG: &str = "--hidden";

/// Разделяемое состояние: текущий зарегистрированный PTT-хоткей (чтобы отличать
/// его в общем хендлере и уметь переназначить) и последний статус звонка.
#[derive(Default)]
struct AppState {
    ptt: Mutex<Option<Shortcut>>,
    /// Идёт ли уже web-проверка обновлений (события `check-updates`). Гасит
    /// дубли: мост шлёт notify=true на каждый (пере)запуск фронта, и они
    /// накладывались на ручную проверку/стартовый нативный поток — несколько
    /// `updater.check()` в одну секунду засоряли канал `update-status` и роняли
    /// события. Пока флаг взведён — новый `check-updates` просто игнорируем.
    checking: AtomicBool,
    /// Адрес локального экрана выбора сервера (`index.html` оболочки). Снимаем
    /// его с окна при старте, ДО того как пикер уведёт webview на origin
    /// сервера: схема у собранного приложения платформенная (`tauri://localhost`
    /// на macOS/Linux, `http://tauri.localhost` на Windows, dev-URL в отладке),
    /// так что хардкодить её нельзя — берём то, с чего окно фактически началось.
    picker_url: Mutex<Option<tauri::Url>>,
    /// Настройки оболочки (PTT-хоткей, автозапуск) — см. `settings.rs`.
    settings: Mutex<Settings>,
    /// Что показывает трей — см. `TrayState`.
    tray: Mutex<TrayState>,
    /// Почему не удалось применить хоткей/автозапуск. Держим до следующей
    /// попытки: web-UI загружается позже старта и должен узнать про осечку
    /// (например «F8 занят другой программой»), а не гадать, почему молчит PTT.
    ptt_error: Mutex<Option<String>>,
    autostart_error: Mutex<Option<String>>,
}

/// Статус звонка, приходящий из web-UI событием `voice-status`.
#[derive(serde::Deserialize)]
struct VoiceStatus {
    in_call: bool,
    muted: bool,
}

/// Входящий вызов, приходящий из web-UI событием `call-ringing`.
/// Поля кроме `ringing` нужны только на его начале, поэтому `default`:
/// конец вызова — это `{ "ringing": false }` и больше ничего.
#[derive(serde::Deserialize)]
struct CallRinging {
    ringing: bool,
    #[serde(default)]
    nick: String,
    #[serde(default)]
    video: bool,
    #[serde(default)]
    notify: bool,
}

/// Что показывает трей. Три поля, а не одно на всех: входящий вызов разговор
/// НЕ отменяет, а временно вытесняет — отзвонит, и статус обязан вернуться к
/// тому, что было, а не к «не в эфире».
#[derive(Default, Clone, Copy)]
struct TrayState {
    ringing: bool,
    in_call: bool,
    muted: bool,
}

/// Что решила `init_linux_env` — печатаем это из main(), когда `ulog` уже можно
/// звать без риска (ctor выполняется до всей инициализации процесса).
#[cfg(target_os = "linux")]
static LINUX_ENV_NOTE: Mutex<String> = Mutex::new(String::new());

/// Окружение WebKitGTK. ОБЯЗАТЕЛЬНО в ctor, а не в `setup()`: GTK/WebKit читают
/// эти переменные при инициализации, которая происходит раньше, чем Tauri отдаст
/// нам управление — правки из `setup()` движок уже не увидит.
///
/// Железное правило: переменную, которую пользователь задал сам, НЕ трогаем.
/// Иначе человек, обходящий баг своего драйвера через `WEBKIT_DISABLE_*`,
/// получает наш перебивающий default и не может ничего сделать.
#[cfg(target_os = "linux")]
#[ctor::ctor]
fn init_linux_env() {
    // Ставим только то, чего пользователь не задавал.
    fn set_default(notes: &mut Vec<String>, key: &str, val: &str, why: &str) {
        if std::env::var_os(key).is_some() {
            notes.push(format!("{key}=<user>"));
        } else {
            std::env::set_var(key, val);
            notes.push(format!("{key}={val}({why})"));
        }
    }

    let mut notes: Vec<String> = Vec::new();

    // DMABUF-рендер WebKitGTK ломался на проприетарном NVIDIA до 2.46 (белое/
    // чёрное окно) — там его надо гасить. С 2.46 upstream сам отключает DMABUF
    // на проблемных драйверах, а принудительный запрет на свежих версиях (Arch
    // и прочие rolling с 2.48+) сам по себе даёт глюки софтверного пути.
    // Поэтому смотрим на версию: геттеры webkit_get_*_version() — простые
    // функции без побочных эффектов, инициализации GTK не требуют.
    let (maj, min) = unsafe {
        (
            webkit2gtk_sys::webkit_get_major_version(),
            webkit2gtk_sys::webkit_get_minor_version(),
        )
    };
    if (maj, min) < (2, 46) {
        set_default(&mut notes, "WEBKIT_DISABLE_DMABUF_RENDERER", "1", "webkit<2.46");
        // Композитинг гасим ТОЛЬКО заодно со старым webkit: на 2.46+ это
        // выключает аппаратный путь целиком и само по себе рисует артефакты.
        set_default(&mut notes, "WEBKIT_DISABLE_COMPOSITING_MODE", "1", "webkit<2.46");
    } else {
        notes.push(format!("webkit {maj}.{min} → рендер не трогаем"));
    }

    // GDK_BACKEND НЕ навязываем. Раньше здесь стояло `wayland,x11` под Wayland и
    // жёсткий `x11` иначе — но на Wayland-сессии GTK и так выберет wayland, а
    // насильный `x11` ломал запуск там, где Xwayland не поднят.
    if std::env::var("XDG_SESSION_TYPE").unwrap_or_default() == "wayland" {
        // Explicit sync в проприетарном NVIDIA до 555 подвешивал композитор;
        // переменная безобидна на остальных драйверах.
        set_default(&mut notes, "__NV_DISABLE_EXPLICIT_SYNC", "1", "nvidia/wayland");
    }

    *LINUX_ENV_NOTE.lock().unwrap() = notes.join(", ");
}

fn main() {
    // Слепок окружения в лог: по нему видно, какой graphics-путь у машины
    // пользователя, когда «не работает» без единой ошибки на экране. Сами
    // переменные выставлены раньше, в `init_linux_env` (ctor).
    #[cfg(target_os = "linux")]
    {
        let (maj, min) = unsafe {
            (
                webkit2gtk_sys::webkit_get_major_version(),
                webkit2gtk_sys::webkit_get_minor_version(),
            )
        };
        let env = |k: &str| std::env::var(k).unwrap_or_else(|_| "-".into());
        ulog(&format!(
            "linux env: webkit {maj}.{min}, session={}, wayland={}, gdk-backend={}, applied: {}",
            env("XDG_SESSION_TYPE"),
            env("WAYLAND_DISPLAY"),
            env("GDK_BACKEND"),
            LINUX_ENV_NOTE.lock().unwrap(),
        ));
    }

    tauri::Builder::default()
        .manage(AppState::default())
        // Второй запуск не плодит процесс/окно — показываем и фокусируем текущее.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.set_focus();
            }
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        // Обновления. Проверка идёт ДВУМЯ путями: (1) нативно из Rust при старте
        // и по пункту трея «Проверить обновления» — надёжно, без веб-моста;
        // (2) best-effort из web-настроек (события `check-updates`/`install-update`).
        // Ничего не ставится само: находим апдейт → нативный диалог «Обновить?».
        // Не Microsoft — решение и момент установки за пользователем.
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Автозапуск при входе в систему. По умолчанию ВЫКЛЮЧЕН и включается
        // только тумблером в настройках — плагин сам ничего не регистрирует,
        // здесь лишь готовится менеджер. Аргумент `--hidden` попадает в запись
        // автозапуска: при входе в систему окно не лезет в лицо, relay садится
        // в трей (открыть — пункт «Открыть relay»).
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec![HIDDEN_ARG]),
        ))
        // Глобальный push-to-talk. Хоткей регистрируется в `.setup()` (дефолт) и
        // может быть переназначен фронтом. Общий хендлер отсеивает чужие
        // регистрации по сохранённому шорткату и эмитит в webview `ptt` c булевым
        // payload (true — зажат, false — отпущен). Дальше событие ловит
        // lib/desktop.ts и открывает/закрывает микрофон.
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    let is_ptt =
                        app.state::<AppState>().ptt.lock().unwrap().as_ref() == Some(shortcut);
                    if !is_ptt {
                        return;
                    }
                    let pressed = matches!(event.state(), ShortcutState::Pressed);
                    let _ = app.emit("ptt", pressed);
                })
                .build(),
        )
        .setup(|app| {
            let handle = app.handle().clone();

            // Окно создаём сами (в конфиге `create: false`): только у билдера
            // есть `on_new_window`, а без него WKWebView/WebView2 молча глотают
            // клик по `<a target="_blank">` — ссылку из чата можно было только
            // скопировать руками.
            build_main_window(&handle)?;

            // Запоминаем стартовый URL окна — это и есть экран выбора сервера
            // (навигация на сервер случится позже, по клику в пикере).
            if let Some(win) = handle.get_webview_window("main") {
                if let Ok(url) = win.url() {
                    *handle.state::<AppState>().picker_url.lock().unwrap() = Some(url);
                }
            }

            // Запуск из автозапуска (`--hidden`) — прячем окно, relay садится в
            // трей. Обычный запуск НИЧЕГО не трогает: окно остаётся видимым по
            // конфигу, как и до появления автозапуска.
            //
            // Обратный вариант (`visible: false` в конфиге + показывать окно
            // отсюда) убрал бы кратковременную вспышку окна при входе в систему,
            // но ценой того, что ЛЮБОЙ запуск начинает зависеть от этой строчки:
            // не сработала — клиент без интерфейса, достать только из трея.
            // Цена ошибки несимметрична, а живьём проверить на всех трёх ОС пока
            // нечем, поэтому осознанно оставляем вспышку.
            let hidden_start = std::env::args().any(|a| a == HIDDEN_ARG);
            if hidden_start {
                if let Some(win) = handle.get_webview_window("main") {
                    let _ = win.hide();
                }
            }
            ulog(&format!("start (hidden={hidden_start})"));

            // Настройки оболочки: хоткей и автозапуск переживают перезапуск и
            // смену сервера, поэтому читаются из своего файла, а не из web-UI.
            let (loaded, err) = Settings::load(&handle);
            if let Some(e) = err {
                ulog(&format!("settings load: {e} (беру значения по умолчанию)"));
            }
            *handle.state::<AppState>().settings.lock().unwrap() = loaded;

            build_tray(&handle)?;

            // Linux: WebKitGTK на необработанный `permission-request` отвечает
            // отказом, а wry (0.55) на webkitgtk обработчик не вешает вовсе
            // (в отличие от своих же Windows/macOS/Android-бэкендов) — из-за
            // этого getUserMedia ВСЕГДА падал с NotAllowedError («нет доступа
            // к микрофону»). Разрешаем запросы медиа-устройств сами: webview
            // показывает только сервер, который пользователь выбрал в пикере,
            // так что доступ к микрофону — его осознанный выбор (как в любом
            // десктоп-мессенджере). Прочие типы запросов не трогаем — false
            // отдаёт их дефолтному обработчику (отказ). Заодно включаем
            // enable-webrtc: RTCPeerConnection в WebKitGTK по умолчанию
            // выключен (флаг появился в 2.38), без него звонок упал бы сразу
            // после выдачи микрофона.
            #[cfg(target_os = "linux")]
            if let Some(win) = handle.get_webview_window("main") {
                let _ = win.with_webview(|webview| {
                    use webkit2gtk::glib::prelude::*;
                    use webkit2gtk::{
                        DeviceInfoPermissionRequest, PermissionRequestExt, SettingsExt,
                        UserMediaPermissionRequest, WebViewExt,
                    };
                    let wv = webview.inner();
                    if let Some(s) = WebViewExt::settings(&wv) {
                        s.set_enable_media_stream(true);
                        s.set_enable_webrtc(true);
                    }
                    wv.connect_permission_request(|_, req| {
                        let media = req.is::<UserMediaPermissionRequest>()
                            || req.is::<DeviceInfoPermissionRequest>();
                        ulog(&format!(
                            "webview permission-request {}: {}",
                            req.type_(),
                            if media { "allow" } else { "default(deny)" }
                        ));
                        if media {
                            req.allow();
                        }
                        media
                    });
                    ulog("linux webview: media permission handler installed");
                });
            }

            // PTT-хоткей из настроек (по умолчанию F8; `null` — пользователь его
            // выключил). Осечку не глушим: запоминаем причину и показываем её в
            // настройках, когда web-UI дойдёт до `desktop-settings-get`.
            let saved_ptt = handle
                .state::<AppState>()
                .settings
                .lock()
                .unwrap()
                .ptt
                .clone();
            match apply_ptt(&handle, saved_ptt.as_deref()) {
                // В логе видно, какая клавиша реально встала — первый вопрос
                // при жалобе «push-to-talk молчит».
                Ok(()) => ulog(&format!("ptt registered: {:?}", saved_ptt)),
                Err(e) => {
                    ulog(&format!("ptt {saved_ptt:?}: {e}"));
                    *handle.state::<AppState>().ptt_error.lock().unwrap() = Some(e);
                }
            }

            // Автозапуск: включённая запись могла устареть (приложение переехало,
            // AppImage перенесли) — тогда перерегистрируем её на текущий путь.
            reconcile_autostart(&handle);

            // Экран выбора сервера доложил, что в движке нет WebRTC (см.
            // checkWebrtc в src/main.js). Пишем в лог: по файлу с машины
            // пользователя сразу видно, почему «голоса нет», без переписки.
            handle.listen("webrtc-missing", move |event| {
                ulog(&format!(
                    "WEBRTC MISSING: движок собран без WebRTC, звонки невозможны. ua={}",
                    event.payload()
                ));
            });

            // Личность: web-UI просит публичный ключ и подписи, ключ остаётся
            // здесь. Вешаем до всего остального веб-обмена — это первое, о чём
            // страница спрашивает, едва загрузившись.
            identity::wire(&handle);

            // web-UI сообщает состояние звонка → перерисовываем трей.
            let h = handle.clone();
            handle.listen("voice-status", move |event| {
                if let Ok(s) = serde_json::from_str::<VoiceStatus>(event.payload()) {
                    let cur = {
                        let app = h.state::<AppState>();
                        let mut tray = app.tray.lock().unwrap();
                        tray.in_call = s.in_call;
                        tray.muted = s.muted;
                        *tray
                    };
                    update_tray(&h, cur);
                }
            });

            // Входящий вызов (задача 9 плана B): поднять окно и сказать о
            // вызове там, где web-UI сказать не может.
            //
            // Окно поднимаем ТОЛЬКО здесь и только на начале вызова — не на
            // любом событии моста: это единственное, ради чего оболочка звонку
            // вообще нужна. Свёрнутое в трей окно свой тост не покажет никак, и
            // всё, что остаётся человеку без этой строчки, — звук неизвестно
            // откуда.
            //
            // Системное окошко рисуем здесь же, а НЕ в web-UI, и это не
            // дублирование, а его отсутствие: у WKWebView (macOS) `Notification`
            // API нет вовсе, а у WebView2 (Windows) он упирается в разрешения
            // хоста. Показать окошко должен ровно один — кто именно, решает
            // страница и говорит полем `notify` (в оболочке она своего не
            // показывает; см. `notifyCall` в apps/web/lib/notify.ts).
            let h = handle.clone();
            handle.listen("call-ringing", move |event| {
                let Ok(c) = serde_json::from_str::<CallRinging>(event.payload()) else {
                    return;
                };
                let cur = {
                    let state = h.state::<AppState>();
                    let mut tray = state.tray.lock().unwrap();
                    tray.ringing = c.ringing;
                    *tray
                };
                update_tray(&h, cur);
                if !c.ringing {
                    return;
                }
                ulog(&format!(
                    "call ringing (video={}, notify={})",
                    c.video, c.notify
                ));
                // Окошко не отзываем по концу вызова: плагин уведомлений
                // отданное системе окошко назад не берёт. Оно самоистечёт, а
                // «принять»/«отклонить» живут в окне, которое к этому моменту
                // уже поднято (в Electron-оболочке окошко закрывается — см.
                // `endNotification` там).
                if c.notify {
                    // Ник — заголовок окошка; пустым он приходить не должен, но
                    // окошко «» вместо имени было бы хуже, чем имя приложения.
                    let title = if c.nick.is_empty() {
                        "relay".to_string()
                    } else {
                        c.nick.clone()
                    };
                    let _ = h
                        .notification()
                        .builder()
                        .title(title)
                        .body(if c.video {
                            "Входящий видеозвонок"
                        } else {
                            "Входящий вызов"
                        })
                        .show();
                }
                // Показ окна — на главном потоке: событие моста приходит не с
                // него (тот же приём, что у `screen-picker` ниже).
                let app = h.clone();
                let _ = h.run_on_main_thread(move || show_main(&app));
            });

            // web-UI спрашивает текущие настройки оболочки. Отвечаем событием
            // `desktop-settings` — оно же служит признаком «оболочка умеет в
            // настройки»: старая версия не ответит, и UI их просто не покажет.
            let h = handle.clone();
            handle.listen("desktop-settings-get", move |_event| emit_settings(&h));

            // web-UI переназначает PTT-хоткей. Payload — комбинация в формате
            // веб-хоткеев (`Ctrl+Shift+KeyT`) или `null`, если хоткей выключают.
            let h = handle.clone();
            handle.listen("set-ptt-shortcut", move |event| {
                // Старые сборки web-UI слали голую строку — `Option<String>`
                // разбирает и её, так что мост остаётся совместимым.
                let Ok(combo) = serde_json::from_str::<Option<String>>(event.payload()) else {
                    return;
                };
                set_ptt(&h, combo);
                emit_settings(&h);
            });

            // web-UI переключает автозапуск (payload — bool).
            let h = handle.clone();
            handle.listen("set-autostart", move |event| {
                let Ok(on) = serde_json::from_str::<bool>(event.payload()) else {
                    return;
                };
                set_autostart(&h, on);
                emit_settings(&h);
            });

            // web-UI просит вернуть на экран выбора сервера (кнопка в настройках).
            let h = handle.clone();
            handle.listen("switch-server", move |_event| {
                show_picker(&h);
            });

            // Демонстрация экрана: нативный захват системного звука БЕЗ голосов
            // самого relay (WASAPI process-loopback exclude на Windows; вне неё —
            // no-op). Web-UI шлёт start/stop, Rust отдаёт PCM-кадры событиями.
            let h = handle.clone();
            handle.listen("screen-audio-start", move |event| {
                screen_audio::start(&h, screen_audio::requested_channels(event.payload()));
            });
            handle.listen("screen-audio-stop", move |_event| {
                screen_audio::stop();
            });

            // Выбор источника демонстрации рисует сам движок (на Windows —
            // модальное окно WebView2 поверх нашего). web-UI отбивает нам его
            // открытие и закрытие (payload — bool). Нужно это за двумя вещами:
            //
            // 1) Диагностика. Есть жалоба «нажал демонстрацию, нажал Отмену —
            //    окно встало намертво». По логу сразу видно, дожил ли web-слой до
            //    закрытия пикера: пришло `open` без `close` — встало внутри
            //    модалки движка, пришли оба — дальше смотреть уже наш код.
            // 2) Побудка. Пока модальное окно движка живо, оно крутит СВОЙ цикл
            //    сообщений; после его закрытия наш цикл иногда остаётся без
            //    событий и не перерисовывает окно — снаружи это и выглядит как
            //    «зависло». Дело поправимое: любое сообщение, доставленное в
            //    главный поток, будит цикл, а заодно возвращает окну фокус.
            let h = handle.clone();
            handle.listen("screen-picker", move |event| {
                let open = serde_json::from_str::<bool>(event.payload()).unwrap_or(false);
                ulog(&format!(
                    "screen picker {}",
                    if open { "opened" } else { "closed" }
                ));
                if open {
                    return;
                }
                let app = h.clone();
                let _ = h.run_on_main_thread(move || {
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.set_focus();
                    }
                });
            });

            // Обновления по запросу из web-настроек. `check-updates` ({notify})
            // только проверяет и докладывает статус (мост зовёт тихо при старте с
            // notify=true → системная подсказка, если что-то вышло). `install-update`
            // ставит и перезапускает — приходит лишь по кнопке «Установить». Так
            // пользователь сам решает, когда обновляться (см. lib/desktop.ts).
            let h = handle.clone();
            handle.listen("check-updates", move |event| {
                let notify = serde_json::from_str::<CheckArgs>(event.payload())
                    .map(|a| a.notify)
                    .unwrap_or(false);
                let app = h.clone();
                tauri::async_runtime::spawn(async move { check_updates(app, notify).await });
            });
            let h = handle.clone();
            handle.listen("install-update", move |_event| {
                let app = h.clone();
                tauri::async_runtime::spawn(async move { install_update(app).await });
            });

            // Нативная проверка обновлений при старте — НЕ зависит от web→Rust
            // моста (на удалённом origin он ненадёжен). Ждём прогрузку окна,
            // тихо проверяем; есть апдейт → нативный диалог с выбором. Если всё
            // актуально или сеть недоступна — молчим, не мешаем.
            let h = handle.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_secs(4)).await;
                native_update_flow(h, false).await;
            });

            Ok(())
        })
        // След навигаций webview в тот же диагностический лог: когда у
        // пользователя «сервер не грузится» молча, по паре started/finished
        // видно, дошла ли навигация до сети и чем кончилась.
        .on_page_load(|_, payload| {
            let phase = match payload.event() {
                tauri::webview::PageLoadEvent::Started => "started",
                tauri::webview::PageLoadEvent::Finished => "finished",
            };
            ulog(&format!("page load {phase}: {}", payload.url()));
        })
        .run(tauri::generate_context!())
        .expect("failed to run relay desktop");
}

/// Payload события `check-updates`: `notify=true` (тихая проверка от моста при
/// старте) разрешает системную подсказку о найденном апдейте; кнопка в настройках
/// шлёт `false` — там результат и так виден в UI.
#[derive(serde::Deserialize)]
struct CheckArgs {
    #[serde(default)]
    notify: bool,
}

/// Доложить web-UI статус обновления событием `update-status`. `state` —
/// checking | up-to-date | available | installing | error (+ version/message).
fn emit_update_status(app: &AppHandle, value: serde_json::Value) {
    let _ = app.emit("update-status", value);
}

/// Диагностический лог: строка в stderr + append в `$HOME/relay-update.log`.
/// Начинался как лог апдейтера, теперь туда же пишем окружение Linux и след
/// навигаций webview — чтобы по одному файлу с машины пользователя видеть,
/// на каком шаге всё встало (файл не переименовываем, его уже знают).
fn ulog(msg: &str) {
    eprintln!("[relay-update] {msg}");
    if let Ok(home) = std::env::var("HOME") {
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(format!("{home}/relay-update.log"))
        {
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let _ = writeln!(f, "{ts} {msg}");
        }
    }
}

/// Одна попытка проверки релизов с ЖЁСТКИМ таймаутом. Плагинный `.timeout()` при
/// некоторых зависаниях (IPv6-stall и т.п.) не отменяет запрос — оборачиваем
/// будущее в `tokio::time::timeout`, который гарантированно бросает его: вместо
/// вечного «Проверяю...» получаем ошибку. Возвращаем найденный `Update` (нужен
/// для загрузки) либо человекочитаемую строку ошибки.
async fn check_once(app: &AppHandle, secs: u64) -> Result<Option<tauri_plugin_updater::Update>, String> {
    let updater = match app.updater_builder().timeout(Duration::from_secs(secs)).build() {
        Ok(u) => u,
        Err(e) => {
            ulog(&format!("updater build failed: {e}"));
            return Err(e.to_string());
        }
    };
    ulog(&format!("check() start (hard timeout {secs}s)"));
    match tokio::time::timeout(Duration::from_secs(secs), updater.check()).await {
        Ok(Ok(opt)) => {
            ulog(&format!("check() ok -> {:?}", opt.as_ref().map(|u| u.version.clone())));
            Ok(opt)
        }
        Ok(Err(e)) => {
            ulog(&format!("check() error: {e}"));
            Err(e.to_string())
        }
        Err(_elapsed) => {
            ulog(&format!("check() HARD TIMEOUT after {secs}s"));
            Err(format!("нет ответа от GitHub за {secs}с (таймаут)"))
        }
    }
}

/// Проверка релизов с АВТО-РЕТРАЕМ. Раньше проверка «работала через раз, помогал
/// только перезапуск»: причина — happy-eyeballs/IPv6-stall на первом соединении,
/// а свежий процесс просто вытягивал удачный маршрут. Жёсткий таймаут превращал
/// зависание в ошибку, но НЕ давал успеха — отсюда «раз через раз». Одна повторная
/// попытка после короткой паузы (новое соединение/DNS) убирает большинство
/// осечек, не заставляя пользователя перезапускаться. Успех сразу возвращаем;
/// повторяем только транзиентную ошибку/таймаут.
async fn run_check(app: &AppHandle, secs: u64) -> Result<Option<tauri_plugin_updater::Update>, String> {
    const ATTEMPTS: u32 = 2;
    let mut last_err = String::new();
    for attempt in 1..=ATTEMPTS {
        match check_once(app, secs).await {
            Ok(opt) => return Ok(opt),
            Err(e) => {
                last_err = e;
                if attempt < ATTEMPTS {
                    ulog(&format!("check() retry {attempt}/{ATTEMPTS} after error: {last_err}"));
                    tokio::time::sleep(Duration::from_millis(1500)).await;
                }
            }
        }
    }
    Err(last_err)
}

/// Проверить релизы и доложить статус. НИЧЕГО не ставит — установка только по
/// явному `install-update`. Канал — стабильные `desktop-v*` (endpoint/pubkey в
/// tauri.conf.json → `plugins.updater`); nightly-пре-релизы сюда не попадают.
async fn check_updates(app: AppHandle, notify: bool) {
    ulog(&format!("check-updates received (notify={notify})"));
    // Коалесинг конкурентных проверок: пока одна идёт, следующий `check-updates`
    // просто пропускаем — иначе несколько `updater.check()` в одну секунду
    // засоряют канал `update-status`, а запоздавшие события роняют/перекрывают
    // друг друга. Флаг снимаем сразу после проверки (до эмита статуса).
    if app
        .state::<AppState>()
        .checking
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        ulog("check-updates skipped (already in flight)");
        return;
    }
    // ВАЖНО: фоновая/авто проверка НЕ шлёт `checking` в UI — «Проверяю…» ставит
    // только кнопка настроек локально (см. checkForUpdates в lib/desktop.ts).
    // Иначе запоздавший фоновый `checking` перекрывал уже показанный результат и
    // кнопка залипала на «Проверяю…».
    let result = run_check(&app, 20).await;
    app.state::<AppState>()
        .checking
        .store(false, Ordering::Release);
    match result {
        Ok(Some(update)) => {
            emit_update_status(&app, json!({ "state": "available", "version": update.version }));
            if notify {
                // Ненавязчиво: подсказка, а не принудительная установка.
                let _ = app
                    .notification()
                    .builder()
                    .title("Доступно обновление relay")
                    .body(format!(
                        "Версия {} — откройте Настройки, чтобы установить.",
                        update.version
                    ))
                    .show();
            }
        }
        Ok(None) => emit_update_status(&app, json!({ "state": "up-to-date" })),
        Err(msg) => emit_update_status(&app, json!({ "state": "error", "message": msg })),
    }
}

/// Скачать и установить свежий релиз, затем перезапуститься. Приходит только по
/// кнопке «Установить и перезапустить» — явное согласие пользователя.
async fn install_update(app: AppHandle) {
    ulog("install-update received");
    // Тут же качается ~3 МБ .app.tar.gz — таймаут щедрее под медленные сети.
    match run_check(&app, 120).await {
        Ok(Some(update)) => {
            emit_update_status(&app, json!({ "state": "installing", "version": update.version }));
            ulog(&format!("downloading {}", update.version));
            if let Err(e) = update.download_and_install(|_chunk, _total| {}, || {}).await {
                ulog(&format!("install failed: {e}"));
                emit_update_status(&app, json!({ "state": "error", "message": e.to_string() }));
                return;
            }
            ulog("installed, restarting");
            // На всех платформах перезапуск применяет свежую версию сразу.
            app.restart();
        }
        Ok(None) => emit_update_status(&app, json!({ "state": "up-to-date" })),
        Err(msg) => emit_update_status(&app, json!({ "state": "error", "message": msg })),
    }
}

/// Нативный сценарий обновления: проверить релизы из Rust (без web-моста) и,
/// если апдейт есть, спросить нативным диалогом «Обновить сейчас?». Согласие →
/// загрузка+установка+перезапуск (переиспользуем `install_update`). `announce`:
/// при ручном вызове (трей) сообщаем результат даже когда всё актуально или
/// проверка не удалась; при тихой стартовой проверке — молчим.
async fn native_update_flow(app: AppHandle, announce: bool) {
    ulog(&format!("native flow start (announce={announce})"));
    match run_check(&app, 30).await {
        Ok(Some(update)) => {
            let version = update.version.clone();
            // Тихая стартовая проверка при спрятанном окне — это запуск из
            // автозапуска: модалка поверх всего при входе в систему грубее
            // некуда. Ограничиваемся системной подсказкой, поставить обновление
            // человек сможет из настроек или пункта трея, когда сам захочет.
            let visible = app
                .get_webview_window("main")
                .and_then(|w| w.is_visible().ok())
                .unwrap_or(true);
            if !announce && !visible {
                ulog(&format!(
                    "native flow: {version} available, window hidden → notify only"
                ));
                let _ = app
                    .notification()
                    .builder()
                    .title("Доступно обновление relay")
                    .body(format!(
                        "Версия {version} — откройте Настройки, чтобы установить."
                    ))
                    .show();
                return;
            }
            ulog(&format!("native flow: {version} available, asking user"));
            let confirmed = app
                .dialog()
                .message(format!(
                    "Доступна новая версия relay — {version}.\nУстановить сейчас? Приложение перезапустится."
                ))
                .title("Обновление relay")
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Обновить".to_string(),
                    "Позже".to_string(),
                ))
                .blocking_show();
            if confirmed {
                ulog("native flow: user confirmed → install");
                install_update(app).await;
            } else {
                ulog("native flow: user postponed");
            }
        }
        Ok(None) => {
            ulog("native flow: up-to-date");
            if announce {
                let _ = app
                    .dialog()
                    .message("У вас последняя версия relay.")
                    .title("Обновление relay")
                    .blocking_show();
            }
        }
        Err(e) => {
            ulog(&format!("native flow: check failed: {e}"));
            if announce {
                let _ = app
                    .dialog()
                    .message(format!("Не удалось проверить обновления:\n{e}"))
                    .title("Обновление relay")
                    .kind(MessageDialogKind::Error)
                    .blocking_show();
            }
        }
    }
}

/// Главное окно по конфигу + маршрутизация ссылок, просящих новое окно.
///
/// Чужой origin (ссылка в чате) уходит в системный браузер: внутри оболочки
/// человек бы ушёл с relay без дороги назад, а чужая страница сидела бы рядом
/// с мостом событий. Свой origin (вложения, скачивание из лайтбокса) остаётся
/// как было — отказ: системный браузер без куки сессии получил бы 401.
fn build_main_window(app: &AppHandle) -> tauri::Result<()> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .cloned()
        .ok_or_else(|| tauri::Error::WindowNotFound)?;

    // Origin текущей страницы. Снимаем на старте загрузки, а не спрашиваем у
    // окна в колбэке: тот вызывается на главном потоке посреди обработки
    // события webview, и синхронный `url()` оттуда — лишний риск.
    let page_origin: std::sync::Arc<Mutex<Option<url::Origin>>> = Default::default();
    let on_load = page_origin.clone();

    tauri::WebviewWindowBuilder::from_config(app, &config)?
        .on_page_load(move |_, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                *on_load.lock().unwrap() = Some(payload.url().origin());
            }
        })
        .on_new_window(move |url, _| {
            let external = matches!(url.scheme(), "http" | "https")
                && page_origin.lock().unwrap().as_ref() != Some(&url.origin());
            if external {
                if let Err(e) = tauri_plugin_opener::open_url(url.as_str(), None::<&str>) {
                    ulog(&format!("open external link failed: {e}"));
                }
            }
            tauri::webview::NewWindowResponse::Deny
        })
        .build()?;
    Ok(())
}

/// Вернуть окно на локальный экран выбора сервера. Единственная дорога назад:
/// пикер уводит webview на origin сервера безвозвратно, а сам сервер может
/// оказаться не тем, лежачим или отдавать пустую страницу — тогда никакая
/// кнопка внутри web-UI уже не поможет, и без этого пути клиент запирался на
/// одном адресе до переустановки. Поэтому основной вход — пункт трея (живёт в
/// Rust и не зависит от того, что творится в webview).
fn show_picker(app: &AppHandle) {
    let url = app.state::<AppState>().picker_url.lock().unwrap().clone();
    let (Some(mut url), Some(win)) = (url, app.get_webview_window("main")) else {
        ulog("switch-server: picker url or window missing");
        return;
    };
    // `#pick` запрещает пикеру автоматически уйти на последний сервер — иначе
    // «Сменить сервер» замкнулось бы в петлю: экран открылся и тут же ушёл
    // обратно, и адрес было бы не поменять. Именно фрагмент, а не query: он
    // гарантированно не участвует в разборе пути кастомным протоколом.
    // Если окно уже на пикере, смена одного фрагмента страницу не перезагрузит —
    // за это отвечает слушатель hashchange в src/main.js.
    url.set_fragment(Some("pick"));
    ulog(&format!("switch-server -> {url}"));
    if let Err(e) = win.navigate(url) {
        ulog(&format!("switch-server navigate failed: {e}"));
        return;
    }
    // Пункт трея могли нажать при спрятанном/фоновом окне — показываем, иначе
    // пикер откроется невидимо и «ничего не произошло».
    show_main(app);
    // Звонок (если был) рвётся вместе с уходом со страницы — трей об этом уже не
    // услышит, обнуляем статус сами. Вместе с ним обнуляем и входящий: страницы,
    // которая скажет «отзвонило», больше нет.
    let cleared = TrayState::default();
    *app.state::<AppState>().tray.lock().unwrap() = cleared;
    update_tray(app, cleared);
}

/// Снять прежний PTT-хоткей и зарегистрировать новый. `None` — хоткей выключен
/// (снимаем и ничего не ставим). Ошибка регистрации ОТКАТЫВАЕТСЯ: возвращаем
/// прежнюю комбинацию, иначе неудачная попытка оставила бы пользователя вообще
/// без push-to-talk — худший исход, чем «новая клавиша не подошла».
fn apply_ptt(app: &AppHandle, combo: Option<&str>) -> Result<(), String> {
    let gs = app.global_shortcut();
    let state = app.state::<AppState>();
    let mut cur = state.ptt.lock().unwrap();
    let prev = cur.take();
    if let Some(prev) = prev {
        let _ = gs.unregister(prev);
    }
    let Some(combo) = combo else {
        return Ok(()); // хоткей выключен — так и оставляем
    };
    let restore = |cur: &mut Option<Shortcut>| {
        if let Some(prev) = prev {
            if gs.register(prev).is_ok() {
                *cur = Some(prev);
            }
        }
    };
    let sc = match Shortcut::from_str(&to_accelerator(combo)) {
        Ok(sc) => sc,
        Err(e) => {
            restore(&mut cur);
            return Err(format!("клавиша не поддерживается ({e})"));
        }
    };
    if let Err(e) = gs.register(sc) {
        restore(&mut cur);
        // Самая частая причина — комбинацию уже держит другая программа или
        // сама ОС; текст плагина для этого невнятный, поясняем сами.
        return Err(format!(
            "не удалось назначить — возможно, занята другой программой ({e})"
        ));
    }
    *cur = Some(sc);
    Ok(())
}

/// Применить и запомнить новый PTT-хоткей (событие `set-ptt-shortcut`).
/// В настройки пишем только удачную регистрацию: сохранить заведомо нерабочую
/// комбинацию значило бы получить сломанный PTT и после перезапуска.
fn set_ptt(app: &AppHandle, combo: Option<String>) {
    let state = app.state::<AppState>();
    match apply_ptt(app, combo.as_deref()) {
        Ok(()) => {
            *state.ptt_error.lock().unwrap() = None;
            let updated = {
                let mut s = state.settings.lock().unwrap();
                s.ptt = combo;
                s.clone()
            };
            ulog(&format!("ptt set to {:?}", updated.ptt));
            if let Err(e) = updated.save(app) {
                ulog(&format!("settings save: {e}"));
            }
        }
        Err(e) => {
            ulog(&format!("ptt {:?} rejected: {e}", combo));
            *state.ptt_error.lock().unwrap() = Some(e);
        }
    }
}

/// Путь, под которым регистрируется автозапуск. Для AppImage это сам образ
/// (плагин берёт его же), для остальных — текущий исполняемый файл. Сверяем с
/// сохранённым, чтобы поймать переезд приложения.
fn autostart_target(app: &AppHandle) -> String {
    #[cfg(target_os = "linux")]
    if let Some(appimage) = app
        .env()
        .appimage
        .and_then(|p| p.to_str().map(|s| s.to_string()))
    {
        return appimage;
    }
    let _ = app;
    std::env::current_exe()
        .map(|p| p.display().to_string())
        .unwrap_or_default()
}

/// Включить/выключить автозапуск и запомнить решение.
///
/// В dev-сборке регистрацию не делаем: в автозапуск попал бы бинарь из
/// `target/debug`, который переживёт и `cargo clean`, и удаление репозитория —
/// мусор в списке автозагрузки разработчика, который потом ищи-свищи.
fn set_autostart(app: &AppHandle, on: bool) {
    let state = app.state::<AppState>();
    if cfg!(debug_assertions) {
        *state.autostart_error.lock().unwrap() =
            Some("в dev-сборке автозапуск не регистрируется".into());
        return;
    }
    let mgr = app.autolaunch();
    let res = if on { mgr.enable() } else { mgr.disable() };
    match res {
        Ok(()) => {
            ulog(&format!(
                "autostart {}",
                if on { "enabled" } else { "disabled" }
            ));
            *state.autostart_error.lock().unwrap() = None;
            let updated = {
                let mut s = state.settings.lock().unwrap();
                s.autostart = on;
                s.autostart_path = on.then(|| autostart_target(app));
                s.clone()
            };
            if let Err(e) = updated.save(app) {
                ulog(&format!("settings save: {e}"));
            }
        }
        Err(e) => {
            ulog(&format!("autostart {on} failed: {e}"));
            *state.autostart_error.lock().unwrap() = Some(e.to_string());
        }
    }
}

/// Починить автозапуск, если он включён, но запись устарела: приложение
/// переехало (AppImage перенесли, .app перетащили из Downloads в Applications)
/// или запись пропала. Выключенный автозапуск не трогаем НИКОГДА — включить его
/// может только пользователь тумблером.
fn reconcile_autostart(app: &AppHandle) {
    let state = app.state::<AppState>();
    let (want, path) = {
        let s = state.settings.lock().unwrap();
        (s.autostart, s.autostart_path.clone())
    };
    if !want || cfg!(debug_assertions) {
        return;
    }
    let target = autostart_target(app);
    let enabled = app.autolaunch().is_enabled().unwrap_or(false);
    if enabled && path.as_deref() == Some(target.as_str()) {
        return;
    }
    ulog(&format!(
        "autostart stale (enabled={enabled}, path={path:?}, now={target}) → re-register"
    ));
    let _ = app.autolaunch().disable();
    set_autostart(app, true);
}

/// Доложить web-UI текущее состояние настроек оболочки. Это же событие —
/// признак поддержки: не ответили, значит оболочка старая и блок настроек в
/// web-UI показывать нечего (см. lib/desktop.ts).
fn emit_settings(app: &AppHandle) {
    let state = app.state::<AppState>();
    let (ptt, autostart_saved) = {
        let s = state.settings.lock().unwrap();
        (s.ptt.clone(), s.autostart)
    };
    // Автозапуск показываем ФАКТИЧЕСКИЙ: пользователь мог убрать relay из
    // автозагрузки средствами системы, и тумблер обязан это отражать.
    let autostart = app.autolaunch().is_enabled().unwrap_or(autostart_saved);
    let _ = app.emit(
        "desktop-settings",
        json!({
            "ptt": ptt,
            "pttDefault": DEFAULT_PTT,
            "pttError": state.ptt_error.lock().unwrap().clone(),
            "autostart": autostart,
            "autostartError": state.autostart_error.lock().unwrap().clone(),
            "version": env!("CARGO_PKG_VERSION"),
        }),
    );
}

/// Человекочитаемый статус для трея. Входящий вызов главнее всего остального:
/// на него отвечают сейчас, а не когда-нибудь.
fn status_text(s: TrayState) -> &'static str {
    match (s.ringing, s.in_call, s.muted) {
        (true, _, _) => "входящий вызов",
        (false, false, _) => "не в эфире",
        (false, true, true) => "в эфире · микрофон выключен",
        (false, true, false) => "в эфире",
    }
}

/// Меню трея: версия + статус (неактивные пункты) + разделитель + выход.
/// Версия берётся из Cargo.toml на этапе компиляции (`CARGO_PKG_VERSION`), поэтому
/// после авто-обновления в трее сразу виден новый номер — наглядная проверка, что
/// апдейт применился, без правок фронта.
fn build_menu(app: &AppHandle, tray: TrayState) -> tauri::Result<Menu<Wry>> {
    let version = MenuItem::with_id(
        app,
        "version",
        format!("relay {}", env!("CARGO_PKG_VERSION")),
        false,
        None::<&str>,
    )?;
    let status = MenuItem::with_id(app, "status", status_text(tray), false, None::<&str>)?;
    // Единственный способ достать окно, когда relay стартовал из автозапуска
    // (свёрнутым) или его спрятали — поэтому пункт идёт первым.
    let open = MenuItem::with_id(app, "open", "Открыть relay", true, None::<&str>)?;
    let switch = MenuItem::with_id(app, "switch-server", "Сменить сервер…", true, None::<&str>)?;
    let check = MenuItem::with_id(app, "check-updates", "Проверить обновления", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Выйти из relay", true, None::<&str>)?;
    Menu::with_items(
        app,
        &[
            &version,
            &status,
            &PredefinedMenuItem::separator(app)?,
            &open,
            &switch,
            &check,
            &quit,
        ],
    )
}

/// Показать и сфокусировать главное окно (пункт трея «Открыть relay»).
fn show_main(app: &AppHandle) {
    // macOS: приложение могло быть скрыто целиком (запуск из автозапуска) —
    // одного show() на окне тогда мало.
    #[cfg(target_os = "macos")]
    let _ = app.show();
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

/// Монохромный силуэт-триада для menu bar (template image). В отличие от
/// app-иконки с плашкой, здесь только чёрный знак + альфа, а macOS сам красит
/// его под тему панели (белым на тёмной, чёрным на светлой) — как у Docker и
/// прочих «прозрачных» иконок в строке меню.
const TRAY_ICON: &[u8] = include_bytes!("../icons/tray.png");

// Трей: статус звонка + выход. Иконка — template-силуэт без плашки.
fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let menu = build_menu(app, TrayState::default())?;

    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip(format!("relay — {}", status_text(TrayState::default())))
        .icon_as_template(true)
        .menu(&menu)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "quit" => app.exit(0),
            "open" => show_main(app),
            "switch-server" => show_picker(app),
            "check-updates" => {
                // Ручная проверка из трея — нативный путь, всегда рабочий.
                // announce=true: сообщаем результат даже когда всё актуально.
                let app = app.clone();
                tauri::async_runtime::spawn(async move { native_update_flow(app, true).await });
            }
            _ => {}
        });

    if let Ok(icon) = tauri::image::Image::from_bytes(TRAY_ICON) {
        // template mode задан выше через icon_as_template(true)
        tray = tray.icon(icon);
    } else if let Some(icon) = app.default_window_icon().cloned() {
        tray = tray.icon(icon);
    }

    tray.build(app)?;
    Ok(())
}

/// Перерисовать трей под новый статус: тултип, меню и (на macOS) компактный
/// индикатор в строке меню — ☎ входящий, ◉ в эфире, ◌ без звука, пусто вне
/// звонка.
fn update_tray(app: &AppHandle, state: TrayState) {
    let Some(tray) = app.tray_by_id("main") else {
        return;
    };
    let _ = tray.set_tooltip(Some(format!("relay — {}", status_text(state))));
    if let Ok(menu) = build_menu(app, state) {
        let _ = tray.set_menu(Some(menu));
    }
    #[cfg(target_os = "macos")]
    {
        let title = match (state.ringing, state.in_call, state.muted) {
            (true, _, _) => "☎",
            (false, false, _) => "",
            (false, true, true) => "◌",
            (false, true, false) => "◉",
        };
        let _ = tray.set_title(Some(title));
    }
}
