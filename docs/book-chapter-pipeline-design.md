# 書籍を章ごとに区切って生成・出題する方法の調査・方針案（Issue #346）

## 1. 背景と目的

書籍用の inbox（Issue #345）に入った書籍 PDF を、章などの学習単位に区切って NotebookLM での生成（スライド・動画・クイズ・単語帳）および Edu Share での出題に使えるようにするための方式を決める。

本調査では、現行の Edu Share 本体・DB スキーマ・`tools/paper-pipeline` の実装を確認したうえで、公開されている実書籍 PDF 2 冊（英語・日本語、約 500 ページ）およびスキャン再現 PDF を使った手元の検証結果を踏まえ、各論点の選択肢と推奨案、ならびに実装 Issue 一覧をまとめる。

### 判断に使う観点

1. **人の手間**: 1 冊ごとに人がページ範囲やメタ情報を手入力する必要があるか
2. **変更の大きさ**: `tools/paper-pipeline` だけで済むか、Edu Share のアプリ・DB 変更も必要か
3. **生成と出題の質**: 区切った単位が学習・出題の単位として適切か
4. **NotebookLM の利用枠の消費**: 1 冊で何回分の Studio 生成を消費するか
5. **本番データへの影響**: マイグレーションの安全性、既存の論文一覧・関連グラフ・表示が変わらないこと

---

## 2. 推奨方針の要約（結論）

| 論点 | 推奨案 |
| --- | --- |
| **区切り方** | **3 段階ハイブリッド**: (1) 任意の手動定義ファイル（`<book>.chapters.json`）最優先 → (2) PDF のしおり（`pdfjs-dist` の `getOutline()`）で自動分割（前付・索引の除外と 50〜60p 超大章の子しおり再分割を含む） → (3) しおり無し時は 30 ページ等分にフォールバック |
| **スキャン PDF・OCR** | **paper-pipeline（ローカル macOS）で章分割後に自動 OCR** し、透明テキスト層付き PDF を生成してから NotebookLM と Edu Share へ渡す。OCR エンジンは追加導入不要で日本語精度が高い **macOS Vision (`VNRecognizeTextRequest`) + PDFKit** を第一候補（代替: `ocrmypdf` + `tesseract-lang`） |
| **サイズ・圧縮** | 章分割でデジタル書籍は 0.4〜2 MB 程度に収まる。**50 MB 超の章のみ** Ghostscript で 150 DPI へ段階圧縮（OCR が必要な場合は **圧縮前に高解像度で OCR → 画像層のみ圧縮**、かつ圧縮後に小さくなった場合のみ採用）。それでも 150 MB 超ならさらにページ分割 |
| **Edu Share での持ち方** | **章ごとに 1 つの `tests` 行**として登録し、**`document_type` に `'book'` を追加**する。書籍単位のグルーピング用に nullable な書籍メタ列（`book_title`, `chapter_number`, `chapter_title` 等）を `tests` に追加。既存 `'paper'` には一切影響させない |
| **SciSpace の利用** | **書籍では使わない（スキップ）**。書名・著者・章題は PDF メタデータ・しおり・ファイル名・任意マニフェストからローカル取得する |
| **Edu Share 取り込み・出題の修正** | (1) `'book'` では `stripReferencesSection` を無効化、(2) `pickContextChunkContentsForQuiz` の `select("*")` を列指定（`embedding` 除外）＋件数上限付きに修正、(3) チャンク登録のバッチ化または上限保護、(4) 章 PDF 50 MB 制限＋将来的に `/api/tests/upload` のストリーム化 |
| **NotebookLM 利用枠対策** | 既存の枠制御（`notebook-quota.ts`）を流用しつつ、書籍用に Studio 対象を絞れる設定（例: 動画は既定スキップしクイズ・単語帳・スライド優先）と 1 回あたりの処理章数上限を設ける |

---

## 3. 各論点の選択肢と検討

### 3.1 区切り方（しおり・等分・手動指定）

