import fs from 'fs';
import http from 'http';
import https from 'https';
import path from 'path';
import * as acme from 'acme-client';
import forge from 'node-forge';
import { getDataDir, getSettings } from './settings.service';
import {
  dpapiProtect,
  dpapiUnprotect,
  generateStrongPassword,
  lockDownDirectory,
  secureUnlink,
  secureWriteFile,
} from './secure.service';
import {
  assertSafeAcmeToken,
  assertSafeDomains,
  assertSafeEmail,
} from './validation';
import { HttpSysChallengeServer } from './challengeServer.service';

export type ProgressFn = (phase: string, message: string, percent: number) => void;

const ACCOUNT_KEY_FILE = 'account.key.dpapi';

// Let's Encrypt often closes keep-alive sockets; reusing them hangs forever.
acme.axios.defaults.httpAgent = new http.Agent({ keepAlive: false });
acme.axios.defaults.httpsAgent = new https.Agent({ keepAlive: false });
acme.axios.defaults.timeout = 30_000;
acme.axios.defaults.headers.common['Connection'] = 'close';

function accountDir(): string {
  const dir = path.join(getDataDir(), 'acme');
  lockDownDirectory(dir);
  return dir;
}

function accountKeyPath(): string {
  return path.join(accountDir(), ACCOUNT_KEY_FILE);
}

async function loadOrCreateAccountKey(): Promise<Buffer> {
  const file = accountKeyPath();
  if (fs.existsSync(file)) {
    const protectedKey = fs.readFileSync(file);
    return dpapiUnprotect(protectedKey);
  }

  const legacy = path.join(accountDir(), 'account.key');
  if (fs.existsSync(legacy)) {
    const plain = fs.readFileSync(legacy);
    const protectedKey = await dpapiProtect(plain);
    secureWriteFile(file, protectedKey);
    secureUnlink(legacy);
    return plain;
  }

  const key = await acme.crypto.createPrivateKey();
  const protectedKey = await dpapiProtect(key);
  secureWriteFile(file, protectedKey);
  return key;
}

function challengeDir(sitePhysicalPath: string): string {
  const resolved = path.resolve(sitePhysicalPath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Site physical path is not a directory: ${sitePhysicalPath}`);
  }
  return path.join(resolved, '.well-known', 'acme-challenge');
}

function writeWebConfig(filePath: string, contents: string): void {
  // Always overwrite so challenge fixes apply on every request
  fs.writeFileSync(filePath, contents, 'utf8');
}

function ensureChallengeWebConfigs(sitePhysicalPath: string, challengeDirectory: string): void {
  const wellKnownDir = path.dirname(challengeDirectory);
  fs.mkdirSync(challengeDirectory, { recursive: true });

  writeWebConfig(
    path.join(wellKnownDir, 'web.config'),
    `<?xml version="1.0" encoding="UTF-8"?>
<configuration>
  <system.webServer>
    <rewrite>
      <rules>
        <clear />
      </rules>
    </rewrite>
    <security>
      <requestFiltering>
        <hiddenSegments>
          <remove segment="web.config" />
        </hiddenSegments>
      </requestFiltering>
    </security>
  </system.webServer>
</configuration>
`,
  );

  // Force static-file serving and disable rewrite inheritance for challenge tokens
  writeWebConfig(
    path.join(challengeDirectory, 'web.config'),
    `<?xml version="1.0" encoding="UTF-8"?>
<configuration>
  <system.webServer>
    <rewrite>
      <rules>
        <clear />
      </rules>
    </rewrite>
    <staticContent>
      <remove fileExtension="." />
      <mimeMap fileExtension="." mimeType="text/plain" />
    </staticContent>
    <handlers>
      <clear />
      <add name="StaticFile" path="*" verb="*" modules="StaticFileModule" resourceType="Either" requireAccess="Read" />
    </handlers>
    <modules>
      <remove name="ApplicationRequestRouting" />
    </modules>
    <security>
      <requestFiltering allowDoubleEscaping="false">
        <fileExtensions allowUnlisted="true">
          <remove fileExtension="." />
          <add fileExtension="." allowed="true" />
        </fileExtensions>
        <hiddenSegments>
          <remove segment="web.config" />
        </hiddenSegments>
      </requestFiltering>
    </security>
  </system.webServer>
</configuration>
`,
  );
}

function writeChallengeFile(
  sitePhysicalPath: string,
  token: string,
  keyAuthorization: string,
): string {
  const safeToken = assertSafeAcmeToken(token);
  if (keyAuthorization.length > 1024 || /[\r\n\0]/.test(keyAuthorization)) {
    throw new Error('Invalid ACME key authorization payload.');
  }

  const dir = challengeDir(sitePhysicalPath);
  ensureChallengeWebConfigs(sitePhysicalPath, dir);
  const filePath = path.join(dir, safeToken);
  if (path.dirname(filePath) !== dir) {
    throw new Error('ACME challenge path traversal blocked.');
  }
  fs.writeFileSync(filePath, keyAuthorization, 'utf8');
  return filePath;
}

function cleanupChallengeFiles(files: string[]): void {
  for (const file of files) {
    secureUnlink(file);
  }
}

function buildPfx(
  privateKeyPem: string,
  certificatePem: string,
  password: string,
): Buffer {
  const privateKey = forge.pki.privateKeyFromPem(privateKeyPem);
  const certs = certificatePem
    .split(/(?=-----BEGIN CERTIFICATE-----)/g)
    .map((c) => c.trim())
    .filter(Boolean)
    .map((pem) => forge.pki.certificateFromPem(pem));

  if (certs.length === 0) {
    throw new Error('No certificates returned from ACME');
  }

  const asn1 = forge.pkcs12.toPkcs12Asn1(privateKey, certs, password, {
    algorithm: 'aes256',
  });
  const der = forge.asn1.toDer(asn1).getBytes();
  return Buffer.from(der, 'binary');
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchChallengeBody(
  url: string,
  timeoutMs: number,
  hostHeader?: string,
): Promise<{ status: number; body: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = {
      Connection: 'close',
      Accept: '*/*',
    };
    if (hostHeader) headers.Host = hostHeader;
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers,
    });
    const body = (await response.text()).trim();
    return { status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

async function probeLocalIis(
  domain: string,
  token: string,
  expectedBody: string,
): Promise<'ok' | 'missing' | 'mismatch' | 'unreachable'> {
  try {
    const { status, body } = await fetchChallengeBody(
      `http://127.0.0.1/.well-known/acme-challenge/${token}`,
      8_000,
      domain,
    );
    if (status === 200 && body === expectedBody.trim()) return 'ok';
    if (status === 404) return 'missing';
    if (status === 200) return 'mismatch';
    return 'missing';
  } catch {
    return 'unreachable';
  }
}

