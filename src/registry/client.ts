/**
 * v1 import path. The link is `NodeLink` in src/core/nodelink.ts since v2 P1
 * (one link implementation for every node type); `RegistryClient` stays as
 * the old name for the registry transport and the v1-era tests.
 */
export { NodeLink as RegistryClient, RegistryChannel } from "../core/nodelink.js";
export type {
  NodeLinkOptions as RegistryClientOptions,
  RegistryNodeInfo,
  LinkState,
  LinkStatus,
} from "../core/nodelink.js";
