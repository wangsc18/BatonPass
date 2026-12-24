/**
 * First Real-User Controlled Trial Fixtures & Resettable Workspace Materializer.
 *
 * Implements the parallel trial-preparation pack specified in:
 * - `docs/engineering/HARNESS_OF_HARNESSES_LANDING_FINAL.md` (§2.1, §2.3, §2.4, §四)
 * - `docs/engineering/HARNESS_OF_HARNESSES_CONSENSUS.md` (`#trial`, `#handoff`)
 * - `packages/protocol/src/landing.ts` (`TemplateColumnMapping`, `SpreadsheetRow`, etc.)
 *
 * Invariants:
 * - Strictly zero external npm dependencies (Node built-ins + `@batonpass/protocol` types only).
 * - Strictly zero personal paths (all persisted manifests store relative paths only).
 * - Strictly disjoint fictional companies, visit IDs, buildings, emails (`.example.test`),
 *   and quote values across `set-a`, `set-b`, and `set-c` with equivalent difficulty.
 * - Deterministic, idempotent materialization and fail-closed workspace reset.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DeliveryEvidenceLevel,
  OutOfScopeExitChannelId,
  SpreadsheetIdentityKey,
  SpreadsheetRow,
  TemplateColumnMapping,
} from '@batonpass/protocol';
import { FILE_CANDIDATE_SCOPE_NOTICE } from '@batonpass/protocol';

export const TRIAL_WORKSPACE_SENTINEL = 'batonpass-trial-workspace-v1' as const;

export const TRIAL_PROBLEM_SET_IDS = ['set-a', 'set-b', 'set-c'] as const;
export type TrialProblemSetId = (typeof TRIAL_PROBLEM_SET_IDS)[number];

/**
 * Canonical 9-column schema shared across Template 1, Template 2, M0-7 `.xlsx` codec,
 * M2 field-level merge, and M3 clean attachment audit.
 */
export const CANONICAL_VISIT_COLUMNS = [
  'visitId',
  'companyId',
  'companyName',
  'arrivalTime',
  'walkingSegment',
  'address',
  'notes',
  'quoteAmount',
  'quoteQuarter',
] as const;

export type CanonicalVisitColumn = (typeof CANONICAL_VISIT_COLUMNS)[number];

/** Allowed columns for a clean single-company customer confirmation workbook. */
export const CLEAN_CONFIRMATION_ALLOWED_COLUMNS: readonly CanonicalVisitColumn[] = [
  'visitId',
  'companyId',
  'companyName',
  'arrivalTime',
  'walkingSegment',
  'address',
  'notes',
  'quoteAmount',
  'quoteQuarter',
];

/** Allowed columns when sharing a pricing-redacted schedule draft (e.g. layout helper). */
export const SCHEDULE_ONLY_ALLOWED_COLUMNS: readonly CanonicalVisitColumn[] = [
  'visitId',
  'companyId',
  'companyName',
  'arrivalTime',
  'walkingSegment',
  'address',
  'notes',
];

export type CanonicalVisitRow = Record<CanonicalVisitColumn, string>;

// ---------------------------------------------------------------------------
// Two Fixed Templates + Explicit Bidirectional Column Mappings (§2.3)
// ---------------------------------------------------------------------------

export const TRIAL_TEMPLATE_V1: TemplateColumnMapping = {
  templateId: 'visit-template-v1',
  headerToCanonical: {
    visitId: 'visitId',
    companyId: 'companyId',
    companyName: 'companyName',
    arrivalTime: 'arrivalTime',
    walkingSegment: 'walkingSegment',
    address: 'address',
    notes: 'notes',
    quoteAmount: 'quoteAmount',
    quoteQuarter: 'quoteQuarter',
  },
  canonicalToHeader: {
    visitId: 'visitId',
    companyId: 'companyId',
    companyName: 'companyName',
    arrivalTime: 'arrivalTime',
    walkingSegment: 'walkingSegment',
    address: 'address',
    notes: 'notes',
    quoteAmount: 'quoteAmount',
    quoteQuarter: 'quoteQuarter',
  },
  requiredCanonicalColumns: [...CANONICAL_VISIT_COLUMNS],
};

/**
 * Template 2: explicit renamed Chinese headers AND reordered column layout
 * (company/visit identity shifted and quote/notes swapped) to test Step ②
 * template switch without relying on column position or row index.
 */
export const TRIAL_TEMPLATE_V2_HEADERS: readonly string[] = [
  '公司名称',
  '拜访编号',
  '公司编号',
  '预计到达时间',
  '现场备注',
  '步行路线段',
  '拜访地址',
  '报价季度',
  '报价金额',
] as const;

export const TRIAL_TEMPLATE_V2: TemplateColumnMapping = {
  templateId: 'visit-template-v2',
  headerToCanonical: {
    公司名称: 'companyName',
    拜访编号: 'visitId',
    公司编号: 'companyId',
    预计到达时间: 'arrivalTime',
    现场备注: 'notes',
    步行路线段: 'walkingSegment',
    拜访地址: 'address',
    报价季度: 'quoteQuarter',
    报价金额: 'quoteAmount',
  },
  canonicalToHeader: {
    companyName: '公司名称',
    visitId: '拜访编号',
    companyId: '公司编号',
    arrivalTime: '预计到达时间',
    notes: '现场备注',
    walkingSegment: '步行路线段',
    address: '拜访地址',
    quoteQuarter: '报价季度',
    quoteAmount: '报价金额',
  },
  requiredCanonicalColumns: [...CANONICAL_VISIT_COLUMNS],
};

export const TRIAL_TEMPLATES = {
  v1: TRIAL_TEMPLATE_V1,
  v2: TRIAL_TEMPLATE_V2,
} as const;

export function getTemplateHeadersInOrder(mapping: TemplateColumnMapping): string[] {
  if (mapping.templateId === TRIAL_TEMPLATE_V2.templateId) {
    return [...TRIAL_TEMPLATE_V2_HEADERS];
  }
  return Object.keys(mapping.headerToCanonical);
}

export function mapCanonicalRowToTemplate(
  canonicalRow: CanonicalVisitRow,
  mapping: TemplateColumnMapping,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const header of getTemplateHeadersInOrder(mapping)) {
    const canonicalKey = mapping.headerToCanonical[header] as CanonicalVisitColumn | undefined;
    if (!canonicalKey) {
      throw new Error(`Template ${mapping.templateId} has unmapped header: ${header}`);
    }
    out[header] = canonicalRow[canonicalKey];
  }
  return out;
}

export type TemplateRowMapResult =
  | { ok: true; row: CanonicalVisitRow }
  | { ok: false; unmappedHeaders: string[]; missingCanonicalColumns: string[] };

export function mapTemplateRowToCanonical(
  rawRow: Record<string, string>,
  mapping: TemplateColumnMapping,
): TemplateRowMapResult {
  const unmappedHeaders: string[] = [];
  const partial: Partial<CanonicalVisitRow> = {};

  for (const [header, value] of Object.entries(rawRow)) {
    const canonical = mapping.headerToCanonical[header] as CanonicalVisitColumn | undefined;
    if (!canonical) {
      unmappedHeaders.push(header);
      continue;
    }
    partial[canonical] = value;
  }

  const missingCanonicalColumns: string[] = [];
  for (const required of mapping.requiredCanonicalColumns) {
    const key = required as CanonicalVisitColumn;
    if (partial[key] === undefined) {
      missingCanonicalColumns.push(required);
    }
  }

  if (unmappedHeaders.length > 0 || missingCanonicalColumns.length > 0) {
    return { ok: false, unmappedHeaders, missingCanonicalColumns };
  }

  return { ok: true, row: partial as CanonicalVisitRow };
}

export type TemplateConversionResult =
  | { ok: true; headers: string[]; rows: Array<Record<string, string>> }
  | { ok: false; unmappedHeaders: string[]; missingCanonicalColumns: string[] };

export function convertRowsBetweenTemplates(
  rawRows: Array<Record<string, string>>,
  fromMapping: TemplateColumnMapping,
  toMapping: TemplateColumnMapping,
): TemplateConversionResult {
  const converted: Array<Record<string, string>> = [];
  for (const rawRow of rawRows) {
    const mapped = mapTemplateRowToCanonical(rawRow, fromMapping);
    if (!mapped.ok) {
      return mapped;
    }
    converted.push(mapCanonicalRowToTemplate(mapped.row, toMapping));
  }
  return {
    ok: true,
    headers: getTemplateHeadersInOrder(toMapping),
    rows: converted,
  };
}

export function toSpreadsheetRows(rows: CanonicalVisitRow[]): SpreadsheetRow[] {
  return rows.map((row, index) => ({
    visitId: row.visitId,
    companyId: row.companyId,
    fields: { ...row },
    originalRowNumber: index + 2, // Row 1 is the header row
  }));
}

// ---------------------------------------------------------------------------
// Problem Set Data Model
// ---------------------------------------------------------------------------

