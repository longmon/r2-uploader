import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";

// ---------------------------------------------------------------------------
// DOM refs
// ---------------------------------------------------------------------------
const $ = (id) => document.getElementById(id);

const dropzone = $("dropzone");
const fileInput = $("file-input");
const prefixInput = $("prefix");
const queueEl = $("queue");
const btnGlobal = $("btn-global");
const btnGlobalText = $("btn-global-text");
const iconPlay = $("icon-play");
const iconPause = $("icon-pause");
const queueSummary = $("queue-summary");
const btnClear = $("btn-clear");
const connStatus = $("conn-status");
const connText = $("conn-text");
const btnSettings = $("btn-settings");

const overlay = $("settings-overlay");
const settingsForm = $("settings-form");
const settingsMsg = $("settings-msg");
const testBtn = $("btn-test");

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let config = null; // loaded R2Config (may be default)
const jobs = new Map(); // id -> UploadJob
const jobsByToken = new Map(); // upload token -> UploadJob
const MAX_RETRIES = 3;

// chunk / concurrency values that a job snapshots at creation time
function currentChunkSize() {
  return config?.chunk_size || 16 * 1024 * 1024;
}
function currentConcurrency() {
  return config?.concurrency || 8;
}

// ---------------------------------------------------------------------------
// Settings modal
// ---------------------------------------------------------------------------
function openSettings() {
  fillSettingsForm();
  settingsMsg.textContent = "";
  settingsMsg.className = "settings-msg";
  overlay.classList.remove("hidden");
}
function closeSettings() {
  overlay.classList.add("hidden");
}
// Frameless window controls (minimize / toggle-maximize / close).
const appWindow = getCurrentWindow();
const $winClose = $("win-close");
const $winMin = $("win-min");
const $winMax = $("win-max");
if ($winMin) $winMin.addEventListener("click", () => appWindow.minimize());
if ($winClose) $winClose.addEventListener("click", () => appWindow.close());
if ($winMax) {
  $winMax.addEventListener("click", async () => {
    const maximized = await appWindow.toggleMaximize();
    $("icon-max").classList.toggle("hidden", maximized);
    $("icon-restore").classList.toggle("hidden", !maximized);
    $winMax.title = maximized ? "还原" : "最大化";
  });
  // Keep the icon in sync when the user double-clicks the drag region.
  try {
    if (typeof appWindow.onResized === "function") {
      appWindow
        .onResized(async () => {
          const max = await appWindow.isMaximized();
          $("icon-max").classList.toggle("hidden", max);
          $("icon-restore").classList.toggle("hidden", !max);
          $winMax.title = max ? "还原" : "最大化";
        })
        .catch(() => {});
    }
  } catch (err) {
    // never let frameless-window niceties break the upload logic
  }
}

btnSettings.addEventListener("click", openSettings);
$("btn-close-settings").addEventListener("click", closeSettings);
overlay.addEventListener("click", (e) => {
  if (e.target === overlay) closeSettings();
});

// Toggle visibility of the Secret Access Key (eye button).
{
  const secretInput = $("cfg-secret");
  const eyeToggle = $("toggle-secret");
  if (secretInput && eyeToggle) {
    eyeToggle.addEventListener("click", () => {
      const show = secretInput.type === "password";
      secretInput.type = show ? "text" : "password";
      $("eye-on").classList.toggle("hidden", show);
      $("eye-off").classList.toggle("hidden", !show);
    });
  }
}

function fillSettingsForm() {
  const c = config || {};
  $("cfg-account").value = c.account_id || "";
  $("cfg-access").value = c.access_key_id || "";
  $("cfg-secret").value = c.secret_access_key || "";
  // Reset secret visibility to hidden each time the panel opens.
  const si = $("cfg-secret");
  if (si) si.type = "password";
  const eo = $("eye-on");
  const ef = $("eye-off");
  if (eo) eo.classList.remove("hidden");
  if (ef) ef.classList.add("hidden");
  $("cfg-bucket").value = c.bucket_name || "";
  $("cfg-chunk").value = String(c.chunk_size || 16 * 1024 * 1024);
  $("cfg-concurrency").value = String(c.concurrency || 8);
}

settingsForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const cfg = {
    account_id: $("cfg-account").value.trim(),
    access_key_id: $("cfg-access").value.trim(),
    secret_access_key: $("cfg-secret").value.trim(),
    bucket_name: $("cfg-bucket").value.trim(),
    prefix: config?.prefix || "",
    chunk_size: INT($("cfg-chunk").value),
    concurrency: INT($("cfg-concurrency").value),
  };
  const missing = [];
  if (!cfg.account_id) missing.push("Account ID");
  if (!cfg.access_key_id) missing.push("Access Key ID");
  if (!cfg.secret_access_key) missing.push("Secret Access Key");
  if (!cfg.bucket_name) missing.push("桶名称");
  if (missing.length) {
    showSettingsMsg("请填写: " + missing.join("、"), "err");
    return;
  }
  showSettingsMsg("正在保存…", "");
  try {
    await invoke("save_config", { config: cfg });
    config = cfg;
    syncPrefixInput();
    refreshConnStatus(true);
    showSettingsMsg("已保存并测试通过", "ok");
    setTimeout(closeSettings, 700);
  } catch (err) {
    showSettingsMsg(errString(err), "err");
  }
});

testBtn.addEventListener("click", async () => {
  const cfg = {
    account_id: $("cfg-account").value.trim(),
    access_key_id: $("cfg-access").value.trim(),
    secret_access_key: $("cfg-secret").value.trim(),
    bucket_name: $("cfg-bucket").value.trim(),
    prefix: config?.prefix || "",
    chunk_size: INT($("cfg-chunk").value),
    concurrency: INT($("cfg-concurrency").value),
  };
  showSettingsMsg("正在测试连接与对象列表…", "");
  try {
    await invoke("save_config", { config: cfg });
    await invoke("list_objects");
    config = cfg;
    syncPrefixInput();
    refreshConnStatus(true);
    showSettingsMsg("连接正常,已读取该桶的对象", "ok");
  } catch (err) {
    showSettingsMsg("连接失败: " + errString(err), "err");
  }
});

function showSettingsMsg(text, cls) {
  settingsMsg.textContent = text;
  settingsMsg.className = "settings-msg " + cls;
}

// ---------------------------------------------------------------------------
// Connection status + prefix (top bar)
// ---------------------------------------------------------------------------
function refreshConnStatus(configured) {
  if (configured) {
    connStatus.classList.add("ok");
    connStatus.classList.remove("err");
    connText.textContent = "已连接 " + (config?.bucket_name || "");
  } else {
    connStatus.classList.remove("ok", "err");
    connText.textContent = "未配置";
  }
}

function syncPrefixInput() {
  prefixInput.value = config?.prefix || "";
}

// Persist chunk/concurrency to the cache (no credential needed). Prefix is
// handled separately by applyPrefix() so it only saves on explicit confirm.
async function persistSettings() {
  try {
    await invoke("save_settings", {
      prefix: config?.prefix || prefixInput.value.trim(),
      chunkSize: INT($("cfg-chunk").value),
      concurrency: INT($("cfg-concurrency").value),
    });
    if (!config) config = {};
    config.chunk_size = INT($("cfg-chunk").value);
    config.concurrency = INT($("cfg-concurrency").value);
  } catch (e) {
    console.error("persist settings failed", e);
  }
}

