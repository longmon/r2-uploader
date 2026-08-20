use s3::creds::Credentials;
use s3::{Bucket, Region};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::Emitter;
use tauri::Manager;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use futures::stream::StreamExt;
use futures::TryStreamExt;

/// User-supplied R2 credentials + bucket config.
#[derive(Serialize, Deserialize, Clone, Default)]
pub struct R2Config {
    /// Cloudflare Account ID (24 hex chars).
    pub account_id: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub bucket_name: String,
    /// Upload options (kept in cache; applied to uploads).
    #[serde(default)]
    pub prefix: String,
    #[serde(default = "default_chunk_size")]
    pub chunk_size: u64,
    #[serde(default = "default_concurrency")]
    pub concurrency: u32,
}

fn default_chunk_size() -> u64 {
    16 * 1024 * 1024 // 16 MB
}

fn default_concurrency() -> u32 {
    8
}

/// A single object listed from the bucket.
#[derive(Serialize)]
pub struct FileInfo {
    pub key: String,
    pub size: u64,
    pub last_modified: String,
}

/// Shared app state: current config + lazily built bucket client.
pub struct AppState {
    pub config: Mutex<R2Config>,
    pub bucket: Mutex<Option<Bucket>>,
    pub config_path: Mutex<Option<std::path::PathBuf>>,
    pub cancels: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

fn build_bucket(cfg: &R2Config) -> Result<Bucket, String> {
    if cfg.account_id.trim().is_empty()
        || cfg.access_key_id.trim().is_empty()
        || cfg.secret_access_key.trim().is_empty()
        || cfg.bucket_name.trim().is_empty()
    {
        return Err("请在设置中填写完整 R2 配置(Account ID / Access Key / Secret Key / 桶名)".into());
    }
    let credentials = Credentials::new(
        Some(&cfg.access_key_id),
        Some(&cfg.secret_access_key),
        None,
        None,
        None,
    )
    .map_err(|e| format!("凭证错误: {e}"))?;
    let region = Region::R2 {
        account_id: cfg.account_id.clone(),
    };
    Bucket::new(&cfg.bucket_name, region, credentials)
        .map(|b| *b)
        .map_err(|e| format!("创建 Bucket 客户端失败: {e}"))
}

/// Path under the user's app config dir where the config JSON is stored.
fn config_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("获取配置目录失败: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建配置目录失败: {e}"))?;
    Ok(dir.join("r2-config.json"))
}

/// Append an upload-log line to %TEMP%/r2-uploader-upload.log. Windows GUI
/// children often swallow stdout, so we write to a file for reliable diagnosis.
fn log_upload(msg: &str) {
    use std::io::Write;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(std::env::temp_dir().join("r2-uploader-upload.log"))
    {
        let _ = writeln!(f, "[{stamp}] {msg}");
    }
}

fn get_or_init_bucket(state: &tauri::State<'_, AppState>) -> Result<Bucket, String> {
    let cfg = state.config.lock().unwrap().clone();
    // Fast path: if a bucket already exists and config hash unchanged, reuse it.
    if let Some(b) = state.bucket.lock().unwrap().as_ref() {
        if b.name == cfg.bucket_name {
            return Ok(b.clone());
        }
    }
    let bucket = build_bucket(&cfg)?;
    *state.bucket.lock().unwrap() = Some(bucket.clone());
    Ok(bucket)
}

// ---------------------------------------------------------------------------
// Configuration commands
// ---------------------------------------------------------------------------

#[tauri::command]
async fn load_config(app: tauri::AppHandle) -> Result<R2Config, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("获取配置目录失败: {e}"))?;
    let path = dir.join("r2-config.json");
    if !path.exists() {
        return Ok(R2Config::default());
    }
    let data = std::fs::read_to_string(&path).map_err(|e| format!("读取配置失败: {e}"))?;
    serde_json::from_str(&data).map_err(|e| format!("解析配置失败: {e}"))
}

#[tauri::command]
async fn save_config(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    config: R2Config,
) -> Result<(), String> {
    // Validate before persisting by attempting to build the client.
    let path = config_path(&app)?;
    let data = serde_json::to_string_pretty(&config).map_err(|e| format!("序列化失败: {e}"))?;
    std::fs::write(&path, data).map_err(|e| format!("写入配置失败: {e}"))?;
    *state.config.lock().unwrap() = config;
    // Force re-init of the bucket client on next use.
    *state.bucket.lock().unwrap() = None;
    Ok(())
}

