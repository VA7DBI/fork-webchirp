// OCARC (Okanagan Amateur Radio Club) repeater directory, ocarc.ca/frequencies.json.
//
// Unlike przemienniki.net/RepeaterBook/IRTS, OCARC's own endpoint has no query API at all --
// it is one static JSON array of every repeater, with no filtering, no /meta dictionary, and
// no CORS headers (confirmed live), so this fork's own Caddy deployment proxies it same-origin
// at /api/ocarc (see docker/Caddyfile-apps in the deployment repo). The whole catalogue is
// fetched once and cached; the adapter in web/js/ui/repeater-sources.ts filters it client-side,
// the same shape as RSGB rather than the three remoteDirectoryAdapter sources.
//
// The endpoint's response is also malformed as served: a valid JSON array followed by a leaked
// PHP/Symfony debug trace (confirmed live, not hypothetical). parseOcarcRecords below finds the
// bracket that actually closes the array rather than trusting JSON.parse on the raw body, so
// this works whether the request goes through a dumb reverse proxy or a transforming one.

import type { SkippedRepeater } from "./row-power.ts";
import { NO_TONE, mhzToHz } from "./repeater-record.ts";
import type { RepeaterMode, RepeaterRecord, RepeaterTone } from "./repeater-record.ts";

export const OCARC_API_PATH = "/api/ocarc";

interface OcarcWireRecord {
  field_callsign?: string;
  field_base_frequency?: string;
  field_tx_tone?: string;
  field_transmit_offset?: string;
  field_rx_tone?: string;
  field_mode_1?: string;
  field_lat_long?: string;
  field_coordinated_by?: string;
  field_s?: string;
  field_location?: string;
  title_1?: string;
  uuid?: string;
  nid?: string;
}

// Finds the `]` that actually closes the top-level array, tracking string/escape state so a
// `]` or `[` inside a quoted field does not miscount, then parses only that prefix. See the
// file header for why: the real endpoint appends non-JSON text after the array.
export function extractJsonArrayText(raw: string): string {
  const text = String(raw ?? "");
  const start = text.indexOf("[");
  if (start < 0) {
    throw new Error("OCARC response did not contain a JSON array");
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inString) {
      escaped = true;
      continue;
    }
    if (ch === "\"") {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "[") {
      depth++;
    } else if (ch === "]") {
      depth--;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  throw new Error("OCARC response's JSON array was never closed");
}

export function parseOcarcWireRecords(raw: string): OcarcWireRecord[] {
  const parsed = JSON.parse(extractJsonArrayText(raw));
  return Array.isArray(parsed) ? parsed : [];
}

// e.g. "0.60 MHz" / "-0.60 MHz" (a non-breaking space before the unit) -> signed MHz.
function offsetToMhz(value: string | undefined): number {
  if (!value?.trim()) return 0;
  const mhz = Number.parseFloat(value.replace(/[^\d.+-]/g, ""));
  return Number.isFinite(mhz) ? mhz : 0;
}

// e.g. "123.00000 Hz" -> a CTCSS RepeaterTone, or NO_TONE for blank/unreadable.
function toneFrom(value: string | undefined): RepeaterTone {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return NO_TONE;
  const hz = Number.parseFloat(trimmed.replace(/[^\d.]/g, ""));
  return Number.isFinite(hz) && hz > 0 ? { kind: "ctcss", hz } : NO_TONE;
}

function latLongFrom(value: string | undefined): { latitude: number; longitude: number } | null {
  if (!value?.trim()) return null;
  const parts = value.split(",").map((part) => Number.parseFloat(part.trim()));
  if (parts.length !== 2 || !parts.every((part) => Number.isFinite(part))) return null;
  return { latitude: parts[0], longitude: parts[1] };
}

function nameFrom(record: OcarcWireRecord): string {
  const stripped = String(record.title_1 ?? "").replace(/<[^>]*>/g, "").trim();
  return stripped || String(record.field_location ?? "").trim() || String(record.field_callsign ?? "").trim();
}

const MODE_KEYWORD_TO_REPEATER_MODE: Array<[string, RepeaterMode]> = [
  ["dmr", "DMR"],
  ["d-star", "D-STAR"],
  ["fusion", "Fusion"],
  ["p25", "P25"],
  ["nxdn", "NXDN"],
  ["fm voice", "FM"],
  ["aprs", "FM"],
  ["packet", "FM"],
];

// OCARC's free-text mode field ("FM Voice, IRLP", "MMDVM, DMR, Fusion (C4FM)", ...) to the modes
// it advertises; "other" when the text names something recognised by none of the keywords.
function modesFrom(value: string | undefined): RepeaterMode[] {
  const lower = String(value ?? "").toLowerCase();
  const found = new Set<RepeaterMode>();
  for (const [keyword, mode] of MODE_KEYWORD_TO_REPEATER_MODE) {
    if (lower.includes(keyword)) found.add(mode);
  }
  return found.size ? Array.from(found) : ["other"];
}

function remarksFrom(record: OcarcWireRecord): string {
  const parts = [record.field_coordinated_by, record.field_s].map((v) => String(v ?? "").trim()).filter(Boolean);
  return parts.join(" — ");
}

/**
 * Reads OCARC's wire records into RepeaterRecords. A record with no usable output frequency or
 * no callsign is reported as a SkippedRepeater rather than silently dropped (see
 * web/js/repeater-record.ts's own instructions for a new directory).
 */
export function ocarcRecordsFromWire(
  records: OcarcWireRecord[],
): { records: RepeaterRecord[]; unusable: SkippedRepeater[] } {
  const out: RepeaterRecord[] = [];
  const unusable: SkippedRepeater[] = [];
  for (const record of records) {
    const callsign = String(record.field_callsign ?? "").trim().toUpperCase();
    const outputHz = mhzToHz(record.field_base_frequency);
    if (!callsign || outputHz == null) {
      unusable.push({ repeater: callsign || String(record.field_location ?? "").trim(), reason: "frequency" });
      continue;
    }
    const offsetMhz = offsetToMhz(record.field_transmit_offset);
    const inputHz = offsetMhz !== 0 ? Math.round(outputHz + offsetMhz * 1e6) : null;
    const position = latLongFrom(record.field_lat_long);
    const modes = modesFrom(record.field_mode_1);

    out.push({
      name: callsign,
      outputHz,
      inputHz,
      modes,
      modeLabel: modes.length > 1 ? "" : String(record.field_mode_1 ?? "").trim().toUpperCase(),
      // field_tx_tone/field_rx_tone are confirmed to already be from the subscriber radio's
      // point of view (tx = what you transmit to access the repeater), not the repeater's --
      // verified directly against OCARC rather than assumed, so no flip is applied.
      inputTone: toneFrom(record.field_tx_tone),
      outputTone: toneFrom(record.field_rx_tone),
      locationName: nameFrom(record),
      latitude: position?.latitude ?? null,
      longitude: position?.longitude ?? null,
      positionApproximate: false,
      positionLocator: "",
      distanceKm: null,
      remarks: remarksFrom(record),
      link: "",
      source: "ocarc",
      sourceId: String(record.uuid ?? record.nid ?? ""),
      raw: record,
    });
  }
  return { records: out, unusable };
}
