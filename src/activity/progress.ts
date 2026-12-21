import type { ActivityKind, ActivityStore } from "./store";

/** Task progress lives in the shared activity drawer, never in a sticky toast. */
export function beginActivity(store: ActivityStore, title: string, kind: ActivityKind = "vault-task", id?: string) {
  const activityId = store.start({ ...(id === undefined ? {} : { id }), kind, title });
  let ended = false;
  return {
    id: activityId,
    setMessage(message: string, completed?: number, total?: number): void {
      if (!ended) store.update(activityId, { currentItem: message, ...(completed === undefined ? {} : { completed }), ...(total === undefined ? {} : { total }) });
    },
    cancel(): void {
      if (ended) return;
      ended = true;
      store.update(activityId, { state: "cancelled", recovery: [] });
    },
    finish(): void {
      if (ended) return;
      ended = true;
      store.finish(activityId, { recovery: [] });
    },
    fail(error: unknown): void {
      if (ended) return;
      ended = true;
      const message = error instanceof Error ? error.message : String(error);
      store.fail(activityId, { recovery: [], technicalDetails: message, details: [{ label: "Task stopped", message, state: "error" }] });
    },
  };
}
