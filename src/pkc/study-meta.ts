import type {
  PkcStudyAward,
  PkcStudyCompetition,
  PkcStudyDocument,
  PkcStudyOwner,
} from "./study-types.js";

function trimText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** List name: displayName, then title. */
export function studyListName(
  doc: Pick<PkcStudyDocument, "displayName" | "title"> | null | undefined,
  fallback = "",
): string {
  return trimText(doc?.displayName) || trimText(doc?.title) || fallback;
}

export function normalizeStudyDisplayName(value: unknown): string | undefined {
  const text = trimText(value);
  return text || undefined;
}

export function normalizeStudyAward(value: unknown): PkcStudyAward | undefined {
  if (typeof value === "string") {
    const prize = value.trim();
    return prize ? { prize } : undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const raw = value as { prize?: unknown; label?: unknown; motion?: unknown };
  const prize = trimText(raw.prize);
  if (!prize) return undefined;
  const label = trimText(raw.label);
  const motion = trimText(raw.motion);
  return {
    prize,
    ...(label ? { label } : {}),
    ...(motion ? { motion } : {}),
  };
}

export function normalizeStudyOwner(value: unknown): PkcStudyOwner | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as { publicId?: unknown; name?: unknown };
  const publicId = trimText(raw.publicId).toUpperCase();
  if (!publicId) return undefined;
  const name = trimText(raw.name);
  return {
    publicId,
    ...(name ? { name } : {}),
  };
}

export function normalizeStudyCompetition(
  value: unknown,
): PkcStudyCompetition | undefined {
  if (typeof value === "string") {
    const rules = value.trim();
    return rules ? { rules } : undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const rules = trimText((value as { rules?: unknown }).rules);
  return rules ? { rules } : undefined;
}

/** Short line for pack lists: the prize text, plus a custom label when one is packed. */
export function formatStudyAwardLine(
  award: PkcStudyAward | null | undefined,
): string {
  const prize = trimText(award?.prize);
  if (!prize) return "";
  const label = trimText(award?.label);
  if (!label) return prize;
  if (prize.toLowerCase().startsWith(label.toLowerCase())) return prize;
  return `${label} ${prize}`;
}
