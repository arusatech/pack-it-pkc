export {
  packToPkc,
  unpackPkc,
  packPkcJson,
  unpackPkcJson,
  packPkcV2,
  unpackPkcV2,
  packIt,
  isPkcMagic,
  isPkcMagicV1,
  isPkcMagicV2,
  PKC_MAGIC,
  PKC_MAGIC_V2,
  PKC_VERSION,
  type PkcDocument,
  type PackOptions,
  type PackAndConvertOptions,
  type PkcBinaryAsset,
} from "./pack.js";

export {
  PKC_STUDY_VERSION,
  type StudyBlockKind,
  type StudyBBox,
  type StudyBlock,
  type StudyAsset,
  type RagChunk,
  type FlashCard,
  type Mcq,
  type StudyGameKind,
  type StudyGameDifficulty,
  type StudyGameBridgePermission,
  type StudyGameAsset,
  type StudyGameModule,
  type StudyGameBridge,
  type StudyGameSpec,
  type ChessGameSpec,
  type StudyGame,
  type StudyGamePlayer,
  type PkcStudyIcon,
  type PkcStudyDrive,
  type PkcStudyVideo,
  type PkcStudyVideoCue,
  type PkcStudyStats,
  type PkcStudyDocument,
} from "./study-types.js";

export {
  PKC_GAME_BRIDGE_SOURCE,
  STUDY_MULTIPLAYER_BRIDGE_PERMISSIONS,
  STUDY_RIDE_BRIDGE_PERMISSIONS,
  isPkcGameBridgeMessage,
  parseChessSessionPayload,
  buildChessMovePayload,
  buildChessFenPayload,
  parsePresenceUsers,
  type PkcGameCartToHostType,
  type PkcGameHostToCartType,
  type ChessSessionPayloadV1,
  type PkcGameBridgeEnvelope,
  type PkcPresenceMessage,
  type PkcLocationMessage,
} from "./bridge.js";
export {
  haversineMeters,
  filterNearbyUsers,
  estimateArrivalEta,
  formatEta,
  ridePhaseTarget,
  RIDE_DEFAULT_SPEED_MPS,
  createRideRequestId,
  createRideRoomId,
  buildRideRequestPayload,
  buildRideAcceptPayload,
  buildRideLockedPayload,
  buildRideLocationPayload,
  buildRidePickedUpPayload,
  buildRideCompletedPayload,
  buildRideCancelPayload,
  parseRideSessionPayload,
  RideLockRegistry,
  type GeoPoint,
  type RidePresenceUser,
  type RidePhase,
  type RideRequestPayloadV1,
  type RideAcceptPayloadV1,
  type RideLockedPayloadV1,
  type RideLocationPayloadV1,
  type RidePickedUpPayloadV1,
  type RideCompletedPayloadV1,
  type RideCancelPayloadV1,
  type RideSessionPayloadV1,
  type RideLockRecord,
} from "./ride/ride-session.js";
export {
  createRideStudyDocument,
  createRideStudyPkc,
  type CreateRideStudyPkcOptions,
} from "./ride/create-ride-pkc.js";
export {
  buildRideModule,
  RIDE_MODULE_VERSION,
  type RideConfig,
  type RideRole,
} from "./ride/build-ride-module.js";
export {
  handleRideCartMessage,
  buildHostLocationMessage,
  buildHostPresenceMessage,
  type RideHostOutbound,
  type RideHostHandleResult,
  type HandleRideCartMessageOptions,
} from "./ride/ride-host.js";

export {
  PKC_ASSET_SCHEME,
  isPkcAssetRef,
  pkcAssetRef,
  parsePkcAssetRef,
  parseDataUrl,
  assetToDataUrl,
  assetToObjectUrl,
  findStudyAsset,
  resolveBlockImageSrc,
  hashBytesHex,
  registerDataUrlAsset,
  rewriteMarkdownDataUrls,
  hydrateMarkdownAssetRefs,
  type StudyAssetMeta,
} from "./study-assets.js";

