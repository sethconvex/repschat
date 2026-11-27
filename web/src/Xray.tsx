// X-ray: every step behind one message: each model call's exact context, each write and its
// exactly-once key, speech, retries, waits. Same data as the iPhone app's X-ray.

import { useQuery } from "convex/react";
import { useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";

/** One message's steps: an app message by `messageId`, or an answer on the event-log thread by `call` (xray.ts, forCall). */
export function Xray({ messageId, call, onClose }: { messageId?: Id<"messages">; call?: { n: number; text: string }; onClose: () => void }) {
  const byMessage = useQuery(api.xray.forMessage, messageId ? { messageId } : "skip");
  const byCall = useQuery(api.xray.forCall, call ?? "skip");
  const x = messageId ? byMessage : byCall;
  return (
    <div className="modal" onClick={onClose}>
      <div className="sheet xray" onClick={(e) => e.stopPropagation()}>
        <div className="row between">
          <h3>X-ray</h3>
          <button onClick={onClose} aria-label="Close">✕</button>
        </div>
        {x === undefined && <p className="fine">Loading…</p>}
        {x === null && <p className="fine">Nothing recorded for this message.</p>}
        {x && (
          <>
            {x.prompt && <p className="said">“{x.prompt}”</p>}
            {x.replyAt && <p className="fine">Reply after {fmtMs(x.replyAt - x.startAt)}</p>}
            {x.steps.length === 0 && <p className="fine">No steps recorded.</p>}
            <ol className="steps">
              {x.steps.map((s) => (
                <Step key={s._id} s={s} />
              ))}
            </ol>
          </>
        )}
      </div>
    </div>
  );
}

type S = { kind: string; label: string; offsetMs: number; ms: number | null; detail: string };

function Step({ s }: { s: S }) {
  const [open, setOpen] = useState(false);
  let d: any = {};
  try {
    d = JSON.parse(s.detail) ?? {};
  } catch {}
  return (
    <li className={`step ${s.kind}`}>
      <button className="step-head" onClick={() => setOpen(!open)}>
        <span className="t">+{fmtMs(s.offsetMs)}</span>
        <span className="k">{s.kind}</span>
        <span className="l">{s.label}</span>
        {s.ms != null && <span className="ms">{fmtMs(s.ms)}</span>}
      </button>
      {open && <div className="step-body">{s.kind === "model" && d.request ? <Model d={d} /> : <Generic d={d} />}</div>}
    </li>
  );
}

function Model({ d }: { d: any }) {
  const req = d.request ?? {};
  const res = d.response ?? {};
  const usage = d.usage ?? {};
  return (
    <>
      <p className="fine">
        {d.model} {d.effort ? `· effort ${d.effort}` : ""}{" "}
        {usage.inputTokens != null ? `· ${usage.inputTokens} in / ${usage.outputTokens ?? 0} out` : ""}
        {usage.cacheRead ? ` (${usage.cacheRead} from cache)` : ""}
        {d.firstTokenMs != null ? ` · first token ${fmtMs(d.firstTokenMs)}` : ""}
        {d.reused ? " · reused, not called again" : ""}
      </p>
      <Block title="Instructions + state">{req.system}</Block>
      <Block title={`Context (${(req.messages ?? []).length} messages)`}>
        {(req.messages ?? []).map((m: any) => `${String(m.role).toUpperCase()}\n${m.text}`).join("\n\n")}
      </Block>
      {req.tools?.length ? <Block title="Tools offered">{req.tools.join(", ")}</Block> : null}
      {res.reasoning && <Block title="Reasoning">{res.reasoning}</Block>}
      {res.toolCalls?.length ? (
        <Block title="Tool calls" open>
          {res.toolCalls.map((c: any) => `${c.tool}(${JSON.stringify(c.input)})`).join("\n")}
        </Block>
      ) : null}
      {res.toolResults?.length ? (
        <Block title="Lookups (ran inside the call)">
          {res.toolResults.map((c: any) => `${c.tool} → ${JSON.stringify(c.output)}`).join("\n")}
        </Block>
      ) : null}
      {res.text && <Block title="Said" open>{res.text}</Block>}
    </>
  );
}

function Generic({ d }: { d: any }) {
  const { how, ...rest } = d ?? {};
  return (
    <>
      {how && <p className="how">{how}</p>}
      {Object.keys(rest).length > 0 && <pre>{JSON.stringify(rest, null, 2)}</pre>}
    </>
  );
}

function Block({ title, children, open }: { title: string; children: any; open?: boolean }) {
  return (
    <details open={open}>
      <summary>{title}</summary>
      <pre>{children}</pre>
    </details>
  );
}

export function fmtMs(ms: number) {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}