| 選択肢 | 人の手間 | 変更の大きさ | 生成・出題の質 | 枠消費 | 評価 |
| --- | --- | --- | --- | --- | --- |
| **A. PDF のしおり（アウトライン）で自動分割** | 最小（自動） | 小（`pdfjs-dist` + `gs`） | 高い（章単位） | 適正（前付除外必須） | デジタル書籍の主軸に最適。しおり無し本には使えない |
| **B. ページ数で機械的に等分（例: 30p ごと）** | 最小（自動） | 最小 | 中（章の途中で切れる） | 適正 | スキャン本などしおり無し時のフォールバックに最適 |
| **C. 人が 1 冊ごとに範囲を指定** | 大（毎回手作業） | 小 | 最高 | 最小限に絞れる | 全冊必須にすると運用が続かないが、上書き手段としては有用 |
| **D. 3 段階ハイブリッド（手動上書き → しおり → 等分）** | **最小（通常は自動、必要時のみ介入）** | **小** | **高い** | **適正** | **推奨** |

#### しおり分割で必須の補正ルール（実書籍検証から判明）

4 章の実測で、実際の技術書 PDF のトップレベルしおりには次の偏りがあることを確認した。

- 表紙・目次・ライセンス・序文・謝辞・索引など **1〜3 ページの細かい項目が 7〜8 個** 並んでいる。これをそのまま 1 章扱いにすると 1 冊で 20〜32 回分の NotebookLM 生成枠を浪費する。
- 一方で中核の章は **118〜124 ページ** に達する（`Pro Git` 第 7 章）。このまま 1 ソースにするとクイズ・スライドの粒度が粗くなり、チャンク数も膨らむ。

したがって、しおり抽出には以下の 3 ルールを組み込む。

1. **前付・後付の除外またはスキップ**: タイトルが `表紙 / 目次 / Table of Contents / License / ライセンス / Preface / 序文 / 謝辞 / Dedications / Contributors / Index / 索引` 等に一致し、かつ 5 ページ未満の項目は生成対象から除外する（設定で含めることも可能）。
2. **極小章の結合**: 5 ページ未満の独立項目が本文中にあれば前後の章に統合する。
3. **大章の再分割**: 1 章が閾値（既定 **50 ページ**）を超える場合、子しおり（`item.items`）を展開して 20〜50 ページ程度のまとまりに再分割する。子しおりが無ければページ等分で分割する。

---

### 3.2 スキャンだけ（文字のない）PDF の扱いと OCR の実施場所

#### 各システムの現状

- **NotebookLM**: 検索可能なテキストレイヤーを前提とする。画像のみのスキャン PDF は読み込み失敗や認識不良が起きやすく、事前に OCR でテキスト層を付与しておく必要がある。
- **SciSpace**: 100 MB 以内で OCR 処理に対応しているが、書籍では SciSpace を使わない方針（3.5 節）のため依存しない。
- **Edu Share 本体**: `src/lib/ingest-pdf.ts` は `pdfjs-dist`（`extractPdfTextByPage`）と `pdf-parse` のみで OCR 機能を持たない。テキスト 0 文字の PDF を登録すると `chunks.length === 0` となり、`processing_error` が設定されて `canStartNewAutoQuiz`（`src/lib/document-chunks.ts`）が `false` になり、LLM 新規出題が使えない。

#### OCR の実施場所の比較

| 選択肢 | 人の手間 | 変更の大きさ | 生成・出題の質 | 本番影響 | 評価 |
| --- | --- | --- | --- | --- | --- |
| **A. paper-pipeline（ローカル macOS）で章分割後に自動 OCR** | 最小 | 中（pipeline のみ） | 高（NotebookLM と Edu Share の両方にテキスト層が入る） | なし | **推奨** |
| **B. Edu Share サーバー側で OCR** | 最小 | 大（ネイティブ依存・メモリ・タイムアウト対策） | 中（NotebookLM にはテキスト層が渡らない） | 負荷増 | 不採用 |
| **C. 人が事前に OCR 済み PDF だけ投入** | 大 | なし | 高 | なし | 任意併用のみ（既にテキスト層がある PDF は A でも自動スキップする） |

#### ローカル OCR エンジンの比較（現行 macOS 環境の確認結果を含む）

現行の macOS 環境を確認したところ、以下が導入済み／未導入であった。

