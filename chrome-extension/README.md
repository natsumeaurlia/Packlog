# Packlog Backlog Exporter (Chrome 拡張機能 / Manifest V3)

Backlog には全プロジェクト・全課題・全コメント・全Wiki・親子課題構造をまとめてエクスポートする標準機能がないため、**Packlog 同梱の公式 Chrome 拡張機能** を用意しています。

Backlog に対しては **完全読取専用（GETのみ）** で動作するため、移行元のプロジェクトデータに影響を与えることは一切ありません。

## インストール手順（Chrome / Edge / Brave / Ego Lite）

1. リポジトリ直下で `bun install` と `bun run build:extension` を実行する（`src/*.ts` を `dist/*.js` へビルド）
2. ブラウザで `chrome://extensions` を開く
3. 右上の **デベロッパーモード** を ON にする
4. **パッケージ化されていない拡張機能を読み込む** をクリック
5. この `chrome-extension/` フォルダを選択

ビルドせずに使う場合は、[Releases](https://github.com/natsumeaurlia/Packlog/releases) の `packlog-chrome-extension-vX.Y.Z.zip` を展開し、手順 2〜4 のあとで展開したフォルダを選択します。

ソースを変更したら `bun run build:extension` を再実行し、`chrome://extensions` で拡張機能を再読み込みします。

## 使い方

1. 普段使っている Backlog（`*.backlog.com` / `*.backlog.jp`）を開いた状態で、拡張機能アイコンをクリック（ドメインと現在のプロジェクトが自動入力されます）
2. **取得ページを開く** をクリックして Backlog の個人設定から API キーを発行・入力
3. **プロジェクト一覧を読み込む** をクリックし、移行したいプロジェクトを選択（複数一括選択OK）
4. 次のどちらかを選択:
   - **📥 JSONダウンロード**: `packlog-export.json` としてローカル保存（Packlog の `プロジェクト設定 → Backlog移行・出力` からインポート可能）
   - **🚀 Packlogへ直接移行**: セルフホストした Packlog の URL と、Packlog の `個人設定 → APIの設定` で登録した `pk_...` キーを入力して1クリック直接移行（キーがなければ同じ画面の「新しいAPIキーを発行」で登録します）
