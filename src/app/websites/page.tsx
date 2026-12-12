import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth";
import { getWebsites } from "@/lib/dev-queries";
import { saveClientWebsiteInfo, toggleAmcCheck } from "@/app/dev-actions";
import { DEV_ROLES, DEV_LEADS } from "@/lib/dev-work";
import { DEV_PLATFORMS } from "@/lib/domain";
import { todayIST } from "@/lib/india-date";
import { AlertTriangle, CheckSquare, Square, ExternalLink } from "lucide-react";

export const dynamic = "force-dynamic";

const PLATFORMS = Object.entries(DEV_PLATFORMS).map(([k, v]) => [k, v.label] as const);

// Dev team → Websites: every client website (domain, hosting, platform, expiry), expiry alerts
// 30 days ahead, and the monthly maintenance (AMC) checks. No passwords are kept here.
export default async function WebsitesPage({ searchParams }: { searchParams: Promise<{ [k: string]: string | string[] | undefined }> }) {
  const me = await getCurrentUser();
  if (!me) redirect("/login");
  if (!DEV_ROLES.includes(me.role) && !DEV_LEADS.includes(me.role)) redirect("/");
  const canEdit = DEV_LEADS.includes(me.role);
  const sp = await searchParams;
  const tab = sp.tab === "amc" ? "amc" : "sites";
  const thisMonth = todayIST().slice(0, 7);
  const month = typeof sp.month === "string" && /^\d{4}-\d{2}$/.test(sp.month) ? sp.month : thisMonth;
  const q = typeof sp.q === "string" ? sp.q.trim().toLowerCase() : "";
  const { sites, others, expiring, amc, amcDone } = await getWebsites(month);
  const shown = sites.filter((c) => !q || c.name.toLowerCase().includes(q) || c.websiteName.toLowerCase().includes(q) || c.websiteDomain.toLowerCase().includes(q));
  const months = Array.from({ length: 6 }, (_, i) => { const d = new Date(Date.UTC(+thisMonth.slice(0, 4), +thisMonth.slice(5) - 1 - i, 1)); return d.toISOString().slice(0, 7); });

  return (
    <div className="space-y-5">
      <div>
        <span className="eyebrow">Developer Team</span>
        <h1 className="mt-1.5 text-[26px] font-extrabold tracking-tight">Client websites</h1>
        <p className="mt-1 text-sm text-[var(--muted)]">Domain, hosting, platform and expiry of every client website, and the monthly maintenance (AMC) checks. Passwords are not stored here.</p>
      </div>

      <div className="flex gap-2">
        <a href="/websites" className={`rounded-full px-3.5 py-1.5 text-[13px] font-semibold ${tab === "sites" ? "bg-[var(--violet)] text-white" : "border border-[var(--line-2)] bg-[var(--surface)] text-[var(--ink-2)]"}`}>Websites · {sites.length}</a>
        <a href={`/websites?tab=amc&month=${month}`} className={`rounded-full px-3.5 py-1.5 text-[13px] font-semibold ${tab === "amc" ? "bg-[var(--violet)] text-white" : "border border-[var(--line-2)] bg-[var(--surface)] text-[var(--ink-2)]"}`}>Maintenance (AMC) · {amc.length}</a>
      </div>

      {expiring.length > 0 && (
        <div className="card card-pad" style={{ borderColor: "color-mix(in srgb, var(--amber) 35%, white)", background: "color-mix(in srgb, var(--amber) 5%, white)" }}>
          <div className="flex items-center gap-2"><AlertTriangle size={16} className="text-[var(--amber)]" /><h2 className="text-[14.5px] font-bold">Expiring in the next 30 days</h2><span className="text-[12px] text-[var(--muted)]">{expiring.length}</span></div>
          <div className="mt-3 flex flex-wrap gap-2">
            {expiring.map((c) => (
              <span key={c.id} className="inline-flex items-center gap-2 rounded-full border border-[var(--line-2)] bg-[var(--surface)] px-3 py-1.5 text-[12.5px] font-semibold">
                <span className="h-2 w-2 rounded-full" style={{ background: (c.daysLeft ?? 0) < 0 ? "var(--rose)" : "var(--amber)" }} />
                {c.name} <span className="tnum text-[var(--muted)]">{c.websiteExpiryDate} · {(c.daysLeft ?? 0) < 0 ? `expired ${Math.abs(c.daysLeft ?? 0)}d ago` : `${c.daysLeft}d left`}</span>
              </span>
            ))}
          </div>
        </div>
      )}

      {tab === "sites" ? (
        <>
          <form className="flex gap-2">
            <input name="q" defaultValue={q} placeholder="Search client or domain…" className="input !h-10 w-[260px] !text-[13px]" />
            <button className="btn btn-ghost btn-sm">Search</button>
          </form>
          <div className="space-y-3">
            {shown.map((c) => (
              <form key={c.id} action={saveClientWebsiteInfo} className="card card-pad">
                <input type="hidden" name="clientId" value={c.id} />
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-[14.5px] font-bold">{c.name} <span className="font-medium text-[var(--muted)]">· {c.code}</span></div>
                  <div className="flex items-center gap-2 text-[12px]">
                    {c.websiteName && <a href={c.websiteName.startsWith("http") ? c.websiteName : `https://${c.websiteName}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-semibold text-[var(--violet)]"><ExternalLink size={12} /> Open site</a>}
                    {c.daysLeft !== null && <span className="badge" style={{ background: `color-mix(in srgb, var(--${c.daysLeft < 0 ? "rose" : c.daysLeft <= 30 ? "amber" : "emerald"}) 12%, white)`, color: `var(--${c.daysLeft < 0 ? "rose" : c.daysLeft <= 30 ? "amber" : "emerald"})` }}>{c.daysLeft < 0 ? `Expired ${Math.abs(c.daysLeft)}d ago` : `${c.daysLeft}d to expiry`}</span>}
                    {c.amc && <span className="badge badge-violet">AMC</span>}
                  </div>
                </div>
                <fieldset disabled={!canEdit} className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-6 lg:items-end">
                  <Field label="Website URL" name="websiteName" value={c.websiteName} placeholder="https://…" />
                  <Field label="Domain" name="websiteDomain" value={c.websiteDomain} placeholder="example.com" />
                  <label className="block"><span className="eyebrow">Platform</span>
                    <select name="websitePlatform" defaultValue={c.websitePlatform} className="select mt-1 !h-9 !text-[13px] !py-0">
                      <option value="">—</option>
                      {PLATFORMS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                    </select>
                  </label>
                  <Field label="Hosting" name="websiteHosting" value={c.websiteHosting} placeholder="e.g. Hostinger" />
                  <label className="block"><span className="eyebrow">Expiry date</span><input type="date" name="websiteExpiryDate" defaultValue={c.websiteExpiryDate} className="input mt-1 !h-9 !text-[13px] !py-0" /></label>
                  <div className="flex items-center gap-3">
                    <label className="inline-flex items-center gap-1.5 text-[13px] font-semibold"><input type="checkbox" name="amc" defaultChecked={c.amc} className="accent-[var(--violet)]" /> AMC</label>
                    {canEdit && <button className="btn btn-violet btn-sm">Save</button>}
                  </div>
                </fieldset>
              </form>
            ))}
            {shown.length === 0 && <div className="card card-pad text-center text-sm text-[var(--muted)]">No websites yet{canEdit ? " — add one below." : "."}</div>}
          </div>

          {canEdit && others.length > 0 && (
            <form action={saveClientWebsiteInfo} className="card card-pad">
              <h2 className="text-[14.5px] font-bold">Add a client website</h2>
              <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-7 lg:items-end">
                <label className="block lg:col-span-2"><span className="eyebrow">Client *</span>
                  <select name="clientId" required defaultValue="" className="select mt-1 !h-9 !text-[13px] !py-0">
                    <option value="" disabled>Pick a client…</option>
                    {others.map((c) => <option key={c.id} value={c.id}>{c.name} · {c.code}</option>)}
                  </select>
                </label>
                <Field label="Website URL" name="websiteName" value="" placeholder="https://…" />
                <Field label="Domain" name="websiteDomain" value="" placeholder="example.com" />
                <label className="block"><span className="eyebrow">Platform</span>
                  <select name="websitePlatform" defaultValue="" className="select mt-1 !h-9 !text-[13px] !py-0">
                    <option value="">—</option>
                    {PLATFORMS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                  </select>
                </label>
                <Field label="Hosting" name="websiteHosting" value="" placeholder="e.g. Hostinger" />
                <label className="block"><span className="eyebrow">Expiry date</span><input type="date" name="websiteExpiryDate" className="input mt-1 !h-9 !text-[13px] !py-0" /></label>
              </div>
              <div className="mt-3 flex items-center gap-3">
                <label className="inline-flex items-center gap-1.5 text-[13px] font-semibold"><input type="checkbox" name="amc" className="accent-[var(--violet)]" /> On monthly maintenance (AMC)</label>
                <button className="btn btn-violet btn-sm">Add website</button>
              </div>
            </form>
          )}
        </>
      ) : (
        <div className="card !p-0 overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--line)] px-5 py-4">
            <div>
              <h2 className="text-[15px] font-bold">Monthly maintenance · {amcDone}/{amc.length} fully done</h2>
              <p className="mt-0.5 text-[12.5px] text-[var(--muted)]">Tick each check once it is done for the month. Mark a website as AMC on the Websites tab.</p>
            </div>
            <form className="flex items-center gap-2">
              <input type="hidden" name="tab" value="amc" />
              <select name="month" defaultValue={month} className="select !h-9 !w-auto !text-[13px] !py-0">{months.map((m) => <option key={m} value={m}>{m}</option>)}</select>
              <button className="btn btn-ghost btn-sm">Show</button>
            </form>
          </div>
          <div className="overflow-x-auto scroll-thin">
            <table className="w-full min-w-[640px] text-left">
              <thead><tr className="border-b border-[var(--line)]">{["Client", "Website", "Updates", "Backup", "Security check", "By"].map((h) => <th key={h} className="th px-5 py-2.5">{h}</th>)}</tr></thead>
              <tbody>
                {amc.map((c) => (
                  <tr key={c.id} className="border-b border-[var(--line)] last:border-0">
                    <td className="px-5 py-3 text-[13.5px] font-semibold">{c.name}</td>
                    <td className="px-5 py-3 text-[12.5px] text-[var(--muted)]">{c.websiteDomain || c.websiteName || "—"}</td>
                    {(["updates", "backup", "security"] as const).map((f) => (
                      <td key={f} className="px-5 py-3">
                        <form action={toggleAmcCheck}>
                          <input type="hidden" name="clientId" value={c.id} /><input type="hidden" name="month" value={month} /><input type="hidden" name="field" value={f} />
                          <button title={c.check[f] ? "Done — click to undo" : "Mark done"}>{c.check[f] ? <CheckSquare size={18} className="text-[var(--emerald)]" /> : <Square size={18} className="text-[var(--faint)]" />}</button>
                        </form>
                      </td>
                    ))}
                    <td className="px-5 py-3 text-[12px] text-[var(--muted)]">{c.check.by || "—"}</td>
                  </tr>
                ))}
                {amc.length === 0 && <tr><td colSpan={6} className="px-5 py-10 text-center text-sm text-[var(--muted)]">No AMC websites yet — tick “AMC” on a website in the Websites tab.</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

function Field({ label, name, value, placeholder }: { label: string; name: string; value: string; placeholder: string }) {
  return <label className="block"><span className="eyebrow">{label}</span><input name={name} defaultValue={value} placeholder={placeholder} className="input mt-1 !h-9 !text-[13px] !py-0" /></label>;
}
