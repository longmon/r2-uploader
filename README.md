# R2 分片上传工具 (R2 Uploader)

基于 **Tauri 2 (Rust + Web 前端)** 的 Cloudflare R2 桌面端大文件分片上传工具。

## 特性

- 超大文件自动**分片**并**并发上传**(默认 8 片并发,可 1–12 调整)
- 实时**进度条**、文件级状态(就绪 / 上传中 / 已暂停 / 完成 / 失败)
- **暂停 / 恢复**:恢复时自动跳过已完成的分片(内存级断点续传)
- 分片**失败自动重试**(最多 3 次,指数退避)
- 移除任务时自动 **abort** 未完成的上传
- 首启**设置面板**填写 R2 凭证(Account ID / Access Key / Secret / Bucket),保存在本机应用配置目录 (`app_config_dir/r2-config.json`)
- “测试连接”会实际列出该桶对象以验证凭证可用

## 界面截图

<div align="center">
  <img src="docs/screenshots/01-main.png" alt="主界面" width="100%" />
  <sub>主界面:卡通标题栏、目录前缀、开始/暂停、文件选择区、底部状态栏与上传速率</sub>
  <br/><br/>
  <img src="docs/screenshots/02-files.png" alt="文件列表" width="100%" />
  <sub>文件列表:上传中 / 等待 / 失败 / 完成分组排序,每项右上角移除,底部状态栏实时速率</sub>
  <br/><br/>
  <img src="docs/screenshots/03-settings.png" alt="设置面板" width="100%" />
  <sub>设置面板:填写 R2 凭证、分片大小、并发</sub>
</div>

## 运行环境要求

- Windows(Rust 目标 `x86_64-pc-windows-msvc`)
- **WebView2 Runtime**(Windows 11/10 一般已内置)
- Node.js ≥ 18 + Rust 工具链(cargo/rustc)

## 安装与启动

```bash
npm install          # 安装前端依赖 + tauri-cli
npm run tauri dev    # 开发模式运行(会先 cargo 编译后端,首次较慢)
```

## 构建安装包

```bash
npm run tauri build  # 输出安装包到 src-tauri/target/release/bundle/
```

## 配置(R2 凭证)

点击右上角「设置」:

| 字段 | 说明 |
| --- | --- |
| Cloudflare Account ID | 24 位十六进制账号 ID(Cloudflare 控制台右上角) |
| Access Key ID | R2 → Manage R2 API Tokens → Create API Token 中的 Access Key ID |
| Secret Access Key | 同 Token 的 Secret Access Key |
| 桶名称 (Bucket) | 目标 R2 桶名,例如 `my-bucket` |

填完点「测试连接」验证凭证,再点「保存」。凭证仅写入本机应用配置目录,不会上传到任何第三方。

## 技术实现

- 后端:直接用 `rust-s3` 调用 R2 的 S3 兼容 API(`Region::R2 { account_id }` 自动推导 endpoint 为 `https://<accountid>.r2.cloudflarestorage.com`),原生 multipart 三个步骤:
  1. `initiate_multipart_upload`
  2. `upload_part`(每个分片一次请求,DTS 并发由前端调度)
  3. `complete_multipart_upload` / `abort_multipart_upload`
- 前端:Vite + 原生 JS,通过 Tauri `invoke` 调用后端命令;分片从本地 `File` 经 `File.slice().arrayBuffer()` 逐片传入后端。
- 依赖:前端无框架,后端 `tauri` + `rust-s3`(rustls,纯 Rust 无需系统 OpenSSL)。

## 目录结构

```
r2-uploader/
├── index.html            # 前端页面
├── src/                  # 前端 JS / CSS
├── src-tauri/
│   ├── src/lib.rs        # 后端:配置 + 分片上传命令
│   └── tauri.conf.json   # Tauri 配置(窗口/图标/bundle)
```

## 已知限制

- 断点续传为“内存级”:应用关闭后未完成的上传不会自动续传(会以新的 multipart 开始)。若需进程级续传,可扩展 `list_multiparts_uploads` 与 `list_parts` 供恢复时复用 upload_id。
- 极小的文件(单个分片不足 5 MB)仍走 multipart 单分片上传(R2 对最后一片无大小限制,可用)。
