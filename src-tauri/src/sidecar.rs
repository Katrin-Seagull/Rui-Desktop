// sidecar.rs — P3.5: управление харнессом rui-harness как sidecar'ом (панель «Руки»).
//
// Решение (задокументировано в отчёте): one-shot CLI-процесс на каждый запрос UI
// (node cli.js --config <cfg> status|reindex|memory-list), а не REPL с newline-протоколом.
// Причины:
//   1) stdout REPL — человеческий (баннер, промпты, gate-вопросы); строгий JSON-протокол
//      потребовал бы менять контракт REPL харнесса;
//   2) one-shot-процесс изолирован: зависание/краш не роняет панель, после выхода
//      приложения не остаются сироты MCP-серверов;
//   3) status — read-only (без сессий/хаба/LLM-вызовов/записей в аудит).
// Цена: MCP-серверы не держатся «тёплыми» между запросами (каждый status платит коннект
// ~1–3 с) — для локальной панели приемлемо.
//
// Живучесть sidecar'а: state = running (последняя команда завершилась успешно),
// stopped (не запускался / остановлен пользователем), error (3 подряд упавших вызова).
// Внутри одного вызова — до MAX_ATTEMPTS попыток при транзитных сбоях (spawn/timeout);
// ненулевой exit-код харнесса — честный ответ (битый конфиг и т.п.), не краш, и не
// ретраится.
//
// Пути с пробелами (RUI_HARNESS_DIR, путь к node, путь к конфигу) передаются в Command
// массивом аргументов, без shell — Windows обрабатывает корректно.
// Секреты в журнале sidecar'а маскируются (mask_log_line).
//
// Модуль не зависит от Tauri-runtime: вся логика — чистые функции + SidecarManager,
// юнит-тесты идут через cargo test без поднятия приложения.

use chrono::Utc;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

/// Максимум попыток при транзитных сбоях (spawn/timeout) в рамках одного вызова.
pub const MAX_ATTEMPTS: u32 = 3;
/// Столько подряд упавших вызовов → state=error (честный статус в UI).
pub const MAX_CONSECUTIVE_FAILURES: u32 = 3;
/// Таймаут по умолчанию (status/memory-list быстрые; reindex — с запасом).
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(90);
/// Таймаут reindex: сам CLI даёт тулзе 300 с, sidecar ждёт чуть дольше.
pub const REINDEX_TIMEOUT: Duration = Duration::from_secs(330);

/// Конфиг-файл приложения data_dir/harness.json (создаёт пользователь вручную).
#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct HarnessFileConfig {
    #[serde(default)]
    pub harness_dir: Option<String>,
    #[serde(default)]
    pub node_bin: Option<String>,
    #[serde(default)]
    pub config_path: Option<String>,
}

/// Разрешённая конфигурация sidecar'а.
#[derive(Debug, Clone)]
pub struct SidecarConfig {
    pub harness_dir: PathBuf,
    pub node_bin: String,
    pub config_path: PathBuf,
    pub log_file: PathBuf,
}

/// Внутреннее состояние (сериализуется в UI через SidecarStatus).
#[derive(Debug, Clone, Serialize)]
pub struct SidecarState {
    /// stopped | running | error
    pub state: String,
    pub pid: Option<u32>,
    pub last_command: Option<String>,
    pub last_exit: Option<i32>,
    pub last_error: Option<String>,
    pub consecutive_failures: u32,
    pub updated_at: String,
}

/// Публичный статус для UI (панель «Руки»).
#[derive(Debug, Clone, Serialize)]
pub struct SidecarStatus {
    pub state: String,
    pub pid: Option<u32>,
    pub last_command: Option<String>,
    pub last_exit: Option<i32>,
    pub last_error: Option<String>,
    pub consecutive_failures: u32,
    pub harness_dir: Option<String>,
    pub node_bin: Option<String>,
    pub config_path: Option<String>,
    pub log_file: Option<String>,
    pub busy: bool,
    pub updated_at: String,
}

/// Результат one-shot-команды.
#[derive(Debug, Clone, Serialize)]
pub struct CommandOutput {
    pub ok: bool,
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub error: Option<String>,
    pub duration_ms: u64,
    pub attempts: u32,
}

/// Лексическая нормализация пути без обращения к ФС (canonicalize не работает
/// для несуществующих путей): сворачивает "." и "..".
fn normalize_dir(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::Prefix(pref) => out.push(pref.as_os_str()),
            Component::RootDir => out.push(std::path::MAIN_SEPARATOR.to_string()),
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Разрешение каталога харнесса.
///
/// Порядок: явный путь (env RUI_HARNESS_DIR или harness.json) → <exe_dir>/../harness
/// → <exe_dir>/harness. Относительный явный путь разрешается от exe_dir.
/// Возвращает suitable-кандидат — тот, где есть src/cli.js; иначе None.
pub fn resolve_harness_dir(explicit: Option<&str>, exe_dir: &Path) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(e) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        let p = Path::new(e);
        candidates.push(if p.is_absolute() { p.to_path_buf() } else { exe_dir.join(p) });
    }
    candidates.push(exe_dir.join("..").join("harness"));
    candidates.push(exe_dir.join("harness"));
    for c in candidates {
        let normalized = normalize_dir(&c);
        if normalized.join("src").join("cli.js").is_file() {
            return Some(normalized);
        }
    }
    None
}

/// Разрешение node-бина: явный путь (harness.json) → env RUI_NODE → "node" (PATH).
pub fn resolve_node_bin(explicit: Option<&str>) -> String {
    if let Some(e) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return e.to_string();
    }
    if let Ok(e) = std::env::var("RUI_NODE") {
        let t = e.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    "node".to_string()
}

fn mask_patterns() -> &'static Vec<(Regex, &'static str)> {
    static PATTERNS: OnceLock<Vec<(Regex, &'static str)>> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        vec![
            (Regex::new(r"sk-[A-Za-z0-9_\-]{8,}").unwrap(), "sk-***"),
            (Regex::new(r"(?i)bearer\s+[A-Za-z0-9._\-]{8,}").unwrap(), "Bearer ***"),
            (Regex::new(r"ghp_[A-Za-z0-9]{20,}").unwrap(), "ghp_***"),
            (Regex::new(r"github_pat_[A-Za-z0-9_]{20,}").unwrap(), "github_pat_***"),
            (Regex::new(r"xox[bpars]-[A-Za-z0-9\-]{10,}").unwrap(), "xox***"),
            (
                Regex::new(r#"(?i)(api[_-]?key|token|secret|password)(["':=\s]+)[^\s"',;}{)]{6,}"#).unwrap(),
                "$1$2***",
            ),
        ]
    })
}

