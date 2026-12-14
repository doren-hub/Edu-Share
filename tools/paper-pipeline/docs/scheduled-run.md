# 定期実行と枠確認・自動補充の手順書

macOS の launchd を使って `paper-pipeline` を定期実行（例: 1 時間ごと）し、NotebookLM の利用枠が空いている時間を活用して自動的に論文処理と inbox 補充を進めるための手順書です。

---

## 1. 全体の動作フロー

定期実行スクリプト（`scripts/scheduled-run.sh`）は、起動されると次の順序で安全に判断を行います。すべての判断ロジックは TypeScript CLI（`npm run scheduled-decide`）により一元的に行われ、単体テストで保証されています。

1. **二重起動の防止（ロック取得と原子的一掃）**
   - ロックディレクトリ（既定 `/tmp/paper-pipeline-scheduled-run.lock`）をアトミックに取得します。
   - すでに別のスクリプトが動いている場合は何もせず終了します。古いプロセスがクラッシュ等で残した stale lock は `mv` による原子的退避を経て安全に回収されます。
   - SIGTERM / SIGINT で終了するときは、中断を記録してからロックを解除し、終了コード 143 / 130 を返します。
2. **定期実行の判定（`npm run scheduled-decide`）**
   - **プロセス確認**: パイプラインの Node プロセス（`orchestrate`, `cli`, `fill-inbox-cli`）または専用プロファイル（`.chrome-profile` / `CHROME_USER_DATA_DIR`）の Chrome が実行中かを調べ、動いていればスキップ（終了コード 10）。専用プロファイルは同時に 1 つしか開けません。
   - **利用枠確認**: `src/notebook-quota.ts` により taskdesk または利用量ボードの利用量データを確認します。短期枠がしきい値（既定 85% 超、`NOTEBOOK_SHORT_STOP_PERCENT`）または週枠の上限（既定 100%、`NOTEBOOK_WEEKLY_STOP_PERCENT`）に達している場合は一時停止スキップ（終了コード 11: `EXIT_QUOTA`）。利用量データが読めない場合も安全側に倒してスキップ（終了コード 12: `EXIT_QUOTA_UNAVAILABLE`）。
   - **inbox 件数確認**: inbox 内の PDF のうち、打ち切り済み（`state.json` の `giveUp`）を除いた処理可能な論文の件数を確認します。inbox が未設定または読み込めない場合も安全側に倒してスキップ（終了コード 13）。
3. **inbox の未処理論文補充**
   - inbox 内の処理可能な論文数が設定値（既定 5 件、環境変数 `INBOX_MIN_PAPERS`）より少なければ、`npm run fill-inbox` を実行してライブラリから未処理論文を補充します。
   - 補充しても処理できる論文が増えず、inbox にある論文がすべて打ち切り済みのときは、状態ファイルを `stopped`（`all_given_up`）として通知し、空回りを知らせます。再開する場合は `--retry-given-up` を付けて実行してください。
   - macOS のアクセス権限不足（`EPERM`、`-1743`）により補充元を読み込めない場合、`fill-inbox` は終了コード 17 で終了し、スクリプトは警告を出します。inbox が空で補充もできなかった回は、何もしないまま正常終了（終了コード 0）で空回りするのを防ぐため、パイプラインを実行せずその終了コード（権限エラー時は 17、その他失敗時はその終了コード）で安全に処理を終了します。既定の動作や既存の終了コード（11、12、15、16）の意味は変わりません。
4. **パイプラインの実行**
   - `npm start -- --headless --exit-on-quota` を実行します。
   - 枠が尽きるか進められる作業がなくなると、`--exit-on-quota` によりリセットを待たずにきりのいいところで終了し、次回の定期実行に備えます。
   - 進められる作業がなく生成待ちだけが一定時間（既定 60 分、`--max-waiting-minutes` または環境変数 `PAPER_MAX_WAITING_MINUTES` で変更可）続いた場合も、きりのいいところで終了コード 16（`EXIT_WAITING_TIMEOUT`）で終了し、次回の定期実行で続きから進みます。
   - ログインや追加確認が必要になった場合は、案内タブ付きの Chrome を開いて最大 15 分待ちます。完了するとヘッドレスに戻って処理を続けます。


### 状態ファイルと通知

