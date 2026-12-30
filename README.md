# OpenVUP DD

本版源码使用 pnpm 10.22.0。先用 `corepack enable pnpm` 启用命令，再按各目录的 pnpm-lock.yaml 安装依赖。

同时看多路 B 站直播，切换主听房间，回看和导出精彩片段。

[下载 OpenVUP DD](https://openvup.app/apps/dd/downloads/) · [更新日志](CHANGELOG.md) · [提交反馈](https://openvup.app/feedback/#dd)

## 安装与升级

Windows 版需要 64 位系统。旧的 32 位客户端停在 0.3.5，不会自动切换为 64 位版。Mac 社区预览版适用于搭载 Apple Silicon 的 Mac，需要 macOS 14 或更高版本。预览版未经 Apple 公证，系统可能阻止打开。

打开 DD 后会自动检查更新。在工作台点「立即更新」即可查看进度，DD 会等导出完成后再安装并重新打开。Windows 0.3.3 及更早版本请先手动安装一次。从 0.3.4 升级时仍会看到旧版提示。

在发送栏选择房间、表情或常用词句。普通弹幕和房间表情在已授权账号下可以真实发送。打开礼物或醒目留言（SC）面板可查看目标直播间的礼物、背包或留言档位。桌面主窗口通过本机 B 站登录态读取余额和可用范围。切换观看焦点不会改变消费目标。网页或登录失效时，无法读取的内容会显示原因。

**桌面主窗口的礼物和醒目留言会真实消费。** 核对账号、主播、房号、数量或留言和实付金额后，每笔还需在系统弹窗中确认。背包仅消耗选中的批次，库存不足不会补买。特殊收件或互动玩法请在 B 站操作。

遇到待核对的订单，请先查看原回执，并在哔哩哔哩 App 的「我的直播 → 消费记录」核对。DD 不会自动重发。平台未返回订单号时，DD 无法通过房间广播或余额判断扣费，重启后仍会阻止该账号在该房间重复提交同类订单。查看官方说明不会自动解除限制。

## 指定 UID 高亮

在「观看控制 → 弹幕」添加 UID 后，即使暂无昵称，也会按 UID 盯防。名单、全局速查和跨房轨迹会复用同一账号保存在本机的昵称。公开昵称不代表本次会话有发言、进房或消费记录。

导入名单不会批量查询公开昵称。若名单里没有昵称，可点该行的「核对公开昵称」，单独向 B 站查询此 UID 的公开主播资料。没有直播间的用户也能加入盯防。

## 遇到问题

Windows 和 macOS 未设置代理时可以直接使用。如果本机代理随系统启动，DD 会短暂等待。需要手动启动代理时，请等代理就绪后选「否」或「保留原设置」。

启动提示中选择本次直连，或退出后加上 `--direct` 参数启动，仅对这次运行生效。Windows 包括登录、播放、弹幕和更新。macOS 的原生接口、更新和后台服务可直连，登录窗口和视频仍跟随系统。DD 不修改系统设置，也不会关闭 VPN。

启动时已授权的账号若无法核验，请先确认代理已能访问 B 站，再重新打开 DD。macOS 选择本次直连后，DD 可直接核验已授权的账号。登录窗口、关注列表和视频仍使用系统网络，代理端口可连接时也可能因无法转发请求而失败。

系统代理和环境变量可能指向不同端口。房间查询连接失败后，DD 会复查本机代理，必要时通过它向受影响的 B 站接口发出不带账号的 HTTPS 探测请求。连续失败并经你同意，后续房间查询可暂时直连该接口，代理恢复后自动切回。若账号接口也在你同意的范围内，房间查询所需的登录态核验也可临时直连。核验失败时，请恢复系统代理后重试。运行中的选择不会改变登录窗口、播放、发送弹幕和更新的连接方式。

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