/// Маскировка секретов в строке журнала sidecar'а (защита в глубину: харнесс маскирует
/// свой аудит сам, но stderr/пути/конфиг-ошибки могут содержать чувствительное).
pub fn mask_log_line(line: &str) -> String {
    let mut out = line.to_string();
    for (re, repl) in mask_patterns() {
        out = re.replace_all(&out, *repl).into_owned();
    }
    // Длинные hex-строки (32+): оставляем первые/последние 4 символа.
    static HEX_RE: OnceLock<Regex> = OnceLock::new();
    let hex = HEX_RE.get_or_init(|| Regex::new(r"\b[A-Fa-f0-9]{32,}\b").unwrap());
    hex.replace_all(&out, |caps: &regex::Captures| {
        let m = caps.get(0).map(|m| m.as_str()).unwrap_or("");
        if m.len() <= 8 {
            return "***".to_string();
        }
        format!("{}***{}", &m[..4], &m[m.len() - 4..])
    })
    .into_owned()
}

fn now_str() -> String {
    Utc::now().format("%Y-%m-%d %H:%M:%S UTC").to_string()
}

/// Менеджер sidecar'а. Потокобезопасен: one-shot-команды сериализуются busy-флагом.
pub struct SidecarManager {
    data_dir: PathBuf,
    cfg: Mutex<Option<SidecarConfig>>,
    state: Mutex<SidecarState>,
    busy: AtomicBool,
    stop_flag: Arc<AtomicBool>,
}

impl SidecarManager {
    pub fn new(data_dir: PathBuf) -> Arc<Self> {
        let _ = fs::create_dir_all(&data_dir);
        Arc::new(Self {
            data_dir,
            cfg: Mutex::new(None),
            state: Mutex::new(SidecarState {
                state: "stopped".to_string(),
                pid: None,
                last_command: None,
                last_exit: None,
                last_error: None,
                consecutive_failures: 0,
                updated_at: now_str(),
            }),
            busy: AtomicBool::new(false),
            stop_flag: Arc::new(AtomicBool::new(false)),
        })
    }

    /// Тестовый/встраиваемый конструктор: конфиг задан явно (без env и harness.json).
    pub fn with_config(data_dir: PathBuf, cfg: SidecarConfig) -> Arc<Self> {
        let _ = fs::create_dir_all(&data_dir);
        let m = Self::new(data_dir);
        *m.cfg.lock().unwrap_or_else(|e| e.into_inner()) = Some(cfg);
        m
    }

