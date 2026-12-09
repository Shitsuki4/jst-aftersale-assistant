; 聚水潭售后收货助手 Windows 安装程序 (Inno Setup 6)
; 特点：
;   1. 封装为独立桌面程序（内置 WebView2 窗口），不依赖外部浏览器。
;   2. 集成录像转码组件（FFmpeg）与桌面运行时（WebView2）。
;   3. 安装时自动检测当前环境：
;      - 若本机已有 FFmpeg（含参考「收货小助手」的共享 runtime\ffmpeg 或系统 PATH），自动取消勾选录像组件，仅安装本体！
;      - 若本机已有 WebView2 运行时，自动取消勾选 WebView2 组件，跳过安装！
;   4. 数据与录像保存在 %LOCALAPPDATA%\AfterSaleAssistant，升级/卸载绝不删除用户数据。

#ifndef AppDir
  #define AppDir "..\dist\AfterSaleAssistant"
#endif
#ifndef RuntimeDir
  #define RuntimeDir "..\installer\runtime"
#endif
#ifndef OutputDir
  #define OutputDir "..\dist\installer"
#endif
#ifndef AppVersion
  #define AppVersion "1.0.2"
#endif
#ifndef OutputBaseFilename
  #define OutputBaseFilename "AfterSaleAssistant-Setup-v" + AppVersion
#endif

