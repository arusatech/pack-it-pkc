/**
 * Light PKC runtime: unpack / pack / list helpers and OS-model wiring.
 * Hosts that only open a pack or connect the built-in model should import this
 * entry instead of the package barrel (which also pulls PDF / MarkItDown).
 */

export {
  isPkcMagic,
  isPkcMagicV1,
  isPkcMagicV2,
  unpackPkc,
  unpackPkcJson,
  type PkcDocument,
} from "./pkc/pack.js";
export { packStudyPkc, unpackStudyPkc } from "./pkc/pack-study.js";
export { videosForTopic } from "./pkc/study-video.js";
export { parseVideoTime, videoTranscriptToVtt } from "./pkc/video-transcript.js";
export { loadPkcForChat } from "./pkc/load-pkc-for-chat.js";
export { isPlayableStudyGame } from "./pkc/games/assemble-game.js";
export {
  studyListName,
  formatStudyAwardLine,
} from "./pkc/study-meta.js";
export {
  clampStudyIconSvg,
  studyListIconToDataUrl,
  STUDY_LIST_ICON_MAX_PX,
  type ResolvedStudyListIcon,
} from "./pkc/study-icon.js";
export {
  PKC_STUDY_VERSION,
  type PkcStudyDocument,
  type PkcStudyVideo,
  type PkcStudyVideoTranscript,
  type StudyGame,
} from "./pkc/study-types.js";
export {
  setSystemLlmPlugin,
  getSystemLlmStatus,
  getSystemLlmEngine,
  trySystemLlmComplete,
  type SystemLlmPlugin,
  type SystemLlmRequest,
  type SystemLlmStatus,
  type TextGenerationEngine,
} from "./inference/system-llm.js";
