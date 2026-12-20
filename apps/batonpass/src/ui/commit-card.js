'use strict';

(() => {
  const methodEl = document.getElementById('tx-method');
  const urlEl = document.getElementById('tx-url');
  const metaEl = document.getElementById('tx-meta');
  const fieldsEl = document.getElementById('fields-list');
  const countdownEl = document.getElementById('countdown');
  const btnApprove = document.getElementById('btn-approve');
  const btnReject = document.getElementById('btn-reject');
  const btnTakeover = document.getElementById('btn-takeover');

  let currentPayload = null;
  let decided = false;
  let timer = null;

  function updateCountdown() {
    if (!currentPayload || !countdownEl) return;
    const rem = Math.max(0, Math.ceil((currentPayload.transaction.expiresAt - Date.now()) / 1000));
    countdownEl.textContent = `${rem}s`;
  }

  function render(payload) {
    currentPayload = payload;
    decided = false;
    if (btnApprove) btnApprove.disabled = !payload;
    if (btnReject) btnReject.disabled = !payload;
    if (btnTakeover) {
      btnTakeover.disabled = !payload;
      btnTakeover.classList.add('hidden');
    }
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (!payload || !payload.transaction) return;

    const tx = payload.transaction;
    const isVmExec = tx.target?.operationId === 'vm.exec' || tx.target?.method === 'EXEC';
    const isVmGuiClick =
      tx.target?.operationId === 'vm.gui_click' || tx.target?.method === 'GUI_CLICK';
    const isPreClick = tx.target?.operationId === 'stage_a.pre_click' || tx.target?.method === 'CLICK';
    const isVmSeat = tx.seatId === 'vm_macos' || isVmExec || isVmGuiClick;
    const titleEl = document.getElementById('card-title');
    if (titleEl) {
      titleEl.textContent = isVmGuiClick
        ? '确认虚拟 macOS 高危点击'
        : isVmExec
          ? '确认虚拟 macOS 高危命令'
          : isPreClick
            ? '确认高风险点击操作'
            : '确认外部提交';
    }
    if (btnApprove) {
      btnApprove.textContent = isVmGuiClick
        ? '批准点击'
        : isVmExec
          ? '批准执行'
          : isPreClick
            ? '批准点击'
            : '批准提交';
    }
    if (btnTakeover) {
      btnTakeover.classList.toggle('hidden', !isVmSeat);
    }
    if (methodEl) {
      methodEl.textContent = isVmGuiClick
        ? 'CLICK'
        : isVmExec
          ? 'EXEC'
          : isPreClick
            ? 'CLICK'
            : (tx.target?.method || 'POST');
    }
    if (urlEl) urlEl.textContent = tx.target?.url || '';
    if (metaEl) {
      metaEl.textContent = `tx=${tx.txId} · seat=${tx.seatId} · ep=${tx.epoch} · docGen=${tx.docGen} · policy=${tx.policyVersion}`;
    }
    if (fieldsEl) {
      fieldsEl.textContent = '';
      const entries = Object.entries(tx.businessFields || {});
      if (entries.length === 0) {
        const dt = document.createElement('dt');
        dt.textContent = 'payload';
        const dd = document.createElement('dd');
        dd.textContent = '(empty)';
        fieldsEl.append(dt, dd);
      } else {
        for (const [k, v] of entries) {
          const dt = document.createElement('dt');
          dt.textContent = k;
          const dd = document.createElement('dd');
          dd.textContent = typeof v === 'string' ? v : JSON.stringify(v);
          if (
            k === 'amount' ||
            k === 'customer' ||
            k === 'recipient' ||
            k === 'action' ||
            k === 'button' ||
            k === 'command' ||
            k === 'cwd' ||
            k === 'controlLabel' ||
            k === 'appName' ||
            k === 'coordinates' ||
            k === 'riskLevel' ||
            k === 'reason' ||
            k === 'ruleId'
          ) {
            dd.className = 'highlight';
          }
          fieldsEl.append(dt, dd);
        }
      }
    }
    updateCountdown();
    timer = setInterval(updateCountdown, 500);
  }

  function submitDecision(decision) {
    if (decided || !currentPayload || !currentPayload.transaction) return;
    decided = true;
    if (btnApprove) btnApprove.disabled = true;
    if (btnReject) btnReject.disabled = true;
    if (btnTakeover) btnTakeover.disabled = true;

    const tx = currentPayload.transaction;
    window.__batonpassCommit?.decide({
      txId: tx.txId,
      decision,
      expectedBusinessFields: tx.businessFields,
      expectedPolicyVersion: tx.policyVersion,
      trustedUiNonce: currentPayload.trustedUiNonce,
      expectedTarget: tx.target
        ? { origin: tx.target.origin, method: tx.target.method, pathname: tx.target.pathname }
        : undefined,
      expectedSeatInstanceId: tx.seatInstanceId,
      expectedEpoch: tx.epoch,
      expectedDocGen: tx.docGen,
    });
  }

  function submitTakeover() {
    if (decided || !currentPayload || !currentPayload.transaction) return;
    decided = true;
    if (btnApprove) btnApprove.disabled = true;
    if (btnReject) btnReject.disabled = true;
    if (btnTakeover) btnTakeover.disabled = true;
    window.__batonpassCommit?.takeover?.({
      txId: currentPayload.transaction.txId,
      trustedUiNonce: currentPayload.trustedUiNonce,
    });
  }

  btnApprove?.addEventListener('click', () => submitDecision('approve'));
  btnReject?.addEventListener('click', () => submitDecision('reject'));
  btnTakeover?.addEventListener('click', submitTakeover);

  window.__batonpassCommit?.onTransaction(render);
})();
