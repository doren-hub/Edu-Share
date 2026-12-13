# 定期実行の機械向けの実行記録: 3案の試作と比較（#376）

2026-12-13。試作はブランチ `codex/run-record-trial`（基点 origin/main 55e16aa、マージしない）の `src/run-record-trial/` にある。既存の scheduled-status.ts・scheduled-status-cli.ts・run-report.ts・scheduled-run.sh は変えていない。定期実行（launchd、npm start）は動かしていない。

## 結論（主人に決めてほしいこと）

**勧め: 案B2（status.json に版1のまま3項目を足す）を先に入れ、回ごとの推移が要ると分かった時点で案Aを足す。案Cの集計スクリプトは、A・B の効き目を確かめる道具として残す。**

| | A: runs.jsonl（直近 N 回） | B1: status.json 版2 | B2: status.json 版1のまま項目を足す | C: ログを手元で集計 |
|---|---|---|---|---|
| 版1で `crashed` だった回の段階・終了コード | 分かる | 分かる | 分かる | 過去の分だけ分かる |
| 回ごとの推移（inbox 件数・打ち切り件数） | 分かる（直近 48 回） | 直近の回だけ | 直近の回だけ | 終了コードと段階だけ。件数は残っていない |
| 既存の読み手（paper-pipeline 自身・Orbit #315） | 影響なし | **壊れる**（下記） | 影響なし | 影響なし |
| 新しい記録を書く処理 | 追加（書き直しを原子的に置き換え） | 既存の書き込みに足すだけ | 既存の書き込みに足すだけ | なし |
| Orbit 側に要る変更 | 新しいソースの定義と結び付け（#335） | 版2を読めるようにしてから出す順番が要る | 足した3項目を読む許可を足すだけ | なし（Orbit には渡さない） |
| 論文名・パスが入る余地 | なし（列挙・範囲つき整数を実行時に検査） | なし（同左） | なし（同左） | 出力は数だけ。生のログは AI に渡さない |

## 試作で分かったこと

### C: 実例の集計（2026-11-01〜12-13 の定期実行ログ、705 回）

`node --import tsx src/run-record-trial/c-collect-cases.ts <scheduled-run.log>` で 0.7 秒。読むのは scheduled-run.sh の固定の行と、ERROR/WARN 行の書き出しの固定語だけ。

| 版1の reason（見積もり） | 回数 | 版1だけで切り分けられるか |
|---|---|---|
| report_needed（終了コード 0・1・16。reason は run-result.json 次第） | 416 | その回の件数は版1にもある。ただし過去の回の件数は残っていない |
| quota | 93 | できる |
| edushare_unreachable | 59 | できる |
| fill_permission | 50 | できる |
| **crashed** | **37** | **できない**。37 回すべて「判断の段階で終了コード 2」。2026-11-23〜24 の1件の障害。ログにも ERROR 行はない |
| login_required | 27 | できる（サービス名も版1にある） |
| no_status_write（ロック競合で見送り） | 13 | 状態は書かれない |
| not_running（終わりの行がない） | 5 | A・B でも足せない（回の始まりの記録が要る） |
| interrupted / already_running / dry_run | 2 / 2 / 1 | できる |

- 版1で `crashed` だった回では、A・B の「段階・終了コード」だけで「判断の処理が落ちた」と分かった。この期間には、`crashed` の中の run-result.json の欠落・壊れ・report.crashed の例はなかった（終了コード 1 で失敗 0 件の回は、run-result.json が残っていないので数えられない）。
- パイプラインの ERROR/WARN（PDF が見つからない 120 回、Edu Share 79 回、オーケストレータ 54 回など）は、ログにしかない。A・B はわざと持たない。持たせるなら、固定の分類の回数だけを A に足す案になる（今回は試作していない）。
- 過去の run-result.json は回ごとに上書きされて残っていない。終了コード 0 の 409 回は、ログからは「完了」「進まなかった」「打ち切り済みだけ」を区別できない。#360 の空回りのような推移を後から見るには、A が要る。

### B: 版を上げると壊れる

- paper-pipeline 自身の readStatus は版1以外を「前回なし」として扱う。版2を書いた次の回は、同じ停止でも incident_id が変わり、通知がもう一度出る。テスト「B1 は版1の読み手に前回なしと読まれ…」で確かめた。Orbit #315 も版1だけを読むので、Orbit を先に両対応にしないと記録全体が「不明」になる。
- B2（版1のまま `last_phase`・`last_exit_code`・`given_up_count`・`last_report_state` を足す）は、どちらの読み手も壊さない。同じ停止は通知しないこともテストで確かめた。
- `last_report_state`（ok・missing・broken・crashed・not_applicable）は、Fable の指摘（`crashed` に5つの場合が潰れている）を受けて足した。

### A: 別ファイル

- 1 行 1 回、直近 48 回・64 KiB まで。書き直しは一時ディレクトリから rename で置き換える。読むときは許可した項目だけで組み直し、合わない行は捨てる。
- reason は今は正規表現で検査している。本実装では scheduled-status.ts の Reason の一覧を export して、列挙で検査する。
- Orbit に渡すには、新しいソースの定義と部署との結び付け（orbit-office #335）が要る。

## 試作のテスト

```
cd tools/paper-pipeline
PAPER_PIPELINE_LOG_FILE=off node --import tsx --test src/run-record-trial/run-record-trial.test.ts   # 13 件成功
npx tsc --noEmit                                                                                     # 成功
```

試験データの論文名・パスはすべて架空。C の出力に架空の論文名・パスが出ないこともテストしている。

## 次の Issue（主人が選んだ案で起票する）

- B2 を選ぶ場合: scheduled-status.ts に3項目と report_state を足す。scheduled-status-cli.ts で壊れた run-result.json を broken として渡す。Orbit #315 の読み取りで、足した項目を許可する。
- A も選ぶ場合: runs.jsonl の書き込みを scheduled-status-cli.ts の finish に入れる。Orbit では #335 の後にソースを足す。