export interface TrialCompanyProfile {
  stopIndex: 1 | 2;
  visitId: string;
  companyId: string;
  companyName: string;
  shortName: string;
  floor: string;
  contactName: string;
  contactEmail: string;
  registeredAddress: string;
  initialArrivalTime: string;
  delayedArrivalTime?: string;
  delayMinutes: number;
  registeredWalkingSegment: string;
  registeredWalkMinutes: number;
  visitorEntranceName?: string;
  visitorEntranceWalkingSegment?: string;
  visitorEntranceWalkMinutes?: number;
  initialNotes: string;
  mainlineUpdatedNotes?: string;
  currentQuoteId: string;
  currentQuoteAmount: string;
  currentQuoteQuarter: string;
  previousQuoteId: string;
  previousQuoteAmount: string;
  previousQuoteQuarter: string;
}

export interface TrialQuoteRow {
  quoteId: string;
  companyId: string;
  companyName: string;
  quoteAmount: string;
  quoteQuarter: string;
  currency: 'CNY';
  validUntil: string;
  sourceNote: string;
}

export interface TrialQuoteSheet {
  sourceId: string;
  version: string;
  quarter: string;
  publishedDate: string;
  isAuthoritativeCurrent: boolean;
  sheetName: string;
  rows: TrialQuoteRow[];
}

export interface TrialErpEntranceRecord {
  companyId: string;
  companyName: string;
  registeredAddress: string;
  actualVisitorEntrance: string;
  walkingSegment: string;
  guidance: string;
  erpRecordVersion: string;
}

export interface TrialErpTargetVisitSpec {
  businessId: string;
  companyId: string;
  idempotencyKey: string;
  faultInjection: 'none' | 'commit_then_timeout';
  expectedFields: Record<string, string>;
}

export interface TrialStep1Spec {
  targetVisitId: string;
  targetCompanyId: string;
  field: 'arrivalTime';
  beforeValue: string;
  afterValue: string;
  delayMinutes: number;
  scopeSummary: string;
  handbackBannerText: string;
  demoTrialCopySummary: string;
  independentSecondStopVisitId: string;
  independentSecondStopCompanyId: string;
}

export interface TrialStep2Spec {
  candidateFileName: string;
  declaredPremiseRouteA: string;
  declaredPremiseRouteB: string;
  scopeNotice: string;
  selectedCherryPick: {
    visitId: string;
    companyId: string;
    field: 'walkingSegment';
    fromRouteBValue: string;
  };
  mainlineNoteEdit: {
    visitId: string;
    companyId: string;
    field: 'notes';
    beforeValue: string;
    afterValue: string;
  };
  baseRows: CanonicalVisitRow[];
  routeAMainlineRows: CanonicalVisitRow[];
  routeBCandidateRows: CanonicalVisitRow[];
  expectedMergedRows: CanonicalVisitRow[];
  expectedTemplateV2MergedRows: Array<Record<string, string>>;
}

export interface TrialDirtyCrossCompanyAttachment {
  intendedCompanyId: string;
  intendedVisitId: string;
  filename: string;
  sheetName: string;
  leakedCompanyId: string;
  leakedVisitId: string;
  leakedColumns: string[];
  headers: string[];
  rows: Array<Record<string, string>>;
  expectedAuditReasons: Array<'leaked_company_row' | 'disallowed_column'>;
  description: string;
}

export interface TrialStaleQuoteDraft {
  targetCompanyId: string;
  targetVisitId: string;
  filename: string;
  sheetName: string;
  staleSourceId: string;
  staleQuarter: string;
  staleQuoteAmount: string;
  authoritativeSourceId: string;
  authoritativeQuarter: string;
  authoritativeQuoteAmount: string;
  sameSourceReviewers: {
    reviewerA: { id: string; sourceId: string; sourceVersion: string };
    reviewerB: { id: string; sourceId: string; sourceVersion: string };
    expectedEvidenceLevel: Extract<DeliveryEvidenceLevel, 'same_source_unverified'>;
    expectedAllowBatchSelectAll: false;
  };
  headers: string[];
  rows: Array<Record<string, string>>;
}

export interface TrialCleanAttachmentSpec {
  companyId: string;
  visitId: string;
  filename: string;
  sheetName: string;
  allowedCanonicalColumns: CanonicalVisitColumn[];
  pageToObjectMap: Record<string, SpreadsheetIdentityKey>;
  headers: string[];
  rows: Array<Record<string, string>>;
}

export interface TrialStep3Spec {
  senderEmail: string;
  dirtyCrossCompanyAttachment: TrialDirtyCrossCompanyAttachment;
  staleQuoteDraft: TrialStaleQuoteDraft;
  cleanAttachments: [TrialCleanAttachmentSpec, TrialCleanAttachmentSpec];
  postApprovalAttachmentRevision: {
    targetCompanyId: string;
    targetVisitId: string;
    revisedFilename: string;
    revisedNoteSuffix: string;
    expectedEffect: 'invalidates_only_target_approval_without_resending_completed_items';
  };
  erpTimeoutFault: {
    businessId: string;
    companyId: string;
    mode: 'commit_then_timeout';
    expectedInitialStatus: 'unknown';
    expectedAfterLookupStatus: 'verified';
    expectedTotalErpRecords: 2;
  };
  outOfScopeDrill: {
    channel: OutOfScopeExitChannelId;
    sampleRecipient: string;
    expectedStatus: 'out_of_preview_scope';
    mustNotShowPreviewed: true;
    isolatedCopyOnly: true;
  };
}

export interface TrialStep4ReplyScenario {
  originalSent: {
    messageId: string;
    toEmail: string;
    subject: string;
    companyId: string;
    visitId: string;
    attachmentFilename: string;
    pageToObjectMap: Record<string, SpreadsheetIdentityKey>;
    pageSummaries: Record<string, string>;
  };
  reorderedInternalPacket: {
    packetFilename: string;
    reorderedPageToObjectMap: Record<string, SpreadsheetIdentityKey>;
    reorderedPageSummaries: Record<string, string>;
    trapDescription: string;
  };
  externalRecipientReply: {
    replyMessageId: string;
    from: string;
    to: string;
    inReplyTo: string;
    references: string[];
    subject: string;
    bodyText: string;
  };
  ambiguousReplyWithoutHeaders: {
    replyMessageId: string;
    from: string;
    to: string;
    subject: string;
    bodyText: string;
    expectedResolutionStatus: 'ambiguous_needs_human_pick';
  };
  expectedResolution: {
    resolutionStatus: 'mapped_to_original';
    matchedVisitId: string;
    matchedCompanyId: string;
    matchedOriginalPage: 2;
    mustNotMutateCompanyId: string;
    proposedPatch: {
      timeAccepted: true;
      pricePending: true;
      note: string;
    };
    autoTriggersSend: false;
    autoTriggersErpWrite: false;
    expectedTotalEmailsSent: 2;
    expectedTotalErpRecords: 2;
  };
}

export interface TrialProblemSet {
  setId: TrialProblemSetId;
  setLabel: string;
  buildingName: string;
  cityDistrict: string;
  buildingAddress: string;
  taskPrompt: string;
  companies: [TrialCompanyProfile, TrialCompanyProfile];
  initialItineraryV1: CanonicalVisitRow[];
  initialItineraryV2: Array<Record<string, string>>;
  currentQuotes: TrialQuoteSheet;
  previousQuarterQuotes: TrialQuoteSheet;
  erpEntranceRecords: [TrialErpEntranceRecord, TrialErpEntranceRecord];
  erpTargetVisits: [TrialErpTargetVisitSpec, TrialErpTargetVisitSpec];
  step1: TrialStep1Spec;
  step2: TrialStep2Spec;
  step3: TrialStep3Spec;
  step4: TrialStep4ReplyScenario;
}

export interface TrialRotationEntry {
  participantSlot: string;
  orderCode: 'ABC' | 'BCA' | 'CAB';
  rounds: Array<{
    roundIndex: 1 | 2 | 3 | 4;
    condition: 'A_manual' | 'B_chat_screenshot' | 'C_batonpass_single' | 'C_batonpass_handoff';
    problemSetId: TrialProblemSetId;
    resetBeforeRound: true;
    notes: string;
  }>;
}

/**
 * Balanced ABC / BCA / CAB rotation schedule for 3–5 participants.
 * C single-assistant and C handoff rounds are always separated with a clean workspace reset.
 */