定期実行はロックを取得した回の終了時に `~/.local/share/paper-pipeline/status.json` を原子的に置き換えます。同じロックを使用中の回がある場合、後から来た回は公開状態を更新せずに終了します。ログイン待ちの場合は対象サービスを表示し、期限切れでも論文の失敗や打ち切りには数えません。

| フィールド | 値 |
| --- | --- |
| `schema_version` | `1` |
| `generated_at` | JSON を更新した時刻。時刻はすべて UTC の ISO 8601 |
| `last_run_started_at`, `last_run_finished_at` | 直近の定期実行の開始と終了。未実行なら `null` |
| `result` | `ok`（論文完了あり）、`idle`（完了なし）、`skipped`（実行見送り）、`stopped`（停止または要確認） |
| `reason` | 下記の機械判定用コード |
| `service` | ログインが必要な対象。`SciSpace`、`NotebookLM`、`EduShare`、`Google`、対象不明または対象外なら `null` |
| `message`, `next_action` | 日本語の状態と対応方法。対応がなければ `next_action` は `null` |
| `completed`, `failed`, `gave_up` | その回の完了、打ち切り以外の失敗、新規打ち切りの件数 |
| `consecutive_no_progress` | 適格な入力があり完了 0 件だったパイプライン実行の連続回数。生成待ち終了も含み、スキップやサービス停止は加算しません。完了または適格な入力がない回でリセットします |
| `inbox_count` | その回で確認した処理対象の件数。パイプライン開始前に終了した場合は事前判定で確認できた PDF 件数 |
| `since`, `incident_id` | 停止を検知した時刻と UUID。同じ原因・サービスで停止が続く間は同じ値。別の原因・サービスで停止した場合、または見送りや待機の後に停止した場合は新しい値。`ok`（および `run_too_long` 後に `idle` / `skipped` で終了した場合）は `null` |
| `notified_incident_id`, `notified_at`, `notify_error`, `pending_notification` | 通知の送信結果（既存の `schema_version: 1` に後方互換で追加）。送信に成功した `incident_id` と時刻、直近の送信失敗理由、未送信のまま再送待ちになっている通知内容。通知が無効（`off` または macOS 以外）の場合は失敗にせず再送もしません |
| `log_path` | 定期実行ログのローカルパス。ホームは `~` に短縮 |

`reason` の値は次のとおりです。

- `completed`、`inbox_empty`、`pending`、`dry_run`、`already_running`、`awaiting_first_run`
- `login_required`、`scispace_folder_unavailable`、`edushare_unreachable`、`quota`、`all_given_up`、`repeated_failure`、`no_progress`、`crashed`、`interrupted`、`not_running`、`run_too_long`
- `quota_unavailable`、`inbox_error`、`process_check_error`、`fill_permission`

`repeated_failure` と `no_progress` の使い分け:
- `repeated_failure`: **1 回の実行の中**で、同じ段階・同じ種類の失敗が**別々の論文で**連続 N 件（既定 3、環境変数 `PAPER_PIPELINE_REPEATED_FAILURE_COUNT`）続いたときに、その場で残りの論文を止めて通知します（画面変更やサイト側の一時障害など、論文固有ではない原因の早期検知用）。最初の N−1 件は通常の再試行カウンタ（メモリ上の `track.retries`）を 1 回ずつ進めますが、N 件目の契機では `track.retries` を進めずに即停止するため、`failed`・`gave_up`・`giveUp`（打ち切り）には数えません（1 本の論文だけが同じ原因で繰り返し失敗した場合は、別々の論文ではないため通常の再試行・打ち切りとして扱います）。通知には段階・種類と最後の失敗記録の場所（`/failures/`）を含めます。
- `no_progress`: **実行をまたいで**、適格な入力があり完了 0 件だったパイプライン実行が連続 M 回（既定 3、環境変数 `PAPER_PIPELINE_NO_PROGRESS_RUNS`）続いたときに通知します。

