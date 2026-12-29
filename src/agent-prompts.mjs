import { scrubPathsAndSecrets } from './diagnostics.mjs';
import { normalizeLocale } from './i18n/index.mjs';

export const PROMPT_KINDS = Object.freeze([
  'install_cli',
  'customize_rule',
  'merge_rule',
  'diagnose',
]);

const DEFAULT_RULE_PATH = '~/.gemini/config/rules/worker-orchestrator.md';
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

function buildInstallCliPrompt(isVi, osLabel, tools) {
  const toolList = tools.length > 0 ? tools.join(', ') : 'Codex CLI, Cline CLI, Python 3.11+';
  if (isVi) {
    return [
      `Hãy kiểm tra và cài đặt các công cụ CLI còn thiếu cho Quota Panel trên ${osLabel}: ${toolList}.`,
      'Yêu cầu thực hiện:',
      '1. Kiểm tra công cụ nào chưa có trên PATH và cài đặt bản chính thức mới nhất.',
      '2. Xác nhận lại bằng lệnh `--version` và đảm bảo các terminal mới tìm thấy trong PATH.',
      '3. Không in, ghi log hay yêu cầu bất kỳ API key, token hoặc thông tin đăng nhập nào.',
    ].join('\n');
  }
  return [
    `Please check and install the missing CLI tools for Quota Panel on ${osLabel}: ${toolList}.`,
    'Steps:',
    '1. Verify which tools are missing from PATH and install the official latest versions.',
    '2. Confirm each tool with `--version` and ensure new shells resolve it on PATH.',
    '3. Never print, log, or request any API keys, tokens, or credentials.',
  ].join('\n');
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

export function buildAgentPrompt(kind, {
  locale = 'vi',
  platform = process.platform,
  missingTools = [],
  diagnostics = '',
  rulePath = DEFAULT_RULE_PATH,
  homeDir,
  extraSecrets = [],
} = {}) {
  if (!PROMPT_KINDS.includes(kind)) {
    throw new RangeError(`Unsupported agent prompt kind: ${String(kind)}`);
  }
  const scrubOpts = homeDir !== undefined ? { homeDir, extraSecrets } : { extraSecrets };
  const isVi = pickLocale(locale) === 'vi';
  const osLabel = formatPlatformLabel(platform);
  const safeRulePath = scrubPathsAndSecrets(
    typeof rulePath === 'string' && rulePath.trim() ? rulePath.trim() : DEFAULT_RULE_PATH,
    scrubOpts,
  );
  const tools = sanitizeTools(missingTools, scrubOpts);
  const safeDiagnostics = sanitizeDiagnostics(diagnostics, scrubOpts);

  let raw;
  if (kind === 'install_cli') raw = buildInstallCliPrompt(isVi, osLabel, tools);
  else if (kind === 'customize_rule') raw = buildCustomizeRulePrompt(isVi, safeRulePath);
  else if (kind === 'merge_rule') raw = buildMergeRulePrompt(isVi, safeRulePath);
  else raw = buildDiagnosePrompt(isVi, osLabel, safeDiagnostics);

  return scrubPathsAndSecrets(raw, scrubOpts);
}
