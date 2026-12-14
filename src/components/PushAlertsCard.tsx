"use client";

import { useEffect, useState } from "react";
import { Bell, BellOff, Send } from "lucide-react";
import type { PushConfigResponse } from "@/lib/api-client";
import { api } from "@/lib/api-client";
import {
  disablePushAlerts,
  enablePushAlerts,
  getNotificationPermission,
  isPushSupported,
  setPushAlertsEnabledHint,
} from "@/lib/push-client";
import { getIsIOS, getIsInstalled } from "@/lib/pwa-install";
import { useToast } from "@/components/Toast";

export default function PushAlertsCard() {
  const toast = useToast();
  const [loading, setLoading] = useState(true);
  const [config, setConfig] = useState<PushConfigResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [supported] = useState(() => isPushSupported());
  const [permission, setPermission] = useState<NotificationPermission>(() =>
    getNotificationPermission(),
  );
  const [iosNeedsInstall] = useState(() => getIsIOS() && !getIsInstalled());

  useEffect(() => {
    let cancelled = false;
    api
      .getPushConfig()
      .then((res) => {
        if (cancelled) return;
        setConfig(res);
        setPushAlertsEnabledHint(res.subscribed);
        setPermission(getNotificationPermission());
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function onEnable() {
    setError(null);
    setBusy(true);
    try {
      const next = await enablePushAlerts(config);
      setConfig(next);
      setPermission(getNotificationPermission());
      toast("Lock-screen timer alerts enabled");
    } catch (err) {
      setPermission(getNotificationPermission());
      setError(err instanceof Error ? err.message : "Could not enable timer alerts");
    } finally {
      setBusy(false);
    }
  }

  async function onDisable() {
    setError(null);
    setBusy(true);
    try {
      const next = await disablePushAlerts();
      setConfig(next);
      toast("Timer alerts disabled", "info");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not disable timer alerts");
    } finally {
      setBusy(false);
    }
  }

  async function onSendTest() {
    setError(null);
    setTesting(true);
    try {
      const res = await api.sendTestPush();
      if (res.delivered > 0) {
        toast("Test alert sent — lock screen or notification tray should chime");
      } else {
        setError("Push service did not accept the alert — try disabling and re-enabling alerts.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send test alert");
    } finally {
      setTesting(false);
    }
  }

  const blocked = permission === "denied";
  const configured = config?.configured ?? false;
  const subscribed = config?.subscribed ?? false;

  return (
    <section className="panel mb-2 p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          {subscribed ? (
            <Bell size={13} className="text-accent" aria-hidden="true" />
          ) : (
            <BellOff size={13} className="text-ink-faint" aria-hidden="true" />
          )}
          <h2 className="text-2xs font-semibold uppercase tracking-wider text-ink-dim">
            Rest Timer Alerts
          </h2>
        </div>

        {loading ? (
          <span className="text-2xs text-ink-faint">Checking…</span>
        ) : !configured ? (
          <span className="text-2xs text-ink-faint">VAPID not set</span>
        ) : iosNeedsInstall ? (
          <span className="text-2xs text-ink-faint">Install PWA first</span>
        ) : !supported ? (
          <span className="text-2xs text-ink-faint">Unsupported browser</span>
        ) : blocked ? (
          <span className="text-2xs text-over">Blocked in browser</span>
        ) : subscribed ? (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={onSendTest}
              disabled={testing || busy}
              className="btn btn-ghost inline-flex items-center gap-1 text-2xs"
            >
              <Send size={11} aria-hidden="true" />
              {testing ? "Sending…" : "Test"}
            </button>
            <button
              type="button"
              onClick={onDisable}
              disabled={busy}
              className="btn btn-ghost text-2xs"
            >
              {busy ? "Updating…" : "Disable"}
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={onEnable}
            disabled={busy}
            className="btn btn-primary shrink-0 text-2xs"
          >
            {busy ? "Enabling…" : "Enable"}
          </button>
        )}
      </div>

      <p className="mt-1.5 text-2xs text-ink-faint">
        {iosNeedsInstall
          ? "Add rationd to your iPhone/iPad Home Screen first, then reopen it from the icon to enable lock-screen push alerts."
          : !configured
            ? "Screen stays awake while resting in the foreground. Add VAPID keys on the server for lock-screen push notifications."
            : blocked
              ? "Notifications are blocked for this site. Re-enable permission in browser or iOS Settings, then reload."
              : subscribed
                ? `Lock-screen push notifications active (${config?.deliveryMode === "aws" ? "AWS EventBridge Scheduler" : config?.deliveryMode === "local" ? "self-hosted timer" : config?.deliveryMode === "qstash" ? "QStash scheduler" : "external dispatcher"}) + Screen Wake Lock while resting.`
                : "Get a lock-screen chime when a workout rest timer ends, even if you leave the app or lock your phone."}
      </p>

      {error && (
        <p role="alert" className="mt-1.5 text-2xs text-over">
          {error}
        </p>
      )}
    </section>
  );
}
