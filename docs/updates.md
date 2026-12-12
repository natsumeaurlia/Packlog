# バージョン表示とワンクリック更新

プロジェクトのサイドバー下部で稼働版を、右上のユーザーメニューで開いている画面の版を確認できます。「コピー」で両方の版、ビルド ID、配布種別をコピーできます。更新後も作業中のタブはそのままです。入力を保存してから再読み込みしてください。

ワンクリック更新は任意です。初期状態では配布元を自動照会しません。接続した場合も配備の開始には登録したスペース管理者のクリックが必要です。案内は管理者ごとに各版につき一度だけです。×で閉じたら、版番号かユーザーメニューから **組織設定 → バージョンと更新** を開いてください。全プロジェクトが対象です。

## 対象となる版

- 公式の npm 配布物から稼働させた単一の Worker と、同じメジャー・マイナーの新しい安定版が対象です。リリース担当者が旧画面からの保存とデータ形式の互換性を確認し、リポジトリ変数 `TASKLOG_PATCH_RANGE` に更新元と更新先を `3.2.0..3.2.1` の形式で指定した組み合わせだけを許可します。指定はリリースの前に行います。
- 公式の [Release ワークフロー](../.github/workflows/release.yml) は npm 公開を有効にしたとき、公開済みファイルと手元のアーカイブを照合し、証明付きの `update.json` を公開します。更新元にもこのファイルが必要です。機能の初回導入、DB 変更を伴う版、独自ビルド、fork は [手動更新](../README.md#新しい版への更新) を使ってください。
- 確認では GitHub の直近 100 件の正式リリースから同じ系列の最新パッチを選びます。証明・タグ・ビルド・npm の SHA-512・移行 SQL・実 DB の適用記録・既存リソースを照合します。自動経路では Worker の新規作成、DB 移行、手元の CLI や MCP の更新は行いません。

## 運用者の初期設定

先に検証環境で一連の操作を確認してください。1 環境ごとに専用の非公開 GitHub リポジトリを作ります。環境の所有者だけに書き込みを許可し、同じ Worker を配備する別の自動処理は停止します。セルフホスト環境の登録先は自分の D1 と運用リポジトリです。

1. 更新機能を含む公式版を通常の手順で配備します。D1 に `0017_app_updates.sql` が適用されていることを確認します。
2. 専用リポジトリの main に [テンプレート](./tasklog-update.yml) を `.github/workflows/tasklog-update.yml` として置きます。次の値を Actions に設定します。

| 種別     | 名前                                     | 値                                                                            |
| -------- | ---------------------------------------- | ----------------------------------------------------------------------------- |
| Secret   | `CLOUDFLARE_API_TOKEN`                   | 対象アカウントの Workers Scripts と D1 を更新できる運用者用トークン           |
| Variable | `CLOUDFLARE_ACCOUNT_ID`                  | 対象アカウントの ID                                                           |
| Variable | `TASKLOG_WORKER` / `TASKLOG_ORIGIN`      | Worker 名と、末尾にスラッシュのない HTTPS オリジン                            |
| Variable | `TASKLOG_DATABASE_ID` / `TASKLOG_BUCKET` | DB の ID と STORAGE のバケット名                                              |
| Variable | `TASKLOG_JURISDICTION`                   | R2 バケットの jurisdiction。未指定なら空欄                                    |
| Variable | `UPDATER_VERSION` / `UPDATER_INTEGRITY`  | 運用者が選んだ固定版の番号（v なし）と検証済みの `update.json` の `integrity` |

更新ツールはこの 2 変数で固定されます。公式のタグのコミットを照合し、次のように[証明を検証](https://cli.github.com/manual/gh_attestation_verify)してから値を登録します。

```sh
repo=natsumeaurlia/Tasklog
tag="v$UPDATER_VERSION"
gh release download "$tag" --repo "$repo" --pattern update.json
gh attestation verify update.json --repo "$repo" \
  --signer-workflow "$repo/.github/workflows/release.yml" \
  --source-ref refs/heads/main --source-digest "$(gh api "repos/$repo/commits/$tag" --jq .sha)"
```

3. Worker の変数 `UPDATE_REPOSITORY` に専用リポジトリの `owner/name` を、シークレット `UPDATE_DISPATCH_TOKEN` にそのリポジトリだけを対象とする [Actions 書き込み権限](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event) のトークンを設定します。通常の GitHub 連携用トークンとは別にします。Cloudflare の配備用トークンは CI だけが保持します。
4. 変数設定後、Cloudflare で 100% 配信中の Worker バージョン ID、実 URL の `/api/health` の `build.buildId` と `distribution: official`、対象管理者の内部 ID を確認します。次の例の値を差し替え、対象 D1 に登録します。

```sql
SELECT id, user_id FROM users WHERE role='admin' AND status='active';
INSERT INTO update_install (id,worker_version,build_id) VALUES (1,'<worker-version-id>','<build-id>');
INSERT INTO update_operators (user_id) VALUES (<admin-id>);
```

5. 専用リポジトリで `job_id` を空欄にして手動実行します。以後は 1 日 1 回、自動で確認します。`--check` は候補と確認結果だけを D1 に記録します。候補の期限は 36 時間です。権限を取り消す場合は `DELETE FROM update_operators WHERE user_id = <admin-id>` を実行します。

## 失敗時の確認

実行申請は 30 分間有効です。受付時、CI 開始時、配信切替直前にログインセッションと権限を確認します。起動要求がタイムアウトした場合も同じ申請を二重配備しません。CI は切替後、配信先、ヘルスチェック、DB 読み取り、HTML と JS を最大 3 回確認します。新しい版だけが稼働し、3 回とも異常を確認でき、移行履歴も変わっていない場合だけ直前の Worker に一度戻して確認します。D1 と R2 は復元しません。

「確認中」や長時間変化のない処理は再実行せず、専用リポジトリの実行履歴と D1 の `update_jobs`（`run_id`、`source_worker`、`target_worker`、`status`）、実際の配信先を照合します。未完了の申請がある間は次の更新を止めます。実行が終了し、実際の版と動作を確認できた場合に限り、該当 ID の行を運用者が修正します。切替前なら `failed`、元に戻した場合は `restored`、対象版が正常に動作している場合のみ `done` とします。`done` への変更時に登録版も更新されます。失敗した同一候補は再配備できません。手動で版を変えた場合は、未完了の申請がないことを確認してから登録版とビルド ID を更新し、候補をクリアして再確認します。