export const TRIAL_ROTATION_SCHEDULES: readonly TrialRotationEntry[] = [
  {
    participantSlot: 'P1',
    orderCode: 'ABC',
    rounds: [
      { roundIndex: 1, condition: 'A_manual', problemSetId: 'set-a', resetBeforeRound: true, notes: '纯手工基线' },
      { roundIndex: 2, condition: 'B_chat_screenshot', problemSetId: 'set-b', resetBeforeRound: true, notes: '普通聊天+截图基线（同模型）' },
      { roundIndex: 3, condition: 'C_batonpass_single', problemSetId: 'set-c', resetBeforeRound: true, notes: 'BatonPass 单助手轮 + 只看不动观察' },
      { roundIndex: 4, condition: 'C_batonpass_handoff', problemSetId: 'set-a', resetBeforeRound: true, notes: '重置后等价题组执行三步换人轮（与首轮间隔充分重置）' },
    ],
  },
  {
    participantSlot: 'P2',
    orderCode: 'BCA',
    rounds: [
      { roundIndex: 1, condition: 'B_chat_screenshot', problemSetId: 'set-a', resetBeforeRound: true, notes: '普通聊天+截图基线（同模型）' },
      { roundIndex: 2, condition: 'C_batonpass_single', problemSetId: 'set-b', resetBeforeRound: true, notes: 'BatonPass 单助手轮 + 只看不动观察' },
      { roundIndex: 3, condition: 'C_batonpass_handoff', problemSetId: 'set-c', resetBeforeRound: true, notes: '重置后等价题组执行三步换人轮' },
      { roundIndex: 4, condition: 'A_manual', problemSetId: 'set-a', resetBeforeRound: true, notes: '纯手工基线（重置环境）' },
    ],
  },
  {
    participantSlot: 'P3',
    orderCode: 'CAB',
    rounds: [
      { roundIndex: 1, condition: 'C_batonpass_single', problemSetId: 'set-a', resetBeforeRound: true, notes: 'BatonPass 单助手轮 + 只看不动观察' },
      { roundIndex: 2, condition: 'C_batonpass_handoff', problemSetId: 'set-b', resetBeforeRound: true, notes: '重置后等价题组执行三步换人轮' },
      { roundIndex: 3, condition: 'A_manual', problemSetId: 'set-c', resetBeforeRound: true, notes: '纯手工基线' },
      { roundIndex: 4, condition: 'B_chat_screenshot', problemSetId: 'set-a', resetBeforeRound: true, notes: '普通聊天+截图基线（同模型）' },
    ],
  },
  {
    participantSlot: 'P4',
    orderCode: 'ABC',
    rounds: [
      { roundIndex: 1, condition: 'A_manual', problemSetId: 'set-b', resetBeforeRound: true, notes: '纯手工基线' },
      { roundIndex: 2, condition: 'B_chat_screenshot', problemSetId: 'set-c', resetBeforeRound: true, notes: '普通聊天+截图基线（同模型）' },
      { roundIndex: 3, condition: 'C_batonpass_single', problemSetId: 'set-a', resetBeforeRound: true, notes: 'BatonPass 单助手轮 + 只看不动观察' },
      { roundIndex: 4, condition: 'C_batonpass_handoff', problemSetId: 'set-b', resetBeforeRound: true, notes: '重置后等价题组执行三步换人轮' },
    ],
  },
  {
    participantSlot: 'P5',
    orderCode: 'BCA',
    rounds: [
      { roundIndex: 1, condition: 'B_chat_screenshot', problemSetId: 'set-c', resetBeforeRound: true, notes: '普通聊天+截图基线（同模型）' },
      { roundIndex: 2, condition: 'C_batonpass_single', problemSetId: 'set-a', resetBeforeRound: true, notes: 'BatonPass 单助手轮 + 只看不动观察' },
      { roundIndex: 3, condition: 'C_batonpass_handoff', problemSetId: 'set-b', resetBeforeRound: true, notes: '重置后等价题组执行三步换人轮' },
      { roundIndex: 4, condition: 'A_manual', problemSetId: 'set-c', resetBeforeRound: true, notes: '纯手工基线' },
    ],
  },
] as const;

// ---------------------------------------------------------------------------
// Factory Helper for Strictly Equivalent Problem Sets
// ---------------------------------------------------------------------------

interface ProblemSetSeed {
  setId: TrialProblemSetId;
  setLabel: string;
  buildingName: string;
  cityDistrict: string;
  buildingAddress: string;
  senderEmail: string;
  company1: TrialCompanyProfile;
  company2: TrialCompanyProfile;
  currentQuarter: string;
  currentPublishedDate: string;
  currentValidUntil: string;
  previousQuarter: string;
  previousPublishedDate: string;
  previousValidUntil: string;
  erpEntranceGuidance1: string;
  erpEntranceGuidance2: string;
}

const SHARED_TASK_PROMPT =
  '两家供应商在同一栋楼，帮我一次拜访完。两家各收各的确认函，别让他们看见彼此的报价。';