    fn lock_cfg(&self) -> std::sync::MutexGuard<'_, Option<SidecarConfig>> {
        self.cfg.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn lock_state(&self) -> std::sync::MutexGuard<'_, SidecarState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Ложить строку в журнал sidecar'а (с маскировкой; ротация при >2 МБ).
    fn append_log(&self, text: &str) {
        let log_file = self.lock_cfg().as_ref().map(|c| c.log_file.clone());
        let log_file = match log_file {
            Some(f) => f,
            None => self.data_dir.join("sidecar.log"),
        };
        let masked = mask_log_line(text);
        if let Ok(meta) = fs::metadata(&log_file) {
            if meta.len() > 2 * 1024 * 1024 {
                let _ = fs::rename(&log_file, log_file.with_extension("log.1"));
            }
        }
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&log_file) {
            let _ = f.write_all(format!("[{}] {}\n", now_str(), masked).as_bytes());
        }
    }

    /// Ленивое разрешение конфигурации: harness.json → env → дефолты.
    fn ensure_config(&self) -> Result<(), String> {
        if self.lock_cfg().is_some() {
            return Ok(());
        }
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|d| d.to_path_buf()))
            .unwrap_or_else(|| PathBuf::from("."));
        let file_cfg: HarnessFileConfig = fs::read_to_string(self.data_dir.join("harness.json"))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        let env_dir = std::env::var("RUI_HARNESS_DIR").ok();
        // Priorитет: harness.json (конфиг приложения) → env RUI_HARNESS_DIR → дефолты.
        let explicit = file_cfg.harness_dir.as_deref().or(env_dir.as_deref());
        let harness_dir = resolve_harness_dir(explicit, &exe_dir).ok_or_else(|| {
            format!(
                "каталог харнесса не найден: укажите harnessDir в {} или задайте RUI_HARNESS_DIR",
                self.data_dir.join("harness.json").display()
            )
        })?;
        let node_bin = resolve_node_bin(file_cfg.node_bin.as_deref());
        let config_path = file_cfg
            .config_path
            .as_deref()
            .map(PathBuf::from)
            .unwrap_or_else(|| harness_dir.join("config.json"));
        let log_file = self.data_dir.join("sidecar.log");
        let cfg = SidecarConfig { harness_dir, node_bin, config_path, log_file };
        self.append_log(&format!(
            "[resolve] harness_dir={} node_bin={} config_path={} log={}",
            cfg.harness_dir.display(),
            cfg.node_bin,
            cfg.config_path.display(),
            cfg.log_file.display(),
        ));
        *self.lock_cfg() = Some(cfg);
        Ok(())
    }

    fn set_state(&self, state: &str, pid: Option<u32>, command: Option<&str>, exit: Option<i32>, error: Option<&str>) {
        let mut st = self.lock_state();
        st.state = state.to_string();
        if pid.is_some() {
            st.pid = pid;
        }
        if let Some(c) = command {
            st.last_command = Some(c.to_string());
        }
        if exit.is_some() {
            st.last_exit = exit;
        }
        st.last_error = error.map(|e| e.to_string());
        st.updated_at = now_str();
    }

    fn bump_failures(&self) {
        let mut st = self.lock_state();
        st.consecutive_failures += 1;
        st.updated_at = now_str();
        if st.consecutive_failures >= MAX_CONSECUTIVE_FAILURES {
            st.state = "error".to_string();
        }
    }

    fn spawn_child(&self, cfg: &SidecarConfig, cmd: &str, args: &[String]) -> std::io::Result<Child> {
        let cli = cfg.harness_dir.join("src").join("cli.js");
        let mut c = Command::new(&cfg.node_bin);
        c.arg(&cli);
        c.arg("--config");
        c.arg(&cfg.config_path);
        c.arg(cmd);
        for a in args {
            c.arg(a);
        }
        c.current_dir(&cfg.harness_dir);
        c.stdin(Stdio::null());
        c.stdout(Stdio::piped());
        c.stderr(Stdio::piped());
        // GUI-приложение: не показывать консольное окно дочернего процесса (Windows).
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        c.spawn()
    }

    /// Ждать завершения ребёнка с таймаутом и флагом остановки пользователя.
    /// Возвращает (exit_code, stdout, stderr, error, stopped_by_user).
    fn wait_child(&self, child: &mut Child, timeout: Duration) -> (Option<i32>, String, String, Option<String>, bool) {
        let (tx_out, rx_out) = mpsc::channel();
        let (tx_err, rx_err) = mpsc::channel();
        if let Some(mut so) = child.stdout.take() {
            let tx = tx_out.clone();
            thread::spawn(move || {
                let mut buf = String::new();
                let _ = so.take(8 * 1024 * 1024).read_to_string(&mut buf);
                let _ = tx.send(buf);
            });
        } else {
            let _ = tx_out.send(String::new());
        }
        if let Some(mut se) = child.stderr.take() {
            let tx = tx_err.clone();
            thread::spawn(move || {
                let mut buf = String::new();
                let _ = se.take(2 * 1024 * 1024).read_to_string(&mut buf);
                let _ = tx.send(buf);
            });
        } else {
            let _ = tx_err.send(String::new());
        }
        let t0 = Instant::now();
        loop {
            if self.stop_flag.load(Ordering::SeqCst) {
                let _ = child.kill();
                let _ = child.wait();
                let so = rx_out.recv_timeout(Duration::from_secs(3)).unwrap_or_default();
                let se = rx_err.recv_timeout(Duration::from_secs(3)).unwrap_or_default();
                return (None, so, se, Some("процесс остановлен пользователем".to_string()), true);
            }
            match child.try_wait() {
                Ok(Some(status)) => {
                    let so = rx_out.recv_timeout(Duration::from_secs(5)).unwrap_or_default();
                    let se = rx_err.recv_timeout(Duration::from_secs(5)).unwrap_or_default();
                    return (status.code(), so, se, None, false);
                }
                Ok(None) => {
                    if t0.elapsed() > timeout {
                        let _ = child.kill();
                        let _ = child.wait();
                        let so = rx_out.recv_timeout(Duration::from_secs(3)).unwrap_or_default();
                        let se = rx_err.recv_timeout(Duration::from_secs(3)).unwrap_or_default();
                        return (
                            None,
                            so,
                            se,
                            Some(format!("таймаут {} с — процесс убит", timeout.as_secs())),
                            false,
                        );
                    }
                    thread::sleep(Duration::from_millis(100));
                }
                Err(e) => {
                    return (None, String::new(), String::new(), Some(format!("ошибка ожидания процесса: {}", e)), false);
                }
            }
        }
    }

    /// Один one-shot-командный цикл (с ретраями при транзитных сбоях).
    fn run_command_inner(&self, cmd: &str, args: &[String], timeout: Duration) -> CommandOutput {
        let cfg = match self.lock_cfg().clone() {
            Some(c) => c,
            None => {
                return CommandOutput {
                    ok: false,
                    exit_code: None,
                    stdout: String::new(),
                    stderr: String::new(),
                    error: Some("конфигурация sidecar не разрешена".to_string()),
                    duration_ms: 0,
                    attempts: 0,
                };
            }
        };
        let t0 = Instant::now();
        let mut last_error: Option<String> = None;
        for attempt in 1..=MAX_ATTEMPTS {
            self.stop_flag.store(false, Ordering::SeqCst);
            let mut child = match self.spawn_child(&cfg, cmd, args) {
                Ok(c) => c,
                Err(e) => {
                    last_error = Some(format!("не удалось запустить {} ({}): {}", cfg.node_bin, cmd, e));
                    self.append_log(&format!("[{}] попытка {}/{} spawn error: {}", cmd, attempt, MAX_ATTEMPTS, e));
                    self.bump_failures();
                    continue;
                }
            };
            let pid = child.id();
            self.set_state("running", Some(pid), Some(cmd), None, None);
            let (code, stdout, stderr, err, stopped) = self.wait_child(&mut child, timeout);
            self.append_log(&format!(
                "[{}] попытка {}/{} pid={} exit={:?} stdout={}B stderr={}B{}{}",
                cmd,
                attempt,
                MAX_ATTEMPTS,
                pid,
                code,
                stdout.len(),
                stderr.len(),
                err.as_ref().map(|e| format!(" error={}", e)).unwrap_or_default(),
                if stopped { " (остановлен пользователем)" } else { "" },
            ));
            if stopped {
                self.set_state("stopped", None, Some(cmd), None, Some("остановлено пользователем"));
                return CommandOutput {
                    ok: false,
                    exit_code: None,
                    stdout,
                    stderr,
                    error: Some("остановлено пользователем".to_string()),
                    duration_ms: t0.elapsed().as_millis() as u64,
                    attempts: attempt,
                };
            }
            if let Some(e) = err {
                // Транзитный сбой (таймаут) — ретрай.
                last_error = Some(e);
                self.bump_failures();
                continue;
            }
            // Процесс завершился: честный результат. Ненулевой exit — ответ харнесса
            // (битый конфиг и т.п.), не краш sidecar'а: не ретраим, не считаем в
            // consecutive_failures.
            let ok = code == Some(0);
            if ok {
                let mut st = self.lock_state();
                st.state = "running".to_string();
                st.consecutive_failures = 0;
                st.last_exit = code;
                st.last_error = None;
                st.updated_at = now_str();
            } else {
                let mut st = self.lock_state();
                st.last_exit = code;
                st.last_error = Some(format!(
                    "харнесс вернул exit={:?}: {}",
                    code,
                    stderr.chars().take(300).collect::<String>()
                ));
                st.updated_at = now_str();
            }
            return CommandOutput {
                ok,
                exit_code: code,
                stdout,
                stderr,
                error: None,
                duration_ms: t0.elapsed().as_millis() as u64,
                attempts: attempt,
            };
        }
        let msg = last_error.unwrap_or_else(|| "sidecar: все попытки исчерпаны".to_string());
        self.set_state("error", None, Some(cmd), None, Some(&msg));
        CommandOutput {
            ok: false,
            exit_code: None,
            stdout: String::new(),
            stderr: String::new(),
            error: Some(msg),
            duration_ms: t0.elapsed().as_millis() as u64,
            attempts: MAX_ATTEMPTS,
        }
    }

    /// Публичный запуск one-shot-команды (сериализован busy-флагом).
    pub fn run_command(&self, cmd: &str, args: &[String], timeout: Duration) -> CommandOutput {
        if let Err(e) = self.ensure_config() {
            self.set_state("error", None, Some(cmd), None, Some(&e));
            return CommandOutput {
                ok: false,
                exit_code: None,
                stdout: String::new(),
                stderr: String::new(),
                error: Some(e),
                duration_ms: 0,
                attempts: 0,
            };
        }
        if self.busy.swap(true, Ordering::SeqCst) {
            return CommandOutput {
                ok: false,
                exit_code: None,
                stdout: String::new(),
                stderr: String::new(),
                error: Some("sidecar занят: другая команда уже выполняется".to_string()),
                duration_ms: 0,
                attempts: 0,
            };
        }
        let result = self.run_command_inner(cmd, args, timeout);
        self.busy.store(false, Ordering::SeqCst);
        result
    }

    /// Запуск sidecar'а: проверка живости через `status`-хелсчек (one-shot процесс).
    /// Никогда не паникует и не возвращает Err — честный статус (включая error) в UI.
    pub fn start(&self) -> SidecarStatus {
        if let Err(e) = self.ensure_config() {
            self.set_state("error", None, Some("start"), None, Some(&e));
            return self.status();
        }
        // Хелсчек — та же команда `status`, что и для панели: если харнесс отвечает
        // валидным JSON (exit 0), sidecar считается живым (state=running).
        let _ = self.run_command("status", &[], DEFAULT_TIMEOUT);
        self.status()
    }

    /// Останов: прервать текущую команду (если есть), state=stopped.
    pub fn stop(&self) -> SidecarStatus {
        self.stop_flag.store(true, Ordering::SeqCst);
        self.set_state("stopped", None, None, None, Some("остановлено пользователем"));
        self.status()
    }

    /// Текущий статус (для UI).
    pub fn status(&self) -> SidecarStatus {
        let st = self.lock_state().clone();
        let cfg = self.lock_cfg().clone();
        SidecarStatus {
            state: st.state,
            pid: st.pid,
            last_command: st.last_command,
            last_exit: st.last_exit,
            last_error: st.last_error,
            consecutive_failures: st.consecutive_failures,
            harness_dir: cfg.as_ref().map(|c| c.harness_dir.display().to_string()),
            node_bin: cfg.as_ref().map(|c| c.node_bin.clone()),
            config_path: cfg.as_ref().map(|c| c.config_path.display().to_string()),
            log_file: cfg.as_ref().map(|c| c.log_file.display().to_string()),
            busy: self.busy.load(Ordering::SeqCst),
            updated_at: st.updated_at,
        }
    }

    /// `status` харнесса: JSON из stdout CLI (Ok) или честная ошибка (Err).
    pub fn harness_status(&self) -> Result<Value, String> {
        let out = self.run_command("status", &[], DEFAULT_TIMEOUT);
        self.json_or_error(out)
    }

    /// `reindex [root]` харнесса.
    pub fn reindex(&self, root: Option<&str>) -> Result<Value, String> {
        let args: Vec<String> = root.map(|r| vec![r.to_string()]).unwrap_or_default();
        let out = self.run_command("reindex", &args, REINDEX_TIMEOUT);
        self.json_or_error(out)
    }

    /// `memory-list [limit]` харнесса.
    pub fn memory_list(&self, limit: Option<u32>) -> Result<Value, String> {
        let args: Vec<String> = limit.map(|l| vec![l.to_string()]).unwrap_or_default();
        let out = self.run_command("memory-list", &args, DEFAULT_TIMEOUT);
        self.json_or_error(out)
    }

    /// Разобрать stdout как JSON; если харнесс не ответил — честная ошибка.
    fn json_or_error(&self, out: CommandOutput) -> Result<Value, String> {
        if out.ok {
            match serde_json::from_str::<Value>(out.stdout.trim()) {
                Ok(v) => Ok(v),
                Err(e) => Err(format!("stdout харнесса — не JSON: {}; stdout: {}", e, out.stdout.chars().take(200).collect::<String>())),
            }
        } else if let Some(e) = out.error {
            Err(e)
        } else {
            Err(format!(
                "харнесс вернул exit={:?}: {}",
                out.exit_code,
                out.stderr.chars().take(400).collect::<String>()
            ))
        }
    }
}

