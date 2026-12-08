// Client for the 3Dconnexion driver's Navigation Library proxy (3DxNLServer), the local service that
// 3DxWare 10 runs on macOS and Windows for web apps. It speaks WAMP v1 over a secure WebSocket at
// 127.51.68.120, as described in 3Dconnexion's 3DconnexionJS documentation. The driver does the
// navigation itself: it reads the camera, scene, and pivot through `read`, writes the new camera
// through `write`, and runs app commands the user assigns to buttons in the 3Dconnexion settings.

const HOST = "127.51.68.120";
const NLPROXY_URL = `https://${HOST}:8181/3dconnexion/nlproxy`;
const CLIENT_VERSION = "0.8.1";

const WELCOME = 0;
const PREFIX = 1;
const CALL = 2;
const CALL_RESULT = 3;
const CALL_ERROR = 4;
const SUBSCRIBE = 5;
const EVENT = 8;

export interface NavlibModel {
  /** Return the property's value, or undefined when it is not supported. */
  read(property: string): unknown;
  /** Apply a value the driver writes; return false when the property is not supported. */
  write(property: string, value: unknown): boolean;
}

export interface NavlibCommand {
  id: string;
  label: string;
  description: string;
}

export type NavlibState = "off" | "connecting" | "connected" | "unavailable";

/**
 * Whether connecting can happen without a browser prompt. Chrome asks before a public site reaches a
 * loopback address (Local Network Access), so connect automatically only once that is granted. Browsers
 * without that permission connect silently.
 */
export async function canConnectWithoutPrompt(): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.permissions?.query) return true;
  // Chrome's newer split permission for loopback addresses decides alone when the browser knows it.
  for (const name of ["loopback-network", "local-network-access"]) {
    try {
      const status = await navigator.permissions.query({ name } as unknown as PermissionDescriptor);
      return status.state === "granted";
    } catch {
      // the browser does not know this permission
    }
  }
  return true;
}

export class NavlibClient {
  private ws: WebSocket | null = null;
  private calls = new Map<string, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  private controller: number | null = null;
  private stateListeners = new Set<(s: NavlibState) => void>();
  private disposed = false;
  state: NavlibState = "off";

  constructor(
    private model: NavlibModel,
    private appName: string,
    private commands: NavlibCommand[]
  ) {}

  /**
   * Connect to the driver; resolves false when no driver answers. Pass no discovery timeout when the user
   * asked to connect, since the browser may hold the request while it asks for local network access.
   */
  async connect(discoveryTimeoutMs?: number): Promise<boolean> {
    if (this.disposed || this.state === "connecting" || this.state === "connected") return this.state === "connected";
    this.setState("connecting");
    try {
      const abort = new AbortController();
      const timer = discoveryTimeoutMs ? setTimeout(() => abort.abort(), discoveryTimeoutMs) : undefined;
      const res = await fetch(NLPROXY_URL, { signal: abort.signal, cache: "no-store" }).finally(() => clearTimeout(timer));
      const { port } = (await res.json()) as { port: number };
      if (this.disposed) throw new Error("disposed");
      await this.open(`wss://${HOST}:${port}`);
      if (this.disposed) throw new Error("disposed");
      this.setState("connected");
      return true;
    } catch {
      this.close();
      this.setState("unavailable");
      return false;
    }
  }