- 導入済み: `gs` (Ghostscript 10.07.1), `tesseract` (5.5.3、ただし言語データは `eng`, `osd`, `snum` のみで **`jpn` / `jpn_vert` は未導入**), `swift` (Apple Swift 6.2.4 / macOS Vision framework & PDFKit 標準搭載), `node` (v24.12.0), `pdfjs-dist` (4.10.38)
- 未導入: `ocrmypdf`, `qpdf`, `pdfinfo`, `pdftotext`, `pypdf`, `PyMuPDF (fitz)`

| エンジン | 追加導入 | 日本語対応 | 速度・精度（実測） | 評価 |
| --- | --- | --- | --- | --- |
| **A1. macOS Vision (`VNRecognizeTextRequest`, `.accurate`) + PDFKit** | **不要（macOS 標準）** | `ja-JP` / `en-US` 標準対応、縦書きにも強い | 日本語 5.3 秒/p・英語 2.1 秒/p、図中の英字含め高精度 | **第一候補（推奨）** |
| **A2. `ocrmypdf` + `tesseract-lang`** | `brew install ocrmypdf tesseract-lang`（オーナー作業） | `jpn` + `jpn_vert` 追加後に対応 | 英語 3.3 秒/p（Tesseract 単体）、PDF への透明テキスト埋め込みが完成品 | 代替案（透明テキスト PDF 生成を自前実装したくない場合に有力） |

※ テキスト有無の判定には `tools/paper-pipeline/src/pdf-grounding.ts` の `isScannedPdfText`（空白除外 100 文字未満）を流用し、章単位でテキストが無い場合のみ OCR を実行する。

---

### 3.3 区切った後の大きさと圧縮・画質

#### 上限の整理

- **NotebookLM**: 1 ソース最大 **200 MB**・**50 万語**（ページ数制限なし）
- **SciSpace**: 1 ファイル最大 **100 MB**（書籍では不使用のため制約外）
- **Edu Share 本体**: `next.config.ts` の `middlewareClientMaxBodySize: "200mb"` / `serverActions.bodySizeLimit: "200mb"`。ただし `/api/tests/upload` は `middleware` での本文複製 + `req.formData()` + `ingestPdfForTest` の `Buffer.from(await getObjectBytes(...))` でサーバーメモリに複数回展開されるため、実運用上の安全ラインは **50 MB 以下**（絶対上限 100 MB 未満）が望ましい。

#### 圧縮の設計（実測の注意点を含む）

1. **デジタル書籍**: 実測では 16〜124 ページの章が **0.4〜1.6 MB**（1.4 万〜11 万文字）であり、圧縮なしで全上限に余裕で収まる。
2. **高解像度スキャン書籍**: 300 DPI カラーでは 50 ページで 100〜250 MB に達し得るため、**50 MB 超の章 PDF に対してのみ** Ghostscript (`gs -sDEVICE=pdfwrite`) で圧縮する。
3. **処理順序（重要）**: OCR が必要なスキャン PDF は、**必ず圧縮前の高解像度状態で OCR を実行し、透明テキスト層を付与した後に画像層だけをダウンサンプル圧縮**する（先に 72〜100 DPI へ落とすと漢字・添字の OCR 精度が大きく低下する）。
4. **肥大化防止（実測で判明）**: 4 章の実測で、Flate 圧縮された白黒中心の画像 PDF に `-dPDFSETTINGS=/ebook` を掛けると JPEG 再圧縮により **1.1 MB → 1.3 MB に逆に増えた**。したがって、圧縮後は必ず `outputBytes < inputBytes` を確認し、小さくなった場合のみ採用する。
5. **段階的フォールバック**:
   - 50 MB 以下: そのまま使用
   - 50 MB 超: 150 DPI ダウンサンプル（カラー/グレー Bicubic + モノクロ 300 DPI 維持）
   - なお 100 MB 超: 120 DPI へ再圧縮（`/screen` 相当の 72 DPI は可読性低下が大きいため最終手段）
   - なお 150 MB 超: その章をページ数で 2 分割して再処理

---

### 3.4 Edu Share での持ち方（粒度と `document_type`）

#### 現行コードの制約

