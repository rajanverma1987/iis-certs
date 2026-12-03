import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomBytes } from 'crypto';
import { getDataDir } from './settings.service';
import { lockDownDirectory, secureUnlink, secureWriteFile } from './secure.service';

/**
 * Temporary http.sys listener for HTTP-01.
 * Registers a more-specific URL prefix than IIS/ARR so /.well-known/acme-challenge/*
 * is answered from memory even when the site reverse-proxies everything to Node.
 */
export class HttpSysChallengeServer {
  private child: ChildProcessWithoutNullStreams | null = null;
  private stopFile = '';
  private mapFile = '';
  private running = false;

  async start(responses: Record<string, string>): Promise<void> {
    if (os.platform() !== 'win32') {
      throw new Error('HTTP challenge server requires Windows.');
    }
    if (this.running) await this.stop();

    const dir = path.join(getDataDir(), 'challenge-server');
    lockDownDirectory(dir);
    const id = randomBytes(8).toString('hex');
    this.mapFile = path.join(dir, `map-${id}.json`);
    this.stopFile = path.join(dir, `stop-${id}.flag`);
    secureWriteFile(this.mapFile, JSON.stringify(responses));
    if (fs.existsSync(this.stopFile)) secureUnlink(this.stopFile);

    const mapPath = this.mapFile.replace(/'/g, "''");
    const stopPath = this.stopFile.replace(/'/g, "''");

    const script = `
$ErrorActionPreference = 'Stop'
$mapPath = '${mapPath}'
$stopPath = '${stopPath}'
$prefix = 'http://+:80/.well-known/acme-challenge/'

Add-Type -AssemblyName System.Net.Http
$responses = Get-Content -LiteralPath $mapPath -Raw | ConvertFrom-Json
$map = @{}
$responses.PSObject.Properties | ForEach-Object { $map[$_.Name] = [string]$_.Value }

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add($prefix)
try {
  $listener.Start()
} catch {
  [Console]::Error.WriteLine("Failed to start http.sys challenge listener on $prefix : $($_.Exception.Message)")
  exit 2
}
[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()

try {
  while (-not (Test-Path -LiteralPath $stopPath)) {
    if (-not $listener.IsListening) { break }
    $async = $listener.BeginGetContext($null, $null)
    while (-not $async.IsCompleted) {
      if (Test-Path -LiteralPath $stopPath) { break }
      Start-Sleep -Milliseconds 200
    }
    if (Test-Path -LiteralPath $stopPath) { break }
    if (-not $async.IsCompleted) { continue }

    $ctx = $listener.EndGetContext($async)
    $req = $ctx.Request
    $res = $ctx.Response
    try {
      $token = [System.IO.Path]::GetFileName($req.Url.AbsolutePath.TrimEnd('/'))
      if ($map.ContainsKey($token)) {
        $bytes = [System.Text.Encoding]::ASCII.GetBytes($map[$token])
        $res.StatusCode = 200
        $res.ContentType = 'text/plain'
        $res.Headers.Add('Cache-Control', 'no-store')
        $res.ContentLength64 = $bytes.Length
        $res.OutputStream.Write($bytes, 0, $bytes.Length)
      } else {
        $res.StatusCode = 404
      }
    } catch {
      try { $res.StatusCode = 500 } catch {}
    } finally {
      try { $res.OutputStream.Close() } catch {}
      try { $res.Close() } catch {}
    }
  }
} finally {
  try { $listener.Stop() } catch {}
  try { $listener.Close() } catch {}
}
`;

    const encoded = Buffer.from(script, 'utf16le').toString('base64');

    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-EncodedCommand',
          encoded,
        ],
        { windowsHide: true },
      );
      this.child = child;

      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('Challenge server failed to start within 10s (is port 80 / http.sys available?)'));
        }
      }, 10_000);

      child.stdout.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        if (text.includes('READY') && !settled) {
          settled = true;
          clearTimeout(timer);
          this.running = true;
          resolve();
        }
      });

      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      child.on('close', (code) => {
        this.running = false;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(
            new Error(
              stderr.trim() ||
                `Challenge server exited early (code ${code}). Run as Administrator and ensure nothing blocks http.sys URL http://+:80/.well-known/acme-challenge/`,
            ),
          );
        }
      });
    });
  }

  async stop(): Promise<void> {
    try {
      if (this.stopFile) {
        fs.writeFileSync(this.stopFile, '1', 'utf8');
      }
    } catch {
      // ignore
    }

    const child = this.child;
    this.child = null;
    this.running = false;

    if (child && !child.killed) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          try {
            child.kill();
          } catch {
            // ignore
          }
          resolve();
        }, 3000);
        child.once('close', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }

    if (this.mapFile) secureUnlink(this.mapFile);
    if (this.stopFile) secureUnlink(this.stopFile);
    this.mapFile = '';
    this.stopFile = '';
  }
}
