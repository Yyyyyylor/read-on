# 书接上回 WebDAV 验收记录

2026-12-16，原版基线 `516b573e`，开发起点 `cfcdd3767`。双端构建通过，自建包真机安装待验。Windows 和 Android 已安装的最新版 Readest 正常。等独立标识、Android 包名及数据目录就绪后，再用独立账号和空白测试书库安装验收。勿把旧版客户端接入同一写入目录。

## 使用条件与恢复

- 原生构建从 `.env.tauri` 读取 `NEXT_PUBLIC_READ_ON_WEBDAV=true`。未登录即可在集成设置中打开 WebDAV。此选项仅针对 WebDAV。
- 服务端须为已有索引和单书配置返回强 ETag，并正确执行条件 PUT。只有 404 表示首次创建。遇到 412 时保留本地更改，重新同步以读取并合并最新版本。若持续失败，检查服务端和反代是否保留 ETag、If-Match、If-None-Match。不要清空远端索引。
- 书籍按哈希视为不可变。服务端需要支持 MKCOL、HEAD 返回长度以及禁止覆盖的 MOVE。文件先进入书籍目录下的 uploads 子目录。意外退出可能留下 .part 文件，不会作为书籍发现。已有同名文件大小不符时拒绝替换，先独立备份再排查。
- 同 ID 批注版本不同时，合并前把落选版本保存为本机数据根目录下的 `note-recovery/<摘要>.json`。按 bookHash 和 note.id 查找，核对时间和内容后把文字复制回阅读器。当前没有图形恢复入口。副本可能含私人摘录及被删除的批注，保留在本机，按需手动清理。它不能代替书库的独立备份。

## 可复验的本地测试

在空目录上启动仅监听本机的 WsgiDAV 4.4.1，测试只访问自动生成的 trial 子目录。测试后停止服务。未设置端口时回环用例会跳过。

```bash
# 终端一
wsgidav --host=127.0.0.1 --port=18974 --auth=anonymous --root="$(mktemp -d)"
# 终端二，从仓库根目录开始
cd apps/readest-app
READ_ON_TEST_DAV_PORT=18974 pnpm test run --maxWorkers=4 \
  src/__tests__/services/sync/ src/__tests__/components/settings/IntegrationsPanel \
  src/__tests__/services/webdav src/__tests__/hooks/useFileSync \
  src/__tests__/app/reader/hooks/useFileSync src/__tests__/store/fileSyncStore \
  src/__tests__/components/settings/fileSyncForm src/__tests__/utils/customization-access.test.ts \
  src/__tests__/utils/device-limit-access.test.ts
pnpm exec tsc --noEmit
```

回环用例使用两个客户端，验证过期条件写、批注合并、PDF 字节一致性、上传暂存失败、移动冲突、移除本机下载、删除遇到索引竞争、显式删除与从独立临时目录还原文件和批注。并发创建索引及同书多端抢写另由模拟 HTTP 测试控制交错顺序。暂存中断用例在写入 1 MiB 后注入错误。

## 仍需真机验证

两端不登录，验证 WebDAV 配置、网络切换及重启后重试。并发新增不同书籍，离线分别添加书签、高亮、批注，验证合并与同一批注的恢复。实际中断大 PDF 的原生上传和下载，比较原文件与重试后内容的 SHA-256。检查移除本机下载和显式删除，使用服务器外的独立备份恢复完整书库。索引条件写与后续目录删除是两次请求，还需验证删除期间另一端重新导入的行为。