- `supabase/migrations/002_rag_and_public_read.sql`: `document_type check (document_type in ('past_exam', 'paper'))`
- `src/app/api/tests/upload/route.ts` (L182-220): `past_exam` 以外はすべて `paper` 扱いとなり、**著者が 1 人以上必須**（`論文では著者を1人以上選択してください`）。
- 論文専用画面・API（`src/app/tests/paper/page.tsx`, `src/app/api/papers/graph/route.ts`, `src/app/api/papers/[id]/related/route.ts`, `src/app/api/papers/[id]/ask/route.ts`, `src/app/api/papers/[id]/study-status/route.ts` 等）の 20 箇所以上が `document_type = 'paper'` を直接参照している。特に `/api/papers/graph` は 200 件を超えるとグラフ描画を制限する閾値（`THRESHOLD = 200`）を持つ。

#### 粒度の比較

| 選択肢 | 変更の大きさ | 生成・出題の質 | 本番データ影響 | 評価 |
| --- | --- | --- | --- | --- |
| **A. 章ごとに 1 つの `tests` 行にする**（任意で `book_title` / `chapter_number` / `chapter_title` 列を持つ） | **小〜中** | **高**（1 章 = 1 ノートブック = スライド・動画・CSV・出題・質問・学習ステータスが 1 対 1） | **極小（nullable 列追加のみ）** | **推奨** |
| **B. 1 冊を 1 つの `tests` 行にして子テーブル `chapters` を持つ** | **極大**（資料・チャンク・セッション・ステータスすべてに章 FK が必要） | 中 | 大（既存リレーション全面改修） | 不採用 |

#### 種別 (`document_type`) の比較

| 選択肢 | 変更の大きさ | 既存論文への影響 | 著者必須・メタ適合性 | 評価 |
| --- | --- | --- | --- | --- |
| **A. `document_type` に `'book'` を追加** | 中（CHECK 制約拡張 + スキーマ・UI・API に `'book'` 分岐追加） | **ゼロ**（論文一覧・関連グラフ・メタ監査に書籍章が混ざらない） | 書籍では著者任意・DOI/掲載誌不要・書名/章番号を自然に持てる | **推奨** |
| **B. 既存の `'paper'` に相乗り** | 小 | **悪化**（1 冊 10〜20 章が論文一覧・200 件制限の関連グラフ・DOI 監査に混入） | 著者必須のまま（ダミー値が必要） | 不採用 |

#### 本番マイグレーションの安全性

- 新規追加のみ（破壊的変更なし）:
  1. `tests.document_type` の `CHECK` 制約を `('past_exam', 'paper', 'book')` へ拡張（既存の `'past_exam'`, `'paper'` 行は一切書き換えない）。
  2. `tests` に nullable 列を追加（例: `book_title text`, `chapter_number int`, `chapter_title text`）。
  3. 既存の `paper_study_status` / `/api/papers/[id]/ask` 等は必要に応じて `document_type in ('paper', 'book')` へ広げるか、書籍用ルート/タブ（`/tests/book`）を追加する。既存論文一覧（`/tests/paper`）と論文関連グラフ（`/api/papers/graph`）は `document_type = 'paper'` のまま維持する。

---

### 3.5 書籍で SciSpace を使うか

| 選択肢 | 人の手間 | 変更の大きさ | 品質・安定性 | 評価 |
| --- | --- | --- | --- | --- |
| **A. 書籍では SciSpace を使わない（スキップ）** | 最小 | 小（書籍フローで `sci-upload` / `sci-meta` をバイパス） | 高（論文 DB 誤一致・100 MB 上限・待機遅延がなくなる） | **推奨** |
| **B. 書籍でも SciSpace を使う** | 中（誤メタの修正が必要） | 最小 | 低（章 PDF に DOI・掲載誌がなく誤判定・タイムアウトが多発） | 不採用 |

書籍のメタ情報は次の優先順位でローカル取得する:
1. 任意マニフェスト（`<book>.chapters.json` の `bookTitle`, `authors`, `publisher`, `publicationYear`, `industries`）
2. PDF の Info 辞書（`Title`, `Author`）およびしおりの章題
3. ファイル名（例: `書名.pdf` → 書名、`第01章 使い始める` → 章題）

---

### 3.6 Edu Share の取り込み・出題で書籍に合わない点と対策

コード調査で確認した 4 点それぞれの現状と推奨対策をまとめる。

