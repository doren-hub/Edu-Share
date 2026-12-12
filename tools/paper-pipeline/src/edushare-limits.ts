/**
 * Edu Share の入力上限（src/lib/api-input-schemas.ts の testPatchSchema / uploadFormSchema）に
 * パイプライン側で値を収める。Edu Share 本体の上限は変えない。
 */
export const EDU_TITLE_MAX = 200;
export const EDU_AUTHOR_MAX = 200;
export const EDU_AUTHORS_MAX_COUNT = 24;
export const EDU_VENUE_MAX = 400;
export const EDU_DOI_MAX = 200;

/** 上限を超える文字列を、区切りのよいところ（空白・句読点）で短くする。区切りが無ければ上限で切る */
export function shortenAtBoundary(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const head = t.slice(0, max);
  // 切れ目が単語の途中にならないよう、直前の区切りまで戻る（戻りすぎるときは上限で切る）
  const cut = Math.max(
    head.lastIndexOf(" "),
    head.lastIndexOf("、"),
    head.lastIndexOf("。"),
    head.lastIndexOf(","),
    head.lastIndexOf(";"),
    head.lastIndexOf("　"),
  );
  const out = cut >= max * 0.6 ? head.slice(0, cut) : head;
  return out.replace(/[\s,;、。:：-]+$/u, "").trim();
}

/** 著者列（カンマ区切り）を 1 人 200 字・24 人までにする。超える分は送らない */
export function limitAuthorNames(authors: string): string {
  const names = authors
    .split(/\s*[,，、;；]\s*/u)
    .map((a) => a.trim())
    .filter((a) => a && a.length <= EDU_AUTHOR_MAX)
    .slice(0, EDU_AUTHORS_MAX_COUNT);
  return names.join(", ");
}

/** 掲載誌を 400 字までにする */
export function limitVenue(venue: string): string {
  return shortenAtBoundary(venue, EDU_VENUE_MAX);
}

/** DOI は短くすると別の DOI になる。形が DOI でない、または長すぎるときは送らない */
export function usableDoiForEduShare(doi: string): string {
  const t = doi.trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "");
  if (t.length > EDU_DOI_MAX) return "";
  return /^10\.\d{4,9}\/\S+$/.test(t) ? t : "";
}

/** 発表年は西暦 4 桁（19xx / 20xx）だけ送る */
export function usableYearForEduShare(year: string): string {
  const t = year.trim();
  return /^(?:19|20)\d{2}$/.test(t) ? t : "";
}

/** 論文ページの SciSpace 欄の保存結果文を分類する */
export type SciSpaceSaveNote = "saved" | "warning" | "error";

export const SCISPACE_SAVE_NOTE_RE =
  /メタ情報を保存しました|検出できませんでした|著者が未設定|入力が不正です|保存に失敗|保存できません|失敗しました/;

export function classifySciSpaceSaveNote(text: string): SciSpaceSaveNote {
  if (/検出できませんでした|著者が未設定/.test(text)) return "warning";
  if (/メタ情報を保存しました/.test(text)) return "saved";
  return "error";
}