/**
 * Confirm the challenge URL is reachable before asking Let's Encrypt.
 * Fails fast with actionable errors instead of hanging on verifyChallenge.
 */
async function assertChallengeReachable(
  domain: string,
  token: string,
  expectedBody: string,
  onProgress: ProgressFn,
): Promise<void> {
  const url = `http://${domain}/.well-known/acme-challenge/${token}`;
  onProgress('challenge', `Checking ${url}`, 48);

  const local = await probeLocalIis(domain, token, expectedBody);
  if (local === 'ok') {
    onProgress('challenge', `Local IIS serves challenge for ${domain}`, 49);
  } else if (local === 'missing') {
    onProgress(
      'challenge',
      `Local IIS returned 404 for Host ${domain} — check HTTP binding / rewrite / physical path`,
      48,
    );
  } else if (local === 'mismatch') {
    onProgress('challenge', `Local IIS returned unexpected challenge content for ${domain}`, 48);
  }

  let lastError = '';
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const { status, body } = await fetchChallengeBody(url, 12_000);
      if (status >= 300 && status < 400) {
        lastError =
          `HTTP ${status} redirect from ${url}. Remove HTTP→HTTPS redirects for /.well-known/acme-challenge/ during validation.`;
      } else if (status !== 200) {
        lastError = `HTTP ${status} from ${url}`;
      } else if (body !== expectedBody.trim()) {
        lastError =
          `Challenge content mismatch at ${url}. IIS/ARR may be proxying to Node instead of serving the static file.`;
      } else {
        onProgress('challenge', `Challenge URL OK for ${domain}`, 50);
        return;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      lastError = msg.includes('abort')
        ? `Timed out fetching ${url}`
        : `Could not fetch ${url}: ${msg}`;
    }
    if (attempt < 3) {
      onProgress('challenge', `Retry ${attempt}/3 — ${lastError}`, 48);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  const hints: string[] = [
    'With ARR/rewrite, the app uses an http.sys listener on /.well-known/acme-challenge/.',
    'If this still fails: confirm DNS points to this server and TCP 80 is open end-to-end.',
  ];
  if (local === 'ok') {
    hints.unshift(
      'This machine answers the challenge, but the public hostname does not (DNS/firewall/load balancer).',
    );
  }

  throw new Error(`${lastError}. ${hints.join(' ')}`);
}

export interface IssuedCertificate {
  domains: string[];
  pfx: Buffer;
  pfxPassword: string;
}

export async function issueCertificate(options: {
  domains: string[];
  sitePhysicalPath: string;
  siteName?: string;
  onProgress?: ProgressFn;
}): Promise<IssuedCertificate> {
  const settings = getSettings();
  const email = assertSafeEmail(settings.contactEmail);
  const domains = assertSafeDomains(options.domains);

  const onProgress = options.onProgress ?? (() => undefined);
  const directoryUrl = acme.directory.letsencrypt.production;

  onProgress('account', 'Using Let\'s Encrypt production', 5);

  if (options.siteName) {
    try {
      const { ensureSiteAcmeRewriteRule } = await import('./iis.service');
      onProgress('challenge', 'Ensuring IIS rewrite bypass for ACME challenges', 8);
      await ensureSiteAcmeRewriteRule(options.siteName);
    } catch {
      // Continue — folder web.config still applied per challenge write
    }
  }

  const accountKey = await loadOrCreateAccountKey();
  const client = new acme.Client({
    directoryUrl,
    accountKey,
    backoffAttempts: 8,
    backoffMin: 3000,
    backoffMax: 15000,
  });

  onProgress('account', 'Registering / ensuring ACME account', 10);
  await withTimeout(
    client.createAccount({
      termsOfServiceAgreed: true,
      contact: [`mailto:${email}`],
    }),
    60_000,
    'ACME account registration',
  );

  onProgress('order', `Creating order for ${domains.join(', ')}`, 20);
  const order = await withTimeout(
    client.createOrder({
      identifiers: domains.map((domain) => ({ type: 'dns', value: domain })),
    }),
    60_000,
    'ACME create order',
  );

  const authorizations = await withTimeout(
    client.getAuthorizations(order),
    60_000,
    'ACME get authorizations',
  );
  const challengeFiles: string[] = [];
  const challengeServer = new HttpSysChallengeServer();
  const tokenResponses: Record<string, string> = {};
  const pending: Array<{
    domain: string;
    challenge: (typeof authorizations)[number]['challenges'][number];
    keyAuthorization: string;
  }> = [];

  try {
    for (const authz of authorizations) {
      const domain = authz.identifier.value;
      assertSafeDomainOrThrow(domain);

      if (authz.status === 'valid') {
        onProgress('challenge', `${domain} already authorized`, 35);
        continue;
      }

      const challenge = authz.challenges.find((c) => c.type === 'http-01');
      if (!challenge) {
        throw new Error(`No http-01 challenge available for ${domain}`);
      }

      const keyAuthorization = await client.getChallengeKeyAuthorization(challenge);
      tokenResponses[challenge.token] = keyAuthorization;

      const filePath = writeChallengeFile(
        options.sitePhysicalPath,
        challenge.token,
        keyAuthorization,
      );
      challengeFiles.push(filePath);
      pending.push({ domain, challenge, keyAuthorization });

      onProgress(
        'challenge',
        `Prepared HTTP-01 for ${domain} (file + http.sys listener)`,
        38,
      );
    }

    if (pending.length) {
      onProgress(
        'challenge',
        'Starting http.sys challenge listener (bypasses IIS ARR/rewrite)',
        42,
      );
      await challengeServer.start(tokenResponses);

      try {
        for (const item of pending) {
          await assertChallengeReachable(
            item.domain,
            item.challenge.token,
            item.keyAuthorization,
            onProgress,
          );

          onProgress('challenge', `Asking Let's Encrypt to validate ${item.domain}`, 52);
          await withTimeout(
            client.completeChallenge(item.challenge),
            60_000,
            `completeChallenge(${item.domain})`,
          );

          onProgress(
            'challenge',
            `Waiting for Let's Encrypt validation of ${item.domain}…`,
            55,
          );
          await withTimeout(
            client.waitForValidStatus(item.challenge),
            180_000,
            `Let's Encrypt validation for ${item.domain}`,
          );
          onProgress('challenge', `${item.domain} validated`, 58);
        }
      } finally {
        await challengeServer.stop();
      }
    }

    onProgress('csr', 'Generating CSR and finalizing order', 65);
    const [keyPem, csrPem] = await acme.crypto.createCsr({
      commonName: domains[0],
      altNames: domains,
    });

    await withTimeout(client.finalizeOrder(order, csrPem), 120_000, 'finalizeOrder');
    onProgress('download', 'Downloading issued certificate', 85);
    const certificatePem = await withTimeout(
      client.getCertificate(order),
      120_000,
      'getCertificate',
    );

    const pfxPassword = generateStrongPassword(32);
    const pfx = buildPfx(keyPem.toString(), certificatePem, pfxPassword);

    onProgress('issued', 'Certificate issued successfully', 95);

    return {
      domains,
      pfx,
      pfxPassword,
    };
  } finally {
    await challengeServer.stop();
    cleanupChallengeFiles(challengeFiles);
  }
}

function assertSafeDomainOrThrow(domain: string): void {
  assertSafeDomains([domain]);
}
