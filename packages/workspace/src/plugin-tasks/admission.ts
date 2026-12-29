import { TaskError, type TaskRecord } from "./types";

type Job = {
  stop(reason: "revoke" | "fault"): Promise<{ state: "closed" | "blocked" }>;
};

// These hooks bracket the same synchronous, irreversible store operation.
// They never travel in the serialized TaskChange.
export type CommitHooks = {
  beforeCommit(): void;
  committed(): void;
};

export type AdmissionResult =
  | { state: "accepted"; record: TaskRecord }
  | { state: "rolled_back"; error: TaskError }
  | { state: "blocked"; error: TaskError };

export type TaskAdmission<J extends Job> = {
  record: TaskRecord;
  requestId: string;
  reservation: {
    commit(ids: Readonly<{ taskId: string; requestId: string }>): J;
    rollback(): Promise<void>;
  };
  pending: AbortSignal;
  authority: AbortSignal;
  checkPending(): boolean;
  checkAuthority(): boolean;
  persist(
    record: TaskRecord,
    signal: AbortSignal,
    hooks: CommitHooks,
  ): Promise<void | { rolledBack: TaskError }>;
  dispatch(job: J): true;
  block(): void;
};

// One attempt per entry in K's pending map. The journal still owns request
// deduplication and recovery. Never race a pending store write against abort.
export function createTaskAdmission<J extends Job>(options: TaskAdmission<J>) {
  let attempt: Promise<AdmissionResult> | undefined;
  return () => (attempt ??= Promise.resolve().then(admit));

  async function admit(): Promise<AdmissionResult> {
    const { record, requestId, reservation, pending, authority } = options;
    const write = new AbortController();
    let phase: "pending" | "checking" | "writing" | "committed" | "settled" =
      "pending";
    let blocked = false;
    let job: J | undefined;
    let stopping: Promise<boolean> | undefined;

    function block() {
      if (!blocked) {
        blocked = true;
        try {
          options.block();
        } catch {
          // Keep the local fence and still attempt shutdown.
        }
      }
      if (job && !stopping) {
        const owned = job;
        const reason = authority.aborted ? "revoke" : "fault";
        stopping = Promise.resolve()
          .then(() => owned.stop(reason))
          .then((result) => result.state === "closed")
          .catch(() => false);
      }
    }

    async function failed(): Promise<AdmissionResult> {
      block();
      const closed = stopping && (await stopping);
      return {
        state: "blocked",
        error: new TaskError(
          closed && authority.aborted ? "ACCESS_REVOKED" : "DISCONNECTED",
        ),
      };
    }

    async function rollback(error: unknown): Promise<AdmissionResult> {
      try {
        await reservation.rollback();
      } catch {
        return failed();
      }
      return {
        state: "rolled_back",
        error: error instanceof TaskError ? error : new TaskError("NOT_READY"),
      };
    }

    function cancelWrite() {
      write.abort();
    }
    function revoke() {
      if (phase === "committed" || job) block();
      else cancelWrite();
    }
    function authorized() {
      if (authority.aborted) throw new TaskError("ACCESS_REVOKED");
      if (options.checkAuthority() !== true || authority.aborted)
        throw new TaskError("ACCESS_REVOKED");
    }
    function ready() {
      if (pending.aborted) throw new TaskError("CANCELLED");
      if (options.checkPending() !== true) throw new TaskError("DENIED");
      authorized();
      if (pending.aborted) throw new TaskError("CANCELLED");
    }

    function seal() {
      const committed = phase === "committed";
      phase = "settled";
      return committed;
    }
    const hooks: CommitHooks = {
      beforeCommit() {
        if (phase !== "pending") throw new TaskError("CONFLICT");
        phase = "checking";
        ready();
        if (blocked) throw new TaskError("CONFLICT");
        phase = "writing";
      },
      committed() {
        if (phase === "committed" || phase === "settled") return;
        const checked = phase === "writing";
        phase = "committed";
        pending.removeEventListener("abort", cancelWrite);
        if (
          !checked ||
          write.signal.aborted ||
          pending.aborted ||
          authority.aborted
        )
          return block();
        try {
          // Transfer before the store can yield for cleanup or lose its reply.
          job = reservation.commit({
            taskId: record.snapshot.taskId,
            requestId,
          });
          authorized();
        } catch {
          block();
        }
      },
    };

    pending.addEventListener("abort", cancelWrite, { once: true });
    authority.addEventListener("abort", revoke, { once: true });
    try {
      try {
        ready();
      } catch (error) {
        return rollback(error);
      }

      let result: void | { rolledBack: TaskError };
      try {
        result = await options.persist(record, write.signal, hooks);
      } catch {
        seal();
        return failed();
      }
      const committed = seal();
      if (!committed && result?.rolledBack instanceof TaskError)
        return rollback(result.rolledBack);
      if (blocked || typeof job?.stop !== "function" || result !== undefined)
        return failed();

      try {
        authorized();
        if (options.dispatch(job) !== true || blocked) return failed();
      } catch {
        return failed();
      }
      return { state: "accepted", record };
    } finally {
      pending.removeEventListener("abort", cancelWrite);
      authority.removeEventListener("abort", revoke);
    }
  }
}