// ===== P4.5: демон харнесса (контракт RUI_DAEMON_READY) =====
//
// Отличие от SidecarManager (one-shot CLI): демон — долгоживущий процесс
// (<node> daemon.js --port 0 --token <32-byte-hex> --workspace <dir>), который
// после бинда на 127.0.0.1 печатает в stdout ОДНУ строку:
//   RUI_DAEMON_READY {"port":<port>,"pid":<pid>}
// и дальше живёт, пока живо приложение. Токен нужен фронтенду для запросов к
// демону; URL — http://127.0.0.1:<port>.
//
// Гарантии:
//   1) токен — 32 случайных байта в hex (rand; крийт уже в графе через tauri,
//      locked 0.10.5 — добавлена та же мажорная версия, без нового крийта);
//   2) ожидание READY — с таймаутом DAEMON_READY_TIMEOUT (15 с): по истечении
//      процесс убивается, сирот не остаётся;
//   3) stdout/stderr демона после READY дренируются отдельными потоками
//      в daemon.log (с mask_log_line) — pipe не переполняется и не блокирует
//      демон;
//   4) завершение: shutdown() (kill по handle + wait) вызывается из lib.rs при
//      RunEvent::Exit/ExitRequested, при выходе из трея и в Drop — идемпотентно.
//
// Путь к workspace (корень, где лежит harness/src/daemon.js): env RUI_WORKSPACE
// → подъём от exe_dir (dev-сборка: target/debug → … → default-workspace) →
// фолбэк-абсолютный путь из контракта. Путь к node: harness.json nodeBin →
// env RUI_NODE → "node" (та же логика, что у sidecar'а).

