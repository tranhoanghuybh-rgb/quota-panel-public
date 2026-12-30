import { ACTION_I18N_KEYS, classifyApiError, formatFriendlyError } from '../providers/errors.mjs';
import { balanceAmount, formatCompact, formatCurrencyCompact, formatDailyCostUi, formatNumber, node } from './formatters.mjs';
import { createButton, renderFirstRunCard, renderReadyBanner, runWithBusyLock } from './onboarding.mjs';
import {
  buildEnergyBar, computeRemainingPct, hasAntigravityResetTimes, hasRichDetailBar,
  renderAccountDetails, renderAntigravityResetDetails, resolveEnergyBar, tr,
} from './quota-details.mjs';

const detectIsEn = (t, locale) => (typeof locale === 'string' && locale.trim()
  ? /^en(?:$|[-_])/i.test(locale.trim())
  : t('common.cancel') !== 'Hủy');
const quotaTone = pct => (pct > 50 ? 'high' : pct >= 20 ? 'medium' : 'low');
const resolveCooldownSeconds = acc => (Number.isFinite(acc.cooldownSeconds) && acc.cooldownSeconds > 0
  ? acc.cooldownSeconds
  : (Number.isFinite(acc.retryAfterMs) && acc.retryAfterMs > 0 ? Math.ceil(acc.retryAfterMs / 1000) : 0));

function formatDuration(seconds, isEn) {
  const minsTotal = Math.floor((Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : 0) / 60);
  const days = Math.floor(minsTotal / 1440);
  const hours = Math.floor(minsTotal / 60) % 24;
  const mins = minsTotal % 60;
  const [d, h, m] = isEn ? ['d', 'h', 'm'] : [' ngày', ' giờ', ' phút'];
  if (days) return hours ? `${days}${d} ${hours}${h}` : `${days}${d}`;
  if (hours) return mins ? `${hours}${h} ${mins}${m}` : `${hours}${h}`;
  return mins ? `${mins}${m}` : `<1${m}`;
}

function renderSkeleton(container, t, doc) {
  const wrap = node('section', '', 'qp-skeleton-group', doc);
  wrap.setAttribute('role', 'status');
  wrap.setAttribute('aria-busy', 'true');
  wrap.setAttribute('aria-label', t('quota.loading'));
  for (let i = 0; i < 3; i += 1) {
    const card = node('div', '', 'qp-card qp-skeleton-card', doc);
    card.append(node('span', '', 'qp-skeleton-line qp-skeleton-wide', doc), node('span', '', 'qp-skeleton-line qp-skeleton-short', doc));
    wrap.append(card);
  }
  wrap.append(node('p', t('quota.loading'), 'qp-muted qp-skeleton-label', doc));
  container.append(wrap);
}

function appendAgPool(card, pool, t, isEn, doc) {
  const loc = isEn ? 'en' : 'vi';
  const group = node('div', '', 'qp-ag-pool', doc);
  if (pool.label) group.append(node('span', pool.label, 'qp-ag-label', doc));
  for (const win of pool.windows) {
    if (!Number.isFinite(win?.remaining)) continue;
    const winName = win.window === 'weekly' ? tr(t, 'quota.windowWeekly', null, isEn ? 'Weekly' : 'Tuần') : tr(t, 'quota.window5h', null, isEn ? '5h' : '5 giờ');
    const row = node('div', '', 'qp-ag-window', doc);
    row.append(node('span', winName, 'qp-muted', doc), node('strong', t('quota.remaining', { pct: formatNumber(win.remaining, loc) }), 'qp-metric', doc));
    const bar = node('progress', '', 'qp-progress', doc);
    bar.max = 100;
    bar.value = Math.max(0, Math.min(100, win.remaining));
    bar.dataset.level = quotaTone(win.remaining);
    bar.setAttribute('aria-label', `${pool.label || 'Antigravity'} ${winName}`);
    group.append(row, bar);
  }
  card.append(group);
}