// Confirm the directory prefix: normalize it, persist to cache, show feedback.
function normalizePrefix(v) {
  return (v || "").trim().trimStart('/').trimEnd('/');
}
async function applyPrefix() {
  const prefix = normalizePrefix(prefixInput.value);
  const fb = document.getElementById("prefix-feedback");
  try {
    await invoke("save_settings", {
      prefix,
      chunkSize: INT($("cfg-chunk").value),
      concurrency: INT($("cfg-concurrency").value),
    });
    if (!config) config = {};
    config.prefix = prefix;
    config.chunk_size = INT($("cfg-chunk").value);
    config.concurrency = INT($("cfg-concurrency").value);
    // Reload persisted config so the stored prefix wins on next load too.
    const confirmText = prefix ? `✓ 目录已设为 ${prefix}/` : "✓ 已设为桶根";
    if (fb) {
      fb.textContent = confirmText;
      fb.className = "prefix-feedback ok";
      clearTimeout(fb._t);
      fb._t = setTimeout(() => { fb.textContent = ""; fb.className = "prefix-feedback"; }, 2600);
    }
    flashQueueMessage(confirmText, true);
  } catch (e) {
    if (fb) {
      fb.textContent = "保存失败: " + errString(e);
      fb.className = "prefix-feedback err";
    }
  }
}

const prefixApplyBtn = document.getElementById("prefix-apply");
if (prefixApplyBtn) prefixApplyBtn.addEventListener("click", applyPrefix);
prefixInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); applyPrefix(); } });
$("cfg-chunk").addEventListener("change", persistSettings);
$("cfg-concurrency").addEventListener("change", persistSettings);

// ---------------------------------------------------------------------------
// Util
// ---------------------------------------------------------------------------
function errString(e) {
  if (typeof e === "string") return e;
  if (e && e.message) return e.message;
  return String(e);
}
function fmtBytes(n) {
  if (!n && n !== 0) return "0 B";
  if (n < 1024) return n + " B";
  const u = ["KB", "MB", "GB", "TB"];
  let v = n;
  let i = -1;
  do {
    v /= 1024;
    i++;
  } while (v >= 1024 && i < u.length - 1);
  return v.toFixed(v >= 100 ? 0 : 1) + " " + u[i];
}
let uid = 0;
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function INT(v) {
  return parseInt(v, 10);
}
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );
}

// ---------------------------------------------------------------------------
// UploadJob
// ---------------------------------------------------------------------------
class UploadJob {
  constructor(path, name, key) {
    this.id = ++uid;
    this.path = path;
    this.name = name;
    this.key = key;
    this.token = "up-" + this.id;
    this.state = "idle"; // idle|uploading|paused|done|error
    this.uploadedBytes = 0;
    this.totalBytes = null; // unknown until upload starts (backend reports it)
    this.totalParts = 0;
    this.aborted = false;
    this.acceptProgress = false;
    this.el = this.buildElement();
    this.setState("idle");
    jobsByToken.set(this.token, this);
  }

  buildElement() {
    const item = document.createElement("div");
    item.className = "item has-remove";
    item.innerHTML = `
      <button data-act="stop" class="item-remove" title="移除" aria-label="移除">
        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round">
          <path d="M6 6l12 12"/>
          <path d="M18 6L6 18"/>
        </svg>
      </button>
      <div class="item-head">
        <span class="item-name" title="${esc(this.name)}">${esc(this.name)}</span>
        <span class="item-size">—</span>
        <span class="item-state"></span>
      </div>
      <div class="item-bar"><span></span></div>
      <div class="item-meta">
        <span class="item-msg"></span>
      </div>`;
    // Not appended here; the unified renderQueue() places items in sorted/paged order.
    this.stateEl = item.querySelector(".item-state");
    this.sizeEl = item.querySelector(".item-size");
    this.barEl = item.querySelector(".item-bar");
    this.barSpan = item.querySelector(".item-bar > span");
    this.msgEl = item.querySelector(".item-msg");
    item.querySelectorAll("button").forEach((b) => {
      b.addEventListener("click", () => this.action(b.dataset.act));
    });
    return item;
  }

  destroy() {
    if (this.el && this.el.parentNode) this.el.remove();
    jobsByToken.delete(this.token);
  }

  action(act) {
    if (act === "stop") this.remove();
  }