/// Префикс строки готовности демона (контракт).
pub const DAEMON_READY_PREFIX: &str = "RUI_DAEMON_READY";
/// Таймаут ожидания строки READY: по истечении процесс убивается.
pub const DAEMON_READY_TIMEOUT: Duration = Duration::from_secs(15);
/// Фолбэк-корень workspace, если не найден обходом от exe_dir (путь из контракта P4.5).
pub const DAEMON_WORKSPACE_FALLBACK: &str =
    r"C:\Users\User\Documents\deepseek-harness\default-workspace";

/// Соединение демона для фронтенда: порт, токен, pid.
#[derive(Debug, Clone, Serialize)]
pub struct DaemonInfo {
    pub port: u16,
    pub token: String,
    pub pid: u32,
}

/// Разбор строки готовности: `RUI_DAEMON_READY {"port":<port>,"pid":<pid>}`.
/// None — строка не подходит (префикса нет / не JSON / нет полей).
pub fn parse_ready_line(line: &str) -> Option<(u16, u32)> {
    let rest = line.trim().strip_prefix(DAEMON_READY_PREFIX)?;
    let v: Value = serde_json::from_str(rest.trim()).ok()?;
    let port = v.get("port")?.as_u64()? as u16;
    let pid = v.get("pid")?.as_u64()? as u32;
    Some((port, pid))
}

/// Случайный 32-байтный hex-токен (64 символа). rand уже в графе зависимостей
/// (через tauri, locked 0.10.5) — используем ту же мажорную версию.
pub fn generate_token() -> String {
    use rand::Rng;
    let mut buf = [0u8; 32];
    rand::rng().fill_bytes(&mut buf);
    buf.iter().map(|b| format!("{:02x}", b)).collect()
}

/// Разрешение корня workspace (каталога, где лежит harness/src/daemon.js).
///
/// Порядок: явный путь (env RUI_WORKSPACE) → подъём от exe_dir (до 8 уровней:
/// dev-сборка target/debug → target → src-tauri → Rui-Desktop → repos →
/// default-workspace) → фолбэк (если задан). Возвращает None, если daemon.js
/// не найден нигде — вызывающий даёт честную ошибку.
pub fn resolve_workspace(
    explicit: Option<&str>,
    exe_dir: &Path,
    fallback: Option<&Path>,
) -> Option<PathBuf> {
    let has_daemon = |d: &Path| d.join("harness").join("src").join("daemon.js").is_file();
    if let Some(e) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        let p = Path::new(e);
        let joined = exe_dir.join(p);
        let abs = normalize_dir(if p.is_absolute() { p } else { joined.as_path() });
        if has_daemon(&abs) {
            return Some(abs);
        }
    }
    let mut cur = Some(exe_dir.to_path_buf());
    for _ in 0..8 {
        let d = cur?;
        if has_daemon(&d) {
            return Some(d);
        }
        cur = d.parent().map(|p| p.to_path_buf());
    }
    fallback.filter(|f| has_daemon(f)).map(|f| normalize_dir(f))
}

/// Дописать маскированную строку в журнал (ротация при >2 МБ). Общая для
/// DaemonManager и его drain-потоков.
fn append_masked_line(log_file: &Path, text: &str) {
    let masked = mask_log_line(text);
    if let Ok(meta) = fs::metadata(log_file) {
        if meta.len() > 2 * 1024 * 1024 {
            let _ = fs::rename(log_file, log_file.with_extension("log.1"));
        }
    }
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(log_file) {
        let _ = f.write_all(format!("[{}] {}\n", now_str(), masked).as_bytes());
    }
}

/// Менеджер демона. Managed-state в Tauri (Arc<DaemonManager>); потокобезопасен.
pub struct DaemonManager {
    node_bin: String,
    /// BUNDLE (Этап 4): resource-каталог установленного приложения (в dev — None).
    /// Внутри лежат встроенные harness/ и node.exe; см. start_inner.
    resource_dir: Option<PathBuf>,
    /// Этап 5: каталог данных приложения (Tauri app_data_dir). Передаётся демону
    /// как --data-dir: все ИЗМЕНЯЕМЫЕ артефакты (config.json, secrets.json,
    /// sessions/, audit/, очереди телеметрии, SQLite-каталоги project-index/
    /// project-memory) живут здесь; код харнесса (src/, scripts/) — read-only.
    /// Каталог создаётся в new() (уже существует к моменту start_inner).
    data_dir: PathBuf,
    log_file: PathBuf,
    token: String,
    info: Mutex<Option<DaemonInfo>>,
    child: Mutex<Option<Child>>,
    last_error: Mutex<Option<String>>,
    starting: AtomicBool,
    /// bootfix: хендл приложения для эмита события daemon://ready при READY
    /// (attach_app вызывается из setup в lib.rs). None — события нет, только polling.
    app_handle: Mutex<Option<tauri::AppHandle>>,
}

impl DaemonManager {
    pub fn new(data_dir: PathBuf, resource_dir: Option<PathBuf>) -> Arc<Self> {
        let _ = fs::create_dir_all(&data_dir);
        // Токен генерируется один раз на запуск приложения (живёт в памяти).
        // node_bin — фолбэк: harness.json nodeBin → RUI_NODE → "node"; приоритет у
        // встроенного node.exe из resource_dir (см. start_inner).
        let file_cfg: HarnessFileConfig = fs::read_to_string(data_dir.join("harness.json"))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        // log_file вычисляем ДО литерала: поле data_dir перемещает PathBuf в структуру.
        let log_file = data_dir.join("daemon.log");
        Arc::new(Self {
            node_bin: resolve_node_bin(file_cfg.node_bin.as_deref()),
            resource_dir,
            data_dir,
            log_file,
            token: generate_token(),
            info: Mutex::new(None),
            child: Mutex::new(None),
            last_error: Mutex::new(None),
            starting: AtomicBool::new(false),
            app_handle: Mutex::new(None),
        })
    }