function buildAgHeader(validPools, t, isEn, hasResets, expanded, doc) {
  const loc = isEn ? 'en' : 'vi';
  const allPct = validPools.flatMap(p => p.windows).map(w => w?.remaining).filter(Number.isFinite);
  const head = node('div', '', 'qp-card-tier1', doc);
  let chev = null;
  if (hasResets) {
    chev = node('span', expanded ? '▾' : '▸', 'qp-chevron', doc);
    chev.setAttribute('aria-hidden', 'true');
    head.append(chev);
  }
  const title = node('h2', t('quota.antigravityTitle'), 'qp-card-title', doc);
  title.id = 'qp-ag-title';
  head.append(title);
  if (allPct.length > 0) {
    const pct = Math.min(...allPct);
    const badge = node('span', t('quota.remaining', { pct: formatNumber(pct, loc) }), 'qp-pill', doc);
    badge.dataset.tone = quotaTone(pct);
    head.append(badge);
  }
  if (!hasResets) return { headerNode: head, toggleBtn: null, chev: null };
  const btn = node('button', '', 'qp-card-toggle qp-ag-toggle', doc);
  btn.type = 'button';
  btn.setAttribute('aria-expanded', String(expanded));
  btn.title = tr(t, expanded ? 'quota.hideDetails' : 'quota.showDetails', null, expanded ? (isEn ? 'Hide details' : 'Thu gọn') : (isEn ? 'Show details' : 'Xem chi tiết'));
  btn.append(head);
  return { headerNode: btn, toggleBtn: btn, chev };
}

function renderAntigravityCard(pools, t, isEn, { expandedIds, onToggleExpand, doc }) {
  const loc = isEn ? 'en' : 'vi';
  const card = node('section', '', 'qp-card qp-ag-card', doc);
  card.dataset.card = 'antigravity';
  card.setAttribute('aria-labelledby', 'qp-ag-title');
  const validPools = Array.isArray(pools) ? pools.filter(p => Array.isArray(p?.windows)) : [];
  const hasResets = validPools.length > 0 && hasAntigravityResetTimes(validPools);
  let expanded = hasResets && Boolean(expandedIds?.has?.('antigravity'));
  const { headerNode, toggleBtn, chev } = buildAgHeader(validPools, t, isEn, hasResets, expanded, doc);
  card.append(headerNode);
  if (validPools.length === 0) {
    card.append(node('p', tr(t, 'quota.antigravityUnavailable', null, isEn ? 'Antigravity quota is currently unavailable.' : 'Chưa đọc được hạn mức Antigravity.'), 'qp-muted qp-ag-empty', doc));
    return card;
  }
  for (const pool of validPools) appendAgPool(card, pool, t, isEn, doc);
  let detailsEl = expanded ? renderAntigravityResetDetails(validPools, { t, locale: loc, doc }) : null;
  if (detailsEl) card.append(detailsEl);
  toggleBtn?.addEventListener('click', () => {
    if (typeof onToggleExpand === 'function') return void onToggleExpand('antigravity');
    expanded = !expanded;
    toggleBtn.setAttribute('aria-expanded', String(expanded));
    if (chev) chev.textContent = expanded ? '▾' : '▸';
    toggleBtn.title = tr(t, expanded ? 'quota.hideDetails' : 'quota.showDetails', null, expanded ? (isEn ? 'Hide details' : 'Thu gọn') : (isEn ? 'Show details' : 'Xem chi tiết'));
    detailsEl?.remove();
    detailsEl = expanded ? renderAntigravityResetDetails(validPools, { t, locale: loc, doc }) : null;
    if (detailsEl) card.append(detailsEl);
  });
  return card;
}

const sumTokens = b => (b && typeof b === 'object'
  ? (Number(b.inputTokens) || 0) + (Number(b.outputTokens) || 0) + (Number(b.cacheReadTokens) || 0) + (Number(b.cacheWriteTokens) || 0)
  : 0);

function parseBalanceRaw(raw, currency) {
  if (raw == null) return null;
  const text = String(raw).trim();
  if (!text) return null;
  const num = Number(text);
  if (Number.isFinite(num)) return { num, raw: text, currency };
  return typeof raw === 'string' ? { num: null, raw: text, currency } : null;
}

function resolveBalanceEntry(acc) {
  const bal = acc?.balance;
  if (!bal || typeof bal !== 'object') return null;
  const cur = c => (typeof c === 'string' ? c.trim() : '');
  const first = Array.isArray(bal.balances) ? bal.balances[0] : null;
  return parseBalanceRaw(first?.total, cur(first?.currency) || cur(bal.currency) || 'USD')
    || parseBalanceRaw(bal.total, cur(bal.currency) || 'USD')
    || parseBalanceRaw(bal.remaining, cur(bal.currency) || 'USD');
}

function formatBalanceBadge(entry, loc) {
  if (entry.num === null) return `${balanceAmount(entry.raw, loc)} ${entry.currency}`;
  if (entry.currency.toUpperCase() === 'USD') return formatCurrencyCompact(entry.num, loc);
  if (entry.num > 0 && entry.num < 0.01) return `<${balanceAmount('0.01', loc)} ${entry.currency}`;
  return `${balanceAmount(entry.num.toFixed(2), loc)} ${entry.currency}`;
}

