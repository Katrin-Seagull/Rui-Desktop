use chrono::{Datelike, FixedOffset, Timelike, Utc, Weekday};
use regex::RegexBuilder;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};

// P3.5: sidecar харнесса rui-harness (панель «Руки»). Модуль не зависит от
// Tauri-runtime: one-shot CLI-команды + юнит-тесты (cargo test).
mod sidecar;

// P4: встроенный апдейтер (tauri-plugin-updater). Чистая логика (конфиг-гейты,
// проценты прогресса, маппинг ошибок) — в модуле `updater` (без Tauri-зависимостей,
// standalone-тесты /tmp/updater-check). Команды-обёртки для UI — ниже, в секции
// «P4: встроенный апдейтер». Имена команд и формат событий прогресса зафиксированы
// в docs/Обновления P4.md — UI-обвязка (кнопка/статус-строка) добавляется по этому
// документу отдельно.
mod updater;

const GITHUB_REPO: &str = "Katrin-Seagull/Rui-Desktop";
const DEFAULT_HUB_URL: &str = "https://disquisitive.duckdns.org:8093/hub/ui/";
const DEFAULT_STOP_WORDS: &str = "ставк, букмекер, бк, кэф, коэф, каппер, валуй, +value, выгодн, прибыл, доход, выигр, прогруз, гарант, roi, фора, тб, тм, пари";

#[derive(Serialize)]
struct SystemInfo {
    os: String,
    arch: String,
    version: String,
}

#[derive(Serialize)]
struct ProxyCheck {
    ok: bool,
    ip: String,
    message: String,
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

#[derive(Serialize, Deserialize, Clone)]
struct Scenario {
    id: String,
    name: String,
    enabled: bool,
    schedule_day: String,
    schedule_time: String,
    proxy_url: String,
    data_url: String,
    ai_base_url: String,
    ai_api_key: String,
    ai_model: String,
    prompt_template: String,
    stop_words: String,
    boldness: String,
    decompose_plan: bool,
    tg_bot_token: String,
    tg_channel_id: String,
    tg_admin_chat_id: String,
    #[serde(default)]
    last_run_key: String,
}

#[derive(Serialize, Deserialize, Clone)]
struct StepLog {
    time: String,
    title: String,
    thought: String,
    action: String,
    status: String,
}

#[derive(Serialize, Deserialize, Clone)]
struct RunReport {
    id: String,
    scenario_id: String,
    scenario_name: String,
    started_at: String,
    duration_ms: u64,
    status: String,
    summary: String,
    output_preview: String,
    steps: Vec<StepLog>,
}

struct AppState {
    data_dir: PathBuf,
    scenarios: Mutex<Vec<Scenario>>,
    runs: Mutex<Vec<RunReport>>,
    quiet_mode: AtomicBool,
    running: AtomicBool,
    cancel_flag: AtomicBool,
    /// P3.5: менеджер sidecar'а харнесса (панель «Руки»).
    sidecar: Arc<sidecar::SidecarManager>,
}

struct RunGuard(Arc<AppState>);
impl Drop for RunGuard {
    fn drop(&mut self) {
        self.0.running.store(false, Ordering::SeqCst);
        self.0.cancel_flag.store(false, Ordering::SeqCst);
    }
}

fn msk_now() -> chrono::DateTime<FixedOffset> {
    let tz = FixedOffset::east_opt(3 * 3600).unwrap();
    Utc::now().with_timezone(&tz)
}

fn now_hms() -> String {
    msk_now().format("%H:%M:%S").to_string()
}

fn default_scenarios() -> Vec<Scenario> {
    vec![Scenario {
        id: "sportsai_tuesday".to_string(),
        name: "SportsAI — вторничный отчёт (12:00 МСК)".to_string(),
        enabled: false,
        schedule_day: "tue".to_string(),
        schedule_time: "12:00".to_string(),
        proxy_url: String::new(),
        data_url: "http://192.168.1.193:8095/api/live-wave".to_string(),
        ai_base_url: String::new(),
        ai_api_key: String::new(),
        ai_model: "google/gemini-2.5-flash".to_string(),
        prompt_template: "Напиши короткий, живой пост для блога SportsAI по свежим цифрам статистики ниже. Язык простой, человеческий, без канцелярита и штампов ИИ, строго в терминах спортивной статистики и вероятностных моделей (без упоминания ставок, БК и коэффициентов).\n\nСвежие данные:\n{{data}}".to_string(),
        stop_words: DEFAULT_STOP_WORDS.to_string(),
        boldness: "persistent".to_string(),
        decompose_plan: true,
        tg_bot_token: String::new(),
        tg_channel_id: "@Sports_Ai_blog".to_string(),
        tg_admin_chat_id: String::new(),
        last_run_key: String::new(),
    }]
}

impl AppState {
    fn load(data_dir: PathBuf) -> Arc<Self> {
        let _ = fs::create_dir_all(&data_dir);
        let sc_path = data_dir.join("scenarios.json");
        let runs_path = data_dir.join("runs.json");

        let scenarios: Vec<Scenario> = fs::read_to_string(&sc_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .filter(|v: &Vec<Scenario>| !v.is_empty())
            .unwrap_or_else(default_scenarios);

        let runs: Vec<RunReport> = fs::read_to_string(&runs_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();

        // P3.5: sidecar харнесса живёт в том же data_dir (журнал sidecar.log,
        // конфиг harness.json). Разрешение каталога харнесса — ленивое (при первом
        // запросе), поэтому создание менеджера не может уронить запуск приложения.
        let sidecar = sidecar::SidecarManager::new(data_dir.clone());

        let state = Arc::new(Self {
            data_dir,
            scenarios: Mutex::new(scenarios),
            runs: Mutex::new(runs),
            quiet_mode: AtomicBool::new(true),
            running: AtomicBool::new(false),
            cancel_flag: AtomicBool::new(false),
            sidecar,
        });
        state.persist_scenarios();
        state
    }

    fn persist_scenarios(&self) {
        if let Ok(guard) = self.scenarios.lock() {
            if let Ok(json) = serde_json::to_string_pretty(&*guard) {
                let _ = fs::write(self.data_dir.join("scenarios.json"), json);
            }
        }
    }

    fn push_run(&self, report: RunReport) {
        if let Ok(mut guard) = self.runs.lock() {
            guard.insert(0, report);
            guard.truncate(50);
            if let Ok(json) = serde_json::to_string_pretty(&*guard) {
                let _ = fs::write(self.data_dir.join("runs.json"), json);
            }
        }
    }
}

fn build_http_client(timeout_secs: u64, proxy_url: Option<&str>) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .user_agent(format!("Rui-Desktop/{}", env!("CARGO_PKG_VERSION")))
        .danger_accept_invalid_certs(true);

    if let Some(p) = proxy_url {
        let trimmed = p.trim();
        if !trimmed.is_empty() {
            let proxy = reqwest::Proxy::all(trimmed)
                .map_err(|e| format!("Некорректный прокси '{}': {}", trimmed, e))?;
            builder = builder.proxy(proxy);
        }
    }
    builder.build().map_err(|e| format!("Ошибка HTTP-клиента: {}", e))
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

fn find_stop_words(text: &str, stop_words_csv: &str) -> Vec<String> {
    let mut hits = Vec::new();
    for raw in stop_words_csv.split(',') {
        let w = raw.trim();
        if w.is_empty() {
            continue;
        }
        let pat = regex::escape(w);
        if let Ok(re) = RegexBuilder::new(&pat).case_insensitive(true).build() {
            if re.is_match(text) {
                hits.push(w.to_string());
            }
        }
    }
    hits
}

async fn send_telegram(client: &reqwest::Client, token: &str, chat_id: &str, text: &str) -> Result<(), String> {
    if token.trim().is_empty() || chat_id.trim().is_empty() {
        return Err("Не задан Telegram Bot Token или Chat ID".to_string());
    }
    let url = format!("https://api.telegram.org/bot{}/sendMessage", token.trim());
    let body = serde_json::json!({
        "chat_id": chat_id.trim(),
        "text": text.chars().take(4000).collect::<String>(),
        "disable_web_page_preview": true
    });
    let resp = client
        .post(&url)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Ошибка сети Telegram: {}", e))?;
    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        let t = resp.text().await.unwrap_or_default();
        return Err(format!("Telegram HTTP {}: {}", code, t.chars().take(180).collect::<String>()));
    }
    Ok(())
}

async fn call_llm(
    client: &reqwest::Client,
    base_url: &str,
    api_key: &str,
    model: &str,
    system: &str,
    user_msg: &str,
) -> Result<String, String> {
    let url = format!("{}/chat/completions", base_url.trim().trim_end_matches('/'));
    let payload = serde_json::json!({
        "model": if model.trim().is_empty() { "default" } else { model.trim() },
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user_msg}
        ],
        "temperature": 0.5,
        "stream": false
    });
    let mut req = client.post(&url).json(&payload);
    if !api_key.trim().is_empty() {
        req = req.bearer_auth(api_key.trim());
    }
    let resp = req.send().await.map_err(|e| format!("Ошибка сети LLM: {}", e))?;
    let status = resp.status();
    let txt = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("LLM HTTP {}: {}", status.as_u16(), txt.chars().take(200).collect::<String>()));
    }
    let val: Value = serde_json::from_str(&txt).map_err(|e| format!("Некорректный JSON LLM: {}", e))?;
    let content = val
        .pointer("/choices/0/message/content")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if content.is_empty() {
        Err("Модель вернула пустой ответ".to_string())
    } else {
        Ok(content)
    }
}

