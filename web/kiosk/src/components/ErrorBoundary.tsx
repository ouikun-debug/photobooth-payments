import { Component, type ErrorInfo, type ReactNode } from 'react';
import { reportKioskEvent } from '../utils/telemetry';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<Props, State> {
  private resetTimer: number | null = null;

  constructor(props: Props) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, message: error?.message || 'เกิดข้อผิดพลาดที่ไม่คาดคิด' };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    reportKioskEvent({
      category: 'kiosk_ui',
      severity: 'critical',
      code: 'kiosk_crash',
      message: `${error?.name || 'Error'}: ${error?.message || 'render_crash'}`.slice(0, 500),
      metadata: {
        componentStack: String(info.componentStack || '').slice(0, 800),
      },
    });
    if (this.resetTimer) window.clearTimeout(this.resetTimer);
    this.resetTimer = window.setTimeout(() => {
      window.location.reload();
    }, 15_000);
  }

  componentWillUnmount() {
    if (this.resetTimer) window.clearTimeout(this.resetTimer);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          style={{
            minHeight: '100vh',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 16,
            padding: 32,
            background: '#0f172a',
            color: '#f8fafc',
            textAlign: 'center',
            fontFamily: 'system-ui, sans-serif',
          }}
        >
          <h1 style={{ margin: 0, fontSize: 30 }}>ขออภัย หน้าจอเกิดข้อผิดพลาดชั่วคราว</h1>
          <p style={{ margin: 0, opacity: 0.8, maxWidth: 520 }}>
            ระบบได้บันทึก Log ปัญหานี้ให้ทีมงานแล้ว และจะรีเซ็ตกลับหน้าแรกอัตโนมัติใน 15 วินาที
          </p>
          <div style={{ fontSize: 13, opacity: 0.6 }}>{this.state.message}</div>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              marginTop: 8,
              padding: '14px 28px',
              borderRadius: 12,
              border: 'none',
              background: '#38bdf8',
              color: '#0f172a',
              fontSize: 18,
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            กลับหน้าแรกทันที
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
