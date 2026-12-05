import { Schema } from "effect";

const StrictString = Schema.String;
export const PeerHello = Schema.Struct({ type: Schema.Literal("hello"), machineId: StrictString, label: StrictString, revision: StrictString, driftSummary: Schema.optional(Schema.Unknown) });
export const PeerHeartbeat = Schema.Struct({ type: Schema.Literal("heartbeat"), revision: StrictString, driftSummary: Schema.optional(Schema.Unknown) });
export const PeerRpcResult = Schema.Struct({ type: Schema.Literal("rpc_result"), requestId: StrictString, ok: Schema.Boolean, result: Schema.optional(Schema.Unknown), error: Schema.optional(StrictString) });
export const PeerMessage = Schema.Union(PeerHello, PeerHeartbeat, PeerRpcResult);

export const HubWelcome = Schema.Struct({ type: Schema.Literal("welcome"), revision: StrictString, machineId: StrictString });
export const HubStoreUpdated = Schema.Struct({ type: Schema.Literal("store_updated"), revision: StrictString });
export const PeerRpcMethod = Schema.Literal("plan", "apply", "rollback", "doctor", "history", "apply-reviewed");
export type PeerRpcMethod = Schema.Schema.Type<typeof PeerRpcMethod>;
export const HubRpcRequest = Schema.Struct({ type: Schema.Literal("rpc_request"), requestId: StrictString, method: PeerRpcMethod, input: Schema.optional(Schema.Unknown) });
export const HubPong = Schema.Struct({ type: Schema.Literal("pong"), at: StrictString });
export const HubMessage = Schema.Union(HubWelcome, HubStoreUpdated, HubRpcRequest, HubPong);

export type PeerMessage = Schema.Schema.Type<typeof PeerMessage>;
export type HubMessage = Schema.Schema.Type<typeof HubMessage>;
export const decodePeerMessage = (input: unknown): PeerMessage => Schema.decodeUnknownSync(PeerMessage, { errors: "all", onExcessProperty: "error" })(input);
export const decodeHubMessage = (input: unknown): HubMessage => {
  // Older Hubs still announce the removed vault revision; ignore it.
  const value = input !== null && typeof input === "object" && !Array.isArray(input)
    ? { ...(input as Record<string, unknown>) }
    : input;
  if (value !== null && typeof value === "object") delete (value as Record<string, unknown>)["vaultRevision"];
  return Schema.decodeUnknownSync(HubMessage, { errors: "all", onExcessProperty: "error" })(value);
};