  private open(url: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, ["wamp"]);
      this.ws = ws;
      let ready = false;
      const timer = setTimeout(() => reject(new Error("3Dconnexion driver handshake timed out")), 8000);
      const done = () => clearTimeout(timer);
      ws.onmessage = (msg) => {
        let data: unknown[];
        try {
          data = JSON.parse(String(msg.data));
        } catch {
          return;
        }
        if (data[0] === WELCOME) {
          this.handshake().then(
            () => {
              done();
              ready = true;
              resolve();
            },
            (err) => {
              done();
              reject(err);
            }
          );
        } else this.onMessage(data);
      };
      ws.onerror = () => {
        done();
        if (!ready) reject(new Error("3Dconnexion driver connection failed"));
      };
      ws.onclose = () => {
        done();
        if (!ready) reject(new Error("3Dconnexion driver closed the connection"));
        else if (this.ws === ws) {
          this.close();
          if (!this.disposed) this.setState("unavailable");
        }
      };
    });
  }

  private async handshake() {
    this.send([PREFIX, "3dx_rpc", `wss://${HOST}/3dconnexion#`]);
    this.send([PREFIX, "3dconnexion", `wss://${HOST}/3dconnexion`]);
    this.send([PREFIX, "self", location.href]);
    const mouse = (await this.call("3dx_rpc:create", "3dconnexion:3dmouse", CLIENT_VERSION)) as { connexion: number };
    const ctrl = (await this.call("3dx_rpc:create", "3dconnexion:3dcontroller", mouse.connexion, {
      version: parseFloat(CLIENT_VERSION),
      name: this.appName,
      rowMajorOrder: false,
    })) as { instance: number };
    this.controller = ctrl.instance;
    this.send([SUBSCRIBE, `3dconnexion:3dcontroller/${ctrl.instance}`]);
    await this.update({ focus: typeof document !== "undefined" && document.hasFocus() });
    // This app has an animation loop, so it drives the frame timing (frame.timingSource = 1).
    await this.update({ frame: { timingSource: 1 } });
    await this.update({
      commands: {
        activeSet: "Default",
        tree: {
          nodes: [
            {
              id: "Default",
              label: this.appName,
              type: 0,
              nodes: this.commands.map((c) => ({ id: c.id, label: c.label, description: c.description, type: 2 })),
            },
          ],
        },
      },
    });
  }

  private onMessage(data: unknown[]) {
    if (data[0] === CALL_RESULT || data[0] === CALL_ERROR) {
      const pending = this.calls.get(String(data[1]));
      if (!pending) return;
      this.calls.delete(String(data[1]));
      if (data[0] === CALL_RESULT) pending.resolve(data[2]);
      else pending.reject(new Error(`${data[2]}: ${data[3]}`));
      return;
    }
    if (data[0] !== EVENT || !Array.isArray(data[2])) return;
    // The driver wraps its reads and writes in events: [CALL, callId, "self:read" | "self:update", _, property, value]
    const [type, callId, proc, , property, value] = data[2] as [number, string, string, unknown, string, unknown];
    if (type !== CALL) return;
    const fail = (why: string) => this.send([CALL_ERROR, callId, `${proc}#generic`, `${property} ${why}`]);
    try {
      if (proc.endsWith("read")) {
        const result = this.model.read(property);
        if (result === undefined) fail("unknown property");
        else this.send([CALL_RESULT, callId, result]);
      } else if (proc.endsWith("update")) {
        if (this.model.write(property, value)) this.send([CALL_RESULT, callId, null]);
        else fail("unknown property");
      } else {
        this.send([CALL_ERROR, callId, `${proc}#generic`, "unknown procedure"]);
      }
    } catch (err) {
      fail(err instanceof Error ? err.message : "failed");
    }
  }

  private send(msg: unknown[]) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private call(proc: string, ...args: unknown[]): Promise<unknown> {
    const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.send([CALL, id, proc, ...args]);
    });
  }

  private update(value: Record<string, unknown>): Promise<unknown> {
    if (this.controller === null) return Promise.resolve(null);
    return this.call("3dx_rpc:update", `3dconnexion:3dcontroller/${this.controller}`, value);
  }

  /** The driver only moves the view of the focused app. */
  setFocus(focused: boolean) {
    void this.update({ focus: focused }).catch(() => {});
  }

  /** Start the driver's next frame; call once per animation frame while it is moving the view. */
  frame(time: number) {
    void this.update({ frame: { time } }).catch(() => {});
  }

  private setState(s: NavlibState) {
    if (this.state === s) return;
    this.state = s;
    this.stateListeners.forEach((fn) => fn(s));
  }

  onStateChange(fn: (s: NavlibState) => void): () => void {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  }

  private close() {
    const ws = this.ws;
    this.ws = null;
    this.controller = null;
    this.calls.forEach((c) => c.reject(new Error("closed")));
    this.calls.clear();
    if (ws && ws.readyState <= WebSocket.OPEN) ws.close();
  }

  dispose() {
    this.disposed = true;
    this.close();
    this.stateListeners.clear();
  }
}