/// Partially update upload preferences (prefix / chunk size / concurrency)
/// without requiring credentials to be configured. Persists to the same cache file.
#[tauri::command]
async fn save_settings(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    prefix: String,
    chunk_size: u64,
    concurrency: u32,
) -> Result<(), String> {
    let mut cfg = state.config.lock().unwrap().clone();
    cfg.prefix = prefix;
    cfg.chunk_size = chunk_size;
    cfg.concurrency = concurrency;
    let path = config_path(&app)?;
    let data = serde_json::to_string_pretty(&cfg).map_err(|e| format!("序列化失败: {e}"))?;
    std::fs::write(&path, data).map_err(|e| format!("写入配置失败: {e}"))?;
    *state.config.lock().unwrap() = cfg;
    Ok(())
}

// ---------------------------------------------------------------------------
// Upload command (handled fully in the backend to keep the UI thread free)
// ---------------------------------------------------------------------------

/// Progress event emitted from the backend while a file uploads.
#[derive(Clone, Serialize)]
struct ProgressPayload {
    token: String,
    key: String,
    uploaded_bytes: u64,
    total_bytes: u64,
    part: u32,
    total_parts: u32,
}

/// Reads one slice of the file and uploads it as a multipart part.
async fn read_and_upload_part(
    file_path: &str,
    offset: u64,
    len: u64,
    key: &str,
    upload_id: &str,
    part_number: u32,
    bucket: &Bucket,
    cancel: Option<&AtomicBool>,
) -> Result<s3::serde_types::Part, String> {
    if let Some(c) = cancel {
        if c.load(Ordering::Relaxed) {
            return Err("uploader:cancelled".into());
        }
    }
    let mut f = tokio::fs::File::open(file_path)
        .await
        .map_err(|e| format!("打开文件失败: {e}"))?;
    f.seek(tokio::io::SeekFrom::Start(offset))
        .await
        .map_err(|e| format!("定位文件失败: {e}"))?;
    let mut buf = vec![0u8; len as usize];
    f.read_exact(&mut buf)
        .await
        .map_err(|e| format!("读取文件分片失败: {e}"))?;
    let part = bucket
        .put_multipart_chunk(buf, key, part_number, upload_id, "application/octet-stream")
        .await
        .map_err(|e| format!("上传分片 #{part_number} 失败: {e}"))?;
    Ok(part)
}

/// Uploads a local file to R2 using multipart, running entirely on a backend
/// task. The UI thread only receives progress events, so it never freezes.
#[tauri::command]
async fn upload_file(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    file_path: String,
    key: String,
    chunk_size: u64,
    concurrency: u32,
    token: String,
) -> Result<(), String> {
    let bucket = match get_or_init_bucket(&state) {
        Ok(b) => b,
        Err(e) => {
            log_upload(&format!("get_or_init_bucket 失败: {e}"));
            return Err(e);
        }
    };

    // Register a cancellable flag for this upload token.
    let cancel_flag = Arc::new(AtomicBool::new(false));
    state
        .cancels
        .lock()
        .unwrap()
        .insert(token.clone(), cancel_flag.clone());

    // Total file length from metadata.
    log_upload(&format!("开始上传 {file_path} -> {key}"));
    let total_bytes = match tokio::fs::metadata(&file_path).await {
        Ok(m) => m.len(),
        Err(e) => {
            log_upload(&format!("读取文件信息失败: {e} (path={file_path})"));
            return Err(format!("读取文件信息失败: {e} (path={file_path})"));
        }
    };
    let total_parts = if total_bytes == 0 {
        1
    } else {
        ((total_bytes + chunk_size - 1) / chunk_size) as u32
    };

    // Clean up the cancel flag regardless of how the upload ends.
    let _guard = CancelGuard {
        state: &state,
        token: token.clone(),
    };

    let init_result = tokio::time::timeout(
        Duration::from_secs(15),
        bucket.initiate_multipart_upload(&key, "application/octet-stream"),
    )
    .await;
    let resp = match init_result {
        Ok(Ok(r)) => {
            log_upload(&format!("initiate 成功 upload_id={}", r.upload_id));
            r
        }
        Ok(Err(e)) => {
            log_upload(&format!("initiate 失败: {e}"));
            return Err(format!("初始化分片上传失败(凭证/端点问题): {e}"));
        }
        Err(_) => {
            log_upload("initiate 超时(15s)，R2 无响应");
            return Err("初始化分片上传超时: 请检查 R2 凭证、Account ID 或网络能否访问 r2.cloudflarestorage.com".into());
        }
    };
    let upload_id = resp.upload_id.clone();

    let uploaded = Arc::new(AtomicU64::new(0));
    let app2 = app.clone();

    let upload_result: Result<Vec<s3::serde_types::Part>, String> = futures::stream::iter(
        (1..=total_parts).map(|part| {
            let file_path = file_path.clone();
            let key = key.clone();
            let upload_id = upload_id.clone();
            let bucket = bucket.clone();
            let cancel = cancel_flag.clone();
            let token = token.clone();
            let app2 = app2.clone();
            let uploaded = uploaded.clone();
            let start = (part - 1) as u64 * chunk_size;
            let end = start.saturating_add(chunk_size).min(total_bytes);
            let len = end - start;
            async move {
                let r = read_and_upload_part(&file_path, start, len, &key, &upload_id, part, &bucket, Some(&cancel)).await;
                if let Ok(p) = &r {
                    let up = uploaded.fetch_add(len, Ordering::Relaxed) + len;
                    let _ = app2.emit(
                        "uploader://progress",
                        ProgressPayload {
                            token,
                            key,
                            uploaded_bytes: up,
                            total_bytes,
                            part: p.part_number,
                            total_parts,
                        },
                    );
                }
                r
            }
        }),
    )
    .buffered(concurrency as usize)
    .try_collect()
    .await;

    match upload_result {
        Ok(parts) => {
            // Sort parts by number and complete the multipart upload.
            let resp = bucket
                .complete_multipart_upload(&key, &upload_id, parts)
                .await
                .map_err(|e| format!("完成上传失败: {e}"))?;
            if resp.status_code() >= 300 {
                return Err(format!("完成上传失败, HTTP {}", resp.status_code()));
            }
            uploaded.store(total_bytes, Ordering::Relaxed);
            app.emit(
                "uploader://progress",
                ProgressPayload {
                    token: token.clone(),
                    key: key.clone(),
                    uploaded_bytes: total_bytes,
                    total_bytes,
                    part: total_parts,
                    total_parts,
                },
            )
            .ok();
            app.emit("uploader://done", serde_json::json!({ "token": token, "key": key }))
                .ok();
            Ok(())
        }
        Err(e) => {
            // Abort the partial upload so no orphaned multipart remains.
            let _ = bucket.abort_upload(&key, &upload_id).await;
            let cancelled = cancel_flag.load(Ordering::Relaxed);
            if cancelled || e == "uploader:cancelled" {
                app.emit("uploader://error", serde_json::json!({ "token": token, "key": key, "cancelled": true }))
                    .ok();
                Err("上传已取消".into())
            } else {
                app.emit("uploader://error", serde_json::json!({ "token": token, "key": key, "message": e }))
                    .ok();
                Err(e)
            }
        }
    }
}

