import type { Locator, Page } from "playwright";
import { warn } from "./log.ts";
import {
  FLASHCARD_CARD,
  STUDIO_RELATIVE_TIME,
  isExplainerVideoCardText,
  isFailedStudioCardText,
  isVideoSourceRefusalText,
  isSlideDeckCardText,
  isSlideGenerationInProgress,
  isVideoGenerationInProgress,
  studioKindFromIcon,
  detectStudioCardKind,
  extractStudioIcon,
  type StudioCardKind,
} from "./studio-cards.ts";

export type { StudioCardKind };
export type StudioArtifactKind = "quiz" | "flashcards" | "slides";
export type StudioArtifactCard = {
  text: string;
  kind: StudioCardKind;
  ready: boolean;
  busy: boolean;
  failed: boolean;
  target: Locator;
  row: Locator;
};

const warnedUnknownIcons = new Set<string>();

/** Scope every lookup to an artifact row: source rows and creation tiles are not outputs. */
export async function studioArtifactCards(page: Page): Promise<StudioArtifactCard[]> {
  const modern = page.locator("artifact-library-item");
  const modernCount = await modern.count().catch(() => 0);
  const isModern = modernCount > 0;
  const rows = isModern ? modern : page.locator(".artifact-item-button, [data-artifact-id]");
  const count = isModern ? modernCount : await rows.count().catch(() => 0);
  const cards: StudioArtifactCard[] = [];
  for (let i = 0; i < count; i++) {
    const row = rows.nth(i);
    const visible = await row.isVisible({ timeout: 2_000 }).catch(() => false);
    if (!visible) continue;
    const raw = (await row.innerText({ timeout: 2_000 }).catch(() => "")).replace(/\s+/g, " ").trim();
    if (!raw) continue;

    // The first icon identifies the artifact. Later icons belong to controls;
    // even an unknown leading icon must not inherit their artifact kind.
    const iconTexts = await row.locator(".artifact-icon, mat-icon, .google-symbols, .material-symbols-outlined")
      .allTextContents().catch(() => []);
    let icon = iconTexts.map(value => value.trim().toLowerCase()).find(Boolean) ?? "";
    let kind: StudioCardKind = icon ? studioKindFromIcon(icon) : null;
    if (icon && kind === null) {
      // 任意題名の誤判定を避けるため other のままにするが、取りこぼしに気づけるよう警告を出す（#365）。
      kind = "other";
      if (!warnedUnknownIcons.has(icon)) {
        warnedUnknownIcons.add(icon);
        warn(`Studio カードの未知のアイコン名「${icon}」を other として扱います: ${raw.slice(0, 60)}`);
      }
    }

    // If still not determined, extract leading icon from card text (e.g. "copy 未読 ...", "未読 copy ...")
    if (kind === null) {
      const textIcon = extractStudioIcon(raw);
      if (textIcon) {
        icon = textIcon;
        kind = studioKindFromIcon(textIcon);
      }
    }

    // In modern artifact items without recognizable icon, mark as other so arbitrary titles aren't misidentified
    if (kind === null && isModern) {
      kind = "other";
    }

    const text = icon && !raw.startsWith(`${icon} `) ? `${icon} ${raw}` : raw;
    const buttons = row.locator("button.artifact-stretched-button, button[aria-labelledby^='artifact-labels-']");
    const syncIcons = await row.locator("mat-icon, .google-symbols, .material-symbols-outlined").allTextContents().catch(() => []);
    const hasRetryButton = (await row.getByRole("button", { name: /^(?:再試行|Retry)$/i }).count().catch(() => 0)) > 0;
    const failed = hasRetryButton || isFailedStudioCardText(raw);
    const busy = !failed && syncIcons.some(value => value.trim() === "sync");
    const buttonCount = await buttons.count().catch(() => 0);
    const target = buttonCount === 1 ? buttons.first() : row;
    const ready = !failed && (!isModern || buttonCount === 1) && buttonCount < 2 && STUDIO_RELATIVE_TIME.test(raw) && !busy;
    cards.push({
      text,
      kind,
      ready,
      busy,
      failed,
      target,
      row,
    });
  }
  return cards;
}

