/**
 * Public surface of agent-memory-hub. Host packages (the DSH thin adapter,
 * CLIs, panels) import ONLY from this barrel — never deep paths — so the
 * internal layout can move without breaking hosts.
 */

// Types
export type {
  KnowledgeType,
  KnowledgeStatus,
  KnowledgeScope,
  KnowledgeFrontmatter,
} from './core/types.js'
export type { Sequences } from './core/ids.js'
export type { LedgerAction, LedgerRecord } from './core/ledger.js'
export type { WriterLock, LockOptions, AcquireResult } from './core/lock.js'
export type { SaveKnowledgeInput, KnowledgeEntry } from './core/store.js'
export type { SearchHit, SearchIndex, SearchMetrics, SearchOptions, DetailLevel } from './core/search.js'
export type { PreflightResult, PreflightOptions } from './core/inject.js'
export type { JournalEntry, AppendJournalInput } from './core/journal.js'
export type { TranscriptRecord, DejaVu } from './core/transcript.js'
export type { ApprovalChannel } from './core/approval.js'

// Errors
export { ErrorCode, HubError } from './core/errors.js'

// Time + ids
export { nowIso, parseIso } from './core/time.js'
export { newLockToken } from './core/ids.js'

// Hub lifecycle
export {
  HUB_DIRS,  KNOWLEDGE_TYPES_DIR,
  HUB_CONFIG,
  HUB_README,
  LEDGER_FILE,
  SEQUENCES_FILE,
  LOCK_FILE,
  isHubInitialized,
  initHub,
  readHubConfig,
  knowledgeDir,
  historyDir,
  pendingDir,
  journalDir,
} from './core/hub.js'
export { migrateHub } from './core/migrate.js'
export type { MigrateHubOptions, MigrateHubResult } from './core/migrate.js'
export { federationStatus } from './core/federation.js'
export type { FederationStatus, FederationRemote, FederationTierCounts } from './core/federation.js'
export { configureFederation } from './core/federation-config.js'
export type { FederationConfigInput, FederationConfigResult } from './core/federation-config.js'
export { memoryLayer, memoryRole, layerLabel, roleForLayer, isMemoryLayer, isMemoryRole, MEMORY_LAYERS, MEMORY_ROLES } from './core/layers.js'
export type { MemoryLayer, MemoryRole } from './core/layers.js'
export {
  readFederationRegistry,
  listMaskedRemotes,
  revealRemote,
  upsertRemote,
  deleteRemote,
  setActiveRemote,
  saveAutoSync,
  addGroup,
} from './core/federation-registry.js'
export type { FederationRegistry, FederationRemoteRecord, MaskedRemote, FederationAutoSync, RemoteRole } from './core/federation-registry.js'
export { syncOnce, syncOnceAsync, runGitAsync, runProcessAsync } from './core/federation-runner.js'
export type { FederationSyncResult } from './core/federation-runner.js'

// Atomic writes
export { atomicWrite } from './core/atomic.js'

// Ledger + sequences
export { appendLedger, ledgerPath, readLedger, readSequences, writeSequences } from './core/ledger.js'

// Store
export {
  commitKnowledge,
  commitProposal,
  createProposal,
  deferProposal,
  deprecateEntry,
  hardDeleteEntry,
  isProposalDeferred,
  reopenProposal,
  restoreEntry,
  findTitleConflict,
  getEntry,
  listEntries,
  listProposals,
  renderKnowledgeMarkdown,
} from './core/store.js'

// Registry (ADR-0002 zero-config identity)
export {
  resolveWorkspace,
  registerWorkspace,
  readRegisteredWorkspaces,
  slugifyDir,
  workspaceIdFromOrigin,
} from './core/registry.js'
export type { ResolvedWorkspace } from './core/registry.js'

// Lock
export { acquireLock, heartbeatLock, releaseLock, assertFencing, isLockFresh, lockInfo, readLock } from './core/lock.js'

// Search
export { buildIndex, search, searchWithMetrics, emptyMetrics, tokenize, isVisible } from './core/search.js'

// Preflight / injection
export { preflight, preflightIndex, renderPack, estimateTokens } from './core/inject.js'

// Approval gate
export { requireApproval, isHumanChannel, HUMAN_CHANNELS } from './core/approval.js'

// Journal
export { appendJournal, readJournal, trimJournal } from './core/journal.js'

// Transcript (deja-vu)
export {
  indexTranscript,
  readTranscriptIndex,
  detectDejaVu,
  rebuildTranscriptIndex,
  TRANSCRIPT_INDEX_FILE,
} from './core/transcript.js'

// Extraction protocol (trigger-agnostic; ADR-0011)
export {
  buildExtractionMaterial,
  countLedgerEventsSince,
  readExtractState,
  writeExtractState,
  EXTRACT_STATE_FILE,
} from './core/extract.js'
export type { ExtractionMaterial, ExtractLedgerEvent, ExtractionMaterialOptions } from './core/extract.js'
export { validateHub } from './core/validate.js'
export type { ValidationReport, ValidationIssue } from './core/validate.js'

// Panel HTTP surface (ADR-0012: one audited local API for CLI + browser +
// embedded DSH sidebar panel). Host adapters embed these directly.
export { startServer, serverUrl, type ServeOptions } from './transport/http.js'
export { createApiState, gradeFor, type ApiState, type ApprovalGrade, type DistillCapabilities, type DistillModelOption } from './transport/server.js'

// Curation analysis (ADR-0017): dedupe / merge / aging review for scheduled
// Scheduled distillation (ADR-0031): schedule config + run records.
export {
  DISTILL_PROMPT_VERSION,
  closeReviewedRuns,
  computeDistillStatus,
  defaultDistillConfig,
  failRunRecord,
  finishRunRecord,
  isRunFinished,
  listRepairs,
  listRuns,
  newRepairId,
  newRunId,
  normalizeDistillConfig,
  onDistillConfigChanged,
  onRepairRequested,
  pendingDistillByRun,
  portableDistillPrompt,
  readDistillConfig,
  readRepair,
  readRun,
  requestRepair,
  rollbackDistill,
  startRunRecord,
  writeDistillConfig,
  writeRun,
} from './core/distill.js'
export type {
  DistillConfig,
  DistillModel,
  DistillRun,
  DistillRunCounts,
  DistillRunStatus,
  DistillSchedule,
  DistillScope,
  DistillStatus,
  DistillThresholds,
  RollbackDistillOptions,
  RollbackDistillResult,
  RepairRequest,
  RepairRequestInput,
  RepairStatus,
} from './core/distill.js'

// Shared `memory_distill` tool actions (MCP + DSH host): a scheduled session
// can run the whole loop without assuming a CLI on PATH.
export { runDistillAction, distillQueueDepth, type DistillToolAction } from './transport/distill-tool.js'

// extraction runs. Pure analysis — the human gate does the landing.
export {
  analyzeCurate,
  jaccard,
  type CurateKind,
  type CurateOptions,
  type CurateReport,
  type CurateRow,
} from './core/curate.js'