macOS では停止時と `ok` に回復した時に、停止 1 件につきそれぞれ 1 回通知します。`PAPER_PIPELINE_NTFY_URL`（または macOS キーチェーン）を設定すると、macOS 通知に加えてスマートフォン向けのプッシュ通知（[ntfy](https://ntfy.sh)）も送信します（停止は `Priority: high`、回復は `Priority: default`）。

- **送信成功の判定**: プッシュ通知（ntfy）が設定されている場合は、ntfy が HTTP 2xx を返したときに「送れた」とみなします（macOS 通知も併用しますが、macOS 側だけの失敗は警告ログのみにとどめます）。ntfy が 2xx 以外またはタイムアウト（既定 5 秒）のときは `notify_error` と `pending_notification` を残し、次回以降の定期実行または `--watchdog` で送り直します。ntfy が未設定の場合は、従来どおり macOS 通知（`osascript`）の結果で判定します。
- **停止継続時の再通知**: 停止が続く間は、一定間隔（既定 6 時間、環境変数 `PAPER_PIPELINE_REPEAT_NOTIFY_SECONDS`）ごとに `【再通知】` と `停止開始: <since>`、および対処手順（対象サービスと専用 Chrome の案内）を含めて再度通知します。
- **無効化と秘匿**: 通知が無効（`PAPER_PIPELINE_NOTIFICATIONS=off`、または ntfy 未設定かつ macOS 以外）のときは失敗として扱わず、再送もしません。状態ファイルやログには論文・フォルダの URL、認証情報、サービス上のアカウント名、ntfy のトピック URL やトークンを含めません。

状態と通知は launchd の `EnvironmentVariables` または cron の環境で設定できます。

| 環境変数 | 既定 |
| --- | --- |
| `PAPER_PIPELINE_STATUS_PATH` | `~/.local/share/paper-pipeline/status.json` |
| `PAPER_PIPELINE_STATUS_MAX_AGE_SECONDS` | `7200`（2 時間） |
| `PAPER_PIPELINE_MAX_RUN_SECONDS` | `10800`（3 時間） |
| `PAPER_PIPELINE_NO_PROGRESS_RUNS` | `3` |
| `PAPER_PIPELINE_REPEATED_FAILURE_COUNT` | `3` |
| `PAPER_PIPELINE_REPEAT_NOTIFY_SECONDS` | `21600`（6 時間） |
| `PAPER_PIPELINE_NOTIFICATIONS` | 通知を有効にする。`off` の場合はログのみ |
| `PAPER_PIPELINE_NTFY_URL` | なし（未設定時は macOS キーチェーン `paper-pipeline-ntfy-url` を参照） |
| `PAPER_PIPELINE_NTFY_TOKEN` | なし（未設定時は macOS キーチェーン `paper-pipeline-ntfy-token` を参照） |
| `PAPER_PIPELINE_NTFY_TIMEOUT_MS` | `5000`（5 秒） |

状態の更新が途絶えたことや 1 回の実行が長引きすぎていることを検知するには、同じスクリプトを `--watchdog` 付きで呼ぶ別の定期ジョブを登録します。launchd の例は [監視用 plist](../launchd/com.edushare.paper-pipeline.watchdog.plist.example) を参照してください。定期実行と監視で同じ状態ファイル、ロック、ログのパスを指定してください。`--watchdog` はロックを取らずに動き、Chrome も起動しません。実行中のロック（`pid` ファイルと更新時刻）を見て `PAPER_PIPELINE_MAX_RUN_SECONDS` を超えて続いていれば `run_too_long` を記録・通知し、実行中でなく最後の終了から `PAPER_PIPELINE_STATUS_MAX_AGE_SECONDS` を超えていれば `not_running` を記録・通知します。また、未送信の通知があれば再送を試みます。初回だけ、最初の監視時刻から猶予を計ります。

---

## 2. コマンド一覧

### 2.1 枠確認コマンド (`quota-check`)

NotebookLM の利用枠だけを単体で確認するためのコマンドです。

```bash
cd tools/paper-pipeline

# 通常の確認
npm run quota-check

# 短期枠のしきい値を指定して確認（例: 80%）
npm run quota-check -- --notebook-short-stop-percent 80

# JSON 形式で出力
npm run quota-check -- --json
```

終了コード:
- `0`: 利用可能（枠に空きあり）
- `11`: 一時停止（`EXIT_QUOTA`: 枠上限到達）
- `12`: 取得不可（`EXIT_QUOTA_UNAVAILABLE`: 利用量取得失敗）
- `1`: エラー

### 2.2 判断コマンド (`scheduled-decide`)

プロセス、枠、inbox 件数を総合して、定期実行を開始可能かを判定するコマンドです。

```bash
cd tools/paper-pipeline

npm run scheduled-decide
npm run scheduled-decide -- --json
```

終了コード:
- `0`: 実行可能（run）
- `10`: 既存プロセス実行中（skip: `already_running`）
- `11`: 利用枠上限（skip: `quota_paused`）
- `12`: 利用量取得不可（skip: `quota_unavailable`）
- `13`: inbox 取得不可（skip: `inbox_error`）
- `14`: プロセス一覧取得不可（skip: `process_check_error`）
- `1`: 引数エラー（`INBOX_MIN_PAPERS` が不正な場合など）

---

## 3. 起動スクリプトの手動確認

定期実行スクリプトは手動でテスト実行できます。

```bash
cd tools/paper-pipeline

# 判断結果のみ確認（補充やパイプラインの実行はスキップ）
./scripts/scheduled-run.sh --dry-run

# 通常の手動実行
./scripts/scheduled-run.sh
```

---

## 4. launchd の登録・解除・管理手順

launchd への登録は主人が手動で行います。

### 4.1 設定ファイルの作成

設定見本ファイル `launchd/com.edushare.paper-pipeline.plist.example` を `~/Library/LaunchAgents/` 配下にコピーします。

```bash
cp tools/paper-pipeline/launchd/com.edushare.paper-pipeline.plist.example \
   ~/Library/LaunchAgents/com.edushare.paper-pipeline.plist
```

コピーした `~/Library/LaunchAgents/com.edushare.paper-pipeline.plist` をテキストエディタで開き、パスのプレースホルダーを実際の絶対パスに置き換えます。

- `/PATH/TO/edu-share-app` → お使いの作業ディレクトリの絶対パス（例: `/Users/username/Developer/edu-share-app`）
- `StartInterval` → 実行間隔（秒）。既定は `3600`（1 時間ごと）。必要に応じて変更してください。

設定ファイルに文法エラーがないか検証します:

```bash
plutil -lint ~/Library/LaunchAgents/com.edushare.paper-pipeline.plist
# => ~/Library/LaunchAgents/com.edushare.paper-pipeline.plist: OK
```

### 4.2 登録（ジョブのロード）

macOS 10.15 以降の推奨コマンド:

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.edushare.paper-pipeline.plist
```

（旧バージョンの互換コマンド: `launchctl load ~/Library/LaunchAgents/com.edushare.paper-pipeline.plist`）

### 4.3 登録状態の確認

登録されているか確認します:

```bash
launchctl print gui/$(id -u)/com.edushare.paper-pipeline
```

または一覧から検索:

```bash
launchctl list | grep edushare
```

### 4.4 テスト起動（即時実行）

次回の間隔を待たずに即時実行して動作をテストする場合:

```bash
launchctl kickstart -k gui/$(id -u)/com.edushare.paper-pipeline
```

### 4.5 解除（ジョブのアンロード）

定期実行を停止・解除する場合:

```bash
launchctl bootout gui/$(id -u)/com.edushare.paper-pipeline
```

（旧バージョンの互換コマンド: `launchctl unload ~/Library/LaunchAgents/com.edushare.paper-pipeline.plist`）

### 4.6 監視ジョブ（watchdog）の登録と確認

定期実行の停滞や長時間実行を検知するため、監視ジョブ（`com.edushare.paper-pipeline.watchdog`）も登録します（登録は所有者が手動で行います）。

1. 設定見本を `~/Library/LaunchAgents/` にコピーし、`/PATH/TO/edu-share-app` を実際の絶対パスに置き換えます（本体の plist と同じ `PAPER_PIPELINE_STATUS_PATH`、`SCHEDULED_LOCK_DIR`、`SCHEDULED_LOG_FILE` を使う場合は環境変数も合わせます）:

```bash
cp tools/paper-pipeline/launchd/com.edushare.paper-pipeline.watchdog.plist.example \
   ~/Library/LaunchAgents/com.edushare.paper-pipeline.watchdog.plist
plutil -lint ~/Library/LaunchAgents/com.edushare.paper-pipeline.watchdog.plist
```

2. ジョブを登録（ロード）します:

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.edushare.paper-pipeline.watchdog.plist
```

3. 登録されているか確認します:

```bash
launchctl print gui/$(id -u)/com.edushare.paper-pipeline.watchdog
launchctl list | grep edushare
```

4. 解除（アンロード）する場合:

```bash
launchctl bootout gui/$(id -u)/com.edushare.paper-pipeline.watchdog
```

### 4.7 スマートフォン通知（ntfy）の設定手順（所有者が実施）

停止・回復通知をスマートフォンでも受け取るには、所有者が次の手順で ntfy を設定・購読します（トピック名とトークンは秘密情報として扱い、リポジトリやログに書かないでください）。

1. **スマートフォンへのアプリ導入**:
   - iOS（App Store）または Android（Google Play / F-Droid）で **ntfy** アプリをインストールします。
2. **トピックの作成と購読**:
   - 推測されない長いランダムなトピック名を生成します（例: ターミナルで `openssl rand -hex 24` を実行し、`paper-pipeline-<出力>` のようにします）。
   - ntfy アプリで「+」からそのトピック名を追加して購読します（自前サーバーを使う場合はサーバー URL も指定します）。
3. **送信先の設定（launchd 環境変数または macOS キーチェーン）**:
   - **方法 A: macOS キーチェーンに保存する（推奨・plist に秘密を書かない）**:
     ```bash
     security add-generic-password -U -a "$USER" -s "paper-pipeline-ntfy-url" -w "https://ntfy.sh/<ランダムなトピック名>"
     # 認証付きサーバーでトークンが必要な場合のみ:
     security add-generic-password -U -a "$USER" -s "paper-pipeline-ntfy-token" -w "<トークン>"
     ```
   - **方法 B: launchd の `EnvironmentVariables` に設定する**:
     - `com.edushare.paper-pipeline.plist` と `com.edushare.paper-pipeline.watchdog.plist` の両方の `EnvironmentVariables` に `PAPER_PIPELINE_NTFY_URL`（必要に応じて `PAPER_PIPELINE_NTFY_TOKEN`）を追加し、ジョブを再読み込みします。
4. **テスト送信の確認**:
   - まずは `curl` でスマートフォンに届くか確認します:
     ```bash
     curl -m 10 -H "Title: paper-pipeline test" -H "Priority: high" -d "テスト通知です" "https://ntfy.sh/<ランダムなトピック名>"
     ```
   - 次に `tools/paper-pipeline` から直接通知関数を呼んで、キーチェーンまたは環境変数の読み込みまでまとめて確認します:
     ```bash
     cd tools/paper-pipeline
     node --input-type=module --import tsx -e 'import { notify } from "./src/notify.ts"; console.log(await notify({ title: "テスト通知", body: "paper-pipeline からの確認です", kind: "stop" }));'
     # => { status: 'sent' } と表示され、スマートフォンに通知が届けば完了です
     ```

---

## 5. ログの確認方法

実行ログは日付・時刻付きで次のファイルに記録されます。

- **定期実行スクリプトのログ**: `tools/paper-pipeline/logs/scheduled-run.log`
- **launchd の標準出力ログ**: `tools/paper-pipeline/logs/launchd.log`
- **launchd の標準エラーログ**: `tools/paper-pipeline/logs/launchd-error.log`

### ログの確認コマンド

```bash
# 最新の実行ログを末尾からリアルタイム監視
tail -n 50 -f tools/paper-pipeline/logs/scheduled-run.log

# 直近の実行結果を確認
cat tools/paper-pipeline/logs/scheduled-run.log | tail -n 30
```

---

## 6. 設定・環境変数

`.env` または launchd の `EnvironmentVariables` で以下の項目を設定・上書きできます（`.env` の読み込みは Node 内で安全に行われ、シェルとしてのコード実行は行われません）。

| 環境変数 | 既定値 | 説明 |
|---|---|---|
| `PAPER_SOURCE_DIR` | なし（未設定時はエラー） | `fill-inbox` が読み込む論文ライブラリのディレクトリ。保護対象外の場所を指定することで権限エラーを回避できます |
| `INBOX_MIN_PAPERS` | `5` | inbox の未処理論文がこの件数未満になると `fill-inbox` で補充します |
| `NOTEBOOK_SHORT_STOP_PERCENT` | `85` | 短期枠の使用率がこの％を超えたら生成を止めます |
| `NOTEBOOK_WEEKLY_STOP_PERCENT` | `100` | 週枠の使用率がこの％に達したら生成を止めます |
| `NO_REVEAL_LOGIN` | `0` | `1` を明示すると、ログイン要求検知時に画面付き Chrome を開かず終了コード 15 で終了します |
| `SCHEDULED_LOG_FILE` | `logs/scheduled-run.log` | 定期実行ログファイルの出力先パス。ログの誤コミットを防ぐため、Git 管理対象外の `tools/paper-pipeline/logs/` 配下を推奨します。このディレクトリ外に出力する場合は、出力先を別途 `.gitignore` などで Git 管理対象外にしてください |
| `SCHEDULED_LOCK_DIR` | `/tmp/paper-pipeline-scheduled-run.lock` | 二重起動防止用ロックディレクトリのパス |

---

## 7. ログイン切れ（認証切れ）時の挙動と対処法

定期実行中に Google / NotebookLM や SciSpace などのログインや追加確認が必要になると、専用プロファイルを使って Chrome が画面付きで開きます。画面表示には、ログイン中の macOS ユーザーの GUI セッションで動く LaunchAgent が必要です。

1. 「ログインが必要です」の案内タブが開いたら、その左隣のタブでログインや追加確認を行ってください。定期実行では Edu Share の自動ログイン設定がある場合も、パスワードを手入力します。
2. 完了を検知すると、Chrome がヘッドレスに戻り、同じ回の論文処理を再開します。定期実行のロックは待機中も保持され、その間に起動した回はスキップされます。
3. 最大 15 分待っても完了しなければ、Chrome を閉じ、ログにタイムアウトを記録して終了コード 15（`EXIT_LOGIN_REQUIRED`）で終了します。次回の定期実行でも確認が必要なら案内が再び表示されます。

手動実行で `--no-reveal-login` を指定した場合や、環境変数 `NO_REVEAL_LOGIN=1` を指定した場合は、画面を開かずに終了コード 15 で終了します。

---

## 8. 定期実行時の論文補充（fill-inbox）と macOS 権限の対処法

launchd などのバックグラウンドプロセスから `fill-inbox` を実行する際、補充元フォルダが macOS のプライバシー保護（書類／Documents、デスクトップ／Desktop、ダウンロード／Downloads など）の配下にあると、アクセス権限エラー（Node の `EPERM`、Finder 連携時の Apple Events 権限不足 `-1743`）が発生して終了コード 17 で失敗します。

inbox が空の状態で補充に失敗した場合、空回りを防ぐため定期実行スクリプトは終了コード 17 で停止し、ログに警告を出力します。

### 定期実行で補充を動かすための 3 つの選択肢

1. **補充元を macOS の保護対象外の場所に置く（推奨）**:
   - 書類やデスクトップ等の保護対象フォルダではなく、保護対象外の場所（例: `/path/to/source-papers` やホーム直下など）に補充元の論文フォルダを配置します。
   - `.env`（または launchd の環境変数）の `PAPER_SOURCE_DIR` にそのパスを設定します。
   - Finder や AppleScript（オートメーション権限）を介さずに直接読み込めるため、追加の権限設定なしで定期実行から安定して自動補充できます。既定の動作は変わりません。
2. **所有者が macOS の設定で許可を与える**:
   - macOS の「システム設定」>「プライバシーとセキュリティ」にて、launchd または定期実行の実行プロセス（sh / bash / node 等）に対し、「フルディスクアクセス」や「オートメーション（Finder）」の権限を付与します。
   - ※ macOS のバージョンや実行プロセスの階層により、具体的にどの実行ファイル（`/bin/bash`、`node`、launchd 等）にどの許可が要るかは環境に依存し未確認のため、所有者が実機で動作確認しながら設定してください。
3. **ターミナルから手動で補充する**:
   - 定期実行での自動補充は行わず、所有者がターミナルから手動で `npm run fill-inbox` を実行して inbox に論文を補充します。ターミナル経由であれば対話的な権限ダイアログや既存のターミナル権限により補充が成功します。当面はこの運用でも稼働可能です。
