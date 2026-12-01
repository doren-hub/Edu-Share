import { existsSync } from "node:fs";
import { join } from "node:path";
import { PACKAGE_ROOT, loadDotEnv, resolvePathMaybe } from "./env.ts";
import {
  DEFAULT_SHORT_STOP_PERCENT,
  DEFAULT_WEEKLY_STOP_PERCENT,
  defaultNotebookQuotaFiles,
  defaultNotebookQuotaUrls,
  type NotebookQuotaConfig,
} from "./notebook-quota.ts";
import { isStageId, type StageId, type StudioStageId } from "./state.ts";
import {
  parseStudioGenerateTokens,
  skipStudioStages,
  splitGenerateArg,
} from "./studio-select.ts";

export type AppConfig = {
  inboxDir: string;
  workDir: string;
  holdDir: string;
  duplicatesDir: string;
  eduShareBaseUrl: string;
  scispaceFolderUrl: string;
  notebooklmUrl: string;
  exportExtensionPath: string;
  chromeUserDataDir: string;
  eduShareEmail: string;
  eduSharePassword: string;
  stopOnError: boolean;
  headed: boolean;
  onlyFilename: string;
  fromStage: StageId | null;
  skipSlidesVideo: boolean;
  /** 今回生成する Studio 項目。省略時は 4 種すべて */
  studioGenerate: StudioStageId[];
  studioSkip: readonly StudioStageId[];
  studioGenerateExplicit: boolean;
  ignoreNotebookQuota: boolean;
  exitOnQuota: boolean;
  maxWaitingMinutes: number;
  noRevealLogin: boolean;
  newestFirst: boolean;
  notebookQuotaUrls: readonly string[];
  notebookQuotaFiles: readonly string[];
  notebookShortStopPercent: number;
  notebookWeeklyStopPercent: number;
};

export type CliOverrides = {
  inbox?: string;
  work?: string;
  hold?: string;
  duplicates?: string;
  stopOnError?: boolean;
  headed?: boolean;
  onlyFilename?: string;
  fromStage?: string;
  skipSlidesVideo?: boolean;
  generate?: string[];
  ignoreNotebookQuota?: boolean;
  exitOnQuota?: boolean;
  maxWaitingMinutes?: number;
  noRevealLogin?: boolean;
  newestFirst?: boolean;
  /** 短期枠の使用量がこの％を超えたら生成を止める */
  notebookShortStopPercent?: number;
  /** 週枠の使用量がこの％に達したら生成を止める */
  notebookWeeklyStopPercent?: number;
};

function stripTrailingSlash(u: string): string {
  return u.replace(/\/+$/, "");
}

export function parseArgv(argv: string[]): CliOverrides {
  const out: CliOverrides = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = () => argv[++i] ?? "";
    if (a === "--inbox") out.inbox = next();
    else if (a === "--work") out.work = next();
    else if (a === "--hold") out.hold = next();
    else if (a === "--duplicates") out.duplicates = next();
    else if (a === "--only") out.onlyFilename = next();
    else if (a === "--from") out.fromStage = next();
    else if (a === "--stop-on-error") out.stopOnError = true;
    else if (a === "--headless") out.headed = false;
    else if (a === "--headed") out.headed = true;
    else if (a === "--skip-slides-video") out.skipSlidesVideo = true;
    else if (a === "--generate") {
      const tokens = splitGenerateArg(next());
      if (tokens.length === 0) {
        throw new Error("--generate には slides / video / quiz / flashcards / all を指定してください");
      }
      out.generate = [...(out.generate ?? []), ...tokens];
    } else if (a === "--ignore-notebook-quota") out.ignoreNotebookQuota = true;
    else if (a === "--exit-on-quota") out.exitOnQuota = true;
    else if (a === "--max-waiting-minutes" || a === "--waiting-timeout-minutes") {
      const raw = next();
      const v = Number(raw);
      if (!raw || !Number.isFinite(v) || v < 0) {
        throw new Error(`${a} には 0 以上の数を指定してください`);
      }
      out.maxWaitingMinutes = v;
    } else if (a === "--no-reveal-login") out.noRevealLogin = true;
    else if (a === "--newest-first") out.newestFirst = true;
    else if (a === "--notebook-short-stop-percent") {
      out.notebookShortStopPercent = parseRequiredPercent(
        "--notebook-short-stop-percent",
        next(),
      );
    } else if (a === "--notebook-weekly-stop-percent") {
      out.notebookWeeklyStopPercent = parseRequiredPercent(
        "--notebook-weekly-stop-percent",
        next(),
      );
    }
  }
  return out;
}

