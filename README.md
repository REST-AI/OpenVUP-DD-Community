<h1 align="center">
  <a href="https://github.com/REST-AI/OpenVUP-DD-Community/releases/latest"><img src="./web/public/dd-logo.svg" width="84" height="84" alt="在 GitHub 查看最新发行版"></a><br>
  OpenVUP DD
</h1>

<p align="center"><strong>一屏看多路 B 站直播，想听谁就点谁。</strong></p>

<p align="center">
  <a href="https://github.com/REST-AI/OpenVUP-DD-Community/releases/latest"><img height="19" src="https://img.shields.io/github/v/release/REST-AI/OpenVUP-DD-Community?label=&amp;logo=github&amp;logoColor=white&amp;labelColor=253349&amp;color=1175d1" alt="GitHub 最新发行版"></a>
  <a href="https://github.com/REST-AI/OpenVUP-DD-Community/releases/latest"><img height="19" src="https://img.shields.io/badge/Windows-x64-1175d1?labelColor=253349&amp;logo=data:image/svg%2Bxml%3Bbase64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyMSAyMSI%2BPHBhdGggZmlsbD0id2hpdGUiIGQ9Ik0wIDBoMTB2MTBIMHpNMTEgMGgxMHYxMEgxMXpNMCAxMWgxMHYxMEgwek0xMSAxMWgxMHYxMEgxMXoiLz48L3N2Zz4%3D" alt="Windows x64 安装包"></a>
  <a href="https://github.com/REST-AI/OpenVUP-DD-Community/releases/latest"><img height="19" src="https://img.shields.io/badge/macOS-arm64-1175d1?logo=apple&amp;logoColor=white&amp;labelColor=253349" alt="macOS 社区预览版，适用于 Apple Silicon"></a>
</p>

<p align="center">
  <a href="https://github.com/REST-AI/OpenVUP-DD-Community/releases/latest"><strong>GitHub Releases</strong></a> ·
  <a href="#从源码构建">自行构建</a> ·
  <a href="CHANGELOG.md">更新日志</a>
</p>

<p align="center">
  <a href="https://github.com/REST-AI/OpenVUP-DD-Community/releases/latest" title="在 GitHub Releases 获取安装包和源码">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://openvup.app/images/dd/rehearsal-dark.webp">
      <img src="https://openvup.app/images/dd/rehearsal-light.webp" width="100%" alt="OpenVUP DD 四路联动彩排。点击前往 GitHub Releases 获取安装包和源码。">
    </picture>
  </a>
  <br>
  <sub>
    <a href="https://github.com/REST-AI/OpenVUP-DD-Community/issues">GitHub Issues</a> ·
    <a href="CONTRIBUTING.md">贡献指南</a> ·
    <a href="https://openvup.app/apps/dd/">项目官网</a> ·
    <a href="https://openvup.app/feedback/#dd">私密反馈</a>
  </sub>
</p>

## 看一场联动

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://openvup.app/dd/optics-dark.webp">
  <img align="right" width="22%" src="https://openvup.app/dd/optics-light.webp" alt="">
</picture>

### 同时看两边的反应

点「添加直播源」，搜索主播名，或粘贴房号、直播间链接。勾选多位主播后点「批量添加」。常看的主播还可以设为「开播自动加入」。

按住 <kbd>Ctrl</kbd>（Mac 上用 <kbd>⌘</kbd>）点选两路，再点「同屏聚焦」。拖动分隔线调整比例，按 <kbd>Esc</kbd> 回到平铺。<br clear="right">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://openvup.app/dd/mixer-dark.webp">
  <img align="right" width="22%" src="https://openvup.app/dd/mixer-light.webp" alt="">
</picture>

### 主唱在左，和声在右

在「观看控制 → 声音」里点「开启声音」，选择「跟随焦点」。聊天时，点一下画面就能切换主听。

合唱开始时，切到「多路混音」，勾选两路。把主唱的声道设为左，和声设为右，再分别调节音量。<br clear="right">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://openvup.app/dd/tape-dark.webp">
  <img align="right" width="22%" src="https://openvup.app/dd/tape-light.webp" alt="">