[Setup]
AppId={{C94B7E1A-5B3E-4F92-8D47-6A2F1C9E8041}
AppName=聚水潭售后收货助手
AppVersion={#AppVersion}
AppVerName=聚水潭售后收货助手 v{#AppVersion}
AppPublisher=AfterSaleAssistant
DefaultDirName={localappdata}\Programs\AfterSaleAssistant
DefaultGroupName=聚水潭售后收货助手
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.19041
OutputDir={#OutputDir}
OutputBaseFilename={#OutputBaseFilename}
SetupIconFile=..\app\app.ico
UninstallDisplayIcon={app}\AfterSaleAssistant.exe
UninstallDisplayName=聚水潭售后收货助手
WizardStyle=modern
DisableWelcomePage=no
DisableProgramGroupPage=yes
Compression=lzma2/fast
SolidCompression=yes
CloseApplications=yes
AppMutex=Local\AfterSaleAssistantSingleInstance

[Languages]
#if FileExists(AddBackslash(CompilerPath) + "Languages\ChineseSimplified.isl")
Name: "chinesesimp"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"
#else
Name: "english"; MessagesFile: "compiler:Default.isl"
#endif

[Messages]
SetupWindowTitle=安装 - %1
ButtonBack=< 上一步(&B)
ButtonNext=下一步(&N) >
ButtonInstall=立即安装(&I)
ButtonFinish=完成(&F)
ButtonCancel=取消
WelcomeLabel1=欢迎使用 [name] 安装向导
WizardSelectDir=选择安装位置
SelectDirDesc=您想将 [name] 安装在什么位置？
SelectDirLabel3=安装程序将把 [name] 本体安装到以下文件夹：
WizardSelectComponents=选择安装组件（已按本机环境智能勾选）
SelectComponentsDesc=已检测到的运行组件已自动取消勾选，无需重复安装。
SelectComponentsLabel2=勾选要安装的组件，未勾选的组件将跳过（直接复用本机已有环境）：
WizardSelectTasks=选择附加任务
WizardReady=准备安装
ReadyLabel1=安装程序现已准备就绪，即将开始安装 [name]。
WizardInstalling=正在安装
InstallingLabel=正在安装 [name] 及所选组件，请稍候...
FinishedHeadingLabel=已完成 [name] 安装
FinishedLabel=安装程序已成功将 [name] 安装到您的电脑中。

[Types]
Name: "auto"; Description: "智能安装（按本机环境自动决定是否安装依赖组件）"; Flags: iscustom

[Components]
Name: "app"; Description: "聚水潭售后收货助手本体（独立桌面程序）"; Types: auto; Flags: fixed
#if FileExists(AddBackslash(RuntimeDir) + "ffmpeg\ffmpeg.exe")
Name: "ffmpeg"; Description: "FFmpeg 录像转码组件（将开箱录像自动封装为通用 MP4）"; Types: auto
#endif
#if FileExists(AddBackslash(RuntimeDir) + "MicrosoftEdgeWebview2Setup.exe")
Name: "webview2"; Description: "Microsoft Edge WebView2 桌面界面运行时"; Types: auto
#endif

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; Flags: checkedonce

[InstallDelete]
; 升级时清理旧版 PyInstaller 内部依赖目录，绝不触碰用户数据与录像目录
Type: filesandordirs; Name: "{app}\_internal"

[Files]
Source: "{#AppDir}\*"; DestDir: "{app}"; Excludes: "data\*,videos\*,webview2-profile\*"; Components: app; Flags: ignoreversion recursesubdirs createallsubdirs
#if FileExists(AddBackslash(RuntimeDir) + "ffmpeg\ffmpeg.exe")
Source: "{#RuntimeDir}\ffmpeg\*"; DestDir: "{localappdata}\AfterSaleAssistant\runtime\ffmpeg"; Components: ffmpeg; Flags: ignoreversion recursesubdirs createallsubdirs
#endif
#if FileExists(AddBackslash(RuntimeDir) + "MicrosoftEdgeWebview2Setup.exe")
Source: "{#RuntimeDir}\MicrosoftEdgeWebview2Setup.exe"; DestDir: "{tmp}"; Components: webview2; Flags: deleteafterinstall
#endif

[Icons]
Name: "{autoprograms}\聚水潭售后收货助手"; Filename: "{app}\AfterSaleAssistant.exe"; WorkingDir: "{app}"; IconFilename: "{app}\AfterSaleAssistant.exe"
Name: "{autodesktop}\聚水潭售后收货助手"; Filename: "{app}\AfterSaleAssistant.exe"; WorkingDir: "{app}"; IconFilename: "{app}\AfterSaleAssistant.exe"; Tasks: desktopicon

[Run]
#if FileExists(AddBackslash(RuntimeDir) + "MicrosoftEdgeWebview2Setup.exe")
Filename: "{tmp}\MicrosoftEdgeWebview2Setup.exe"; Parameters: "/silent /install"; Components: webview2; StatusMsg: "正在安装 Microsoft Edge WebView2 运行时..."; Flags: waituntilterminated
#endif
Filename: "{app}\AfterSaleAssistant.exe"; Description: "安装完成后立即启动 聚水潭售后收货助手"; Flags: nowait postinstall skipifsilent

[Code]
var
  HasExistingFFmpeg: Boolean;
  HasExistingWebView2: Boolean;
  FoundFFmpegPath: String;
  FoundWebView2Ver: String;

function FindInPath(FileName: String): String;
var
  PathEnv, Dir, Candidate: String;
  P: Integer;
begin
  Result := '';
  PathEnv := GetEnv('PATH');
  while PathEnv <> '' do
  begin
    P := Pos(';', PathEnv);
    if P > 0 then
    begin
      Dir := Trim(Copy(PathEnv, 1, P - 1));
      Delete(PathEnv, 1, P);
    end
    else
    begin
      Dir := Trim(PathEnv);
      PathEnv := '';
    end;
    if Dir <> '' then
    begin
      Candidate := AddBackslash(Dir) + FileName;
      if FileExists(Candidate) then
      begin
        Result := Candidate;
        Exit;
      end;
    end;
  end;
end;

function DetectFFmpeg(): String;
var
  LocalApp: String;
  Candidates: array[0..3] of String;
  I: Integer;
begin
  Result := '';
  LocalApp := ExpandConstant('{localappdata}');
  Candidates[0] := LocalApp + '\AfterSaleAssistant\runtime\ffmpeg\ffmpeg.exe';
  Candidates[1] := LocalApp + '\ReceivingAssistant\runtime\ffmpeg\ffmpeg.exe';
  Candidates[2] := LocalApp + '\Programs\ReceivingAssistant\runtime\ffmpeg\ffmpeg.exe';
  Candidates[3] := LocalApp + '\Programs\AfterSaleAssistant\runtime\ffmpeg\ffmpeg.exe';
  for I := 0 to 3 do
  begin
    if FileExists(Candidates[I]) then
    begin
      Result := Candidates[I];
      Exit;
    end;
  end;
  Result := FindInPath('ffmpeg.exe');
end;

function DetectWebView2(): String;
var
  Ver, LocalApp: String;
begin
  Result := '';
  if RegQueryStringValue(HKLM, 'SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', Ver) and (Ver <> '') and (Ver <> '0.0.0.0') then
  begin
    Result := Ver;
    Exit;
  end;
  if RegQueryStringValue(HKLM, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', Ver) and (Ver <> '') and (Ver <> '0.0.0.0') then
  begin
    Result := Ver;
    Exit;
  end;
  if RegQueryStringValue(HKCU, 'Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', Ver) and (Ver <> '') and (Ver <> '0.0.0.0') then
  begin
    Result := Ver;
    Exit;
  end;
  LocalApp := ExpandConstant('{localappdata}');
  if FileExists(LocalApp + '\ReceivingAssistant\runtime\webview2\msedgewebview2.exe') or
     FileExists(LocalApp + '\AfterSaleAssistant\runtime\webview2\msedgewebview2.exe') then
  begin
    Result := '共享离线运行时';
  end;
end;

function FindComponentIndex(Keyword: String): Integer;
var
  I: Integer;
begin
  Result := -1;
  for I := 0 to WizardForm.ComponentsList.Items.Count - 1 do
  begin
    if Pos(Keyword, WizardForm.ComponentsList.Items[I]) > 0 then
    begin
      Result := I;
      Exit;
    end;
  end;
end;

procedure InitializeWizard();
var
  Idx: Integer;
  Summary: String;
begin
  FoundFFmpegPath := DetectFFmpeg();
  HasExistingFFmpeg := (FoundFFmpegPath <> '');

  FoundWebView2Ver := DetectWebView2();
  HasExistingWebView2 := (FoundWebView2Ver <> '');

  Summary := '安装程序已自动检测当前电脑运行环境：' + #13#10 + #13#10;

  if HasExistingWebView2 then
  begin
    Summary := Summary + '  ✓ WebView2 桌面运行时：已安装（' + FoundWebView2Ver + '），自动跳过' + #13#10;
    Idx := FindComponentIndex('WebView2');
    if Idx >= 0 then
    begin
      WizardForm.ComponentsList.Checked[Idx] := False;
      WizardForm.ComponentsList.ItemCaption[Idx] := 'Microsoft Edge WebView2 运行时（已检测到，无需重复安装）';
    end;
  end
  else
    Summary := Summary + '  • WebView2 桌面运行时：未检测到，已自动勾选安装' + #13#10;

  if HasExistingFFmpeg then
  begin
    Summary := Summary + '  ✓ FFmpeg 录像组件：已检测到现有组件，自动跳过（仅安装本体）' + #13#10;
    Idx := FindComponentIndex('FFmpeg');
    if Idx >= 0 then
    begin
      WizardForm.ComponentsList.Checked[Idx] := False;
      WizardForm.ComponentsList.ItemCaption[Idx] := 'FFmpeg 录像转码组件（本机已存在，将直接复用）';
    end;
  end
  else
    Summary := Summary + '  • FFmpeg 录像组件：未检测到，已自动勾选随本体一并安装' + #13#10;

  Summary := Summary + #13#10 + '所有收货记录与录像保存在 %LOCALAPPDATA%\AfterSaleAssistant，升级不会丢失数据。';
  WizardForm.WelcomeLabel2.Caption := Summary;
end;
