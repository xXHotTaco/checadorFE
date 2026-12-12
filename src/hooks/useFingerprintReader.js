import { useEffect, useState } from "react";
import { fingerprintReader } from "../services/fingerprint.js";

export function useFingerprintReader() {
  const [snapshot, setSnapshot] = useState(() => fingerprintReader.getSnapshot());
  useEffect(() => fingerprintReader.subscribe(setSnapshot), []);
  return {
    ...snapshot,
    canStart: fingerprintReader.canStart,
    enumerate: (options) => fingerprintReader.enumerateDevices(options),
    select: (uid) => fingerprintReader.select(uid),
    start: (uid, onCapture) => fingerprintReader.startAcquisition(uid, onCapture),
    stop: (reason) => fingerprintReader.stopAcquisition(reason),
    retryStop: () => fingerprintReader.retryStop(),
    reader: fingerprintReader,
  };
}