    fn lock_info(&self) -> std::sync::MutexGuard<'_, Option<DaemonInfo>> {
        self.info.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn set_error(&self, e: &str) {
        *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) = Some(e.to_string());
        append_masked_line(&self.log_file, &format!("[daemon] error: {}", e));
    }

    /// Текущее соединение демона (None — ещё не поднялся / остановлен).
    pub fn info(&self) -> Option<DaemonInfo> {
        self.lock_info().clone()
    }

    /// Последняя ошибка запуска (для честного текста в UI).
    pub fn last_error(&self) -> Option<String> {
        self.last_error.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// bootfix: прикрепить хендл приложения (emit daemon://ready при READY).
    pub fn attach_app(&self, app: tauri::AppHandle) {
        *self.app_handle.lock().unwrap_or_else(|e| e.into_inner()) = Some(app);
    }

    /// bootfix: статус для UI — {ready, starting, error, url, token, pid}.
    /// Отличает «ещё запускается» (starting=true) от «реально упал» (error есть,
    /// starting=false) от «ещё не поднимали» (оба false, error нет).
    pub fn status_json(&self) -> serde_json::Value {
        let info = self.info();
        let error = self.last_error();
        let starting = info.is_none() && self.starting.load(Ordering::SeqCst);
        serde_json::json!({
            "ready": info.is_some(),
            "starting": starting,
            "error": error,
            "url": info.as_ref().map(|i| format!("http://127.0.0.1:{}", i.port)),
            "token": info.as_ref().map(|i| i.token.clone()),
            "pid": info.as_ref().map(|i| i.pid),
        })
    }

    /// Блокирующий запуск демона: spawn → ожидание RUI_DAEMON_READY (≤15 с) →
    /// сохранение {port, token, pid} и запуск drain-потоков stdout/stderr.
    /// Вызывается из lib.rs через spawn_blocking (не блокирует окно).
    /// Ошибки честные и уже записаны в daemon.log.
    pub fn start(&self) -> Result<DaemonInfo, String> {
        if self.starting.swap(true, Ordering::SeqCst) {
            return Err("демон уже поднимается — повторите позже".to_string());
        }
        let result = self.start_inner();
        self.starting.store(false, Ordering::SeqCst);
        result
    }

    fn start_inner(&self) -> Result<DaemonInfo, String> {
        // Идемпотентность: если демон уже поднят — возвращаем текущее состояние.
        if let Some(i) = self.info() {
            return Ok(i);
        }
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|d| d.to_path_buf()))
            .unwrap_or_else(|| PathBuf::from("."));
        // BUNDLE (Этап 4): приоритет — встроенный harness внутри resource_dir (CI кладёт
        // туда harness/ и node.exe); фолбэк — dev-путь (RUI_WORKSPACE / подъём от exe_dir).
        let mut bundled: Option<PathBuf> = None;
        if let Some(rd) = &self.resource_dir {
            for rel in ["resources/harness", "harness", "resources/harness/harness"] {
                let cand = rd.join(rel);
                if cand.join("src").join("daemon.js").exists() {
                    bundled = Some(cand);
                    break;
                }
            }
        }
        let ws = match resolve_workspace(
            std::env::var("RUI_WORKSPACE").ok().as_deref(),
            &exe_dir,
            Some(Path::new(DAEMON_WORKSPACE_FALLBACK)),
        ) {
            Some(w) => w,
            None => match &bundled {
                // Чистый ПК: dev-харнеса нет — workspace = встроенный harness, пока
                // пользователь не выберет папку проекта в UI (pick_folder → /api/workspace).
                Some(b) => b.clone(),
                None => {
                    return Err(
                        "daemon.js не найден: нет harness/src/daemon.js (проверены RUI_WORKSPACE, exe_dir и выше, фолбэк-путь, resource_dir)"
                            .to_string(),
                    );
                }
            },
        };
        let daemon_js = bundled
            .as_ref()
            .map(|b| b.join("src").join("daemon.js"))
            .unwrap_or_else(|| ws.join("harness").join("src").join("daemon.js"));
        // Встроенный node.exe приоритетнее harness.json/RUI_NODE/PATH.
        let node_bin: PathBuf = bundled
            .as_ref()
            .and_then(|b| {
                let n = b.join("node.exe");
                if n.exists() {
                    Some(n)
                } else {
                    None
                }
            })
            .unwrap_or_else(|| PathBuf::from(&self.node_bin));

        let mut c = Command::new(&node_bin);
        c.arg(&daemon_js);
        c.arg("--port");
        c.arg("0");
        c.arg("--token");
        c.arg(&self.token);
        c.arg("--workspace");
        c.arg(&ws);
        // Этап 5: data-dir приложения — все изменяемые артефакты демона сюда.
        // В dev-сборке resource_dir=None — демон сам решит фолбэк конфига,
        // но артефакты по-прежнему пишутся в data_dir (не в read-only код).
        c.arg("--data-dir");
        c.arg(&self.data_dir);
        c.current_dir(&ws);
        c.stdin(Stdio::null());
        c.stdout(Stdio::piped());
        c.stderr(Stdio::piped());
        // GUI-приложение: не показывать консольное окно дочернего процесса (Windows).
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = c.spawn().map_err(|e| {
            format!(
                "не удалось запустить демон ({} {}): {}",
                node_bin.display(),
                daemon_js.display(),
                e
            )
        })?;

        // Поток stdout: ищет строку READY (шлёт её в rx_ready), дальше дренирует
        // вывод демона в журнал (с маскировкой) — pipe не переполняется.
        let (tx_ready, rx_ready) = mpsc::channel::<(u16, u32)>();
        let log_file = self.log_file.clone();
        if let Some(stdout) = child.stdout.take() {
            let tx = tx_ready.clone();
            thread::spawn(move || {
                let mut reader = std::io::BufReader::new(stdout);
                let mut line = String::new();
                let mut ready_sent = false;
                loop {
                    line.clear();
                    match reader.read_line(&mut line) {
                        Ok(0) => break, // EOF: демон завершился.
                        Ok(_) => {
                            let trimmed = line.trim_end();
                            if !ready_sent {
                                if let Some((port, pid)) = parse_ready_line(trimmed) {
                                    ready_sent = true;
                                    let _ = tx.send((port, pid));
                                    append_masked_line(&log_file, &format!("[daemon] READY port={} pid={}", port, pid));
                                    continue;
                                }
                            }
                            append_masked_line(&log_file, trimmed);
                        }
                        Err(_) => break,
                    }
                }
            });
        }
        // Отпускаем исходный sender: поток держит свой клон. Когда поток
        // завершится (EOF/ошибка), Receiver получит Disconnected — это позволяет
        // сразу (а не через 15 с таймаута) понять, что демон умер до READY.
        drop(tx_ready);
        // Поток stderr: весь вывод — в журнал (с маскировкой).
        if let Some(stderr) = child.stderr.take() {
            let log_file = self.log_file.clone();
            thread::spawn(move || {
                let mut reader = std::io::BufReader::new(stderr);
                let mut line = String::new();
                loop {
                    line.clear();
                    match reader.read_line(&mut line) {
                        Ok(0) => break,
                        Ok(_) => append_masked_line(&log_file, &format!("[daemon stderr] {}", line.trim_end())),
                        Err(_) => break,
                    }
                }
            });
        }

        // Ожидание READY с таймаутом: по истечении (или если stdout закрылся
        // раньше) — убиваем процесс, сирот не оставляем.
        let ready = {
            let t0 = Instant::now();
            loop {
                match rx_ready.recv_timeout(Duration::from_millis(200)) {
                    Ok(pp) => break pp,
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        if t0.elapsed() > DAEMON_READY_TIMEOUT {
                            let _ = child.kill();
                            let _ = child.wait();
                            self.set_error(&format!(
                                "демон не напечатал {} за {} с — процесс убит",
                                DAEMON_READY_PREFIX,
                                DAEMON_READY_TIMEOUT.as_secs()
                            ));
                            return Err("демон не ответил за 15 с (см. daemon.log)".to_string());
                        }
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        let _ = child.kill();
                        let _ = child.wait();
                        self.set_error("stdout демона закрылся до RUI_DAEMON_READY — процесс умер при старте");
                        return Err("демон умер при старте (см. daemon.log)".to_string());
                    }
                }
            }
        };

        let info = DaemonInfo {
            port: ready.0,
            token: self.token.clone(),
            pid: ready.1,
        };
        *self.lock_info() = Some(info.clone());
        *self.child.lock().unwrap_or_else(|e| e.into_inner()) = Some(child);
        *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) = None;
        // bootfix: событие для UI — connectLocalDaemon переподключается сразу по READY,
        // не дожидаясь следующего шага polling'а.
        if let Some(app) = self.app_handle.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            use tauri::Emitter;
            let _ = app.emit(
                "daemon://ready",
                serde_json::json!({
                    "url": format!("http://127.0.0.1:{}", info.port),
                    "token": info.token,
                    "pid": info.pid,
                }),
            );
        }
        append_masked_line(
            &self.log_file,
            &format!(
                "[daemon] started pid={} port={} node={} ws={}",
                info.pid,
                info.port,
                self.node_bin,
                ws.display()
            ),
        );
        Ok(info)
    }

    /// Гарантированное завершение демона: kill по handle + wait, очистка state.
    /// Идемпотентно (повторный вызов — no-op). Вызывается при RunEvent::Exit/
    /// ExitRequested, при выходе из трея и в Drop.
    pub fn shutdown(&self) {
        let mut guard = self.child.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut c) = guard.take() {
            let pid = c.id();
            let _ = c.kill();
            let _ = c.wait();
            drop(guard);
            *self.lock_info() = None;
            append_masked_line(&self.log_file, &format!("[daemon] stopped pid={}", pid));
        }
    }
}

