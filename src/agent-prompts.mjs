import { scrubPathsAndSecrets } from './diagnostics.mjs';
import { normalizeLocale } from './i18n/index.mjs';

export const PROMPT_KINDS = Object.freeze(['install_cli', 'customize_rule', 'merge_rule', 'diagnose']);

const DEFAULT_RULE_PATH = '~/.gemini/config/rules/worker-orchestrator.md';
const DEFAULT_REPO_URL = 'https://github.com/tranhoanghuybh-rgb/quota-panel-public';
const DEFAULT_IDE_NAME = 'Antigravity IDE';
const MAX_DIAGNOSTICS_CHARS = 4000;
const CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

function pickLocale(locale) {
  return typeof locale === 'string' && locale.trim() ? normalizeLocale(locale) : 'vi';
}

function formatPlatformLabel(platform) {
  if (platform === 'win32') return 'Windows';
  if (platform === 'darwin') return 'macOS';
  return 'Linux';
}

function sanitizeInline(value, fallback, maxLen, scrubOpts) {
  if (typeof value !== 'string') return fallback;
  const cleaned = scrubPathsAndSecrets(value.replace(CTRL_RE, '').replace(/[\r\n]+/g, ' ').trim(), scrubOpts);
  return cleaned ? cleaned.slice(0, maxLen) : fallback;
}

function sanitizeTools(missingTools, scrubOpts) {
  if (!Array.isArray(missingTools)) return [];
  const clean = [];
  for (const item of missingTools) {
    if (typeof item !== 'string') continue;
    const text = scrubPathsAndSecrets(item.replace(CTRL_RE, '').trim(), scrubOpts);
    if (text) clean.push(text.slice(0, 64));
  }
  return [...new Set(clean)];
}

function sanitizeDiagnostics(diagnostics, scrubOpts) {
  if (typeof diagnostics !== 'string' || !diagnostics.trim()) return '';
  const scrubbed = scrubPathsAndSecrets(diagnostics.replace(CTRL_RE, ''), scrubOpts).trim();
  return scrubbed.length > MAX_DIAGNOSTICS_CHARS
    ? `${scrubbed.slice(0, MAX_DIAGNOSTICS_CHARS)}\n...(truncated)`
    : scrubbed;
}

function formatVersionTag(appVersion) {
  if (!appVersion) return '';
  return /^v/i.test(appVersion) ? ` ${appVersion}` : ` v${appVersion}`;
}

function buildInstallCliVi({ osLabel, toolList, repoUrl, ideName, appVersion, existingAccounts }) {
  const ver = formatVersionTag(appVersion);
  const acctNote = existingAccounts > 0 ? ` · Tài khoản hiện có: ${existingAccounts}` : '';
  return [
    `Hãy đóng vai trợ lý thiết lập A–Z thân thiện cho Quota Panel${ver} (dành cho người không chuyên kỹ thuật).`,
    `Ngữ cảnh: OS ${osLabel} · IDE ${ideName}${acctNote} · Công cụ còn thiếu: ${toolList} · Repo chính thức: ${repoUrl} (xem \`docs/specs/install-agent.md\`).`,
    '',
    'Giai đoạn 1 — Tự kiểm tra môi trường (không hỏi câu kỹ thuật):',
    `- Tự nhận diện OS/kiến trúc (Windows 10/11 + PS 5.1/7, Linux Snap/APT/WSL, macOS Apple Silicon/Intel), bản cài & phiên bản ${ideName}, Node.js 22+, Python 3.11+, trạng thái Quota Panel & Worker Bridge.`,
    '- Quét các CLI AI (`codex`, `claude`, `gemini`, `cline`) và hồ sơ đăng nhập sẵn có (`~/.codex*`, `~/.claude*`, `~/.config/agent-bridge/gemini-profiles/acc*`, `~/.cline*`) — CHỈ kiểm tra thư mục/metadata, TUYỆT ĐỐI KHÔNG đọc, in hay ghi log token, cookie hoặc API key.',
    '',
    'Giai đoạn 2 — Hỏi nhanh 1 lượt dạng trắc nghiệm (dễ hiểu cho người mới):',
    '- Báo ngắn gọn 2 dòng những gì đã sẵn sàng và còn thiếu, rồi dừng ĐÚNG 1 LẦN hỏi 3 câu đánh số:',
    '  1) Bạn muốn dùng dịch vụ AI nào? (ChatGPT Plus/Pro, Claude Pro/Max, Gemini, hay nhà cung cấp API Key như DeepSeek / OpenRouter / deploy.com) — CHỈ cài đúng dịch vụ người dùng chọn, không cài thừa!',
    '  2) Nếu máy đã có tài khoản đăng nhập sẵn: (A) Giữ nguyên & kết nối ngay vào Quota Panel [Khuyên dùng], (B) Thêm tài khoản song song (hướng dẫn đăng nhập ẩn danh), hoặc (C) Chỉ cài công cụ, để tôi tự đăng nhập sau.',
    '  3) Chế độ chạy: (A) Tự động cài & kiểm chứng A–Z [Khuyên dùng], hoặc (B) Xem trước câu lệnh trước khi chạy.',
    '',
    'Giai đoạn 3 — Cài đặt tự động A–Z & kiểm chứng:',
    '- Chỉ cài gói chính thức mới nhất cho các công cụ đã chọn, xác nhận `--version` và đảm bảo terminal mới nhận diện trên PATH (Windows `%LOCALAPPDATA%`/npm, macOS Homebrew/nvm, Linux `~/.local/bin`/Snap).',
    `- Nếu Quota Panel / Worker Bridge cần cài hoặc sửa lỗi, sao lưu tệp cũ trước và làm theo \`docs/specs/install-agent.md\` từ ${repoUrl}.`,
    '',
    'Giai đoạn 4 — Bàn giao dễ hiểu & Bảo mật tuyệt đối:',
    `- Tóm tắt 3 dòng: đã cài gì, bao nhiêu tài khoản sẵn sàng, và 1 bước cuối: chạy \`Reload Window\` trong ${ideName}.`,
    '- TUYỆT ĐỐI KHÔNG in, ghi log, truyền ra ngoài hay hỏi người dùng dán API key, token, mật khẩu hoặc đường dẫn thư mục cá nhân tuyệt đối.',
  ].join('\n');
}