| # | 現行コードの箇所と問題 | 書籍での影響 | 推奨対策 |
| --- | --- | --- | --- |
| 1 | **`src/lib/strip-references-section.ts`**（`ingestPdfForTest` から無条件呼び出し）: 最初の `参考文献 / References / Bibliography` 見出し行より後ろを全文切り捨てる | 章末に参考文献があり、その後ろに練習問題・まとめ・次章が続く構成だと本文が丸ごと欠落する | `ingestPdfForTest` に `documentType` を渡し、**`'book'` では `stripReferencesSection` を呼ばない**（または末尾 15% 以降のみ除外するオプションにする。初期はシンプルに `'book'` で無効化を推奨） |
| 2 | **`src/lib/ingest-pdf.ts` (L64-82)** + `037_atomic_pdf_chunks.sql` (`replace_test_pdf_chunks`): 全チャンク＋1536 次元ベクトルを 1 回の JSONB 引数で送信 | 全冊 500 ページ（約 1,445 チャンク）だと 1 回の RPC ペイロードが **約 29 MB** に達しタイムアウト・サイズ上限エラーの恐れ | **第一対策は章分割**（1 章 15〜50 ページなら 100〜280 チャンク・2〜5 MB に収まる）。**第二対策**として、チャンク数が閾値（例: 300 件）を超える場合に備え、ステージング＋バッチ追加 RPC による分割送信（トランザクション切替維持）へ拡張する |
| 3 | **`src/lib/quiz-chunk-coverage.ts` (L168)**: `admin.from("document_chunks").select("*").eq("test_id", testId)` で **件数上限なし・`embedding` 列込み** で全件取得 | チャンク数が多い教材で PostgREST 既定 1,000 行上限に当たるうえ、巨大な `embedding` ベクトルを毎回全行メモリ展開してしまう | `select("id, content, pdf_page")` に絞って `embedding` を除外し、`.order("chunk_index", { ascending: true }).limit(500)` 等の上限を設ける（`src/app/api/papers/[id]/ask/route.ts` は既に `embedding` を除外済みだが、こちらも上限確認を行う） |
| 4 | **`src/app/api/tests/upload/route.ts` / `next.config.ts` / `src/lib/ingest-pdf.ts`**: 上限 200 MB のまま `middleware` が本文複製し、`req.formData()` と `Buffer.from(await getObjectBytes(...))` が全体をメモリに載せる | 100〜200 MB のスキャン PDF を登録するとサーバーが OOM / タイムアウトする恐れ | **短期**: 書籍パイプライン側で章 PDF を **50 MB 以下**に抑えてから登録する。<br>**中長期**: Issue #193 / #213（動画・スライド）と同様に `/api/tests/upload` の middleware 除外＋presigned URL 直アップロード化を行い、サイズ上限を明示する |

---

### 3.7 NotebookLM の利用枠の消費対策

現行の `tools/paper-pipeline` は 1 教材につき Studio 生成を 4 回（スライド・動画・クイズ・単語帳）実行する。1 冊を 10〜15 章に分割すると 1 冊あたり **40〜60 回分** の消費となり、短期枠（既定 85% 停止）や週枠（100% 停止）を論文と取り合う。

- **必須対策**:
  1. 前付・索引の自動除外により、不要な 5〜8 章分（20〜32 回分）の生成を省く。
  2. 既存の `notebook-quota.ts` の枠監視をそのまま共有し、枠到達時は安全に中断・再開する。
  3. 書籍用オプション（例: `BOOK_STUDIO_STAGES`、既定で `quiz,flashcards,slides` または動画任意、および 1 回の定期実行で着手する最大章数）を設け、論文処理の枠を枯渇させない運用にする。

---

## 4. 実際の書籍 PDF 2 冊での手動検証結果

### 4.1 検証環境と対象 PDF

本リポジトリ内に書籍 PDF は含まれていないため、CC BY-NC-SA 3.0 で公開されている実書籍 PDF 2 冊（英語・日本語）を一時ディレクトリへ取得し、リポジトリ内の `pdfjs-dist`・`src/lib/chunk-text.ts`・`src/lib/strip-references-section.ts`、およびローカルの Ghostscript / macOS Vision / Tesseract を使って実測した（取得した PDF はリポジトリには含めない）。