</picture>

### 把副歌剪下来

回看和快切需要本机安装 FFmpeg 和 ffprobe。在观看墙按 <kbd>C</kbd>，可以标记刚才的片段，最长 30 秒。**没有缓冲时只记录时间。**

在「工坊」按 <kbd>C</kbd> 打开快切，用 <kbd>I</kbd> 和 <kbd>O</kbd> 选起止点。两路都有这段缓冲时，可以并排导出。成片只保留主路声音，不包含看播时的混音。<br clear="right">

## 安装与升级

在 [GitHub Releases](https://github.com/REST-AI/OpenVUP-DD-Community/releases/latest) 的 **Assets** 中选择安装包，也可以下载同版源码[自行构建](#从源码构建)。

| 平台 | 安装包与系统要求 |
| --- | --- |
| **Windows** | 选择 `.exe` 安装包。仅支持 64 位系统，安装时请保持联网，以便安装 WebView2。 |
| **macOS** | 选择 `.dmg` 安装包。需要 Apple Silicon 芯片和 macOS 14 或更高版本。社区预览版未经 Apple 公证，系统可能阻止打开。 |

DD 启动时会检查更新。在工作台点「立即更新」可查看进度。如果正在导出视频，DD 会等导出完成再安装并重新打开。

<details>
<summary>从旧版 Windows 客户端升级</summary>

32 位版停留在 0.3.5，不会自动切换到 64 位版。确认系统为 64 位后，请手动下载安装。Windows 0.3.3 及更早版本也需要手动安装一次。从 0.3.4 升级时仍会看到旧版提示。

</details>

## 弹幕与互动

- **看弹幕**　按 <kbd>D</kbd> 开关滚动弹幕。开启「合并同房间重复弹幕」后，短时间内重复的消息会合成一条，按房间计数。
- **发弹幕**　授权 B 站账号后，按 <kbd>/</kbd> 打开发送栏，选好房间再发送文字、常用词句或房间表情。

<details>
<summary>指定 UID 高亮与跨房速查</summary>

在「观看控制 → 弹幕」添加 UID。即使对方没有直播间，或你不知道对方的昵称，也能按 UID 高亮。导入名单不会批量查询。缺少昵称或头像时，点该行的「核对公开昵称」或「补全头像」，可以向 B 站单独查询这个 UID 的公开主播资料。

名单、全局速查和 UID 轨迹会按 UID 显示已知的昵称和头像。没有互动记录时，轨迹仍为空。即使房间已移出观看墙，也可以在全局速查中输入 `SC 房间:北岸电台`，按本次会话记录的主播名查找醒目留言。查看记录不会重新加入房间。

</details>

> [!WARNING]
> **桌面主窗口的付费礼物和醒目留言会真实消费。** 先核对账号、主播、房号、数量与金额。背包礼物和总价低于 100 元的礼物点「赠送」即提交。总价达到 100 元时，须在 3 秒内再点一次确认。醒目留言点「核对发送」后，在展开的面板核对金额和付款账号，点「确认支付」才会提交。背包只扣所选批次，库存不足不会补买。盲盒按购买价支付，奖品面值以开箱结果为准。特殊收件或互动玩法请在 B 站操作。 礼物面板默认跟随观看焦点，可手动固定主播。

<details>
<summary>礼物、背包和待核对的订单</summary>

桌面主窗口使用本机 B 站登录状态读取目标房间的礼物、背包、留言档位及余额。网页端或登录失效时，无法读取的内容会显示原因。背包仅消耗选中的批次，库存不足不会自动补买。特殊收件或互动玩法请在 B 站操作。

订单显示「待核对」时，请先查看原回执，再到哔哩哔哩 App 的「我的直播 → 消费记录」核对。DD 不会自动重发。

平台未返回订单号时，DD 无法凭房间广播或余额判断是否扣费。即使重启，DD 仍会阻止同一账号在该房间重复提交同类订单。查看官方说明不会自动解除限制。

</details>

## 遇到问题

- **公开讨论**　先搜索 [GitHub Issues](https://github.com/REST-AI/OpenVUP-DD-Community/issues)。欢迎提出功能建议，或用虚构数据说明如何复现问题。
- **私密反馈**　在 DD 打开「反馈」或填写[官网表单](https://openvup.app/feedback/#dd)。请附版本、系统、发生时间和复现步骤。涉及账号、隐私或安全时，请按[安全报告说明](SECURITY.md)私下联系。
- **查询进度**　从 DD 0.4.0 起，应用内提交成功后如果显示**进度码**，请私下保存。同步后可在[进度页](https://openvup.app/feedback/#progress)查看回复、补充信息或评价。普通回执编号不能用于查询。

请勿公开进度码，也不要提交登录凭据、Cookie、令牌或含个人信息的日志。

<details>
<summary>启动时连不上 B 站，或已授权账号无法核验</summary>

未配置代理时可以直接使用。代理随系统启动时，DD 会短暂等待。手动启动代理时，请等它就绪后选「否」或「保留原设置」。已授权账号无法核验时，先确认代理能访问 B 站，再重新打开 DD。端口可连接也可能无法转发请求。

在启动提示中选择「本次直连」，或退出后加 `--direct` 参数启动。选择仅对本次运行生效，不修改系统设置，也不会关闭 VPN。

- **Windows** 的登录、播放、弹幕和更新均可直连。
- **macOS** 的原生接口、已授权账号核验、更新和后台服务可直连。登录窗口、关注列表和视频仍使用系统网络。

</details>

<details>
<summary>使用中查询房间失败，DD 为什么询问是否直连？</summary>

系统代理和环境变量可能指向不同端口。查询失败时，DD 会复查本机代理，必要时通过它向受影响的 B 站接口发出不带账号的 HTTPS 探测请求。

连续失败并经你同意后，后续房间查询可暂时直连该接口。代理恢复后自动切回。若你也同意账号接口直连，房间查询所需的登录态核验可临时直连。核验失败时，请恢复系统代理后重试。

这项选择不会改变登录窗口、播放、发送弹幕或更新的连接方式。

</details>

## 从源码构建

在 [GitHub Releases](https://github.com/REST-AI/OpenVUP-DD-Community/releases) 选定版本，从 **Assets** 下载 `OpenVUP-DD-<版本号>-source.zip`。这份经过审查的源码快照已包含 [Pulse](vendor/pulse)。

<details>
<summary>展开 Windows 和 macOS 构建步骤</summary>

两端均使用官方 Node.js **24.21.0** 和 pnpm **10.22.0**。保留 Node.js 发行包的 `LICENSE`，或用 `OPENVUP_NODE_LICENSE` 指定该文件。

解压源码包，进入包含 `web` 和 `desktop` 的目录，运行以下命令。

```sh
corepack enable pnpm
pnpm -C web install --frozen-lockfile
pnpm -C desktop install --frozen-lockfile
pnpm -C web test
```

**Windows x64** 需安装 Rust MSVC 工具链、Visual Studio C++ 构建工具和 WebView2。在 PowerShell 中运行，输出目录须尚不存在。

```powershell
.\desktop\scripts\build-windows.ps1 -Community `
  -TauriCliPath .\desktop\node_modules\.bin\tauri.cmd `
  -OutputDirectory .\community
```

**Apple Silicon Mac** 需安装 Xcode 命令行工具和 Rust。运行以下命令生成本机应用。

```sh
pnpm -C desktop run build --bundles app
```

自行分发修改版时，请将 [updater.pub](desktop/src-tauri/updater.pub) 换成自己的更新公钥，修改 [tauri.conf.json](desktop/src-tauri/tauri.conf.json) 中的更新地址，并调整 [update.rs](desktop/src-tauri/src/update.rs) 的下载来源限制。

</details>

提交补丁前请阅读[贡献指南](CONTRIBUTING.md)。

## 许可

项目自有代码按 [GPL-3.0-only](LICENSE) 发布。第三方代码、字体、模型和其他资源保留各自的许可和署名。

OpenVUP DD 是独立的非官方项目。请尊重平台规则和内容创作者的权利。
