use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager, WindowEvent,
};

const GITHUB_REPO: &str = "Katrin-Seagull/Rui-Desktop";

#[derive(Serialize)]
struct SystemInfo {
    os: String,
    arch: String,
    version: String,
}

#[derive(Serialize)]
struct EndpointCheck {
    ok: bool,
    status: u16,
    message: String,
    models: Vec<String>,
}

#[derive(Deserialize, Serialize, Clone)]
struct ChatMessage {
    role: String,
    content: String,
}

#[derive(Serialize)]
struct ChatReply {
    ok: bool,
    content: String,
    error: Option<String>,
}

#[derive(Serialize)]
struct UpdateInfo {
    ok: bool,
    current_version: String,
    latest_version: String,
    has_update: bool,
    download_url: String,
    release_url: String,
    message: String,
}

fn build_http_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .user_agent(format!("Rui-Desktop/{}", env!("CARGO_PKG_VERSION")))
        .danger_accept_invalid_certs(true)
        .build()
        .map_err(|e| format!("Ошибка HTTP-клиента: {}", e))
}

fn parse_semver(v: &str) -> (u32, u32, u32) {
    let clean = v.trim().trim_start_matches('v').split('-').next().unwrap_or("");
    let mut parts = clean.split('.').map(|p| p.parse::<u32>().unwrap_or(0));
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    )
}

#[tauri::command]
fn get_system_info() -> SystemInfo {
    SystemInfo {
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
    }
}

#[tauri::command]
async fn test_api_endpoint(base_url: String, api_key: String) -> EndpointCheck {
    let clean_base = base_url.trim().trim_end_matches('/');
    if clean_base.is_empty() {
        return EndpointCheck {
            ok: false,
            status: 0,
            message: "Укажите URL API".to_string(),
            models: vec![],
        };
    }

    let url = format!("{}/models", clean_base);
    let client = match build_http_client(12) {
        Ok(c) => c,
        Err(msg) => {
            return EndpointCheck {
                ok: false,
                status: 0,
                message: msg,
                models: vec![],
            }
        }
    };

    let mut req = client.get(&url);
    if !api_key.trim().is_empty() {
        req = req.bearer_auth(api_key.trim());
    }

    match req.send().await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let ok = resp.status().is_success();
            let body: Value = resp.json().await.unwrap_or(Value::Null);
            let mut models = Vec::new();
            if let Some(arr) = body.get("data").and_then(|v| v.as_array()) {
                for item in arr {
                    if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                        models.push(id.to_string());
                    }
                }
            }
            let message = if ok {
                if models.is_empty() {
                    "Подключение успешно, API отвечает".to_string()
                } else {
                    format!("Подключено · найдено моделей: {}", models.len())
                }
            } else if status == 401 || status == 403 {
                format!("Ошибка авторизации (HTTP {}): проверьте API-ключ", status)
            } else {
                format!("Сервер ответил кодом HTTP {}", status)
            };
            EndpointCheck {
                ok,
                status,
                message,
                models,
            }
        }
        Err(e) => EndpointCheck {
            ok: false,
            status: 0,
            message: format!("Нет ответа от {}: {}", url, e),
            models: vec![],
        },
    }
}

#[tauri::command]
async fn chat_complete(
    base_url: String,
    api_key: String,
    model: String,
    messages: Vec<ChatMessage>,
    temperature: Option<f32>,
) -> ChatReply {
    let clean_base = base_url.trim().trim_end_matches('/');
    if clean_base.is_empty() {
        return ChatReply {
            ok: false,
            content: String::new(),
            error: Some("Сначала укажите URL API во вкладке «API и Роутинг»".to_string()),
        };
    }

    let url = format!("{}/chat/completions", clean_base);
    let client = match build_http_client(120) {
        Ok(c) => c,
        Err(msg) => {
            return ChatReply {
                ok: false,
                content: String::new(),
                error: Some(msg),
            }
        }
    };

    let payload = serde_json::json!({
        "model": if model.trim().is_empty() { "default" } else { model.trim() },
        "messages": messages,
        "temperature": temperature.unwrap_or(0.7),
        "stream": false
    });

    let mut req = client.post(&url).json(&payload);
    if !api_key.trim().is_empty() {
        req = req.bearer_auth(api_key.trim());
    }

    match req.send().await {
        Ok(resp) => {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            if !status.is_success() {
                let snippet: String = text.chars().take(240).collect();
                return ChatReply {
                    ok: false,
                    content: String::new(),
                    error: Some(format!("HTTP {}: {}", status.as_u16(), snippet)),
                };
            }
            let val: Value = match serde_json::from_str(&text) {
                Ok(v) => v,
                Err(e) => {
                    return ChatReply {
                        ok: false,
                        content: String::new(),
                        error: Some(format!("Некорректный JSON от API: {}", e)),
                    }
                }
            };
            let content = val
                .pointer("/choices/0/message/content")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();

            if content.is_empty() {
                ChatReply {
                    ok: false,
                    content: String::new(),
                    error: Some("Модель вернула пустой ответ".to_string()),
                }
            } else {
                ChatReply {
                    ok: true,
                    content,
                    error: None,
                }
            }
        }
        Err(e) => ChatReply {
            ok: false,
            content: String::new(),
            error: Some(format!("Ошибка сети: {}", e)),
        },
    }
}