function resolveCompactBadge(acc, statusInfo, used, max, { t, isEn }) {
  const loc = isEn ? 'en' : 'vi';
  if (statusInfo.isError) return statusInfo.text;
  if (statusInfo.isResting) {
    const secs = resolveCooldownSeconds(acc);
    return secs > 0 ? `${statusInfo.text} · ${formatDuration(secs, isEn)}` : statusInfo.text;
  }
  const pct = computeRemainingPct(acc);
  if (pct !== null) return `${t('quota.remaining', { pct: formatNumber(pct, loc) })} · ${used}/${max}`;
  if (acc.balanceText) return `${acc.balanceText} · ${used}/${max}`;
  const entry = resolveBalanceEntry(acc);
  if (entry) return `${formatBalanceBadge(entry, loc)} · ${used}/${max}`;
  const todayTok = sumTokens(acc.clineUsage?.today);
  if (todayTok > 0) return `${formatCompact(todayTok)} · ${used}/${max}`;
  return `${statusInfo.text} · ${used}/${max}`;
}

function resolveStatusInfo(acc, t, isEn) {
  const code = String(acc.status || '').toUpperCase();
  if (acc.resting === true || code === 'COOLDOWN' || acc.error?.code === 'RATE_LIMIT' || resolveCooldownSeconds(acc) > 0) {
    return { tone: 'resting', text: tr(t, 'quota.restingShort', null, isEn ? 'Resting' : 'Tạm nghỉ'), isResting: true };
  }
  if (code === 'LOGIN_REQUIRED' || code === 'UNAUTHORIZED') return { tone: 'error', text: t('accounts.statusNeedsLogin'), isError: true };
  if (acc.error || code === 'ERROR' || code === 'UNAVAILABLE' || code === 'DISCONNECTED') return { tone: 'error', text: t('accounts.statusError'), isError: true };
  const running = [acc.running, acc.load].find(Number.isFinite) ?? 0;
  return { tone: 'ready', text: running > 0 ? t('quota.running', { count: running }) : t('quota.idle') };
}

function buildErrorRow(acc, t, onFixAccount, doc) {
  const row = node('div', '', 'qp-error-row', doc);
  const code = String(acc.status || '').toUpperCase();
  const info = acc.error && typeof acc.error === 'object' ? acc.error : { code: code === 'LOGIN_REQUIRED' || code === 'UNAUTHORIZED' ? 'AUTH' : 'NETWORK' };
  const classified = classifyApiError(info);
  const actionKey = classified.action ? ACTION_I18N_KEYS[classified.action] : null;
  const fixBtn = createButton(doc, {
    text: tr(t, actionKey, null, t('quota.fixNow')), className: 'qp-btn qp-btn-fix', action: 'fix-account',
    onClick: () => runWithBusyLock(fixBtn, () => onFixAccount?.(acc)),
  });
  fixBtn.dataset.accountId = String(acc.id || '');
  row.append(node('p', formatFriendlyError(classified, t) || t('error.unknown'), 'qp-error-text', doc), fixBtn);
  return row;
}

function populateCardToggle(toggleBtn, acc, statusInfo, { t, isEn, lowBalanceUsd, expanded, doc }) {
  const displayName = acc.displayName || acc.alias || acc.name || acc.id || '';
  const used = [acc.usedSlots, acc.load].find(Number.isFinite) ?? 0;
  const max = [acc.maxSlots, acc.max_parallel, acc.capacity].find(Number.isFinite) ?? 1;
  const fullStatus = `${statusInfo.text} · ${t('quota.slots', { used, max })}`;
  toggleBtn.setAttribute('aria-expanded', String(expanded));
  toggleBtn.title = tr(t, expanded ? 'quota.hideDetails' : 'quota.showDetails', null, expanded ? (isEn ? 'Hide details' : 'Thu gọn') : (isEn ? 'Show details' : 'Xem chi tiết'));
  const tier1 = node('div', '', 'qp-card-tier1', doc);
  const chev = node('span', expanded ? '▾' : '▸', 'qp-chevron', doc);
  chev.setAttribute('aria-hidden', 'true');
  const nameEl = node('span', displayName, 'qp-card-name', doc);
  nameEl.title = displayName;
  const pill = node('span', expanded ? fullStatus : resolveCompactBadge(acc, statusInfo, used, max, { t, isEn }), 'qp-pill', doc);
  pill.dataset.tone = statusInfo.tone;
  pill.title = fullStatus;
  tier1.append(chev, nameEl, pill);
  if (!expanded || !hasRichDetailBar(acc)) {
    toggleBtn.replaceChildren(tier1, buildEnergyBar(resolveEnergyBar(acc, { lowBalanceUsd }), doc));
  } else {
    toggleBtn.replaceChildren(tier1);
  }
}