function buildInstallCliEn({ osLabel, toolList, repoUrl, ideName, appVersion, existingAccounts }) {
  const ver = formatVersionTag(appVersion);
  const acctNote = existingAccounts > 0 ? ` · Existing accounts: ${existingAccounts}` : '';
  return [
    `Act as a friendly, beginner-safe A–Z setup assistant for Quota Panel${ver}.`,
    `Context: OS ${osLabel} · IDE ${ideName}${acctNote} · Missing CLI: ${toolList} · Official repo: ${repoUrl} (see \`docs/specs/install-agent.md\`).`,
    '',
    'Phase 1 — Auto-Detect Environment (zero technical questions to the user):',
    `- Detect exact OS/arch (Windows 10/11 + PS 5.1/7, Linux Snap/APT/WSL, macOS Apple Silicon/Intel), ${ideName} binary & version, Node.js 22+, Python 3.11+, and Quota Panel / Worker Bridge status.`,
    '- Scan installed AI CLIs (`codex`, `claude`, `gemini`, `cline`) and already signed-in local profiles (`~/.codex*`, `~/.claude*`, `~/.config/agent-bridge/gemini-profiles/acc*`, `~/.cline*`) — metadata/directory check ONLY; NEVER read, print, or log any token, cookie, or API key.',
    '',
    'Phase 2 — Quick 1-Turn Multiple-Choice Interview (fast & beginner-friendly):',
    '- Report a concise 2-line plain-language summary of what is ready vs missing, then pause ONCE and ask 3 short numbered multiple-choice questions:',
    '  1) Which AI services do you want to use? (ChatGPT Plus/Pro, Claude Pro/Max, Gemini, or API Key providers like DeepSeek / OpenRouter / deploy.com) — install ONLY what the user chooses, never install unwanted tools!',
    '  2) If signed-in accounts already exist on this device: (A) Keep & connect them to Quota Panel right away [Recommended], (B) Add extra parallel accounts (guide incognito sign-in), or (C) Install tools only and let me sign in later.',
    '  3) Execution mode: (A) Automatically install & verify everything A–Z [Recommended], or (B) Preview the commands first before running.',
    '',
    'Phase 3 — Automated A–Z Install & Verification:',
    '- Install official latest packages for the chosen tools only, verify `--version`, and ensure new terminals resolve them on PATH (Windows `%LOCALAPPDATA%`/npm, macOS Homebrew/nvm, Linux `~/.local/bin`/Snap).',
    `- If Quota Panel / Worker Bridge needs install or repair, back up existing files first and follow \`docs/specs/install-agent.md\` from ${repoUrl}.`,
    '',
    'Phase 4 — Plain-Language Handoff & Strict Security:',
    `- Give a 3-line summary: what was installed, how many accounts are ready, and the 1 final step: run \`Reload Window\` in ${ideName}.`,
    '- Strictly NEVER print, log, transmit, or ask the user to paste any API key, token, password, or private absolute home path.',
  ].join('\n');
}

function buildInstallCliPrompt(isVi, opts) {
  const toolList = opts.tools.length > 0 ? opts.tools.join(', ') : 'Codex CLI, Cline CLI, Python 3.11+';
  return isVi ? buildInstallCliVi({ ...opts, toolList }) : buildInstallCliEn({ ...opts, toolList });
}

