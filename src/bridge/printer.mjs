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

/**
 * Pure classifier mapping Windows Win32_Printer WMI/CIM codes + Get-PrintJob statuses
 * to normalized machine codes. Exported for unit testing across platforms.
 *
 * Win32_Printer.DetectedErrorState / ExtendedDetectedErrorState standard DMTF values:
 *   0 = Unknown, 1 = Other, 2 = No Error, 3 = Low Paper, 4 = No Paper,
 *   5 = Low Toner/Ribbon, 6 = No Toner/Ribbon, 7 = Door Open, 8 = Jammed,
 *   9 = Offline, 10 = Service Requested, 11 = Output Bin Full
 */
export function classifyWindowsPrinterState({
  name = '',
  detectedErrorState = 0,
  extendedDetectedErrorState = 0,
  printerStatus = 3,
  workOffline = false,
  jobs = [],
  nowMs = Date.now(),
} = {}) {
  const errCode =
    Number(extendedDetectedErrorState) > 2
      ? Number(extendedDetectedErrorState)
      : Number(detectedErrorState) || 0;
  const statusNum = Number(printerStatus) || 0;
  const jobList = Array.isArray(jobs) ? jobs : [];

  if (errCode === 8) {
    return {
      ok: false,
      severity: 'critical',
      code: 'paper_jam',
      message: `เครื่องพิมพ์${name ? ` (${name})` : ''} กระดาษติด กรุณาเปิดฝาเคลียร์กระดาษ`,
      spoolerJobs: jobList.length,
    };
  }
  if (errCode === 4) {
    return {
      ok: false,
      severity: 'critical',
      code: 'paper_out',
      message: `เครื่องพิมพ์${name ? ` (${name})` : ''} กระดาษหมด กรุณาเปลี่ยนม้วนกระดาษ`,
      spoolerJobs: jobList.length,
    };
  }
  if (errCode === 6) {
    return {
      ok: false,
      severity: 'critical',
      code: 'ribbon_out',
      message: `เครื่องพิมพ์${name ? ` (${name})` : ''} ริบบอน/หมึกหมด กรุณาเปลี่ยนม้วนริบบอน`,
      spoolerJobs: jobList.length,
    };
  }
  if (errCode === 7) {
    return {
      ok: false,
      severity: 'error',
      code: 'door_open',
      message: `ฝาเครื่องพิมพ์${name ? ` (${name})` : ''} เปิดอยู่ กรุณาปิดฝาให้สนิท`,
      spoolerJobs: jobList.length,
    };
  }
  if (workOffline || errCode === 9 || statusNum === 7) {
    return {
      ok: false,
      severity: 'error',
      code: 'printer_offline',
      message: `เครื่องพิมพ์${name ? ` (${name})` : ''} ออฟไลน์หรือสาย USB หลุด`,
      spoolerJobs: jobList.length,
    };
  }
  if (errCode === 3) {
    return {
      ok: true,
      severity: 'warn',
      code: 'paper_low',
      message: `กระดาษเครื่องพิมพ์${name ? ` (${name})` : ''} ใกล้หมด`,
      spoolerJobs: jobList.length,
    };
  }
  if (errCode === 5) {
    return {
      ok: true,
      severity: 'warn',
      code: 'ribbon_low',
      message: `ริบบอน/หมึกเครื่องพิมพ์${name ? ` (${name})` : ''} ใกล้หมด`,
      spoolerJobs: jobList.length,
    };
  }
  if (errCode === 10 || errCode === 11 || errCode === 1) {
    return {
      ok: false,
      severity: 'error',
      code: 'print_failed',
      message: `เครื่องพิมพ์${name ? ` (${name})` : ''} แจ้งสถานะผิดปกติ (code ${errCode})`,
      spoolerJobs: jobList.length,
    };
  }

  // Inspect spooler jobs for stuck/jammed/paperout conditions
  for (const job of jobList) {
    const jobStatusText = String(job?.JobStatus || job?.status || '').toLowerCase();
    if (jobStatusText.includes('jam')) {
      return {
        ok: false,
        severity: 'critical',
        code: 'paper_jam',
        message: `คิวพิมพ์แจ้งกระดาษติด (${jobStatusText})`,
        spoolerJobs: jobList.length,
      };
    }
    if (jobStatusText.includes('paperout') || jobStatusText.includes('out of paper')) {
      return {
        ok: false,
        severity: 'critical',
        code: 'paper_out',
        message: `คิวพิมพ์แจ้งกระดาษหมด (${jobStatusText})`,
        spoolerJobs: jobList.length,
      };
    }
    if (
      jobStatusText.includes('error') ||
      jobStatusText.includes('offline') ||
      jobStatusText.includes('blocked')
    ) {
      return {
        ok: false,
        severity: 'error',
        code: 'spooler_stuck_job',
        message: `คิวพิมพ์ค้างในสถานะผิดปกติ (${jobStatusText})`,
        spoolerJobs: jobList.length,
      };
    }
    const submittedMs = job?.SubmittedTime ? Date.parse(job.SubmittedTime) : NaN;
    if (Number.isFinite(submittedMs) && nowMs - submittedMs > 120_000) {
      return {
        ok: false,
        severity: 'error',
        code: 'spooler_stuck_job',
        message: `มีคิวพิมพ์ค้างนานเกิน 2 นาที (${jobList.length} งาน)`,
        spoolerJobs: jobList.length,
      };
    }
  }

  return {
    ok: true,
    severity: 'info',
    code: 'ok',
    message: 'เครื่องพิมพ์พร้อมใช้งาน',
    spoolerJobs: jobList.length,
  };
}