- **書籍 1（英語・しおり付き技術書）**: *Pro Git* 2nd Edition（`progit/progit2` 公式リリース `progit.pdf`、501 ページ、18.8 MB）
- **書籍 2（日本語・しおり付き技術書）**: *Pro Git 日本語版*（`progit/progit2-ja` 公式リリース `progit.pdf`、528 ページ、12.6 MB）
- **スキャン再現 PDF**: 書籍 1・2 の第 1 章先頭 10 ページを Ghostscript `pdfimage24`（200 DPI）で画像のみの PDF へラスタライズして検証（しおり無し・テキスト層なし）

### 4.2 しおり読み取り・全冊チャンク化の実測

`pdfjs-dist` の `doc.getOutline()` + `getDestination()` + `getPageIndex()` でトップレベルしおりと全ページテキストを抽出した結果:

| 対象 PDF | サイズ | ページ数 | トップしおり数 | 前付・索引数 | 本文章のページ幅 | 全冊テキスト（空白除外） | 全冊チャンク数 (`chunkText`) | 抽出時間 |
| --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: |
| `progit-en.pdf`（全冊） | 18.8 MB | 501 p | 22 件 | 9 件（1〜3p） | 16〜118 p（最長: Ch.7 *Git Tools* 118p） | 720,730 字 | **1,445 件** | 2.53 秒 |
| `progit-ja.pdf`（全冊） | 12.6 MB | 528 p | 21 件 | 8 件（1〜3p） | 16〜124 p（最長: Ch.7 *Git のさまざまなツール* 124p） | 491,715 字 | **857 件** | 4.94 秒 |

**得られた知見**:
- `pdfjs-dist`（既存依存）だけで英語・日本語どちらのしおりも正確にページ番号へ解決できた。
- トップレベルしおりをそのまま使うと 1〜3 ページの前付・索引が 8〜9 件も独立章になり、逆に最大章は 124 ページに達する。**前付除外＋50 ページ超の子しおり再分割が必須**であることを確認した。
- 全冊そのまま取り込むと 857〜1,445 チャンクになり、1536 次元ベクトル込みの単一 RPC ペイロードが 17〜29 MB に達し、さらに `select("*")` の既定 1,000 行上限にも引っかかることを確認した。

### 4.3 章分割（Ghostscript）と章単位テキスト抽出の実測

`gs -q -dNOPAUSE -dBATCH -sDEVICE=pdfwrite -dFirstPage=X -dLastPage=Y` で章を切り出し、`pdfjs-dist` + `chunkText` を実行した結果:

| 分割サンプル | ページ範囲 | 分割時間 | 分割後サイズ | テキスト（空白除外） | チャンク数 |
| --- | --- | ---: | ---: | ---: | ---: |
| `ja-ch1.pdf`（日本語 Ch.1 使い始める） | pp. 12–27（16p） | 1.57 秒 | **425 KB** | 14,355 字 | 126 件 |
| `ja-ch7.pdf`（日本語 Ch.7 最大章） | pp. 230–353（124p） | 5.28 秒 | **1.6 MB** | 110,143 字 | 276 件 |
| `en-ch1.pdf`（英語 Ch.1 Getting Started） | pp. 16–31（16p） | 3.93 秒 | **615 KB** | 22,852 字 | 147 件 |

- 章分割は 1 章 1.6〜5.3 秒と高速で、ファイルサイズも 0.4〜1.6 MB へ大幅に縮小された。

### 4.4 スキャン PDF 再現・圧縮・OCR の実測

書籍 1・2 の第 1 章先頭 10 ページを 200 DPI 画像 PDF に変換して検証した結果:

| 対象 | サイズ | `pdfjs-dist` 抽出文字数 | チャンク数 | 備考 |
| --- | ---: | ---: | ---: | --- |
| `ja-scan-200dpi.pdf`（10p） | 1.1 MB | **0 字** | **0 件** | Edu Share では「自動抽出できませんでした」で出題不可 |
| `en-scan-200dpi.pdf`（10p） | 1.2 MB | **0 字** | **0 件** | 同上 |
| `ja-scan-ebook.pdf`（`/ebook` 150 DPI 圧縮） | **1.3 MB** | 0 字 | 0 件 | Flate 白黒画像を JPEG 再圧縮したため **逆に肥大化**（サイズ比較が必須） |
| `ja-scan-screen.pdf`（`/screen` 72 DPI 圧縮） | 974 KB | 0 字 | 0 件 | 縮小はできたが 72 DPI は小文字・漢字の劣化が大きい |

