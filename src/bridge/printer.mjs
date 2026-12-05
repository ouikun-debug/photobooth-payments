import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function decodeDataUrl(dataUrl) {
  const match = /^data:image\/(png|jpeg|jpg);base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(dataUrl || '').trim());
  if (!match) throw Object.assign(new Error('invalid_print_image'), { status: 400 });
  return {
    ext: match[1].toLowerCase() === 'png' ? 'png' : 'jpg',
    buffer: Buffer.from(match[2].replace(/\s+/g, ''), 'base64'),
  };
}

export function createPrinter({
  defaultPrinterName = process.env.PRINTER_NAME || process.env.WINDOWS_PRINTER_NAME || '',
  dryRun = process.env.PRINT_DRY_RUN === 'true',
} = {}) {
  function isConfigured() {
    return dryRun || process.platform === 'win32' || Boolean(defaultPrinterName);
  }

  async function listPrinters() {
    try {
      if (process.platform === 'win32') {
        const ps =
          'Add-Type -AssemblyName System.Drawing; [System.Drawing.Printing.PrinterSettings]::InstalledPrinters | ForEach-Object { $_ }';
        const { stdout } = await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', ps],
          { timeout: 6000 },
        );
        return stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
      }
      const { stdout } = await execFileAsync('lpstat', ['-a'], { timeout: 4000 });
      return stdout
        .split(/\r?\n/)
        .map((line) => line.split(/\s+/)[0]?.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  async function printComposite({ dataUrl, copies = 1, printerName = '', paperProfile = '4x6' }) {
    const safeCopies = Math.max(1, Math.min(20, Number(copies) || 1));
    const targetPrinter = (printerName || defaultPrinterName || '').replace(/[`$"'\\]/g, '').trim();
    const { ext, buffer } = decodeDataUrl(dataUrl);

    if (dryRun) {
      console.log(
        JSON.stringify({
          event: 'print_dry_run',
          copies: safeCopies,
          printerName: targetPrinter || 'default',
          paperProfile,
          bytes: buffer.length,
        }),
      );
      return { status: 'printed', dryRun: true, copies: safeCopies };
    }

    const tmpFile = path.join(os.tmpdir(), `pb-print-${crypto.randomBytes(6).toString('hex')}.${ext}`);
    fs.writeFileSync(tmpFile, buffer);

    try {
      if (process.platform === 'win32') {
        // Silent Windows printing using built-in .NET System.Drawing.Printing (zero extra binaries)
        const psScript = [
          'Add-Type -AssemblyName System.Drawing;',
          '$img = [System.Drawing.Image]::FromFile($env:PB_PRINT_FILE);',
          '$doc = New-Object System.Drawing.Printing.PrintDocument;',
          'if ($env:PB_PRINTER_NAME) { $doc.PrinterSettings.PrinterName = $env:PB_PRINTER_NAME }',
          'if (-not $doc.PrinterSettings.IsValid) { throw ("Invalid or unavailable printer: " + $doc.PrinterSettings.PrinterName) }',
          '$doc.PrinterSettings.Copies = [int16]$env:PB_PRINT_COPIES;',
          '$doc.DefaultPageSettings.Landscape = ($img.Width -gt $img.Height);',
          '$doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(0,0,0,0);',
          '$doc.add_PrintPage({ param($s,$e) $e.Graphics.DrawImage($img, $e.PageBounds); $e.HasMorePages = $false });',
          '$doc.Print();',
          '$img.Dispose();',
        ].join(' ');

        await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
          timeout: 30_000,
          env: {
            ...process.env,
            PB_PRINT_FILE: tmpFile,
            PB_PRINTER_NAME: targetPrinter,
            PB_PRINT_COPIES: String(safeCopies),
          },
        });
        return { status: 'printed', copies: safeCopies, printerName: targetPrinter || 'default' };
      }

      // macOS / Linux fallback via CUPS `lp` when printerName is configured
      if (targetPrinter) {
        await execFileAsync('lp', ['-d', targetPrinter, '-n', String(safeCopies), tmpFile], {
          timeout: 20_000,
        });
        return { status: 'printed', copies: safeCopies, printerName: targetPrinter };
      }

      return { status: 'skipped', reason: 'non_windows_no_printer_configured', copies: safeCopies };
    } finally {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // ignore cleanup error
      }
    }
  }

  return { isConfigured, listPrinters, printComposite };
}