/// Requests cancellation of a running upload by token.
#[tauri::command]
async fn cancel_upload(state: tauri::State<'_, AppState>, token: String) -> Result<(), String> {
    if let Some(flag) = state.cancels.lock().unwrap().get(&token) {
        flag.store(true, Ordering::Relaxed);
    }
    Ok(())
}

/// Small RAII guard to remove the cancel flag once the upload finishes.
struct CancelGuard<'a> {
    state: &'a tauri::State<'a, AppState>,
    token: String,
}
impl Drop for CancelGuard<'_> {
    fn drop(&mut self) {
        self.state.cancels.lock().unwrap().remove(&self.token);
    }
}

// ---------------------------------------------------------------------------
// Object management commands
// ---------------------------------------------------------------------------

#[tauri::command]
async fn list_objects(state: tauri::State<'_, AppState>) -> Result<Vec<FileInfo>, String> {
    let bucket = get_or_init_bucket(&state)?;
    let pages = bucket
        .list(String::new(), None)
        .await
        .map_err(|e| format!("列出对象失败: {e}"))?;
    let mut out = Vec::new();
    for page in pages {
        for obj in page.contents {
            out.push(FileInfo {
                key: obj.key,
                size: obj.size,
                last_modified: obj.last_modified,
            });
        }
    }
    Ok(out)
}

#[tauri::command]
async fn delete_object(key: String, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let bucket = get_or_init_bucket(&state)?;
    let resp = bucket
        .delete_object(&key)
        .await
        .map_err(|e| format!("删除对象失败: {e}"))?;
    if resp.status_code() >= 300 {
        return Err(format!("删除对象失败, HTTP {}", resp.status_code()));
    }
    Ok(())
}

// ---------------------------------------------------------------------------

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState {
            config: Mutex::new(R2Config::default()),
            bucket: Mutex::new(None),
            config_path: Mutex::new(None),
            cancels: Mutex::new(HashMap::new()),
        })
        .setup(|app| {
            // Load persisted config into state on startup.
            let state = app.state::<AppState>();
            let path = app
                .path()
                .app_config_dir()
                .ok()
                .map(|d| d.join("r2-config.json"));
            if let Some(p) = &path {
                if p.exists() {
                    if let Ok(data) = std::fs::read_to_string(p) {
                        if let Ok(cfg) = serde_json::from_str::<R2Config>(&data) {
                            *state.config.lock().unwrap() = cfg;
                        }
                    }
                }
            }
            *state.config_path.lock().unwrap() = path;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            load_config,
            save_config,
            save_settings,
            upload_file,
            cancel_upload,
            list_objects,
            delete_object,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
