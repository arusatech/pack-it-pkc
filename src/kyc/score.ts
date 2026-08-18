import type { KycPipelineConfig } from "./kyc-config.js";
import type { KycConfidenceBreakdown, KycFieldValidation, KycMatchResult, KycParsedField, KycStatus } from "./types.js";

function documentFormatScore(validations: KycFieldValidation[]): number {
  if (!validations.length) return 0;
  const valid = validations.filter((v) => v.valid).length;
  return valid / validations.length;
}

function fieldCompletenessScore(fields: KycParsedField[], expectedFieldKeys: readonly string[]): number {
  if (!expectedFieldKeys.length) return fields.length ? 1 : 0;
  const present = new Set(fields.filter((f) => f.value.trim()).map((f) => f.key));
  const hits = expectedFieldKeys.filter((k) => present.has(k)).length;
  return hits / expectedFieldKeys.length;
}

function resolveStatus(
  overall: number,
  faceMatchScore: number | null,
  config: KycPipelineConfig,
): KycStatus {
  const faceOk = faceMatchScore === null || faceMatchScore >= config.faceMatchThreshold;
  if (overall >= config.verifiedThreshold && faceOk) return "verified";
  if (overall >= config.reviewThreshold) return "needs_review";
  return "rejected";
}

export function calculateKycConfidenceScore(
  fields: KycParsedField[],
  validations: KycFieldValidation[],
  expectedFieldKeys: readonly string[],
  match: KycMatchResult | null,
  config: KycPipelineConfig,
): KycConfidenceBreakdown {
  const formatScore = documentFormatScore(validations);
  const completenessScore = fieldCompletenessScore(fields, expectedFieldKeys);
  const faceMatchScore = match ? match.score : null;

  const overall =
    faceMatchScore === null
      ? config.formatWeightNoFace * formatScore + config.completenessWeightNoFace * completenessScore
      : config.formatWeightWithFace * formatScore +
        config.completenessWeightWithFace * completenessScore +
        config.faceWeight * faceMatchScore;

  return {
    documentFormatScore: formatScore,
    fieldCompletenessScore: completenessScore,
    faceMatchScore,
    overall,
    status: resolveStatus(overall, faceMatchScore, config),
  };
}
