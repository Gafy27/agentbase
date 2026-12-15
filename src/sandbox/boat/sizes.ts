// Boat's machine types and the size each is (https://boat.dev, its API's CreateSandboxRequest.type): vCPU and GiB of memory.

import type { CreateSandboxRequestTypeEnum } from "@boatdev/sdk";

export const BOAT_TYPES: readonly { type: CreateSandboxRequestTypeEnum; cpu: number; memory_gib: number }[] = [
  { type: "small", cpu: 2, memory_gib: 4 },
  { type: "default", cpu: 4, memory_gib: 8 },
  { type: "large", cpu: 8, memory_gib: 16 },
  { type: "xlarge", cpu: 16, memory_gib: 32 },
];

/** The type of this size. The record's limits allow only these sizes, so another is a bug and throws. */
export const typeOf = (cpu: number, memory_gib: number): CreateSandboxRequestTypeEnum => {
  const match = BOAT_TYPES.find((t) => t.cpu === cpu && t.memory_gib === memory_gib);
  if (!match) throw new Error(`boat has no machine type of ${cpu} vCPU and ${memory_gib} GiB`);
  return match.type;
};
