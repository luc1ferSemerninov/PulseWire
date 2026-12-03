# PulseWire

Голосовые комнаты, трансляция экрана со звуком, текстовый чат, модерация и мини-игра «Артиллерия» — свой аналог Discord без центрального сервера. Любой клиент может нажать **«Стать хостом»** и поднять у себя сервер с TURN-релеем; остальные подключаются по IP (LAN, Radmin VPN, VPS).

**Версия 3.x — полный перенос с Electron/Node.js на Rust.** В 3.2: трансляции идут через хост (SFU) — стример отдаёт один поток, хост раздаёт его всем зрителям; новые мягкие звуки. В 3.1: шумодав RNNoise, трей, переработанный интерфейс.

| Было (2.7.19) | Стало (3.0) |
|---|---|
| Electron 43 (~100 МБ установщик) | Tauri 2 + WebView2 |
| `signalling-server.js` (Node) | `crates/core/src/signalling.rs` (tokio + axum) |
| `game-engine.js` | `crates/core/src/game.rs` |
| npm `turn-server`, скачивался в рантайме | `crates/core/src/turn.rs` (webrtc-rs `turn`, вшит в бинарник) |
| `process-audio-helper.ps1` (C# через PowerShell) | `src-tauri/src/process_audio.rs` (WASAPI process loopback напрямую) |
| `desktop-main.js` + `preload.cjs` | `src-tauri/src/main.rs` + `bridge.js` |
| — | `pulsewire-host` — хост без GUI для сервера/VPS (Windows и Linux) |

Протокол сигналинга сохранён 1-в-1: события, payload'ы, тексты ошибок, правила модерации. Клиенты 2.7.x могут подключаться к Rust-хосту, а клиент 3.0 — к старым хостам. Настройки (`%APPDATA%\P2P Voice\p2p-voice-settings.json`) подхватываются без миграции.

## Возможности

- Шумоподавление RNNoise (нейросеть, работает локально) + адаптивный гейт; режим «Максимум» добавляет WebRTC NS.
- Голос P2P (WebRTC) с режимами маршрута **AUTO** (P2P + TURN fallback), **P2P**, **RELAY** (только TURN — сервер вырезает не-relay кандидаты из SDP/ICE).
- Встроенный TURN/STUN: UDP 3478, релей 49160–49200, случайные учётные данные на каждый запуск, Allocate self-test перед публикацией. Никаких обращений к публичным STUN.
- Постоянные комнаты «Общая / Игровая / AFK» + временные, закрытые паролем (scrypt), лимит участников.
- Роли owner/admin/member: кик, server-mute, блокировка входа, пароль, переименование, передача владения, захват OWNER по паролю.
- Чат с историей (100 сообщений), индикатор набора.
- Трансляции через хост (SFU): стример отправляет поток один раз, хост пересылает готовые пакеты каждому зрителю (без перекодирования), сам досылает потерянные пакеты и запрашивает ключевые кадры. Старые клиенты 3.0/3.1 смотрят такие трансляции без обновления; если хост без SFU — работает прямая раздача, как раньше.
- Свой захват трансляции (по умолчанию): PulseWire сам захватывает экран/окно (Windows.Graphics.Capture), кодирует H.264 на видеокарте (NVENC / AMF / Quick Sync через Media Foundation) с повышенным приоритетом GPU и публикует поток прямо в SFU хоста. FPS не проседает, когда игра грузит видеокарту на 100%. Если не запустился — автоматически включается системный захват WebView2 (его же можно выбрать в настройках).
- Трансляция экрана; звук трансляции: «вся система кроме PulseWire» или «только выбранное окно» (Windows process loopback).
- «Артиллерия»: до 16 бойцов, боты трёх уровней, 18 видов оружия, разрушаемый рельеф, платформы, ящики, мины.
- Глобальные горячие клавиши, уведомления, масштаб UI, полноэкранный режим.
- Крестик сворачивает PulseWire в трей (звонок продолжается); выход — через меню иконки в трее.
- Автообновления с GitHub Releases: при запуске клиент ставит новую версию сам, а в работе проверяет каждые 20 минут и показывает уведомление. Без интернета — запасной вариант через хост (`update/manifest.json` + `client-update.zip`).

## Структура

```
crates/core      библиотека хоста: signalling, game, turn, host, net
crates/host      pulsewire-host — headless-хост (CLI)
src-tauri        десктоп-клиент (Tauri): окно, мост desktopApi, звук, обновления
public           фронтенд (HTML/CSS/JS, WebRTC) — встраивается в exe
scripts          smoke-test.mjs (проверка протокола), make-update.ps1
```

## Сборка (Windows)

Нужны: [Rust](https://rustup.rs) (stable, MSVC), WebView2 Runtime (есть в Windows 10/11).

```bash
cargo install tauri-cli --version "^2" --locked
```

```bash
cd src-tauri && cargo tauri build
```

Результат:
- `target/release/PulseWire.exe` — портативный клиент;
- `target/release/bundle/nsis/PulseWire_3.0.0_x64-setup.exe` — установщик (для текущего пользователя, ярлыки на рабочем столе и в «Пуске»).

Запуск в режиме разработки: `cargo run -p pulsewire`.

## Хост без интерфейса

```bash
cargo build --release -p pulsewire-host
```

```bash
pulsewire-host --port 38475 --external-ip 203.0.113.10
```

Флаги: `--sfu-port`, `--bind`, `--port`, `--max-room-size`, `--rooms "Общая|Игровая|AFK"`, `--no-turn`, `--turn-port`, `--relay-min-port`, `--relay-max-port`, `--turn-bind 10.0.0.5,26.1.2.3`, `--external-ip`, `--update-dir`, `--owner-password` (или переменная `PULSEWIRE_OWNER_TAKEOVER_PASSWORD`).

Порты, которые нужно открыть: TCP 38475 (сигналинг), UDP 3478 (TURN/STUN), UDP 49160–49200 (релей), UDP 49210–49309 (трансляции через хост, `--sfu-port`; `--sfu-port 0` отключает SFU).

## Свой сервер (VPS)

Хватит 1 vCPU / 1 ГБ / 20 ГБ: трансляция 1080p60 12 Мбит/с на 4 зрителей занимает ~7% одного ядра и 35 МБ памяти.
Важнее канал (12 Мбит/с на вход и 12×N на выход за стрим) и трафик (~22 ГБ/час на 4 зрителей), а также белый IPv4 и открытый UDP.

```bash
./scripts/deploy-host.sh user@IP
```

Скрипт берёт Linux-сборку из последнего успешного CI, ставит её в `/opt/pulsewire` и запускает службу `pulsewire-host` (systemd, автозапуск).
Клиенты подключаются по `IP` (порт 38475 по умолчанию) — без Radmin и других VPN.

## Выпуск обновления

1. Подними `version` в `Cargo.toml` (`[workspace.package]`) и в `src-tauri/tauri.conf.json`.
2. Опубликуй релиз (соберёт exe и создаст релиз `vX.Y.Z` с одним файлом `PulseWire.exe`):

```bash
powershell -ExecutionPolicy Bypass -File scripts\release.ps1 -Notes "что нового"
```

Все клиенты 3.x увидят новую версию автоматически: SHA-256 и размер берутся из данных файла в релизе.

### Через хост (без интернета)

```bash
powershell -ExecutionPolicy Bypass -File scripts\make-update.ps1
```

Скрипт создаёт `update\manifest.json` и `update\client-update.zip`. Положи папку `update` рядом с `PulseWire.exe` хоста (или `--update-dir` у `pulsewire-host`) — подключённые клиенты обновятся сами.

## Звуки

Звуки интерфейса синтезируются скриптом (без сэмплов и чужих лицензий):

```bash
node scripts/gen-sounds.mjs
```

## Тесты

```bash
cargo test
```

```bash
node scripts/smoke-test.mjs 127.0.0.1:38475
```

Второй — сквозная проверка протокола на живом хосте: комнаты, пароли, сигналинг, чат, модерация, режим relay, игра с ботом.

## Ограничения 3.0

- Источник трансляции выбирается в системном диалоге WebView2 (своего списка нет — WebView2 не даёт выбрать источник программно). Звук подстраивается под выбор: экран — весь звук Windows кроме PulseWire, окно — только звук его процесса.
- Встроенный TURN работает по UDP (TURN over TCP из 2.7 убран).
- Пакеты обновлений от Electron-версии (2.7.x) клиент 3.0 не устанавливает — нужен пакет из `make-update.ps1`.
