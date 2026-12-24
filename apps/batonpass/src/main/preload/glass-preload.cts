import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('__batonpassGlass', {
  requestTakeover() {
    ipcRenderer.send('batonpass:glass:action', { action: 'takeover' });
  },
  requestHandoff() {
    ipcRenderer.send('batonpass:glass:action', { action: 'handoff' });
  },
  requestClose() {
    ipcRenderer.send('batonpass:glass:action', { action: 'close_window' });
  },
  enterMini() {
    ipcRenderer.send('batonpass:glass:action', { action: 'enter_mini' });
  },
  hideWindow() {
    ipcRenderer.send('batonpass:glass:action', { action: 'hide_window' });
  },
  openVmStudio() {
    ipcRenderer.send('batonpass:glass:action', { action: 'open_vm_studio' });
  },
  selectSurface(surface: 'web' | 'macos') {
    ipcRenderer.send('batonpass:glass:action', { action: 'select_surface', surface });
  },
  vmAction(
    vmAction:
      | 'open_studio'
      | 'open_handoff'
      | 'open_collab_desk'
      | 'show_guest_agent_guide'
      | 'focus_active_ask'
      | 'send_clipboard'
      | 'start_vm'
      | 'pause_vm'
      | 'resume_vm'
      | 'suspend_vm'
      | 'stop_vm'
      | 'restart_vm'
      | 'detach_vm'
      | 'redock_vm'
      | 'toggle_microphone'
      | 'takeover'
      | 'handoff'
      | 'spatial_tool_steer'
      | 'spatial_tool_allow'
      | 'spatial_tool_deny'
      | 'spatial_clear'
      | 'membrane_drop_picker'
      | 'open_timeline'
      | 'toggle_process_tree'
      | 'open_process_tree'
      | 'exit_process_tree'
      | 'mark_here'
      | 'create_checkpoint'
      | 'toggle_trajectory_recording'
      | 'export_trajectory_jsonl',
  ) {
    ipcRenderer.send('batonpass:glass:action', { action: 'vm_action', vmAction });
  },
  openVmMoreMenu(anchor?: { x: number; y: number }) {
    ipcRenderer.send('batonpass:glass:action', {
      action: 'open_vm_more_menu',
      ...(anchor ? { anchor } : {}),
    });
  },
  focusProcessTreeInput() {
    ipcRenderer.send('batonpass:glass:action', { action: 'focus_process_tree_input' });
  },
  // Stage 5B-UX: Host-only inline Process Tree IPC (shares strict batonpass:timeline:invoke gate; 0 MCP exposure)
  vmTreeForkAndSwitch(
    nodeId: string,
    opts?: { label?: string; instruction?: string; returnToDesktop?: boolean },
  ) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'fork_and_switch',
      nodeId,
      ...(typeof opts?.label === 'string' && opts.label.trim()
        ? { label: opts.label.trim().slice(0, 80) }
        : {}),
      ...(typeof opts?.instruction === 'string' && opts.instruction.trim()
        ? { instruction: opts.instruction.trim().slice(0, 200) }
        : {}),
      ...(typeof opts?.returnToDesktop === 'boolean'
        ? { returnToDesktop: opts.returnToDesktop }
        : {}),
    });
  },
  vmTreeSwitchBranch(
    branchId: string,
    opts?: { nodeId?: string; instruction?: string; returnToDesktop?: boolean },
  ) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'switch_branch',
      branchId,
      ...(typeof opts?.nodeId === 'string' && opts.nodeId.trim()
        ? { nodeId: opts.nodeId.trim() }
        : {}),
      ...(typeof opts?.instruction === 'string' && opts.instruction.trim()
        ? { instruction: opts.instruction.trim().slice(0, 200) }
        : {}),
      ...(typeof opts?.returnToDesktop === 'boolean'
        ? { returnToDesktop: opts.returnToDesktop }
        : {}),
    });
  },
  vmTreeCompareNodes(nodeId: string, targetNodeId?: string | 'live') {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'compare_nodes',
      nodeId,
      ...(typeof targetNodeId === 'string' && targetNodeId.trim()
        ? { targetNodeId: targetNodeId.trim() }
        : {}),
    });
  },
  vmTreeMarkHere(opts?: { label?: string; note?: string; sealOnNextSave?: boolean }) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'mark_here',
      ...(typeof opts?.label === 'string' && opts.label.trim()
        ? { label: opts.label.trim().slice(0, 80) }
        : {}),
      ...(typeof opts?.note === 'string' && opts.note.trim()
        ? { note: opts.note.trim().slice(0, 240) }
        : {}),
      ...(typeof opts?.sealOnNextSave === 'boolean'
        ? { sealOnNextSave: opts.sealOnNextSave }
        : {}),
    });
  },
  vmTreeSelectViewNode(nodeId: string | null) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'select_view_node',
      nodeId: typeof nodeId === 'string' && nodeId.trim() ? nodeId.trim() : null,
    });
  },
  vmTreeToggleStar(nodeId: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'toggle_star',
      nodeId,
    });
  },
  vmTreeToggleReject(nodeId: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'toggle_reject',
      nodeId,
    });
  },
  vmTreeCreateCheckpoint(label?: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'create_checkpoint',
      ...(typeof label === 'string' && label.trim() ? { label: label.trim().slice(0, 64) } : {}),
    });
  },
  vmTreeSetRecording(enabled: boolean) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'set_recording',
      enabled: Boolean(enabled),
    });
  },
  vmTreeSetThumbnails(enabled: boolean) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'set_tree_thumbnails',
      enabled: Boolean(enabled),
    });
  },
  vmTreeExportJsonl() {
    return ipcRenderer.invoke('batonpass:timeline:invoke', { action: 'export_jsonl' });
  },
  vmTreeAcknowledgeRecovery() {
    return ipcRenderer.invoke('batonpass:timeline:invoke', { action: 'acknowledge_recovery' });
  },
  // Stage 7 (#367): Unified Process Tree inline collaboration IPC (host-only, zero MCP exposure)
  vmTreeInvoke(payload: Record<string, unknown>) {
    const safe =
      payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
    return ipcRenderer.invoke('batonpass:timeline:invoke', safe);
  },
  vmTreeListWorkspaceFiles() {
    return ipcRenderer.invoke('batonpass:timeline:invoke', { action: 'list_workspace_files' });
  },
  vmTreeHostEditStart(opts?: {
    grantId?: string;
    relativePath?: string;
    nodeId?: string;
    targetLabel?: string;
    scopeSummary?: string;
    openInHostApp?: boolean;
  }) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'tree_host_edit_start',
      ...(opts ?? {}),
    });
  },
  vmTreeHostEditOpen(sessionId: string, opts?: { useDemoTrialCopy?: boolean }) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'tree_host_edit_open',
      sessionId,
      ...(opts ?? {}),
    });
  },
  vmTreeHostEditPreview(sessionId: string, opts?: { templateId?: string }) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'tree_host_edit_preview',
      sessionId,
      ...(opts ?? {}),
    });
  },
  vmTreeHostEditCommit(
    sessionId: string,
    opts?: { reason?: string; forceOverwriteAfterConflictReview?: boolean; templateId?: string },
  ) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'tree_host_edit_commit',
      sessionId,
      ...(opts ?? {}),
    });
  },
  vmTreeHostEditDiscard(sessionId: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'tree_host_edit_discard',
      sessionId,
    });
  },
  vmTreeHostEditDemoCopy(sessionId: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'tree_host_edit_demo_copy',
      sessionId,
    });
  },
  vmTreeCreateFileCandidate(opts: {
    nodeId?: string;
    grantId?: string;
    relativePath?: string;
    premise: string;
    candidateLabel?: string;
    mode?: 'single_file' | 'directory_slot';
  }) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'tree_create_file_candidate',
      ...(opts ?? {}),
    });
  },
  vmTreeSetExplorationPolicy(patch: {
    enabled?: boolean;
    maxConcurrentSlots?: number;
    maxBranchesPerTask?: number;
    defaultSlotTtlMs?: number;
    allowMultiHarnessParallel?: boolean;
  }) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'tree_set_exploration_policy',
      ...(patch ?? {}),
    });
  },
  vmTreeCreateExploreSlot(opts: {
    baseNodeId?: string;
    premise: string;
    label?: string;
    grantId?: string;
    harnessLabel?: string;
  }) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'tree_create_explore_slot',
      ...(opts ?? {}),
    });
  },
  vmTreeReleaseExploreSlot(slotId: string, opts?: { reason?: string; sealLabel?: string }) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'tree_release_explore_slot',
      slotId,
      ...(opts ?? {}),
    });
  },
  vmTreeListSlots(opts?: { status?: string }) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'tree_list_slots',
      ...(opts ?? {}),
    });
  },
  vmTreePlanMultiMerge(opts: {
    selectedNodeIds: string[];
    instruction: string;
    mergeMode?: 'auto' | 'agent_semantic';
    targetBranchId?: string;
    targetGrantId?: string;
    taskId?: string;
    copyToClipboard?: boolean;
  }) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'tree_plan_multi_merge',
      ...(opts ?? {}),
    });
  },
  vmTreePromoteMergeToAgent(
    mergeId: string,
    instruction?: string,
    opts?: { copyToClipboard?: boolean },
  ) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'tree_promote_merge_to_agent',
      mergeId,
      ...(typeof instruction === 'string' && instruction.trim()
        ? { instruction: instruction.trim().slice(0, 800) }
        : {}),
      ...(opts?.copyToClipboard === true ? { copyToClipboard: true } : {}),
    });
  },
  vmTreeSendMergeBriefToGuest(mergeId: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'tree_send_merge_brief_to_guest',
      mergeId,
    });
  },
  vmTreeCommitMultiMerge(opts: {
    mergeId: string;
    selectedRelativePaths?: string[];
    conflictResolutions?: Record<string, unknown>;
    approvalToken?: string;
    ignoreDependencyDrift?: boolean;
    label?: string;
    reason?: string;
  }) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'tree_commit_multi_merge',
      ...(opts ?? {}),
    });
  },
  vmTreeOpenAgentMergeSlot(mergeId: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'tree_open_agent_merge_slot',
      mergeId,
    });
  },
  vmTreeVerifyAgentMergeSlot(mergeId: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'tree_verify_agent_merge_slot',
      mergeId,
    });
  },
  vmTreeCancelMultiMerge(mergeId: string, reason?: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'tree_cancel_multi_merge',
      mergeId,
      ...(typeof reason === 'string' && reason.trim() ? { reason: reason.trim().slice(0, 200) } : {}),
    });
  },
  vmTreeOpenDeliveryDrawer() {
    return ipcRenderer.invoke('batonpass:timeline:invoke', { action: 'open_delivery_drawer' });
  },
  // Stage 7.1 (#385): Process Tree node edit, safe delete, branch pruning & redundant boot baseline cleanup
  vmTreeUpdateNode(nodeId: string, patch: { label?: string; note?: string }) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'update_node_metadata',
      nodeId,
      ...(typeof patch?.label === 'string' ? { label: patch.label.slice(0, 80) } : {}),
      ...(typeof patch?.note === 'string' ? { note: patch.note.slice(0, 240) } : {}),
    });
  },
  vmTreeUpdateBranch(branchId: string, patch: { premise?: string; rejectedReason?: string }) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'update_branch_metadata',
      branchId,
      ...(typeof patch?.premise === 'string' ? { premise: patch.premise.slice(0, 240) } : {}),
      ...(typeof patch?.rejectedReason === 'string'
        ? { rejectedReason: patch.rejectedReason.slice(0, 240) }
        : {}),
    });
  },
  vmTreeDeleteNode(nodeId: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'delete_node',
      nodeId,
    });
  },
  vmTreePruneBranch(branchId: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'prune_branch',
      branchId,
    });
  },
  vmTreeCleanupBaselines() {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'cleanup_boot_baselines',
    });
  },
  // Stage 8A (#406): Tree Steward (Layer S0 Policy / Task Scope, Codex §4 Impact Map & Mid-Flight Revision, Layer S1 Channel A)
  vmStewardUpdatePolicy(patch: Record<string, unknown>) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'steward_update_policy',
      patch: patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {},
    });
  },
  vmStewardSetApiKey(apiKey: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'steward_set_api_key',
      apiKey: typeof apiKey === 'string' ? apiKey : '',
    });
  },
  vmStewardDeleteApiKey() {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'steward_delete_api_key',
    });
  },
  vmStewardAuthorizeTaskScope(opts: {
    taskId?: string;
    grantId?: string;
    baseNodeId?: string;
    allowedHarnesses?: string[];
    maxSlots?: number;
    maxBranches?: number;
    allowExternalLlm?: boolean;
    ttlMs?: number;
  }) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'steward_authorize_task_scope',
      ...(opts ?? {}),
    });
  },
  vmStewardRevokeTaskScope(scopeId: string, reason?: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'steward_revoke_task_scope',
      scopeId,
      ...(typeof reason === 'string' && reason.trim() ? { reason: reason.trim().slice(0, 200) } : {}),
    });
  },
  vmStewardAnalyzeImpact(mergeId: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'steward_analyze_impact',
      mergeId,
    });
  },
  vmStewardApplyRevision(opts: {
    mergeId: string;
    constraintText: string;
    targetImpactId?: string;
    targetRelativePath?: string;
    targetReplacementText?: string;
  }) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'steward_apply_revision',
      ...(opts ?? {}),
    });
  },
  vmStewardBuildOutboundManifest(mergeId: string, userExcludedPaths?: string[]) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'steward_build_outbound_manifest',
      mergeId,
      ...(Array.isArray(userExcludedPaths) ? { userExcludedPaths } : {}),
    });
  },
  vmStewardRunChannelAFusion(opts: {
    mergeId: string;
    userExcludedPaths?: string[];
    externalConsentConfirmed?: boolean;
  }) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'steward_run_channel_a',
      ...(opts ?? {}),
    });
  },
  vmStewardCancelRun(runId?: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'steward_cancel_run',
      ...(typeof runId === 'string' && runId.trim() ? { runId: runId.trim() } : {}),
    });
  },
  togglePin() {
    ipcRenderer.send('batonpass:glass:action', { action: 'toggle_pin' });
  },
  switchTab(seatId: string) {
    ipcRenderer.send('batonpass:glass:action', { action: 'switch_tab', seatId });
  },
  closeTab(seatId: string) {
    ipcRenderer.send('batonpass:glass:action', { action: 'close_tab', seatId });
  },
  newTab(url?: string) {
    ipcRenderer.send('batonpass:glass:action', { action: 'new_tab', ...(url ? { url } : {}) });
  },
  history(direction: 'back' | 'forward' | 'reload') {
    ipcRenderer.send('batonpass:glass:action', { action: 'history', direction });
  },
  navigate(url: string) {
    ipcRenderer.send('batonpass:glass:action', { action: 'navigate', url });
  },
  allowHostForSession(host: string) {
    ipcRenderer.send('batonpass:glass:action', { action: 'allow_host_session', host });
  },
  onState(cb: (snapshot: unknown) => void) {
    ipcRenderer.on('batonpass:glass:state', (_ev, snapshot) => cb(snapshot));
  },
});