function buildCustomizeRulePrompt(isVi, safeRulePath) {
  if (isVi) {
    return [
      `Hãy giúp tôi tùy chỉnh luật điều phối Nano của Quota Panel tại \`${safeRulePath}\`.`,
      'Yêu cầu an toàn:',
      '1. Đọc luật hiện tại và tạo bản sao lưu `.bak` trước khi sửa.',
      '2. Giữ định dạng gọn (~30 dòng, trigger `always_on`) và không xóa dữ liệu tài khoản.',
      '3. Hỏi tôi muốn ưu tiên worker hoặc giới hạn nào trước khi lưu thay đổi.',
      '4. Không bao giờ đưa API key, token hay đường dẫn riêng tư vào tệp luật.',
    ].join('\n');
  }
  return [
    `Please help me customize the Quota Panel Nano orchestration rule at \`${safeRulePath}\`.`,
    'Safety requirements:',
    '1. Read the current rule and create a `.bak` backup before editing.',
    '2. Keep it concise (~30 lines, `always_on` trigger) and never delete user account data.',
    '3. Ask me which worker preferences or limits to adjust before writing changes.',
    '4. Never put API keys, tokens, or private absolute paths into the rule file.',
  ].join('\n');
}

function buildMergeRulePrompt(isVi, safeRulePath) {
  if (isVi) {
    return [
      `Hãy gộp an toàn luật điều phối Nano của Quota Panel tại \`${safeRulePath}\` với luật tùy chỉnh hiện có của tôi.`,
      'Yêu cầu thực hiện:',
      '1. Tạo bản sao lưu toàn bộ tệp luật đang có trước khi gộp.',
      '2. Giữ đầy đủ tùy chỉnh cá nhân của tôi, loại bỏ quy tắc trùng lặp và xung đột.',
      '3. Trình bày ngắn gọn các thay đổi trước khi áp dụng; không lộ API key hay token.',
    ].join('\n');
  }
  return [
    `Please safely merge the Quota Panel Nano orchestration rule at \`${safeRulePath}\` with my existing custom rule.`,
    'Steps:',
    '1. Back up all existing rule files before making any merge edits.',
    '2. Preserve my custom preferences while removing duplicate or conflicting directives.',
    '3. Summarize the diff before applying; never include API keys or tokens.',
  ].join('\n');
}

function buildDiagnosePrompt(isVi, osLabel, safeDiagnostics) {
  const header = isVi
    ? [
      `Hãy chẩn đoán sự cố Quota Panel trên ${osLabel} dựa trên báo cáo an toàn bên dưới.`,
      'Yêu cầu: chỉ ra nguyên nhân gốc, đề xuất bước khắc phục cụ thể và KHÔNG in hay hỏi API key/token.',
    ]
    : [
      `Please diagnose this Quota Panel issue on ${osLabel} using the safe report below.`,
      'Identify the root cause, propose safe fixes, and NEVER print or ask for raw API keys or tokens.',
    ];
  if (!safeDiagnostics) return header.join('\n');
  return [...header, '', '```markdown', safeDiagnostics, '```'].join('\n');
}

export function buildAgentPrompt(kind, opts = {}) {
  if (!PROMPT_KINDS.includes(kind)) {
    throw new RangeError(`Unsupported agent prompt kind: ${String(kind)}`);
  }
  const {
    locale = 'vi', platform = process.platform, missingTools = [], diagnostics = '',
    rulePath = DEFAULT_RULE_PATH, repoUrl = DEFAULT_REPO_URL, ideName = DEFAULT_IDE_NAME,
    appVersion = '', existingAccounts = 0, homeDir, extraSecrets = [],
  } = opts;
  const scrubOpts = homeDir !== undefined ? { homeDir, extraSecrets } : { extraSecrets };
  const isVi = pickLocale(locale) === 'vi';
  const osLabel = formatPlatformLabel(platform);
  const safeRulePath = scrubPathsAndSecrets(
    typeof rulePath === 'string' && rulePath.trim() ? rulePath.replace(CTRL_RE, '').trim() : DEFAULT_RULE_PATH,
    scrubOpts,
  );
  const parsedCount = Number(existingAccounts);
  const installOpts = {
    osLabel,
    tools: sanitizeTools(missingTools, scrubOpts),
    repoUrl: sanitizeInline(repoUrl, DEFAULT_REPO_URL, 200, scrubOpts),
    ideName: sanitizeInline(ideName, DEFAULT_IDE_NAME, 64, scrubOpts),
    appVersion: sanitizeInline(appVersion, '', 32, scrubOpts),
    existingAccounts: Number.isFinite(parsedCount) && parsedCount > 0 ? Math.floor(parsedCount) : 0,
  };

  let raw;
  if (kind === 'install_cli') raw = buildInstallCliPrompt(isVi, installOpts);
  else if (kind === 'customize_rule') raw = buildCustomizeRulePrompt(isVi, safeRulePath);
  else if (kind === 'merge_rule') raw = buildMergeRulePrompt(isVi, safeRulePath);
  else raw = buildDiagnosePrompt(isVi, osLabel, sanitizeDiagnostics(diagnostics, scrubOpts));
  return scrubPathsAndSecrets(raw, scrubOpts);
}
