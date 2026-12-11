import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth";
import { getDevReport } from "@/lib/dev-queries";
import { DEV_LEADS } from "@/lib/dev-work";
import { todayIST } from "@/lib/india-date";

export const dynamic = "force-dynamic";

// Monthly dev report (Super Admin / Sub Admin / Dev Head): projects that went live in the month,
// on time vs late against their due date, and what each developer delivered.
export default async function DevReportPage({ searchParams }: { searchParams: Promise<{ [k: string]: string | string[] | undefined }> }) {
  const me = await getCurrentUser();
  if (!me) redirect("/login");
  if (!DEV_LEADS.includes(me.role)) redirect("/");
  const sp = await searchParams;
  const thisMonth = todayIST().slice(0, 7);
  const month = typeof sp.month === "string" && /^\d{4}-\d{2}$/.test(sp.month) ? sp.month : thisMonth;
  const months = Array.from({ length: 12 }, (_, i) => { const d = new Date(Date.UTC(+thisMonth.slice(0, 4), +thisMonth.slice(5) - 1 - i, 1)); return d.toISOString().slice(0, 7); });
  const label = (m: string) => new Date(m + "-01T00:00:00Z").toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });
  const r = await getDevReport(month);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <span className="eyebrow">Developer Team</span>
          <h1 className="mt-1.5 text-[26px] font-extrabold tracking-tight">Monthly dev report · {label(month)}</h1>
          <p className="mt-1 text-sm text-[var(--muted)]">Projects that went live this month, on time or late against their due date, and what each developer delivered.</p>
        </div>
        <form className="flex items-center gap-2">
          <select name="month" defaultValue={month} className="select !h-10 !w-auto !text-[13px]">{months.map((m) => <option key={m} value={m}>{label(m)}</option>)}</select>
          <button className="btn btn-ghost btn-sm">Show</button>
        </form>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat label="Projects live" value={r.total} tone="var(--violet)" />
        <Stat label="On time" value={r.onTime} tone="var(--emerald)" />
        <Stat label="Late" value={r.late} tone="var(--rose)" />
        <Stat label="Change requests done" value={r.changesDone} tone="var(--sky)" />
      </div>

      <div className="card !p-0 overflow-hidden">
        <div className="border-b border-[var(--line)] px-5 py-4"><h2 className="text-[15px] font-bold">By developer</h2></div>
        <div className="overflow-x-auto scroll-thin">
          <table className="w-full min-w-[560px] text-left">
            <thead><tr className="border-b border-[var(--line)]">{["Developer", "Projects delivered", "On time", "Late", "Change requests done"].map((h) => <th key={h} className="th px-5 py-2.5">{h}</th>)}</tr></thead>
            <tbody>
              {r.perDev.map((d) => (
                <tr key={d.id} className="border-b border-[var(--line)] last:border-0">
                  <td className="px-5 py-3 text-[13.5px] font-semibold">{d.name}</td>
                  <td className="px-5 py-3 text-[13px] font-bold tnum">{d.delivered}</td>
                  <td className="px-5 py-3 text-[13px] tnum text-[var(--emerald)]">{d.onTime}</td>
                  <td className="px-5 py-3 text-[13px] tnum" style={{ color: d.late ? "var(--rose)" : undefined }}>{d.late}</td>
                  <td className="px-5 py-3 text-[13px] tnum">{d.changes}</td>
                </tr>
              ))}
              {r.perDev.length === 0 && <tr><td colSpan={5} className="px-5 py-10 text-center text-sm text-[var(--muted)]">No developers in the team yet.</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card !p-0 overflow-hidden">
        <div className="border-b border-[var(--line)] px-5 py-4"><h2 className="text-[15px] font-bold">Projects that went live</h2></div>
        <div className="overflow-x-auto scroll-thin">
          <table className="w-full min-w-[640px] text-left">
            <thead><tr className="border-b border-[var(--line)]">{["Project", "Client", "Developer", "Due date", "Went live", ""].map((h) => <th key={h} className="th px-5 py-2.5">{h}</th>)}</tr></thead>
            <tbody>
              {r.rows.map((p) => (
                <tr key={p.id} className="border-b border-[var(--line)] last:border-0">
                  <td className="px-5 py-3 text-[13.5px] font-semibold">{p.name}</td>
                  <td className="px-5 py-3 text-[12.5px] text-[var(--muted)]">{p.client}</td>
                  <td className="px-5 py-3 text-[12.5px]">{p.dev}</td>
                  <td className="px-5 py-3 text-[12.5px] tnum">{p.dueDate || "—"}</td>
                  <td className="px-5 py-3 text-[12.5px] tnum">{p.liveAt}</td>
                  <td className="px-5 py-3">{p.late ? <span className="badge" style={{ background: "color-mix(in srgb, var(--rose) 12%, white)", color: "var(--rose)" }}>Late {p.lateBy}d</span> : <span className="badge" style={{ background: "color-mix(in srgb, var(--emerald) 12%, white)", color: "var(--emerald)" }}>On time</span>}</td>
                </tr>
              ))}
              {r.rows.length === 0 && <tr><td colSpan={6} className="px-5 py-10 text-center text-sm text-[var(--muted)]">No project went live in {label(month)}. (Counted from the day a project is moved to Completed / Live.)</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone: string }) {
  return (
    <div className="card card-pad">
      <div className="text-[12px] font-semibold uppercase tracking-wide text-[var(--muted)]">{label}</div>
      <div className="mt-1 text-[30px] font-extrabold leading-none tnum" style={{ color: tone }}>{value}</div>
    </div>
  );
}
