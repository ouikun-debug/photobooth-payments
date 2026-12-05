import nodemailer from 'nodemailer';

function escapeHtml(str) {
  return String(str ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[c],
  );
}

export function buildDownloadEmailHtml({
  brandName,
  downloadUrl,
  primaryColor = '#0ea5e9',
  footerText = '',
}) {
  const safeBrand = escapeHtml(brandName || 'Photo Booth Studio');
  const safeUrl = escapeHtml(downloadUrl);
  const safeColor = /^#[0-9a-fA-F]{3,8}$/.test(primaryColor) ? primaryColor : '#0ea5e9';
  const safeFooter = escapeHtml(footerText || 'ขอบคุณที่ใช้บริการ');

  return `<!doctype html>
<html lang="th">
<body style="margin:0;padding:24px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#0f172a;">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;padding:28px;">
    <h1 style="margin:0 0 12px;font-size:22px;color:#0f172a;">${safeBrand}</h1>
    <p style="margin:0 0 20px;line-height:1.6;color:#334155;">รูปถ่ายและไฟล์ GIF จากตู้ถ่ายรูปของคุณพร้อมให้ดาวน์โหลดแล้ว กดปุ่มด้านล่างเพื่อเปิดหน้าดาวน์โหลด:</p>
    <p style="margin:0 0 24px;">
      <a href="${safeUrl}" style="display:inline-block;padding:12px 22px;background:${safeColor};color:#ffffff;text-decoration:none;border-radius:10px;font-weight:600;">ดาวน์โหลดรูปถ่ายของคุณ</a>
    </p>
    <p style="margin:0 0 8px;font-size:12px;color:#64748b;word-break:break-all;">หรือเปิดลิงก์นี้: ${safeUrl}</p>
    <hr style="border:0;border-top:1px solid #e2e8f0;margin:20px 0;" />
    <p style="margin:0;font-size:12px;color:#64748b;">${safeFooter}</p>
  </div>
</body>
</html>`;
}

export function createMailer({ smtpUrl, resendApiKey, emailFrom } = {}) {
  const from = emailFrom || 'Photo Booth <no-reply@example.com>';
  let transporter = null;

  if (smtpUrl) {
    transporter = nodemailer.createTransport(smtpUrl);
  }

  const isConfigured = Boolean(resendApiKey || transporter);

  async function sendDownloadEmail({ to, brandName, downloadUrl, primaryColor, footerText }) {
    if (!isConfigured) {
      throw Object.assign(new Error('email_not_configured'), { status: 503 });
    }
    const subject = `รูปถ่ายของคุณจาก ${brandName || 'Photo Booth Studio'}`;
    const html = buildDownloadEmailHtml({ brandName, downloadUrl, primaryColor, footerText });

    if (resendApiKey) {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ from, to: [to], subject, html }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Resend API ${res.status}: ${text.slice(0, 200)}`);
      }
      return { provider: 'resend' };
    }

    await transporter.sendMail({ from, to, subject, html });
    return { provider: 'smtp' };
  }

  function close() {
    if (transporter && typeof transporter.close === 'function') {
      transporter.close();
    }
  }

  return { isConfigured, sendDownloadEmail, close };
}
