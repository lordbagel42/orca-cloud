// Runs each slice inside an open request, so the host scales with the slices.
//
// Vercel starts another instance only while open requests keep the running ones busy. A job that
// slices after its 202 is work no request accounts for: every job then lands on one instance and
// waits its turn. So with DISPATCH_URL set, the instance that receives POST /v2/jobs sends it on to
// the service's own URL. Whichever instance gets that one admits the job, answers with its record
// at once, and keeps the response open until the job ends. The caller still gets a plain 202.

import { DISPATCH_URL, MAX_INPUT, SLICE_WORKERS } from "./config.ts";
import { JOBS } from "./store.ts";

/** Marks the service's own request: "try" may be turned away by a busy instance, "queue" may not. */
export const RUN_HEADER = "x-orca-run";
const BUSY_HEADER = "x-orca-busy";

const TRIES = 16;
const RETRY_MS = 400;
// Under the 300 s a Vercel request may last. A longer job goes on without its request.
const HOLD_MS = 280_000;
const HEARTBEAT_MS = 10_000;

type Local = (req: Request) => Promise<Response>;
type Reader = { read(): Promise<{ done: boolean; value?: Uint8Array }> };

export async function dispatch(req: Request, target: string, local: Local): Promise<Response> {
  // A body jobPost() refuses unread is refused here too.
  const length = Number(req.headers.get("content-length") ?? 0);
  if (req.headers.has("transfer-encoding") || !(length <= MAX_INPUT)) return local(req);
  const body = await req.arrayBuffer();
  const headers = new Headers();
  for (const name of ["authorization", "content-type"]) {
    const value = req.headers.get(name);
    if (value) headers.set(name, value);
  }
  for (let attempt = 1; ; attempt++) {
    headers.set(RUN_HEADER, attempt < TRIES ? "try" : "queue");
    let res: Response;
    try {
      res = await fetch(DISPATCH_URL + target, { method: "POST", headers, body });
    } catch (exc) {
      console.log(`Could not dispatch a slice, running it here: ${exc instanceof Error ? exc.message : exc}`);
      return local(new Request(req.url, { method: "POST", headers: req.headers, body }));
    }
    if (res.headers.has(BUSY_HEADER)) {
      await res.body?.cancel();
      await Bun.sleep(RETRY_MS);
      continue;
    }
    if (res.status !== 202 || !res.body) return new Response(res.body, { status: res.status, headers: passed(res) });
    const reader = res.body.getReader();
    const record = await readLine(reader);
    void drain(reader);
    return new Response(record, { status: 202, headers: passed(res) });
  }
}

function passed(res: Response): Headers {
  const headers = new Headers(res.headers);
  for (const name of ["content-length", "content-encoding", "transfer-encoding", "connection"]) headers.delete(name);
  return headers;
}

/** The job record: everything up to the newline that run() ends it with. */
async function readLine(reader: Reader): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("\n")) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text.trim();
}

async function drain(reader: Reader) {
  try {
    while (!(await reader.read()).done);
  } catch {
    // The job goes on, and its record says how it ends.
  }
}

let running = 0;

export async function run(req: Request, local: Local): Promise<Response> {
  if (running >= SLICE_WORKERS && req.headers.get(RUN_HEADER) === "try") {
    return new Response(null, { status: 503, headers: { [BUSY_HEADER]: "1" } });
  }
  running++;
  let held = false;
  try {
    const res = await local(req);
    if (res.status !== 202) return res;
    const record = await res.text();
    const id = JSON.parse(record).id as string;
    held = true;
    return new Response(holdUntilDone(id, record), { status: 202, headers: passed(res) });
  } finally {
    if (!held) running--;
  }
}

function holdUntilDone(id: string, record: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let open = true;
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(`${record}\n`));
      void (async () => {
        const started = performance.now();
        let beat = started;
        while (["uploading", "queued", "running"].includes(JOBS.get(id)?.status)) {
          await Bun.sleep(100);
          const t = performance.now();
          if (open && t - started > HOLD_MS) {
            open = false;
            controller.close();
          } else if (open && t - beat > HEARTBEAT_MS) {
            beat = t;
            controller.enqueue(encoder.encode("\n"));
          }
        }
        running--;
        if (open) controller.close();
      })();
    },
    cancel() {
      open = false;
    },
  });
}
