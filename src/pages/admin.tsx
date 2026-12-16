import { useEffect, useState } from "react";
import Head from "next/head";
import Link from "next/link";
import { useRouter } from "next/router";
import { Shield, ArrowLeft, Users, Utensils, Dumbbell, Package } from "lucide-react";

type Overview = {
  admin: { email: string };
  stats: { users: number; foodEntries: number; workouts: number; products: number };
  users: Array<{
    id: string;
    email: string;
    name: string;
    createdAt: string;
    timezone: string;
  }>;
  whitelist: string[];
};

export default function AdminPage() {
  const router = useRouter();
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    let redirected = false;
    (async () => {
      try {
        const res = await fetch("/api/admin/overview", { credentials: "same-origin" });
        if (res.status === 401) {
          redirected = true;
          void router.replace("/login");
          return;
        }
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(
            res.status === 403
              ? "You don't have access to the admin panel."
              : (body as { error?: string })?.error || `Request failed (${res.status})`,
          );
        }
        if (!cancelled) setData(body as Overview);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : "Failed to load admin panel");
      } finally {
        if (!cancelled && !redirected) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [router]);

  return (
    <>
      <Head>
        <title>Admin — rationd</title>
      </Head>
      <main className="mx-auto min-h-safe max-w-3xl px-3 pb-8 pt-3">
        <div className="mb-3 flex items-center justify-between gap-2">
          <Link href="/?tab=settings" className="btn btn-ghost inline-flex items-center gap-1.5 text-2xs">
            <ArrowLeft size={14} aria-hidden="true" />
            Back to settings
          </Link>
          <span className="inline-flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-wider text-ink-dim">
            <Shield size={14} aria-hidden="true" className="text-accent" />
            Admin panel
          </span>
        </div>

        <div className="panel overflow-hidden">
          <div className="border-b px-3 py-2" style={{ borderColor: "var(--line)", background: "var(--panel-2)" }}>
            <h1 className="text-xs font-semibold uppercase tracking-widest text-ink">Overview</h1>
            <p className="mt-0.5 text-2xs text-ink-faint">
              Restricted access. Whitelist-managed (email-based).
            </p>
          </div>

          <div className="p-3">
            {loading && <p className="text-xs text-ink-dim">Loading admin data…</p>}
            {error && !loading && (
              <p className="rounded border px-2.5 py-2 text-xs text-over" style={{ borderColor: "color-mix(in srgb, var(--over) 35%, transparent)", background: "color-mix(in srgb, var(--over) 8%, transparent)" }}>
                {error}
              </p>
            )}

            {data && !loading && (
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <Stat icon={<Users size={14} aria-hidden="true" />} label="Users" value={data.stats.users} />
                  <Stat icon={<Utensils size={14} aria-hidden="true" />} label="Food entries" value={data.stats.foodEntries} />
                  <Stat icon={<Dumbbell size={14} aria-hidden="true" />} label="Workouts" value={data.stats.workouts} />
                  <Stat icon={<Package size={14} aria-hidden="true" />} label="Products" value={data.stats.products} />
                </div>

                <section className="border-t pt-3" style={{ borderColor: "var(--line-soft)" }}>
                  <h2 className="text-2xs font-semibold uppercase tracking-wider text-ink-dim">Admin access whitelist</h2>
                  <p className="mt-1 text-2xs text-ink-faint">
                    For now this is configured via env (<code className="text-ink-dim">ADMIN_EMAILS</code>). Only these emails can open this page/API.
                  </p>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {data.whitelist.map((email) => (
                      <span
                        key={email}
                        className="inline-flex items-center rounded border px-2 py-1 text-2xs text-ink-dim"
                        style={{ borderColor: "var(--line)", background: "var(--panel-2)" }}
                      >
                        {email}
                      </span>
                    ))}
                  </div>
                </section>

                <section className="border-t pt-3" style={{ borderColor: "var(--line-soft)" }}>
                  <div className="flex items-baseline justify-between gap-2">
                    <h2 className="text-2xs font-semibold uppercase tracking-wider text-ink-dim">Recent users</h2>
                    <span className="num text-2xs text-ink-faint">showing up to 50</span>
                  </div>
                  <div className="mt-2 overflow-x-auto">
                    <table className="w-full min-w-[560px] border-collapse text-left text-2xs">
                      <thead>
                        <tr className="text-ink-faint" style={{ borderBottom: "1px solid var(--line)" }}>
                          <th className="py-1.5 pr-2 font-medium">Email</th>
                          <th className="py-1.5 pr-2 font-medium">Name</th>
                          <th className="py-1.5 pr-2 font-medium">Timezone</th>
                          <th className="py-1.5 pr-2 font-medium">Created</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.users.length === 0 && (
                          <tr>
                            <td colSpan={4} className="py-2 text-ink-faint">No users yet.</td>
                          </tr>
                        )}
                        {data.users.map((u) => (
                          <tr key={u.id} style={{ borderBottom: "1px solid var(--line-soft)" }}>
                            <td className="py-1.5 pr-2 text-ink-dim">
                              {u.email}
                              {u.email.toLowerCase() === data.admin.email.toLowerCase() ? (
                                <span className="ml-1.5 rounded px-1 py-0.5 text-[10px] uppercase tracking-wider text-accent" style={{ background: "color-mix(in srgb, var(--accent) 10%, transparent)" }}>
                                  you
                                </span>
                              ) : null}
                            </td>
                            <td className="py-1.5 pr-2 text-ink-faint">{u.name || "—"}</td>
                            <td className="py-1.5 pr-2 num text-ink-faint">{u.timezone}</td>
                            <td className="py-1.5 pr-2 num text-ink-faint">{formatDate(u.createdAt)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              </div>
            )}
          </div>
        </div>
      </main>
    </>
  );
}

function Stat({ icon, label, value }: { icon: React.ReactNode; label: string; value: number }) {
  return (
    <div className="rounded border px-2.5 py-2" style={{ borderColor: "var(--line)", background: "var(--panel-2)" }}>
      <div className="flex items-center gap-1.5 text-ink-faint">
        {icon}
        <span className="text-2xs uppercase tracking-wider">{label}</span>
      </div>
      <div className="num mt-1 text-lg font-semibold text-ink">{value}</div>
    </div>
  );
}

function formatDate(value: string): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric" });
}
