// Names for marker categories (added by hand) and automatic marker kinds.

export const CATEGORIES = [
  { value: "gain", label: "Gain", example: "gain 42.1 to 49.6" },
  { value: "antenna", label: "Antenna", example: "moved antenna up 2 m" },
  { value: "cable", label: "Cable", example: "swapped to LMR-400" },
  { value: "filter", label: "Filter / LNA", example: "added 1090 MHz filter" },
  { value: "sdr", label: "SDR", example: "new SDR" },
  { value: "location", label: "Location", example: "moved to the roof" },
  { value: "other", label: "Other", example: "what changed" },
] as const;

const AUTO_NAMES: Record<string, string> = {
  gain: "Gain change",
  feed_down: "Feed down",
  feed_up: "Feed back",
  restart: "Receiver restart",
  paused: "Recording paused",
  resumed: "Recording resumed",
  history_stopped: "History not saved",
  history_saved: "History saved again",
};

export function kindName(source: "auto" | "manual", kind: string): string {
  if (source === "auto") return AUTO_NAMES[kind] ?? kind;
  return CATEGORIES.find((c) => c.value === kind)?.label ?? kind;
}
