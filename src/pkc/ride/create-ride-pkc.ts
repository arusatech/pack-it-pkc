import { packStudyPkc } from "../pack-study.js";
import { createCustomStudyDocument } from "../create-custom-pkc.js";
import { STUDY_RIDE_BRIDGE_PERMISSIONS } from "../bridge.js";
import {
  RIDE_MODULE_VERSION,
  buildRideModule,
  type RideConfig,
} from "./build-ride-module.js";
import type { PkcStudyDocument } from "../study-types.js";

export type CreateRideStudyPkcOptions = RideConfig & {
  title?: string | null;
  source?: string | null;
  id?: string;
  markdown?: string;
};

/**
 * Build a Study PKC containing the ride-hailing cartridge.
 * Host apps inject `userId` / location / presence via the game bridge.
 */
export function createRideStudyDocument(
  options: CreateRideStudyPkcOptions = {},
): PkcStudyDocument {
  const title = options.title ?? "Ride";
  const module = buildRideModule();

  const config: Record<string, unknown> = {
    version: RIDE_MODULE_VERSION,
    role: options.role ?? "rider",
    radiusM: options.radiusM ?? 5000,
    requestTtlMs: options.requestTtlMs ?? 120_000,
  };
  if (options.userId) config.userId = options.userId;
  if (options.displayName) config.displayName = options.displayName;
  if (options.roomId) config.roomId = options.roomId;
  if (options.requestId) config.requestId = options.requestId;

  return createCustomStudyDocument({
    title,
    source: options.source,
    kind: "ride",
    id: options.id ?? "ride-1",
    config,
    html: module.html,
    css: module.css,
    js: module.js,
    bridge: { permissions: [...STUDY_RIDE_BRIDGE_PERMISSIONS] },
    markdown:
      options.markdown ??
      `# ${title}\n\n` +
        `Nearby ride cartridge. Open **Play** as a passenger to broadcast origin/destination, ` +
        `or as a rider to accept. The host app relays presence, first-wins lock, live GPS, and ETA.\n`,
  });
}

export function createRideStudyPkc(options?: CreateRideStudyPkcOptions): {
  document: PkcStudyDocument;
  pkc: Uint8Array;
} {
  const document = createRideStudyDocument(options);
  return { document, pkc: packStudyPkc(document) };
}
