// ARM-9 "The owner's acceptance": the soldier policy from `SHADOW_POLICY` as one more of ARM-7's trust items. Its hash is
// the one `loadPolicy` made from the text it read once; the store keeps it under SOLDIER_POLICY whatever its source, so a
// hash accepted from a file is trusted inline and the other way round. The shipped default needs no trust, and a policy
// that failed to load raises no card: it refuses every soldier on its own (M2-AC14). This module decides and draws; it
// starts nothing and writes nothing.
import { DEFAULT_POLICY_TEXT, KINDS, matchSoldier, parsePolicy, type Policy, type PolicyLoad } from "./policy.js";
import { untrustedFiles, type TrustRecord, type Untrusted } from "./trust.js";
import { SOLDIER_POLICY, type PolicyChange, type TrustRow } from "./trustRows.js";

/** A soldier as `shadow.config.json` names it: what matching needs. */
export interface PolicySoldier { readonly key: string; readonly cli: string; readonly model?: string }

export interface PolicyTrust {
  /** What `accept` and `observe` add to their `current`: the policy's hash, or nothing for the default or a failed load. */
  readonly current: { name: typeof SOLDIER_POLICY; hash: string }[];
  /** What `accept` adds to its `shown`: the policy when no hash accepted in the repository matches it. */
  readonly untrusted: Untrusted[];
  /** The card's row for it, beside the folder's file rows; empty when it is trusted. */
  readonly rows: TrustRow[];
}

const NONE: PolicyTrust = { current: [], untrusted: [], rows: [] };

/**
 * The soldier policy's place on the trust card. `new` when no hash was ever accepted for it in the repository, `changed`
 * when another was. The policy is never `gone`. `soldiers` must be every soldier the config names: the row shows what
 * the policy adds over the default only for those (ARM-9).
 */
export function policyTrust(record: TrustRecord | null, worktree: string, load: PolicyLoad, soldiers: readonly PolicySoldier[], defaultPolicy?: Policy): PolicyTrust {
  if (!load.ok || load.source === "default") return NONE;
  const current = [{ name: SOLDIER_POLICY, hash: load.hash }] as const;
  // Only the policy's own entry: a folder file this worktree last trusted and has lost is the folder's `gone` row, not this one.
  const untrusted = untrustedFiles(record, worktree, current).filter((item) => item.name === SOLDIER_POLICY);
  if (untrusted.length === 0) return { current: [...current], untrusted: [], rows: [] };
  const state = untrusted[0].status === "changed" ? "changed" : "new";
  const changes = policyChanges(load.policy, soldiers, defaultPolicy ?? shippedDefault());
  const row: TrustRow = { kind: "file", name: SOLDIER_POLICY, state, hash: load.hash, source: load.source, ...(changes.length ? { changes } : {}) };
  return { current: [...current], untrusted, rows: [row] };
}

/**
 * Each soldier whose kinds under `policy` differ from the default policy's: `build added`, `review removed`, both
 * joined by a comma, or `blocked` and `no entry` when the policy refuses one the default lets start.
 */
export function policyChanges(policy: Policy, soldiers: readonly PolicySoldier[], defaultPolicy: Policy): PolicyChange[] {
  const changes: PolicyChange[] = [];
  for (const soldier of soldiers) {
    const now = matchSoldier(policy, soldier.cli, soldier.model);
    const before = matchSoldier(defaultPolicy, soldier.cli, soldier.model);
    let change: string;
    if (!now.ok) {
      if (!before.ok && before.blocked === now.blocked) continue;
      change = now.blocked ? "blocked" : "no entry";
    } else {
      const was = before.ok ? before.kinds : [];
      const added = KINDS.filter((kind) => now.kinds.includes(kind) && !was.includes(kind));
      const removed = KINDS.filter((kind) => was.includes(kind) && !now.kinds.includes(kind));
      const parts = [...(added.length ? [`${added.join(", ")} added`] : []), ...(removed.length ? [`${removed.join(", ")} removed`] : [])];
      if (parts.length === 0) continue;
      change = parts.join(", ");
    }
    changes.push({ soldier: soldier.key, cli: soldier.cli, model: soldier.model || "(no model)", change });
  }
  return changes;
}

let shipped: Policy | undefined;
/** The shipped default, parsed once. A damaged default is M2-AC14's error at load; here it compares as no entries. */
function shippedDefault(): Policy {
  if (!shipped) {
    const load = parsePolicy(DEFAULT_POLICY_TEXT, "default");
    shipped = load.ok ? load.policy : { version: 1, models: [] };
  }
  return shipped;
}