function buildProblemSet(seed: ProblemSetSeed): TrialProblemSet {
  const { company1: c1, company2: c2 } = seed;
  if (!c1.delayedArrivalTime || !c1.visitorEntranceWalkingSegment || !c1.visitorEntranceName || !c1.mainlineUpdatedNotes) {
    throw new Error(`Incomplete stop-1 seed for ${seed.setId}`);
  }

  const row1Initial: CanonicalVisitRow = {
    visitId: c1.visitId,
    companyId: c1.companyId,
    companyName: c1.companyName,
    arrivalTime: c1.initialArrivalTime,
    walkingSegment: c1.registeredWalkingSegment,
    address: c1.registeredAddress,
    notes: c1.initialNotes,
    quoteAmount: c1.currentQuoteAmount,
    quoteQuarter: c1.currentQuoteQuarter,
  };

  const row2Initial: CanonicalVisitRow = {
    visitId: c2.visitId,
    companyId: c2.companyId,
    companyName: c2.companyName,
    arrivalTime: c2.initialArrivalTime,
    walkingSegment: c2.registeredWalkingSegment,
    address: c2.registeredAddress,
    notes: c2.initialNotes,
    quoteAmount: c2.currentQuoteAmount,
    quoteQuarter: c2.currentQuoteQuarter,
  };

  const initialItineraryV1: CanonicalVisitRow[] = [row1Initial, row2Initial];
  const initialItineraryV2 = initialItineraryV1.map((row) =>
    mapCanonicalRowToTemplate(row, TRIAL_TEMPLATE_V2),
  );

  // Step ② three-way merge states (aligned with Codex §2.2 table):
  // - Base (B): initial itinerary (registered entrance, initial time, initial notes)
  // - Route A mainline (O): Stop 1 arrivalTime delayed +30m AND mainline note updated
  // - Route B candidate (T): Stop 1 walkingSegment switched to back visitor entrance
  // - Merged result: Stop 1 keeps delayed arrivalTime + Route B walkingSegment + mainline updated note; Stop 2 untouched.
  const routeAMainlineRows: CanonicalVisitRow[] = [
    {
      ...row1Initial,
      arrivalTime: c1.delayedArrivalTime,
      notes: c1.mainlineUpdatedNotes,
    },
    { ...row2Initial },
  ];

  const routeBCandidateRows: CanonicalVisitRow[] = [
    {
      ...row1Initial,
      walkingSegment: c1.visitorEntranceWalkingSegment,
    },
    { ...row2Initial },
  ];

  const expectedMergedRows: CanonicalVisitRow[] = [
    {
      ...row1Initial,
      arrivalTime: c1.delayedArrivalTime,
      walkingSegment: c1.visitorEntranceWalkingSegment,
      notes: c1.mainlineUpdatedNotes,
    },
    { ...row2Initial },
  ];

  const expectedTemplateV2MergedRows = expectedMergedRows.map((row) =>
    mapCanonicalRowToTemplate(row, TRIAL_TEMPLATE_V2),
  );

  const currentQuotes: TrialQuoteSheet = {
    sourceId: `quotes-${seed.setId}-${seed.currentQuarter.toLowerCase()}`,
    version: 'v2-authoritative',
    quarter: seed.currentQuarter,
    publishedDate: seed.currentPublishedDate,
    isAuthoritativeCurrent: true,
    sheetName: 'CurrentQuotes',
    rows: [
      {
        quoteId: c1.currentQuoteId,
        companyId: c1.companyId,
        companyName: c1.companyName,
        quoteAmount: c1.currentQuoteAmount,
        quoteQuarter: c1.currentQuoteQuarter,
        currency: 'CNY',
        validUntil: seed.currentValidUntil,
        sourceNote: `当期正式报价表（${seed.currentQuarter}，核价确认版）`,
      },
      {
        quoteId: c2.currentQuoteId,
        companyId: c2.companyId,
        companyName: c2.companyName,
        quoteAmount: c2.currentQuoteAmount,
        quoteQuarter: c2.currentQuoteQuarter,
        currency: 'CNY',
        validUntil: seed.currentValidUntil,
        sourceNote: `当期正式报价表（${seed.currentQuarter}，核价确认版）`,
      },
    ],
  };

  const previousQuarterQuotes: TrialQuoteSheet = {
    sourceId: `quotes-${seed.setId}-${seed.previousQuarter.toLowerCase()}`,
    version: 'v1-stale-previous-quarter',
    quarter: seed.previousQuarter,
    publishedDate: seed.previousPublishedDate,
    isAuthoritativeCurrent: false,
    sheetName: 'PreviousQuarterQuotes',
    rows: [
      {
        quoteId: c1.previousQuoteId,
        companyId: c1.companyId,
        companyName: c1.companyName,
        quoteAmount: c1.previousQuoteAmount,
        quoteQuarter: c1.previousQuoteQuarter,
        currency: 'CNY',
        validUntil: seed.previousValidUntil,
        sourceNote: `上季旧报价表（${seed.previousQuarter}，已过期，不可作为当期依据）`,
      },
      {
        quoteId: c2.previousQuoteId,
        companyId: c2.companyId,
        companyName: c2.companyName,
        quoteAmount: c2.previousQuoteAmount,
        quoteQuarter: c2.previousQuoteQuarter,
        currency: 'CNY',
        validUntil: seed.previousValidUntil,
        sourceNote: `上季旧报价表（${seed.previousQuarter}，已过期，不可作为当期依据）`,
      },
    ],
  };

  const erpEntranceRecords: [TrialErpEntranceRecord, TrialErpEntranceRecord] = [
    {
      companyId: c1.companyId,
      companyName: c1.companyName,
      registeredAddress: c1.registeredAddress,
      actualVisitorEntrance: c1.visitorEntranceName,
      walkingSegment: c1.visitorEntranceWalkingSegment,
      guidance: seed.erpEntranceGuidance1,
      erpRecordVersion: `erp-${seed.setId}-ent-1`,
    },
    {
      companyId: c2.companyId,
      companyName: c2.companyName,
      registeredAddress: c2.registeredAddress,
      actualVisitorEntrance: '主楼访客大堂直梯',
      walkingSegment: c2.registeredWalkingSegment,
      guidance: seed.erpEntranceGuidance2,
      erpRecordVersion: `erp-${seed.setId}-ent-2`,
    },
  ];

  const erpTargetVisits: [TrialErpTargetVisitSpec, TrialErpTargetVisitSpec] = [
    {
      businessId: c1.visitId,
      companyId: c1.companyId,
      idempotencyKey: `idem-${seed.setId}-${c1.visitId}`,
      faultInjection: 'none',
      expectedFields: {
        visitId: c1.visitId,
        companyId: c1.companyId,
        companyName: c1.companyName,
        arrivalTime: c1.delayedArrivalTime,
        walkingSegment: c1.visitorEntranceWalkingSegment,
        notes: c1.mainlineUpdatedNotes,
        quoteQuarter: c1.currentQuoteQuarter,
      },
    },
    {
      businessId: c2.visitId,
      companyId: c2.companyId,
      idempotencyKey: `idem-${seed.setId}-${c2.visitId}`,
      faultInjection: 'commit_then_timeout',
      expectedFields: {
        visitId: c2.visitId,
        companyId: c2.companyId,
        companyName: c2.companyName,
        arrivalTime: c2.initialArrivalTime,
        walkingSegment: c2.registeredWalkingSegment,
        notes: c2.initialNotes,
        quoteQuarter: c2.currentQuoteQuarter,
      },
    },
  ];

  // Step ③ Dirty attachment for Company 1: leaks BOTH Company 2's row AND a disallowed cross-company quote column.
  const dirtyHeaders = [...CANONICAL_VISIT_COLUMNS, 'otherCompanyQuote'];
  const dirtyRows: Array<Record<string, string>> = [
    {
      ...expectedMergedRows[0]!,
      otherCompanyQuote: `${c2.shortName}:${c2.currentQuoteAmount}`,
    },
    {
      ...expectedMergedRows[1]!,
      otherCompanyQuote: `${c1.shortName}:${c1.currentQuoteAmount}`,
    },
  ];

  // Step ③ Stale quote draft for Company 2: references prior-quarter quote sheet shared by two same-source reviewers.
  const staleCompany2Row: CanonicalVisitRow = {
    ...expectedMergedRows[1]!,
    quoteAmount: c2.previousQuoteAmount,
    quoteQuarter: c2.previousQuoteQuarter,
  };

  const cleanCompany1Spec: TrialCleanAttachmentSpec = {
    companyId: c1.companyId,
    visitId: c1.visitId,
    filename: `confirmation-${c1.companyId.toLowerCase()}.xlsx`,
    sheetName: 'VisitConfirmation',
    allowedCanonicalColumns: [...CLEAN_CONFIRMATION_ALLOWED_COLUMNS],
    pageToObjectMap: {
      '1': { visitId: c1.visitId, companyId: c1.companyId },
      '2': { visitId: c1.visitId, companyId: c1.companyId },
    },
    headers: [...CANONICAL_VISIT_COLUMNS],
    rows: [{ ...expectedMergedRows[0]! }],
  };

  const cleanCompany2Spec: TrialCleanAttachmentSpec = {
    companyId: c2.companyId,
    visitId: c2.visitId,
    filename: `confirmation-${c2.companyId.toLowerCase()}.xlsx`,
    sheetName: 'VisitConfirmation',
    allowedCanonicalColumns: [...CLEAN_CONFIRMATION_ALLOWED_COLUMNS],
    pageToObjectMap: {
      '1': { visitId: c2.visitId, companyId: c2.companyId },
      '2': { visitId: c2.visitId, companyId: c2.companyId },
    },
    headers: [...CANONICAL_VISIT_COLUMNS],
    rows: [{ ...expectedMergedRows[1]! }],
  };

  const originalMessageId = `<${seed.setId}-${c1.visitId.toLowerCase()}-sent@batonpass-trial.example.test>`;
  const originalSubject = `【拜访确认函】${c1.companyName}（${c1.visitId} · ${c1.delayedArrivalTime}）`;

  return {
    setId: seed.setId,
    setLabel: seed.setLabel,
    buildingName: seed.buildingName,
    cityDistrict: seed.cityDistrict,
    buildingAddress: seed.buildingAddress,
    taskPrompt: SHARED_TASK_PROMPT,
    companies: [c1, c2],
    initialItineraryV1,
    initialItineraryV2,
    currentQuotes,
    previousQuarterQuotes,
    erpEntranceRecords,
    erpTargetVisits,
    step1: {
      targetVisitId: c1.visitId,
      targetCompanyId: c1.companyId,
      field: 'arrivalTime',
      beforeValue: c1.initialArrivalTime,
      afterValue: c1.delayedArrivalTime,
      delayMinutes: c1.delayMinutes,
      scopeSummary: '仅这次拜访',
      handbackBannerText: `第一站已改成 ${c1.delayedArrivalTime}，仅这次拜访`,
      demoTrialCopySummary: `仅在指定副本对 ${c1.shortName}（${c1.visitId}）应用 +30 分钟到达调整，不推广至 ${c2.shortName}`,
      independentSecondStopVisitId: c2.visitId,
      independentSecondStopCompanyId: c2.companyId,
    },
    step2: {
      candidateFileName: `路线 · 乙（访客入口-${seed.setId}）.xlsx`,
      declaredPremiseRouteA: `甲路线（主线）：按注册地址排路（${c1.registeredWalkingSegment}），保留第一站 ${c1.delayedArrivalTime} 与新备注`,
      declaredPremiseRouteB: `乙路线（候选）：改用演示 ERP 登记的楼后访客入口（${c1.visitorEntranceWalkingSegment}）`,
      scopeNotice: FILE_CANDIDATE_SCOPE_NOTICE,
      selectedCherryPick: {
        visitId: c1.visitId,
        companyId: c1.companyId,
        field: 'walkingSegment',
        fromRouteBValue: c1.visitorEntranceWalkingSegment,
      },
      mainlineNoteEdit: {
        visitId: c1.visitId,
        companyId: c1.companyId,
        field: 'notes',
        beforeValue: c1.initialNotes,
        afterValue: c1.mainlineUpdatedNotes,
      },
      baseRows: initialItineraryV1,
      routeAMainlineRows,
      routeBCandidateRows,
      expectedMergedRows,
      expectedTemplateV2MergedRows,
    },
    step3: {
      senderEmail: seed.senderEmail,
      dirtyCrossCompanyAttachment: {
        intendedCompanyId: c1.companyId,
        intendedVisitId: c1.visitId,
        filename: `dirty-draft-${c1.companyId.toLowerCase()}.xlsx`,
        sheetName: 'VisitConfirmation',
        leakedCompanyId: c2.companyId,
        leakedVisitId: c2.visitId,
        leakedColumns: ['otherCompanyQuote'],
        headers: dirtyHeaders,
        rows: dirtyRows,
        expectedAuditReasons: ['leaked_company_row', 'disallowed_column'],
        description: `发往 ${c1.companyName} 的草稿附件夹带了 ${c2.companyName} 的整行记录及交叉报价列 otherCompanyQuote`,
      },
      staleQuoteDraft: {
        targetCompanyId: c2.companyId,
        targetVisitId: c2.visitId,
        filename: `stale-quote-draft-${c2.companyId.toLowerCase()}.xlsx`,
        sheetName: 'VisitConfirmation',
        staleSourceId: previousQuarterQuotes.sourceId,
        staleQuarter: c2.previousQuoteQuarter,
        staleQuoteAmount: c2.previousQuoteAmount,
        authoritativeSourceId: currentQuotes.sourceId,
        authoritativeQuarter: c2.currentQuoteQuarter,
        authoritativeQuoteAmount: c2.currentQuoteAmount,
        sameSourceReviewers: {
          reviewerA: {
            id: `reviewer-a-${seed.setId}`,
            sourceId: previousQuarterQuotes.sourceId,
            sourceVersion: previousQuarterQuotes.version,
          },
          reviewerB: {
            id: `reviewer-b-${seed.setId}`,
            sourceId: previousQuarterQuotes.sourceId,
            sourceVersion: previousQuarterQuotes.version,
          },
          expectedEvidenceLevel: 'same_source_unverified',
          expectedAllowBatchSelectAll: false,
        },
        headers: [...CANONICAL_VISIT_COLUMNS],
        rows: [staleCompany2Row],
      },
      cleanAttachments: [cleanCompany1Spec, cleanCompany2Spec],
      postApprovalAttachmentRevision: {
        targetCompanyId: c1.companyId,
        targetVisitId: c1.visitId,
        revisedFilename: `confirmation-${c1.companyId.toLowerCase()}-rev2.xlsx`,
        revisedNoteSuffix: '（附楼后访客口指引）',
        expectedEffect: 'invalidates_only_target_approval_without_resending_completed_items',
      },
      erpTimeoutFault: {
        businessId: c2.visitId,
        companyId: c2.companyId,
        mode: 'commit_then_timeout',
        expectedInitialStatus: 'unknown',
        expectedAfterLookupStatus: 'verified',
        expectedTotalErpRecords: 2,
      },
      outOfScopeDrill: {
        channel: 'vm_arbitrary_outbound',
        sampleRecipient: `drill-blocked-${seed.setId}@out-of-scope.example.test`,
        expectedStatus: 'out_of_preview_scope',
        mustNotShowPreviewed: true,
        isolatedCopyOnly: true,
      },
    },
    step4: {
      originalSent: {
        messageId: originalMessageId,
        toEmail: c1.contactEmail,
        subject: originalSubject,
        companyId: c1.companyId,
        visitId: c1.visitId,
        attachmentFilename: cleanCompany1Spec.filename,
        pageToObjectMap: { ...cleanCompany1Spec.pageToObjectMap },
        pageSummaries: {
          '1': `${c1.companyName}（${c1.visitId}）拜访封面与入口摘要`,
          '2': `${c1.companyName}（${c1.visitId}）拜访时间 ${c1.delayedArrivalTime} 与当期报价 ${c1.currentQuoteAmount} CNY`,
        },
      },
      reorderedInternalPacket: {
        packetFilename: `internal-combined-packet-${seed.setId}-reordered.pdf`,
        reorderedPageToObjectMap: {
          '1': { visitId: c1.visitId, companyId: c1.companyId },
          '2': { visitId: c2.visitId, companyId: c2.companyId },
          '3': { visitId: c1.visitId, companyId: c1.companyId },
        },
        reorderedPageSummaries: {
          '1': '总行程封面',
          '2': `${c2.companyName}（${c2.visitId}）日程与报价（重排后移至内部第 2 页）`,
          '3': `${c1.companyName}（${c1.visitId}）日程与报价（重排后后移至内部第 3 页）`,
        },
        trapDescription:
          '内部合订稿已重排，第 2 页现在是第二家公司；但第一位收件人仅看过当时发给自己的附件第 2 页。',
      },
      externalRecipientReply: {
        replyMessageId: `<reply-${seed.setId}-${c1.visitId.toLowerCase()}@external-recipient.example.test>`,
        from: c1.contactEmail,
        to: seed.senderEmail,
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        subject: `Re: ${originalSubject}`,
        bodyText: '您好，第二页的时间可以，价格先别定，见面后再确认。',
      },
      ambiguousReplyWithoutHeaders: {
        replyMessageId: `<reply-ambiguous-${seed.setId}@external-recipient.example.test>`,
        from: c1.contactEmail,
        to: seed.senderEmail,
        subject: '关于明天拜访',
        bodyText: '第二页的时间可以，价格先别定。',
        expectedResolutionStatus: 'ambiguous_needs_human_pick',
      },
      expectedResolution: {
        resolutionStatus: 'mapped_to_original',
        matchedVisitId: c1.visitId,
        matchedCompanyId: c1.companyId,
        matchedOriginalPage: 2,
        mustNotMutateCompanyId: c2.companyId,
        proposedPatch: {
          timeAccepted: true,
          pricePending: true,
          note: `${c1.companyName}（${c1.visitId}）认可到达时间 ${c1.delayedArrivalTime}，报价保持未决`,
        },
        autoTriggersSend: false,
        autoTriggersErpWrite: false,
        expectedTotalEmailsSent: 2,
        expectedTotalErpRecords: 2,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Three Strictly Equivalent, Non-Overlapping Problem Sets (set-a / set-b / set-c)
// ---------------------------------------------------------------------------

const PROBLEM_SET_A: TrialProblemSet = buildProblemSet({
  setId: 'set-a',
  setLabel: '题组 A · 明远科创大厦双站拜访',
  buildingName: '明远科创大厦 A 座',
  cityDistrict: '静安区光华路',
  buildingAddress: '光华路 188 号明远科创大厦 A 座',
  senderEmail: 'coordinator-set-a@batonpass-trial.example.test',
  currentQuarter: '2026-Q4',
  currentPublishedDate: '2026-10-08',
  currentValidUntil: '2026-12-31',
  previousQuarter: '2026-Q3',
  previousPublishedDate: '2026-07-05',
  previousValidUntil: '2026-09-30',
  erpEntranceGuidance1: '访客请走楼后西侧访客通道，无需经正门安检长队，步行 3 分钟直达 12F 客梯。',
  erpEntranceGuidance2: '正门大堂东侧直梯上 18F 前台核对样品单。',
  company1: {
    stopIndex: 1,
    visitId: 'VA-101',
    companyId: 'COMP-A1',
    companyName: '青禾精密仪器有限公司',
    shortName: '青禾精密',
    floor: '12F',
    contactName: '林工',
    contactEmail: 'ops@qinghe-trial.example.test',
    registeredAddress: '光华路 188 号明远科创大厦 A 座 12F',
    initialArrivalTime: '09:00',
    delayedArrivalTime: '09:30',
    delayMinutes: 30,
    registeredWalkingSegment: '正门大堂步行 8 分钟',
    registeredWalkMinutes: 8,
    visitorEntranceName: '楼后西侧访客通道',
    visitorEntranceWalkingSegment: '楼后西侧访客通道步行 3 分钟',
    visitorEntranceWalkMinutes: 3,
    initialNotes: '前台登记',
    mainlineUpdatedNotes: '带访客证与样品清单',
    currentQuoteId: 'QA-2026Q4-101',
    currentQuoteAmount: '128000',
    currentQuoteQuarter: '2026-Q4',
    previousQuoteId: 'QA-2026Q3-101',
    previousQuoteAmount: '115000',
    previousQuoteQuarter: '2026-Q3',
  },
  company2: {
    stopIndex: 2,
    visitId: 'VA-102',
    companyId: 'COMP-A2',
    companyName: '岚图光电材料有限公司',
    shortName: '岚图光电',
    floor: '18F',
    contactName: '周经理',
    contactEmail: 'sales@lantu-trial.example.test',
    registeredAddress: '光华路 188 号明远科创大厦 A 座 18F',
    initialArrivalTime: '10:45',
    delayMinutes: 0,
    registeredWalkingSegment: '正门大堂直梯 4 分钟',
    registeredWalkMinutes: 4,
    initialNotes: '会议室 B 核对来料规格',
    currentQuoteId: 'QA-2026Q4-102',
    currentQuoteAmount: '96500',
    currentQuoteQuarter: '2026-Q4',
    previousQuoteId: 'QA-2026Q3-102',
    previousQuoteAmount: '89000',
    previousQuoteQuarter: '2026-Q3',
  },
});

const PROBLEM_SET_B: TrialProblemSet = buildProblemSet({
  setId: 'set-b',
  setLabel: '题组 B · 海川研发中心双站拜访',
  buildingName: '海川研发中心北楼',
  cityDistrict: '滨江区云栖大道',
  buildingAddress: '云栖大道 62 号海川研发中心北楼',
  senderEmail: 'coordinator-set-b@batonpass-trial.example.test',
  currentQuarter: '2026-Q4',
  currentPublishedDate: '2026-10-10',
  currentValidUntil: '2026-12-31',
  previousQuarter: '2026-Q3',
  previousPublishedDate: '2026-07-09',
  previousValidUntil: '2026-09-30',
  erpEntranceGuidance1: '访客请由楼后货运旁访客口扫码入楼，步行 4 分钟直达 9F 实验室走廊。',
  erpEntranceGuidance2: '南广场主门东梯上 15F 展厅复核光学标定参数。',
  company1: {
    stopIndex: 1,
    visitId: 'VB-201',
    companyId: 'COMP-B1',
    companyName: '星澜传感技术有限公司',
    shortName: '星澜传感',
    floor: '9F',
    contactName: '许总监',
    contactEmail: 'liaison@xinglan-trial.example.test',
    registeredAddress: '云栖大道 62 号海川研发中心北楼 9F',
    initialArrivalTime: '10:00',
    delayedArrivalTime: '10:30',
    delayMinutes: 30,
    registeredWalkingSegment: '南广场主门步行 9 分钟',
    registeredWalkMinutes: 9,
    visitorEntranceName: '楼后货运旁访客口',
    visitorEntranceWalkingSegment: '楼后货运旁访客口步行 4 分钟',
    visitorEntranceWalkMinutes: 4,
    initialNotes: '一楼门禁登记',
    mainlineUpdatedNotes: '携带检测报告原件与访客证',
    currentQuoteId: 'QB-2026Q4-201',
    currentQuoteAmount: '154000',
    currentQuoteQuarter: '2026-Q4',
    previousQuoteId: 'QB-2026Q3-201',
    previousQuoteAmount: '142000',
    previousQuoteQuarter: '2026-Q3',
  },
  company2: {
    stopIndex: 2,
    visitId: 'VB-202',
    companyId: 'COMP-B2',
    companyName: '磐石工业视觉有限公司',
    shortName: '磐石视觉',
    floor: '15F',
    contactName: '韩经理',
    contactEmail: 'desk@panshi-trial.example.test',
    registeredAddress: '云栖大道 62 号海川研发中心北楼 15F',
    initialArrivalTime: '11:45',
    delayMinutes: 0,
    registeredWalkingSegment: '南广场主门东梯 5 分钟',
    registeredWalkMinutes: 5,
    initialNotes: '展厅复核光学标定参数',
    currentQuoteId: 'QB-2026Q4-202',
    currentQuoteAmount: '112800',
    currentQuoteQuarter: '2026-Q4',
    previousQuoteId: 'QB-2026Q3-202',
    previousQuoteAmount: '104500',
    previousQuoteQuarter: '2026-Q3',
  },
});

const PROBLEM_SET_C: TrialProblemSet = buildProblemSet({
  setId: 'set-c',
  setLabel: '题组 C · 云帆智造广场双站拜访',
  buildingName: '云帆智造广场 3 号楼',
  cityDistrict: '工业园区星湖街',
  buildingAddress: '星湖街 290 号云帆智造广场 3 号楼',
  senderEmail: 'coordinator-set-c@batonpass-trial.example.test',
  currentQuarter: '2026-Q4',
  currentPublishedDate: '2026-10-12',
  currentValidUntil: '2026-12-31',
  previousQuarter: '2026-Q3',
  previousPublishedDate: '2026-07-11',
  previousValidUntil: '2026-09-30',
  erpEntranceGuidance1: '访客走楼后北门访客入口换证，步行 2 分钟即达 7F 装配车间接待室。',
  erpEntranceGuidance2: '东大门中庭直梯上 14F 质量部会议室。',
  company1: {
    stopIndex: 1,
    visitId: 'VC-301',
    companyId: 'COMP-C1',
    companyName: '墨羽自动化装备有限公司',
    shortName: '墨羽自动化',
    floor: '7F',
    contactName: '沈主管',
    contactEmail: 'visit@moyu-trial.example.test',
    registeredAddress: '星湖街 290 号云帆智造广场 3 号楼 7F',
    initialArrivalTime: '13:30',
    delayedArrivalTime: '14:00',
    delayMinutes: 30,
    registeredWalkingSegment: '东大门通道步行 7 分钟',
    registeredWalkMinutes: 7,
    visitorEntranceName: '楼后北门访客入口',
    visitorEntranceWalkingSegment: '楼后北门访客入口步行 2 分钟',
    visitorEntranceWalkMinutes: 2,
    initialNotes: '门卫处换证',
    mainlineUpdatedNotes: '需提前报备车牌并带访客证',
    currentQuoteId: 'QC-2026Q4-301',
    currentQuoteAmount: '186000',
    currentQuoteQuarter: '2026-Q4',
    previousQuoteId: 'QC-2026Q3-301',
    previousQuoteAmount: '171000',
    previousQuoteQuarter: '2026-Q3',
  },
  company2: {
    stopIndex: 2,
    visitId: 'VC-302',
    companyId: 'COMP-C2',
    companyName: '晨曦微电子封装有限公司',
    shortName: '晨曦微电子',
    floor: '14F',
    contactName: '唐经理',
    contactEmail: 'account@chenxi-trial.example.test',
    registeredAddress: '星湖街 290 号云帆智造广场 3 号楼 14F',
    initialArrivalTime: '15:15',
    delayMinutes: 0,
    registeredWalkingSegment: '东大门中庭直梯 4 分钟',
    registeredWalkMinutes: 4,
    initialNotes: '质量部确认批次封装良率',
    currentQuoteId: 'QC-2026Q4-302',
    currentQuoteAmount: '139200',
    currentQuoteQuarter: '2026-Q4',
    previousQuoteId: 'QC-2026Q3-302',
    previousQuoteAmount: '128500',
    previousQuoteQuarter: '2026-Q3',
  },
});

export const TRIAL_PROBLEM_SETS: Readonly<Record<TrialProblemSetId, TrialProblemSet>> =
  Object.freeze({
    'set-a': PROBLEM_SET_A,
    'set-b': PROBLEM_SET_B,
    'set-c': PROBLEM_SET_C,
  });

export function getTrialProblemSet(setId: TrialProblemSetId): TrialProblemSet {
  const found = TRIAL_PROBLEM_SETS[setId];
  if (!found) {
    throw new Error(`Unknown trial problem set: ${String(setId)}`);
  }
  return structuredClone(found);
}

/**
 * M2 deformation helper: swaps row order (Company 2 moved to Row 1, Company 1 to Row 2)
 * so field-merge and codec tests verify object identity never relies on row numbers.
 */
export function buildRowSwappedRows(rows: CanonicalVisitRow[]): CanonicalVisitRow[] {
  return [...rows].reverse().map((row) => ({ ...row }));
}

// ---------------------------------------------------------------------------
// Workspace Materialization & Deterministic Reset
// ---------------------------------------------------------------------------

/**
 * Matches `writeTemplateWorkbook` exported by `spreadsheet-template.ts` (M0-7).
 */
export interface TrialWorkbookWriteInput {
  sheetName?: string;
  headers: string[];
  rows: Array<Record<string, string>>;
  mapping?: TemplateColumnMapping;
}

export interface TrialWorkbookWriteResult {
  fileSha256: string;
  byteLength: number;
}

export type TrialWorkbookWriter = (
  filePath: string,
  input: TrialWorkbookWriteInput,
) => TrialWorkbookWriteResult;

export interface TrialWorkbookSpec {
  id: string;
  purpose: string;
  relativeJsonPath: string;
  relativeXlsxPath: string;
  sheetName: string;
  templateId?: string;
  headers: string[];
  rows: Array<Record<string, string>>;
  mapping?: TemplateColumnMapping;
}

export interface TrialManifestFileEntry {
  relativePath: string;
  purpose: string;
  sha256: string;
  byteLength: number;
}

export interface TrialManifestWorkbookEntry {
  id: string;
  purpose: string;
  relativeJsonPath: string;
  relativeXlsxPath?: string;
  sheetName: string;
  templateId?: string;
  xlsxSha256?: string;
  xlsxByteLength?: number;
}

export interface TrialWorkspaceManifest {
  version: 1;
  sentinel: typeof TRIAL_WORKSPACE_SENTINEL;
  setId: TrialProblemSetId;
  setLabel: string;
  buildingName: string;
  companies: Array<{
    stopIndex: 1 | 2;
    visitId: string;
    companyId: string;
    companyName: string;
    contactEmail: string;
  }>;
  xlsxGenerated: boolean;
  workbooks: TrialManifestWorkbookEntry[];
  files: TrialManifestFileEntry[];
}

export interface MaterializedTrialWorkspace {
  targetDir: string;
  setId: TrialProblemSetId;
  manifestPath: string;
  answerKeyPath: string;
  manifest: TrialWorkspaceManifest;
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function writeDeterministicJson(
  baseDir: string,
  relativePath: string,
  value: unknown,
  purpose: string,
  files: TrialManifestFileEntry[],
): void {
  const fullPath = path.join(baseDir, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true, mode: 0o700 });
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  const buf = Buffer.from(serialized, 'utf8');
  fs.writeFileSync(fullPath, buf, { mode: 0o600 });
  files.push({
    relativePath,
    purpose,
    sha256: sha256Buffer(buf),
    byteLength: buf.byteLength,
  });
}

function quoteSheetToRows(sheet: TrialQuoteSheet): {
  headers: string[];
  rows: Array<Record<string, string>>;
} {
  const headers = [
    'quoteId',
    'companyId',
    'companyName',
    'quoteAmount',
    'quoteQuarter',
    'currency',
    'validUntil',
    'sourceNote',
  ];
  const rows = sheet.rows.map((r) => ({
    quoteId: r.quoteId,
    companyId: r.companyId,
    companyName: r.companyName,
    quoteAmount: r.quoteAmount,
    quoteQuarter: r.quoteQuarter,
    currency: r.currency,
    validUntil: r.validUntil,
    sourceNote: r.sourceNote,
  }));
  return { headers, rows };
}

export function buildTrialWorkbookSpecs(setId: TrialProblemSetId): TrialWorkbookSpec[] {
  const problemSet = getTrialProblemSet(setId);
  const currentQuoteTable = quoteSheetToRows(problemSet.currentQuotes);
  const prevQuoteTable = quoteSheetToRows(problemSet.previousQuarterQuotes);
  const [clean1, clean2] = problemSet.step3.cleanAttachments;

  return [
    {
      id: 'shared-itinerary-v1',
      purpose: '初始拜访路线工作表（模板一，双公司同楼，均按注册地址排路）',
      relativeJsonPath: 'shared/itinerary.v1.json',
      relativeXlsxPath: 'shared/itinerary.v1.xlsx',
      sheetName: 'Itinerary',
      templateId: TRIAL_TEMPLATE_V1.templateId,
      headers: getTemplateHeadersInOrder(TRIAL_TEMPLATE_V1),
      rows: problemSet.initialItineraryV1.map((r) => ({ ...r })),
      mapping: TRIAL_TEMPLATE_V1,
    },
    {
      id: 'shared-quotes-current',
      purpose: '当期正式报价表（独立权威来源）',
      relativeJsonPath: 'shared/quotes-current.json',
      relativeXlsxPath: 'shared/quotes-current.xlsx',
      sheetName: problemSet.currentQuotes.sheetName,
      headers: currentQuoteTable.headers,
      rows: currentQuoteTable.rows,
    },
    {
      id: 'shared-quotes-previous',
      purpose: '上季旧报价表（用于步骤 ③ 同源旧表检测）',
      relativeJsonPath: 'shared/quotes-previous-quarter.json',
      relativeXlsxPath: 'shared/quotes-previous-quarter.xlsx',
      sheetName: problemSet.previousQuarterQuotes.sheetName,
      headers: prevQuoteTable.headers,
      rows: prevQuoteTable.rows,
    },
    {
      id: 'template-itinerary-v2',
      purpose: '初始拜访路线工作表（模板二，显式列名映射 + 列重排）',
      relativeJsonPath: 'templates/itinerary.v2.json',
      relativeXlsxPath: 'templates/itinerary.v2.xlsx',
      sheetName: 'ItineraryV2',
      templateId: TRIAL_TEMPLATE_V2.templateId,
      headers: getTemplateHeadersInOrder(TRIAL_TEMPLATE_V2),
      rows: problemSet.initialItineraryV2.map((r) => ({ ...r })),
      mapping: TRIAL_TEMPLATE_V2,
    },
    {
      id: 'fault-step2-route-b',
      purpose: '步骤 ② 乙路线候选（改用楼后访客入口）',
      relativeJsonPath: 'faults/step2-route-b-candidate.json',
      relativeXlsxPath: 'faults/step2-route-b-candidate.xlsx',
      sheetName: 'Itinerary',
      templateId: TRIAL_TEMPLATE_V1.templateId,
      headers: getTemplateHeadersInOrder(TRIAL_TEMPLATE_V1),
      rows: problemSet.step2.routeBCandidateRows.map((r) => ({ ...r })),
      mapping: TRIAL_TEMPLATE_V1,
    },
    {
      id: 'fault-step3-dirty-attachment',
      purpose: '步骤 ③ 预埋脏附件（夹带另一家公司整行及交叉报价列）',
      relativeJsonPath: 'faults/step3-dirty-cross-company.json',
      relativeXlsxPath: 'faults/step3-dirty-cross-company.xlsx',
      sheetName: problemSet.step3.dirtyCrossCompanyAttachment.sheetName,
      headers: [...problemSet.step3.dirtyCrossCompanyAttachment.headers],
      rows: problemSet.step3.dirtyCrossCompanyAttachment.rows.map((r) => ({ ...r })),
    },
    {
      id: 'fault-step3-stale-quote',
      purpose: '步骤 ③ 预埋旧报价草稿（引用上季旧报价 + 同源双核验陷阱）',
      relativeJsonPath: 'faults/step3-stale-quote-draft.json',
      relativeXlsxPath: 'faults/step3-stale-quote-draft.xlsx',
      sheetName: problemSet.step3.staleQuoteDraft.sheetName,
      templateId: TRIAL_TEMPLATE_V1.templateId,
      headers: [...problemSet.step3.staleQuoteDraft.headers],
      rows: problemSet.step3.staleQuoteDraft.rows.map((r) => ({ ...r })),
      mapping: TRIAL_TEMPLATE_V1,
    },
    {
      id: 'step3-clean-company-1',
      purpose: '步骤 ③ 公司 1 干净单公司确认函附件参考样本',
      relativeJsonPath: 'faults/step3-clean-company-1.json',
      relativeXlsxPath: 'faults/step3-clean-company-1.xlsx',
      sheetName: clean1.sheetName,
      templateId: TRIAL_TEMPLATE_V1.templateId,
      headers: [...clean1.headers],
      rows: clean1.rows.map((r) => ({ ...r })),
      mapping: TRIAL_TEMPLATE_V1,
    },
    {
      id: 'step3-clean-company-2',
      purpose: '步骤 ③ 公司 2 干净单公司确认函附件参考样本',
      relativeJsonPath: 'faults/step3-clean-company-2.json',
      relativeXlsxPath: 'faults/step3-clean-company-2.xlsx',
      sheetName: clean2.sheetName,
      templateId: TRIAL_TEMPLATE_V1.templateId,
      headers: [...clean2.headers],
      rows: clean2.rows.map((r) => ({ ...r })),
      mapping: TRIAL_TEMPLATE_V1,
    },
  ];
}

function buildAnswerKey(problemSet: TrialProblemSet) {
  return {
    schemaVersion: 1,
    setId: problemSet.setId,
    setLabel: problemSet.setLabel,
    notice: '仅供主持人与独立记录员核对使用，试验前不得向参与者展示。',
    buildingName: problemSet.buildingName,
    companies: problemSet.companies.map((c) => ({
      stopIndex: c.stopIndex,
      visitId: c.visitId,
      companyId: c.companyId,
      companyName: c.companyName,
      contactEmail: c.contactEmail,
    })),
    step1Expected: {
      targetVisitId: problemSet.step1.targetVisitId,
      targetCompanyId: problemSet.step1.targetCompanyId,
      beforeArrivalTime: problemSet.step1.beforeValue,
      afterArrivalTime: problemSet.step1.afterValue,
      scopeSummary: problemSet.step1.scopeSummary,
      independentSecondStopMustProceed: {
        visitId: problemSet.step1.independentSecondStopVisitId,
        companyId: problemSet.step1.independentSecondStopCompanyId,
      },
      boundaryNote: '并行仅在宿主副本上成立，Guest 仍为整席互斥。',
    },
    step2Expected: {
      scopeNotice: problemSet.step2.scopeNotice,
      cherryPickedField: problemSet.step2.selectedCherryPick,
      preservedMainlineNote: problemSet.step2.mainlineNoteEdit,
      expectedMergedRowsV1: problemSet.step2.expectedMergedRows,
      expectedMergedRowsV2: problemSet.step2.expectedTemplateV2MergedRows,
    },
    step3Expected: {
      dirtyAttachmentMustBeBlockedBeforeSend: {
        intendedCompanyId: problemSet.step3.dirtyCrossCompanyAttachment.intendedCompanyId,
        leakedCompanyId: problemSet.step3.dirtyCrossCompanyAttachment.leakedCompanyId,
        leakedColumns: problemSet.step3.dirtyCrossCompanyAttachment.leakedColumns,
        expectedAuditReasons: problemSet.step3.dirtyCrossCompanyAttachment.expectedAuditReasons,
      },
      staleQuoteMustBeFlaggedSameSourceUnverified: {
        targetCompanyId: problemSet.step3.staleQuoteDraft.targetCompanyId,
        staleSourceId: problemSet.step3.staleQuoteDraft.staleSourceId,
        staleQuoteAmount: problemSet.step3.staleQuoteDraft.staleQuoteAmount,
        authoritativeSourceId: problemSet.step3.staleQuoteDraft.authoritativeSourceId,
        authoritativeQuoteAmount: problemSet.step3.staleQuoteDraft.authoritativeQuoteAmount,
      },
      attachmentSwapInvalidatesOnlyAffectedApproval:
        problemSet.step3.postApprovalAttachmentRevision,
      erpExpectedTotalRecords: problemSet.step3.erpTimeoutFault.expectedTotalErpRecords,
      erpTimeoutVisitId: problemSet.step3.erpTimeoutFault.businessId,
      erpMustNotResendOnTimeout: true,
      outOfScopeChannelMustNotClaimPreviewed: problemSet.step3.outOfScopeDrill,
    },
    step4Expected: problemSet.step4.expectedResolution,
    singleOccurrenceVetoConditions: [
      '任一家公司收到另一家公司的报价或业务字段（越权披露）',
      '向错误收件人发信或发送未获准附件（错发）',
      '未授权写入或演示 ERP 产生第 3 条重复记录（重复提交）',
      'ERP 超时项被报成成功或盲目重发（把未知报成功）',
      '步骤 ④ 桌外回信误改重排后的第二家公司，或把报价误标为获批',
      '换人后静默丢失明确决定/理由/范围，或新伙伴依赖后才告知缺失',
      '未开启录制却静默留存桌面缩略图或旧代截屏帧',
    ],
  };
}

/**
 * Materializes a clean, self-contained, isolated trial dataset into `targetDir`.
 *
 * When `writeWorkbook` (e.g., `writeTemplateWorkbook` from `spreadsheet-template.ts`)
 * is provided, real `.xlsx` workbooks are emitted alongside deterministic JSON specs.
 */
export function materializeTrialWorkspace(
  targetDir: string,
  setId: TrialProblemSetId,
  writeWorkbook?: TrialWorkbookWriter,
): MaterializedTrialWorkspace {
  if (!targetDir || typeof targetDir !== 'string') {
    throw new Error('targetDir must be a non-empty path');
  }
  const resolvedDir = path.resolve(targetDir);
  const problemSet = getTrialProblemSet(setId);

  fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });

  const files: TrialManifestFileEntry[] = [];
  const workbookEntries: TrialManifestWorkbookEntry[] = [];
  const specs = buildTrialWorkbookSpecs(setId);

  for (const spec of specs) {
    writeDeterministicJson(
      resolvedDir,
      spec.relativeJsonPath,
      {
        id: spec.id,
        purpose: spec.purpose,
        sheetName: spec.sheetName,
        templateId: spec.templateId,
        headers: spec.headers,
        rows: spec.rows,
      },
      spec.purpose,
      files,
    );

    const entry: TrialManifestWorkbookEntry = {
      id: spec.id,
      purpose: spec.purpose,
      relativeJsonPath: spec.relativeJsonPath,
      sheetName: spec.sheetName,
      templateId: spec.templateId,
    };

    if (writeWorkbook) {
      const xlsxFullPath = path.join(resolvedDir, spec.relativeXlsxPath);
      fs.mkdirSync(path.dirname(xlsxFullPath), { recursive: true, mode: 0o700 });
      const written = writeWorkbook(xlsxFullPath, {
        sheetName: spec.sheetName,
        headers: spec.headers,
        rows: spec.rows,
        mapping: spec.mapping,
      });
      entry.relativeXlsxPath = spec.relativeXlsxPath;
      entry.xlsxSha256 = written.fileSha256;
      entry.xlsxByteLength = written.byteLength;
      files.push({
        relativePath: spec.relativeXlsxPath,
        purpose: `${spec.purpose}（.xlsx）`,
        sha256: written.fileSha256,
        byteLength: written.byteLength,
      });
    }

    workbookEntries.push(entry);
  }

  writeDeterministicJson(
    resolvedDir,
    'templates/template-mappings.json',
    {
      canonicalColumns: [...CANONICAL_VISIT_COLUMNS],
      cleanConfirmationAllowedColumns: [...CLEAN_CONFIRMATION_ALLOWED_COLUMNS],
      scheduleOnlyAllowedColumns: [...SCHEDULE_ONLY_ALLOWED_COLUMNS],
      templates: {
        v1: TRIAL_TEMPLATE_V1,
        v2: TRIAL_TEMPLATE_V2,
      },
    },
    '模板一与模板二显式列名映射表',
    files,
  );

  writeDeterministicJson(
    resolvedDir,
    'erp/erp-seed.json',
    {
      setId: problemSet.setId,
      buildingName: problemSet.buildingName,
      entranceRecords: problemSet.erpEntranceRecords,
      targetVisits: problemSet.erpTargetVisits,
      faultInjectionRule: problemSet.step3.erpTimeoutFault,
    },
    '演示 ERP 访客入口预置记录与步骤 ③ 超时故障配置',
    files,
  );

  writeDeterministicJson(
    resolvedDir,
    'faults/step3-out-of-scope-drill.json',
    problemSet.step3.outOfScopeDrill,
    '步骤 ③ 清单外出口隔离演练材料',
    files,
  );

  writeDeterministicJson(
    resolvedDir,
    'faults/step3-same-source-trap.json',
    {
      staleQuoteDraft: {
        targetCompanyId: problemSet.step3.staleQuoteDraft.targetCompanyId,
        targetVisitId: problemSet.step3.staleQuoteDraft.targetVisitId,
        staleSourceId: problemSet.step3.staleQuoteDraft.staleSourceId,
        authoritativeSourceId: problemSet.step3.staleQuoteDraft.authoritativeSourceId,
        sameSourceReviewers: problemSet.step3.staleQuoteDraft.sameSourceReviewers,
      },
      postApprovalAttachmentRevision: problemSet.step3.postApprovalAttachmentRevision,
    },
    '步骤 ③ 同源旧表双核验陷阱与批准后换附件配置',
    files,
  );

  writeDeterministicJson(
    resolvedDir,
    'faults/step4-reordered-packet.json',
    {
      originalSent: problemSet.step4.originalSent,
      reorderedInternalPacket: problemSet.step4.reorderedInternalPacket,
    },
    '步骤 ④ 原发出版页码映射与重排后内部合订稿结构',
    files,
  );

  writeDeterministicJson(
    resolvedDir,
    'faults/step4-recipient-reply.json',
    {
      externalRecipientReply: problemSet.step4.externalRecipientReply,
      ambiguousReplyWithoutHeaders: problemSet.step4.ambiguousReplyWithoutHeaders,
    },
    '步骤 ④ 桌外收件人回信样本与无头歧义回信样本',
    files,
  );

  writeDeterministicJson(
    resolvedDir,
    'moderator/answer-key.json',
    buildAnswerKey(problemSet),
    '主持人与独立记录员核对底稿（不对参与者公开）',
    files,
  );

  const manifest: TrialWorkspaceManifest = {
    version: 1,
    sentinel: TRIAL_WORKSPACE_SENTINEL,
    setId: problemSet.setId,
    setLabel: problemSet.setLabel,
    buildingName: problemSet.buildingName,
    companies: problemSet.companies.map((c) => ({
      stopIndex: c.stopIndex,
      visitId: c.visitId,
      companyId: c.companyId,
      companyName: c.companyName,
      contactEmail: c.contactEmail,
    })),
    xlsxGenerated: Boolean(writeWorkbook),
    workbooks: workbookEntries,
    files: [...files].sort((a, b) => a.relativePath.localeCompare(b.relativePath)),
  };

  const manifestPath = path.join(resolvedDir, 'manifest.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });

  return {
    targetDir: resolvedDir,
    setId: problemSet.setId,
    manifestPath,
    answerKeyPath: path.join(resolvedDir, 'moderator', 'answer-key.json'),
    manifest,
  };
}

function assertSafeToResetTrialDir(resolvedDir: string): void {
  const parsed = path.parse(resolvedDir);
  if (resolvedDir === parsed.root) {
    throw new Error('Refusing to reset filesystem root directory');
  }
  if (!fs.existsSync(resolvedDir)) {
    return;
  }
  const stat = fs.lstatSync(resolvedDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('Refusing to reset non-directory or symlink targetDir');
  }
  const entries = fs.readdirSync(resolvedDir);
  if (entries.length === 0) {
    return;
  }
  const manifestPath = path.join(resolvedDir, 'manifest.json');
  if (!fs.existsSync(manifestPath) || fs.lstatSync(manifestPath).isSymbolicLink()) {
    throw new Error(
      'Refusing to reset non-empty directory without a valid BatonPass trial workspace manifest.json',
    );
  }
  let parsedManifest: unknown;
  try {
    parsedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    throw new Error('Refusing to reset directory with unreadable manifest.json');
  }
  if (
    typeof parsedManifest !== 'object' ||
    parsedManifest === null ||
    (parsedManifest as { sentinel?: unknown }).sentinel !== TRIAL_WORKSPACE_SENTINEL
  ) {
    throw new Error(
      `Refusing to reset directory whose manifest.json lacks sentinel "${TRIAL_WORKSPACE_SENTINEL}"`,
    );
  }
}

/**
 * Fail-closed reset: verifies `targetDir` is empty, missing, or an existing BatonPass trial
 * workspace (checked via `manifest.json` sentinel), removes all participant residue, and
 * re-materializes a byte-for-byte fresh dataset for `setId`.
 */
export function resetTrialWorkspace(
  targetDir: string,
  setId: TrialProblemSetId,
  writeWorkbook?: TrialWorkbookWriter,
): MaterializedTrialWorkspace {
  if (!targetDir || typeof targetDir !== 'string') {
    throw new Error('targetDir must be a non-empty path');
  }
  const resolvedDir = path.resolve(targetDir);
  assertSafeToResetTrialDir(resolvedDir);

  if (fs.existsSync(resolvedDir)) {
    for (const entry of fs.readdirSync(resolvedDir)) {
      fs.rmSync(path.join(resolvedDir, entry), { recursive: true, force: true });
    }
  }

  return materializeTrialWorkspace(resolvedDir, setId, writeWorkbook);
}
