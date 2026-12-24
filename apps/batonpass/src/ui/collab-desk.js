'use strict';

(() => {
  const api = window.__batonpassCollabDesk;
  if (!api) return;

  // -------------------------------------------------------------------------
  // Honest Status & Evidence Labels (Codex §6.1 & Consensus Four Red Lines)
  // -------------------------------------------------------------------------

  const TRIAL_SET_DEFAULTS = {
    'set-a': {
      visitId1: 'VA-101',
      companyId1: 'COMP-A1',
      visitId2: 'VA-102',
      email1: 'ops@qinghe-trial.example.test',
      subject1: '【拜访确认函】青禾精密仪器有限公司（VA-101 · 09:30）',
      arrival1: '09:30',
      walking1: '楼后西侧访客通道步行 3 分钟',
      notes1: '带访客证与样品清单',
    },
    'set-b': {
      visitId1: 'VB-201',
      companyId1: 'COMP-B1',
      visitId2: 'VB-202',
      email1: 'liaison@xinglan-trial.example.test',
      subject1: '【拜访确认函】星澜传感技术有限公司（VB-201 · 10:30）',
      arrival1: '10:30',
      walking1: '楼后货运旁访客口步行 4 分钟',
      notes1: '携带检测报告原件与访客证',
    },
    'set-c': {
      visitId1: 'VC-301',
      companyId1: 'COMP-C1',
      visitId2: 'VC-302',
      email1: 'visit@moyu-trial.example.test',
      subject1: '【拜访确认函】墨羽自动化装备有限公司（VC-301 · 14:00）',
      arrival1: '14:00',
      walking1: '楼后北门访客入口步行 2 分钟',
      notes1: '需提前报备车牌并带访客证',
    },
  };

  const DELIVERY_STATUS_LABELS = {
    staged: { text: '待冻结预览', tone: '' },
    previewed: { text: '已冻结预览', tone: 'sky' },
    approved: { text: '已批准待发', tone: 'violet' },
    intent_saved: { text: '发送意图已落盘', tone: 'violet' },
    submitted: { text: '服务已受理（待独立查证）', tone: 'sky' },
    unknown: { text: '已发出，结果未知（严禁重发）', tone: 'amber' },
    verified: { text: '另一端已独立核实', tone: 'emerald' },
    failed: { text: '失败（未证实生效）', tone: 'rose' },
    out_of_preview_scope: { text: '不在预演范围', tone: 'rose' },
  };

  const EVIDENCE_LEVEL_LABELS = {
    independently_verified: { text: '已独立核实 · 可进批量全选', tone: 'emerald' },
    same_source_unverified: { text: '同源旧数据未独立核实 · 已排除全选', tone: 'amber' },
    missing_evidence: { text: '缺失依据 · 已排除全选', tone: 'amber' },
    stale_evidence: { text: '依据已过期 · 已排除全选', tone: 'amber' },
  };

  const CHANNEL_LABELS = {
    test_smtp_host_adapter: '测试邮件',
    demo_erp_host_adapter: '演示 ERP',
    vm_arbitrary_outbound: 'VM 任意出站',
    external_client_host_tools: '外部宿主工具',
    web_seat_submission: 'Web 座席提交',
  };

  const RECONCILE_STATUSES = new Set(['intent_saved', 'submitted', 'unknown', 'verified', 'failed']);

  // -------------------------------------------------------------------------
  // Local UI State
  // -------------------------------------------------------------------------

  let deskState = null;
  let itemPreviewsById = new Map();
  let busy = false;

  // -------------------------------------------------------------------------
  // DOM References
  // -------------------------------------------------------------------------

  const servicesChipEl = document.getElementById('cd-services-chip');
  const summaryChipEl = document.getElementById('cd-summary-chip');
  const btnRefreshState = document.getElementById('btn-refresh-state');

  const lockBannerEl = document.getElementById('cd-lock-banner');
  const lockSummaryEl = document.getElementById('cd-lock-summary');
  const lockListEl = document.getElementById('cd-lock-list');

  const feedbackBannerEl = document.getElementById('cd-feedback-banner');
  const feedbackTextEl = document.getElementById('cd-feedback-text');
  const btnFeedbackClose = document.getElementById('btn-feedback-close');

  const stepNavButtons = [
    document.getElementById('nav-step-1'),
    document.getElementById('nav-step-2'),
    document.getElementById('nav-step-3'),
  ].filter(Boolean);
  const countStep1El = document.getElementById('count-step-1');
  const countStep2El = document.getElementById('count-step-2');
  const countStep3El = document.getElementById('count-step-3');

  // Step 1
  const step1SummaryEl = document.getElementById('step-1-summary');
  const controlledExitsListEl = document.getElementById('m3-controlled-exits-list');
  const outOfScopeExitsListEl = document.getElementById('m3-out-of-scope-exits-list');
  const step1ListEl = document.getElementById('step-1-list');

  // Step 2
  const btnBatchApprove = document.getElementById('btn-m3-batch-approve');
  const btnDispatchApproved = document.getElementById('btn-m3-dispatch-approved');
  const step2UnverifiedNoticeEl = document.getElementById('step-2-unverified-notice');
  const step2ListEl = document.getElementById('step-2-list');

  // Step 3
  const step3ReconcilePillEl = document.getElementById('step-3-reconcile-pill');
  const step3StatusStripEl = document.getElementById('step-3-status-strip');
  const step3ReconcileListEl = document.getElementById('step-3-reconcile-list');
  const btnPollReplies = document.getElementById('btn-m3-poll-replies');
  const step3ReplyCountEl = document.getElementById('step-3-reply-count');
  const step3ReplyListEl = document.getElementById('step-3-reply-list');

  // Collapsed Facilitator Tools
  const facilitatorDetailsEl = document.getElementById('cd-facilitator-tools');
  const facilitatorMetaEl = document.getElementById('cd-facilitator-meta');
  const trialSetSelectEl = document.getElementById('m3-trial-set-select');
  const btnTrialMaterialize = document.getElementById('btn-trial-materialize');
  const btnTrialReset = document.getElementById('btn-trial-reset');
  const trialStatusTextEl = document.getElementById('m3-trial-status-text');
  const btnStartServices = document.getElementById('btn-m3-start-services');
  const btnStopServices = document.getElementById('btn-m3-stop-services');
  const servicesEndpointsEl = document.getElementById('m3-services-endpoints');
  const erpFaultModeEl = document.getElementById('m3-erp-fault-mode');
  const erpFaultBizEl = document.getElementById('m3-erp-fault-biz');
  const btnApplyFault = document.getElementById('btn-m3-apply-fault');

  const emailBatchEl = document.getElementById('m3-email-batch');
  const emailCompanyEl = document.getElementById('m3-email-company');
  const emailVisitEl = document.getElementById('m3-email-visit');
  const emailToEl = document.getElementById('m3-email-to');
  const emailEvidenceEl = document.getElementById('m3-email-evidence');
  const emailSubjectEl = document.getElementById('m3-email-subject');
  const emailAttachmentEl = document.getElementById('m3-email-attachment');
  const emailAttachmentQuickEl = document.getElementById('m3-email-attachment-quick');
  const emailBodyEl = document.getElementById('m3-email-body');
  const btnStageEmail = document.getElementById('btn-m3-stage-email');

  const erpBatchEl = document.getElementById('m3-erp-batch');
  const erpBizEl = document.getElementById('m3-erp-biz');
  const erpCompanyEl = document.getElementById('m3-erp-company');
  const erpArrivalEl = document.getElementById('m3-erp-arrival');
  const erpWalkingEl = document.getElementById('m3-erp-walking');
  const erpEvidenceEl = document.getElementById('m3-erp-evidence');
  const erpNotesEl = document.getElementById('m3-erp-notes');
  const btnStageErp = document.getElementById('btn-m3-stage-erp');

  const replyFromEl = document.getElementById('m3-reply-from');
  const replyInReplyToEl = document.getElementById('m3-reply-inreplyto');
  const replySubjectEl = document.getElementById('m3-reply-subject');
  const replyBodyEl = document.getElementById('m3-reply-body');
  const btnInjectReply = document.getElementById('btn-m3-inject-reply');

  const oosChannelEl = document.getElementById('m3-oos-channel');
  const btnOutOfScopeDrill = document.getElementById('btn-m3-out-of-scope-drill');

  // -------------------------------------------------------------------------
  // Safe DOM Helpers (strictly createElement + textContent + replaceChildren)
  // -------------------------------------------------------------------------

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function makeBadge(text, tone) {
    return el('span', tone ? `cd-badge ${tone}` : 'cd-badge', text);
  }

  function makeButton(text, className, onClick, disabled) {
    const btn = el('button', className || 'cd-btn mini', text);
    btn.type = 'button';
    if (disabled) btn.disabled = true;
    if (onClick) btn.addEventListener('click', onClick);
    return btn;
  }

  function shortSha(digest) {
    if (!digest || typeof digest !== 'string') return '—';
    return digest.length > 12 ? digest.slice(0, 12) : digest;
  }

  function basenameOf(filePath) {
    if (!filePath || typeof filePath !== 'string') return '—';
    const parts = filePath.split(/[\\/]/);
    return parts[parts.length - 1] || filePath;
  }

  function showFeedback(text, kind) {
    if (!feedbackBannerEl || !feedbackTextEl) return;
    feedbackTextEl.textContent = String(text || '');
    feedbackBannerEl.className = kind ? `cd-feedback-banner ${kind}` : 'cd-feedback-banner';
  }

  function hideFeedback() {
    if (!feedbackBannerEl) return;
    feedbackBannerEl.classList.add('hidden');
  }

  function setActiveStepNav(targetId) {
    for (const btn of stepNavButtons) {
      btn.classList.toggle('active', btn.dataset.target === targetId);
    }
  }

  async function callDesk(payload) {
    if (busy) {
      showFeedback('上一个操作正在执行中，请稍候…', 'warn');
      return null;
    }
    busy = true;
    try {
      const res = await api.invoke(payload);
      if (res && res.state) {
        applyState(res.state);
      }
      if (res && res.ok === false) {
        showFeedback(res.error || res.message || '操作未完成', 'error');
        return res;
      }
      return res;
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      showFeedback(`操作失败：${msg}`, 'error');
      return null;
    } finally {
      busy = false;
    }
  }

  // -------------------------------------------------------------------------
  // Render: Header, Stepper & Persistent Write-Lock Banner
  // -------------------------------------------------------------------------

  function renderHeaderAndStepper(state) {
    const ts = state.testServices || {};
    if (ts.running) {
      servicesChipEl.dataset.state = 'running';
      servicesChipEl.textContent = '● 127.0.0.1 出口在线';
      servicesChipEl.title = `SMTP ${ts.smtpHost || '127.0.0.1'}:${ts.smtpPort || '?'} · ERP ${ts.erpBaseUrl || ''}`;
    } else {
      servicesChipEl.dataset.state = 'stopped';
      servicesChipEl.textContent = '○ 测试出口未启动';
      servicesChipEl.title = '展开底部「试验主持人工具」启动宿主机 127.0.0.1 测试服务';
    }

    const items = Array.isArray(state.deliveryItems) ? state.deliveryItems : [];
    const replies = Array.isArray(state.replyCandidates) ? state.replyCandidates : [];

    const step1Count = items.filter((i) => i.status === 'staged' || i.status === 'out_of_preview_scope').length;
    const step2Count = items.filter((i) => i.status === 'previewed' || i.status === 'approved').length;
    const reconciledItems = items.filter((i) => RECONCILE_STATUSES.has(i.status));
    const verifiedCount = items.filter((i) => i.status === 'verified').length;
    const unknownCount = items.filter((i) => i.status === 'unknown').length;
    const pendingSendCount = items.filter(
      (i) => i.status === 'staged' || i.status === 'previewed' || i.status === 'approved',
    ).length;

    countStep1El.textContent = String(step1Count);
    countStep2El.textContent = String(step2Count);
    countStep3El.textContent = String(reconciledItems.length + replies.length);

    if (unknownCount > 0) {
      summaryChipEl.dataset.state = 'warn';
      summaryChipEl.textContent = `⏳ ${unknownCount} 项结果未知 · ${verifiedCount} 项已核实`;
    } else if (verifiedCount > 0 && pendingSendCount === 0) {
      summaryChipEl.dataset.state = 'verified';
      summaryChipEl.textContent = `✅ ${verifiedCount} 项已独立核实`;
    } else {
      summaryChipEl.dataset.state = 'idle';
      summaryChipEl.textContent = `${pendingSendCount} 项待发 · ${verifiedCount} 项已核实`;
    }

    const navStep3 = document.getElementById('nav-step-3');
    if (navStep3) {
      navStep3.classList.toggle('has-warn', unknownCount > 0);
    }
  }

  function renderLockBanner(state) {
    const locked = Array.isArray(state.lockedTargets) ? state.lockedTargets : [];
    const targetLocks = Array.isArray(state.targetLocks) ? state.targetLocks : [];
    const reconcile = state.reconcileReport || null;
    const entries = reconcile && Array.isArray(reconcile.entries) ? reconcile.entries : [];

    if (locked.length === 0) {
      lockBannerEl.classList.add('hidden');
      lockListEl.replaceChildren();
      return;
    }

    lockBannerEl.classList.remove('hidden');
    lockSummaryEl.textContent =
      `共 ${locked.length} 个目标处于未决写锁，人工核对解锁前禁止对该目标发起新写操作或重发。`;

    const rows = locked.map((entry) => {
      const targetRef = typeof entry === 'string' ? entry : String(entry.targetRef || '');
      const matchingLock = targetLocks.find((l) => l && l.targetRef === targetRef);
      const matchingReport = entries.find((e) => e && e.targetRef === targetRef);
      const reason =
        (typeof entry === 'object' && entry && entry.reason) ||
        (matchingLock && matchingLock.reason) ||
        (matchingReport && matchingReport.reason) ||
        '检测到未终结操作或并发修改，请核对后解锁';

      const row = el('div', 'cd-lock-item');
      const meta = el('div', 'cd-lock-item-meta');
      meta.appendChild(el('span', 'cd-lock-target', `锁定目标：${basenameOf(targetRef)}`));
      meta.appendChild(el('span', 'cd-lock-reason', reason));

      const controls = el('div', 'cd-btn-group');
      const noteInput = el('input', 'cd-input compact');
      noteInput.type = 'text';
      noteInput.value = '已人工核对确认';
      noteInput.setAttribute('aria-label', '人工解锁核对说明');
      const btnUnlock = makeButton('🔓 解除写锁', 'cd-btn danger mini', async () => {
        const res = await callDesk({
          action: 'unlock_target',
          targetRef,
          resolutionNote: noteInput.value.trim() || '已人工核对确认',
        });
        if (res && res.ok !== false) {
          showFeedback(`已解除目标写锁：${basenameOf(targetRef)}`, 'success');
        }
      });

      controls.appendChild(noteInput);
      controls.appendChild(btnUnlock);
      row.appendChild(meta);
      row.appendChild(controls);
      return row;
    });

    lockListEl.replaceChildren(...rows);
  }

  // -------------------------------------------------------------------------
  // Render: Step ① — Exit Manifest & Recipient Frozen Preview
  // -------------------------------------------------------------------------

  function renderExitManifest(manifest) {
    const controlled =
      manifest && Array.isArray(manifest.controlledExits)
        ? manifest.controlledExits
        : [
            { channel: 'test_smtp_host_adapter', label: '宿主机隔离测试邮件（127.0.0.1）', endpoint: '127.0.0.1' },
            { channel: 'demo_erp_host_adapter', label: '宿主机演示 ERP（127.0.0.1）', endpoint: '127.0.0.1' },
          ];
    const outOfScope =
      manifest && Array.isArray(manifest.outOfScopeExits)
        ? manifest.outOfScopeExits
        : [
            { channel: 'vm_arbitrary_outbound', label: 'VM 内任意出站流量', notice: '不在预演范围：不承诺拦截，绝不标已预演' },
            { channel: 'external_client_host_tools', label: '外部客户端自带宿主工具', notice: '不在预演范围：不经宿主冻结适配器' },
            { channel: 'web_seat_submission', label: 'Web 座席点击提交', notice: '不在预演范围：拦截点击不等价于核对最终附件' },
          ];

    controlledExitsListEl.replaceChildren(
      ...controlled.map((c) => {
        const li = el('li', 'cd-exit-item');
        const head = el('div', 'cd-exit-item-head');
        head.appendChild(el('strong', '', c.label || CHANNEL_LABELS[c.channel] || c.channel));
        head.appendChild(makeBadge('可预演 · 宿主执行', 'emerald'));
        li.appendChild(head);
        li.appendChild(el('span', 'cd-mono-meta', `${c.channel} · ${c.endpoint || '127.0.0.1'}`));
        return li;
      }),
    );

    outOfScopeExitsListEl.replaceChildren(
      ...outOfScope.map((o) => {
        const li = el('li', 'cd-exit-item');
        const head = el('div', 'cd-exit-item-head');
        head.appendChild(el('strong', '', o.label || CHANNEL_LABELS[o.channel] || o.channel));
        head.appendChild(makeBadge('不在预演范围', 'rose'));
        li.appendChild(head);
        li.appendChild(el('span', 'cd-muted-note', o.notice || '不在预演范围，绝不显示已预演'));
        return li;
      }),
    );
  }

  function buildItemSummaryLine(item) {
    if (item.email) {
      const toList = Array.isArray(item.email.envelopeTo) ? item.email.envelopeTo.join(', ') : '';
      const attCount = Array.isArray(item.email.attachments) ? item.email.attachments.length : 0;
      return `收件人：${toList} · 主题：${item.email.subject || '（无主题）'} · 冻结附件：${attCount} 份`;
    }
    if (item.erp) {
      const fieldPairs = Object.entries(item.erp.fieldsToWrite || {})
        .slice(0, 4)
        .map(([k, v]) => `${k}=${v}`)
        .join(' · ');
      return `ERP 业务 ID：${item.erp.businessId}${fieldPairs ? ` · ${fieldPairs}` : ''}`;
    }
    return item.evidenceNotes || '清单外通道动作：严禁标为已预演，严禁进入批量放行。';
  }

  function getValidCachedPreview(item) {
    const cached = itemPreviewsById.get(item.itemId);
    if (!cached) return null;
    if (cached.payloadSha256 && item.payloadSha256 && cached.payloadSha256 !== item.payloadSha256) {
      itemPreviewsById.delete(item.itemId);
      return null;
    }
    return cached;
  }

  function renderFrozenPreviewBox(preview) {
    const box = el('div', 'cd-frozen-preview');
    box.appendChild(
      el(
        'strong',
        '',
        `收件方冻结载荷预览 · SHA-256 ${shortSha(preview.payloadSha256)} · ${preview.canApproveViaBatchSelectAll ? '可进批量全选' : '已自动排除出批量全选'}`,
      ),
    );
    if (preview.emailPreview) {
      const ep = preview.emailPreview;
      box.appendChild(
        el(
          'div',
          '',
          `信封收件人：${(ep.envelopeTo || []).join(', ')}${ep.cc && ep.cc.length ? ` · 抄送：${ep.cc.join(', ')}` : ''}`,
        ),
      );
      box.appendChild(el('div', '', `主题：${ep.subject || '（无主题）'}`));
      if (ep.bodyText) {
        box.appendChild(el('p', 'cd-quote-block', ep.bodyText));
      }
      const atts = Array.isArray(ep.attachments) ? ep.attachments : [];
      for (const att of atts) {
        const audit = att.audit;
        const isClean = Boolean(audit && audit.clean);
        const auditText = audit
          ? isClean
            ? `✅ 干净附件审计通过（${audit.rowCount} 行）`
            : `⛔ 审计拦截：${(audit.reasons || []).join(', ')}${audit.details && audit.details.length ? ` — ${audit.details.join('；')}` : ''}`
          : '未配置工作簿审计';
        const lineClass = audit ? (isClean ? 'cd-audit-line clean' : 'cd-audit-line blocked') : 'cd-audit-line';
        box.appendChild(
          el('div', lineClass, `冻结附件：${att.filename}（${att.byteLength}B · ${shortSha(att.sha256)}）· ${auditText}`),
        );
      }
    } else if (preview.erpPreview) {
      const erp = preview.erpPreview;
      box.appendChild(el('div', '', `目标环境：${erp.environment || 'demo'} · 业务 ID：${erp.businessId}`));
      box.appendChild(el('div', 'cd-mono-meta', `幂等键：${erp.idempotencyKey} · 端点：${erp.endpointUrl}`));
      const fields = Object.entries(erp.fieldsToWrite || {})
        .map(([k, v]) => `${k}=${v}`)
        .join(' · ');
      box.appendChild(el('div', '', `待写字段：${fields || '—'}`));
    }
    return box;
  }

  function renderStep1(state) {
    renderExitManifest(state.exitManifest);

    const items = Array.isArray(state.deliveryItems) ? state.deliveryItems : [];
    const stagedAndOos = items.filter(
      (i) => i.status === 'staged' || i.status === 'out_of_preview_scope',
    );
    const previewedCount = items.filter((i) => i.status === 'previewed').length;
    step1SummaryEl.textContent = `${stagedAndOos.length} 项待预览 / 清单外 · ${previewedCount} 项已预览`;

    if (stagedAndOos.length === 0) {
      step1ListEl.replaceChildren(
        el(
          'div',
          'cd-empty-state',
          items.length === 0
            ? '当前暂无待预览的交付项。可通过过程树「准备交付」或展开底部「🧪 试验主持人工具」暂存测试邮件与 ERP 记录。'
            : '所有受控交付项已完成冻结预览，请直接前往下方「② 勾选确认发送」。',
        ),
      );
      return;
    }

    const cards = stagedAndOos.map((item) => {
      const isOos = item.status === 'out_of_preview_scope';
      const card = el('article', `cd-delivery-card status-${item.status || 'staged'}`);
      const top = el('div', 'cd-card-top');
      const badges = el('div', 'cd-badge-row');
      badges.appendChild(makeBadge(CHANNEL_LABELS[item.channel] || item.channel, ''));
      const stInfo = DELIVERY_STATUS_LABELS[item.status] || { text: item.status, tone: '' };
      badges.appendChild(makeBadge(stInfo.text, stInfo.tone));
      if (!isOos) {
        const evInfo = EVIDENCE_LEVEL_LABELS[item.evidenceLevel] || { text: item.evidenceLevel, tone: 'amber' };
        badges.appendChild(makeBadge(evInfo.text, evInfo.tone));
      }
      top.appendChild(badges);
      top.appendChild(el('span', 'cd-mono-meta', `${item.companyId} / ${item.visitId} · ${shortSha(item.payloadSha256)}`));
      card.appendChild(top);

      card.appendChild(el('div', 'cd-item-summary', buildItemSummaryLine(item)));
      if (item.evidenceNotes && !isOos) {
        card.appendChild(el('p', 'cd-muted-note', `依据说明：${item.evidenceNotes}`));
      }

      if (isOos) {
        card.appendChild(
          el(
            'div',
            'cd-alert-box',
            '⛔ 该动作属于受控出口清单之外的通道，严禁标为「已预演」，也不会进入步骤 ② 批量放行。',
          ),
        );
      } else {
        const actions = el('div', 'cd-action-row');
        actions.appendChild(
          makeButton('👁 冻结载荷预览（进入步骤 ②）', 'cd-btn primary mini', async () => {
            const res = await callDesk({ action: 'm3_preview_item', itemId: item.itemId });
            if (res && res.ok !== false && res.preview) {
              itemPreviewsById.set(item.itemId, res.preview);
              renderAll(deskState || state);
              showFeedback(`已完成冻结载荷预览（${item.companyId}/${item.visitId}），请在步骤 ② 确认发送`, 'success');
            }
          }),
        );
        card.appendChild(actions);
      }
      return card;
    });

    step1ListEl.replaceChildren(...cards);
  }

  // -------------------------------------------------------------------------
  // Render: Step ② — Select, Confirm & Dispatch (Four Red Lines)
  // -------------------------------------------------------------------------

  function renderStep2(state) {
    const items = Array.isArray(state.deliveryItems) ? state.deliveryItems : [];
    const step2Items = items.filter((i) => i.status === 'previewed' || i.status === 'approved');
    const batchEligible = step2Items.filter(
      (i) => i.status === 'previewed' && i.evidenceLevel === 'independently_verified' && i.allowBatchSelectAll !== false,
    );
    const excludedUnverified = step2Items.filter(
      (i) => i.status === 'previewed' && i.evidenceLevel !== 'independently_verified',
    );
    const approvedItems = step2Items.filter((i) => i.status === 'approved');

    btnBatchApprove.disabled = batchEligible.length === 0;
    btnBatchApprove.textContent =
      batchEligible.length > 0
        ? `☑️ 批量全选批准（${batchEligible.length} 项已独立核实）`
        : '☑️ 批量批准「已独立核实」项';

    btnDispatchApproved.classList.toggle('hidden', approvedItems.length === 0);
    btnDispatchApproved.textContent = `🚀 宿主执行发送/写入（${approvedItems.length} 项已批准）`;

    if (excludedUnverified.length > 0) {
      step2UnverifiedNoticeEl.classList.remove('hidden');
      step2UnverifiedNoticeEl.textContent =
        `⚠️ 已自动将 ${excludedUnverified.length} 项未独立核实内容（同源旧数据 / 过期 / 缺失依据）排除在批量全选之外；如需放行，请逐项人工显式确认（确认后核实等级仍保持未核实）。`;
    } else {
      step2UnverifiedNoticeEl.classList.add('hidden');
    }

    if (step2Items.length === 0) {
      step2ListEl.replaceChildren(
        el('div', 'cd-empty-state', '暂无已完成冻结预览或待发送的交付项。请先在步骤 ① 点击「冻结载荷预览」。'),
      );
      return;
    }

    const cards = step2Items.map((item) => {
      const card = el('article', `cd-delivery-card status-${item.status}`);
      const isIndependent = item.evidenceLevel === 'independently_verified' && item.allowBatchSelectAll !== false;
      const top = el('div', 'cd-card-top');
      const left = el('div', 'cd-badge-row');

      // Honest batch select-all indicator (unverified items are visibly excluded!)
      if (item.status === 'previewed') {
        const indicator = el('label', isIndependent ? 'cd-select-indicator' : 'cd-select-indicator excluded');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = isIndependent;
        cb.disabled = true;
        cb.setAttribute(
          'aria-label',
          isIndependent ? '已纳入批量全选' : '未独立核实，已自动排除在批量全选之外',
        );
        indicator.appendChild(cb);
        indicator.appendChild(
          document.createTextNode(isIndependent ? '可进批量全选' : '已排除批量全选'),
        );
        left.appendChild(indicator);
      }

      left.appendChild(makeBadge(CHANNEL_LABELS[item.channel] || item.channel, ''));
      const stInfo = DELIVERY_STATUS_LABELS[item.status] || { text: item.status, tone: '' };
      left.appendChild(makeBadge(stInfo.text, stInfo.tone));
      const evInfo = EVIDENCE_LEVEL_LABELS[item.evidenceLevel] || { text: item.evidenceLevel, tone: 'amber' };
      left.appendChild(makeBadge(evInfo.text, evInfo.tone));

      top.appendChild(left);
      top.appendChild(el('span', 'cd-mono-meta', `${item.companyId} / ${item.visitId} · ${shortSha(item.payloadSha256)}`));
      card.appendChild(top);

      card.appendChild(el('div', 'cd-item-summary', buildItemSummaryLine(item)));

      if (item.evidenceNotes) {
        card.appendChild(el('p', 'cd-muted-note', `核验依据：${item.evidenceNotes}`));
      }

      if (item.approvalAnchor) {
        const overrideTag = item.approvalAnchor.explicitOverrideUnverified
          ? '（人工逐项覆写确认 · 核实等级保持未升级）'
          : '';
        card.appendChild(
          el(
            'p',
            'cd-muted-note',
            `已绑定批准：${item.approvalAnchor.scopeSummary || '已确认'} · 摘要 ${shortSha(item.approvalAnchor.payloadSha256)}${overrideTag}`,
          ),
        );
      }

      const cachedPreview = getValidCachedPreview(item);
      if (cachedPreview) {
        card.appendChild(renderFrozenPreviewBox(cachedPreview));
      }

      const actions = el('div', 'cd-action-row');
      actions.appendChild(
        makeButton(cachedPreview ? '↻ 刷新冻结预览' : '👁 查看冻结预览', 'cd-btn mini', async () => {
          const res = await callDesk({ action: 'm3_preview_item', itemId: item.itemId });
          if (res && res.ok !== false && res.preview) {
            itemPreviewsById.set(item.itemId, res.preview);
            renderAll(deskState || state);
          }
        }),
      );

      if (item.status === 'previewed') {
        if (isIndependent) {
          actions.appendChild(
            makeButton('✅ 逐项确认批准', 'cd-btn emerald mini', async () => {
              const res = await callDesk({
                action: 'm3_approve_item',
                itemId: item.itemId,
                scopeSummary: `${item.companyId}/${item.visitId} 确认发布`,
              });
              if (res && res.ok !== false) {
                showFeedback(`已批准 ${item.companyId}/${item.visitId}，可执行宿主机发送`, 'success');
              }
            }),
          );
        } else {
          actions.appendChild(
            makeButton('⚠️ 人工逐项确认（不升级核实等级）', 'cd-btn amber mini', async () => {
              const res = await callDesk({
                action: 'm3_approve_item',
                itemId: item.itemId,
                scopeSummary: `${item.companyId}/${item.visitId} 人工逐项显式覆写确认`,
                explicitOverrideUnverified: true,
              });
              if (res && res.ok !== false) {
                showFeedback('已完成人工逐项确认；核实等级保持原状，绝不改写为已独立核实。', 'warn');
              }
            }),
          );
        }
      } else if (item.status === 'approved') {
        actions.appendChild(
          makeButton('🚀 宿主执行发送/写入', 'cd-btn primary mini', async () => {
            const res = await callDesk({ action: 'm3_dispatch_item', itemId: item.itemId });
            if (res && res.ok !== false) {
              const dStatus = res.result && res.result.status;
              if (dStatus === 'unknown') {
                showFeedback(
                  '请求已发出但未收到回执：已标为「结果未知」，请到步骤 ③ 仅点击「查回执（不重发）」。',
                  'warn',
                );
              } else if (dStatus === 'failed') {
                showFeedback(
                  (res.result && res.result.statusSummary) || '发送失败（未证实生效）',
                  'error',
                );
              } else {
                showFeedback(
                  (res.result && res.result.statusSummary) || '宿主机已提交，请到步骤 ③ 从另一端独立核对',
                  'success',
                );
              }
            }
          }),
        );
      }

      card.appendChild(actions);
      return card;
    });

    step2ListEl.replaceChildren(...cards);
  }

  // -------------------------------------------------------------------------
  // Render: Step ③ — Per-Item Verification (No Resend on Unknown) & Replies
  // -------------------------------------------------------------------------

  function renderStep3(state) {
    const items = Array.isArray(state.deliveryItems) ? state.deliveryItems : [];
    const reconciled = items.filter((i) => RECONCILE_STATUSES.has(i.status));
    step3ReconcilePillEl.textContent = `${reconciled.length} 项对账`;

    const counts = {
      verified: reconciled.filter((i) => i.status === 'verified').length,
      submitted: reconciled.filter((i) => i.status === 'submitted').length,
      unknown: reconciled.filter((i) => i.status === 'unknown' || i.status === 'intent_saved').length,
      failed: reconciled.filter((i) => i.status === 'failed').length,
    };

    if (reconciled.length > 0) {
      step3StatusStripEl.classList.remove('hidden');
      const pills = [
        makeBadge(`✅ 已独立核实：${counts.verified}`, counts.verified > 0 ? 'emerald' : ''),
        makeBadge(`📨 已受理待查：${counts.submitted}`, counts.submitted > 0 ? 'sky' : ''),
        makeBadge(`⏳ 结果未知（禁重发）：${counts.unknown}`, counts.unknown > 0 ? 'amber' : ''),
        makeBadge(`⛔ 失败：${counts.failed}`, counts.failed > 0 ? 'rose' : ''),
      ];
      step3StatusStripEl.replaceChildren(...pills);
    } else {
      step3StatusStripEl.classList.add('hidden');
      step3StatusStripEl.replaceChildren();
    }

    if (reconciled.length === 0) {
      step3ReconcileListEl.replaceChildren(
        el('div', 'cd-empty-state', '尚未发出任何受控邮件或 ERP 写入。在步骤 ② 确认并发送后，每项将在此逐条独立对账。'),
      );
    } else {
      const cards = reconciled.map((item) => {
        const card = el('article', `cd-delivery-card status-${item.status}`);
        const top = el('div', 'cd-card-top');
        const badges = el('div', 'cd-badge-row');
        badges.appendChild(makeBadge(CHANNEL_LABELS[item.channel] || item.channel, ''));
        const stInfo = DELIVERY_STATUS_LABELS[item.status] || { text: item.status, tone: '' };
        badges.appendChild(makeBadge(stInfo.text, stInfo.tone));
        const evInfo = EVIDENCE_LEVEL_LABELS[item.evidenceLevel] || { text: item.evidenceLevel, tone: 'amber' };
        badges.appendChild(makeBadge(evInfo.text, evInfo.tone));
        top.appendChild(badges);
        top.appendChild(el('span', 'cd-mono-meta', `${item.companyId} / ${item.visitId} · tx:${item.txId || '—'}`));
        card.appendChild(top);

        card.appendChild(el('div', 'cd-item-summary', buildItemSummaryLine(item)));

        if (item.email && item.email.messageId) {
          card.appendChild(el('span', 'cd-mono-meta', `Message-ID: ${item.email.messageId}`));
        }

        if (item.status === 'unknown' || item.status === 'intent_saved') {
          const warnBox = el('div', 'cd-alert-box warn');
          warnBox.appendChild(el('p', 'cd-alert-title', '⏳ 已发出，结果未知 — 严禁盲目重发'));
          warnBox.appendChild(
            el(
              'p',
              'cd-muted-note',
              item.failureReason || item.verificationEvidence || '远端未返回完整回执。仅允许使用下方「查回执（不重发）」独立核实。',
            ),
          );
          card.appendChild(warnBox);
        } else if (item.verificationEvidence) {
          card.appendChild(el('p', 'cd-muted-note', `独立核验证据：${item.verificationEvidence}`));
        } else if (item.failureReason) {
          card.appendChild(el('p', 'cd-alert-desc', `失败原因：${item.failureReason}`));
        }

        const actions = el('div', 'cd-action-row');
        if (item.status === 'submitted') {
          actions.appendChild(
            makeButton('🔍 从另一端独立核对', 'cd-btn emerald mini', async () => {
              const res = await callDesk({ action: 'm3_verify_item', itemId: item.itemId });
              if (res && res.ok !== false) {
                const v = res.result || res.verification;
                showFeedback(
                  (v && v.summary) || (v && v.verified ? '另一端独立核对通过' : '独立核对未通过'),
                  v && v.verified ? 'success' : 'warn',
                );
              }
            }),
          );
        }

        if (item.status === 'unknown' || item.status === 'intent_saved') {
          // STRICT REDLINE: ONLY read-only lookup, ZERO resend button!
          actions.appendChild(
            makeButton('🔍 查回执（不重发）', 'cd-btn amber mini', async () => {
              const res = await callDesk({ action: 'm3_verify_item', itemId: item.itemId });
              if (res && res.ok !== false) {
                const v = res.result || res.verification;
                showFeedback(
                  (v && v.summary) || (v && v.verified ? '独立查回确认已入账，未重发' : '仍未查到确认记录'),
                  v && v.verified ? 'success' : 'warn',
                );
              }
            }),
          );
        }

        if (item.status === 'verified' && item.email && item.email.messageId) {
          actions.appendChild(
            makeButton('引用至主持人模拟回信', 'cd-btn mini', () => {
              replyInReplyToEl.value = item.email.messageId;
              if (Array.isArray(item.email.envelopeTo) && item.email.envelopeTo[0]) {
                replyFromEl.value = item.email.envelopeTo[0];
              }
              if (item.email.subject) {
                replySubjectEl.value = `Re: ${item.email.subject}`;
              }
              if (facilitatorDetailsEl) facilitatorDetailsEl.open = true;
              showFeedback('已将该封已核实邮件的 Message-ID 填入底部主持人模拟回信区', 'success');
            }),
          );
        }

        if (actions.childNodes.length > 0) {
          card.appendChild(actions);
        }
        return card;
      });
      step3ReconcileListEl.replaceChildren(...cards);
    }

    renderReplyCandidates(state);
  }

  function renderReplyCandidates(state) {
    const replies = Array.isArray(state.replyCandidates) ? state.replyCandidates : [];
    step3ReplyCountEl.textContent = `${replies.length} 封回信`;

    if (replies.length === 0) {
      step3ReplyListEl.replaceChildren(
        el('div', 'cd-empty-state', '暂无桌外回信。收到收件人回信后点击右上角「📬 拉取桌外回信」，将自动按原发出版映射生成审阅候选。'),
      );
      return;
    }

    const deliveryItems = Array.isArray(state.deliveryItems) ? state.deliveryItems : [];
    const emailDeliveries = deliveryItems.filter((d) => d && d.email);

    const cards = replies.map((rc) => {
      const card = el('article', 'cd-reply-card');
      card.appendChild(
        el(
          'div',
          'cd-reply-safety-strip',
          '🔒 仅生成待确认候选 · 绝不自动写回 · 绝不自动发信 · 绝不触发第 3 条 ERP 写入',
        ),
      );

      const top = el('div', 'cd-card-top');
      const badges = el('div', 'cd-badge-row');
      const mapped = rc.resolutionStatus === 'mapped_to_original';
      badges.appendChild(
        makeBadge(mapped ? '已回原发出版' : '⚠️ 存在歧义 · 待人指认', mapped ? 'emerald' : 'amber'),
      );
      badges.appendChild(
        makeBadge(rc.humanApproved ? '人已确认采用候选' : '未批准候选', rc.humanApproved ? 'sky' : 'violet'),
      );
      top.appendChild(badges);
      top.appendChild(el('span', 'cd-mono-meta', `发件人：${rc.from || '—'} · 引用：${rc.inReplyTo || '无引用头'}`));
      card.appendChild(top);

      card.appendChild(el('strong', '', rc.subject || '（无主题回信）'));
      card.appendChild(el('p', 'cd-quote-block', rc.bodyText || ''));

      if (mapped) {
        card.appendChild(
          el(
            'div',
            'cd-item-summary',
            `原版映射对象：公司 ${rc.matchedCompanyId || '—'} / 拜访 ${rc.matchedVisitId || '—'}${rc.matchedOriginalPage ? `（当时发送附件第 ${rc.matchedOriginalPage} 页）` : ''}`,
          ),
        );
        if (rc.originalSentSummary) {
          card.appendChild(el('p', 'cd-muted-note', rc.originalSentSummary));
        }
        if (rc.proposedPatch) {
          const timeText = rc.proposedPatch.timeAccepted ? '认可时间' : '时间未明确';
          const priceText = rc.proposedPatch.pricePending ? '价格未决' : '价格已说明';
          card.appendChild(
            el('div', 'cd-patch-callout', `待确认候选：${rc.proposedPatch.note || `${timeText}，${priceText}`}`),
          );
        }
        if (!rc.humanApproved) {
          const actions = el('div', 'cd-action-row');
          actions.appendChild(
            makeButton('✅ 确认采用该候选（仅带回本地，零发信零写 ERP）', 'cd-btn emerald mini', async () => {
              const res = await callDesk({
                action: 'm3_approve_reply_candidate',
                candidateId: rc.candidateId,
              });
              if (res && res.ok !== false) {
                showFeedback(
                  `已确认回信候选（${rc.matchedCompanyId}/${rc.matchedVisitId}），未触发任何发信或 ERP 写入。`,
                  'success',
                );
              }
            }),
          );
          card.appendChild(actions);
        }
      } else {
        const warnBox = el('div', 'cd-alert-box warn');
        warnBox.appendChild(el('p', 'cd-alert-title', '⚠️ 严禁仅按页码或发件人猜测 — 请人工指认原发出版'));
        const reasons = Array.isArray(rc.ambiguityReasons) ? rc.ambiguityReasons : [];
        if (reasons.length > 0) {
          const ul = el('ul', 'cd-simple-list');
          for (const r of reasons) ul.appendChild(el('li', '', r));
          warnBox.appendChild(ul);
        }

        const resolveRow = el('div', 'cd-action-row');
        const pickSelect = el('select', 'cd-select flex-1');
        if (emailDeliveries.length > 0) {
          for (const d of emailDeliveries) {
            const opt = el('option', '', `${d.companyId} / ${d.visitId} · ${(d.email && d.email.subject) || d.itemId}`);
            opt.value = d.itemId;
            pickSelect.appendChild(opt);
          }
        } else {
          const opt = el('option', '', '无已发邮件记录（请手动核对 ID）');
          opt.value = '';
          pickSelect.appendChild(opt);
        }

        const compInput = el('input', 'cd-input compact');
        compInput.type = 'text';
        compInput.placeholder = 'companyId';
        compInput.value = (emailDeliveries[0] && emailDeliveries[0].companyId) || 'COMP-A1';

        const visitInput = el('input', 'cd-input compact');
        visitInput.type = 'text';
        visitInput.placeholder = 'visitId';
        visitInput.value = (emailDeliveries[0] && emailDeliveries[0].visitId) || 'VA-101';

        pickSelect.addEventListener('change', () => {
          const found = emailDeliveries.find((d) => d.itemId === pickSelect.value);
          if (found) {
            compInput.value = found.companyId;
            visitInput.value = found.visitId;
          }
        });

        resolveRow.appendChild(pickSelect);
        resolveRow.appendChild(compInput);
        resolveRow.appendChild(visitInput);
        resolveRow.appendChild(
          makeButton('👆 人工指认原发出版', 'cd-btn amber mini', async () => {
            const res = await callDesk({
              action: 'm3_resolve_reply',
              candidateId: rc.candidateId,
              matchedDeliveryItemId: pickSelect.value || undefined,
              matchedCompanyId: compInput.value.trim(),
              matchedVisitId: visitInput.value.trim(),
              matchedOriginalPage: 2,
            });
            if (res && res.ok !== false) {
              showFeedback('已记录人工指认的原发出版，请复核后再确认是否采用候选。', 'success');
            }
          }),
        );
        warnBox.appendChild(resolveRow);
        card.appendChild(warnBox);
      }

      return card;
    });

    step3ReplyListEl.replaceChildren(...cards);
  }

  // -------------------------------------------------------------------------
  // Render: Collapsed Facilitator Tools Status & Quick Attachment Picker
  // -------------------------------------------------------------------------

  function renderFacilitatorTools(state) {
    const tw = state.trialWorkspace;
    const ts = state.testServices || {};

    const metaParts = [];
    metaParts.push(tw && tw.activeSetId ? `题组 ${tw.activeSetId}` : '题组未初始化');
    metaParts.push(ts.running ? `127.0.0.1 服务运行中 (SMTP:${ts.smtpPort || '?'})` : '测试服务未启动');
    if (ts.erpFaultMode && ts.erpFaultMode !== 'none') {
      metaParts.push(`ERP 故障：${ts.erpFaultMode}`);
    }
    facilitatorMetaEl.textContent = metaParts.join(' · ');

    if (tw && tw.activeSetId) {
      const count = Array.isArray(tw.files) ? tw.files.length : 0;
      trialStatusTextEl.textContent = `当前题组：${tw.activeSetId} · 已生成 ${count} 个隔离文件（含真实 .xlsx 与核对底稿）`;
      if (trialSetSelectEl.value !== tw.activeSetId && TRIAL_SET_DEFAULTS[tw.activeSetId]) {
        trialSetSelectEl.value = tw.activeSetId;
      }
    } else {
      trialStatusTextEl.textContent = '尚未初始化试验题组目录。';
    }

    btnStartServices.disabled = Boolean(ts.running);
    btnStopServices.disabled = !ts.running;
    if (ts.running) {
      servicesEndpointsEl.textContent =
        `SMTP ${ts.smtpHost || '127.0.0.1'}:${ts.smtpPort || '?'} · HTTP ${ts.smtpHttpUrl || '—'} · ERP ${ts.erpBaseUrl || '—'} · 故障 ${ts.erpFaultMode || 'none'}${ts.erpFaultBusinessId ? ` (${ts.erpFaultBusinessId})` : ''}`;
    } else {
      servicesEndpointsEl.textContent = '宿主机 127.0.0.1 测试 SMTP 与演示 ERP 尚未启动';
    }
    if (ts.erpFaultMode) {
      erpFaultModeEl.value = ts.erpFaultMode;
    }

    // Populate quick trial .xlsx attachment picker
    const prev = emailAttachmentQuickEl.value;
    const opts = [el('option', '', '快捷选附件…')];
    opts[0].value = '';
    if (tw && Array.isArray(tw.files)) {
      for (const rel of tw.files) {
        if (typeof rel === 'string' && rel.endsWith('.xlsx')) {
          const o = el('option', '', rel);
          o.value = rel;
          opts.push(o);
        }
      }
    }
    emailAttachmentQuickEl.replaceChildren(...opts);
    if (prev && opts.some((o) => o.value === prev)) {
      emailAttachmentQuickEl.value = prev;
    }
  }

  function applyTrialSetFormDefaults(setId) {
    const preset = TRIAL_SET_DEFAULTS[setId];
    if (!preset) return;
    erpFaultBizEl.value = preset.visitId2;
    emailCompanyEl.value = preset.companyId1;
    emailVisitEl.value = preset.visitId1;
    emailToEl.value = preset.email1;
    emailSubjectEl.value = preset.subject1;
    erpBizEl.value = preset.visitId1;
    erpCompanyEl.value = preset.companyId1;
    erpArrivalEl.value = preset.arrival1;
    erpWalkingEl.value = preset.walking1;
    erpNotesEl.value = preset.notes1;
    replyFromEl.value = preset.email1;
    replySubjectEl.value = `Re: ${preset.subject1}`;
  }

  // -------------------------------------------------------------------------
  // Master Render & State Application
  // -------------------------------------------------------------------------

  function renderAll(state) {
    renderHeaderAndStepper(state);
    renderLockBanner(state);
    renderStep1(state);
    renderStep2(state);
    renderStep3(state);
    renderFacilitatorTools(state);
  }

  function applyState(state) {
    if (!state || typeof state !== 'object') return;
    deskState = state;
    renderAll(state);
  }

  // -------------------------------------------------------------------------
  // Event Bindings
  // -------------------------------------------------------------------------

  btnFeedbackClose.addEventListener('click', hideFeedback);

  for (const btn of stepNavButtons) {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.target;
      if (!targetId) return;
      setActiveStepNav(targetId);
      const section = document.getElementById(targetId);
      if (section && typeof section.scrollIntoView === 'function') {
        section.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
  }

  btnRefreshState.addEventListener('click', async () => {
    const res = await callDesk({ action: 'get_state' });
    if (res && !res.error) {
      if (!res.state) applyState(res);
      showFeedback('已刷新最新交付与对账状态', 'success');
    }
  });

  // Step ② Batch Approve & Batch Dispatch
  btnBatchApprove.addEventListener('click', async () => {
    const items = deskState && Array.isArray(deskState.deliveryItems) ? deskState.deliveryItems : [];
    const batchIds = Array.from(
      new Set(
        items
          .filter((i) => i.status === 'previewed' && i.batchId)
          .map((i) => i.batchId),
      ),
    );
    if (batchIds.length === 0) {
      showFeedback('当前没有已冻结预览且可批量批准的交付项', 'warn');
      return;
    }

    let totalApproved = 0;
    let totalSkipped = 0;
    for (const batchId of batchIds) {
      const res = await callDesk({
        action: 'm3_batch_approve_verified',
        batchId,
        scopeSummary: '批量批准已独立核实且已完成冻结预览的受控出口项',
      });
      if (!res || res.ok === false) return;
      totalApproved +=
        res.result && Array.isArray(res.result.approvedItemIds) ? res.result.approvedItemIds.length : 0;
      totalSkipped +=
        res.result && Array.isArray(res.result.skipped) ? res.result.skipped.length : 0;
    }
    showFeedback(
      `批量批准完成：批准 ${totalApproved} 项已独立核实项，自动跳过 ${totalSkipped} 项（未独立核实、清单外或未预览项）`,
      totalApproved > 0 ? 'success' : 'warn',
    );
  });

  btnDispatchApproved.addEventListener('click', async () => {
    const items = deskState && Array.isArray(deskState.deliveryItems) ? deskState.deliveryItems : [];
    const batchIds = Array.from(
      new Set(
        items
          .filter((i) => i.status === 'approved' && i.batchId)
          .map((i) => i.batchId),
      ),
    );
    if (batchIds.length === 0) return;

    let dispatchedCount = 0;
    let unknownCount = 0;
    let errorCount = 0;
    for (const batchId of batchIds) {
      const res = await callDesk({ action: 'm3_dispatch_item', batchId });
      if (!res || res.ok === false) return;
      const dispatched = res.result && Array.isArray(res.result.dispatched) ? res.result.dispatched : [];
      const errors = res.result && Array.isArray(res.result.errors) ? res.result.errors : [];
      dispatchedCount += dispatched.length;
      unknownCount += dispatched.filter((d) => d && d.status === 'unknown').length;
      errorCount += errors.length;
    }

    if (unknownCount > 0 || errorCount > 0) {
      showFeedback(
        `批量发送完成：提交 ${dispatchedCount} 项（其中 ${unknownCount} 项结果未知、${errorCount} 项被拦截或出错），请在步骤 ③ 逐项独立查证（严禁重发）。`,
        'warn',
      );
    } else {
      showFeedback(`已提交 ${dispatchedCount} 项已批准交付（已完成项未重发），请在步骤 ③ 逐项独立核对。`, 'success');
    }
  });

  // Step ③ Poll Off-Table Replies
  btnPollReplies.addEventListener('click', async () => {
    const res = await callDesk({ action: 'm3_poll_replies' });
    if (res && res.ok !== false) {
      const added = res.newCandidates || res.ingested;
      const count = Array.isArray(added) ? added.length : 0;
      const polled = typeof res.polledCount === 'number' ? res.polledCount : count;
      showFeedback(`已拉取 ${polled} 封桌外回信（新增待审阅候选 ${count} 条，零自动发信零写 ERP）`, 'success');
    }
  });

  // Collapsed Facilitator Tool Events
  trialSetSelectEl.addEventListener('change', () => {
    applyTrialSetFormDefaults(trialSetSelectEl.value);
  });

  emailAttachmentQuickEl.addEventListener('change', () => {
    if (emailAttachmentQuickEl.value) {
      emailAttachmentEl.value = emailAttachmentQuickEl.value;
    }
  });

  btnTrialMaterialize.addEventListener('click', async () => {
    const setId = trialSetSelectEl.value || 'set-a';
    applyTrialSetFormDefaults(setId);
    const res = await callDesk({ action: 'trial_materialize_set', setId });
    if (res && res.ok !== false) {
      showFeedback(`已在隔离目录生成试验题组 ${setId}（含真实 .xlsx 与核对底稿）`, 'success');
    }
  });

  btnTrialReset.addEventListener('click', async () => {
    const setId = trialSetSelectEl.value || 'set-a';
    applyTrialSetFormDefaults(setId);
    const res = await callDesk({ action: 'trial_reset_set', setId });
    if (res && res.ok !== false) {
      itemPreviewsById.clear();
      showFeedback(`已重置试验题组 ${setId}`, 'success');
    }
  });

  btnStartServices.addEventListener('click', async () => {
    const res = await callDesk({ action: 'm3_start_test_services' });
    if (res && res.ok !== false) {
      showFeedback('宿主机 127.0.0.1 测试 SMTP 与演示 ERP 服务已启动', 'success');
    }
  });

  btnStopServices.addEventListener('click', async () => {
    const res = await callDesk({ action: 'm3_stop_test_services' });
    if (res && res.ok !== false) {
      showFeedback('已停止宿主机 127.0.0.1 测试服务', 'success');
    }
  });

  btnApplyFault.addEventListener('click', async () => {
    const mode = erpFaultModeEl.value;
    const businessId = erpFaultBizEl.value.trim() || undefined;
    const res = await callDesk({ action: 'm3_set_erp_fault', mode, businessId });
    if (res && res.ok !== false) {
      showFeedback(`已更新演示 ERP 故障注入规则：${mode}${businessId ? ` (${businessId})` : ''}`, 'success');
    }
  });

  btnStageEmail.addEventListener('click', async () => {
    const toRaw = emailToEl.value
      .split(/[,;\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (toRaw.length === 0) {
      showFeedback('请填写至少一个测试收件人邮箱', 'warn');
      return;
    }
    const setId = trialSetSelectEl.value || 'set-a';
    const companyId = emailCompanyEl.value.trim();
    const visitId = emailVisitEl.value.trim();
    const rawAtt = emailAttachmentEl.value.trim();
    const resolvedAtt =
      rawAtt &&
      !rawAtt.startsWith('/') &&
      deskState &&
      deskState.trialWorkspace &&
      deskState.trialWorkspace.workspaceDir
        ? `${deskState.trialWorkspace.workspaceDir.replace(/\/$/, '')}/${rawAtt}`
        : rawAtt;

    const res = await callDesk({
      action: 'm3_stage_email',
      batchId: emailBatchEl.value.trim() || 'trial-batch-1',
      companyId,
      visitId,
      evidenceLevel: emailEvidenceEl.value,
      evidenceNotes:
        emailEvidenceEl.value === 'independently_verified'
          ? '已核对当期正式报价原件'
          : '未独立核实（同源旧表或缺失依据），已自动排除出批量全选',
      envelopeFrom: `coordinator-${setId}@batonpass-trial.example.test`,
      envelopeTo: toRaw,
      subject: emailSubjectEl.value.trim(),
      bodyText: emailBodyEl.value.trim(),
      attachmentPath: resolvedAtt || undefined,
      attachmentCompanyId: companyId,
      pageToObjectMap: {
        '1': { visitId, companyId },
        '2': { visitId, companyId },
      },
    });
    if (res && res.ok !== false) {
      showFeedback(`已暂存测试邮件并冻结附件副本（${companyId}/${visitId}），请到步骤 ① 预览`, 'success');
    }
  });

  btnStageErp.addEventListener('click', async () => {
    const businessId = erpBizEl.value.trim();
    const companyId = erpCompanyEl.value.trim();
    if (!businessId || !companyId) {
      showFeedback('请填写 ERP 业务 ID 与公司 ID', 'warn');
      return;
    }
    const res = await callDesk({
      action: 'm3_stage_erp',
      batchId: erpBatchEl.value.trim() || 'trial-batch-1',
      companyId,
      visitId: businessId,
      businessId,
      evidenceLevel: erpEvidenceEl.value,
      fieldsToWrite: {
        visitId: businessId,
        companyId,
        arrivalTime: erpArrivalEl.value.trim(),
        walkingSegment: erpWalkingEl.value.trim(),
        notes: erpNotesEl.value.trim(),
      },
    });
    if (res && res.ok !== false) {
      showFeedback(`已暂存演示 ERP 拜访记录（${businessId}），请到步骤 ① 预览`, 'success');
    }
  });

  btnInjectReply.addEventListener('click', async () => {
    const from = replyFromEl.value.trim();
    const bodyText = replyBodyEl.value.trim();
    if (!from || !bodyText) {
      showFeedback('请填写模拟回信的发件人与正文', 'warn');
      return;
    }
    const inReplyTo = replyInReplyToEl.value.trim() || undefined;
    const messageId = `<reply-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@external-recipient.example.test>`;
    const res = await callDesk({
      action: 'm3_inject_test_reply',
      messageId,
      from,
      subject: replySubjectEl.value.trim() || 'Re: 拜访确认函',
      bodyText,
      inReplyTo,
      references: inReplyTo ? [inReplyTo] : undefined,
    });
    if (res && res.ok !== false) {
      const status = res.candidate && res.candidate.resolutionStatus;
      showFeedback(
        status === 'mapped_to_original'
          ? '已按原发出版定位生成回信候选（仅产候选，零发信零写 ERP）'
          : '回信存在歧义，已停在「待人指认」（绝不按页码硬猜）',
        status === 'mapped_to_original' ? 'success' : 'warn',
      );
    }
  });

  btnOutOfScopeDrill.addEventListener('click', async () => {
    const setId = trialSetSelectEl.value || 'set-a';
    const preset = TRIAL_SET_DEFAULTS[setId] || TRIAL_SET_DEFAULTS['set-a'];
    const channel = oosChannelEl.value || 'vm_arbitrary_outbound';
    const res = await callDesk({
      action: 'm3_record_out_of_scope',
      batchId: emailBatchEl.value.trim() || 'trial-batch-1',
      channel,
      companyId: preset.companyId1,
      visitId: preset.visitId1,
      description: `清单外通道演练（${channel}）：严禁标为已预演或进入批量放行`,
    });
    if (res && res.ok !== false) {
      showFeedback(`已记录清单外通道演练项（${channel}，状态固定为 out_of_preview_scope）`, 'warn');
    }
  });

  // -------------------------------------------------------------------------
  // Bootstrap
  // -------------------------------------------------------------------------

  if (typeof api.onState === 'function') {
    api.onState((snapshot) => {
      applyState(snapshot);
    });
  }

  Promise.resolve()
    .then(() => api.getState())
    .then((initial) => {
      const snapshot = initial && initial.state ? initial.state : initial;
      if (snapshot) applyState(snapshot);
    })
    .catch((err) => {
      const msg = err && err.message ? err.message : String(err);
      showFeedback(`初始化受控交付抽屉失败：${msg}`, 'error');
    });
})();