impl Drop for DaemonManager {
    fn drop(&mut self) {
        // Последняя линия защиты от сирот: если shutdown() не вызвали явно.
        let mut guard = self.child.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut c) = guard.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU32;

    static COUNTER: AtomicU32 = AtomicU32::new(0);
    static ENV_LOCK: Mutex<()> = Mutex::new(());

    fn tempdir(prefix: &str) -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let d = std::env::temp_dir().join(format!("rui-p35-{}-{}-{}", prefix, std::process::id(), n));
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn fake_harness(dir: &Path) -> PathBuf {
        let h = dir.join("harness");
        fs::create_dir_all(h.join("src")).unwrap();
        fs::write(h.join("src").join("cli.js"), "// fake\n").unwrap();
        h
    }

    #[test]
    fn normalize_dir_collapses_dots() {
        let p = Path::new("a").join("b").join("..").join("c");
        assert_eq!(normalize_dir(&p), Path::new("a").join("c"));
        let q = Path::new("./x/./y");
        assert_eq!(normalize_dir(q), Path::new("x").join("y"));
    }

    #[test]
    fn resolve_harness_dir_default_and_explicit() {
        let root = tempdir("resolve");
        let exe_dir = root.join("exe");
        fs::create_dir_all(&exe_dir).unwrap();
        let h = fake_harness(&root); // root/harness
        // Дефолт: exe_dir/../harness
        assert_eq!(resolve_harness_dir(None, &exe_dir), Some(h.clone()));
        // Явный абсолютный
        assert_eq!(resolve_harness_dir(Some(h.to_str().unwrap()), &exe_dir), Some(h.clone()));
        // Явный относительный от exe_dir
        assert_eq!(resolve_harness_dir(Some("harness"), &root), Some(h.clone()));
        // Нет кандидата — None (отдельный корень: ни default ../harness, ни harness/ нет)
        let root2 = tempdir("resolve-none");
        let empty = root2.join("exe");
        fs::create_dir_all(&empty).unwrap();
        assert_eq!(resolve_harness_dir(None, &empty), None);
        // Явный путь без src/cli.js — не подходит, дефолта тоже нет — None
        let not_harness = root2.join("not-harness");
        fs::create_dir_all(&not_harness).unwrap();
        assert_eq!(resolve_harness_dir(Some(not_harness.to_str().unwrap()), &empty), None);
    }

