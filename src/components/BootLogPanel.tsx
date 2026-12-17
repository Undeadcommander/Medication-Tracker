// TEMP_BOOT_LOG: Temporary standalone startup-log viewer rendered inside AccountMenu.
// Delete this file (and its 1-line import/JSX in AccountMenu.tsx) after iOS startup diagnosis.
import { useEffect, useRef, useState } from 'react';
import {
  BOOT_BUILD_ID,
  bootLogCount,
  canAutoSendBootLog,
  clearBootLog,
  formatBootLog,
  isBootLogAutoSendEnabled,
  isBootLogBadgeEnabled,
  onBootLogUpdate,
  setBootLogAutoSendEnabled,
  setBootLogBadgeEnabled,
  uploadRecentBootLogs,
} from '../lib/bootTiming';

export function BootLogPanel() {
  const [perfReport, setPerfReport] = useState<string | null>(null);
  const [count, setCount] = useState(() => bootLogCount());
  const [autoSend, setAutoSend] = useState(() => isBootLogAutoSendEnabled());
  const [badgeOn, setBadgeOn] = useState(() => isBootLogBadgeEnabled());
  const [sendStatus, setSendStatus] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sendTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sharingRef = useRef(false);

  const openRef = useRef(false);
  openRef.current = perfReport !== null;

  useEffect(() => {
    const off = onBootLogUpdate(() => {
      setCount(bootLogCount());
      setAutoSend(isBootLogAutoSendEnabled());
      setBadgeOn(isBootLogBadgeEnabled());
      if (openRef.current) setPerfReport(formatBootLog());
    });
    return () => {
      off();
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (sendTimerRef.current) clearTimeout(sendTimerRef.current);
    };
  }, []);

  const flashSendStatus = (msg: string) => {
    setSendStatus(msg);
    if (sendTimerRef.current) clearTimeout(sendTimerRef.current);
    sendTimerRef.current = setTimeout(() => setSendStatus(null), 2200);
  };

  const toggleAutoSend = () => {
    const next = !autoSend;
    setBootLogAutoSendEnabled(next);
    setAutoSend(next);
    if (next) flashSendStatus('Auto-send on');
  };

  const sendNow = () => {
    flashSendStatus('Sending…');
    void uploadRecentBootLogs(10).then(({ sent, failed }) => {
      flashSendStatus(sent > 0 ? `Sent ${sent}` : failed > 0 ? 'Not sent' : 'Up to date');
    });
  };

  const toggleBadge = () => {
    const next = !badgeOn;
    setBootLogBadgeEnabled(next);
    setBadgeOn(next);
  };

  const togglePerf = () => {
    setCopied(false);
    if (perfReport === null) {
      const next = formatBootLog();
      setCount(bootLogCount());
      setPerfReport(next);
    } else {
      setPerfReport(null);
    }
  };

  const clearPerf = () => {
    clearBootLog({ keepLogging: true });
    setCopied(false);
    setCount(bootLogCount());
    setPerfReport(formatBootLog());
  };

  const shareOrSavePerf = () => {
    if (!perfReport || sharingRef.current) return;
    const filename = `dosely-startup-log-${new Date().toISOString().slice(0, 10)}.txt`;
    const download = () => {
      try {
        const blob = new Blob([perfReport], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch {
        /* ignore */
      }
    };
    try {
      if (typeof File === 'function' && typeof navigator.share === 'function') {
        const file = new File([perfReport], filename, { type: 'text/plain' });
        if (!navigator.canShare || navigator.canShare({ files: [file] })) {
          sharingRef.current = true;
          // Do not fall back to a blob: download on share() rejection (e.g. user cancel or
          // InvalidStateError), which would navigate an iOS Home Screen app to a dead-end preview.
          void navigator
            .share({ files: [file], title: 'Dosely startup log' })
            .catch(() => {})
            .finally(() => {
              sharingRef.current = false;
            });
          return;
        }
      }
    } catch {
      /* fall through to desktop download when file sharing isn't supported */
    }
    download();
  };

  const copyPerf = () => {
    if (!perfReport) return;
    const mark = () => {
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1800);
    };
    const fallback = () => {
      try {
        const ta = document.createElement('textarea');
        ta.value = perfReport;
        ta.readOnly = true;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, perfReport.length);
        if (document.execCommand('copy')) mark();
        document.body.removeChild(ta);
      } catch {
        /* user can still select the <pre> */
      }
    };
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(perfReport).then(mark, fallback);
    } else {
      fallback();
    }
  };

  return (
    <div className="account-perf-wrap">
      <button
        type="button"
        className="account-item account-perf-toggle muted"
        aria-expanded={perfReport !== null}
        onClick={togglePerf}
      >
        ⏱ Startup log ({count}) · {BOOT_BUILD_ID}
      </button>
      {perfReport !== null && (
        <div className="account-perf">
          <div className="account-perf-toggles">
            {canAutoSendBootLog() && (
              <button
                type="button"
                className={`btn btn-sm ${autoSend ? 'btn-primary' : 'btn-ghost'}`}
                aria-pressed={autoSend}
                onClick={toggleAutoSend}
              >
                Auto-send: {autoSend ? 'On' : 'Off'}
              </button>
            )}
            <button
              type="button"
              className={`btn btn-sm ${badgeOn ? 'btn-primary' : 'btn-ghost'}`}
              aria-pressed={badgeOn}
              onClick={toggleBadge}
            >
              Timer badge: {badgeOn ? 'On' : 'Off'}
            </button>
            {autoSend && canAutoSendBootLog() && (
              <button type="button" className="btn btn-sm btn-ghost" onClick={sendNow}>
                {sendStatus || 'Send now'}
              </button>
            )}
          </div>
          <pre className="account-perf-code">{perfReport}</pre>
          <div className="account-perf-actions">
            <button type="button" className="btn btn-sm btn-ghost" onClick={clearPerf}>
              Clear
            </button>
            <button type="button" className="btn btn-sm" onClick={shareOrSavePerf}>
              Save .txt
            </button>
            <button type="button" className="btn btn-sm btn-primary" onClick={copyPerf}>
              {copied ? 'Copied' : 'Copy all'}
            </button>
          </div>
          <span className="visually-hidden" role="status" aria-live="polite">
            {copied ? 'Startup log copied to clipboard' : ''}
          </span>
        </div>
      )}
    </div>
  );
}
