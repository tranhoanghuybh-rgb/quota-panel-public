import { formatDailyCostSummary } from '../daily-cost.mjs';
import { classifyApiError, formatFriendlyError } from '../providers/errors.mjs';
import { balanceAmount, formatNumber, node, remainingForWindow } from './formatters.mjs';
import { createButton, renderFirstRunCard, renderReadyBanner, runWithBusyLock } from './onboarding.mjs';

const detectIsEn = (t, locale) => (typeof locale === 'string' && locale.trim()
  ? /^en(?:$|[-_])/i.test(locale.trim())
  : t('common.cancel') !== 'Hủy');

const quotaTone = pct => (pct > 50 ? 'high' : pct >= 20 ? 'medium' : 'low');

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
    card.append(
      node('span', '', 'qp-skeleton-line qp-skeleton-wide', doc),
      node('span', '', 'qp-skeleton-line qp-skeleton-short', doc),
    );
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
    const winName = win.window === 'weekly' ? (isEn ? 'Weekly' : 'Tuần') : (isEn ? '5h' : '5 giờ');
    const row = node('div', '', 'qp-ag-window', doc);
    row.append(
      node('span', winName, 'qp-muted', doc),
      node('strong', t('quota.remaining', { pct: formatNumber(win.remaining, loc) }), 'qp-metric', doc),
    );
    const bar = node('progress', '', 'qp-progress', doc);
    bar.max = 100;
    bar.value = Math.max(0, Math.min(100, win.remaining));
    bar.dataset.level = quotaTone(win.remaining);
    bar.setAttribute('aria-label', `${pool.label || 'Antigravity'} ${winName}`);
    group.append(row, bar);
  }
  card.append(group);
}

function renderAntigravityCard(pools, t, isEn, doc) {
  const loc = isEn ? 'en' : 'vi';
  const card = node('section', '', 'qp-card qp-ag-card', doc);
  card.dataset.card = 'antigravity';
  card.setAttribute('aria-labelledby', 'qp-ag-title');
  const validPools = Array.isArray(pools) ? pools.filter(p => Array.isArray(p?.windows)) : [];
  const allPct = validPools.flatMap(p => p.windows).map(w => w?.remaining).filter(Number.isFinite);
  const head = node('div', '', 'qp-card-tier1', doc);
  const title = node('h2', t('quota.antigravityTitle'), 'qp-card-title', doc);
  title.id = 'qp-ag-title';
  head.append(title);
  if (allPct.length > 0) {
    const pct = Math.min(...allPct);
    const badge = node('span', t('quota.remaining', { pct: formatNumber(pct, loc) }), 'qp-pill', doc);
    badge.dataset.tone = quotaTone(pct);
    head.append(badge);
  }
  card.append(head);
  if (validPools.length === 0) {
    card.append(node('p', t('empty.antigravityHint'), 'qp-muted qp-ag-empty', doc));
    return card;
  }
  for (const pool of validPools) appendAgPool(card, pool, t, isEn, doc);
  return card;
}

function resolveAccountMetric(acc, t, loc) {
  if (acc.balanceText) return t('quota.balance', { amount: acc.balanceText });
  const bal = acc.balance;
  if (bal && typeof bal === 'object') {
    const entry = Array.isArray(bal.balances) ? bal.balances[0] : (Number.isFinite(bal.total) ? bal : null);
    if (entry) {
      return t('quota.balance', { amount: `${balanceAmount(entry.total, loc)} ${entry.currency || 'USD'}`.trim() });
    }
    if (bal.state && bal.state !== 'ok') return t('quota.balanceUnknown');
  }
  const pct = Number.isFinite(acc.remainingPct) ? acc.remainingPct : remainingForWindow([acc], 300);
  return Number.isFinite(pct) ? t('quota.remaining', { pct: formatNumber(pct, loc) }) : '';
}

const resolveCooldownSeconds = acc => (Number.isFinite(acc.cooldownSeconds) && acc.cooldownSeconds > 0
  ? acc.cooldownSeconds
  : (Number.isFinite(acc.retryAfterMs) && acc.retryAfterMs > 0 ? Math.ceil(acc.retryAfterMs / 1000) : 0));

function resolveStatusInfo(acc, t) {
  const code = String(acc.status || '').toUpperCase();
  if (acc.error || code === 'ERROR' || code === 'UNAVAILABLE' || code === 'DISCONNECTED') {
    return { tone: 'error', text: t('accounts.statusError'), isError: true };
  }
  if (code === 'LOGIN_REQUIRED' || code === 'UNAUTHORIZED') {
    return { tone: 'error', text: t('accounts.statusNeedsLogin'), isError: true };
  }
  if (acc.resting === true || code === 'COOLDOWN' || resolveCooldownSeconds(acc) > 0) {
    return { tone: 'resting', text: t('accounts.statusConnected'), isResting: true };
  }
  const running = [acc.running, acc.load].find(Number.isFinite) ?? 0;
  return { tone: 'ready', text: running > 0 ? t('quota.running', { count: running }) : t('quota.idle') };
}