export function createPrinter({
  defaultPrinterName = process.env.PRINTER_NAME || process.env.WINDOWS_PRINTER_NAME || '',
  dryRun = process.env.PRINT_DRY_RUN === 'true',
  stateDir = path.resolve(process.env.BRIDGE_DATA_DIR || './data/bridge'),
} = {}) {
  const statePath = path.join(stateDir, 'printer-state.json');

  function readPaperState() {
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      const rollCapacity = Math.max(10, Math.min(5000, Number(parsed.rollCapacity) || 400));
      const lowThreshold = Math.max(1, Math.min(rollCapacity, Number(parsed.lowThreshold) || 30));
      const remaining = Math.max(0, Math.min(rollCapacity, Number(parsed.remaining ?? rollCapacity)));
      const totalPrinted = Math.max(0, Number(parsed.totalPrinted) || 0);
      return {
        rollCapacity,
        lowThreshold,
        remaining,
        totalPrinted,
        lastResetAt: parsed.lastResetAt || null,
        isLow: remaining > 0 && remaining <= lowThreshold,
        isEmpty: remaining <= 0,
      };
    } catch {
      return {
        rollCapacity: 400,
        lowThreshold: 30,
        remaining: 400,
        totalPrinted: 0,
        lastResetAt: null,
        isLow: false,
        isEmpty: false,
      };
    }
  }

  function writePaperState(state) {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(
      statePath,
      JSON.stringify(
        {
          rollCapacity: state.rollCapacity,
          lowThreshold: state.lowThreshold,
          remaining: state.remaining,
          totalPrinted: state.totalPrinted,
          lastResetAt: state.lastResetAt,
        },
        null,
        2,
      ),
    );
  }

  function decrementPaper(copies = 1) {
    const count = Math.max(1, Number(copies) || 1);
    const cur = readPaperState();
    const next = {
      ...cur,
      remaining: Math.max(0, cur.remaining - count),
      totalPrinted: cur.totalPrinted + count,
    };
    writePaperState(next);
    return readPaperState();
  }

  function resetPaperRoll({ rollCapacity, lowThreshold } = {}) {
    const cur = readPaperState();
    const nextCap =
      rollCapacity !== undefined
        ? Math.max(10, Math.min(5000, Number(rollCapacity) || 400))
        : cur.rollCapacity;
    const nextLow =
      lowThreshold !== undefined
        ? Math.max(1, Math.min(nextCap, Number(lowThreshold) || 30))
        : Math.min(cur.lowThreshold, nextCap);
    const next = {
      rollCapacity: nextCap,
      lowThreshold: nextLow,
      remaining: nextCap,
      totalPrinted: cur.totalPrinted,
      lastResetAt: new Date().toISOString(),
    };
    writePaperState(next);
    return readPaperState();
  }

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

  async function inspectPrinterStatus(overridePrinterName = '') {
    const paper = readPaperState();
    const targetName = (overridePrinterName || defaultPrinterName || '').replace(/[`$"'\\]/g, '').trim();

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        printerName: targetName || 'Dry-Run Simulator',
        severity: paper.isEmpty ? 'warn' : paper.isLow ? 'warn' : 'info',
        code: paper.isEmpty ? 'paper_out' : paper.isLow ? 'paper_low' : 'ok',
        message: paper.isEmpty
          ? 'ตัวนับกระดาษถึง 0 แผ่น (Dry-Run)'
          : paper.isLow
            ? `กระดาษคงเหลือ ${paper.remaining}/${paper.rollCapacity} แผ่น`
            : 'Dry-Run พร้อมใช้งาน',
        spoolerJobs: 0,
        paper,
        checkedAt: new Date().toISOString(),
      };
    }

    if (process.platform !== 'win32') {
      return {
        ok: true,
        dryRun: false,
        printerName: targetName || 'default',
        severity: paper.isLow ? 'warn' : 'info',
        code: paper.isLow ? 'paper_low' : 'ok',
        message: 'เครื่องพิมพ์พร้อมใช้งาน (Non-Windows)',
        spoolerJobs: 0,
        paper,
        checkedAt: new Date().toISOString(),
      };
    }

    try {
      const psScript = [
        '$target = $env:PB_PRINTER_NAME;',
        '$printers = Get-CimInstance -ClassName Win32_Printer -ErrorAction SilentlyContinue;',
        '$p = if ($target) { $printers | Where-Object { $_.Name -eq $target } | Select-Object -First 1 } else { $printers | Where-Object { $_.Default -eq $true } | Select-Object -First 1 };',
        'if (-not $p) { [PSCustomObject]@{ found=$false; name=$target } | ConvertTo-Json -Compress; exit 0 }',
        '$jobs = @(Get-PrintJob -PrinterName $p.Name -ErrorAction SilentlyContinue | Select-Object Id, JobStatus, @{N="SubmittedTime";E={ if ($_.SubmittedTime) { $_.SubmittedTime.ToUniversalTime().ToString("o") } else { $null } }});',
        '[PSCustomObject]@{ found=$true; name=$p.Name; detectedErrorState=$p.DetectedErrorState; extendedDetectedErrorState=$p.ExtendedDetectedErrorState; printerStatus=$p.PrinterStatus; workOffline=[bool]$p.WorkOffline; jobs=$jobs } | ConvertTo-Json -Depth 4 -Compress;',
      ].join(' ');

      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        {
          timeout: 6500,
          env: { ...process.env, PB_PRINTER_NAME: targetName },
        },
      );

      const parsed = JSON.parse(String(stdout || '{}').trim() || '{}');
      if (!parsed.found) {
        return {
          ok: false,
          dryRun: false,
          printerName: targetName || '(default)',
          severity: 'error',
          code: 'printer_offline',
          message: `ไม่พบเครื่องพิมพ์ ${targetName || 'Default'} ในระบบ Windows`,
          spoolerJobs: 0,
          paper,
          checkedAt: new Date().toISOString(),
        };
      }

      const classified = classifyWindowsPrinterState({
        name: parsed.name,
        detectedErrorState: parsed.detectedErrorState,
        extendedDetectedErrorState: parsed.extendedDetectedErrorState,
        printerStatus: parsed.printerStatus,
        workOffline: parsed.workOffline,
        jobs: parsed.jobs,
      });

      // Layer local paper roll counter warning if hardware reported ok
      if (classified.code === 'ok' && paper.isEmpty) {
        return {
          ...classified,
          severity: 'warn',
          code: 'paper_out',
          message: `ตัวนับกระดาษในม้วนหมดแล้ว (0/${paper.rollCapacity} แผ่น) กรุณาเปลี่ยนม้วนและกดรีเซ็ต`,
          dryRun: false,
          printerName: parsed.name,
          paper,
          checkedAt: new Date().toISOString(),
        };
      }
      if (classified.code === 'ok' && paper.isLow) {
        return {
          ...classified,
          severity: 'warn',
          code: 'paper_low',
          message: `กระดาษในม้วนใกล้หมด (เหลือประมาณ ${paper.remaining}/${paper.rollCapacity} แผ่น)`,
          dryRun: false,
          printerName: parsed.name,
          paper,
          checkedAt: new Date().toISOString(),
        };
      }

      return {
        ...classified,
        dryRun: false,
        printerName: parsed.name,
        paper,
        checkedAt: new Date().toISOString(),
      };
    } catch (err) {
      return {
        ok: true,
        dryRun: false,
        printerName: targetName || 'default',
        severity: 'warn',
        code: 'ok',
        message: `ตรวจสอบสถานะ Spooler ไม่สำเร็จ: ${err.message}`,
        spoolerJobs: 0,
        paper,
        checkedAt: new Date().toISOString(),
      };
    }
  }

  async function clearPrintQueue(overridePrinterName = '') {
    const targetName = (overridePrinterName || defaultPrinterName || '').replace(/[`$"'\\]/g, '').trim();
    if (process.platform !== 'win32') {
      return { ok: true, cleared: 0, message: 'non_windows_noop' };
    }
    const psScript = [
      '$target = $env:PB_PRINTER_NAME;',
      'if (-not $target) { $p = Get-CimInstance Win32_Printer | Where-Object { $_.Default -eq $true } | Select-Object -First 1; $target = $p.Name }',
      'if (-not $target) { throw "printer_not_found" }',
      '$jobs = @(Get-PrintJob -PrinterName $target -ErrorAction SilentlyContinue);',
      'foreach ($j in $jobs) { Remove-PrintJob -InputObject $j -ErrorAction SilentlyContinue }',
      '[PSCustomObject]@{ ok=$true; printer=$target; cleared=$jobs.Count } | ConvertTo-Json -Compress;',
    ].join(' ');
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      {
        timeout: 10_000,
        env: { ...process.env, PB_PRINTER_NAME: targetName },
      },
    );
    return JSON.parse(String(stdout || '{"ok":true,"cleared":0}').trim());
  }

  async function printComposite({ dataUrl, copies = 1, printerName = '', paperProfile = '4x6' }) {
    const safeCopies = Math.max(1, Math.min(20, Number(copies) || 1));
    const targetPrinter = (printerName || defaultPrinterName || '').replace(/[`$"'\\]/g, '').trim();
    const { ext, buffer } = decodeDataUrl(dataUrl);

    if (dryRun) {
      const paper = decrementPaper(safeCopies);
      console.log(
        JSON.stringify({
          event: 'print_dry_run',
          copies: safeCopies,
          printerName: targetPrinter || 'default',
          paperProfile,
          bytes: buffer.length,
          paperRemaining: paper.remaining,
        }),
      );
      return { status: 'printed', dryRun: true, copies: safeCopies, paper };
    }

    const tmpFile = path.join(os.tmpdir(), `pb-print-${crypto.randomBytes(6).toString('hex')}.${ext}`);
    fs.writeFileSync(tmpFile, buffer);

    try {
      if (process.platform === 'win32') {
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
        const paper = decrementPaper(safeCopies);
        return { status: 'printed', copies: safeCopies, printerName: targetPrinter || 'default', paper };
      }

      if (targetPrinter) {
        await execFileAsync('lp', ['-d', targetPrinter, '-n', String(safeCopies), tmpFile], {
          timeout: 20_000,
        });
        const paper = decrementPaper(safeCopies);
        return { status: 'printed', copies: safeCopies, printerName: targetPrinter, paper };
      }

      return {
        status: 'skipped',
        reason: 'non_windows_no_printer_configured',
        copies: safeCopies,
        paper: readPaperState(),
      };
    } finally {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // ignore cleanup error
      }
    }
  }

  return {
    isConfigured,
    listPrinters,
    inspectPrinterStatus,
    clearPrintQueue,
    getPaperState: readPaperState,
    decrementPaper,
    resetPaperRoll,
    printComposite,
  };
}
