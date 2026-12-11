import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth";
import { getChangeRequests } from "@/lib/dev-queries";
import { updateChangeRequest, deleteChangeRequest } from "@/app/dev-actions";
import { CHANGE_STATUS, CHANGE_STATUS_KEYS, DEV_ROLES, DEV_LEADS } from "@/lib/dev-work";
import { Trash2 } from "lucide-react";

export const dynamic = "force-dynamic";

const TONE: Record<string, string> = { rose: "var(--rose)", sky: "var(--sky)", amber: "var(--amber)", emerald: "var(--emerald)" };

// Website change requests raised by the account team on client pages ("change the phone number",
// "add a banner"). The Dev Head assigns a developer + due date; the developer moves the status.
export default async function DevRequestsPage({ searchParams }: { searchParams: Promise<{ [k: string]: string | string[] | undefined }> }) {
  const me = await getCurrentUser();
  if (!me) redirect("/login");
  if (!DEV_ROLES.includes(me.role) && !DEV_LEADS.includes(me.role)) redirect("/");
  const lead = DEV_LEADS.includes(me.role);
  const sp = await searchParams;
  const show = sp.show === "done" ? "done" : sp.show === "all" ? "all" : "open";
  const { list, devs, stats } = await getChangeRequests(me);
  const rows = list.filter((r) => (show === "open" ? r.status !== "DONE" : show === "done" ? r.status === "DONE" : true));

  return (
    <div className="space-y-5">
      <div>
        <span className="eyebrow">Developer Team</span>
        <h1 className="mt-1.5 text-[26px] font-extrabold tracking-tight">Website change requests</h1>
        <p className="mt-1 text-sm text-[var(--muted)]">
          {lead ? "Changes the account team asked for on client pages. Assign a developer and a due date; the developer marks it In progress and Done." : "Website changes assigned to you. Move each one to In progress and Done — the account manager is told when it is done."}
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat label="Open" value={stats.open} tone="var(--violet)" />
        <Stat label="Not assigned" value={stats.unassigned} tone="var(--rose)" />
        <Stat label="Overdue" value={stats.overdue} tone="var(--amber)" />
        <Stat label="Done this month" value={stats.doneMonth} tone="var(--emerald)" />
      </div>

      <div className="flex gap-2">
        {[["open", "Open"], ["done", "Done"], ["all", "All"]].map(([k, l]) => (
          <a key={k} href={`/dev-requests?show=${k}`} className={`rounded-full px-3.5 py-1.5 text-[13px] font-semibold ${show === k ? "bg-[var(--violet)] text-white" : "border border-[var(--line-2)] bg-[var(--surface)] text-[var(--ink-2)]"}`}>{l}</a>
        ))}
      </div>

      <div className="space-y-3">
        {rows.map((r) => {
          const st = CHANGE_STATUS[r.status] ?? CHANGE_STATUS.NEW;
          return (
            <div key={r.id} className="card card-pad">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[15px] font-bold">{r.title}</span>
                    <span className="badge" style={{ background: `color-mix(in srgb, ${TONE[st.tone]} 12%, white)`, color: TONE[st.tone] }}>{st.label}</span>
                    {r.overdue && <span className="badge" style={{ background: "color-mix(in srgb, var(--rose) 12%, white)", color: "var(--rose)" }}>Overdue</span>}
                  </div>
                  <div className="mt-1 text-[12.5px] text-[var(--muted)]">
                    <b className="text-[var(--ink-2)]">{r.client}</b> · {r.clientCode} · raised by {r.requestedBy} on {r.raised}
                    {r.dueDate && <> · due <b className={r.overdue ? "text-[var(--rose)]" : ""}>{r.dueDate}</b></>}
                    {r.doneAt && <> · done {r.doneAt}</>}
                  </div>
                  {r.details && <p className="mt-2 whitespace-pre-wrap text-[13px] text-[var(--ink-2)]">{r.details}</p>}
                </div>
                {lead && (
                  <form action={deleteChangeRequest}>
                    <input type="hidden" name="id" value={r.id} />
                    <button title="Delete request" className="grid h-8 w-8 place-items-center rounded-lg border border-[var(--line-2)] text-[var(--muted)] hover:border-[var(--rose)] hover:text-[var(--rose)]"><Trash2 size={14} /></button>
                  </form>
                )}
              </div>
              <form action={updateChangeRequest} className="mt-3 flex flex-wrap items-end gap-3 border-t border-[var(--line)] pt-3">
                <input type="hidden" name="id" value={r.id} />
                {lead && (
                  <label className="block">
                    <span className="eyebrow">Developer</span>
                    <select name="assignedToId" defaultValue={r.assignedToId ?? ""} className="select mt-1 !h-9 !w-auto !py-1.5 !text-[13px]">
                      <option value="">Not assigned</option>
                      {devs.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                    </select>
                  </label>
                )}
                {!lead && r.assignedTo && <span className="pb-2 text-[12.5px] text-[var(--muted)]">Assigned to <b className="text-[var(--ink-2)]">{r.assignedTo}</b></span>}
                {lead && (
                  <label className="block">
                    <span className="eyebrow">Due date</span>
                    <input type="date" name="dueDate" defaultValue={r.dueDate} className="input mt-1 !h-9 !text-[13px]" />
                  </label>
                )}
                <label className="block">
                  <span className="eyebrow">Status</span>
                  <select name="status" defaultValue={r.status} className="select mt-1 !h-9 !w-auto !py-1.5 !text-[13px] font-semibold">
                    {CHANGE_STATUS_KEYS.map((k) => <option key={k} value={k}>{CHANGE_STATUS[k].label}</option>)}
                  </select>
                </label>
                <button className="btn btn-violet btn-sm">Save</button>
              </form>
            </div>
          );
        })}
        {rows.length === 0 && <div className="card card-pad text-center text-sm text-[var(--muted)]">{show === "open" ? "No open change requests." : "Nothing here yet."} Requests are raised from a client&apos;s page (Clients → client → Website change requests).</div>}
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
