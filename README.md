# OpenVUP DD

本版源码使用 pnpm 10.22.0。先用 `corepack enable pnpm` 启用命令，再按各目录的 pnpm-lock.yaml 安装依赖。

同时看多路 B 站直播，切换主听房间，回看和导出精彩片段。

[下载 OpenVUP DD](https://openvup.app/apps/dd/downloads/) · [更新日志](CHANGELOG.md) · [提交反馈](https://openvup.app/feedback/#dd)

## 安装与升级

Windows 版需要 64 位系统。旧的 32 位客户端停在 0.3.5，不会自动切换为 64 位版。Mac 社区预览版适用于搭载 Apple Silicon 的 Mac，需要 macOS 14 或更高版本。预览版未经 Apple 公证，系统可能阻止打开。

打开 DD 后会自动检查更新。在工作台点「立即更新」即可查看进度，DD 会等导出完成后再安装并重新打开。Windows 0.3.3 及更早版本请先手动安装一次。从 0.3.4 升级时仍会看到旧版提示。

## 遇到问题

- [公开 Issues](https://github.com/REST-AI/OpenVUP-DD-Community/issues)适合可以用虚构数据复现的问题和功能建议。请先搜索相似报告。
- DD 0.4.0 起，应用内提交成功后如有显示，请复制并私下保存进度码。同步后可在[官网查询进度](https://openvup.app/feedback/#progress)，补充信息或评价处理结果。普通回执编号不能用于查询。

在应用内打开「反馈」，可以直接描述断音、卡顿或回看问题。也可以使用[反馈表单](https://openvup.app/feedback/#dd)。请注明版本、系统、复现步骤和发生时间。请勿上传登录凭据、Cookie、令牌或含有个人信息的日志。

## 从源码构建

每个版本对应一份经过审查的桌面源码快照。请在 Windows x64 上安装 Rust MSVC 工具链、Visual Studio C++ 构建工具、WebView2 和官方 Node.js 24.21.0。保留 Node.js 发行包的 LICENSE，或用 OPENVUP_NODE_LICENSE 指定该文件。Pulse 源码已包含在 vendor/pulse。在仓库根目录的 PowerShell 中运行以下命令，输出目录须尚不存在。

```powershell
pnpm -C web install --frozen-lockfile
pnpm -C desktop install --frozen-lockfile
pnpm -C web test
.\desktop\scripts\build-windows.ps1 -Community -TauriCliPath .\desktop\node_modules\.bin\tauri.cmd -OutputDirectory .\community
```

在 Apple Silicon Mac 上准备官方 Node.js 24.21.0 及其 LICENSE、Xcode 命令行工具和 Rust。安装 web 和 desktop 的锁定依赖后，运行 `pnpm -C desktop run build --bundles app` 生成本机应用。

自行分发修改版时，请替换 src-tauri 下的 updater.pub 和 tauri.conf.json 中的更新地址，并调整 src/update.rs 的下载来源限制。

## 许可

项目自有代码按 [GPL-3.0-only](LICENSE) 发布。第三方代码、字体、模型和其他资源保留各自的许可和署名。

## 参与项目

这里提供正式发行版所对应的桌面源码。查看[贡献指南](CONTRIBUTING.md)了解如何报告问题、提交补丁和验证修改。涉及账号、隐私或安全的问题请按[安全报告说明](SECURITY.md)私下联系维护者。

OpenVUP DD 是独立的非官方项目。请尊重平台规则和内容创作者的权利。
