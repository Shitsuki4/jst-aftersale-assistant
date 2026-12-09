# 聚水潭售后收货助手（独立桌面端）

参考 [jst-batch-inbound](https://github.com/Shitsuki4/jst-batch-inbound) 的登录机制、方向 C 卡片工作台 UI、独立桌面封装与开箱视频举证设计，基于聚水潭三方仓**售后扫描登记**真实接口开发。

当前版本：**v1.0.2**　·　[GitHub Releases 下载](https://github.com/Shitsuki4/jst-aftersale-assistant/releases)

- **独立桌面程序**：内置 WebView2 桌面窗口封装（`AfterSaleAssistant.exe`），**不依赖外部浏览器**。
- **智能安装包**：集成 FFmpeg 录像转码组件与 WebView2 运行时；安装时自动检测当前电脑环境，**如已存在录像/运行组件（包括已装过参考收货小助手的共享组件），自动跳过组件安装，仅安装程序本体**。

## 下载与安装

在 [Releases](https://github.com/Shitsuki4/jst-aftersale-assistant/releases) 下载（国内网络可直接使用右侧 **gh-proxy.com 镜像加速地址**，与官方文件完全一致，支持 `SHA256SUMS.txt` 校验）：

| 文件 | 适用场景 | 官方直链 | 国内加速（gh-proxy.com） |
| --- | --- | --- | --- |
| `AfterSaleAssistant-Setup-v1.0.2.exe` | **推荐**。智能环境检测安装包（集成 FFmpeg + WebView2，已有组件自动跳过仅装本体） | [下载](https://github.com/Shitsuki4/jst-aftersale-assistant/releases/download/v1.0.2/AfterSaleAssistant-Setup-v1.0.2.exe) | [加速下载](https://gh-proxy.com/https://github.com/Shitsuki4/jst-aftersale-assistant/releases/download/v1.0.2/AfterSaleAssistant-Setup-v1.0.2.exe) |
| `AfterSaleAssistant-Portable-v1.0.2.zip` | 免安装便携版（自动复用本机 FFmpeg 与 WebView2） | [下载](https://github.com/Shitsuki4/jst-aftersale-assistant/releases/download/v1.0.2/AfterSaleAssistant-Portable-v1.0.2.zip) | [加速下载](https://gh-proxy.com/https://github.com/Shitsuki4/jst-aftersale-assistant/releases/download/v1.0.2/AfterSaleAssistant-Portable-v1.0.2.zip) |
| `SHA256SUMS.txt` | SHA-256 校验值 | [查看](https://github.com/Shitsuki4/jst-aftersale-assistant/releases/download/v1.0.2/SHA256SUMS.txt) | [加速查看](https://gh-proxy.com/https://github.com/Shitsuki4/jst-aftersale-assistant/releases/download/v1.0.2/SHA256SUMS.txt) |

## 核心功能

1. **多方式登录 & 本机加密保持登录**
   - 账号密码登录（含图形验证码自动弹窗与刷新）
   - 短信验证码登录（含手机号后两位校验）
   - 浏览器 Cookie 导入（应对滑块 / 二次风控）
   - 记住账号 & Windows DPAPI 加密保持登录（最长 30 天，不保存密码，退出即清除）

2. **售后扫码收货工作台**
   - 三方仓收货商家 / 货主自由切换（支持「所有商家」跨货主匹配原单并自动切回对应货主）
   - 有信息件（自动匹配原单、多 SKU）与无信息件（扫 69 码 / 搜索选品多选添加）无缝衔接
   - 服务端全库 **69 码 / 主条码 / 辅助条码 / SKU** 精准反查（一码多品防误入）
   - 多品**正品数 / 次品数**独立调整与拆分入库
   - 空包扫码后点击**「登记空包（仅本地）」**，保存单号、备注和举证，不提交聚水潭入库。可在「收货记录与导出」筛选「空包（仅登记）」。
   - 一键 **「↺ 重置本单 (Esc)」**：扫错快递单号或误扫商品未入库时，一键清空并自动作废误录的未入库视频

3. **指令码入库（独立模块）**
   - 支持自定义指令条码（如 `RK-001`）绑定固定的 `[商品编码 × 正品数 / 次品数]`（支持单品或多品组合）
   - 支持「搜索并添加商品」弹窗与扫码添加，可勾选「扫到指令码后自动提交入库」
   - 内置标准 **Code 128B SVG 条码**与一键打印功能，贴在操作台一扫即用

4. **摄像头开箱视频举证 & 录像回看库**
   - 可拖动悬浮监控窗 + 实时烧录时间戳 / 快递单号 / 商家 / 原单号 / SKU 正次品水印
   - 扫单号自动切段开录，入库自动收尾保存；顶部状态栏、侧栏左下角与监控窗 3 处随时可**手动停止并保存录像**
   - 录像每 2.5 秒流式写盘防丢帧；本机有 FFmpeg 时后台自动转通用 MP4（微信/钉钉/售后申诉直接可播）
   - 支持拍照存证（PNG）、录像库搜索回放与 Excel (CSV) 流水导出

## 构建与打包

### 1. 本地构建独立 EXE 与安装包
```powershell
pip install -r requirements.txt
# 仅打包本体 EXE + 便携 ZIP
.\build.ps1 -Version "1.0.2"

# 下载并集成 FFmpeg + WebView2 组件，并调用 Inno Setup 6 编译智能安装包
.\build.ps1 -Version "1.0.2" -WithRuntime
```

### 2. GitHub Actions 自动编译发布
推送代码到 `main` 分支时，GitHub Actions 会构建 Windows 安装包和便携包，供下载构建产物。推送版本标签（例如 `v1.0.2`）时，工作流还会将安装包、便携包和 SHA-256 校验文件发布到 **GitHub Releases**。
