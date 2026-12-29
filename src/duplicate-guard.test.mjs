import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  checkDuplicateCodexLogin,
  extractCodexIdentity,
  findDuplicateAccount,
  maskEmail,
} from './duplicate-guard.mjs';

const sha256 = value => createHash('sha256').update(value, 'utf8').digest('hex');

function makeJwt(payload, header = { alg: 'RS256', typ: 'JWT' }, signature = 'opaque-sig-001') {
  const head = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${head}.${body}.${signature}`;
}

async function tempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('maskEmail masks normal, uppercase, 2-char, and 1-char local parts safely', () => {
  assert.equal(maskEmail('alice@example.com'), 'a***@example.com');
  assert.equal(maskEmail('Alice@Example.COM'), 'a***@example.com');
  assert.equal(maskEmail('ab@example.com'), 'a***@example.com');
  assert.equal(maskEmail('a@example.com'), '***@example.com');
  assert.equal(maskEmail('Z@Sub.Example.CO.UK'), '***@sub.example.co.uk');
  assert.equal(maskEmail('alice.dev+tag@corp-1.example.org'), 'a***@corp-1.example.org');
  assert.equal(maskEmail('  Alice@Example.COM  '), 'a***@example.com');
});

test('maskEmail rejects non-strings, empty, malformed, control-char, and token-like inputs', () => {
  const invalid = [
    null,
    undefined,
    123,
    true,
    {},
    ['alice@example.com'],
    '',
    '   ',
    'opaque-token-sample-001',
    makeJwt({ email: 'alice@example.com' }),
    '@example.com',
    'alice@',
    'alice@nodot',
    'alice@.example.com',
    'alice@example.com.',
    'alice@example..com',
    'alice@example.c',
    'alice@127.0.0.1',
    'a@b@example.com',
    'alice @example.com',
    'alice@exam ple.com',
    'alice@example.com\n',
    'alice\t@example.com',
    'alice\u0000@example.com',
    'alice\u200b@example.com',
    '.alice@example.com',
    'alice.@example.com',
    'a..b@example.com',
  ];
  for (const sample of invalid) {
    assert.equal(maskEmail(sample), null, `expected null for ${String(sample)}`);
  }
});

test('extractCodexIdentity decodes base64url JWT with -/_ chars and OpenAI namespaced claims without leaking secrets', () => {
  // Payload crafted so its base64url segment contains both '-' and '_' characters.
  const payload = {
    sub: 'auth0|secret-sub-999',
    note: '>>>???<<<',
    'https://api.openai.com/auth': {
      chatgpt_account_id: 'Acct-OpenAI-777',
      chatgpt_user_id: 'user-alt-888',
    },
    'https://api.openai.com/profile': {
      email: 'Alice.Secret@Example.COM',
    },
  };
  const bodyB64Url = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  assert.ok(bodyB64Url.includes('-') && bodyB64Url.includes('_'), 'test fixture must exercise base64url - and _');

  const idToken = makeJwt(payload);
  const accessToken = 'opaque-access-token-secret-001';
  const refreshToken = 'opaque-refresh-token-secret-002';
  const result = extractCodexIdentity({
    tokens: {
      id_token: idToken,
      access_token: accessToken,
      refresh_token: refreshToken,
    },
  });

  assert.deepEqual(result, {
    identityHash: sha256('account:acct-openai-777'),
    accountIdHint: 'Acct-OpenAI-777',
    maskedEmail: 'a***@example.com',
    emailHash: sha256('email:alice.secret@example.com'),
  });

  const serialized = JSON.stringify(result);
  for (const secret of [idToken, accessToken, refreshToken, 'alice.secret@example.com', 'Alice.Secret@Example.COM', 'auth0|secret-sub-999', 'user-alt-888']) {
    assert.equal(serialized.includes(secret), false, `serialized output must not contain ${secret}`);
  }
});

test('extractCodexIdentity respects precedence for accountId, email, sub, and canonical identityHash', () => {
  const jwt = makeJwt({
    email: 'jwt@example.com',
    sub: 'sub-from-jwt',
    account_id: 'acct-jwt-plain',
    'https://api.openai.com/auth': {
      chatgpt_account_id: 'acct-jwt-claim',
      chatgpt_user_id: 'uid-claim',
    },
    'https://api.openai.com/profile': { email: 'profile@example.com' },
  });

  // 1. tokens.account_id beats top-level account_id and JWT claims
  const fromTokens = extractCodexIdentity({
    account_id: 'acct-top-level',
    email: 'top@example.com',
    tokens: { id_token: jwt, account_id: '  Acct-Token-01  ' },
  });
  assert.equal(fromTokens.accountIdHint, 'Acct-Token-01');
  assert.equal(fromTokens.identityHash, sha256('account:acct-token-01'));
  assert.equal(fromTokens.maskedEmail, 'j***@example.com');
  assert.equal(fromTokens.emailHash, sha256('email:jwt@example.com'));

  // 2. top-level account_id + authData.user.email fallback
  const fromTop = extractCodexIdentity({
    account_id: 'acct-top-02',
    user: { email: 'User.Fallback@Example.org', sub: 'user-sub-02' },
  });
  assert.deepEqual(fromTop, {
    identityHash: sha256('account:acct-top-02'),
    accountIdHint: 'acct-top-02',
    maskedEmail: 'u***@example.org',
    emailHash: sha256('email:user.fallback@example.org'),
  });

  // 3. sub fallback when no accountId
  const fromSub = extractCodexIdentity({
    user: { sub: '  sub-only-03  ' },
    email: 'subuser@example.net',
  });
  assert.deepEqual(fromSub, {
    identityHash: sha256('sub:sub-only-03'),
    accountIdHint: null,
    maskedEmail: 's***@example.net',
    emailHash: sha256('email:subuser@example.net'),
  });

  // 4. email-only fallback when neither accountId nor sub is present
  const fromEmail = extractCodexIdentity({ email: 'B@Example.io' });
  assert.deepEqual(fromEmail, {
    identityHash: sha256('email:b@example.io'),
    accountIdHint: null,
    maskedEmail: '***@example.io',
    emailHash: sha256('email:b@example.io'),
  });

  // 5. jwt.account_id and authClaim.user_id fallbacks
  const fromJwtFallback = extractCodexIdentity({
    tokens: {
      id_token: makeJwt({
        account_id: 'acct-jwt-only-05',
        'https://api.openai.com/auth': { user_id: 'uid-fallback-05' },
      }),
    },
  });
  assert.deepEqual(fromJwtFallback, {
    identityHash: sha256('account:acct-jwt-only-05'),
    accountIdHint: 'acct-jwt-only-05',
    maskedEmail: null,
    emailHash: null,
  });

  const fromAuthClaimUserId = extractCodexIdentity({
    tokens: {
      id_token: makeJwt({
        'https://api.openai.com/auth': { user_id: 'uid-only-06' },
      }),
    },
  });
  assert.deepEqual(fromAuthClaimUserId, {
    identityHash: sha256('sub:uid-only-06'),
    accountIdHint: null,
    maskedEmail: null,
    emailHash: null,
  });
});

test('extractCodexIdentity rejects token-like accountIds, malformed JWTs, and empty/non-object inputs', () => {
  assert.equal(extractCodexIdentity(null), null);
  assert.equal(extractCodexIdentity(undefined), null);
  assert.equal(extractCodexIdentity([]), null);
  assert.equal(extractCodexIdentity('not-an-object'), null);
  assert.equal(extractCodexIdentity({}), null);
  assert.equal(extractCodexIdentity({ tokens: { access_token: 'opaque-token-sample-001' } }), null);

  // Reject JWT-like 3-dot, whitespace, control-char, and >96-char account_id values
  const badJwtLike = makeJwt({ sub: 'sub-safe-01' });
  const rejectedAccount = extractCodexIdentity({
    tokens: { account_id: badJwtLike, id_token: 'not.a.valid!base64' },
    account_id: 'bad account with spaces',
    sub: 'fallback-sub-01',
  });
  assert.equal(rejectedAccount.accountIdHint, null);
  assert.equal(rejectedAccount.identityHash, sha256('sub:fallback-sub-01'));
  assert.equal(JSON.stringify(rejectedAccount).includes(badJwtLike), false);

  // Reject >96 char account_id and >128 char sub; still falls back to valid email
  const oversized = extractCodexIdentity({
    account_id: 'a'.repeat(97),
    sub: 's'.repeat(129),
    email: 'valid@example.com',
  });
  assert.deepEqual(oversized, {
    identityHash: sha256('email:valid@example.com'),
    accountIdHint: null,
    maskedEmail: 'v***@example.com',
    emailHash: sha256('email:valid@example.com'),
  });

  // Malformed / truncated / oversized JWTs fail gracefully and still read top-level fields
  const malformedTokens = [
    'only-one-part',
    'two.parts',
    'a.b.c.d',
    'hdr.a.sig', // payload length % 4 === 1
    'hdr.!!!invalid!!!.sig',
    `hdr.${Buffer.from('{not-json', 'utf8').toString('base64url')}.sig`,
    `hdr.${Buffer.from('["array-not-object"]', 'utf8').toString('base64url')}.sig`,
    `hdr.${'a'.repeat(33_000)}.sig`,
  ];
  for (const badToken of malformedTokens) {
    const fallback = extractCodexIdentity({
      tokens: { id_token: badToken },
      email: 'fallback@example.com',
    });
    assert.equal(fallback.identityHash, sha256('email:fallback@example.com'));
    assert.equal(fallback.maskedEmail, 'f***@example.com');
  }
});

test('findDuplicateAccount matches by identityHash, case-insensitive accountIdHint, and emailHash across shapes', () => {
  assert.deepEqual(findDuplicateAccount(null, [{ id: 'codex1', identityHash: 'abc' }]), {
    duplicate: false,
    matchedId: null,
    maskedEmail: null,
  });
  assert.deepEqual(findDuplicateAccount([], []), {
    duplicate: false,
    matchedId: null,
    maskedEmail: null,
  });

  const fullAcc = extractCodexIdentity({
    account_id: 'Acct-Alpha-01',
    email: 'alice@example.com',
  });
  assert.deepEqual(findDuplicateAccount(fullAcc, []), {
    duplicate: false,
    matchedId: null,
    maskedEmail: 'a***@example.com',
  });

  // 1. Match by identityHash (nested shape)
  const byHash = findDuplicateAccount(
    { identityHash: fullAcc.identityHash, accountIdHint: null, maskedEmail: null, emailHash: null },
    [null, { id: 'codex1', identity: fullAcc }],
  );
  assert.deepEqual(byHash, {
    duplicate: true,
    matchedId: 'codex1',
    maskedEmail: 'a***@example.com',
  });

  // 2. Match by canonical accountIdHint (case-insensitive & trimmed, flat shape)
  const byAccountHint = findDuplicateAccount(
    { identityHash: sha256('sub:different'), accountIdHint: '  acct-alpha-01 ', maskedEmail: 'x***@example.com', emailHash: null },
    [{ id: 'codex2', identityHash: sha256('sub:other'), accountIdHint: 'ACCT-ALPHA-01', maskedEmail: 'a***@example.com', emailHash: null }],
  );
  assert.deepEqual(byAccountHint, {
    duplicate: true,
    matchedId: 'codex2',
    maskedEmail: 'x***@example.com',
  });

  // 3. Match by emailHash across partial auth objects (one has account_id+email, other has email only)
  const emailOnlyCandidate = extractCodexIdentity({ email: 'ALICE@EXAMPLE.COM' });
  assert.notEqual(emailOnlyCandidate.identityHash, fullAcc.identityHash);
  const byEmailHash = findDuplicateAccount(emailOnlyCandidate, [{ id: 'codex3', identity: fullAcc }]);
  assert.deepEqual(byEmailHash, {
    duplicate: true,
    matchedId: 'codex3',
    maskedEmail: 'a***@example.com',
  });

  // 4. Distinct account does not match
  const distinct = extractCodexIdentity({ account_id: 'acct-beta-02', email: 'bob@example.com' });
  assert.deepEqual(findDuplicateAccount(distinct, [{ id: 'codex1', identity: fullAcc }]), {
    duplicate: false,
    matchedId: null,
    maskedEmail: 'b***@example.com',
  });

  // 5. First match wins when multiple existing entries match
  const firstWins = findDuplicateAccount(fullAcc, [
    { id: 'codex-first', identity: fullAcc },
    { id: 'codex-second', identity: fullAcc },
  ]);
  assert.equal(firstWins.duplicate, true);
  assert.equal(firstWins.matchedId, 'codex-first');
});

test('checkDuplicateCodexLogin detects duplicate and distinct accounts on real filesystem', async t => {
  const root = await tempDir(t, 'dup-guard-fs-');
  const existing1 = join(root, 'codex1');
  const existing2 = join(root, 'codex2');
  const candDup = join(root, 'cand-dup');
  const candNew = join(root, 'cand-new');
  await Promise.all([existing1, existing2, candDup, candNew].map(d => mkdir(d, { recursive: true })));

  await writeFile(join(existing1, 'auth.json'), JSON.stringify({
    tokens: {
      id_token: makeJwt({ email: 'alice@example.com', sub: 'sub-alice' }),
      account_id: 'acct-alice-001',
    },
  }));
  await writeFile(join(existing2, 'auth.json'), JSON.stringify({
    email: 'bob@example.com',
    account_id: 'acct-bob-002',
  }));
  await writeFile(join(candDup, 'auth.json'), JSON.stringify({
    tokens: {
      id_token: makeJwt({
        'https://api.openai.com/auth': { chatgpt_account_id: 'ACCT-ALICE-001' },
        'https://api.openai.com/profile': { email: 'Alice@Example.com' },
      }),
    },
  }));
  await writeFile(join(candNew, 'auth.json'), JSON.stringify({
    account_id: 'acct-charlie-003',
    email: 'charlie@example.com',
  }));

  const profiles = [
    { id: 'codex1', home: existing1 },
    { id: 'codex2', home: existing2 },
  ];

  const dupResult = await checkDuplicateCodexLogin({ candidateDir: candDup, existingProfiles: profiles });
  assert.deepEqual(dupResult, {
    duplicate: true,
    matchedId: 'codex1',
    maskedEmail: 'a***@example.com',
    shouldRemoveCandidate: true,
  });

  const newResult = await checkDuplicateCodexLogin({ candidateDir: candNew, existingProfiles: profiles });
  assert.deepEqual(newResult, {
    duplicate: false,
    matchedId: null,
    maskedEmail: 'c***@example.com',
    shouldRemoveCandidate: false,
  });
});

test('checkDuplicateCodexLogin safely ignores missing, malformed, unreadable, non-regular, self, and symlink auth.json', async t => {
  const root = await tempDir(t, 'dup-guard-edge-');
  const missingDir = join(root, 'missing');
  const malformedDir = join(root, 'malformed');
  const dirAsFile = join(root, 'dir-as-file');
  const unreadableDir = join(root, 'unreadable');
  const symlinkExistingDir = join(root, 'symlink-existing');
  const symlinkCandidateDir = join(root, 'symlink-candidate');
  const realTargetDir = join(root, 'real-target');
  const realCandDir = join(root, 'real-cand');

  await Promise.all([
    malformedDir,
    join(dirAsFile, 'auth.json'),
    unreadableDir,
    symlinkExistingDir,
    symlinkCandidateDir,
    realTargetDir,
    realCandDir,
  ].map(d => mkdir(d, { recursive: true })));

  const sharedAuth = JSON.stringify({ account_id: 'acct-shared-99', email: 'shared@example.com' });
  await writeFile(join(malformedDir, 'auth.json'), '{not-valid-json');
  await writeFile(join(realTargetDir, 'auth.json'), sharedAuth);
  await writeFile(join(realCandDir, 'auth.json'), sharedAuth);
  await writeFile(join(unreadableDir, 'auth.json'), sharedAuth);
  await chmod(join(unreadableDir, 'auth.json'), 0o000);
  t.after(() => chmod(join(unreadableDir, 'auth.json'), 0o600).catch(() => {}));

  await symlink(join(realTargetDir, 'auth.json'), join(symlinkExistingDir, 'auth.json'));
  await symlink(join(realTargetDir, 'auth.json'), join(symlinkCandidateDir, 'auth.json'));

  // Missing / invalid / null candidate -> safe non-duplicate
  assert.deepEqual(await checkDuplicateCodexLogin(), {
    duplicate: false,
    matchedId: null,
    maskedEmail: null,
    shouldRemoveCandidate: false,
  });
  assert.deepEqual(await checkDuplicateCodexLogin(null), {
    duplicate: false,
    matchedId: null,
    maskedEmail: null,
    shouldRemoveCandidate: false,
  });
  assert.deepEqual(await checkDuplicateCodexLogin({ candidateDir: missingDir, existingProfiles: [{ id: 'real', home: realTargetDir }] }), {
    duplicate: false,
    matchedId: null,
    maskedEmail: null,
    shouldRemoveCandidate: false,
  });

  // Symlinked candidate auth.json MUST be refused (not followed)
  assert.deepEqual(
    await checkDuplicateCodexLogin({
      candidateDir: symlinkCandidateDir,
      existingProfiles: [{ id: 'real', home: realTargetDir }],
    }),
    { duplicate: false, matchedId: null, maskedEmail: null, shouldRemoveCandidate: false },
  );

  // Symlinked existing auth.json MUST be refused; self-directory and broken profiles skipped
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  const edgeProfiles = [
    null,
    { id: 'empty-home', home: '' },
    { id: 'self-exact', home: realCandDir },
    { id: 'self-relative', home: join(realCandDir, '..', 'real-cand') },
    { id: 'missing', home: missingDir },
    { id: 'malformed', home: malformedDir },
    { id: 'dir-entry', home: dirAsFile },
    { id: 'symlink-profile', home: symlinkExistingDir },
    ...(!isRoot ? [{ id: 'unreadable', home: unreadableDir }] : []),
  ];
  assert.deepEqual(
    await checkDuplicateCodexLogin({ candidateDir: realCandDir, existingProfiles: edgeProfiles }),
    { duplicate: false, matchedId: null, maskedEmail: 's***@example.com', shouldRemoveCandidate: false },
  );

  // Same list with realTargetDir appended still finds the real duplicate after skipping broken entries
  assert.deepEqual(
    await checkDuplicateCodexLogin({
      candidateDir: realCandDir,
      existingProfiles: [...edgeProfiles, { id: 'real-dup', home: realTargetDir }],
    }),
    { duplicate: true, matchedId: 'real-dup', maskedEmail: 's***@example.com', shouldRemoveCandidate: true },
  );
});

test('checkDuplicateCodexLogin supports custom readFileFn injection and UTF-8 BOM without filesystem access', async () => {
  const virtualFiles = new Map([
    [join('/virtual/cand', 'auth.json'), `\uFEFF${JSON.stringify({ email: 'dev@example.com' })}`],
    [join('/virtual/broken', 'auth.json'), '<<<invalid-json>>>'],
    [join('/virtual/acc1', 'auth.json'), JSON.stringify({ account_id: 'acct-dev-1', email: 'DEV@Example.com' })],
  ]);
  const calls = [];
  const readFileFn = async (filePath, encoding) => {
    calls.push({ filePath, encoding });
    if (!virtualFiles.has(filePath)) {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
    return virtualFiles.get(filePath);
  };

  const result = await checkDuplicateCodexLogin({
    candidateDir: '/virtual/cand',
    existingProfiles: [
      { id: 'self', home: '/virtual/cand' },
      { id: 'missing', home: '/virtual/missing' },
      { id: 'broken', home: '/virtual/broken' },
      { id: 'codex1', home: '/virtual/acc1' },
    ],
    readFileFn,
  });

  assert.deepEqual(result, {
    duplicate: true,
    matchedId: 'codex1',
    maskedEmail: 'd***@example.com',
    shouldRemoveCandidate: true,
  });
  assert.equal(calls.every(c => c.encoding === 'utf8'), true);
  assert.equal(calls.length, 4); // cand + missing + broken + acc1 (self skipped)
});

test('extractCodexIdentity rejects secret-prefixed account_id values so misplaced credentials never echo in accountIdHint', () => {
  const secretLikeIds = [
    'sk-short-test',
    'SK-SHORT-UPPER',
    'ghp_short',
    'gho_short',
    'ghu_short',
    'ghs_short',
    'ghr_short',
    'github_pat_short',
    'AIzaShort',
    'aiza-short',
  ];

  for (const candidate of secretLikeIds) {
    assert.equal(extractCodexIdentity({ account_id: candidate }), null, `expected null for standalone ${candidate}`);

    const withEmail = extractCodexIdentity({
      tokens: { account_id: candidate },
      email: 'safe@example.com',
    });
    assert.deepEqual(withEmail, {
      identityHash: sha256('email:safe@example.com'),
      accountIdHint: null,
      maskedEmail: 's***@example.com',
      emailHash: sha256('email:safe@example.com'),
    });
    assert.equal(JSON.stringify(withEmail).includes(candidate), false, `must not echo ${candidate}`);
  }

  const fallsBackToSafeId = extractCodexIdentity({
    tokens: { account_id: 'sk-short-test' },
    account_id: 'acct-safe-fallback',
  });
  assert.equal(fallsBackToSafeId.accountIdHint, 'acct-safe-fallback');
  assert.equal(fallsBackToSafeId.identityHash, sha256('account:acct-safe-fallback'));
});

test('checkDuplicateCodexLogin refuses symlinked candidateDir, symlinked profile.home, and symlinked ancestor directories', async t => {
  const root = await tempDir(t, 'dup-guard-symdir-');
  const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
  const realCandDir = join(root, 'real-cand');
  const realDupDir = join(root, 'real-dup');
  const realContainer = join(root, 'real-container');
  const realNestedDup = join(realContainer, 'nested-dup');
  const symlinkCandDir = join(root, 'symlink-cand');
  const symlinkProfileDir = join(root, 'symlink-profile');
  const symlinkSelfProfile = join(root, 'symlink-self');
  const symlinkAncestor = join(root, 'symlink-ancestor');

  await Promise.all([realCandDir, realDupDir, realNestedDup].map(d => mkdir(d, { recursive: true })));
  const sharedAuth = JSON.stringify({ account_id: 'acct-sym-01', email: 'sym@example.com' });
  await Promise.all([realCandDir, realDupDir, realNestedDup].map(d => writeFile(join(d, 'auth.json'), sharedAuth)));

  await symlink(realCandDir, symlinkCandDir, dirLinkType);
  await symlink(realDupDir, symlinkProfileDir, dirLinkType);
  await symlink(realCandDir, symlinkSelfProfile, dirLinkType);
  await symlink(realContainer, symlinkAncestor, dirLinkType);

  // 1. Symlinked candidateDir -> refused safely
  assert.deepEqual(
    await checkDuplicateCodexLogin({
      candidateDir: symlinkCandDir,
      existingProfiles: [{ id: 'real-dup', home: realDupDir }],
    }),
    { duplicate: false, matchedId: null, maskedEmail: null, shouldRemoveCandidate: false },
  );

  // 2. Symlinked profile.home pointing to a duplicate account dir -> refused safely
  assert.deepEqual(
    await checkDuplicateCodexLogin({
      candidateDir: realCandDir,
      existingProfiles: [{ id: 'sym-dup', home: symlinkProfileDir }],
    }),
    { duplicate: false, matchedId: null, maskedEmail: 's***@example.com', shouldRemoveCandidate: false },
  );

  // 3. Symlinked ancestor directory in profile.home -> refused safely
  assert.deepEqual(
    await checkDuplicateCodexLogin({
      candidateDir: realCandDir,
      existingProfiles: [{ id: 'sym-ancestor-dup', home: join(symlinkAncestor, 'nested-dup') }],
    }),
    { duplicate: false, matchedId: null, maskedEmail: 's***@example.com', shouldRemoveCandidate: false },
  );

  // 4. Symlinked ancestor directory in candidateDir -> refused safely
  assert.deepEqual(
    await checkDuplicateCodexLogin({
      candidateDir: join(symlinkAncestor, 'nested-dup'),
      existingProfiles: [{ id: 'real-dup', home: realDupDir }],
    }),
    { duplicate: false, matchedId: null, maskedEmail: null, shouldRemoveCandidate: false },
  );

  // 5. Symlinked profile.home pointing to candidateDir itself -> skipped/refused safely
  assert.deepEqual(
    await checkDuplicateCodexLogin({
      candidateDir: realCandDir,
      existingProfiles: [{ id: 'sym-self', home: symlinkSelfProfile }],
    }),
    { duplicate: false, matchedId: null, maskedEmail: 's***@example.com', shouldRemoveCandidate: false },
  );

  // 6. Control check: real non-symlinked nested duplicate IS detected
  assert.deepEqual(
    await checkDuplicateCodexLogin({
      candidateDir: realCandDir,
      existingProfiles: [{ id: 'real-nested', home: realNestedDup }],
    }),
    { duplicate: true, matchedId: 'real-nested', maskedEmail: 's***@example.com', shouldRemoveCandidate: true },
  );
});

test('extractCodexIdentity rejects extended secret prefixes and 2-segment JWTs as accountIdHint', () => {
  const twoSegJwt = makeJwt({ sub: 'sub-two-seg', email: 'two@example.com' }).split('.').slice(0, 2).join('.');
  const extendedSecrets = [
    ['gsk', '_sample001'].join(''),
    ['GSK', '_UPPER001'].join(''),
    ['xai', '-sample001'].join(''),
    ['XAI', '-UPPER001'].join(''),
    ['hf', '_sample001'].join(''),
    ['HF', '_UPPER001'].join(''),
    ['ya29', '.sample001'].join(''),
    ['YA29', '.UPPER001'].join(''),
    ['AK', 'IA', 'SAMPLE0001'].join(''),
    ['ak', 'ia', 'sample0001'].join(''),
    ['sess', '-sample001'].join(''),
    ['SESS', '-UPPER001'].join(''),
    twoSegJwt,
  ];

  for (const candidate of extendedSecrets) {
    assert.equal(extractCodexIdentity({ account_id: candidate }), null, 'standalone secret-like account_id must be rejected');
    const withEmail = extractCodexIdentity({
      tokens: { account_id: candidate },
      email: 'safe@example.com',
    });
    assert.deepEqual(withEmail, {
      identityHash: sha256('email:safe@example.com'),
      accountIdHint: null,
      maskedEmail: 's***@example.com',
      emailHash: sha256('email:safe@example.com'),
    });
    assert.equal(JSON.stringify(withEmail).includes(candidate), false, 'output must never echo rejected secret');
  }

  // Control: normal single-dot account_id is still accepted
  const dotted = extractCodexIdentity({ account_id: 'org.acct-001', email: 'safe@example.com' });
  assert.equal(dotted.accountIdHint, 'org.acct-001');
  assert.equal(dotted.identityHash, sha256('account:org.acct-001'));
});

test('findDuplicateAccount and checkDuplicateCodexLogin treat distinct accountIdHints sharing an email as non-duplicates', async () => {
  const acctA = extractCodexIdentity({ account_id: 'acct-workspace-a', email: 'shared@example.com' });
  const acctB = extractCodexIdentity({ account_id: 'acct-workspace-b', email: 'shared@example.com' });
  assert.equal(acctA.emailHash, acctB.emailHash);
  assert.notEqual(acctA.accountIdHint, acctB.accountIdHint);

  // Distinct non-null accountIdHints do NOT match even with identical emailHash
  assert.deepEqual(findDuplicateAccount(acctB, [{ id: 'codex1', identity: acctA }]), {
    duplicate: false,
    matchedId: null,
    maskedEmail: 's***@example.com',
  });

  // Same accountIdHint (different casing) still matches as duplicate
  const acctAUpper = extractCodexIdentity({ account_id: 'ACCT-WORKSPACE-A', email: 'shared@example.com' });
  assert.deepEqual(findDuplicateAccount(acctAUpper, [{ id: 'codex1', identity: acctA }]), {
    duplicate: true,
    matchedId: 'codex1',
    maskedEmail: 's***@example.com',
  });

  // Partial email-only identity (accountIdHint === null) still matches by emailHash
  const emailOnly = extractCodexIdentity({ email: 'SHARED@Example.COM' });
  assert.equal(emailOnly.accountIdHint, null);
  assert.deepEqual(findDuplicateAccount(emailOnly, [{ id: 'codex1', identity: acctA }]), {
    duplicate: true,
    matchedId: 'codex1',
    maskedEmail: 's***@example.com',
  });

  // End-to-end via checkDuplicateCodexLogin with injected readFileFn
  const virtualFiles = new Map([
    [join('/virtual/work-a', 'auth.json'), JSON.stringify({ account_id: 'acct-workspace-a', email: 'shared@example.com' })],
    [join('/virtual/work-b', 'auth.json'), JSON.stringify({ account_id: 'acct-workspace-b', email: 'shared@example.com' })],
  ]);
  const res = await checkDuplicateCodexLogin({
    candidateDir: '/virtual/work-b',
    existingProfiles: [{ id: 'codex-a', home: '/virtual/work-a' }],
    readFileFn: async p => virtualFiles.get(p),
  });
  assert.deepEqual(res, {
    duplicate: false,
    matchedId: null,
    maskedEmail: 's***@example.com',
    shouldRemoveCandidate: false,
  });
});