  async start() {
    if (this.state === "uploading" || this.state === "done") return;
    this.aborted = false;
    this.acceptProgress = true;
    this.setState("uploading");
    this.barEl.classList.remove("error");
    this.msgEl.textContent = "正在初始化上传…";
    if (this.totalBytes != null) {
      this.msgEl.textContent = `准备上传 ${fmtBytes(this.totalBytes)}`;
    }
    renderQueue();
    try {
      // The actual upload runs on a backend task; this await resolves when the
      // whole file is done (or cancelled). The UI thread only gets progress events.
      await invoke("upload_file", {
        filePath: this.path,
        key: this.key,
        chunkSize: currentChunkSize(),
        concurrency: currentConcurrency(),
        token: this.token,
      });
      if (this.state !== "done") this.markDone();
    } catch (e) {
      const msg = errString(e);
      if (this.state === "paused") {
        // already marked paused via pause() -> cancellation path, nothing to do
      } else if (msg.includes("取消")) {
        this.setState("paused");
      } else {
        this.onError(msg);
      }
    } finally {
      this.acceptProgress = false;
      onFileDone(this);
    }
  }

  onProgress(p) {
    if (!this.acceptProgress && this.state !== "uploading") return;
    if (this.totalBytes == null) {
      this.totalBytes = p.total_bytes;
      this.updateSizeEl();
    }
    this.totalParts = p.total_parts;
    this.uploadedBytes = p.uploaded_bytes;
    this.reRender();
    if (this.state === "uploading") {
      this.msgEl.textContent = `上传分片 ${p.part} / ${p.total_parts} · ${fmtBytes(this.uploadedBytes)} / ${fmtBytes(this.totalBytes || 0)}`;
    }
  }

  markDone() {
    this.setState("done");
    this.barEl.classList.add("done");
    this.barSpan.style.width = "100%";
    this.msgEl.textContent = "";
    renderQueue();
  }

  onError(msg) {
    this.setState("error");
    this.barEl.classList.add("error");
    this.msgEl.textContent = msg;
    renderQueue();
  }

  pause() {
    if (this.state !== "uploading") return;
    this.aborted = true;
    invoke("cancel_upload", { token: this.token }).catch(() => {});
    this.setState("paused");
    renderQueue();
  }

  remove() {
    this.aborted = true;
    if (this.state === "uploading") {
      invoke("cancel_upload", { token: this.token }).catch(() => {});
    }
    this.destroy();
    jobs.delete(this.id);
    let wi = waitQueue.indexOf(this);
    if (wi >= 0) waitQueue.splice(wi, 1);
    if (runningFile === this) runningFile = null;
    syncQueueUI();
    scheduleNext();
  }

  updateSizeEl() {
    if (this.sizeEl) this.sizeEl.textContent = fmtBytes(this.totalBytes);
  }

  setState(s) {
    this.state = s;
    const map = { idle: "等待上传", uploading: "上传中", paused: "已暂停", done: "完成", error: "失败" };
    this.stateEl.className = "item-state " + s;
    this.stateEl.textContent = map[s] || "";
  }

  reRender() {
    const pct = this.totalBytes && this.totalBytes > 0 ? this.uploadedBytes / this.totalBytes : 0;
    this.barSpan.style.width = Math.round(pct * 100) + "%";
  }
}

// ---------------------------------------------------------------------------
// Queue UI: dropzone <-> file list, global bar
// ---------------------------------------------------------------------------
// Unified queue rendering: sorted (uploading -> pending -> failed -> done),
// paged (max 20 per page). Items are re-parented in place, no DOM rebuild.
const STATE_RANK = { uploading: 0, idle: 1, paused: 1, error: 2, done: 3 };
const PAGE_SIZE = 20;
let currentPage = 0;

