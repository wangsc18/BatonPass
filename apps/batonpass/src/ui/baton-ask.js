'use strict';

(() => {
  const cardEl = document.getElementById('ask-card');
  const kindPillEl = document.getElementById('ask-kind-pill');
  const agentPillEl = document.getElementById('ask-agent-pill');
  const queuePillEl = document.getElementById('ask-queue-pill');
  const countdownEl = document.getElementById('ask-countdown');
  const btnClose = document.getElementById('btn-ask-close');
  const driftBannerEl = document.getElementById('ask-drift-banner');
  const questionEl = document.getElementById('ask-question');
  const detailEl = document.getElementById('ask-detail');
  const previewsEl = document.getElementById('ask-previews');
  const optionsEl = document.getElementById('ask-options');
  const customFormEl = document.getElementById('ask-custom-form');
  const customInputEl = document.getElementById('ask-custom-input');
  const btnSend = document.getElementById('btn-ask-send');
  const btnTakeover = document.getElementById('btn-ask-takeover');
  const btnDecline = document.getElementById('btn-ask-decline');

  const ALLOWED_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
  const SAFE_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
  const MAX_PREVIEW_B64 = 350000;

  let currentAsk = null;
  let submittedAskId = null;
  let countdownTimer = null;

  function clearCountdown() {
    if (countdownTimer !== null) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
  }

  function updateCountdown() {
    if (!countdownEl || !currentAsk || typeof currentAsk.expiresAt !== 'number') {
      if (countdownEl) countdownEl.textContent = '--s';
      return;
    }
    const remainingSec = Math.max(0, Math.ceil((currentAsk.expiresAt - Date.now()) / 1000));
    countdownEl.textContent = `${remainingSec}s`;
  }

  function formatAgentBadge(agent) {
    if (!agent || typeof agent !== 'object') return '';
    const primary = typeof agent.label === 'string' && agent.label.trim()
      ? agent.label.trim()
      : typeof agent.harness === 'string' && agent.harness.trim()
        ? agent.harness.trim()
        : '';
    const model = typeof agent.model === 'string' && agent.model.trim() ? agent.model.trim() : '';
    if (!primary && !model) return '';
    if (primary && model && !primary.toLowerCase().includes(model.toLowerCase())) {
      return `🤖 ${primary} · ${model}`;
    }
    return `🤖 ${primary || model}`;
  }

  function setButtonsDisabled(disabled) {
    if (btnClose) btnClose.disabled = disabled;
    if (btnSend) btnSend.disabled = disabled;
    if (btnTakeover) btnTakeover.disabled = disabled;
    if (btnDecline) btnDecline.disabled = disabled;
    if (customInputEl) customInputEl.disabled = disabled;
    if (optionsEl && Array.isArray(optionsEl.childNodes)) {
      for (const ch of optionsEl.childNodes) {
        if (ch && typeof ch === 'object' && 'disabled' in ch) {
          ch.disabled = disabled;
        }
      }
    }
  }

  function submitDecision(status, extra) {
    if (!currentAsk || !currentAsk.askId || !currentAsk.trustedUiNonce) return;
    if (submittedAskId === currentAsk.askId) return;
    submittedAskId = currentAsk.askId;
    setButtonsDisabled(true);
    const payload = {
      askId: currentAsk.askId,
      trustedUiNonce: currentAsk.trustedUiNonce,
      status,
    };
    if (extra && typeof extra.selectedOptionId === 'string' && extra.selectedOptionId) {
      payload.selectedOptionId = extra.selectedOptionId;
    }
    if (extra && typeof extra.customText === 'string' && extra.customText.trim()) {
      payload.customText = extra.customText.trim();
    }
    window.__batonpassAsk?.decide(payload);
  }

  function render(payload) {
    clearCountdown();
    const ask = payload && typeof payload === 'object' ? payload.ask : null;
    const queuedCount =
      payload && typeof payload === 'object' && typeof payload.queuedCount === 'number' && payload.queuedCount > 0
        ? Math.floor(payload.queuedCount)
        : 0;

    if (!ask || typeof ask !== 'object') {
      currentAsk = null;
      submittedAskId = null;
      if (driftBannerEl) {
        driftBannerEl.textContent = '';
        driftBannerEl.classList.add('hidden');
      }
      if (previewsEl) previewsEl.textContent = '';
      if (optionsEl) optionsEl.textContent = '';
      if (customInputEl) customInputEl.value = '';
      return;
    }

    const isSameAsk = currentAsk && currentAsk.askId === ask.askId;
    currentAsk = ask;
    if (!isSameAsk) {
      submittedAskId = null;
      if (customInputEl) customInputEl.value = '';
    }

    const isNeedHuman = ask.kind === 'need_human';
    if (cardEl && cardEl.dataset) {
      cardEl.dataset.kind = isNeedHuman ? 'need_human' : 'choice';
    }
    if (kindPillEl) {
      kindPillEl.textContent = isNeedHuman ? '🙋 请求人类协助' : '💬 Agent 询问';
    }
    if (agentPillEl) {
      const badge = formatAgentBadge(ask.agent);
      agentPillEl.textContent = badge;
      agentPillEl.classList.toggle('hidden', !badge);
    }
    if (queuePillEl) {
      queuePillEl.textContent = queuedCount > 0 ? `+${queuedCount} 排队` : '';
      queuePillEl.classList.toggle('hidden', queuedCount <= 0);
    }
    if (driftBannerEl) {
      const drift =
        payload && typeof payload === 'object' && payload.contextDrift && typeof payload.contextDrift === 'object'
          ? payload.contextDrift
          : null;
      const originLabel =
        drift && typeof drift.originBranchLabel === 'string' && drift.originBranchLabel.trim()
          ? drift.originBranchLabel.trim()
          : drift && typeof drift.originBranchId === 'string'
            ? drift.originBranchId
            : '';
      driftBannerEl.classList.toggle('hidden', !originLabel);
      driftBannerEl.textContent = originLabel
        ? `⚠️ 分支已切换（原分支：${originLabel}）：回答仅记录为原分支决策，不会自动覆盖当前分支`
        : '';
    }
    if (questionEl) {
      questionEl.textContent = typeof ask.question === 'string' ? ask.question : '';
    }
    if (detailEl) {
      const hasDetail = typeof ask.detail === 'string' && ask.detail.trim().length > 0;
      detailEl.textContent = hasDetail ? ask.detail : '';
      detailEl.classList.toggle('hidden', !hasDetail);
    }

    // Sanitized raster-only image previews (strictly DOM-only nodes, zero SVG)
    if (previewsEl) {
      previewsEl.textContent = '';
      const validPreviews = [];
      if (Array.isArray(ask.previews)) {
        for (const prev of ask.previews.slice(0, 4)) {
          if (
            prev &&
            typeof prev === 'object' &&
            typeof prev.mimeType === 'string' &&
            ALLOWED_MIMES.has(prev.mimeType) &&
            typeof prev.base64 === 'string' &&
            prev.base64.length > 0 &&
            prev.base64.length <= MAX_PREVIEW_B64 &&
            SAFE_BASE64_RE.test(prev.base64)
          ) {
            validPreviews.push(prev);
          }
        }
      }
      previewsEl.classList.toggle('hidden', validPreviews.length === 0);
      for (const prev of validPreviews) {
        const box = document.createElement('div');
        box.className = 'ask-preview-item';
        const img = document.createElement('img');
        img.className = 'ask-preview-img';
        img.alt = typeof prev.label === 'string' && prev.label ? prev.label : '预览图';
        img.src = `data:${prev.mimeType};base64,${prev.base64}`;
        box.appendChild(img);
        if (typeof prev.label === 'string' && prev.label.trim()) {
          const cap = document.createElement('span');
          cap.className = 'ask-preview-caption';
          cap.textContent = prev.label.trim();
          box.appendChild(cap);
        }
        previewsEl.appendChild(box);
      }
    }

    // Choice option buttons (only for choice kind)
    if (optionsEl) {
      optionsEl.textContent = '';
      const opts = !isNeedHuman && Array.isArray(ask.options) ? ask.options : [];
      optionsEl.classList.toggle('hidden', opts.length === 0);
      for (const opt of opts) {
        if (!opt || typeof opt !== 'object' || !opt.id || !opt.label) continue;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ask-option-btn';
        btn.dataset.optionId = String(opt.id);
        const lbl = document.createElement('span');
        lbl.className = 'ask-option-label';
        lbl.textContent = String(opt.label);
        btn.appendChild(lbl);
        if (typeof opt.description === 'string' && opt.description.trim()) {
          const desc = document.createElement('span');
          desc.className = 'ask-option-desc';
          desc.textContent = opt.description.trim();
          btn.appendChild(desc);
        }
        btn.addEventListener('click', () => {
          submitDecision('answered', { selectedOptionId: String(opt.id) });
        });
        optionsEl.appendChild(btn);
      }
    }

    // Custom free-text reply row (only for choice kind when allowCustomText === true)
    const showCustom = !isNeedHuman && ask.allowCustomText !== false;
    if (customFormEl) {
      customFormEl.classList.toggle('hidden', !showCustom);
    }

    if (btnTakeover) {
      btnTakeover.textContent = isNeedHuman ? '✋ 立即接管' : '✋ 接管处理';
    }
    if (btnDecline) {
      btnDecline.textContent = isNeedHuman ? '暂不接管' : '忽略';
    }

    setButtonsDisabled(submittedAskId === ask.askId);
    updateCountdown();
    countdownTimer = setInterval(updateCountdown, 1000);
  }

  customFormEl?.addEventListener('submit', (ev) => {
    if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    const text = (customInputEl?.value || '').trim();
    if (!text) return;
    submitDecision('answered', { customText: text });
  });

  btnTakeover?.addEventListener('click', () => {
    submitDecision('takeover');
  });

  btnDecline?.addEventListener('click', () => {
    submitDecision('declined');
  });

  btnClose?.addEventListener('click', () => {
    submitDecision('declined');
  });

  window.__batonpassAsk?.onState((payload) => {
    render(payload);
  });
  window.__batonpassAsk?.ready();
})();