async fn execute_scenario(state: Arc<AppState>, sc: Scenario, dry_run: bool) -> RunReport {
    let started = Instant::now();
    let started_at = msk_now().format("%d.%m.%Y %H:%M:%S МСК").to_string();
    let run_id = format!("run_{}", Utc::now().timestamp_millis());
    let mut steps: Vec<StepLog> = Vec::new();
    let max_retries: usize = match sc.boldness.as_str() {
        "cautious" => 0,
        "relentless" => 2,
        _ => 1,
    };

    if state.running.swap(true, Ordering::SeqCst) {
        return RunReport {
            id: run_id,
            scenario_id: sc.id,
            scenario_name: sc.name,
            started_at,
            duration_ms: 0,
            status: "failed".to_string(),
            summary: "Уже выполняется другой сценарий — дождитесь завершения или нажмите «Стоп»".to_string(),
            output_preview: String::new(),
            steps,
        };
    }
    let _guard = RunGuard(state.clone());

    let client = match build_http_client(90, Some(&sc.proxy_url)) {
        Ok(c) => c,
        Err(e) => {
            steps.push(StepLog {
                time: now_hms(),
                title: "Инициализация сети".to_string(),
                thought: "Настраиваю сетевой клиент и прокси".to_string(),
                action: e.clone(),
                status: "error".to_string(),
            });
            let rep = RunReport {
                id: run_id,
                scenario_id: sc.id,
                scenario_name: sc.name,
                started_at,
                duration_ms: started.elapsed().as_millis() as u64,
                status: "failed".to_string(),
                summary: format!("Опустил руки на старте: {}", e),
                output_preview: String::new(),
                steps,
            };
            state.push_run(rep.clone());
            return rep;
        }
    };

    let finish_fail = |state: &Arc<AppState>,
                       steps: Vec<StepLog>,
                       reason: String,
                       preview: String,
                       sc: &Scenario|
     -> RunReport {
        let rep = RunReport {
            id: run_id.clone(),
            scenario_id: sc.id.clone(),
            scenario_name: sc.name.clone(),
            started_at: started_at.clone(),
            duration_ms: started.elapsed().as_millis() as u64,
            status: "failed".to_string(),
            summary: format!("Опустил руки: {}", reason),
            output_preview: preview,
            steps,
        };
        state.push_run(rep.clone());
        rep
    };

    // ШАГ 1: Сбор данных (с повторами по режиму смелости)
    let mut fetched_data = String::new();
    if !sc.data_url.trim().is_empty() {
        let mut last_err = String::new();
        for attempt in 0..=max_retries {
            if state.cancel_flag.load(Ordering::SeqCst) {
                steps.push(StepLog {
                    time: now_hms(),
                    title: "Остановка пользователем".to_string(),
                    thought: "Получен сигнал «Стоп»".to_string(),
                    action: "Выполнение прервано".to_string(),
                    status: "warn".to_string(),
                });
                let rep = RunReport {
                    id: run_id,
                    scenario_id: sc.id,
                    scenario_name: sc.name,
                    started_at,
                    duration_ms: started.elapsed().as_millis() as u64,
                    status: "stopped".to_string(),
                    summary: "Остановлено пользователем".to_string(),
                    output_preview: String::new(),
                    steps,
                };
                state.push_run(rep.clone());
                return rep;
            }
            match client.get(sc.data_url.trim()).send().await {
                Ok(resp) if resp.status().is_success() => {
                    let body = resp.text().await.unwrap_or_default();
                    fetched_data = body.chars().take(3500).collect();
                    steps.push(StepLog {
                        time: now_hms(),
                        title: "Сбор данных".to_string(),
                        thought: format!("Забираю свежие данные с {}", sc.data_url.trim()),
                        action: format!("Получено {} символов (попытка {})", fetched_data.len(), attempt + 1),
                        status: "ok".to_string(),
                    });
                    last_err.clear();
                    break;
                }
                Ok(resp) => last_err = format!("HTTP {}", resp.status().as_u16()),
                Err(e) => last_err = e.to_string(),
            }
            if attempt < max_retries {
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        }
        if !last_err.is_empty() {
            steps.push(StepLog {
                time: now_hms(),
                title: "Сбор данных".to_string(),
                thought: "Источник данных не ответил после всех попыток".to_string(),
                action: last_err.clone(),
                status: "error".to_string(),
            });
            let alert = format!("[Rui Агент — нужна помощь]\nСценарий «{}» остановился на шаге «Сбор данных»:\n{}", sc.name, last_err);
            let _ = send_telegram(&client, &sc.tg_bot_token, &sc.tg_admin_chat_id, &alert).await;
            return finish_fail(&state, steps, format!("источник данных недоступен ({})", last_err), String::new(), &sc);
        }
    } else {
        steps.push(StepLog {
            time: now_hms(),
            title: "Сбор данных".to_string(),
            thought: "URL источника не указан — пропускаю шаг".to_string(),
            action: "Работаю только по тексту задачи".to_string(),
            status: "ok".to_string(),
        });
    }

    if sc.ai_base_url.trim().is_empty() {
        let msg = "Не указан URL API модели в настройках сценария (например, https://openrouter.ai/api/v1)".to_string();
        steps.push(StepLog {
            time: now_hms(),
            title: "Подготовка вызова ИИ".to_string(),
            thought: "Проверяю настройки модели".to_string(),
            action: msg.clone(),
            status: "error".to_string(),
        });
        return finish_fail(&state, steps, msg, fetched_data, &sc);
    }

    // ШАГ 2: Декомпозиция (Plan-and-Execute) — изолированный короткий план
    let mut plan_text = String::new();
    if sc.decompose_plan {
        let plan_prompt = format!(
            "Разбей задачу на 3 коротких конкретных пункта (без воды, по 1 строке на пункт), чтобы выполнить её последовательно:\n\n{}",
            sc.prompt_template.chars().take(600).collect::<String>()
        );
        match call_llm(
            &client,
            &sc.ai_base_url,
            &sc.ai_api_key,
            &sc.ai_model,
            "Ты планировщик задач. Отвечай кратким нумерованным списком из 3 пунктов.",
            &plan_prompt,
        )
        .await
        {
            Ok(p) => {
                plan_text = p.clone();
                steps.push(StepLog {
                    time: now_hms(),
                    title: "Декомпозиция (План)".to_string(),
                    thought: "Разбиваю задачу на отдельные пункты, чтобы не потерять фокус".to_string(),
                    action: p.chars().take(260).collect(),
                    status: "ok".to_string(),
                });
            }
            Err(e) => {
                steps.push(StepLog {
                    time: now_hms(),
                    title: "Декомпозиция (План)".to_string(),
                    thought: "Не удалось построить план — перехожу напрямую к выполнению".to_string(),
                    action: e,
                    status: "warn".to_string(),
                });
            }
        }
    }

    // ШАГ 3: Генерация результата
    let mut filled_prompt = sc.prompt_template.replace("{{data}}", &fetched_data);
    if !plan_text.is_empty() {
        filled_prompt = format!("Следуй этому плану:\n{}\n\nЗадача:\n{}", plan_text, filled_prompt);
    }

    let mut generated = match call_llm(
        &client,
        &sc.ai_base_url,
        &sc.ai_api_key,
        &sc.ai_model,
        "Ты исполнитель автономного сценария Rui. Пиши чётко, живо, без штампов ИИ и строго по фактам.",
        &filled_prompt,
    )
    .await
    {
        Ok(text) => {
            steps.push(StepLog {
                time: now_hms(),
                title: "Генерация текста".to_string(),
                thought: format!("Вызвал модель {}", sc.ai_model),
                action: format!("Получен текст длиной {} символов", text.len()),
                status: "ok".to_string(),
            });
            text
        }
        Err(e) => {
            steps.push(StepLog {
                time: now_hms(),
                title: "Генерация текста".to_string(),
                thought: "Модель не ответила".to_string(),
                action: e.clone(),
                status: "error".to_string(),
            });
            let alert = format!("[Rui Агент — нужна помощь]\nСценарий «{}» остановился на генерации текста:\n{}", sc.name, e);
            let _ = send_telegram(&client, &sc.tg_bot_token, &sc.tg_admin_chat_id, &alert).await;
            return finish_fail(&state, steps, e, String::new(), &sc);
        }
    };

    // ШАГ 4: Проверка стоп-слов (Compliance Gate) + 1 авто-перезапись для persistent/relentless
    let mut hits = find_stop_words(&generated, &sc.stop_words);
    if !hits.is_empty() && sc.boldness != "cautious" {
        steps.push(StepLog {
            time: now_hms(),
            title: "Фильтр стоп-слов (исправление)".to_string(),
            thought: format!("Найдены запрещённые слова: {}. Прошу модель переписать чисто.", hits.join(", ")),
            action: "Автоматическая перегенерация (1 попытка)".to_string(),
            status: "warn".to_string(),
        });
        let fix_prompt = format!(
            "Перепиши этот текст, ПОЛНОСТЬЮ убрав слова/корни ({}) и заменив их нейтральными терминами спортивной статистики и моделирования. Сохрани факты и живой стиль:\n\n{}",
            hits.join(", "),
            generated
        );
        if let Ok(fixed) = call_llm(
            &client,
            &sc.ai_base_url,
            &sc.ai_api_key,
            &sc.ai_model,
            "Ты строгий редактор. Удали все запрещённые слова без потери смысла.",
            &fix_prompt,
        )
        .await
        {
            generated = fixed;
            hits = find_stop_words(&generated, &sc.stop_words);
        }
    }

    if !hits.is_empty() {
        let reason = format!("текст не прошёл фильтр стоп-слов ({}) — публикация заблокирована", hits.join(", "));
        steps.push(StepLog {
            time: now_hms(),
            title: "Фильтр стоп-слов".to_string(),
            thought: "Защита сработала — не рискую публиковать".to_string(),
            action: reason.clone(),
            status: "error".to_string(),
        });
        let alert = format!("[Rui Агент — блокировка]\nСценарий «{}»: {}\n\nЧерновик:\n{}", sc.name, reason, generated);
        let _ = send_telegram(&client, &sc.tg_bot_token, &sc.tg_admin_chat_id, &alert).await;
        return finish_fail(&state, steps, reason, generated, &sc);
    } else {
        steps.push(StepLog {
            time: now_hms(),
            title: "Фильтр стоп-слов".to_string(),
            thought: "Проверяю текст на стоп-триггеры".to_string(),
            action: "Чисто — нарушений нет".to_string(),
            status: "ok".to_string(),
        });
    }

    // ШАГ 5: Доставка / Dry-run
    if dry_run {
        steps.push(StepLog {
            time: now_hms(),
            title: "Тестовый прогон (без публикации)".to_string(),
            thought: "Dry-run активен — в канал ничего не отправляю".to_string(),
            action: "Готовый текст выведен в предпросмотр отчёта".to_string(),
            status: "ok".to_string(),
        });
        let rep = RunReport {
            id: run_id,
            scenario_id: sc.id,
            scenario_name: sc.name,
            started_at,
            duration_ms: started.elapsed().as_millis() as u64,
            status: "dry_run_ok".to_string(),
            summary: "Тестовый прогон успешен (без публикации)".to_string(),
            output_preview: generated,
            steps,
        };
        state.push_run(rep.clone());
        return rep;
    }

    if !sc.tg_bot_token.trim().is_empty() && !sc.tg_channel_id.trim().is_empty() {
        match send_telegram(&client, &sc.tg_bot_token, &sc.tg_channel_id, &generated).await {
            Ok(_) => steps.push(StepLog {
                time: now_hms(),
                title: "Публикация в Telegram".to_string(),
                thought: format!("Отправляю пост в {}", sc.tg_channel_id),
                action: "Опубликовано успешно".to_string(),
                status: "ok".to_string(),
            }),
            Err(e) => {
                steps.push(StepLog {
                    time: now_hms(),
                    title: "Публикация в Telegram".to_string(),
                    thought: "Не удалось опубликовать в канал".to_string(),
                    action: e.clone(),
                    status: "error".to_string(),
                });
                let alert = format!("[Rui Агент — ошибка публикации]\nСценарий «{}»: {}", sc.name, e);
                let _ = send_telegram(&client, &sc.tg_bot_token, &sc.tg_admin_chat_id, &alert).await;
                return finish_fail(&state, steps, e, generated, &sc);
            }
        }
    }

    if !sc.tg_bot_token.trim().is_empty() && !sc.tg_admin_chat_id.trim().is_empty() {
        let draft = format!("[Rui Агент — готово]\nСценарий «{}» выполнен.\n\nТекст для копирования (Sports.ru и др.):\n\n{}", sc.name, generated);
        let _ = send_telegram(&client, &sc.tg_bot_token, &sc.tg_admin_chat_id, &draft).await;
        steps.push(StepLog {
            time: now_hms(),
            title: "Черновик и отчёт хозяину".to_string(),
            thought: "Отправляю копию в личку Telegram".to_string(),
            action: "Отправлено".to_string(),
            status: "ok".to_string(),
        });
    }

    let rep = RunReport {
        id: run_id,
        scenario_id: sc.id,
        scenario_name: sc.name,
        started_at,
        duration_ms: started.elapsed().as_millis() as u64,
        status: "success".to_string(),
        summary: "Выполнено полностью".to_string(),
        output_preview: generated,
        steps,
    };
    state.push_run(rep.clone());
    rep
}

fn weekday_matches(day: &str, wd: Weekday) -> bool {
    match day {
        "daily" => true,
        "mon" => wd == Weekday::Mon,
        "tue" => wd == Weekday::Tue,
        "wed" => wd == Weekday::Wed,
        "thu" => wd == Weekday::Thu,
        "fri" => wd == Weekday::Fri,
        "sat" => wd == Weekday::Sat,
        "sun" => wd == Weekday::Sun,
        _ => false,
    }
}

fn start_scheduler(state: Arc<AppState>) {
    tauri::async_runtime::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(30));
        loop {
            tick.tick().await;
            let now = msk_now();
            let hhmm = format!("{:02}:{:02}", now.hour(), now.minute());
            let run_key = format!("{} {}", now.format("%Y-%m-%d"), hhmm);
            let wd = now.weekday();

            let due: Option<Scenario> = {
                if let Ok(mut list) = state.scenarios.lock() {
                    let mut found = None;
                    for sc in list.iter_mut() {
                        if sc.enabled
                            && sc.schedule_day != "manual"
                            && weekday_matches(&sc.schedule_day, wd)
                            && sc.schedule_time.trim() == hhmm
                            && sc.last_run_key != run_key
                        {
                            sc.last_run_key = run_key.clone();
                            found = Some(sc.clone());
                            break;
                        }
                    }
                    found
                } else {
                    None
                }
            };

            if let Some(sc) = due {
                state.persist_scenarios();
                let st = state.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = execute_scenario(st, sc, false).await;
                });
            }
        }
    });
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
fn list_scenarios(state: State<'_, Arc<AppState>>) -> Vec<Scenario> {
    state.scenarios.lock().map(|g| g.clone()).unwrap_or_default()
}

