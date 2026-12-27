# Сборка и релиз Rui Desktop

Документ для P3.5 (sidecar харнесса + панель «Руки»). Описывает, как собирается
релиз, что нужно для sidecar'а на машине пользователя, и что осталось за lead.

## 1. Как устроен CI (`.github/workflows/build.yml`)

Триггер: **push в `main`** (или ручной `workflow_dispatch`). Два раннера параллельно:

| Платформа | Артефакты |
|---|---|
| `windows-latest` | NSIS-установщик `Rui-Desktop-Setup.exe` + портативный `Rui-Desktop-Windows-Portable.zip` |
| `ubuntu-22.04` | `Rui-Desktop-Linux.AppImage` + `Rui-Desktop-Linux.deb` |

Шаги на каждом раннере:
1. `actions/checkout@v4`.
2. (только Linux) `apt-get install libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf`.
3. `dtolnay/rust-toolchain@stable` — стабильный Rust.
4. `swatinem/rust-cache@v2` с workspace `./src-tauri -> target` — кэш зависимостей.
5. `tauri-apps/tauri-action@v0` с `GITHUB_TOKEN` — сборка `src-tauri` (релиз-профиль).
6. Нормализация имён файлов в `dist/` (Setup.exe, Portable.zip / AppImage, deb).
7. `actions/upload-artifact@v4` → артефакты `windows-bundle` / `linux-bundle`.

Джоба `release` (после `build`): скачивает все артефакты и публикует GitHub Release
`v<version>`, где `<version>` — поле `version` из `src-tauri/tauri.conf.json`
(через `gh release create/upload --clobber`). Текущая версия — **0.5.0**.

**Важно:** теги релиза создаются из `tauri.conf.json`, а не из git-тегов. Чтобы
опубликовать новую версию, нужно поднять `version` в `src-tauri/tauri.conf.json`
(и синхронно в `src-tauri/Cargo.toml`) и запушить в `main`.

## 2. Сборка вручную (справочно)

```bash
# Linux (нужны libwebkit2gtk-4.1-dev и остальные зависимости из CI)
cd src-tauri
cargo tauri build --bundles appimage,deb

# Windows (нужен Rust stable + WebView2)
cargo tauri build --bundles nsis
```

Артефакты: `src-tauri/target/release/bundle/...`.

## 3. Sidecar харнесса (P3.5) — что нужно на машине пользователя

Панель «Руки» (Tray → «Руки», окно `hands.html`) управляет локальным харнессом
`rui-harness` как sidecar'ом через one-shot CLI-команды
(`node cli.js --config <cfg> status|reindex|memory-list`). Архитектура и обоснование
— в шапке `src-tauri/src/sidecar.rs`.

Требования к машине:
1. **Node.js ≥ 22** (для `node:sqlite` в харнессе). Путь к node можно задать явно.
2. **Каталог харнесса** (репозиторий `rui-harness` с `src/cli.js`). Приложение ищет его
   в порядке:
   - `harnessDir` в конфиге приложения `%APPDATA%/com.ruiproject.desktop/harness.json`
     (Windows) / `~/.local/share/com.ruiproject.desktop/harness.json` (Linux);
   - переменная окружения `RUI_HARNESS_DIR`;
   - `<каталог exe>/../harness` и `<каталог exe>/harness` (для portable-сборок
     и разработки).
3. **Конфиг харнесса** (`config.json`) — по умолчанию `<harness>/config.json`;
   можно задать `configPath` в том же `harness.json`.

Пример `harness.json` (создаётся пользователем вручную, в репозиторий не попадает):

```json
{
  "harnessDir": "C:\\Users\\User\\Documents\\deepseek-harness\\default-workspace\\harness",
  "nodeBin": "C:\\Program Files\\nodejs\\node.exe",
  "configPath": "C:\\Users\\User\\Rui\\harness-config.json"
}
```

Пути с пробелами обрабатываются корректно: аргументы передаются в `Command` массивом,
без shell.

Журнал sidecar'а: `<data_dir>/sidecar.log` (маскировка секретов, ротация при >2 МБ).

Поведение:
- sidecar поднимается в фоне при запуске приложения (хелсчек через `status`);
  если харнесс не найден или не отвечает — честный `state=error` в панели,
  приложение работает как прежде;
- команды сериализованы (busy-флаг), до 3 попыток при транзитных сбоях
  (spawn/timeout), затем честная ошибка в UI;
- при «Выход» из трея sidecar останавливается (идущая команда прерывается честно).

## 4. Проверка sidecar'а на ПК (после сборки)

1. Установить/запустить собранное приложение.
2. Tray → «Руки». Ожидается карточка «Sidecar харнесса»: состояние `работает`
   (если харнесс найден и отвечает) либо `ошибка` с честным текстом (если нет).
3. Кнопка «Обновить» — карточки MCP-серверов, индекса, памяти, safety-gate,
   леджера заполняются данными `node cli.js status`.
4. «Реиндексировать» — полный ребилд индекса (может занять минуты; UI показывает
   прогресс и честный результат).
5. Если харнесс не настроен — все карточки показывают честные ошибки/нули,
   приложение не падает.

Автотесты sidecar-модуля (на машине с Rust):

```bash
cd src-tauri
# юнит-тесты чистых функций (resolve/mask/state) — без node:
cargo test --lib sidecar
# интеграционный тест с реальным node (фейковый харнесс):
RUI_TEST_NODE_BIN="C:\\путь\\к\\node.exe" cargo test --lib sidecar
```

## 5. Что осталось за lead (не сделано в P3.5)

- **Подпись кода** (Authenticode для Windows / подпись GPG для пакетов Linux): сейчас установщики
  не подписаны — Windows SmartScreen будет предупреждать. Решение за lead
  (сертификат + `tauri.conf.json > bundle > windows > signtool` или внешний
  osslsigncode в CI).
- **Автообновление** (tauri-plugin-updater): сейчас обновление ручное (скачать
  новый Setup.exe с GitHub Release). Плагин требует ключевую пару для проверки
  обновлений — решение за lead.
- **Проверка UI-рендера панели «Руки» на Windows** в собранном приложении
  (в P3.5 проверены компиляция Rust и CLI-контракт; визуальный прогон — после
  первой сборки).
- **Поднятие версии** для следующего релиза (сейчас 0.5.0; решение о номере —
  за lead).