同スキャン PDF に対するローカル OCR の実測:

| OCR エンジン | 対象 | 認識文字数（空白除外） | 処理時間 | 速度 | 認識サンプルの品質 |
| --- | --- | ---: | ---: | ---: | --- |
| **macOS Vision** (`ja-JP` + `en-US`, `.accurate`) | `ja-scan-200dpi.pdf`（10p） | **9,573 字** | 53.28 秒 | 5.33 秒/p | 日本語本文（`この章は、Gitを使い始めることについてのものです…`）および図中の英語ラベル（`Local Computer / Checkout / Version Database`）とも誤認識ほぼなし |
| **macOS Vision** (`en-US`, `.accurate`) | `en-scan-200dpi.pdf`（10p） | **14,659 字** | 20.57 秒 | 2.06 秒/p | 本文・図表ラベルとも高精度 |
| **Tesseract 5.5.3** (`eng`, `--psm 3`) | `en-scan-200dpi.pdf`（1p のみ） | 1,567 字 | 3.28 秒 | 3.28 秒/p | 英語は良好だが、現環境に `jpn` / `jpn_vert` 未導入 |

### 4.5 手動検証の制約・残確認事項

- 本検証は公開技術書（横書き・きれいな組版）およびラスタライズ再現 PDF で実施した。
- 書籍 inbox（#345）に入るオーナー所有の実際の紙スキャン書籍（**縦書き日本語・2 段組・傾き/影・ルビ・数式を含むもの**）については、実装着手前または Phase 1 の試運転時に 1〜2 冊で macOS Vision OCR の精度と圧縮画質をスポット確認することを推奨する。

---

## 5. 実装のための Issue 一覧（推奨順・完了条件付き）

方針確定後、以下の順序で 1 つずつ実装・レビューする（Issue #345 で書籍用 inbox が用意されている前提）。

### Issue A: `[機能追加] Edu Share に書籍種別（book）と書籍メタ列を追加し、書籍の取り込み・出題を安全化する`
- **ラベル**: `type: 機能追加`, `domain: ソフト`
- **概要**:
  - `supabase/migrations/` に新規 SQL マイグレーションを追加（適用はオーナー作業）:
    - `tests.document_type` の `CHECK` 制約に `'book'` を追加（既存 `'past_exam'`, `'paper'` 行は変更しない）
    - `tests` に nullable 列 `book_title`, `chapter_number`, `chapter_title` を追加
  - `src/lib/types.ts`, `src/lib/api-input-schemas.ts`, `src/app/api/tests/upload/route.ts`, `src/app/api/tests/[id]/route.ts` で `'book'` を受理（書籍では著者 `paper_authors` を任意化）
  - `src/lib/ingest-pdf.ts` で `document_type === 'book'` のとき `stripReferencesSection` をスキップ
  - `src/lib/quiz-chunk-coverage.ts` の `pickContextChunkContentsForQuiz` を `select("id, content, pdf_page")`（`embedding` 除外）＋件数上限付きに修正
  - 既存の論文一覧（`/tests/paper`）と論文関連グラフ（`/api/papers/graph`）が `document_type = 'paper'` のまま変わらず、書籍一覧・表示（`/tests/book` またはタブ）が動作すること
- **完了条件**:
  - [ ] マイグレーション SQL が追加され、`npm run db:check-apply-all` が通る（本番適用はしない）
  - [ ] `'book'` のアップロード・更新・取り込み（参考文献見出し以降が保持されること）・出題（`embedding` を取得せず上限付きで読むこと）の単体・PGlite テストが追加され、`npm test` / `npm run lint` / `npm run typecheck` が通る
  - [ ] 既存の `'paper'` / `'past_exam'` のテストと挙動が一切変わらない

