# 論文アップロード外部自動化ツール

Edu Share の画面は変えず、NotebookLM・SciSpace・Edu Share をログイン済み Chrome で順に操作します。Google / SciSpace の UI 変更で壊れます。初回は画面付き（headed）でセレクタを合わせてください。

定期実行の状態 JSON と停止通知の設定は [定期実行の手順書](docs/scheduled-run.md#状態ファイルと通知) を参照してください。

## 準備

```bash
cd tools/paper-pipeline
npm install
npx playwright install chrome
npx playwright install chromium   # Chrome が無い場合の予備
cp .env.example .env
```

`.env` で次を設定します。

- `PAPER_INBOX_DIR` — 未処理の論文 PDF（例: `/Users/doren/Developer/edu-share-papers/inbox`）
- `PAPER_WORK_DIR` — 作業用（入力とは別。例: `/Users/doren/Developer/edu-share-papers/work`）。論文ごとのフォルダが作られます
- `EDU_SHARE_BASE_URL` — 例: `http://localhost:3000`
- `SCISPACE_FOLDER_URL` — 既定は SciSpace Notebooks フォルダ
- 任意: `NOTEBOOKLM_EXPORT_EXTENSION_PATH` — クイズ/単語帳 CSV 用の Export 拡張のディレクトリ
- 任意: `EDU_SHARE_EMAIL` / `EDU_SHARE_PASSWORD`
- 任意: `TASKDESK_USAGE_URL` — Notebook 利用量 JSON（既定は taskdesk / ai-usage-board の `usage-latest.json`）

Chrome プロファイルは `tools/paper-pipeline/.chrome-profile/` に作られます（git 管理外）。

## 実行

Edu Share を起動した状態で:

```bash
npm start
# または
npm start -- --inbox /Users/doren/Developer/edu-share-papers/inbox --work /Users/doren/Developer/edu-share-papers/work
```

`npm start` が読むのは inbox 直下の PDF だけです。作業フォルダにしか無い論文の SciSpace メタ補修は別コマンドです。同じ Chrome プロファイルなので同時には起動しません。

```bash
npm run repair-meta -- --headed
npm run fill-inbox -- --source "/path/to/papers" --count 3
```

`npm run fill-inbox` は、ライブラリから未処理の論文 PDF を変更日が古い順に inbox 直下へコピーします（既定 3 件。元のファイルは残します）。inbox、作業フォルダ（`work/`）、および重複として退避したフォルダ（`work` の兄弟ディレクトリ `duplicates/*/*/` の `state.json` の `filename`、無ければフォルダ名）に同じ PDF 名があるものは処理済みとしてスキップします。

補充元フォルダは `--source` または環境変数 `PAPER_SOURCE_DIR`（`.env` も可）で指定できます。macOS の書類（Documents）やデスクトップ（Desktop）など保護対象のフォルダにある場合、定期実行（launchd）からは macOS の権限不足（EPERM や Finder への Apple Events 権限不足 -1743）により終了コード 17 で停止します。定期実行で補充を動かすための選択肢は次のとおりです:
1. **補充元を保護の対象でない場所に置く（推奨）**: 書類やデスクトップ等ではなく、保護対象外のフォルダ（例: `/path/to/source-papers` など）に論文フォルダを置き、`.env` の `PAPER_SOURCE_DIR` に設定する。権限付与なしで安全に自動補充できます。
2. **所有者が macOS の設定で許可を与える**: 「システム設定」>「プライバシーとセキュリティ」で launchd または定期実行の実行元プロセスに「フルディスクアクセス」や「オートメーション（Finder）」の許可を与える。※どの実行ファイル（`/bin/bash`、`node`、launchd 等）にどの許可が要るかは環境により異なり未確認のため、所有者が実機で確かめる前提となります。
3. **手で補充する**: 定期実行では補充を行わず、所有者がターミナルから手動で `npm run fill-inbox` を実行して補充する。

初回やログイン切れのときは Chrome が開くので、Google（NotebookLM）、SciSpace、Edu Share にログインしてください。`--headless` では通常ウィンドウを出さず、ログインや追加確認のときだけ画面を出して、終わったらヘッドレスに戻します。同じプロファイルを画面付きと同時には開かないでください。

SciSpace のログインを求められたら、Chrome の SciSpace タブでログインしてください。指定フォルダの Files 表が表示されるまで最大 15 分待ちます。開けない場合は終了コード 15 で実行を停止し、論文ごとの失敗回数は増やしません。フォルダの診断は `logs/scispace-access/` にあり、スクリーンショット、既知のエラー文言、フォルダ・セッション API の HTTP ステータスを確認できます。

```bash
npm start -- --headless
# または .env に HEADLESS=1
```

引数 `--headless` / `--headed` が `HEADLESS` より優先します。同じプロファイルを画面付きと同時には開かないでください。

Export 拡張をまだ入れていなければ、開いた Chrome の `chrome://extensions` から読み込むか、`.env` に拡張フォルダのパスを書きます。

inbox に置いてから完了までの操作手順は [docs/inbox.md](docs/inbox.md)。フローチャートと段階の説明は [docs/flow.md](docs/flow.md)。メモリ測定手順は [docs/memory.md](docs/memory.md)。

`npm start` / `npm run repair-meta` / `npm run fill-inbox` / `npm run worker` は実行前に自動で事前ビルド（`tsc -p tsconfig.build.json`）を行い、`dist/` 配下の JavaScript を `node` で直接実行します（tsx のランタイム変換メモリを消費しません）。また、ヘッドレス起動時は `--disable-gpu` により不要な GPU プロセスのメモリ消費を抑えます。

## 動画形式

動画は Studio の動画解説タイル自体（DIV role=button）を押し、「動画解説をカスタマイズ」の見出しがある画面を確認してから「説明動画」（解説 / Explainer）を選びます。role=dialog、オーバーレイ、role のない見出し付き画面に対応します。選択済みの場合も含め `aria-checked` / `aria-selected` / `aria-pressed` または radio の checked で選択状態を確認した場合だけ、その画面内の「生成」を押します。「後で生成」は押しません。画面が開かない、形式を選べない、選択状態を確認できない場合は、開いている画面を閉じ、既存の開始再試行・クールダウン（3 回で打ち切り）に戻ります。

タイル押下後 6 秒待ってもカスタマイズを確認できず、動画の生成中表示または動画カードの増加を検出した場合は、警告を出し `lastError` と開始失敗回数に記録して、その開始操作を打ち切ります。追加の生成ボタンや別タイルを押さず、生成物の削除・キャンセルはしません。既存の巡回処理で待ち、完成後も下記の形式確認を通った解説動画だけを採用します。短め・形式不明は残して収集対象から外し、既存の上限付き再試行に従います。診断ログの文字は既知の UI 語だけに絞り、論文名や入力内容は記録しません。実画面の role・選択属性は未確認のため、マージ後に所有者が定期実行ログで確認します。

Studio の開始失敗は生成待ちと区別し、開始済み印や生成開始時刻を作りません。同じ段階の開始失敗を `state.json` の `kickoffFailures` に保存し、3 分の間隔を空けて再試行します。3 回続いたら `giveUp` としてその論文だけを打ち切り、他の論文を続けます。開始成功時にはその段階の失敗回数を消します。打ち切り済みの論文を明示的に再試行すると失敗回数もリセットします。未開始の教材が残っていても、生成待ちの worker は次の再確認時刻まで起動し直しません。

収集時はカードの `m:ss · 解説` / `Explainer` 表示を確認します。「短め」「ショート」「Short」「Brief」や形式不明の動画は、長さ・本数・開始済み状態にかかわらず採用しません。既に保存・登録済みの MP4 の差し替えは行いません。

## 動き

1. Edu Share の論文一覧からタイトルと DOI を取る
2. inbox 直下の PDF を変更日が古い順に処理する。処理を始める前（SciSpace 掲載・NotebookLM ノート作成より前）に、PDF の中身から同一論文を判定（強い順に DOI、arXiv ID、1ページ目題名＋筆頭著者の一致。題名だけでは一致にしない）。照合先は `work/` の既存論文、`duplicates/`、および同じ実行中に inbox にある他の PDF。一致したものは Studio 生成も Edu Share 登録も行わず、inbox から外して `hold/` へ移動しログに残す（消さない）。キーが取れないものは止めずに通常処理する。作業フォルダだけにある論文は対象にしない
   照合用の PDF は読み取り専用のファイルマッピングで開き、情報欄と先頭 2 ページを取得する。同じ実行中に inbox を再確認するときは、パス・サイズ・更新時刻が同じ PDF の照合キーを再利用する。
3. 作業フォルダに `DONE` がある、または一覧とタイトル/DOI が一致するものは無視（PDF は入力側に残す）
4. 作業開始時に `PAPER_WORK_DIR/<ファイル名>/` を作り、スライド・動画・CSV をそこに保存
5. **SciSpace 指定フォルダへ PDF を先に載せる**（カードメタはまだ待たない）
6. NotebookLM の Studio は `--generate` で選んだ項目（省略時は 4 種）を開始（または完了）してから Chrome を明け渡し、次の inbox の論文の生成へ進む。**短期枠の使用量が上限（既定 85%、`--notebook-short-stop-percent` で変更）を超えているあいだは生成を止め、週枠が 100% ならリセット時刻まで待つ**（taskdesk / 利用量ボードの Notebook 枠）。そのあいだは、処理中の inbox の論文について SciSpace 掲載・メタと、1 種でもできている生成物の Edu Share 登録を先に進める
7. Studio が揃ったら SciSpace のカードメタと `/records/…` を取る（掲載から遅れて出るメタを、NotebookLM 待ちのあいだに進めておく）
8. 業界はアップロード画面の PDF 自動入力と SciSpace メタから候補を選ぶ
9. SciSpace のリンクはフォルダではなく個別レコード（`/records/…`）を保存する
10. 全手順成功後、入力側の PDF を論文フォルダへ移して `DONE` を書く
11. 失敗した PDF は入力側のまま。同じフォルダの `state.json` から再開する

1件失敗しても次の PDF へ進みます。止めるときは `--stop-on-error`。

```bash
npm start -- --only paper.pdf --from sci-meta
npm start -- --generate quiz,flashcards
npm start -- --only paper.pdf --generate slides,video
npm start -- --generate all
npm run repair-meta -- --headed
npm run quota-check
npm run scheduled-decide
```

`--generate` は `slides` / `video` / `quiz` / `flashcards` を複数指定できます。`all` で全部。省略時は 4 種すべて。`--skip-slides-video` は `--generate quiz,flashcards` と同じです。対象は inbox にあるその PDF です。作業フォルダだけのメタの取り直しは `npm run repair-meta` です。NotebookLM の利用枠だけを確認するコマンドは `npm run quota-check`、プロセス・枠・inbox 件数を総合して定期実行の可否を判定するコマンドは `npm run scheduled-decide` です。macOS の launchd を使って 1 時間ごとに枠を確認し、論文補充とパイプライン実行を自動化する手順は [定期実行と枠確認・自動補充の手順書](docs/scheduled-run.md) を参照してください。

## 注意

- SciSpace のカードメタは PDF 掲載から遅れるので、掲載は NotebookLM より先、メタ取得は Studio のあとです
- Files の著者省略は年著者行内の `+N More`、または直後の独立した `+N More` 行で判定します（空行は無視）。`collectFilesCardCandidates` は DOM の `innerText` をそのまま収集するため、子要素のチップが別行になる入力にも対応します。掲載誌・TL;DR・本文を越えてチップを探しません。完全な著者で補完したときは直後の古いチップも除去します。これは取得コードに基づく入力契約で、現在の SciSpace 実画面の DOM は未確認です。
- NotebookLM の Studio は、同じ論文のスライド・動画・クイズ・単語帳がすべて生成待ちか完了になってから次の論文の生成に進みます。動画は数十分かかることがあります。MP4 が取れない・Studio が空・SciSpace メタが進まないときは同じ論文をすぐ開き直さず、間隔を空けます
- Notebook の短期枠（Gemini Notebook）の使用量が上限を超えているあいだは生成を止めます。既定は 85% で、`--notebook-short-stop-percent 70` のように変えられます（環境変数 `NOTEBOOK_SHORT_STOP_PERCENT` より引数が優先）。ちょうどその％では止めず、超えたら止めます。週枠が 100% のときはリセット日時まで待ちます。値は taskdesk と同じ利用量 JSON をリアルタイムに読みます。止めないときは `--ignore-notebook-quota`
- `--exit-on-quota`（環境変数 `NOTEBOOK_EXIT_ON_QUOTA=1` でも可）を指定すると、利用量が上限に達した際、進められる作業（SciSpace 掲載・メタ、既存生成物の Edu Share 登録）をすべて済ませた後、枠のリセットを待たずに終了コード 11（EXIT_QUOTA）で終了します。指定しない場合は従来どおりリセット時刻まで待ち続けます
- 利用量が回復するまでは、SciSpace への PDF 掲載・メタ反映と、1 種でもできている生成物の Edu Share 登録を先に進めます。残りの生成は枠が空いてから再開します
- Studio に「後で生成」だけが表示された場合は、利用量 JSON にかかわらずその実行回の新規生成を止めます。進められる保存や登録がなくなればその回を終了します。リセット時刻は画面から取れないため次の実行で再確認します。`--exit-on-quota` を指定した場合は終了コード 11 になります
- 過去にこの表示で打ち切られた論文は、打ち切り理由と最後のエラーを確認してから、既存の `--retry-given-up --only FILE.pdf` で対象の論文を再開できます
- 公式 API ではないため、ボタン文言が変わると失敗します。失敗時は論文フォルダの `failures/` にスクリーンショットが残ります

### 生成済みカードの取得

クイズや単語帳の題名が「練習問題」「確認テスト」「記憶カード」などでも、Studio の出力カードの種別を使って既存の教材を取得します。生成開始タイルやソース一覧は出力として扱いません。教材の再生成はせず、保存した CSV は従来どおり Edu Share へ取り込みます。

クイズの `quiz.csv` の `Correct Answer` 列は正答の記号です。「すべて選べ」のように正答の印が複数ある設問は `A,C` のようにカンマ区切りで書き出し、Edu Share は複数正答の設問として取り込みます（全部を選んだときだけ正解）。正答の印が CSV に正しく移ったかを後から確かめられるよう、クイズの元データ（ビューアの `data-app-data`）を `quiz-app-data.json` として `quiz.csv` の隣に残します。

教材を開いて取得した後は Studio 一覧に戻ってから次の教材を確認します。ビューア表示や生成中のカードを未生成と扱わず、開始記録を保持して通常の生成待ちとして次の巡回に明け渡します。生成が完了した教材は既存の出力から取得し、保存済みの CSV や原本は保持します。実サービスには接続せず、`tools/paper-pipeline` 内の `npm test` と `npm run typecheck` で一覧復帰と段階遷移を確認できます。

ソース PDF の投入は、表示中のモーダル内の file input を優先します。input がない場合は全候補を一つの探索期限（15 秒）で調べ、表示・有効状態を確認してから filechooser の監視とクリックを開始します。クリックは最大 5 秒、イベント待機はクリック猶予込みで最大 20 秒です。候補不在・クリック失敗・イベント未発生を別のエラーとして記録し、監視は終了時に解除します。モーダルがない従来の画面ではページ内の file input / 操作要素を使います。説明文だけには反応せず、名前が一致する操作要素を優先します。保存済みノートは通常の再開経路で再利用し、ソースが存在する場合は再投入しません。

テストには外部サービスへ接続しない画面フィクスチャが含まれます。`npx playwright install chromium` 済みの Chromium、またはローカルの Chrome を使います。CI はテスト用 Chromium を準備します。運用の Chrome プロファイルは使いません。

書誌の UI ラベル混入・短縮タイトルは原本に照合し、不確かな値による上書きを止めます。既存の誤登録を限定して通常アプリから直す手順は [論文書誌の修正](../../docs/paper-bibliography-repair.md) を参照してください。自動的な一括修正は行いません。

## ログファイル

`log` / `warn` / `error` は画面への出力と同じ時刻つきの行を、実行ディレクトリによらず
`tools/paper-pipeline/logs/pipeline.log` に追記します（ビルド後も同じ場所）。
既存の `firstLine` による Playwright Call log の除外は変わりません。

- `PAPER_PIPELINE_LOG_FILE=/path/to/run.log` で出力先を変更できます。相対パスは実行ディレクトリ基準です。
- `PAPER_PIPELINE_LOG_FILE=off` でファイル出力を無効化できます。未設定・空文字列は既定の出力先を使います。
- 親ディレクトリは自動作成します。書き込みに失敗すると詳細情報を含まない警告を一度だけ標準エラーに出し、そのプロセスのファイル出力を停止します。画面への出力と処理は続きます。
- 定期実行スクリプトは子プロセスに `PAPER_PIPELINE_LOG_FILE=off` を設定し、従来どおり `logs/scheduled-run.log`（`SCHEDULED_LOG_FILE` で変更可）に出力を記録します。同じ行を本体から二重に追記しません。
- `logs/` は Git の無視対象です。任意の出力先を指定する場合は、そのファイルもコミットしないでください。ログの分割・古いログの削除は行いません。

`npm test` はファイル出力を無効にして実行するため、架空のテスト処理が運用ログに混ざりません。
ログ保存の単体テストだけは、一時ディレクトリ内で明示的に保存を検証します。

## 完了済み成果物の外部保管（手動操作）

`artifact-archive` はブラウザー・NotebookLM・SciSpace・Edu Share に接続しない独立したコマンドです。
実データへの適用は所有者が行ってください。Google ドライブのパソコン版など、既存の保管先ディレクトリを
`PAPER_PIPELINE_ARCHIVE_ROOT` または `--root` で指定します。未設定・不存在ならエラーで停止します。
種類は `PAPER_PIPELINE_ARCHIVE_PROVIDER` または `--provider`（既定 `google-drive`）で指定でき、
他のファイルシステム上の保管先も使えます。個人のパスやアカウント名をリポジトリに保存しないでください。
以下は `tools/paper-pipeline` 内での例です。`<...>` は実際の値に置き換えてください。

```sh
# 1 本ずつ、既定は予行。コピー・記録・削除はしない
npm run artifact-archive -- archive --paper '<paper-directory>' --root '<archive-directory>'
# 内容を確認した後、明示して実行
npm run artifact-archive -- archive --paper '<paper-directory>' --root '<archive-directory>' --execute
# 保管先一覧（state.json だけを読み、保管先ファイルは開かない）
npm run artifact-archive -- list --paper '<paper-directory>'
# 復元も既定は予行
npm run artifact-archive -- restore --paper '<paper-directory>'
npm run artifact-archive -- restore --paper '<paper-directory>' --execute
```

保管対象は DONE マーカーと `completed` の `done`・`edu-materials` があり、Edu Share の ID または URL が
記録されている論文だけです。打ち切り (`giveUp`) は対象外です。動画・スライド・元の PDF をコピーし、
全ファイルのバイト数が一致することを確かめ、`state.json` を一時ファイルから置き換えて保管記録を書き、
最後にローカルの対象ファイルを削除します。生成対象外だった動画・スライドは省略できますが、
パス・生成完了・アップロード済みの記録があるファイルが欠けている場合は停止します。
`state.json`・`quiz.csv`・`vocab.csv`・DONE は残します。リンクや論文ディレクトリ外のファイルは扱いません。
保管先には衝突を避けた固有のサブディレクトリを作り、既存ファイルを上書きしません。
同じ論文への保管・復元の同時操作は `.artifact-archive.lock` で拒否します。
通常のパイプラインも停止した状態で操作してください（パイプラインはこのロックを取得しません）。

記録例（パスは説明用のプレースホルダー）:

```json
{
  "artifactArchive": {
    "provider": "google-drive",
    "archivedAt": "2026-11-13T00:00:00.000Z",
    "files": {
      "video": { "localPath": "<paper-directory>/video.mp4", "path": "<archive-directory>/<unique-paper>/video.mp4", "bytes": 123456 },
      "slides": { "localPath": "<paper-directory>/slides.pdf", "path": "<archive-directory>/<unique-paper>/slides.pdf", "bytes": 23456 },
      "pdf": { "localPath": "<paper-directory>/paper.pdf", "path": "<archive-directory>/<unique-paper>/pdf.pdf", "bytes": 34567 }
    }
  }
}
```

保管済みの DONE 論文は修復・再生成・再登録の対象から外れます。保管・一覧（`list`）・検証（`validArchive`）は記録だけを参照し、
保管先の存在確認や先頭読み取りをしないため、ストリーミング保存先の取り込みを起こしません。
例外として、SciSpace メタ補修（`repairSciSpaceCardMeta`）だけが、手元に PDF が無い場合に `artifactArchive.files.pdf` に記録された保管先の PDF を読み取り専用で 1 回だけ開き、サイズ・SHA-256 を照合したうえで本文の照合（DOI・題名など）に使います。作業フォルダへのコピーや保管先・保管記録の変更は行いません。
作り直す際は先に復元してください。復元は全ファイルを一時ファイルにコピーしてバイト数を照合し、
ローカルに戻してから保管記録を消します。保管先のコピーは削除しません。
既存ローカルファイルは上書きせず停止します。

コピー・照合失敗時は元ファイルと記録を保持します（保管前なら記録を新規作成しません）。
失敗した保管先の途中コピーは調査用に残します。途中終了でローカル削除が一部だけ終わった場合や、
復元の公開・記録保存に失敗した場合も記録を保持します。既存ローカルファイルを別の場所へ退避してから
復元を再試行してください。強制終了後のロックは、関連処理が動いていないことを確認した所有者が除去します。
サイズ照合は内容のハッシュ比較やクラウドへの同期完了を保証しません。ローカルにコピーできた後の
クラウド同期・保持状況はストレージ側で確認してください。


### 保管先の元のファイル名と旧記録の修正

新しい保管では、固有サブディレクトリの中で元のファイル名（例: `paper.pdf`、
`video-upload.mp4`）を保持します。同じ保管先名が重なる場合はコピー前にエラーにします。
`list` の `files` に各ファイルの `path`（保管先名）と `localPath`（復元先）が表示されます。
旧形式（`pdf.pdf` など）の記録も引き続き保管済みとして扱われ、修正せず復元できます。

`state.videoMp4Path` が圧縮版を指していて同じ論文ディレクトリに元の `video.mp4` がある場合、
保管するのは記録が指す圧縮版です。元の動画は手元に残り、容量は空きません。
予行・実行のどちらも動画の `retainedLocalPaths` にそのパスを明示します。
復元は圧縮版を元の名前に戻し、手元の元動画を保持します。

旧保管名を修正するコマンドは論文単位で指定します。実データへの適用は所有者が行います。
ブラウザーを操作せず、保管先ファイルの内容を読み込まず、ファイルの名前と記録だけを変更します。

```sh
# 予行: 変更予定の from / to を表示するだけ
npm run artifact-archive -- rename --paper '<paper-directory>'
# 明示的に実行
npm run artifact-archive -- rename --paper '<paper-directory>' --execute
```

全ファイルの存在・種類・名前の重複を先に確認し、一つでも問題があれば論文を変更しません。
実行時は `.artifact-archive-rename.json` に変更前後の記録を保存してから名前を変更し、
成功後に `state.json` を一時ファイルから置き換えます。通常の失敗時は元の名前に戻します。
途中終了でジャーナルが残った場合は `rename --execute` が記録との対応を検証し、
未確定の変更を戻してから再実行します。確定済みならジャーナルだけを片付けます。
ジャーナルがある間は `list`・保管・復元は復旧を促して停止します。
プロセス強制終了でロックも残った場合は、所有者が他の保管操作が動いていないことを確認したうえで
`.artifact-archive.lock` を取り除いてから再実行してください。曖昧な復旧状態は上書きせず停止します。
同じ保管先を他のプログラムから同時に名前変更しないでください。

### ダウンロード先の片付け

今後は取り込み先と元ファイルの SHA-256 とサイズ変更の有無を検証してから、専用の
`<CHROME_USER_DATA_DIR>/playwright-downloads` 内の元ファイルだけを削除します。
コピー・照合・動画形式の検証に失敗した場合は元と既存の取り込み先を残します。
成功時は既存の取り込み先を検証済みのコピーに置き換えます。通常の Downloads フォルダから拾ったファイル、
`.crdownload`、取り込み先自身は削除しません。

既存分の片付けは、パイプライン（スケジュール起動も含む）と専用 Chrome を停止してから、
`tools/paper-pipeline` で次を実行します。このコマンドは環境ファイルを読み込まず、
ブラウザーや NotebookLM・SciSpace・Edu Share に接続しません。

```sh
# 既定は予行。各ファイルの判定理由と eligibleBytes（削除予定の合計）を表示
npm run download-cleanup -- --profile '<chrome-profile-directory>' --work '<work-root>'
# 所有者が確認して実行。停止済みであることを明示する
npm run download-cleanup -- --profile '<chrome-profile-directory>' --work '<work-root>' --execute --pipeline-stopped
```

対象は専用ダウンロード先直下の通常ファイルに限定し、リンク・途中ファイル・24時間以内に
更新されたファイルを残します。Chrome のロックが存在すると停止します。
実行中にパイプライン・Chrome・保管/復元コマンドを再開しないでください。
ファイルの照合中の変更も検査しますが、停止確認のフラグはプロセス間ロックの代わりではありません。

作業ルート直下の各論文フォルダの state.json を読み、動画・スライド・原論文の
手元のファイルとサイズおよび SHA-256 が一致するものだけを削除候補にします。
今後の artifact-archive は保管記録に SHA-256 も保存するため、手元の成果物がなくても
記録のサイズと SHA-256 が一致すれば候補にできます。保管先のファイルは開かず、stat も行いません。
記録は保管時点の証拠であり、その後の保管先の削除・破損は検知できません。
従来のハッシュなし保管記録は、サイズだけでは取り違えるため候補にしません。
その場合は所有者が別途復元して手元の内容と照合してください。

対応不明（unmatched）のファイルは古くても一覧表示だけで残します。経過日数だけでの削除はしません。
この実装の開発・テストでは一時フォルダだけを使用し、実データの片付けは所有者が行います。

## 論文メタの点検（AI を使わない一覧確認）

目的に応じてコマンドを使い分けます。

- **`npm run audit-paper-meta`（Edu Share 実データの点検）**: Edu Share の公開 API（`GET /api/papers/meta`）から現在登録されている論文のメタ情報を読み取り専用で取得し、著者・題名・業界・出版年・DOI・掲載誌・説明文を規則で点検します。AI や外部 API は呼ばず、Chrome も開きません。Edu Share 上の実際の状態を確認したいときはこちらを使います。
- **`npm run audit-authors` / `npm run audit-dois`（手元の状態ファイルの点検）**: パイプライン作業フォルダ内の `work/<論文>/state.json`（と手元の PDF）だけを読み、未設定・重複などを点検します。パイプラインの手元状態を調べたいときに使います。

```sh
# Edu Share の論文メタを点検（既定は EDU_SHARE_BASE_URL または http://localhost:3000）
npm run audit-paper-meta

# 接続先や対象ステータス、規則を指定
npm run audit-paper-meta -- --base-url http://localhost:3000 --status ready
npm run audit-paper-meta -- --rule author_prose_fragment --limit 20

# 機械処理向け JSON / 表計算ソフト向け TSV 出力
npm run audit-paper-meta -- --json
npm run audit-paper-meta -- --tsv
```

このコマンドは読み取り専用であり、問題が見つかっても終了コード 0 で終了します（接続失敗・時間切れ・HTTP エラー・応答 JSON の形式不正時のみ 0 以外で終了）。見つかった値の修正は自動では行いません。なお、`GET /api/papers/meta` はログイン不要の公開データ（RLS 準拠）のみを返すため、公開されていない準備中の論文は環境によっては含まれません。

- **`npm run suggest-paper-fields`（分野の付け直し提案）**: `GET /api/papers/meta?include=description` から公開済みの論文メタと説明文を読み取り専用で取得し、`match.ts` のキーワード判定で付け直し提案（分野が空の論文、または「医療・健康」→「生命科学」・「物理」→「数学」に該当する論文）を出力します。AI は使わず、DB や R2 への書き込みも行いません。

```sh
# 既定の TSV 形式で提案を出力（既定は EDU_SHARE_BASE_URL または http://localhost:3000）
npm run suggest-paper-fields

# 接続先や件数上限を指定、または JSON 形式で出力
npm run suggest-paper-fields -- --base-url http://localhost:3000 --limit 20
npm run suggest-paper-fields -- --json
```
