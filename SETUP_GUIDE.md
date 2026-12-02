# StudioBridge 導入・利用ガイド

> **Node.js や npm などの開発環境は一切不要です。**
> Roblox Creator Store のプラグインと、PowerShell 1行の CLI/MCP 導入だけで利用できます。

---

## 1. プラグインのインストール（Roblox Studio 側）

Roblox Creator Store から **「Install in Studio」** をクリックするだけで完了です：
👉 **[StudioBridge - Roblox Creator Store](https://create.roblox.com/store/asset/104187612371514)**

初回のみ、Roblox Studio の対象プレイスで **Home → Game Settings → Security → Allow HTTP Requests** を **ON** にして保存してください。

---

## 2. サーバー / CLI / MCP のインストール（Windows 側）

PowerShell を開いて、以下の **1行を貼り付けて Enter** するだけです：

```powershell
irm https://raw.githubusercontent.com/kaji11-jp/StudioBridge/main/install.ps1 | iex
```

`studiobridge.exe` が `%LOCALAPPDATA%\Programs\StudioBridge` に配置され、`PATH` も自動で通ります。

---

## 3. 使い方

### A. コンソールから使う（通常モード）

作業したいプロジェクトフォルダで以下を実行します：

```powershell
studiobridge start
```

そのあと Roblox Studio 側の **StudioBridge** パネルで **「Connect」** をクリックし、初回のみ **「Pull from Studio (Export to Local)」** を押せば双方向同期が始まります。

接続状態や `sourcemap.json` の整合性を確認したいときは：

```powershell
studiobridge doctor
```

---

### B. AI エージェントから使う（MCP サーバーモード）

Antigravity・Claude Code・Codex などの MCP 対応クライアントに以下を登録すると、AI エージェントが直接同期サーバーを起動したり、Roblox Studio のログ（`output.log`）・ツリー（`tree.txt`）・`sourcemap.json` を取得できるようになります。

```json
{
  "mcpServers": {
    "studiobridge": {
      "command": "studiobridge",
      "args": ["mcp", "--dir", "C:\\path\\to\\your-roblox-project", "--autostart"]
    }
  }
}
```

#### 提供される MCP ツール
- `studiobridge_status`: サーバー疎通・Studio 接続状態・`sourcemap.json` 診断
- `studiobridge_start_sync` / `studiobridge_stop_sync`: 同期サーバーの起動・停止
- `studiobridge_get_logs` / `studiobridge_clear_logs`: Studio コンソールログ取得（`tail`, `level` フィルタ対応）・クリア
- `studiobridge_get_tree`: Studio DataModel ツリー取得（`maxDepth`, `maxLines`, `summary` 対応）
- `studiobridge_get_sourcemap`: Rojo 互換 `sourcemap.json` の取得

---

## 4. StudioBridge の同期ルール（抜粋）

- すべてのスクリプトは **`.luau` に統一** されます（`default.project.json` や `.meta.json` は不要）。
- `StarterPlayerScripts` / `StarterCharacterScripts` は Roblox 階層通り `StarterPlayer/` 配下に同期されます。
- `Modules` / `Libs` フォルダ配下は自動で `ModuleScript` になります。ファイル 1 行目に `--!server` / `--!client` / `--!module` を書くと種別を明示できます。