### Issue B: `[機能追加] paper-pipeline: 書籍 PDF を章ごとに自動分割・サイズ圧縮する前処理モジュールを追加する`
- **ラベル**: `type: 機能追加`, `domain: ソフト`
- **概要**:
  - `pdfjs-dist` の `getOutline()` でしおりを解析し、前付・索引除外、極小章結合、50 ページ超の大章の子しおり再分割を行う分割計画器を実装
  - 同名の `<book>.chapters.json` があれば手動指定を優先し、しおりが無い場合は既定 30 ページ等分にフォールバック
  - Ghostscript (`gs -sDEVICE=pdfwrite`) で章 PDF を書き出し、50 MB 超の章のみ 150 DPI → 120 DPI へ段階圧縮（圧縮前後でバイト数を比較し、縮小した場合のみ採用）。なお 150 MB 超ならさらにページ分割
- **完了条件**:
  - [ ] 手動マニフェスト優先・しおり自動分割（前付除外・大章再分割）・しおり無し等分の計画ロジックが純粋関数として単体テストされている
  - [ ] 圧縮でサイズが増えた場合に元ファイルを維持するテストがある
  - [ ] `tools/paper-pipeline` の `npm test` と `npm run typecheck` が通る

### Issue C: `[機能追加] paper-pipeline: スキャン（文字なし）書籍 PDF にローカル OCR で透明テキスト層を付与する`
- **ラベル**: `type: 機能追加`, `domain: ソフト`
- **概要**:
  - 章分割後の各章 PDF に対して `isScannedPdfText` でテキスト有無を判定し、テキストが無い章のみ OCR を実行する
  - macOS 標準の Swift + Vision (`VNRecognizeTextRequest`, `.accurate`, `ja-JP` + `en-US`) + PDFKit で透明テキスト層付き PDF を出力する（圧縮が必要な場合は必ず OCR の後に圧縮を実行する）
  - 既にテキスト層がある PDF は OCR をスキップし、OCR 失敗時は元 PDF を壊さず明示エラーで停止する
- **完了条件**:
  - [ ] テキストあり PDF は OCR スキップ、テキストなし PDF は OCR 経路に入る判定テストがある
  - [ ] OCR → 圧縮の順序が保証されている
  - [ ] 実機（オーナー確認含む）で日本語スキャン章 PDF から Edu Share の `extractPdfTextByPage` が本文を抽出できることを確認する手順がドキュメント化されている

### Issue D: `[機能追加] paper-pipeline: 書籍用 inbox（#345）から章単位で NotebookLM 生成・Edu Share 登録を行うフローを追加する`
- **ラベル**: `type: 機能追加`, `domain: ソフト`
- **依存**: Issue #345, Issue A, Issue B, Issue C
- **概要**:
  - 書籍用 inbox（#345）の PDF を Issue B・C で章 PDF 群へ展開し、章ごとに状態ファイル（`state.json`）を持って処理する
  - SciSpace ステップ（`sci-upload`, `sci-meta`）をスキップし、書名・著者・章番号・章題をローカルメタから設定する
  - 既存の `notebook-quota.ts` を共有しつつ、書籍用の生成対象（`BOOK_STUDIO_STAGES`、例: 動画スキップ可）と 1 回あたりの処理章数上限を設定可能にする
  - Edu Share へ `document_type = 'book'`（`book_title`, `chapter_number`, `chapter_title` 付き）で登録し、NotebookLM 成果物（スライド・動画・クイズ・単語帳）を紐付ける
- **完了条件**:
  - [ ] 書籍フローで SciSpace が呼ばれず、章単位で NotebookLM → Edu Share (`document_type = 'book'`) へ登録される状態遷移テストがある
  - [ ] 利用枠上限・章数上限に達したとき途中章から安全に再開できるテストがある
  - [ ] 既存の論文パイプラインの挙動が変わらない

### Issue E: `[機能改善] Edu Share の本体 PDF アップロードとチャンク登録を大容量向けに堅牢化する`（任意・中長期）
- **ラベル**: `type: 機能改善`, `domain: ソフト`
- **概要**:
  - `replace_test_pdf_chunks` をチャンク数が多い場合でも安全に動くバッチ登録方式へ拡張する
  - `/api/tests/upload` を動画・スライド（Issue #193 / #213）と同様に middleware 除外＋ストリーム／presigned URL 方式へ移行し、サーバーメモリ展開を抑える
- **完了条件**:
  - [ ] 大量チャンク（例: 1,000 件超）の分割投入と失敗時ロールバックが PGlite テストで検証されている
  - [ ] `/api/tests/upload` のサイズ上限・ストリーム処理・認証・所有者確認がテストされている