function matchesKind(card: StudioArtifactCard, kind: StudioArtifactKind | "video"): boolean {
  if (card.kind !== null) return card.kind === kind;
  if (kind === "quiz") return /クイズ|\bQuiz\b/i.test(card.text);
  if (kind === "flashcards") return FLASHCARD_CARD.test(card.text);
  if (kind === "video") {
    return (
      isExplainerVideoCardText(card.text) ||
      isVideoGenerationInProgress(card.text) ||
      (/動画解説|Video overview|解説動画/i.test(card.text) && (card.busy || card.failed))
    );
  }
  return (
    /スライド資料|Slide deck|スライドデッキ/i.test(card.text) &&
    (isSlideDeckCardText(card.text) || isSlideGenerationInProgress(card.text))
  );
}

/** Returns true if a non-failed card for the given kind exists, including cards currently generating/syncing. */
export async function hasStudioArtifact(page: Page, kind: StudioArtifactKind): Promise<boolean> {
  return (await studioArtifactCards(page)).some(card => matchesKind(card, kind) && !card.failed);
}

/** Returns true if a card for the given kind exists and is currently syncing/busy. */
export async function hasBusyStudioArtifact(
  page: Page,
  kind: StudioArtifactKind | "video",
): Promise<boolean> {
  return (await studioArtifactCards(page)).some(card => matchesKind(card, kind) && card.busy);
}

/** Returns true if a non-failed card for the given kind exists and is still generating (syncing or undated). */
export async function hasInProgressStudioArtifact(
  page: Page,
  kind: StudioArtifactKind | "video",
): Promise<boolean> {
  return (await studioArtifactCards(page)).some(
    card => matchesKind(card, kind) && !card.failed && (card.busy || !card.ready),
  );
}

/** Returns true if a failed card for the given kind exists (e.g. showing a Retry button). */
export async function hasFailedStudioArtifact(
  page: Page,
  kind: StudioArtifactKind | "video",
): Promise<boolean> {
  return (await studioArtifactCards(page)).some(card => matchesKind(card, kind) && card.failed);
}

/** Returns short text summaries for in-progress cards of the given kind (for diagnostic logging). */
export async function inProgressStudioArtifactSummaries(
  page: Page,
  kind: StudioArtifactKind | "video",
): Promise<string[]> {
  return (await studioArtifactCards(page))
    .filter(card => matchesKind(card, kind) && !card.failed && (card.busy || !card.ready))
    .map(card => card.text.slice(0, 80));
}

/** Returns short text summaries for failed cards of the given kind (for diagnostic logging). */
export async function failedStudioArtifactSummaries(
  page: Page,
  kind: StudioArtifactKind | "video",
): Promise<string[]> {
  return (await studioArtifactCards(page))
    .filter(card => matchesKind(card, kind) && card.failed)
    .map(card => card.text.slice(0, 80));
}

/** Returns how many failed video cards carry the source-refusal message (not a transient failure). */
export async function refusedVideoArtifactCount(page: Page): Promise<number> {
  return (await studioArtifactCards(page)).filter(
    card => card.failed && isVideoSourceRefusalText(card.text),
  ).length;
}

/** Returns true if a card for the given kind exists and is completed and ready to open. */
export async function hasReadyStudioArtifact(page: Page, kind: StudioArtifactKind): Promise<boolean> {
  return (await studioArtifactCards(page)).some(card => matchesKind(card, kind) && card.ready);
}

export async function openStudioArtifact(page: Page, kind: StudioArtifactKind): Promise<boolean> {
  const card = (await studioArtifactCards(page)).find(card => matchesKind(card, kind) && card.ready);
  if (!card) return false;
  // The stretched button covers the title and timestamp; clicking either text can time out.
  await card.target.click({ timeout: 5_000 });
  return true;
}