    #[test]
    fn resolve_node_bin_explicit_and_env() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        // Явный путь приоритетнее env.
        std::env::set_var("RUI_NODE", "env-node");
        assert_eq!(resolve_node_bin(Some("explicit-node")), "explicit-node");
        // env подхватывается, если явного нет.
        assert_eq!(resolve_node_bin(None), "env-node");
        // Пустой env → дефолт "node".
        std::env::set_var("RUI_NODE", "  ");
        assert_eq!(resolve_node_bin(None), "node");
        std::env::remove_var("RUI_NODE");
    }

    #[test]
    fn mask_log_line_hides_secrets() {
        let line = "key=sk-abc123456789012345 token Bearer abcdefghijklmnop ghp_abcdefghijklmnopqrstuvwxyz api_key=supersecret123 hex=0123456789abcdef0123456789abcdef end";
        let masked = mask_log_line(line);
        assert!(!masked.contains("sk-abc123456789012345"), "sk- не замаскирован: {}", masked);
        assert!(!masked.contains("abcdefghijklmnop"), "Bearer не замаскирован: {}", masked);
        assert!(!masked.contains("ghp_abcdefghijklmnopqrstuvwxyz"), "ghp_ не замаскирован: {}", masked);
        assert!(!masked.contains("supersecret123"), "api_key не замаскирован: {}", masked);
        assert!(!masked.contains("0123456789abcdef0123456789abcdef"), "hex не замаскирован: {}", masked);
        assert!(masked.contains("sk-***") && masked.contains("Bearer ***") && masked.contains("ghp_***"), "маркеры маскировки: {}", masked);
        // Чистая строка не меняется.
        let clean = "[status] pid=123 exit=Some(0) stdout=42B";
        assert_eq!(mask_log_line(clean), clean);
    }

    #[test]
    fn manager_initial_state_stopped() {
        let d = tempdir("mgr");
        let m = SidecarManager::new(d.clone());
        let st = m.status();
        assert_eq!(st.state, "stopped");
        assert!(st.pid.is_none());
        assert!(!st.busy);
    }

    #[test]
    fn manager_with_config_status_fields() {
        let d = tempdir("mgr-cfg");
        let h = fake_harness(&d);
        let cfg = SidecarConfig {
            harness_dir: h.clone(),
            node_bin: "node".to_string(),
            config_path: h.join("config.json"),
            log_file: d.join("sidecar.log"),
        };
        let m = SidecarManager::with_config(d.clone(), cfg);
        let st = m.status();
        assert_eq!(st.state, "stopped");
        assert_eq!(st.harness_dir, Some(h.display().to_string()));
        assert_eq!(st.node_bin.as_deref(), Some("node"));
    }

    #[test]
    fn manager_stop_sets_stopped() {
        let d = tempdir("mgr-stop");
        let m = SidecarManager::new(d);
        let st = m.stop();
        assert_eq!(st.state, "stopped");
    }

    /// Интеграция с реальным node: фейковый харнесс (cli.js печатает JSON).
    /// Запуск: RUI_TEST_NODE_BIN=<путь к node> cargo test. Без переменной — skip.
    #[test]
    fn manager_runs_fake_harness() {
        let Ok(node_bin) = std::env::var("RUI_TEST_NODE_BIN") else {
            eprintln!("skip: RUI_TEST_NODE_BIN не задан");
            return;
        };
        let d = tempdir("mgr-run");
        let h = d.join("harness");
        fs::create_dir_all(h.join("src")).unwrap();
        // cli.js-заглушка: печатает JSON-строку (эмулирует ответ status).
        fs::write(
            h.join("src").join("cli.js"),
            "console.log(JSON.stringify({version: '0.0.0-test', mcpServers: [], toolsTotal: 0}));\n",
        )
        .unwrap();
        fs::write(h.join("config.json"), "{}").unwrap();
        let cfg = SidecarConfig {
            harness_dir: h.clone(),
            node_bin: node_bin.clone(),
            config_path: h.join("config.json"),
            log_file: d.join("sidecar.log"),
        };
        let m = SidecarManager::with_config(d.clone(), cfg);
        let st = m.start();
        assert_eq!(st.state, "running", "после успешного хелсчека state=running; error={:?}", st.last_error);
        let v = m.harness_status().expect("harness_status должен вернуть JSON");
        assert_eq!(v.get("version").and_then(|x| x.as_str()), Some("0.0.0-test"));
        let st = m.stop();
        assert_eq!(st.state, "stopped");
        // Журнал создан и не пуст.
        assert!(d.join("sidecar.log").is_file(), "журнал sidecar'а создан");
    }

    // ----- P4.5: демон -----

    #[test]
    fn parse_ready_line_variants() {
        // Валидная строка контракта.
        assert_eq!(
            parse_ready_line(r#"RUI_DAEMON_READY {"port":49213,"pid":12345}"#),
            Some((49213, 12345))
        );
        // Пробелы/перевод строки вокруг — ок.
        assert_eq!(
            parse_ready_line("  RUI_DAEMON_READY {\"port\":1,\"pid\":2}\n"),
            Some((1, 2))
        );
        // Нет префикса / не JSON / нет полей — None.
        assert_eq!(parse_ready_line(r#"{"port":1,"pid":2}"#), None);
        assert_eq!(parse_ready_line("RUI_DAEMON_READY not-json"), None);
        assert_eq!(parse_ready_line(r#"RUI_DAEMON_READY {"port":1}"#), None);
        assert_eq!(parse_ready_line(""), None);
    }

    #[test]
    fn generate_token_64_hex_chars() {
        let t = generate_token();
        assert_eq!(t.len(), 64, "32 байта = 64 hex-символа");
        assert!(t.chars().all(|c| c.is_ascii_hexdigit()), "только hex: {}", t);
        // Два вызова — разные токены (практически гарантировано).
        assert_ne!(t, generate_token());
    }

    #[test]
    fn resolve_workspace_walk_up_and_explicit() {
        let root = tempdir("ws");
        // Дерево: root/harness/src/daemon.js, exe_dir глубоко внутри.
        let daemon_js = root.join("harness").join("src").join("daemon.js");
        fs::create_dir_all(daemon_js.parent().unwrap()).unwrap();
        fs::write(&daemon_js, "// fake daemon\n").unwrap();
        let exe_dir = root.join("repos").join("Rui-Desktop").join("src-tauri").join("target").join("debug");
        fs::create_dir_all(&exe_dir).unwrap();
        // Обход от exe_dir находит корень (daemon.js на уровне root).
        assert_eq!(resolve_workspace(None, &exe_dir, None), Some(root.clone()));
        // Явный путь приоритетнее.
        assert_eq!(
            resolve_workspace(Some(root.to_str().unwrap()), &exe_dir, None),
            Some(root.clone())
        );
        // Ничего не найдено и фолбэка нет — None.
        let empty = tempdir("ws-none");
        let empty_exe = empty.join("exe");
        fs::create_dir_all(&empty_exe).unwrap();
        assert_eq!(resolve_workspace(None, &empty_exe, None), None);
        // Фолбэк срабатывает, когда обход ничего не нашёл.
        assert_eq!(
            resolve_workspace(None, &empty_exe, Some(&root)),
            Some(root.clone())
        );
    }
}