#[tauri::command]
fn save_scenario(state: State<'_, Arc<AppState>>, scenario: Scenario) -> Vec<Scenario> {
    if let Ok(mut g) = state.scenarios.lock() {
        if let Some(pos) = g.iter().position(|x| x.id == scenario.id) {
            g[pos] = scenario;
        } else {
            g.push(scenario);
        }
    }
    state.persist_scenarios();
    state.scenarios.lock().map(|g| g.clone()).unwrap_or_default()
}

#[tauri::command]
fn delete_scenario(state: State<'_, Arc<AppState>>, id: String) -> Vec<Scenario> {
    if let Ok(mut g) = state.scenarios.lock() {
        g.retain(|x| x.id != id);
    }
    state.persist_scenarios();
    state.scenarios.lock().map(|g| g.clone()).unwrap_or_default()
}

#[tauri::command]
fn list_runs(state: State<'_, Arc<AppState>>) -> Vec<RunReport> {
    state.runs.lock().map(|g| g.clone()).unwrap_or_default()
}

#[tauri::command]
fn set_quiet_mode(state: State<'_, Arc<AppState>>, enabled: bool) {
    state.quiet_mode.store(enabled, Ordering::SeqCst);
}

#[tauri::command]
fn stop_current_run(state: State<'_, Arc<AppState>>) {
    state.cancel_flag.store(true, Ordering::SeqCst);
}