function buildAccountCard(acc, ctx) {
  const { t, isEn, onFixAccount, expandedIds, onToggleExpand, lowBalanceUsd, doc } = ctx;
  const loc = isEn ? 'en' : 'vi';
  const item = node('li', '', 'qp-card qp-quota-card', doc);
  item.dataset.accountId = String(acc.id || '');
  const statusInfo = resolveStatusInfo(acc, t, isEn);
  let expanded = Boolean(expandedIds?.has?.(acc.id));
  const toggleBtn = node('button', '', 'qp-card-toggle', doc);
  toggleBtn.type = 'button';
  populateCardToggle(toggleBtn, acc, statusInfo, { t, isEn, lowBalanceUsd, expanded, doc });
  let detailsEl = expanded ? renderAccountDetails(acc, { t, locale: loc, doc }) : null;
  const errorRow = statusInfo.isError ? buildErrorRow(acc, t, onFixAccount, doc) : null;
  item.append(toggleBtn);
  if (detailsEl) item.append(detailsEl);
  if (errorRow) item.append(errorRow);
  toggleBtn.addEventListener('click', () => {
    if (typeof onToggleExpand === 'function') return void onToggleExpand(acc.id);
    expanded = !expanded;
    populateCardToggle(toggleBtn, acc, statusInfo, { t, isEn, lowBalanceUsd, expanded, doc });
    detailsEl?.remove();
    detailsEl = expanded ? renderAccountDetails(acc, { t, locale: loc, doc }) : null;
    if (detailsEl) {
      if (errorRow && errorRow.parentNode === item) { errorRow.remove(); item.append(detailsEl, errorRow); }
      else item.append(detailsEl);
    }
  });
  return item;
}

function appendActiveAccounts(container, state, ctx) {
  const { t, isEn, doc } = ctx;
  const source = Array.isArray(state?.accounts) ? state.accounts : (Array.isArray(state?.rows) ? state.rows : []);
  const enabled = source.filter(acc => acc && acc.enabled !== false);
  const sectionHead = node('div', '', 'qp-section-head', doc);
  sectionHead.append(node('h2', t('quota.accountsTitle'), 'qp-section-title', doc));
  const costText = state?.dailyCost?.hasUsage
    ? formatDailyCostUi(state.dailyCost, isEn ? 'en' : 'vi')
    : (typeof state?.dailyCostText === 'string' ? state.dailyCostText.trim() : '');
  if (costText) {
    const cost = node('span', costText, 'qp-daily-cost qp-muted', doc);
    cost.title = t('quota.dailyCostNote');
    sectionHead.append(cost);
  }
  container.append(sectionHead);
  if (enabled.length === 0) {
    container.append(node('p', t('quota.noneEnabled'), 'qp-muted qp-empty-inline', doc));
  } else {
    const list = node('ul', '', 'qp-quota-list', doc);
    for (const acc of enabled) list.append(buildAccountCard(acc, ctx));
    container.append(list);
  }
}

export function renderQuotaTab({
  container, t, state = {}, shortcut, onAddAccount, onOpenGuide, onInstallTools,
  onFixAccount, onDismissReady, expandedIds, onToggleExpand, doc = globalThis.document,
}) {
  container.replaceChildren();
  if (state?.loading) { renderSkeleton(container, t, doc); return container; }
  const isEn = detectIsEn(t, state?.locale);
  const exp = expandedIds ?? state?.expandedIds ?? null;
  const lowBalanceUsd = state?.alertThresholds?.lowBalanceUsd ?? state?.lowBalanceUsd ?? 2;
  if (state?.showReadyBanner) {
    const bannerSlot = node('div', '', 'qp-banner-slot', doc);
    container.append(bannerSlot);
    renderReadyBanner({ container: bannerSlot, t, onDismiss: onDismissReady, doc });
  }
  container.append(renderAntigravityCard(state?.antigravity, t, isEn, { expandedIds: exp, onToggleExpand, doc }));
  if (state?.runMode === 'first_run_clean') {
    const slot = node('div', '', 'qp-first-run-slot', doc);
    container.append(slot);
    renderFirstRunCard({ container: slot, t, shortcut: shortcut ?? state?.shortcut, onAddAccount, onOpenGuide, onInstallTools, doc });
    return container;
  }
  appendActiveAccounts(container, state, { t, isEn, onFixAccount, expandedIds: exp, onToggleExpand, lowBalanceUsd, doc });
  return container;
}