function renderQueue() {
  const jobsArr = Array.from(jobs.values());
  jobsArr.sort(
    (a, b) => (STATE_RANK[a.state] - STATE_RANK[b.state]) || (a.id - b.id)
  );
  const total = jobsArr.length;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (currentPage >= pages) currentPage = pages - 1;

  queueEl.innerHTML = "";
  const start = currentPage * PAGE_SIZE;
  for (const job of jobsArr.slice(start, start + PAGE_SIZE)) {
    queueEl.appendChild(job.el);
  }

  // Pagination controls (only when more than one page).
  const pagerEl = document.getElementById("pager");
  if (pagerEl) {
    if (pages > 1) {
      pagerEl.classList.remove("hidden");
      document.getElementById("page-info").textContent = `${currentPage + 1} / ${pages}`;
      document.getElementById("page-prev").disabled = currentPage === 0;
      document.getElementById("page-next").disabled = currentPage >= pages - 1;
    } else {
      pagerEl.classList.add("hidden");
    }
  }

  // Show the dropzone when empty, hide it otherwise.
  if (total > 0) {
    dropzone.classList.add("hidden");
  } else {
    dropzone.classList.remove("hidden");
  }

  updateGlobalBar();
}

// Keep the name used elsewhere as a forwarder.
function syncQueueUI() {
  renderQueue();
}

// Serial file scheduler: only one file uploads at a time; the next file starts
// automatically once the current one finishes or fails. Within a single file the
// parts still upload concurrently.
let runningFile = null; // the UploadJob currently uploading
let waitQueue = []; // FIFO of files waiting to start

function startAll() {
  waitQueue = [];
  for (const job of jobs.values()) {
    if (job.state === "idle" || job.state === "paused" || job.state === "error") {
      waitQueue.push(job);
    }
  }
  scheduleNext();
}

function pauseAll() {
  if (runningFile) {
    runningFile.pause();
    runningFile = null;
    // queued-but-not-started files stay in waitQueue and will resume via startAll
  }
  updateGlobalBar();
}

function onFileDone(job) {
  if (runningFile === job) runningFile = null;
  scheduleNext();
}

function scheduleNext() {
  if (runningFile) return;
  while (waitQueue.length > 0) {
    const job = waitQueue.shift();
    if (!jobs.has(job.id)) continue; // removed meanwhile
    if (job.state === "done" || job.state === "uploading") continue;
    runningFile = job;
    job.start();
    return;
  }
  updateGlobalBar();
}

function updateGlobalBar() {
  const list = Array.from(jobs.values());
  const hasUploading = !!runningFile && runningFile.state === "uploading";
  const canStart = list.some((j) => j.state === "idle" || j.state === "paused" || j.state === "error");

  if (hasUploading) {
    btnGlobalText.textContent = "暂停全部";
    iconPlay.classList.add("hidden");
    iconPause.classList.remove("hidden");
    btnGlobal.classList.add("btn-pause");
  } else {
    btnGlobalText.textContent = canStart ? "开始全部" : "已全部完成";
    iconPlay.classList.remove("hidden");
    iconPause.classList.add("hidden");
    btnGlobal.classList.remove("btn-pause");
    btnGlobal.disabled = !canStart;
  }

  const done = list.filter((j) => j.state === "done").length;
  if (list.length === 0) {
    queueSummary.textContent = "";
  } else {
    const waiting = list.filter((j) => j.state === "idle" || j.state === "paused").length;
    const activeName = runningFile && runningFile.state === "uploading" ? runningFile.name : null;
    if (activeName) {
      queueSummary.textContent = `正在上传: ${trimName(activeName)} · 排队 ${waiting} · 完成 ${done} / ${list.length}`;
    } else if (waiting > 0) {
      queueSummary.textContent = `${list.length} 个文件 · 排队 ${waiting} · 完成 ${done}`;
    } else {
      queueSummary.textContent = `${list.length} 个文件 · 完成 ${done}`;
    }
  }
}

function trimName(name) {
  return name.length > 24 ? name.slice(0, 24) + "…" : name;
}

btnGlobal.addEventListener("click", () => {
  if (runningFile && runningFile.state === "uploading") pauseAll();
  else startAll();
});