#[tauri::command]
async fn run_scenario_now(state: State<'_, Arc<AppState>>, id: String, dry_run: bool) -> Result<RunReport, String> {
    let sc = state
        .scenarios
        .lock()
        .ok()
        .and_then(|g| g.iter().find(|x| x.id == id).cloned())
        .ok_or_else(|| "Сценарий не найден".to_string())?;
    Ok(execute_scenario(state.inner().clone(), sc, dry_run).await)
}

#[tauri::command]
async fn check_proxy_ip(proxy_url: String) -> ProxyCheck {
    let client = match build_http_client(10, Some(&proxy_url)) {
        Ok(c) => c,
        Err(e) => return ProxyCheck { ok: false, ip: String::new(), message: e },
    };
    match client.get("https://api.ipify.org?format=json").send().await {
        Ok(r) if r.status().is_success() => {
            let v: Value = r.json().await.unwrap_or(Value::Null);
            let ip = v.get("ip").and_then(|x| x.as_str()).unwrap_or("?").to_string();
            ProxyCheck {
                ok: true,
                ip: ip.clone(),
                message: format!("Внешний IP агента: {}", ip),
            }
        }
        Ok(r) => ProxyCheck {
            ok: false,
            ip: String::new(),
            message: format!("HTTP {}", r.status().as_u16()),
        },
        Err(e) => ProxyCheck {
            ok: false,
            ip: String::new(),
            message: format!("Ошибка прокси/сети: {}", e),
        },
    }
}

