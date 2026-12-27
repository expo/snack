/**
 * Minimal Node test shim for Cloudflare's `cloudflare:workers` runtime module.
 */
export class WorkerEntrypoint<Env = unknown, Props = unknown> {
  protected readonly ctx: { props: Props; waitUntil(p: Promise<unknown>): void };
  protected readonly env: Env;

  constructor(ctx: { props: Props; waitUntil(p: Promise<unknown>): void }, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }

  fetch(_request: Request): Promise<Response> | Response {
    return new Response('Not Implemented', { status: 501 });
  }
}

export class DurableObject<Env = unknown> {
  protected readonly ctx: DurableObjectState;
  protected readonly env: Env;

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }

  alarm(): Promise<void> | void {}
}
