//! P4: чистая логика встроенного апдейтера (tauri-plugin-updater).
//!
//! Модуль НЕ зависит от Tauri/serde — только std. Это позволяет гонять
//! юнит-тесты standalone-крейтом на сервере без системных библиотек
//! (паттерн `#[path]`, как sidecar.rs → /tmp/sidecar-check).
//! Полная компиляция приложения на сервере невозможна (glib-sys требует
//! системные libs) — компиляция = CI-гейт при push (см. docs/Обновления P4.md).

/// Плейсхолдер публичного ключа в tauri.conf.json до генерации пары minisign.
/// Пока pubkey равен этому значению (или пуст), апдейтер честно выключен:
/// `update_check_status()` возвращает `configured=false` с причиной,
/// `update_check()` не притворяется, что установка возможна.
pub const PUBKEY_PLACEHOLDER: &str = "REPLACE_WITH_MINISIGN_PUBLIC_KEY";

/// Заглушка ли публичный ключ (пустая строка / пробелы / плейсхолдер)?
pub fn pubkey_is_placeholder(s: &str) -> bool {
    let t = s.trim();
    t.is_empty() || t == PUBKEY_PLACEHOLDER
}

/// Готов ли апдейтер к работе: endpoint задан и использует https,
/// pubkey — настоящий (не плейсхолдер, не пустой).
/// Возвращает `(configured, Some(причина))`, если не configured.
pub fn updater_configured(endpoint: &str, pubkey: &str) -> (bool, Option<String>) {
    let ep = endpoint.trim();
    if ep.is_empty() {
        return (false, Some("endpoint апдейтера не настроен".to_string()));
    }
    if !ep.starts_with("https://") {
        return (
            false,
            Some(format!("endpoint апдейтера должен использовать https:// (получено: {ep})")),
        );
    }
    if pubkey_is_placeholder(pubkey) {
        return (
            false,
            Some(
                "подпись не настроена: замените plugins.updater.pubkey в tauri.conf.json \
                 на ваш публичный minisign-ключ (шаг (б) в docs/Обновления P4.md)"
                    .to_string(),
            ),
        );
    }
    (true, None)
}

/// Процент прогресса загрузки (0..=100); `None`, если общий размер неизвестен
/// или равен нулю. `received` может превышать `total` (запас) — клампим до 100.
pub fn progress_percent(received: u64, total: Option<u64>) -> Option<u8> {
    let total = total?;
    if total == 0 {
        return None;
    }
    let pct = received.saturating_mul(100) / total;
    Some(pct.min(100) as u8)
}

/// Ключ платформы в манифесте latest.json (статический формат): `"{os}-{arch}"`.
/// Примеры из доки Tauri v2: `windows-x86_64`, `linux-x86_64`, `darwin-aarch64`.
pub fn manifest_target(os: &str, arch: &str) -> String {
    format!("{os}-{arch}")
}

/// Честный человекочитаемый текст ошибки апдейтера.
/// Сопоставляем подстроки Display-строки `tauri_plugin_updater::Error`,
/// а не варианты enum: набор вариантов между версиями плагина меняется
/// (например, TargetNotFound/TargetsNotFound в v2-ветке), а Display стабилен.
pub fn map_updater_error(err: &str) -> String {
    let e = err.to_lowercase();
    // Порядок важен: «release not found for target …» содержит и «target»,
    // поэтому специфичные ветки — раньше общих.
    if e.contains("release not found") || e.contains("404") {
        "Фид обновлений пуст или недоступен: latest.json ещё не опубликован \
         (нужен первый релиз по тегу — шаг (г) в docs/Обновления P4.md)"
            .to_string()
    } else if e.contains("signature")
        || e.contains("pubkey")
        || e.contains("public key")
        || e.contains("minisign")
    {
        "Ошибка проверки подписи: артефакт не подписан вашим ключом или pubkey \
         в tauri.conf.json не совпадает с приватным ключом, которым собрана сборка"
            .to_string()
    } else if e.contains("target") {
        "В манифесте обновлений нет записи для платформы этого приложения \
         (проверьте platforms в latest.json)".to_string()
    } else if e.contains("not found") {
        "Фид обновлений пуст или недоступен: latest.json ещё не опубликован \
         (нужен первый релиз по тегу — шаг (г) в docs/Обновления P4.md)"
            .to_string()
    } else if e.contains("https") || e.contains("insecure") {
        "Небезопасный транспорт: endpoint и URL обновления должны использовать https".to_string()
    } else {
        format!("Фид недоступен или ошибка апдейтера: {err}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn placeholder_detection() {
        assert!(pubkey_is_placeholder(PUBKEY_PLACEHOLDER));
        assert!(pubkey_is_placeholder(""));
        assert!(pubkey_is_placeholder("   "));
        assert!(!pubkey_is_placeholder("dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6"));
    }

    #[test]
    fn configured_endpoint_and_pubkey() {
        let ep = "https://github.com/Katrin-Seagull/Rui-Desktop/releases/latest/download/latest.json";
        // плейсхолдер pubkey → не configured, причина про подпись
        let (ok, reason) = updater_configured(ep, PUBKEY_PLACEHOLDER);
        assert!(!ok);
        assert!(reason.unwrap().contains("подпись не настроена"));
        // пустой pubkey → не configured
        let (ok, _) = updater_configured(ep, "");
        assert!(!ok);
        // настоящий ключ + https → configured
        let (ok, reason) = updater_configured(ep, "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6");
        assert!(ok);
        assert!(reason.is_none());
    }

    #[test]
    fn configured_endpoint_rejects() {
        let ep = "https://github.com/x/y/latest.json";
        assert!(!updater_configured("", ep).0); // пустой endpoint
        assert!(!updater_configured("http://github.com/x/y/latest.json", "k").0); // не https
        assert!(!updater_configured("   ", "k").0); // пробелы
    }

    #[test]
    fn progress_percent_math() {
        assert_eq!(progress_percent(50, Some(100)), Some(50));
        assert_eq!(progress_percent(0, Some(100)), Some(0));
        assert_eq!(progress_percent(100, Some(100)), Some(100));
        assert_eq!(progress_percent(150, Some(100)), Some(100)); // кламп
        assert_eq!(progress_percent(1, Some(3)), Some(33));
        assert_eq!(progress_percent(10, None), None); // размер неизвестен
        assert_eq!(progress_percent(10, Some(0)), None); // деление на ноль
    }

    #[test]
    fn manifest_target_format() {
        assert_eq!(manifest_target("windows", "x86_64"), "windows-x86_64");
        assert_eq!(manifest_target("linux", "x86_64"), "linux-x86_64");
        assert_eq!(manifest_target("darwin", "aarch64"), "darwin-aarch64");
    }

    #[test]
    fn error_mapping_branches() {
        let m = map_updater_error("release not found for target windows-x86_64");
        assert!(m.contains("latest.json ещё не опубликован"), "{m}");
        let m = map_updater_error("HTTP status client error (404)");
        assert!(m.contains("latest.json ещё не опубликован"), "{m}");
        let m = map_updater_error("invalid signature");
        assert!(m.contains("Ошибка проверки подписи"), "{m}");
        let m = map_updater_error("target not found in manifest");
        assert!(m.contains("нет записи для платформы"), "{m}");
        let m = map_updater_error("insecure transport protocol");
        assert!(m.contains("https"), "{m}");
        let m = map_updater_error("connection refused");
        assert!(m.contains("connection refused"), "{m}"); // честный фолбэк с текстом
    }
}