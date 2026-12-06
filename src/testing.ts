// The `./testing` entry: ESM and CJS, no test runner imported.
import { instanceOf } from "./instance";
import type { ActivityStore } from "./store";

/** Any better-auth instance with the activity plugin installed. */
export type ActivityAuth = { options: { plugins?: readonly unknown[] } };

const METHODS = [
  "insert",
  "findMany",
  "deleteMany",
  "updateMany",
  "userExists",
  "orgExists",
  "isMember",
  "userIdByEmail",
  "users",
  "memberEmails",
] as const satisfies readonly (keyof ActivityStore)[];

/** A store whose every method is `method`. */
function storeOf(method: () => Promise<never>): ActivityStore {
  return Object.fromEntries(
    METHODS.map((name) => [name, method]),
  ) as unknown as ActivityStore;
}

/** Awaits the deferred writes tracked on this auth's activity instance until none is left. */
export async function flushActivity(auth: ActivityAuth): Promise<void> {
  const instance = instanceOf(auth);
  while (instance.pending.size > 0) {
    await Promise.all([...instance.pending]);
  }
}

/**
 * Swaps the store for one whose calls never settle. better-auth's own
 * queries and the before snapshots are untouched. Returns restore.
 * A write started while hung never settles, so `flushActivity` on this
 * auth never resolves afterwards, even after restore.
 */
export function hangActivityStore(auth: ActivityAuth): () => void {
  const instance = instanceOf(auth);
  const previous = instance.store;
  instance.store = storeOf(() => new Promise<never>(() => {}));
  return () => {
    instance.store = previous;
  };
}

/** Swaps the store for one whose calls throw, and makes snapshots throw. Returns restore. */
export function failActivityStore(auth: ActivityAuth): () => void {
  const instance = instanceOf(auth);
  const previous = { store: instance.store, fault: instance.snapshotFault };
  const fail = (): never => {
    throw new Error("[@byo-oss/activity] failActivityStore: store call failed");
  };
  instance.store = storeOf(async () => fail());
  instance.snapshotFault = () => {
    throw new Error("[@byo-oss/activity] failActivityStore: snapshot failed");
  };
  return () => {
    instance.store = previous.store;
    instance.snapshotFault = previous.fault;
  };
}