export { packStudyPkc, unpackStudyPkc } from "./pack-study.js";
export {
  mergeStudyDocuments,
  mergeStudyPkcFiles,
  type MergeStudySource,
  type MergeStudyDocumentsOptions,
  type MergeStudyPkcBytesInput,
  type MergeStudyPkcFilesOptions,
} from "./merge-study-pkc.js";
export {
  STUDY_GAME_MODULE_VERSION,
  STUDY_GAME_MAX_DOCUMENT_BYTES,
  assembleGameDocument,
  normalizeStudyGame,
  normalizeStudyGames,
  resolvePlayableGameHtml,
  isPlayableStudyGame,
  type AssembleGameDocumentOptions,
} from "./games/assemble-game.js";
export {
  createChessStudyDocument,
  createChessStudyPkc,
  type CreateChessStudyPkcOptions,
} from "./create-chess-pkc.js";
export {
  createCustomStudyDocument,
  createCustomStudyPkc,
  type CreateCustomStudyPkcOptions,
} from "./create-custom-pkc.js";
export {
  createBallSortStudyDocument,
  createBallSortStudyPkc,
  type CreateBallSortStudyPkcOptions,
} from "./create-ball-sort-pkc.js";
export {
  buildBallSortModule,
  BALL_SORT_VERSION,
  type BallSortConfig,
} from "./games/ball-sort/build-ball-sort-module.js";
export {
  createSudokuStudyDocument,
  createSudokuStudyPkc,
  type CreateSudokuStudyPkcOptions,
} from "./create-sudoku-pkc.js";
export {
  buildSudokuModule,
  SUDOKU_VERSION,
  type SudokuConfig,
  type SudokuDifficulty,
} from "./games/sudoku/build-sudoku-module.js";
export {
  createTicTacToeStudyDocument,
  createTicTacToeStudyPkc,
  type CreateTicTacToeStudyPkcOptions,
} from "./create-tic-tac-toe-pkc.js";
export {
  buildTicTacToeModule,
  TIC_TAC_TOE_VERSION,
  type TicTacToeConfig,
  type TicTacToeMode,
  type TicTacToeMark,
  type TicTacToeDifficulty,
} from "./games/tic-tac-toe/build-tic-tac-toe-module.js";
export {
  buildChessCartridgeHtml,
  buildChessGamePlayer,
  CHESS_PLAYER_VERSION,
  type ChessPlayerConfig,
} from "./games/chess/build-chess-player-html.js";
export { blocksToStudyDocumentParts, toStudyBlock } from "./study-from-blocks.js";
export {
  chunkStudyBlocks,
  textsForStudyBlock,
  splitSentences,
  packSentencesIntoChunks,
  type ChunkStudyBlocksOptions,
} from "./study-chunk.js";
export {
  STUDY_CHUNK_SIZE_TOKENS,
  STUDY_CHUNK_OVERLAP_TOKENS,
  STUDY_RAG_VECTOR_TOP_K,
  STUDY_RAG_BM25_TOP_K,
  STUDY_RAG_FUSE_TOP_K,
  STUDY_RAG_MIN_VECTOR_SCORE,
  STUDY_RAG_MIN_LEXICAL_OVERLAP,
  STUDY_RAG_TEMPERATURE,
  STUDY_RAG_TEMPERATURE_RETRY,
  STUDY_RAG_N_PREDICT,
  USEARCH_CONNECTIVITY,
  USEARCH_EXPANSION_ADD,
  USEARCH_EXPANSION_SEARCH,
  DEFAULT_STUDY_PIPELINE_CONFIG,
  resolveStudyPipelineConfig,
  STUDY_REPLY_WORDS_MIN,
  STUDY_REPLY_WORDS_MAX,
  estimateTokenCount,
  tokensToCharBudget,
  type StudyPipelineConfig,
} from "./study-rag-config.js";
export {
  generateFlashCards,
  generateMcqsFromFlashCards,
  buildFlashCardUnits,
  type StudyCardProgress,
} from "./study-cards.js";
export {
  generateStudyPkc,
  type GenerateStudyPkcOptions,
  type GenerateStudyPkcResult,
} from "./generate-study-pkc.js";
export {
  markdownToStudyBlocks,
  type MarkdownToStudyBlocksOptions,
} from "./markdown-to-study-blocks.js";
export {
  generateStudyPkcFromBytes,
  type GenerateStudyPkcFromBytesMeta,
  type GenerateStudyPkcFromBytesOptions,
} from "./generate-study-pkc-from-bytes.js";

export {
  loadPkcForChat,
  answerStudyQuestion,
  retrieveStudyContext,
  collectStudySearchChunks,
  clearStudyVectorIndexCache,
  ensureStudyChunkEmbeddings,
  fingerprintStudyCorpus,
  studyEmbeddingCacheKey,
  getDefaultStudyEmbeddingCache,
  clearDefaultStudyEmbeddingCache,
  resolveStudyChatImages,
  studyBm25,
  StudyBm25Index,
  fuseRankedLists,
  assessStudyRetrievalRelevance,
  buildStudyRagChatPrompt,
  buildStudyRagPlainPrompt,
  extractStudyReplyFromContext,
  clampStudyChatReply,
  polishStudyChatReply,
  formatStudyHtml,
  STUDY_CHAT_RAG_CLAMP,
  STUDY_CHAT_RAG_N_PREDICT,
  STUDY_CHAT_RAG_STOP,
  STUDY_CHAT_NO_CONTEXT_FALLBACK,
  type AnswerStudyQuestionOptions,
  type AnswerStudyQuestionResult,
  type StudyRetrieveResult,
  type StudyRetrieveMode,
  type RetrieveStudyContextOptions,
  type StudyEmbeddingCache,
  type StudyChunkEmbeddingRecord,
  type StudyChatImage,
  type RankedChunk,
  type Bm25Hit,
} from "./study-chat/index.js";

export {
  createStudyVectorIndex,
  createExactStudyVectorIndex,
  ExactCosineIndex,
  USearchVectorIndex,
  type StudyVectorBackend,
  type StudyVectorHit,
  type StudyVectorIndex,
  type StudyVectorRecord,
  type CreateStudyVectorIndexOptions,
  type USearchHnswOptions,
} from "./vector/index.js";