// Clear finished / not-started / paused / failed tasks. Uploading tasks must be
// paused before they can be cleared, so we skip them and notify.
const CLEARABLE = new Set(["done", "idle", "paused", "error"]);
btnClear.addEventListener("click", () => {
  const list = Array.from(jobs.values());
  const uploading = list.filter((j) => j.state === "uploading").length;
  for (const job of list) {
    if (CLEARABLE.has(job.state)) job.remove();
  }
  if (uploading > 0) {
    flashQueueMessage(`有 ${uploading} 个任务正在上传,需先暂停后才能清除`);
  }
});

let flashTimer = null;
function flashQueueMessage(text, ok) {
  if (flashTimer) clearTimeout(flashTimer);
  queueSummary.textContent = text;
  queueSummary.classList.remove("flash", "flash-ok");
  queueSummary.classList.add(ok ? "flash-ok" : "flash");
  flashTimer = setTimeout(() => {
    queueSummary.classList.remove("flash", "flash-ok");
    updateGlobalBar();
  }, 2500);
}

// basename from a local file path (works for Windows '\' and unix '/')
function baseName(p) {
  const parts = String(p).split(/[\\/]/);
  return parts[parts.length - 1] || "文件";
}

function addFiles(paths) {
  // Only the confirmed prefix (saved to config) is applied to upload keys.
  const prefix = normalizePrefix(config?.prefix || "");
  if (config) config.prefix = prefix;
  for (const p of paths) {
    let key = baseName(p);
    if (prefix) key = `${prefix}/${key}`;
    const job = new UploadJob(p, baseName(p), key);
    jobs.set(job.id, job);
  }
  syncQueueUI();
}

// Choose files through the native dialog (returns local paths so the backend can
// upload them directly without loading big buffers into the UI thread).
async function chooseFiles() {
  const selected = await open({
    multiple: true,
    directory: false,
    title: "选择要上传的文件",
  });
  if (selected && selected.length) addFiles(selected);
}

dropzone.addEventListener("click", () => {
  if (config && config.access_key_id) chooseFiles();
  else openSettings();
});

// Upload lifecycle events emitted by the backend.
listen("uploader://progress", (ev) => {
  const p = ev.payload;
  const job = jobsByToken.get(p.token);
  if (job) job.onProgress(p);
});
listen("uploader://done", (ev) => {
  const p = ev.payload;
  const job = jobsByToken.get(p.token);
  if (job) job.markDone();
});
listen("uploader://error", (ev) => {
  const p = ev.payload;
  const job = jobsByToken.get(p.token);
  if (job && !job.aborted) {
    if (p.cancelled) job.setState("paused");
    else job.onError(p.message || "上传失败");
  }
});

// Cartoon button ripple: spawn a ripple span at the click point inside any .btn.
document.addEventListener("pointerdown", (e) => {
  const btn = e.target.closest ? e.target.closest(".btn") : null;
  if (!btn || btn.disabled) return;
  const rect = btn.getBoundingClientRect();
  const span = document.createElement("span");
  span.className = "ripple";
  const size = Math.max(rect.width, rect.height);
  span.style.width = span.style.height = size + "px";
  span.style.left = e.clientX - rect.left - size / 2 + "px";
  span.style.top = e.clientY - rect.top - size / 2 + "px";
  btn.appendChild(span);
  setTimeout(() => span.remove(), 520);
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
(async function init() {
  try {
    const c = await invoke("load_config");
    config = c || {};
  } catch (e) {
    config = {};
  }
  syncPrefixInput();
  const configured = !!(config.account_id && config.access_key_id && config.secret_access_key && config.bucket_name);
  refreshConnStatus(configured);

  // Pagination controls.
  const prev = document.getElementById("page-prev");
  const next = document.getElementById("page-next");
  if (prev) prev.addEventListener("click", () => { if (currentPage > 0) currentPage--; renderQueue(); });
  if (next) next.addEventListener("click", () => { currentPage++; renderQueue(); });
  renderQueue();
})();