#[tauri::command]
async fn open_rui_web_window(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("Адрес должен начинаться с https:// или http://".to_string());
    }
    if let Some(existing) = app.get_webview_window("rui-web") {
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }
    let parsed = tauri::Url::parse(trimmed).map_err(|e| format!("Некорректный URL: {}", e))?;
    tauri::WebviewWindowBuilder::new(&app, "rui-web", tauri::WebviewUrl::External(parsed))
        .title("Rui AI — Полная веб-версия")
        .inner_size(1200.0, 820.0)
        .min_inner_size(420.0, 600.0)
        .build()
        .map_err(|e| format!("Не удалось открыть окно: {}", e))?;
    Ok(())
}

#[tauri::command]
async fn check_updates() -> UpdateInfo {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let api_url = format!("https://api.github.com/repos/{}/releases/latest", GITHUB_REPO);
    let client = match build_http_client(12) {
        Ok(c) => c,
        Err(msg) => {
            return UpdateInfo {
                ok: false,
                current_version: current,
                latest_version: String::new(),
                has_update: false,
                download_url: String::new(),
                release_url: String::new(),
                message: msg,
            }
        }
    };

    match client.get(&api_url).send().await {
        Ok(resp) => {
            if resp.status().as_u16() == 404 {
                return UpdateInfo {
                    ok: true,
                    current_version: current.clone(),
                    latest_version: current,
                    has_update: false,
                    download_url: String::new(),
                    release_url: format!("https://github.com/{}/releases", GITHUB_REPO),
                    message: "Релизы ещё не опубликованы (установлена актуальная сборка)".to_string(),
                };
            }
            if !resp.status().is_success() {
                return UpdateInfo {
                    ok: false,
                    current_version: current,
                    latest_version: String::new(),
                    has_update: false,
                    download_url: String::new(),
                    release_url: format!("https://github.com/{}/releases", GITHUB_REPO),
                    message: format!("GitHub ответил HTTP {}", resp.status().as_u16()),
                };
            }

            let val: Value = resp.json().await.unwrap_or(Value::Null);
            let tag = val
                .get("tag_name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let release_url = val
                .get("html_url")
                .and_then(|v| v.as_str())
                .unwrap_or(&format!("https://github.com/{}/releases", GITHUB_REPO))
                .to_string();

            let mut download_url = release_url.clone();
            if let Some(assets) = val.get("assets").and_then(|v| v.as_array()) {
                let wanted_ext = if cfg!(target_os = "windows") {
                    ".exe"
                } else {
                    ".AppImage"
                };
                for a in assets {
                    let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    if name.ends_with(wanted_ext) {
                        if let Some(u) = a.get("browser_download_url").and_then(|v| v.as_str()) {
                            download_url = u.to_string();
                            break;
                        }
                    }
                }
            }

            let has_update = parse_semver(&tag) > parse_semver(&current);
            let message = if has_update {
                format!("Доступно обновление {} (сейчас v{})", tag, current)
            } else {
                format!("Установлена последняя версия v{}", current)
            };

            UpdateInfo {
                ok: true,
                current_version: current,
                latest_version: tag,
                has_update,
                download_url,
                release_url,
                message,
            }
        }
        Err(e) => UpdateInfo {
            ok: false,
            current_version: current,
            latest_version: String::new(),
            has_update: false,
            download_url: String::new(),
            release_url: format!("https://github.com/{}/releases", GITHUB_REPO),
            message: format!("Не удалось проверить обновления: {}", e),
        },
    }
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("Разрешены только ссылки http/https".to_string());
    }
    if trimmed.chars().any(|c| matches!(c, '&' | '|' | ';' | '"' | '\n' | '\r')) {
        return Err("Недопустимые символы в ссылке".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/C", "start", "", trimmed])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            get_system_info,
            test_api_endpoint,
            chat_complete,
            open_rui_web_window,
            check_updates,
            open_external_url
        ])
        .setup(|app| {
            let open_i = MenuItem::with_id(app, "open", "Открыть Rui Desktop", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "Выход", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_i, &quit_i])?;

            let mut tray = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("Rui Desktop — Агент готов")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if let Some(w) = tray.app_handle().get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            let _ = tray.build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    let _ = window.hide();
                    api.prevent_close();
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running Rui Desktop");
}