function buildErrorRow(acc, t, onFixAccount, doc) {
  const row = node('div', '', 'qp-error-row', doc);
  const info = acc.error && typeof acc.error === 'object'
    ? acc.error
    : { code: acc.status === 'LOGIN_REQUIRED' ? 'AUTH' : 'NETWORK' };
  const fixBtn = createButton(doc, {
    text: t('quota.fixNow'), className: 'qp-btn qp-btn-fix', action: 'fix-account',
    onClick: () => runWithBusyLock(fixBtn, () => onFixAccount?.(acc)),
  });
  fixBtn.dataset.accountId = String(acc.id || '');
  row.append(node('p', formatFriendlyError(classifyApiError(info), t) || t('error.unknown'), 'qp-error-text', doc), fixBtn);
  return row;
}

function buildAccountCard(acc, t, isEn, onFixAccount, doc) {
  const item = node('li', '', 'qp-card qp-quota-card', doc);
  item.dataset.accountId = String(acc.id || '');
  const displayName = acc.displayName || acc.alias || acc.name || acc.id || '';
  const statusInfo = resolveStatusInfo(acc, t);
  const metricText = resolveAccountMetric(acc, t, isEn ? 'en' : 'vi');

  const tier1 = node('div', '', 'qp-card-tier1', doc);
  const nameEl = node('span', displayName, 'qp-card-name', doc);
  nameEl.title = displayName;
  const pill = node('span', statusInfo.text, 'qp-pill', doc);
  pill.dataset.tone = statusInfo.tone;
  tier1.append(nameEl, pill);

  const tier2 = node('div', '', 'qp-card-tier2', doc);
  const used = [acc.usedSlots, acc.load].find(Number.isFinite) ?? 0;
  const max = [acc.maxSlots, acc.max_parallel, acc.capacity].find(Number.isFinite) ?? 1;
  if (statusInfo.isResting) {
    tier2.append(node('span', t('quota.resting', { time: formatDuration(resolveCooldownSeconds(acc), isEn) }), 'qp-resting-note', doc));
  } else if (metricText) {
    tier2.append(node('span', metricText, 'qp-metric', doc));
  }
  tier2.append(node('span', t('quota.slots', { used, max }), 'qp-slots qp-muted', doc));
  item.append(tier1, tier2);
  if (statusInfo.isError) item.append(buildErrorRow(acc, t, onFixAccount, doc));
  return item;
}

function appendActiveAccounts(container, state, t, isEn, onFixAccount, doc) {
  const source = Array.isArray(state?.accounts) ? state.accounts : (Array.isArray(state?.rows) ? state.rows : []);
  const enabled = source.filter(acc => acc && acc.enabled !== false);
  container.append(node('h2', t('quota.accountsTitle'), 'qp-section-title', doc));
  if (enabled.length === 0) {
    container.append(node('p', t('quota.noneEnabled'), 'qp-muted qp-empty-inline', doc));
  } else {
    const list = node('ul', '', 'qp-quota-list', doc);
    for (const acc of enabled) list.append(buildAccountCard(acc, t, isEn, onFixAccount, doc));
    container.append(list);
  }
  const costText = state?.dailyCost?.hasUsage
    ? formatDailyCostSummary(state.dailyCost, isEn ? 'en' : 'vi')
    : (typeof state?.dailyCostText === 'string' && state.dailyCostText.trim()
      ? state.dailyCostText.trim()
      : t('quota.dailyCostZero'));
  const cost = node('p', costText, 'qp-daily-cost qp-muted', doc);
  cost.title = t('quota.dailyCostNote');
  container.append(cost);
}

export function renderQuotaTab({
  container, t, state = {}, onAddAccount, onOpenGuide, onFixAccount, onDismissReady, doc = globalThis.document,
}) {
  container.replaceChildren();
  if (state?.loading) {
    renderSkeleton(container, t, doc);
    return container;
  }
  const isEn = detectIsEn(t, state?.locale);
  if (state?.showReadyBanner) {
    const bannerSlot = node('div', '', 'qp-banner-slot', doc);
    container.append(bannerSlot);
    renderReadyBanner({ container: bannerSlot, t, onDismiss: onDismissReady, doc });
  }
  container.append(renderAntigravityCard(state?.antigravity, t, isEn, doc));
  if (state?.runMode === 'first_run_clean') {
    const slot = node('div', '', 'qp-first-run-slot', doc);
    container.append(slot);
    renderFirstRunCard({ container: slot, t, onAddAccount, onOpenGuide, doc });
    return container;
  }
  appendActiveAccounts(container, state, t, isEn, onFixAccount, doc);
  return container;
}
