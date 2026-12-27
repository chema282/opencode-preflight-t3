export { QuotaRing, getQuotaRingColor, type QuotaRingProps } from "./components/QuotaRing";
export {
  OpenCodeQuotaPill,
  type OpenCodeQuotaPillProps,
} from "./components/OpenCodeQuotaPill";
export {
  OpenCodePreFlightModal,
  type OpenCodePreFlightModalProps,
  type PreFlightConfirmPayload,
} from "./components/OpenCodePreFlightModal";
export {
  shouldTriggerPreFlight,
  usePreFlightTrigger,
  type PreFlightTriggerInput,
  type PreFlightTriggerReason,
  type PreFlightTriggerResult,
} from "./hooks/usePreFlightTrigger";
export {
  createPreFlightClient,
  resolveDaemonBaseUrl,
  toDaemonWsUrl,
  usePreFlightClient,
  type DaemonHealthResponse,
  type OpenConfigResponse,
  type PreFlightClient,
  type UsePreFlightClientOptions,
  type UsePreFlightClientResult,
} from "./hooks/usePreFlightClient";
export {
  estimateThreadFromDom,
  mountT3DesktopOverlay,
  openNewCleanThreadInCurrentProject,
  readInMemoryThreadFromT3Fiber,
  resolveActiveCapForThread,
  selectOpenCodeModelInT3Picker,
  shouldAnnounceExceededBudget,
  T3DesktopOverlayHost,
  type CleanThreadNavResult,
  type ModelSwitchResult,
} from "./bridge/t3DesktopOverlay";
export { T3WorkbenchApp } from "./workbench/T3WorkbenchApp";