export function envFlagEnabled(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

/** 引数 --headless / --headed が環境変数 HEADLESS より優先。未指定なら画面付き。 */
export function resolveHeaded(
  overrides: Pick<CliOverrides, "headed">,
  headlessEnv: string | undefined = process.env.HEADLESS,
): boolean {
  if (overrides.headed !== undefined) return overrides.headed;
  return !envFlagEnabled(headlessEnv);
}

/** 生成待ちタイムアウト（分）。--exit-on-quota 時は既定 60 分、手動時は既定 0（無効） */
export function resolveMaxWaitingMinutes(
  override: number | undefined,
  exitOnQuota: boolean,
  envValue: string | undefined = process.env.PAPER_MAX_WAITING_MINUTES,
): number {
  if (override !== undefined) return override;
  if (envValue !== undefined && envValue.trim() !== "") {
    const parsed = Number(envValue.trim());
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return exitOnQuota ? 60 : 0;
}

export function loadNotebookQuotaConfig(overrides: CliOverrides = {}): NotebookQuotaConfig {
  loadDotEnv(`${PACKAGE_ROOT}/.env`);
  return {
    ignoreNotebookQuota:
      overrides.ignoreNotebookQuota === true ||
      envFlagEnabled(process.env.IGNORE_NOTEBOOK_QUOTA),
    notebookQuotaUrls: defaultNotebookQuotaUrls(),
    notebookQuotaFiles: defaultNotebookQuotaFiles(),
    notebookShortStopPercent:
      overrides.notebookShortStopPercent ??
      envPercent("NOTEBOOK_SHORT_STOP_PERCENT", DEFAULT_SHORT_STOP_PERCENT),
    notebookWeeklyStopPercent:
      overrides.notebookWeeklyStopPercent ??
      envPercent(
        "NOTEBOOK_WEEKLY_STOP_PERCENT",
        DEFAULT_WEEKLY_STOP_PERCENT,
      ),
  };
}

export function loadConfig(overrides: CliOverrides): AppConfig {
  loadDotEnv(`${PACKAGE_ROOT}/.env`);
  const cwd = process.cwd();
  const quotaConfig = loadNotebookQuotaConfig(overrides);
  const inbox = overrides.inbox || process.env.PAPER_INBOX_DIR || "";
  const work = overrides.work || process.env.PAPER_WORK_DIR || "";
  if (!inbox.trim() || !work.trim()) {
    throw new Error(
      "PAPER_INBOX_DIR と PAPER_WORK_DIR を .env か --inbox / --work で指定してください。",
    );
  }
  let fromStage: StageId | null = null;
  if (overrides.fromStage) {
    if (!isStageId(overrides.fromStage)) {
      throw new Error(`不明な --from: ${overrides.fromStage}`);
    }
    fromStage = overrides.fromStage;
  }
  const ext = (process.env.NOTEBOOKLM_EXPORT_EXTENSION_PATH ?? "").trim();
  const envGenerate = (process.env.STUDIO_GENERATE ?? process.env.GENERATE ?? "").trim();
  const skipSlidesVideoFlag =
    overrides.skipSlidesVideo === true ||
    process.env.SKIP_SLIDES_VIDEO === "1" ||
    process.env.SKIP_SLIDES_VIDEO === "true";
  const generateTokens = [
    ...(overrides.generate ?? []),
    ...splitGenerateArg(envGenerate),
  ];
  const studioGenerateExplicit =
    generateTokens.length > 0 || skipSlidesVideoFlag;
  const studioGenerate = parseStudioGenerateTokens(
    generateTokens.length > 0
      ? generateTokens
      : skipSlidesVideoFlag
        ? ["quiz", "flashcards"]
        : [],
  );
  const studioSkip = skipStudioStages(studioGenerate);
  const skipSlidesVideo =
    studioSkip.includes("nlm-slides") && studioSkip.includes("nlm-video");
  const exitOnQuota =
    overrides.exitOnQuota === true ||
    envFlagEnabled(process.env.NOTEBOOK_EXIT_ON_QUOTA);
  const manualLogin = envFlagEnabled(process.env.PAPER_PIPELINE_MANUAL_LOGIN);
  return {
    inboxDir: resolvePathMaybe(inbox.trim(), cwd),
    workDir: resolvePathMaybe(work.trim(), cwd),
    holdDir: resolvePathMaybe(
      (overrides.hold || process.env.PAPER_HOLD_DIR || join(inbox.trim(), "..", "hold")).trim(),
      cwd,
    ),
    duplicatesDir: resolvePathMaybe(
      (overrides.duplicates || process.env.PAPER_DUPLICATES_DIR || join(work.trim(), "..", "duplicates")).trim(),
      cwd,
    ),
    eduShareBaseUrl: stripTrailingSlash(
      (process.env.EDU_SHARE_BASE_URL ?? "http://localhost:3000").trim(),
    ),
    scispaceFolderUrl: (
      process.env.SCISPACE_FOLDER_URL ??
      "https://scispace.com/folder/notebooks-enu289ww"
    ).trim(),
    notebooklmUrl: (process.env.NOTEBOOKLM_URL ?? "https://notebooklm.google.com/").trim(),
    exportExtensionPath: ext ? resolvePathMaybe(ext, cwd) : "",
    chromeUserDataDir: resolvePathMaybe(
      (process.env.CHROME_USER_DATA_DIR ?? ".chrome-profile").trim(),
      PACKAGE_ROOT,
    ),
    eduShareEmail: manualLogin ? "" : (process.env.EDU_SHARE_EMAIL ?? "").trim(),
    eduSharePassword: manualLogin ? "" : (process.env.EDU_SHARE_PASSWORD ?? "").trim(),
    stopOnError:
      overrides.stopOnError === true ||
      process.env.STOP_ON_ERROR === "1" ||
      process.env.STOP_ON_ERROR === "true",
    headed: resolveHeaded(overrides),
    onlyFilename: (overrides.onlyFilename ?? "").trim(),
    fromStage,
    skipSlidesVideo,
    studioGenerate,
    studioSkip,
    studioGenerateExplicit,
    ...quotaConfig,
    exitOnQuota,
    maxWaitingMinutes: resolveMaxWaitingMinutes(overrides.maxWaitingMinutes, exitOnQuota),
    noRevealLogin:
      overrides.noRevealLogin === true ||
      envFlagEnabled(process.env.NO_REVEAL_LOGIN),
    newestFirst:
      overrides.newestFirst === true ||
      process.env.NEWEST_FIRST === "1" ||
      process.env.NEWEST_FIRST === "true",
  };
}

function envPercent(key: string, fallback: number): number {
  const raw = (process.env[key] ?? "").trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/** 0〜100。空や範囲外はエラー。ちょうどこの％では止めず、超えたら止める。 */
export function parseRequiredPercent(flag: string, raw: string): number {
  const t = raw.trim();
  const n = Number(t);
  if (!t || !Number.isFinite(n) || n < 0 || n > 100) {
    throw new Error(`${flag} には 0 以上 100 以下の数を指定してください`);
  }
  return n;
}

export function helpText(): string {
  return `論文アップロード外部自動化ツール

使い方:
  npm start
  npm start -- --inbox /path/pdfs --work /path/work
  npm start -- --only paper.pdf --from sci-meta
  npm start -- --generate quiz,flashcards
  npm start -- --headless
  npm run repair-meta
  npm run repair-meta -- --only paper.pdf --headed
  npm run fill-inbox -- --source "/path/to/papers" --count 3
  npm run worker -- --only paper.pdf --headless

npm start は inbox 直下の PDF だけを、1論文ずつ worker で処理します。作業フォルダにあるだけの論文は対象にしません。SciSpace のメタ補修（Files 行が空、省略著者、画面文言の題名や掲載）は npm run repair-meta です。未処理 PDF をライブラリから inbox へ 3 件コピーするのは npm run fill-inbox です。npm start と同時には起動しません。--generate で slides / video / quiz / flashcards を選べます（複数可、all で全部）。指定した項目が生成待ちか完了になるまで次の論文の生成には進みません。同じプロファイルで Chrome を同時には開きません。Notebook の短期枠の使用量が上限（既定 85%、--notebook-short-stop-percent で変更）を超えているあいだは生成を止め、週枠が 100% ならリセット時刻まで待ちます。そのあいだは、処理中の inbox の論文について SciSpace と、できている生成物の Edu Share 登録を先に進めます。

必須: PAPER_INBOX_DIR と PAPER_WORK_DIR（.env または引数）

オプション:
  --inbox DIR          未処理 PDF のディレクトリ
  --work DIR           作業ディレクトリ（論文ごとのフォルダを作る）
  --only FILE.pdf      そのファイルだけ処理
  --from STAGE         その段階から再開（--only と併用、初回の worker のみ）
  --generate ITEMS     生成するもの。カンマ区切りまたは繰り返し。all で全部
                       slides / video / quiz / flashcards
  --stop-on-error      1件失敗で終了
  --headed             画面付きで Chrome を開く（既定）。デバッグ用
  --headless           ウィンドウを出さずに実行。ログインや追加確認のときだけ画面を出す
                       環境変数 HEADLESS=1 でも可。引数が優先
  --skip-slides-video  --generate quiz,flashcards と同じ（互換）
  --newest-first       新しい論文（変更日が新しい PDF）から処理
  --notebook-short-stop-percent N
                       短期枠の使用量がこの％を超えたら生成を止める（既定 85、0〜100）
                       環境変数 NOTEBOOK_SHORT_STOP_PERCENT より優先
  --ignore-notebook-quota  Notebook 利用量による停止をしない
  --exit-on-quota      Notebook 利用枠が上限に達し進められる作業が無くなったときにリセットを待たず終了コード 11 で終了
                       環境変数 NOTEBOOK_EXIT_ON_QUOTA=1 でも可
  --max-waiting-minutes N
                       進められる作業がなく生成待ちだけが指定分続いたら終了コード 16 で終了（--exit-on-quota 時は既定 60 分、0 で無効）
                       環境変数 PAPER_MAX_WAITING_MINUTES でも可
`;
}

export function assertConfigPaths(cfg: AppConfig): void {
  if (!existsSync(cfg.inboxDir)) {
    throw new Error(`入力ディレクトリがありません: ${cfg.inboxDir}`);
  }
}