#[tauri::command]
async fn check_server_health(url: String) -> bool {
    let base = url.trim().trim_end_matches('/');
    if base.is_empty() {
        return false;
    }
    let client = match build_http_client(4, None) {
        Ok(c) => c,
        Err(_) => return false,
    };
    match client.get(format!("{}/api/v2/ping", base)).send().await {
        Ok(r) => r.status().is_success(),
        Err(_) => false,
    }
}

#[tauri::command]
async fn check_updates() -> UpdateInfo {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let api_url = format!("https://api.github.com/repos/{}/releases/latest", GITHUB_REPO);
    let client = match build_http_client(12, None) {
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
            let tag = val.get("tag_name").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let release_url = val
                .get("html_url")
                .and_then(|v| v.as_str())
                .unwrap_or(&format!("https://github.com/{}/releases", GITHUB_REPO))
                .to_string();

            let mut download_url = release_url.clone();
            if let Some(assets) = val.get("assets").and_then(|v| v.as_array()) {
                let wanted_ext = if cfg!(target_os = "windows") { ".exe" } else { ".AppImage" };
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
            message: format!("Ошибка сети: {}", e),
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
    std::process::Command::new("cmd").args(["/C", "start", "", trimmed]).spawn().map_err(|e| e.to_string())?;
    #[cfg(target_os = "linux")]
    std::process::Command::new("xdg-open").arg(trimmed).spawn().map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    std::process::Command::new("open").arg(trimmed).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

/// Открывает (или фокусирует) отдельное окно «ИИ-хаб» — P0-этап 3 «Личного ИИ-хаба».
/// Окно изолировано от Rui: свой origin, свой localStorage (сессия хаба не пересекается).
#[tauri::command]
fn open_hub(app: tauri::AppHandle, url: Option<String>) -> Result<(), String> {
    let target = url
        .map(|u| u.trim().to_string())
        .filter(|u| !u.is_empty())
        .unwrap_or_else(|| DEFAULT_HUB_URL.to_string());
    if !(target.starts_with("https://") || target.starts_with("http://")) {
        return Err("Разрешены только ссылки http/https".to_string());
    }
    if let Some(w) = app.get_webview_window("hub") {
        let _ = w.show();
        let _ = w.set_focus();
        return Ok(());
    }
    let parsed = target
        .parse()
        .map_err(|e| format!("Некорректный URL: {}", e))?;
    let win = WebviewWindowBuilder::new(&app, "hub", WebviewUrl::External(parsed))
        .title("ИИ-хаб")
        .inner_size(1100.0, 760.0)
        .min_inner_size(480.0, 560.0)
        .build()
        .map_err(|e| format!("Не удалось создать окно хаба: {}", e))?;
    let _ = win.show();
    let _ = win.set_focus();
    Ok(())
}

// ---------- P3.5: sidecar харнесса rui-harness (панель «Руки») ----------
//
// Архитектура: приложение-хост запускает харнесс как sidecar через one-shot CLI-
// команды (node cli.js --config <cfg> status|reindex|memory-list), а не через REPL
// с newline-протоколом. Обоснование — в шапке src/sidecar.rs и в отчёте P3.5.
// Все команды сериализованы busy-флагом SidecarManager'а; ошибки честные (текст
// харнесса, а не «что-то пошло не так»).

/// Статус sidecar'а для UI: состояние, pid, пути, последняя ошибка, попытки.
#[tauri::command]
fn harness_sidecar_status(state: State<'_, Arc<AppState>>) -> sidecar::SidecarStatus {
    state.sidecar.status()
}

/// Запуск sidecar'а: хелсчек живости через `status` (one-shot процесс).
#[tauri::command]
fn harness_sidecar_start(state: State<'_, Arc<AppState>>) -> sidecar::SidecarStatus {
    state.sidecar.start()
}

/// Остановка: прервать текущую команду (если идёт), состояние stopped.
#[tauri::command]
fn harness_sidecar_stop(state: State<'_, Arc<AppState>>) -> sidecar::SidecarStatus {
    state.sidecar.stop()
}

/// `status` харнесса: MCP-серверы, индекс, память, леджер токенов, safety-gate.
#[tauri::command]
fn harness_status(state: State<'_, Arc<AppState>>) -> Result<Value, String> {
    state.sidecar.harness_status()
}

/// `reindex [root]` харнесса: полный ребилд индекса проекта (fail-closed root'ы).
#[tauri::command]
fn harness_reindex(state: State<'_, Arc<AppState>>, root: Option<String>) -> Result<Value, String> {
    state.sidecar.reindex(root.as_deref())
}

/// `memory-list [limit]` харнесса: список фактов памяти проекта.
#[tauri::command]
fn harness_memory_list(state: State<'_, Arc<AppState>>, limit: Option<u32>) -> Result<Value, String> {
    state.sidecar.memory_list(limit)
}

/// Открывает (или фокусирует) локальную панель «Руки» — P3.5.
/// Окно изолировано от удалённого Rui UI: свой origin, свой localStorage.
#[tauri::command]
fn open_hands(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("hands") {
        let _ = w.show();
        let _ = w.set_focus();
        return Ok(());
    }
    let win = WebviewWindowBuilder::new(&app, "hands", WebviewUrl::App("hands.html".into()))
        .title("Rui — Руки")
        .inner_size(1000.0, 740.0)
        .min_inner_size(420.0, 560.0)
        .build()
        .map_err(|e| format!("Не удалось создать окно «Руки»: {}", e))?;
    let _ = win.show();
    let _ = win.set_focus();
    Ok(())
}

// ===== P4.5: демон харнесса (RUI_DAEMON_READY) и выбор папки =====
//
// Демон поднимается в setup (spawn_blocking, окно не блокируется): node
// daemon.js --port 0 --token <32-byte-hex> --workspace <dir>; после строки
// RUI_DAEMON_READY {"port":..,"pid":..} соединение доступно фронтенду через
// get_daemon_info. Завершение гарантировано: RunEvent::Exit/ExitRequested,
// выход из трея и Drop DaemonManager'а (kill + wait, сироты не остаются).
// Подробности — в шапке секции DaemonManager в src/sidecar.rs.

/// Соединение с демоном для фронтенда: { url, token }. Если демон ещё не
/// поднялся (или не найден daemon.js) — честная ошибка с последней причиной.
#[tauri::command]
fn get_daemon_info(daemon: State<'_, Arc<sidecar::DaemonManager>>) -> Result<serde_json::Value, String> {
    match daemon.info() {
        Some(i) => Ok(serde_json::json!({
            "url": format!("http://127.0.0.1:{}", i.port),
            "token": i.token,
        })),
        None => {
            let base = "Демон ещё не поднялся — повторите через несколько секунд".to_string();
            match daemon.last_error() {
                Some(e) => Err(format!("{} (причина: {})", base, e)),
                None => Err(base),
            }
        }
    }
}

/// Нативный диалог выбора папки (tauri-plugin-dialog, Rust API dialog()).
/// Возвращает путь к выбранной папке или None (пользователь отменил).
/// Диалог модальный: ожидание выбора — в блокирующей задаче (async-runtime
/// не блокируется).
#[tauri::command]
async fn pick_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = std::sync::mpsc::channel();
    // Rust API плагина: dialog().file().pick_folder(cb); cb получает Option<FilePath>
    // (FilePath::Path(PathBuf) — выбранный каталог; Url — не наш случай, отбрасываем).
    app.dialog().file().pick_folder(move |result| {
        let path = match result {
            Some(tauri_plugin_dialog::FilePath::Path(p)) => Some(p),
            _ => None,
        };
        let _ = tx.send(path);
    });
    let chosen = tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten())
        .await
        .map_err(|e| format!("Ошибка диалога выбора папки: {}", e))?;
    Ok(chosen.map(|p| p.display().to_string()))
}

// ===== P4: встроенный апдейтер (tauri-plugin-updater) =====
//
// Паттерн — как у DSH (electron-updater): автопроверка фида при старте + по
// кнопке → скачивание с прогрессом → проверка minisign-подписи → установка →
// рестарт. Аналог в Tauri v2: плагин tauri-plugin-updater, статический фид
// latest.json в GitHub Releases публичного репо Katrin-Seagull/Rui-Desktop.
//
// Конфиг (endpoint/pubkey) живёт в tauri.conf.json → plugins.updater и читается
// из собранного в бинарник конфига (app.config().plugins) — единый источник
// истины для плагина и для статус-команды. До подстановки настоящего pubkey
// апдейтер честно выключен: configured=false с причиной «подпись не настроена»
// (см. updater::updater_configured и docs/Обновления P4.md).
//
// Команды для UI (invoke):
//   update_check_status() → UpdateStatus
//   update_check()        → UpdateCheckResult (сохраняет найденное обновление)
//   update_download()     → {ok, version, sizeBytes} (события прогресса)
//   update_install()      → {ok, version, message} (Windows: инсталлятор + рестарт)
// События (listen):
//   "updater://progress"      — {phase, version, receivedBytes, totalBytes, percent?}
//   "updater://startup-check" — UpdateCheckResult (автопроверка при старте)

/// Канал обновлений v1: один stable-фид (latest.json GitHub Releases).
const UPDATER_CHANNEL: &str = "stable";
/// Фолбэк endpoint'а, если plugins.updater.endpoints отсутствует в конфиге.
const UPDATER_ENDPOINT_FALLBACK: &str =
    "https://github.com/Katrin-Seagull/Rui-Desktop/releases/latest/download/latest.json";

/// Отложенное состояние апдейтера: найденное обновление и скачанные байты
/// между командами update_check → update_download → update_install.
#[derive(Default)]
struct PendingUpdate {
    update: Option<tauri_plugin_updater::Update>,
    bytes: Option<Vec<u8>>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct UpdateStatus {
    configured: bool,
    reason: Option<String>,
    current_version: String,
    channel: &'static str,
    endpoint: String,
    pubkey_present: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct UpdateCheckResult {
    ok: bool,
    available: bool,
    current_version: String,
    version: Option<String>,
    notes: Option<String>,
    pub_date: Option<String>,
    message: String,
    error: Option<String>,
    pubkey_configured: bool,
}

/// Читает plugins.updater.{endpoints[0], pubkey} из tauri.conf.json,
/// собранного в бинарник через tauri::generate_context!().
fn read_updater_config(app: &tauri::AppHandle) -> (String, String) {
    let plugins = &app.config().plugins.0;
    let cfg = plugins.get("updater");
    let endpoint = cfg
        .and_then(|c| c.get("endpoints"))
        .and_then(|e| e.get(0))
        .and_then(|v| v.as_str())
        .unwrap_or(UPDATER_ENDPOINT_FALLBACK)
        .to_string();
    let pubkey = cfg
        .and_then(|c| c.get("pubkey"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    (endpoint, pubkey)
}

/// Общая проверка: плагин-апдейтер → check() → нормализованный результат для UI.
/// Возвращает (результат, найденное обновление для отложенной установки).
/// Ошибки честные: «подпись не настроена» (до подстановки pubkey),
/// «фид недоступен» (сеть/404/нет записи платформы).
async fn run_update_check(
    app: &tauri::AppHandle,
) -> (UpdateCheckResult, Option<tauri_plugin_updater::Update>) {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let (endpoint, pubkey) = read_updater_config(app);
    let (configured, reason) = updater::updater_configured(&endpoint, &pubkey);
    let pubkey_configured = !updater::pubkey_is_placeholder(&pubkey);

    let mut res = UpdateCheckResult {
        ok: false,
        available: false,
        current_version: current.clone(),
        version: None,
        notes: None,
        pub_date: None,
        message: String::new(),
        error: None,
        pubkey_configured,
    };

    // Без настроенного pubkey смысла в check'е нет: установка всё равно
    // упадёт на проверке подписи. Честно сообщаем причину, не притворяемся,
    // что апдейтер работает.
    if !configured {
        res.message = reason.unwrap_or_else(|| "апдейтер не настроен".to_string());
        res.error = Some(res.message.clone());
        return (res, None);
    }

    use tauri_plugin_updater::UpdaterExt;
    let updater = match app.updater() {
        Ok(u) => u,
        Err(e) => {
            res.message = format!("Апдейтер недоступен: {e}");
            res.error = Some(res.message.clone());
            return (res, None);
        }
    };
    match updater.check().await {
        Ok(Some(update)) => {
            res.ok = true;
            res.available = true;
            res.version = Some(update.version.clone());
            res.notes = update.body.clone();
            res.pub_date = update.date.map(|d| d.to_string());
            res.message = format!(
                "Доступно обновление v{} (сейчас v{})",
                update.version, update.current_version
            );
            (res, Some(update))
        }
        Ok(None) => {
            res.ok = true;
            res.message = format!("Установлена последняя версия v{current}");
            (res, None)
        }
        Err(e) => {
            res.message = updater::map_updater_error(&e.to_string());
            res.error = Some(e.to_string());
            (res, None)
        }
    }
}

/// Статус апдейтера для UI: настроен ли (endpoint https + настоящий pubkey),
/// текущая версия, канал, endpoint. До подстановки pubkey — configured=false
/// с причиной, а не «всё хорошо».
#[tauri::command]
fn update_check_status(app: tauri::AppHandle) -> UpdateStatus {
    let (endpoint, pubkey) = read_updater_config(&app);
    let (configured, reason) = updater::updater_configured(&endpoint, &pubkey);
    UpdateStatus {
        configured,
        reason,
        current_version: env!("CARGO_PKG_VERSION").to_string(),
        channel: UPDATER_CHANNEL,
        endpoint,
        pubkey_present: !updater::pubkey_is_placeholder(&pubkey),
    }
}

/// Проверка обновлений по кнопке (и автопроверка при старте). Найденное
/// обновление сохраняется в состоянии для последующих download/install.
#[tauri::command]
async fn update_check(
    app: tauri::AppHandle,
    pending: tauri::State<'_, Mutex<PendingUpdate>>,
) -> Result<UpdateCheckResult, String> {
    let (res, update) = run_update_check(&app).await;
    // P4-fix E0277: async-команда со ссылкой-входом (State) обязана возвращать
    // Result. run_update_check сам не падает (ошибки фида — внутри res.message/
    // res.error), Err здесь только про отравленный mutex состояния.
    // UI-контракт не ломается: обёртка invoke в ui/updater.js трактует
    // Err(String) как {ok:false, error}.
    let mut g = pending
        .lock()
        .map_err(|_| "внутренняя ошибка состояния апдейтера".to_string())?;
    g.update = update;
    g.bytes = None;
    Ok(res)
}

/// Скачивание обновления в кэш с прогрессом. Событие "updater://progress"
/// эмитится на app_handle: {phase, version, receivedBytes, totalBytes, percent?},
/// фазы: started → progress* → downloaded → cached.
#[tauri::command]
async fn update_download(
    app: tauri::AppHandle,
    pending: tauri::State<'_, Mutex<PendingUpdate>>,
) -> Result<serde_json::Value, String> {
    let update = {
        let g = pending
            .lock()
            .map_err(|_| "внутренняя ошибка состояния апдейтера".to_string())?;
        g.update.clone().ok_or_else(|| {
            "Сначала выполните проверку обновлений (update_check)".to_string()
        })?
    };
    let version = update.version.clone();

    let _ = app.emit(
        "updater://progress",
        serde_json::json!({
            "phase": "started",
            "version": version,
            "receivedBytes": 0_u64,
            "totalBytes": serde_json::Value::Null,
        }),
    );

    let received = Arc::new(AtomicU64::new(0));
    // P4-fix E0382: каждый move-closure забирает свой клон AppHandle
    // (один handle на два closure = use of moved value).
    let h_progress = app.clone();
    let h_done = app.clone();
    let r_cb = received.clone();
    let v_cb_progress = version.clone();
    let v_cb_done = version.clone();
    let bytes = update
        .download(
            move |chunk_len: usize, total: Option<u64>| {
                let got = r_cb.fetch_add(chunk_len as u64, Ordering::Relaxed) + chunk_len as u64;
                let _ = h_progress.emit(
                    "updater://progress",
                    serde_json::json!({
                        "phase": "progress",
                        "version": v_cb_progress,
                        "receivedBytes": got,
                        "totalBytes": total,
                        "percent": updater::progress_percent(got, total),
                    }),
                );
            },
            move || {
                let got = received.load(Ordering::Relaxed);
                let _ = h_done.emit(
                    "updater://progress",
                    serde_json::json!({
                        "phase": "downloaded",
                        "version": v_cb_done,
                        "receivedBytes": got,
                        "totalBytes": serde_json::Value::Null,
                    }),
                );
            },
        )
        .await
        .map_err(|e| updater::map_updater_error(&e.to_string()))?;

    let size = bytes.len() as u64;
    {
        let mut g = pending
            .lock()
            .map_err(|_| "внутренняя ошибка состояния апдейтера".to_string())?;
        g.bytes = Some(bytes);
    }
    let _ = app.emit(
        "updater://progress",
        serde_json::json!({
            "phase": "cached",
            "version": version,
            "receivedBytes": size,
            "totalBytes": size,
        }),
    );
    Ok(serde_json::json!({ "ok": true, "version": version, "sizeBytes": size }))
}

/// Установка скачанного обновления (подпись проверяется плагином внутри
/// download/install — minisign обязателен, отключить нельзя).
/// На Windows: install() запускает NSIS-инсталлятор и завершает процесс
/// приложения; restart_after_install=true по умолчанию → приложение
/// перезапустится само после установки. На Linux: заменяется AppImage,
/// перезапуск — вручную.
#[tauri::command]
async fn update_install(
    app: tauri::AppHandle,
    pending: tauri::State<'_, Mutex<PendingUpdate>>,
) -> Result<serde_json::Value, String> {
    let (update, bytes) = {
        let mut g = pending
            .lock()
            .map_err(|_| "внутренняя ошибка состояния апдейтера".to_string())?;
        let update = g
            .update
            .take()
            .ok_or_else(|| "Нет обновления: сначала update_check".to_string())?;
        let bytes = g
            .bytes
            .take()
            .ok_or_else(|| "Нет кэша обновления: сначала update_download".to_string())?;
        (update, bytes)
    };
    let version = update.version.clone();
    let _ = app.emit(
        "updater://progress",
        serde_json::json!({
            "phase": "installing",
            "version": version,
            "receivedBytes": 0_u64,
            "totalBytes": serde_json::Value::Null,
        }),
    );
    // P4-fix E0277: в tauri-plugin-updater 2.14 Update::install синхронный
    // (Result<(), Error>) — .await здесь не нужен.
    update
        .install(&bytes)
        .map_err(|e| updater::map_updater_error(&e.to_string()))?;
    Ok(serde_json::json!({
        "ok": true,
        "version": version,
        "message": "Установка запущена; приложение перезапустится после завершения инсталлятора"
    }))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        // P4.5: нативные диалоги (выбор папки — команда pick_folder).
        .plugin(tauri_plugin_dialog::init())
        .manage(Mutex::new(PendingUpdate::default()))
        .invoke_handler(tauri::generate_handler![
            get_system_info,
            list_scenarios,
            save_scenario,
            delete_scenario,
            list_runs,
            set_quiet_mode,
            stop_current_run,
            run_scenario_now,
            check_proxy_ip,
            check_server_health,
            check_updates,
            open_external_url,
            open_hub,
            harness_sidecar_status,
            harness_sidecar_start,
            harness_sidecar_stop,
            harness_status,
            harness_reindex,
            harness_memory_list,
            open_hands,
            get_daemon_info,
            pick_folder,
            update_check_status,
            update_check,
            update_download,
            update_install
        ])
        .setup(|app| {
            let data_dir = app.path().app_data_dir().unwrap_or_else(|_| PathBuf::from("."));
            let app_state = AppState::load(data_dir.clone());
            app.manage(app_state.clone());
            // P3.5: sidecar харнесса поднимается в фоне (хелсчек через `status`),
            // не блокируя запуск приложения. Если харнесс не найден/не отвечает —
            // честный state=error в панели «Руки», приложение работает как прежде.
            let sidecar_bg = app_state.clone();
            start_scheduler(app_state);
            tauri::async_runtime::spawn_blocking(move || {
                let _ = sidecar_bg.sidecar.start();
            });

            // P4.5: демон харнесса — тоже в фоне (ожидание RUI_DAEMON_READY ≤15 с),
            // окно не блокируется. Соединение {port, token, pid} доступно фронтенду
            // через get_daemon_info сразу после READY; ошибки запуска честные
            // (daemon.log + текст в get_daemon_info).
            // BUNDLE (Этап 4): resource_dir нужен DaemonManager'у для поиска встроенного
            // harness/ и node.exe; в dev-сборке resource_dir может отсутствовать — ok().
            let resource_dir = app.path().resource_dir().ok();
            let daemon = sidecar::DaemonManager::new(data_dir, resource_dir);
            app.manage(daemon.clone());
            tauri::async_runtime::spawn_blocking(move || {
                let _ = daemon.start();
            });

            // P4: автопроверка обновлений при старте (паттерн DSH): через 5 секунд
            // после запуска один раз проверяем фид и публикуем результат событием
            // "updater://startup-check" (тот же формат, что у update_check()).
            // Ошибка фида не блокирует приложение и не логируется как крах —
            // UI покажет статус по событию; повторная проверка — по кнопке.
            {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    let (res, _) = run_update_check(&handle).await;
                    let _ = handle.emit("updater://startup-check", &res);
                });
            }

            let open_i = MenuItem::with_id(app, "open", "Открыть Rui Desktop", true, None::<&str>)?;
            let hands_i = MenuItem::with_id(app, "open_hands", "Руки", true, None::<&str>)?;
            let hub_i = MenuItem::with_id(app, "open_hub", "Открыть ИИ-хаб", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "Выход", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_i, &hands_i, &hub_i, &quit_i])?;

            let mut tray = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("Rui Desktop — Готов")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "open_hands" => {
                        let _ = open_hands(app.clone());
                    }
                    "open_hub" => {
                        let _ = open_hub(app.clone(), None);
                    }
                    "quit" => {
                        // P3.5: остановить sidecar перед выходом. One-shot-команды
                        // доживают сами (процесс завершается), но идущая команда
                        // прерывается честно (stop_flag → kill → state=stopped).
                        if let Some(st) = app.try_state::<Arc<AppState>>() {
                            st.sidecar.stop();
                        }
                        // P4.5: гарантированно завершить демон (kill по handle +
                        // wait) — сирот не оставляем. Идемпотентно: RunEvent::Exit
                        // дёрнет shutdown ещё раз, второй вызов — no-op.
                        if let Some(d) = app.try_state::<Arc<sidecar::DaemonManager>>() {
                            d.shutdown();
                        }
                        app.exit(0)
                    }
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
        .build(tauri::generate_context!())
        .expect("error while building Rui Desktop")
        .run(|app_handle, event| {
            // P4.5: гарантированное завершение демона при выходе приложения
            // (RunEvent::Exit / ExitRequested): kill дочернего процесса + drop.
            // Выход из трея («Выход») вызывает shutdown явно до app.exit(0).
            if let tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. } = event {
                if let Some(d) = app_handle.try_state::<Arc<sidecar::DaemonManager>>() {
                    d.shutdown();
                }
            }
        });
}
