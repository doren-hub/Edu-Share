// 試作 B（マージしない）: status.json に、直近の回の終了コード・段階・打ち切り済みの件数を足す。
// B1: schema_version を 2 に上げる。B2: 版を 1 のまま項目だけ足す（未知の項目を捨てる読み手は壊れない）。
import type { RunFinish, ScheduledStatus } from "../scheduled-status.ts";
import type { ReportState } from "./a-runs-log.ts";

export interface StatusAdditions {
  last_phase: RunFinish["phase"] | null;
  last_exit_code: number | null;
  given_up_count: number | null;
  last_report_state: ReportState | null;
}

export type ScheduledStatusV2 = Omit<ScheduledStatus, "schema_version"> & StatusAdditions & { schema_version: 2 };
export type ScheduledStatusV1Plus = ScheduledStatus & StatusAdditions;

/** run-result.json の状態。pipeline 以外の段階では読まない。壊れて読めなかった場合は呼び出し側が reportBroken で伝える。 */
export function reportState(run: RunFinish, reportBroken = false): ReportState {
  if (run.phase !== "pipeline") return "not_applicable";
  if (reportBroken) return "broken";
  if (!run.report) return "missing";
  return run.report.crashed ? "crashed" : "ok";
}

function additions(run: RunFinish | undefined, reportBroken = false): StatusAdditions {
  return {
    last_phase: run?.phase ?? null,
    last_exit_code: run && Number.isSafeInteger(run.code) && run.code >= 0 && run.code <= 255 ? run.code : null,
    given_up_count: run?.report?.given_up_count ?? null,
    last_report_state: run ? reportState(run, reportBroken) : null,
  };
}

/** B1: 版を上げる。版 1 しか読まない読み手（Orbit #315 など）は記録全体を「不明」にする。 */
export function toStatusV2(status: ScheduledStatus, run?: RunFinish, reportBroken = false): ScheduledStatusV2 {
  return { ...status, ...additions(run, reportBroken), schema_version: 2 };
}

/** B2: 版 1 のまま足す。版 1 の読み手は足した項目を捨て、今までどおり読める。 */
export function toStatusV1Plus(status: ScheduledStatus, run?: RunFinish, reportBroken = false): ScheduledStatusV1Plus {
  return { ...status, ...additions(run, reportBroken) };
}
