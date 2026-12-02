/**
 * Whether any open Foreman page is focused. Each page's SSE connection has a
 * client id; the page reports focus changes, and a closed connection drops out.
 * GitHub polling runs only while this is true, to stay under GitHub's limits.
 */
export class FocusTracker {
  private clients = new Map<string, boolean>();
  private listeners = new Set<(active: boolean) => void>();
  private last = false;

  get active(): boolean {
    return this.last;
  }

  set(client: string, focused: boolean) {
    this.clients.set(client, focused);
    this.update();
  }

  remove(client: string) {
    this.clients.delete(client);
    this.update();
  }

  /** Called with the new value whenever "any page focused" flips. */
  subscribe(fn: (active: boolean) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private update() {
    const active = [...this.clients.values()].some(Boolean);
    if (active === this.last) return;
    this.last = active;
    for (const fn of this.listeners) fn(active);
  }
}
